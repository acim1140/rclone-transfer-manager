import { lazy, memo, Suspense, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUpFromLine, ChevronRight, ClipboardPaste,
  Copy, FolderOpen, FolderPlus, HardDrive, Info, LayoutGrid, List, Pencil,
  RefreshCw, Scissors, Search, Share2, Trash2,
} from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  accountLabel, call, errorText, join, localEndpoint, localJoin, pick, remoteEndpoint,
  type Clipboard, type Conflict, type FileItem, type LocalItem, type Location, type Preview,
  type Account, type Remote, type Request, type Settings, type SharedDrive,
} from "./api";
import { Empty, ErrorBanner, IconButton, Modal, Skeleton, Spinner } from "./ui";
import { useI18n } from "./i18n";
import { Thumbnail } from "./Thumbnails";
import { FileKindIcon } from "./FileKindIcon";

const DrivePreview = lazy(() => import("./DrivePreview").then(module => ({ default: module.DrivePreview })));
const SharingDialog = lazy(() => import("./SharingDialog").then(module => ({ default: module.SharingDialog })));

type Props = {
  account: Remote;
  remotes: Remote[];
  accounts: Record<string, Account>;
  shared: boolean;
  settings: Settings;
  enabled: boolean;
  transferActive: boolean;
  revision: number;
  clipboard: Clipboard | null;
  setClipboard: (value: Clipboard | null) => void;
  notify: (message: string, error?: boolean) => void;
};

type Sort = "name" | "size" | "type" | "date";
type Dialog =
  | { kind: "folder" }
  | { kind: "rename"; item: FileItem }
  | { kind: "details"; item: FileItem }
  | { kind: "preview"; item: FileItem }
  | { kind: "share"; item: FileItem }
  | { kind: "delete"; items: FileItem[] };

const PAGE_SIZE = 150;
const emptyFiles: FileItem[] = [];
const ROW_HEIGHT = 42;
const OVERSCAN = 12;

const keyOf = (item: FileItem) => item.ID || item.Path;
const formatName = (item: FileItem) => <FileKindIcon name={item.Name} directory={item.IsDir} mime={item.MimeType} size={19} />;

export const FileBrowser = memo(function FileBrowser({ account, remotes, accounts, shared, settings, enabled, transferActive, revision, clipboard, setClipboard, notify }: Props) {
  const { t, bytes, dateTime, locale, indonesian } = useI18n();
  const collator = useMemo(() => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }), [locale]);
  const typeName = (item: FileItem) => item.IsDir ? t("file.folder") : (item.Name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? t("file.file"));
  const countItems = (count: number) => t(count === 1 ? "file.itemCount" : "file.itemsCount", { count });
  const [clipboardSource, clipboardTarget] = [clipboard?.items[0]?.location.remote, account.name].map(name => {
    if (!name) return "";
    const profile = accounts[name];
    const title = accountLabel(remotes.find(remote => remote.name === name), profile, t("account.google"));
    return profile?.identity?.email && title !== profile.identity.email ? title + " (" + profile.identity.email + ")" : title;
  });
  const [stack, setStack] = useState<Location[]>([{ remote: account.name, path: "" }]);
  const [cursor, setCursor] = useState(0);
  const location = stack[cursor];
  const [drives, setDrives] = useState<SharedDrive[] | null>(null);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [loaded, setLoaded] = useState<Location | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState<Sort>("name");
  const [ascending, setAscending] = useState(true);
  const [layout, setLayout] = useState(() => localStorage.getItem("fileLayout") === "grid" ? "grid" : "list");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<Conflict>("skip");
  const [menu, setMenu] = useState<{ x: number; y: number; item: FileItem | null } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState("");
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [hoverTarget, setHoverTarget] = useState<string | null>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 520 });
  const lastSelected = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLButtonElement>(null);
  const menuElement = useRef<HTMLDivElement>(null);
  const contextOrigin = useRef<HTMLElement | null>(null);
  const internalDrag = useRef<Clipboard | null>(null);
  const nativeDrop = useRef<{
    target: (x: number, y: number) => string | null;
    upload: (paths: string[], target: string | null) => void;
  }>({ target: () => null, upload: () => {} });
  const viewingDrives = shared && !location.driveId;
  const currentFiles = loaded === location ? files : emptyFiles;
  const activeFolder = !viewingDrives && !error && loaded === location;
  const locationFor = (item: FileItem): Location => ({ ...location, path: join(location.path, item.Path) });

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true);
    setError("");
    if (viewingDrives) {
      void call<SharedDrive[]>("shared_drives", { name: location.remote })
        .then(data => { if (active) setDrives(data); })
        .catch(e => { if (active) setError(errorText(e)); })
        .finally(() => { if (active) setLoading(false); });
    } else {
      void call<FileItem[]>("browse", { location })
        .then(items => {
          if (active) {
            setFiles(items);
            setLoaded(location);
            const keys = new Set(items.map(keyOf));
            setSelected(previous => new Set([...previous].filter(key => keys.has(key))));
          }
        })
        .catch(e => { if (active) setError(errorText(e)); })
        .finally(() => { if (active) setLoading(false); });
    }
    return () => { active = false; };
  }, [location, viewingDrives, refresh, revision, enabled]);

  useEffect(() => {
    if (!dialog || dialog.kind !== "preview" || account.type === "drive") return;
    let active = true;
    void call<Preview>("preview", { location: { ...location, path: join(location.path, dialog.item.Path) } })
      .then(value => { if (active) setPreview(value); })
      .catch(e => { if (active) setFormError(errorText(e)); });
    return () => { active = false; };
  }, [account.type, dialog, location]);

  useEffect(() => {
    setHoverTarget(null);
    if (!enabled) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (payload.type === "leave") {
        setHoverTarget(null);
        return;
      }
      const { x, y } = payload.position;
      const target = nativeDrop.current.target(x / window.devicePixelRatio, y / window.devicePixelRatio);
      if (payload.type === "drop") {
        setHoverTarget(null);
        nativeDrop.current.upload(payload.paths, target);
      } else {
        setHoverTarget(target);
      }
    }).then(fn => {
      if (disposed) fn();
      else unsubscribe = fn;
    }).catch(e => { if (!disposed) notify(errorText(e), true); });
    return () => { disposed = true; unsubscribe?.(); };
  }, [enabled, notify]);

  useEffect(() => {
    const surface = list.current;
    if (!surface) return;
    const update = () => setScroll({ top: surface.scrollTop, height: surface.clientHeight });
    const observer = new ResizeObserver(update);
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  const duplicatePaths = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of currentFiles) {
      if (seen.has(item.Path)) duplicates.add(item.Path);
      seen.add(item.Path);
    }
    return duplicates;
  }, [currentFiles]);
  const visible = useMemo(() => {
    const matches = deferredQuery.trim().toLocaleLowerCase(locale);
    return currentFiles.filter(item => item.Name.toLocaleLowerCase(locale).includes(matches)).sort((a, b) => {
      const groups = Number(b.IsDir) - Number(a.IsDir);
      if (groups) return groups;
      let order = 0;
      if (sort === "size") order = a.Size - b.Size;
      if (sort === "date") order = a.ModTime.localeCompare(b.ModTime);
      if (sort === "type") order = collator.compare(typeName(a), typeName(b));
      return (ascending ? 1 : -1) * (order || collator.compare(a.Name, b.Name));
    });
  }, [currentFiles, deferredQuery, sort, ascending, collator, t, locale]);
  const selectedItems = useMemo(() => currentFiles.filter(item => selected.has(keyOf(item))), [currentFiles, selected]);
  const anyDuplicate = selectedItems.some(item => duplicatePaths.has(item.Path));
  const visibleKeys = useMemo(() => visible.map(keyOf), [visible]);
  const allSelected = visibleKeys.length > 0 && visibleKeys.every(key => selected.has(key));

  useEffect(() => {
    const target = sentinel.current;
    if (!target) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setLimit(value => value + PAGE_SIZE);
    }, { root: list.current, rootMargin: "180px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [limit, visible.length]);

  function resetFolder() {
    setSelected(new Set());
    lastSelected.current = null;
    setQuery("");
    setLimit(PAGE_SIZE);
    setMenu(null);
    list.current?.scrollTo(0, 0);
  }
  function navigate(next: Location) {
    if (next.path === location.path && next.driveId === location.driveId) return;
    setStack([...stack.slice(0, cursor + 1), next]);
    setCursor(cursor + 1);
    resetFolder();
  }
  function travel(index: number) {
    if (index >= 0 && index < stack.length) { setCursor(index); resetFolder(); }
  }
  function select(item: FileItem, mode: "only" | "toggle" | "range") {
    const key = keyOf(item);
    if (mode === "range" && lastSelected.current) {
      const start = visibleKeys.indexOf(lastSelected.current);
      const end = visibleKeys.indexOf(key);
      if (start >= 0 && end >= 0) {
        setSelected(previous => new Set([...previous, ...visibleKeys.slice(Math.min(start, end), Math.max(start, end) + 1)]));
        return;
      }
    }
    lastSelected.current = key;
    setSelected(previous => {
      if (mode === "only" || mode === "range") return new Set([key]);
      const next = new Set(previous);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  function selectAll() {
    setSelected(previous => {
      const next = new Set(previous);
      for (const key of visibleKeys) { if (allSelected) next.delete(key); else next.add(key); }
      return next;
    });
  }
  function changeSort(next: Sort) {
    setAscending(sort === next ? !ascending : next === "name" || next === "type");
    setSort(next);
    setLimit(PAGE_SIZE);
    list.current?.scrollTo(0, 0);
  }
  async function queue(requests: Request[]) {
    await call("enqueue_transfers", { requests });
    notify(t(requests.length === 1 ? "transfer.queuedNotice" : "transfer.queuedBatch", { count: requests.length }));
  }
  function verify(items: FileItem[]) {
    if (!items.length) return false;
    if (items.some(item => duplicatePaths.has(item.Path))) {
      notify(t("file.resolveDuplicate"), true);
      return false;
    }
    return true;
  }
  async function upload(paths: string[], target = location) {
    if (!paths.length || viewingDrives) return;
    try {
      const items = await call<LocalItem[]>("inspect_local", { paths });
      await queue(items.map(item => ({
        source: localEndpoint(item.path), destination: remoteEndpoint({ ...target, path: join(target.path, item.name) }),
        directory: item.directory, action: "copy", conflict,
      })));
    } catch (e) { notify(errorText(e), true); }
  }
  nativeDrop.current = {
    target(x, y) {
      if (!enabled || !activeFolder || dialog) return null;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !list.current?.contains(hit)) return null;
      return hit.closest<HTMLElement>("[data-folder-key]")?.dataset.folderKey ?? "";
    },
    upload(paths, key) {
      if (key === null || !paths.length) {
        notify(t("file.dropUnavailable"), true);
        return;
      }
      if (key === "") {
        void upload(paths);
        return;
      }
      const folder = currentFiles.find(item => item.IsDir && keyOf(item) === key);
      if (folder && verify([folder])) void upload(paths, locationFor(folder));
    },
  };
  async function chooseUpload(folders: boolean) {
    try { await upload(await pick(folders ? "folders" : "files", indonesian)); }
    catch (e) { notify(errorText(e), true); }
  }
  async function download(items: FileItem[], choose = false) {
    if (!verify(items)) return;
    try {
      const directory = (!choose && settings.downloadDirectory) || (await pick("folder", indonesian))[0];
      if (!directory) return;
      await queue(items.map(item => ({
        source: remoteEndpoint(locationFor(item)), destination: localEndpoint(localJoin(directory, item.Name)),
        directory: item.IsDir, action: "copy", conflict,
        driveFileId: !item.IsDir && item.Size > 0 && item.Size < 128 * 1024 * 1024 ? item.ID || undefined : undefined,
      })));
    } catch (e) { notify(errorText(e), true); }
  }
  function storeSelection(items: FileItem[], action: Clipboard["action"]) {
    if (!verify(items)) return;
    setClipboard({ action, items: items.map(item => ({ location: locationFor(item), name: item.Name, directory: item.IsDir })) });
    notify(t(action === "copy" ? "file.copyCount" : "file.cutCount", { count: items.length }));
  }
  async function paste(contents = clipboard, target = location) {
    if (!contents || viewingDrives) return;
    try {
      await queue(contents.items.map(item => ({
        source: remoteEndpoint(item.location), destination: remoteEndpoint({ ...target, path: join(target.path, item.name) }),
        directory: item.directory, action: contents.action, conflict,
      })));
      if (contents === clipboard && contents.action === "move") setClipboard(null);
    } catch (e) { notify(errorText(e), true); }
  }
  function show(next: Dialog) {
    setMenu(null);
    setFormError("");
    setPreview(null);
    setName(next.kind === "rename" ? next.item.Name : "");
    setDialog(next);
  }
  function open(item: FileItem) {
    if (!verify([item])) return;
    if (item.IsDir) navigate(locationFor(item)); else show({ kind: "preview", item });
  }
  async function submit() {
    if (!dialog || busy) return;
    setBusy(true);
    setFormError("");
    try {
      if (dialog.kind === "folder") {
        await call("new_folder", { location, name: name.trim() });
        notify(t("file.folderCreated"));
        setRefresh(n => n + 1);
      } else if (dialog.kind === "rename") {
        if (name.trim() !== dialog.item.Name) {
          await queue([{
            source: remoteEndpoint(locationFor(dialog.item)),
            destination: remoteEndpoint({ ...location, path: join(location.path, name.trim()) }),
            directory: dialog.item.IsDir, action: "move", conflict: "fail",
          }]);
        }
      } else if (dialog.kind === "delete") {
        const items = dialog.items.map(item => ({ location: locationFor(item), directory: item.IsDir, id: item.ID }));
        await call("delete_items", { items, permanent: account.type !== "drive" });
        notify(account.type === "drive" ? t("file.trashed") : t("file.deleted"));
        setSelected(new Set());
        setRefresh(n => n + 1);
      }
      setDialog(null);
    } catch (e) {
      setFormError(errorText(e));
      if (dialog.kind === "delete") setRefresh(n => n + 1);
    } finally { setBusy(false); }
  }
  function closeMenu(restore = false) {
    setMenu(null);
    if (restore && contextOrigin.current?.isConnected) contextOrigin.current.focus();
  }
  useEffect(() => {
    if (!menu) return;
    menuElement.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const close = (e: PointerEvent) => { if (!menuElement.current?.contains(e.target as Node)) setMenu(null); };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!enabled || dialog || target?.closest("input, textarea, select, [contenteditable=true]")) return;
      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.key === "Escape") {
        if (menu) closeMenu(true); else setSelected(new Set());
        return;
      }
      if (event.altKey && event.key === "ArrowLeft") { event.preventDefault(); travel(cursor - 1); }
      else if (event.altKey && event.key === "ArrowRight") { event.preventDefault(); travel(cursor + 1); }
      else if (event.key === "F5" || (modifier && key === "r")) { event.preventDefault(); setRefresh(n => n + 1); }
      else if (modifier && key === "f") { event.preventDefault(); searchInput.current?.focus(); }
      else if (viewingDrives || menu) return;
      else if (modifier && key === "a") { event.preventDefault(); setSelected(new Set(visibleKeys)); }
      else if (modifier && key === "c") { event.preventDefault(); if (!window.getSelection()?.toString()) storeSelection(selectedItems, "copy"); }
      else if (modifier && key === "x") { event.preventDefault(); storeSelection(selectedItems, "move"); }
      else if (modifier && key === "v") { event.preventDefault(); void paste(); }
      else if (event.key === "F2" && selectedItems.length === 1 && verify(selectedItems)) {
        event.preventDefault(); show({ kind: "rename", item: selectedItems[0] });
      } else if (event.key === t("file.delete") && verify(selectedItems)) {
        event.preventDefault(); show({ kind: "delete", items: selectedItems });
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const crumbs = location.path ? location.path.split("/") : [];
  const rootLabel = location.driveId ? drives?.find(drive => drive.id === location.driveId)?.name || t("file.sharedDrive")
    : shared ? t("nav.shared") : account.type === "drive" ? t("nav.drive") : t("nav.remoteFiles");
  const menuItems = menu?.item ? (selected.has(keyOf(menu.item)) ? selectedItems : [menu.item]) : [];
  const menuDisabled = menuItems.some(item => duplicatePaths.has(item.Path));
  const start = layout === "list" ? Math.max(0, Math.floor(scroll.top / ROW_HEIGHT) - OVERSCAN) : 0;
  const end = layout === "list" ? Math.min(visible.length, start + Math.ceil(scroll.height / ROW_HEIGHT) + 2 * OVERSCAN) : limit;

  return <div className="browser">
    <div className="browser-header">
      <div className="breadcrumbs">
        <IconButton label={t("file.back")} disabled={cursor === 0} onClick={() => travel(cursor - 1)}><ArrowLeft size={17} /></IconButton>
        <IconButton label={t("file.forward")} disabled={cursor === stack.length - 1} onClick={() => travel(cursor + 1)}><ArrowRight size={17} /></IconButton>
        <IconButton label={t("file.refresh")} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={16} /></IconButton>
        <nav aria-label={t("file.path")}>
          {location.driveId && <><button onClick={() => navigate({ remote: account.name, path: "" })}>{t("nav.shared")}</button><ChevronRight size={13} /></>}
          <button onClick={() => navigate({ ...location, path: "" })} aria-current={!crumbs.length ? "page" : undefined}>{rootLabel}</button>
          {crumbs.map((part, i) => <span className="crumb" key={i}><ChevronRight size={13} />
            <button onClick={() => navigate({ ...location, path: crumbs.slice(0, i + 1).join("/") })}
              aria-current={i === crumbs.length - 1 ? "page" : undefined}>{part}</button></span>)}
        </nav>
      </div>
      {!viewingDrives && <div className="command-bar">
        <button className="primary" disabled={!activeFolder} onClick={() => void chooseUpload(false)}><ArrowUpFromLine size={16} /> {t("file.uploadFiles")}</button>
        <button disabled={!activeFolder} onClick={() => void chooseUpload(true)}><FolderOpen size={16} /> {t("file.uploadFolders")}</button>
        <button disabled={!activeFolder} onClick={() => show({ kind: "folder" })}><FolderPlus size={16} /> {t("file.newFolder")}</button>
        <div className="spacer" />
        <label className="search"><Search size={16} /><input ref={searchInput} aria-label={t("file.search")} placeholder={t("file.search")}
          value={query} onChange={e => { setQuery(e.target.value); setLimit(PAGE_SIZE); list.current?.scrollTo(0, 0); }} /></label>
        <div className="segmented" aria-label={t("file.layout")}>
          <IconButton label={t("file.list")} aria-pressed={layout === "list"} onClick={() => { setLayout("list"); localStorage.setItem("fileLayout", "list"); }}><List size={17} /></IconButton>
          <IconButton label={t("file.grid")} aria-pressed={layout === "grid"} onClick={() => { setLayout("grid"); localStorage.setItem("fileLayout", "grid"); }}><LayoutGrid size={16} /></IconButton>
        </div>
      </div>}
      {!viewingDrives && <div className="selection-bar">
        <label className="check"><input type="checkbox" checked={allSelected} disabled={!visible.length} onChange={selectAll} aria-label={t("file.selectMatching")} />
          <span>{selectedItems.length ? t("file.selected", { count: selectedItems.length }) : t("file.selectAll")}</span></label>
        <IconButton label={t("file.downloadSelection")} disabled={!selectedItems.length || anyDuplicate} onClick={() => void download(selectedItems)}><ArrowDownToLine size={17} /></IconButton>
        <IconButton label={t("file.copyShortcut")} disabled={!selectedItems.length || anyDuplicate} onClick={() => storeSelection(selectedItems, "copy")}><Copy size={16} /></IconButton>
        <IconButton label={t("file.cutShortcut")} disabled={!selectedItems.length || anyDuplicate} onClick={() => storeSelection(selectedItems, "move")}><Scissors size={16} /></IconButton>
        <IconButton label={t("file.pasteShortcut")} disabled={!clipboard || !activeFolder} onClick={() => void paste()}><ClipboardPaste size={16} /></IconButton>
        <IconButton label={account.type === "drive" ? t("file.trashSelection") : t("file.deleteSelection")} disabled={!selectedItems.length || anyDuplicate}
          onClick={() => show({ kind: "delete", items: selectedItems })}><Trash2 size={16} /></IconButton>
        <div className="spacer" />
        <label className="collision-setting">{t("file.conflict")} <select aria-label={t("file.conflictLabel")} value={conflict} onChange={e => setConflict(e.target.value as Conflict)}>
          <option value="skip">{t("file.skip")}</option><option value="overwrite">{t("file.overwrite")}</option><option value="rename">{t("file.keepBoth")}</option>
        </select></label>
      </div>}
    </div>
    {error && <div className="browser-error"><ErrorBanner message={error} /><button onClick={() => setRefresh(n => n + 1)}>{t("action.retry")}</button></div>}
    <div className={"file-surface" + (enabled && activeFolder && hoverTarget === "" ? " dropping" : "")} ref={list}
      onScroll={event => setScroll({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
      onContextMenu={event => {
        if ((event.target as HTMLElement).closest("input, textarea, [contenteditable=true]")) return;
        event.preventDefault();
        if (!viewingDrives && !error) {
          contextOrigin.current = document.activeElement as HTMLElement | null;
          setMenu({ x: event.clientX, y: event.clientY, item: null });
        }
      }}>
      {loading && !currentFiles.length && <Skeleton label={t("file.loadingFolder")} />}
      {!loading && !error && viewingDrives && (drives?.length ? <div className="drive-list">
        {drives.map(drive => <button key={drive.id} onClick={() => navigate({ ...location, driveId: drive.id })}><HardDrive size={20} />{drive.name}<ChevronRight size={16} /></button>)}
      </div> : <Empty icon={<HardDrive size={34} />} title={t("file.noShared")} />)}
      {!viewingDrives && !loading && !error && !visible.length && <Empty icon={query ? <Search size={34} /> : <FolderOpen size={34} />}
        title={query ? t("file.noMatch") : t("file.empty")}>
        {query ? <button onClick={() => setQuery("")}>{t("file.clearSearch")}</button> : <p>{t("file.drop")}</p>}
      </Empty>}
      {!viewingDrives && visible.length > 0 && <div className={layout === "grid" ? "file-grid" : "file-list"} role="group" aria-label={t("file.items")}>
        {layout === "list" && <div className="file-columns">
          <span />
          {(["name", "type", "size", "date"] as const).map(column => <button key={column} onClick={() => changeSort(column)} aria-pressed={column === sort}>
            {t(`file.${column}`)} {column === sort ? (ascending ? "↑" : "↓") : ""}
          </button>)}
        </div>}
        {layout === "grid" && <div className="grid-sort"><label>{t("file.sort")} <select value={sort} onChange={e => changeSort(e.target.value as Sort)}>
          <option value="name">{t("file.name")}</option><option value="type">{t("file.type")}</option><option value="size">{t("file.size")}</option><option value="date">{t("file.date")}</option>
        </select></label><button aria-label={ascending ? t("file.sortDesc") : t("file.sortAsc")} onClick={() => setAscending(value => !value)}>{ascending ? "↑" : "↓"}</button></div>}
        {layout === "list" && start > 0 && <div aria-hidden="true" style={{ height: start * ROW_HEIGHT }} />}
        {visible.slice(start, end).map(item => {
          const key = keyOf(item);
          const marked = selected.has(key);
          return <div key={key} className={"file-row" + (marked ? " selected" : "") +
            (enabled && activeFolder && hoverTarget === key ? " drop-folder" : "")} data-folder-key={item.IsDir ? key : undefined}
            onClick={event => select(item, event.shiftKey ? "range" : event.ctrlKey || event.metaKey ? "toggle" : "only")}
            onDoubleClick={() => open(item)}
            onContextMenu={event => {
              event.preventDefault(); event.stopPropagation();
              if (!marked) select(item, "only");
              contextOrigin.current = event.currentTarget.querySelector("button");
              setMenu({ x: event.clientX, y: event.clientY, item });
            }}
            draggable={!duplicatePaths.has(item.Path)}
            onDragStart={event => {
              const items = marked ? selectedItems : [item];
              if (!verify(items)) { event.preventDefault(); return; }
              event.dataTransfer.effectAllowed = "copyMove";
              internalDrag.current = {
                action: "move", items: items.map(entry => ({ location: locationFor(entry), name: entry.Name, directory: entry.IsDir })),
              };
              event.dataTransfer.setData("application/x-rtm-items", "1");
            }}
            onDragEnd={() => { internalDrag.current = null; }}
            onDragOver={event => { if (item.IsDir && internalDrag.current) event.preventDefault(); }}
            onDrop={event => {
              const items = internalDrag.current;
              if (!item.IsDir || !items || !verify([item])) return;
              event.preventDefault();
              internalDrag.current = null;
              void paste({ ...items, action: event.ctrlKey ? "copy" : "move" }, locationFor(item));
            }}>
            <input type="checkbox" checked={marked} aria-label={t("file.select", { name: item.Name })}
              onClick={e => e.stopPropagation()} onChange={() => select(item, "toggle")} />
            <button className="file-name" title={item.Name} onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); open(item); }
              if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                contextOrigin.current = e.currentTarget;
                if (!marked) select(item, "only");
                setMenu({ x: rect.left, y: rect.bottom, item });
              }
            }} onClick={e => { if (e.detail === 0) { e.stopPropagation(); open(item); } }}>
              {layout === "grid" && enabled && !dialog && account.type === "drive" && settings.previewThumbnails &&
                item.ID && /^(image\/|video\/|application\/pdf$)/.test(item.MimeType)
                ? <Thumbnail remote={account.name} id={item.ID} modified={item.ModTime}
                    paused={settings.prioritizeTransfers && transferActive} />
                : formatName(item)}<span>{item.Name}</span>
              {duplicatePaths.has(item.Path) && <small title={t("file.duplicateName")}>{t("file.duplicate")}</small>}
            </button>
            <span className="file-type">{typeName(item)}</span><span className="file-size">{item.IsDir ? "—" : bytes(item.Size)}</span>
            <span className="file-date">{dateTime(item.ModTime)}</span>
          </div>;
        })}
        {layout === "list" && end < visible.length && <div aria-hidden="true" style={{ height: (visible.length - end) * ROW_HEIGHT }} />}
        {layout === "grid" && limit < visible.length && <button className="more-files" ref={sentinel} onClick={() => setLimit(n => n + PAGE_SIZE)}>{t("file.more")}</button>}
      </div>}
    </div>
    <footer className="browser-status">
      {loading ? <><Spinner /> {t("file.loading")}</> : viewingDrives ? t("file.sharedCount", { count: drives?.length ?? 0 }) : countItems(visible.length)}
      <span className="spacer" />
      {clipboard && <span title={clipboardSource + " → " + clipboardTarget}>{t(clipboard.action === "move" ? "file.cutCount" : "file.copyCount", { count: clipboard.items.length })} · {clipboardSource} → {clipboardTarget}</span>}
    </footer>
    {menu && <div ref={menuElement} className="context-menu" role="menu"
      style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 230)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 280)) }}
      onKeyDown={e => {
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const buttons = Array.from(menuElement.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        if (!buttons.length) return;
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length].focus();
      }}>
      {menu.item ? <>
        <button role="menuitem" disabled={menuDisabled} onClick={() => { closeMenu(true); open(menu.item!); }}>{menu.item.IsDir ? t("file.openFolder") : t("file.preview")}</button>
        <button role="menuitem" disabled={menuDisabled} onClick={() => { closeMenu(true); void download(menuItems, true); }}><ArrowDownToLine size={15} /> {t("file.downloadTo")}</button>
        <button role="menuitem" disabled={menuDisabled} onClick={() => { closeMenu(true); storeSelection(menuItems, "copy"); }}><Copy size={15} /> {t("transfer.copy")}</button>
        <button role="menuitem" disabled={menuDisabled} onClick={() => { closeMenu(true); storeSelection(menuItems, "move"); }}><Scissors size={15} /> {t("file.cut")}</button>
        <button role="menuitem" disabled={menuItems.length !== 1 || menuDisabled} onClick={() => show({ kind: "rename", item: menu.item! })}><Pencil size={15} /> {t("file.rename")}</button>
        <button role="menuitem" onClick={() => show({ kind: "details", item: menu.item! })}><Info size={15} /> {t("file.properties")}</button>
        {account.type === "drive" && menu.item.ID && menuItems.length === 1 &&
          <button role="menuitem" onClick={() => show({ kind: "share", item: menu.item! })}><Share2 size={15} /> {t("sharing.title")}</button>}
        <button role="menuitem" className="danger-text" disabled={menuDisabled} onClick={() => show({ kind: "delete", items: menuItems })}>
          <Trash2 size={15} /> {account.type === "drive" ? t("file.trash") : t("file.delete")}</button>
      </> : <>
        <button role="menuitem" onClick={() => show({ kind: "folder" })}><FolderPlus size={15} /> {t("file.newFolder")}</button>
        <button role="menuitem" onClick={() => { closeMenu(true); void chooseUpload(false); }}><ArrowUpFromLine size={15} /> {t("file.uploadFiles")}</button>
        <button role="menuitem" disabled={!clipboard} onClick={() => { closeMenu(true); void paste(); }}><ClipboardPaste size={15} /> {t("file.paste")}</button>
      </>}
    </div>}
    {enabled && dialog?.kind === "share" && <Suspense fallback={null}><SharingDialog item={{ remote: account.name, id: dialog.item.ID }}
      name={dialog.item.Name} onClose={() => setDialog(null)} notify={notify} /></Suspense>}
    {enabled && dialog?.kind === "preview" && account.type === "drive" &&
      <Suspense fallback={null}><DrivePreview remote={account.name} id={dialog.item.ID} name={dialog.item.Name}
        paused={settings.prioritizeTransfers && transferActive} onClose={() => setDialog(null)}
        onDownload={() => void download([dialog.item], true)} /></Suspense>}
    {dialog && dialog.kind !== "share" && !(dialog.kind === "preview" && account.type === "drive") &&
      <Modal title={dialog.kind === "folder" ? t("file.newFolder") : dialog.kind === "rename" ? t("file.rename")
      : dialog.kind === "delete" ? (account.type === "drive" ? t("file.trashTitle") : t("file.deleteTitle")) : dialog.item.Name}
      busy={busy} onClose={() => setDialog(null)}>
      {formError && <ErrorBanner message={formError} />}
      {(dialog.kind === "folder" || dialog.kind === "rename") && <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <label>{t("file.name")}<input autoFocus required value={name} onChange={e => setName(e.target.value)} maxLength={255} /></label>
        <div className="dialog-actions"><button type="button" disabled={busy} onClick={() => setDialog(null)}>{t("action.cancel")}</button>
          <button className="primary" disabled={busy || !name.trim() || /[\\/]/.test(name)}>{busy && <Spinner />}{dialog.kind === "folder" ? t("file.createFolder") : t("file.rename")}</button></div>
      </form>}
      {dialog.kind === "delete" && <><p>{t(account.type === "drive" ? "file.trashHelp" : "file.deleteHelp", { items: countItems(dialog.items.length) })}</p>
        <div className="dialog-actions"><button autoFocus disabled={busy} onClick={() => setDialog(null)}>{t("action.cancel")}</button>
          <button className="danger" disabled={busy} onClick={() => void submit()}>{busy && <Spinner />}{account.type === "drive" ? t("file.trash") : t("file.deletePermanently")}</button></div></>}
      {dialog.kind === "preview" && (preview ? (preview.mime === "text/plain" ? <pre className="preview-text">{preview.data}</pre>
        : <img className="preview-image" alt={dialog.item.Name} src={"data:" + preview.mime + ";base64," + preview.data} />)
        : !formError && <Skeleton count={3} label={t("file.loadingPreview")} />)}
      {dialog.kind === "details" && <dl className="properties">
        <dt>{t("file.location")}</dt><dd>{rootLabel + " / " + locationFor(dialog.item).path}</dd>
        <dt>{t("file.type")}</dt><dd>{dialog.item.IsDir ? t("file.folder") : dialog.item.MimeType || typeName(dialog.item)}</dd>
        <dt>{t("file.size")}</dt><dd>{dialog.item.IsDir ? "—" : bytes(dialog.item.Size)}</dd>
        <dt>{t("file.date")}</dt><dd>{dateTime(dialog.item.ModTime)}</dd>
        {dialog.item.ID && <><dt>{t("file.id")}</dt><dd>{dialog.item.ID}</dd></>}
      </dl>}
    </Modal>}
  </div>;
});

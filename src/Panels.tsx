import { memo, useEffect, useState, type FormEvent } from "react";
import { Activity, ChevronDown, ChevronUp, Clock3, Cloud, ExternalLink, FolderOpen, HardDrive, History, Info, Plus, Pause, Play, RefreshCw, Trash2, UserRound, X } from "lucide-react";
import {
  accountLabel, call, endpointName, errorText, isActive, pick,
  type Account, type Endpoint, type EngineInfo, type Job, type Picker, type Remote, type Settings,
} from "./api";
import { useI18n } from "./i18n";
import { Empty, ErrorBanner, IconButton, Modal, ProgressBar, Spinner } from "./ui";
import { FileKindIcon } from "./FileKindIcon";

type Profiles = { remotes: Remote[]; accounts: Record<string, Account> };
type Notify = (message: string, error?: boolean) => void;

export function Avatar({ account, remote }: { account?: Account; remote?: Remote }) {
  const photo = account?.identity?.photo;
  const [failed, setFailed] = useState<string | null>(null);
  const name = account?.identity?.name || account?.identity?.email;
  return <span className="avatar" aria-hidden="true">{photo && failed !== photo
    ? <img src={photo} alt="" referrerPolicy="no-referrer" onError={() => setFailed(photo)} />
    : name ? name.split(/\s+/).slice(0, 2).map(part => part[0]?.toUpperCase()).join("") : remote?.type === "drive" ? <UserRound size={17} /> : <Cloud size={17} />}</span>;
}

export function Storage({ account, loading = false }: { account?: Account; loading?: boolean }) {
  const { t, bytes, percent, error } = useI18n();
  const quotaError = account?.quotaError ? error(account.quotaError) : undefined;
  if (loading && !account) return <div className="storage muted"><Spinner /> {t("storage.checking")}</div>;
  if (!account?.quota || Object.values(account.quota).every(value => value == null)) {
    return <div className="storage muted" title={quotaError}>{t("storage.unavailable")}</div>;
  }
  const q = account.quota;
  const used = q.used != null ? q.used + (q.other ?? 0) : q.total != null && q.free != null ? Math.max(0, q.total - q.free) : null;
  const fraction = q.total && used != null ? used / q.total : null;
  return <div className="storage" title={quotaError}>
    <div className="storage-title"><HardDrive size={15} /> {t(quotaError ? "storage.stale" : "storage.title")}
      {fraction != null && <span className="storage-percent">{percent.format(fraction)}</span>}</div>
    {fraction != null && <ProgressBar value={fraction * 100} label={t("storage.used")} />}
    <dl><div><dt>{t("storage.used")}</dt><dd>{bytes(used)}</dd></div>
      <div><dt>{t("storage.total")}</dt><dd>{account.unlimited ? t("storage.unlimited") : bytes(q.total)}</dd></div>
      <div><dt>{t("storage.free")}</dt><dd>{account.unlimited ? t("storage.unlimited") : bytes(q.free == null ? null : Math.max(0, q.free))}</dd></div></dl>
  </div>;
}

function displayOrder(jobs: Job[]) {
  const rank = (job: Job) => job.status === "running" ? 0 : job.status === "preparing" ? 1 : job.status === "queued" ? 2 : job.status === "paused" ? 3 : job.status === "completed" ? 5 : 4;
  return [...jobs].sort((a, b) => rank(a) - rank(b));
}

function isUpload(job: Job) {
  return job.request.source.kind === "local" && job.request.destination.kind === "remote";
}

function finishingTransfer(job: Job) {
  const { bytes, totalBytes } = job.progress;
  return isUpload(job) && job.status === "running" && totalBytes > 0 && bytes >= totalBytes;
}

function TransferSummary({ jobs, ring = false }: { jobs: Job[]; ring?: boolean }) {
  const { t, percent, bytes, duration, indonesian } = useI18n();
  const active = jobs.filter(isActive);
  if (!active.length) return null;
  // Recover the continuous busy session, including jobs that finished while
  // another job was queued or running. Exclude unrelated older history.
  let start = Math.min(...active.map(job => job.created));
  const terminal = jobs.filter(job => !isActive(job) && job.ended != null)
    .sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0));
  for (const job of terminal) {
    if ((job.ended ?? 0) >= start) start = Math.min(start, job.created);
  }
  const session = jobs.filter(job => isActive(job) || (job.ended != null && job.ended >= start));
  const included = session.filter(job => isActive(job) || job.status === "completed");
  const queued = active.filter(job => job.status === "queued").length;
  const completed = included.filter(job => job.status === "completed").length;
  const unknown = included.some(job => !(job.progress.totalBytes > 0) && job.status !== "completed");
  const finishing = active.some(finishingTransfer);
  const size = (job: Job) => Math.max(0, job.progress.totalBytes, job.status === "completed" ? job.progress.bytes : 0);
  const total = included.reduce((sum, job) => sum + size(job), 0);
  const done = included.reduce((sum, job) => sum + (job.status === "completed" ? size(job) : Math.min(size(job), Math.max(0, job.progress.bytes))), 0);
  const fraction = !unknown && !finishing && total > 0 ? Math.min(0.999, done / total) : null;
  const speed = active.reduce((sum, job) => sum + (job.status === "running" && !finishingTransfer(job) ? Math.max(0, job.progress.speed) : 0), 0);
  const eta = !unknown && !finishing && speed > 0 && total > done ? (total - done) / speed : null;
  if (ring) {
    const label = fraction == null ? (indonesian ? "Menghitung atau finalisasi" : "Preparing or finalizing") : percent.format(fraction);
    return <svg width={32} height={32} viewBox="0 0 36 36" style={{ flexShrink: 0 }} role="progressbar" aria-label={t("transfer.overall")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={fraction == null ? undefined : fraction * 100}>
      <title>{label}</title>
      <circle cx={18} cy={18} r={15} fill="none" stroke="currentColor" opacity={0.18} strokeWidth={2.5} />
      <circle cx={18} cy={18} r={15} fill="none" stroke="#3b82f6" strokeWidth={2.5} pathLength={100} strokeDasharray={`${fraction == null ? 0 : fraction * 100} 100`} strokeLinecap="round" transform="rotate(-90 18 18)" />
      <text x={18} y={18} dominantBaseline="central" textAnchor="middle" fontSize={10} fontWeight={600} fill="currentColor">{fraction == null ? "…" : `${Math.floor(fraction * 100)}%`}</text>
    </svg>;
  }
  return <div className="transfer-overview">
    <div style={{ flexWrap: "wrap" }}><strong>{t("transfer.active", { count: active.length })}</strong>
      {!!queued && <span>{t("transfer.queueCount", { count: queued })}</span>}
      {!!completed && <span>{completed} {indonesian ? "selesai" : "completed"}</span>}
      {fraction != null && <span>{percent.format(fraction)}</span>}</div>
    <ProgressBar label={t("transfer.overall")} value={fraction == null ? null : fraction * 100} />
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", alignItems: "center" }}>
      <span>{bytes(done)} / {unknown ? (indonesian ? "belum diketahui" : "unknown") : bytes(total)}</span>
      {speed > 0 && <span title={t("transfer.speedHint")}>{t("transfer.speed", { amount: bytes(speed) })}</span>}
      {eta != null && <span title={t("transfer.etaHint")}>~ {duration(eta)}</span>}
      {finishing && <span>{indonesian ? "Finalisasi" : "Finalizing"}</span>}
    </div>
  </div>;
}

const TransferRow = memo(function TransferRow({ job, remotes, accounts, notify, compact, historyRow }: Profiles & { job: Job; notify: Notify; compact?: boolean; historyRow?: boolean }) {
  const { t, bytes, duration, dateTime, percent, error, indonesian } = useI18n();
  const [pending, setPending] = useState(false);
  const { progress: p, status } = job;
  const name = endpointName(job.request.source);
  const finishing = finishingTransfer(job);
  const fraction = !finishing && p.totalBytes > 0 ? Math.min(1, p.bytes / p.totalBytes) : null;
  const seconds = job.elapsedSeconds ?? 0;
  const effectiveSpeed = isUpload(job) && status === "completed" && p.bytes > 0 &&
    p.errors === 0 && !job.logs.length && seconds > 0 ? p.bytes / seconds : null;
  const verb = job.request.action === "move" ? "transfer.move" : job.request.source.kind === "local" ? "transfer.upload"
    : job.request.destination.kind === "local" ? "transfer.download" : "transfer.copy";
  function label(endpoint: Endpoint) {
    if (endpoint.kind === "local") return t("transfer.local");
    const remote = remotes.find(item => item.name === endpoint.location.remote);
    const account = accounts[endpoint.location.remote];
    const title = accountLabel(remote, account, t("account.google"));
    const email = account?.identity?.email;
    return email && email !== title ? title + " (" + email + ")" : title;
  }
  async function action(command: "pause_transfer" | "cancel_transfer" | "retry_transfer" | "open_download_location") {
    setPending(true);
    try {
      await call(command, { id: job.id });
      if (command === "retry_transfer") notify(t("transfer.again"));
    } catch (e) { notify(errorText(e), true); }
    finally { setPending(false); }
  }
  const route = t("transfer.route", { operation: t(verb), source: label(job.request.source), destination: label(job.request.destination) });
  return <article className="transfer-row">
    <div className="transfer-title">
      <div className={"transfer-icon" + (compact ? " compact-file-icon" : "")}><FileKindIcon name={name} directory={job.request.directory} size={compact ? 16 : 21} /></div>
      <div className="transfer-name"><strong title={name}>{name}</strong><small title={route}>{route}</small></div>
      <span className={"job-state " + status}>{status === "paused" ? (indonesian ? "Dijeda" : "Paused") : t(finishing ? "transfer.finishing" : `transfer.${status}`)}</span>
      {isActive(job) && status !== "paused" && job.request.action === "copy" && job.request.conflict === "skip" && !finishing && <IconButton label={indonesian ? "Jeda" : "Pause"} disabled={pending} onClick={() => void action("pause_transfer")}><Pause size={15}/></IconButton>}
      {status === "paused" && <IconButton label={indonesian ? "Lanjutkan" : "Resume"} disabled={pending} onClick={() => void action("retry_transfer")}><Play size={15}/></IconButton>}
      {isActive(job) && <IconButton label={t("transfer.cancel", { name })} disabled={pending}
        onClick={() => void action("cancel_transfer")}><X size={17} /></IconButton>}
      {(status === "failed" || status === "cancelled" || status === "interrupted") && <IconButton
        label={t("action.retry")} disabled={pending} onClick={() => void action("retry_transfer")}><RefreshCw size={15} /></IconButton>}
    </div>
    {!historyRow && (status === "running" || status === "preparing" || fraction != null) &&
      <ProgressBar label={t("transfer.progress", { name })} value={fraction == null ? null : fraction * 100} />}
    <div className="transfer-meta">
      {fraction != null && <span>{percent.format(fraction)}</span>}
      {(status === "running" || p.totalBytes > 0) && <span>{bytes(p.bytes)} / {bytes(p.totalBytes || null)}</span>}
      {status === "running" && !finishing && <>{p.speed > 0 && <span title={t("transfer.speedHint")}>{t("transfer.speed", { amount: bytes(p.speed) })}</span>}
        {p.eta != null && p.eta > 0 && p.bytes > 0 &&
          <span title={t("transfer.etaHint")}><Clock3 size={13} /> {duration(p.eta)}</span>}</>}
      {effectiveSpeed != null && <span>{t("transfer.effectiveSpeed", { amount: bytes(effectiveSpeed) })}</span>}
      {!!(p.totalTransfers || p.transfers) && <span>{p.totalTransfers
        ? t("transfer.filesTotal", { count: p.transfers, total: p.totalTransfers }) : t("transfer.files", { count: p.transfers })}</span>}
      {job.failedFiles > 0 && <span className="danger-text">{t("transfer.failedFiles", { count: job.failedFiles })}</span>}
      {p.errors > 0 && <span>{t("transfer.errors", { count: p.errors })}</span>}
      {!compact && job.ended && <span>{dateTime(job.ended)}</span>}
      {job.output && job.output !== endpointName(job.request.destination) && <span>{error(job.output)}</span>}
      {status === "completed" && job.request.destination.kind === "local" &&
        <button className="text-button" onClick={() => void action("open_download_location")} disabled={pending}>{t("transfer.showFolder")}</button>}
    </div>
    {!compact && job.request.directory && !!p.transferring?.length && <details className="log-details"><summary>{t("transfer.files", { count: p.transferring.length })}</summary>{p.transferring.map((file, index) => <div className="file-progress" key={file.name + index}>
      <span title={file.name}>{file.name}</span><span>{bytes(file.bytes)} / {bytes(file.size)}</span>
      <ProgressBar label={t("transfer.progress", { name: file.name })}
        value={file.size > 0 && (!isUpload(job) || file.bytes < file.size) ? file.percentage : null} />
    </div>)}</details>}
    {!!job.logs.length && <details className="log-details"><summary>{t("transfer.log")}</summary><pre>{job.logs.map(error).join("\n")}</pre></details>}
  </article>;
});

export function NetworkMonitor() {
  const { indonesian } = useI18n();
  type Adapter = import("./api").NetworkAdapter;
  type Sample = { adapter: Adapter; down: number | null; up: number | null };
  const [rows, setRows] = useState<Sample[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    let busy = false;
    let previous = new Map<string, { adapter: Adapter; time: number }>();
    async function refresh() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const adapters = await call<Adapter[]>("network_adapters");
        const time = performance.now();
        const next = new Map<string, { adapter: Adapter; time: number }>();
        const samples = adapters.filter(a => [6, 71, 243, 244].includes(a.interfaceType)).map(adapter => {
          const old = previous.get(adapter.id);
          next.set(adapter.id, { adapter, time });
          const rate = (value: number | null, before: number | null | undefined) =>
            adapter.connected && old?.adapter.connected && value != null && before != null && value >= before && time > old.time
              ? (value - before) * 8 / ((time - old.time) / 1000) / 1000000 : null;
          return { adapter, down: rate(adapter.receivedBytes, old?.adapter.receivedBytes), up: rate(adapter.sentBytes, old?.adapter.sentBytes) };
        });
        previous = next;
        if (active) { setRows(samples); setError(false); }
      } catch { previous.clear(); if (active) { setRows([]); setError(true); } }
      finally { busy = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  const fmt = (v: number | null) => v == null ? "—" : `${v.toFixed(2)} Mbps`;
  const visible = rows.filter(r => r.adapter.eligible);
  const total = (key: "down" | "up") => visible.some(r => r[key] != null) ? visible.reduce((sum, r) => sum + (r[key] ?? 0), 0) : null;
  return <details className="network-monitor compact-network">
    <summary className="network-monitor-heading"><Activity size={16} /><strong>{indonesian ? "Jaringan" : "Network"}</strong><small title={indonesian ? "Trafik sistem" : "System traffic"}>{visible.length} {indonesian ? "terhubung" : "connected"}</small><span className="network-rates">↓ {fmt(total("down"))} · ↑ {fmt(total("up"))}</span></summary>
    {error && <small>{indonesian ? "Statistik tidak tersedia" : "Statistics unavailable"}</small>}
    <div style={{display:"flex", flexWrap:"wrap", gap:"6px 18px"}}>
      {visible.map(({adapter:a,down,up}) => <span key={a.id} title={a.ipv4.join(", ")} style={{fontSize:12, whiteSpace:"nowrap"}}><strong>{a.name}</strong> · ↓ {fmt(down)} · ↑ {fmt(up)}</span>)}
    </div>
  </details>;
}

export function TransfersPanel({ jobs, history, remotes, accounts, notify, onDelete }: Profiles & { jobs: Job[]; history: boolean; notify: Notify; onDelete: (ids: number[]) => Promise<void> }) {
  const { t, indonesian } = useI18n();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [pending, setPending] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = jobs.some(isActive);
  const items = jobs.filter(job => history ? !isActive(job) : isActive(job));
  const filtered = history ? items.filter(job => (filter === "all" || job.status === filter) && endpointName(job.request.source).toLowerCase().includes(query.toLowerCase())) : items;
  const last = Math.max(0, Math.ceil(filtered.length / 25) - 1);
  const current = Math.min(page, last);
  const visible = history ? filtered.slice(current * 25, current * 25 + 25) : displayOrder(filtered);
  const chosen = selected.filter(id => items.some(job => job.id === id));
  async function remove() {
    if (!pending || busy || locked) return;
    setBusy(true);
    try { await onDelete(pending); setSelected([]); setPending(null); }
    catch (e) { notify(errorText(e), true); }
    finally { setBusy(false); }
  }
  return <div className="page-scroll">
    {!history && <TransferSummary jobs={jobs} />}
    {!history && <div className="page-actions" style={{gap:8,flexWrap:"wrap"}}>
      <button disabled={busy || !jobs.some(j => isActive(j) && j.status !== "paused" && j.request.action === "copy" && j.request.conflict === "skip" && !finishingTransfer(j))} onClick={async () => {setBusy(true); try {for (const j of jobs.filter(j => isActive(j) && j.status !== "paused" && j.request.action === "copy" && j.request.conflict === "skip" && !finishingTransfer(j))) {try {await call("pause_transfer",{id:j.id});} catch(e){notify(errorText(e),true);}}} finally {setBusy(false);}}}>{indonesian ? "Jeda semua" : "Pause all"}</button>
      <button disabled={busy || !jobs.some(j => j.status === "paused")} onClick={async () => {setBusy(true); try {for (const j of jobs.filter(j => j.status === "paused")) {try {await call("retry_transfer",{id:j.id});} catch(e){notify(errorText(e),true);}}} finally {setBusy(false);}}}>{indonesian ? "Lanjutkan semua" : "Resume all"}</button>
    </div>}
    {history && <>
      <div className="page-actions" style={{flexWrap:"wrap",gap:8,alignItems:"center"}}>
        <input aria-label={indonesian ? "Cari riwayat" : "Search history"} placeholder={indonesian ? "Cari file atau folder" : "Search files or folders"} value={query} onChange={e => {setQuery(e.target.value);setPage(0);setSelected([]);}} />
        <select aria-label={indonesian ? "Filter status" : "Filter status"} value={filter} onChange={e => {setFilter(e.target.value);setPage(0);setSelected([]);}}>
          <option value="all">{indonesian ? "Semua" : "All"}</option>
          {(["completed","failed","cancelled","interrupted"] as const).map(status => <option key={status} value={status}>{t(`transfer.${status}`)}</option>)}
        </select>
        <button disabled={locked || !chosen.length} onClick={() => setPending(chosen)}><Trash2 size={15}/>{indonesian ? "Hapus pilihan" : "Delete selected"} ({chosen.length})</button>
        <button disabled={locked || !items.length} onClick={() => setPending(items.map(job => job.id))}>{indonesian ? "Hapus semua riwayat" : "Clear all history"}</button>
      </div>
      {locked && <p className="muted">{indonesian ? "Pembersihan tersedia setelah seluruh transfer selesai." : "History cleanup is available when all transfers finish."}</p>}
      <div className="page-actions" style={{alignItems:"center",gap:12}}><label style={{display:"flex",alignItems:"center",gap:8}}><input type="checkbox" checked={visible.length > 0 && visible.every(job => chosen.includes(job.id))} onChange={e => setSelected(old => e.target.checked ? [...new Set([...old,...visible.map(job => job.id)])] : old.filter(id => !visible.some(job => job.id === id)))} /> {indonesian ? "Pilih halaman ini" : "Select this page"}</label><span>{filtered.length} {indonesian ? "riwayat" : "records"}</span></div>
    </>}
    {!filtered.length && <Empty icon={history ? <History size={36} /> : <Activity size={36} />} title={t(history ? "transfer.noHistory" : "transfer.noQueue")}><p>{t(history ? "transfer.historyHelp" : "transfer.queueHelp")}</p></Empty>}
    {visible.map(job => <div key={job.id} style={history ? {display:"flex",alignItems:"flex-start",gap:12} : undefined}>
      {history && <input style={{marginTop:28,flexShrink:0}} type="checkbox" aria-label={endpointName(job.request.source)} checked={chosen.includes(job.id)} onChange={e => setSelected(old => e.target.checked ? [...old,job.id] : old.filter(id => id !== job.id))} />}
      <div style={{flex:1,minWidth:0}}><TransferRow job={job} remotes={remotes} accounts={accounts} notify={notify} historyRow={history}/></div>
      {history && <div style={{paddingTop:16}}><IconButton label={indonesian ? "Hapus riwayat" : "Delete history"} disabled={locked} onClick={() => setPending([job.id])}><Trash2 size={16}/></IconButton></div>}
    </div>)}
    {history && <div className="page-actions"><button disabled={current === 0} onClick={() => setPage(current-1)}>{indonesian ? "Sebelumnya" : "Previous"}</button><span>{current+1} / {last+1}</span><button disabled={current === last} onClick={() => setPage(current+1)}>{indonesian ? "Berikutnya" : "Next"}</button></div>}
    {pending && <Modal title={indonesian ? "Hapus riwayat?" : "Delete history?"} busy={busy} onClose={() => setPending(null)}><p>{pending.length} {indonesian ? "catatan akan dihapus. File asli dan checkpoint tidak dihapus, tetapi opsi retry dari catatan ini hilang." : "records will be removed. Original files and checkpoints remain, but retry from these records is lost."}</p><div className="dialog-actions"><button disabled={busy} onClick={() => setPending(null)}>{t("action.cancel")}</button><button className="danger" disabled={busy || locked} onClick={() => void remove()}>{indonesian ? "Hapus" : "Delete"}</button></div></Modal>}
  </div>;
}

export type PanelMode = "open" | "minimized" | "closed";

export function GlobalTransfers({ jobs, mode, setMode, clearCompleted, viewAll, remotes, accounts, notify }: Profiles & {
  jobs: Job[]; mode: PanelMode; setMode: (mode: PanelMode) => void; clearCompleted: (status: "completed" | "failed" | "cancelled" | "interrupted" | "all") => void; viewAll: () => void; notify: Notify;
}) {
  const { t, indonesian } = useI18n();
  if (!jobs.length) return null;
  const active = jobs.filter(isActive);
  if (mode === "closed") return <button className="transfer-launcher" onClick={() => setMode("open")} aria-label={t("transfer.openPanel")}>
    <Activity size={18} /> {t("nav.transfers")} {!!active.length && <span className="queue-count">{active.length}</span>}
  </button>;
  return <section className="global-transfers" aria-label={t("nav.transfers")}>
    <header>
      <div><Activity size={17} /><strong>{t("nav.transfers")}</strong>
        {!!active.length && <small>{t("transfer.active", { count: active.length })}</small>}
        {mode === "minimized" && <TransferSummary jobs={jobs} ring />}
      </div>
      <IconButton label={t(mode === "open" ? "transfer.minimizePanel" : "transfer.expandPanel")} aria-expanded={mode === "open"}
        onClick={() => setMode(mode === "open" ? "minimized" : "open")}>{mode === "open" ? <ChevronDown size={17} /> : <ChevronUp size={17} />}</IconButton>
      <IconButton label={t("transfer.closePanel")} onClick={() => setMode("closed")}><X size={16} /></IconButton>
    </header>
    {mode === "open" && <>
      <TransferSummary jobs={jobs} />
      <div className="global-transfer-list">
        {displayOrder(jobs).map(job => <TransferRow key={job.id} compact job={job} remotes={remotes} accounts={accounts} notify={notify} />)}
      </div>
      <footer><button className="text-button" onClick={viewAll}>{t("transfer.viewAll")}</button>
        {jobs.some(job => !isActive(job)) && <button className="text-button" onClick={() => clearCompleted("all")}>{indonesian ? "Bersihkan daftar" : "Clear list"}</button>}
      </footer>
    </>}
  </section>;
}

type AccountDialog = { kind: "add" } | { kind: "details" | "remove" | "revoke" | "reconnect"; remote: Remote };
type DriveOptions = { skipShortcuts: boolean; skipGoogleDocs: boolean };

export function AccountsPanel({ remotes, activeName, accounts, refresh, refreshAccount, notify }: Profiles & {
  activeName: string; refresh: (remote?: string) => Promise<void>; refreshAccount: (name: string) => Promise<void>; notify: Notify;
}) {
  const { t, error: translateError, indonesian } = useI18n();
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const [nickname, setNickname] = useState("");
  const [drive, setDrive] = useState<DriveOptions>();
  const [driveLoading, setDriveLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState<string>();
  const [configured, setConfigured] = useState<boolean>();
  const [error, setError] = useState("");
  const login = dialog?.kind === "add" || dialog?.kind === "reconnect";
  useEffect(() => {
    let current = true;
    void call<boolean>("google_login_available").then(value => { if (current) setConfigured(value); })
      .catch(e => { if (current) notify(errorText(e), true); });
    return () => { current = false; };
  }, [notify]);
  function open(next: AccountDialog) {
    setNickname(next.kind === "details" ? next.remote.description : "");
    setDrive(undefined);
    setError("");
    setDialog(next);
  }
  useEffect(() => {
    if (dialog?.kind !== "details" || dialog.remote.type !== "drive" || dialog.remote.source !== "file") return;
    let current = true;
    setDriveLoading(true);
    void call<DriveOptions>("drive_options", { name: dialog.remote.name }).then(value => { if (current) setDrive(value); })
      .catch(e => { if (current) setError(errorText(e)); })
      .finally(() => { if (current) setDriveLoading(false); });
    return () => { current = false; setDriveLoading(false); };
  }, [dialog]);
  async function refreshOne(name: string) {
    setRefreshing(name);
    try { await refreshAccount(name); }
    catch (e) { notify(errorText(e), true); }
    finally { setRefreshing(undefined); }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!dialog || busy) return;
    setBusy(true);
    setError("");
    try {
      const change = dialog.kind === "add" ? { action: "add", indonesian }
        : dialog.kind === "details" ? { action: "edit", name: dialog.remote.name, description: nickname.trim(), drive }
        : dialog.kind === "reconnect" ? { action: "reconnect", name: dialog.remote.name, indonesian }
        : { action: dialog.kind, name: dialog.remote.name };
      const connected = await call<string | null>("change_account", { change });
      await refresh(connected ?? undefined);
      setDialog(null);
      notify(t(login ? "account.signedIn" : dialog.kind === "remove" ? "account.removed"
        : dialog.kind === "revoke" ? "account.revoked" : "account.saved"));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const account = dialog && dialog.kind !== "add" ? accounts[dialog.remote.name] : undefined;
  return <div className="page-scroll">
    <div className="page-actions">
      <button className="primary" onClick={() => open({ kind: "add" })}><Plus size={16} /> {t("account.add")}</button>
      <button onClick={() => void refresh().catch(e => notify(errorText(e), true))}><RefreshCw size={15} /> {t("account.refreshList")}</button>
    </div>
    {!remotes.length && <Empty icon={<UserRound size={36} />} title={t("account.empty")}><p>{t("account.connectHelp")}</p></Empty>}
    {remotes.map(remote => {
      const info = accounts[remote.name];
      const label = accountLabel(remote, info, t("account.google"));
      return <article className="account-row" key={remote.name}>
        <Avatar account={info} remote={remote} />
        <div className="account-main">
          <strong title={label}>{label}</strong>
          {remote.description && info?.identity?.name && <span>{info.identity.name}</span>}
          {info?.identity?.email && <span title={info.identity.email}>{info.identity.email}</span>}
          <small>{t(remote.name === activeName ? "account.active" :
            remote.type !== "drive" || (info?.identity?.email && !info.identityError) ? "account.connected" : "account.identityUnavailable")}</small>
          {info?.identityError && <small>{translateError(info.identityError)}</small>}
        </div>
        {remote.type === "drive" && <Storage account={info} loading={refreshing === remote.name} />}
        <div className="button-group">
          <IconButton label={t("account.refresh")} onClick={() => void refreshOne(remote.name)} disabled={refreshing !== undefined}>
            {refreshing === remote.name ? <Spinner /> : <RefreshCw size={16} />}</IconButton>
          <IconButton label={t("account.details")} onClick={() => open({ kind: "details", remote })}><Info size={16} /></IconButton>
          {remote.source === "file" && <>
            {remote.type === "drive" && <button onClick={() => open({ kind: "reconnect", remote })}>{t("account.reconnect")}</button>}
            <IconButton label={t("account.remove")} onClick={() => open({ kind: "remove", remote })}><Trash2 size={16} /></IconButton>
          </>}
        </div>
      </article>;
    })}
    {dialog && <Modal title={t(dialog.kind === "add" ? "account.add" : dialog.kind === "details" ? "account.details"
      : dialog.kind === "remove" ? "account.removeTitle" : dialog.kind === "revoke" ? "account.revokeTitle" : "account.reconnectTitle")}
      busy={busy} onClose={() => setDialog(null)}>
      <form onSubmit={submit}>
        {error && <ErrorBanner message={error} />}
        {dialog.kind === "add" && <p><Cloud size={18} /> Google Drive</p>}
        {login && configured === false && <p role="status">{t("account.unconfigured")}</p>}
        {dialog.kind === "reconnect" && <p>{t("account.reconnectHelp")} <strong>{account?.identity?.email}</strong></p>}
        {dialog.kind === "details" && <>
          <div className="account-profile"><Avatar account={account} remote={dialog.remote} />
            <dl className="properties">
              <dt>{t("account.name")}</dt><dd>{account?.identity?.name || "—"}</dd>
              <dt>{t("account.email")}</dt><dd>{account?.identity?.email || "—"}</dd>
              <dt>{t("account.status")}</dt><dd>{account?.identityError ? translateError(account.identityError) :
                t(account?.identity?.email || dialog.remote.type !== "drive" ? "account.connected" : "account.identityUnavailable")}</dd>
            </dl>
          </div>
          <Storage account={account} />
          {dialog.remote.source === "file" && <>
            <label>{t("account.nickname")} <input autoFocus maxLength={240} value={nickname} onChange={e => setNickname(e.target.value)} /></label>
            {driveLoading && <p role="status"><Spinner /> {t("account.loadingOptions")}</p>}
            {drive && <>
              <label className="check"><input type="checkbox" checked={drive.skipShortcuts}
                onChange={e => setDrive({ ...drive, skipShortcuts: e.target.checked })} /> {t("account.skipShortcuts")}</label>
              <label className="check"><input type="checkbox" checked={drive.skipGoogleDocs}
                onChange={e => setDrive({ ...drive, skipGoogleDocs: e.target.checked })} /> {t("account.hideExports")}</label>
            </>}
            {dialog.remote.type === "drive" && <button type="button" className="text-button danger-text"
              disabled={busy} onClick={() => open({ kind: "revoke", remote: dialog.remote })}>{t("account.revoke")}</button>}
          </>}
        </>}
        {dialog.kind === "remove" && <p>{t(dialog.remote.type === "drive" ? "account.removeHelp" : "account.removeGenericHelp",
          { account: accountLabel(dialog.remote, account, t("account.google")) })}</p>}
        {dialog.kind === "revoke" && <>
          <p>{t("account.revokeHelp", { account: accountLabel(dialog.remote, account, t("account.google")) })}</p>
          <button type="button" className="text-button"
            onClick={() => void call("open_link", { link: "googleConnections" }).catch(e => setError(errorText(e)))}>
            {t("account.googleConnections")} <ExternalLink size={14} />
          </button>
        </>}
        {busy && login && <p role="status">{t("account.browser")}</p>}
        <div className="dialog-actions">
          {busy && login ? <button type="button" onClick={() => void call("cancel_google_login").catch(e => setError(errorText(e)))}>
            {t("account.cancelSignIn")}</button> : <button type="button" disabled={busy} onClick={() => setDialog(null)}>{t("action.cancel")}</button>}
          {(dialog.kind !== "details" || dialog.remote.source === "file") && <button
            className={dialog.kind === "remove" || dialog.kind === "revoke" ? "danger" : "primary"} disabled={busy || driveLoading || (login && !configured)}>
            {busy && <Spinner />}{t(dialog.kind === "remove" ? "account.remove" : dialog.kind === "revoke" ? "account.revoke"
              : dialog.kind === "details" ? "action.save"
              : error ? "action.retry" : "account.signIn")}
          </button>}
        </div>
      </form>
    </Modal>}
  </div>;
}

const transferPresets = [
  { id: "balanced", label: "settings.presetBalanced", values: { concurrency: 2, filesPerJob: 4, driveChunkMib: 32 } },
  { id: "high", label: "settings.presetHigh", values: { concurrency: 4, filesPerJob: 8, driveChunkMib: 32 } },
  { id: "lowMemory", label: "settings.presetLowMemory", values: { concurrency: 1, filesPerJob: 2, driveChunkMib: 8 } },
] as const;

const numericFields = [
  { key: "concurrency", label: "settings.concurrency", min: 1, max: 8 },
  { key: "filesPerJob", label: "settings.filesPerJob", min: 1, max: 16 },
  { key: "bandwidthKib", label: "settings.bandwidth", min: 0, max: 10485760 },
  { key: "retries", label: "settings.retries", min: 1, max: 10 },
  { key: "timeoutSeconds", label: "settings.timeout", min: 5, max: 600 },
] as const;

const aboutLinks = [
  ["website", "settings.website"],
  ["download", "settings.download"],
  ["documentation", "settings.documentation"],
  ["support", "settings.support"],
  ["privacy", "settings.privacy"],
  ["terms", "settings.terms"],
  ["repository", "settings.repository"],
] as const;

export function SettingsPanel({ settings, engine, save, notify }: {
  settings: Settings; engine?: EngineInfo; save: (value: Settings) => Promise<void>; notify: Notify;
}) {
  const { t, number, indonesian } = useI18n();
  const [draft, setDraft] = useState(settings);
  const [manualNetwork, setManualNetwork] = useState(
    Boolean(settings.networkBind) && settings.networkBind !== "auto"
  );
  const [automaticNetwork, setAutomaticNetwork] = useState(
    settings.networkBind === "auto"
  );
  const [networkAdapters, setNetworkAdapters] = useState<
    import("./api").NetworkAdapter[]
  >([]);
  const [networkError, setNetworkError] = useState("");

  useEffect(() => {
    setManualNetwork(
      Boolean(settings.networkBind) && settings.networkBind !== "auto"
    );
    setAutomaticNetwork(settings.networkBind === "auto");
  }, [settings.networkBind]);

  useEffect(() => {
    if (!automaticNetwork) return;

    let active = true;
    let busy = false;

    async function refreshAdapters() {
      if (busy) return;
      busy = true;
      try {
        const adapters = await call<
          import("./api").NetworkAdapter[]
        >("network_adapters");

        if (active) {
          setNetworkAdapters(adapters);
          setNetworkError("");
        }
      } catch (error) {
        if (active) {
          setNetworkAdapters([]);
          setNetworkError(String(error));
        }
      } finally {
        busy = false;
      }
    }

    void refreshAdapters();
    const timer = window.setInterval(refreshAdapters, 5000);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [automaticNetwork]);
  const [logs, setLogs] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const changed = JSON.stringify(settings) !== JSON.stringify(draft);
  useEffect(() => setDraft(settings), [settings]);
  function change<T extends keyof Settings>(key: T, value: Settings[T]) {
    setDraft(previous => ({ ...previous, [key]: value }));
  }
  async function changeTheme(theme: Settings["theme"]) {
    setSaving(true);
    setError("");
    const previous = settings.theme;
    const apply = (value: Settings["theme"]) => { document.documentElement.dataset.theme = value === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : value; };
    apply(theme);
    setDraft(old => ({ ...old, theme }));
    try { await save({ ...settings, theme }); }
    catch (e) { apply(previous); setDraft(old => ({ ...old, theme: previous })); setError(errorText(e)); }
    finally { setSaving(false); }
  }
  async function changeLanguage(language: Settings["language"]) {
    setSaving(true);
    setError("");
    try { await save({ ...settings, language }); }
    catch (e) { setError(errorText(e)); }
    finally { setSaving(false); }
  }
  async function browse(key: "executable" | "configPath" | "downloadDirectory", picker: Picker) {
    try { const path = (await pick(picker, indonesian))[0]; if (path) change(key, path); }
    catch (e) { setError(errorText(e)); }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setSaving(true);
    try { await save(draft); notify(t("settings.saved")); }
    catch (e) { setError(errorText(e)); }
    finally { setSaving(false); }
  }
  async function showLogs() {
    try { setLogs(await call<string>("application_log")); }
    catch (e) { notify(errorText(e), true); }
  }
  return <div className="page-scroll settings-page">
    <form onSubmit={submit}>
      {error && <ErrorBanner message={error} onClose={() => setError("")} />}
      <section><h2>{t("settings.general")}</h2>
        <label className="setting-row">{t("settings.language")}
          <select value={settings.language} disabled={saving} onChange={e => void changeLanguage(e.target.value as Settings["language"])}>
            <option value="system">{t("settings.systemLanguage")}</option><option value="en">English</option><option value="id">Bahasa Indonesia</option>
          </select>
        </label>
        <label className="setting-row">{t("settings.theme")} <select value={draft.theme} disabled={saving || changed} onChange={e => void changeTheme(e.target.value as Settings["theme"])}>
          <option value="system">{t("settings.themeSystem")}</option><option value="light">{t("settings.themeLight")}</option><option value="dark">{t("settings.themeDark")}</option>
        </select></label>
        <div className="setting-row path-row">
          <label htmlFor="downloadDirectory">{t("settings.downloadDirectory")}</label>
          <div><input id="downloadDirectory" value={draft.downloadDirectory} placeholder={t("settings.chooseEachTime")}
            onChange={e => change("downloadDirectory", e.target.value)} maxLength={32768} />
            <IconButton label={t("settings.browse", { name: t("settings.downloadDirectory") })} onClick={() => void browse("downloadDirectory", "folder")}><FolderOpen size={17} /></IconButton></div>
        </div>
        <label className="setting-row">{t("settings.notifications")} <input type="checkbox" checked={draft.notifications}
          onChange={e => change("notifications", e.target.checked)} /></label>
        <label className="setting-row">{t("settings.autoPanel")} <input type="checkbox" checked={draft.autoShowTransfers}
          onChange={e => change("autoShowTransfers", e.target.checked)} /></label>
      </section>
      <section><h2>{t("nav.transfers")}</h2>
        <label className="setting-row">{t("settings.transferPreset")}
          <select value={transferPresets.find(({ values }) => draft.concurrency === values.concurrency &&
            draft.filesPerJob === values.filesPerJob && draft.driveChunkMib === values.driveChunkMib)?.id ?? "custom"}
            onChange={event => {
              const preset = transferPresets.find(({ id }) => id === event.target.value);
              if (preset) setDraft(previous => ({ ...previous, ...preset.values }));
            }}>
            <option value="custom" disabled>{t("settings.presetCustom")}</option>
            {transferPresets.map(({ id, label }) => <option key={id} value={id}>{t(label)}</option>)}
          </select>
        </label>
        {numericFields.map(field => <label className="setting-row" key={field.key}>{t(field.label)}
          <input type="number" required min={field.min} max={field.max} value={Number.isNaN(draft[field.key]) ? "" : draft[field.key]}
            onChange={e => change(field.key, e.target.valueAsNumber)} /></label>)}
        <label className="setting-row">{t("settings.chunk")}
          <select aria-describedby="drive-chunk-help" value={draft.driveChunkMib} onChange={e => change("driveChunkMib", Number(e.target.value))}>
            {[8, 16, 32, 64, 128, 256].map(size => <option key={size} value={size}>{number.format(size)} MiB</option>)}
          </select></label>
        <p id="drive-chunk-help" className="muted">{t("settings.chunkMemory")}</p>
        <label className="setting-row">{t("settings.prioritizeTransfers")}
          <input type="checkbox" checked={draft.prioritizeTransfers}
            onChange={event => change("prioritizeTransfers", event.target.checked)} />
        </label>
        <label className="setting-row">{t("settings.previewThumbnails")}
          <input type="checkbox" checked={draft.previewThumbnails}
            onChange={event => change("previewThumbnails", event.target.checked)} />
        </label>
        <label className="setting-row">{t("settings.previewCache")}
          <input type="number" required min={0} max={64} value={Number.isNaN(draft.previewCacheMib) ? "" : draft.previewCacheMib}
            onChange={event => change("previewCacheMib", event.target.valueAsNumber)} />
        </label>
      </section>
      <section><h2>{t("settings.network")}</h2>
        <label className="setting-row">
          {t("settings.networkMode")}
          <select
            value={automaticNetwork ? "auto" : manualNetwork ? "manual" : "system"}
            onChange={e => {
              const mode = e.target.value;
              setManualNetwork(mode === "manual");
              setAutomaticNetwork(mode === "auto");

              if (mode === "auto") {
                change("networkBind", "auto");
              } else if (mode === "system" || draft.networkBind === "auto") {
                change("networkBind", "");
              }
            }}
          >
            <option value="system">
              {t("settings.networkSystem")}
            </option>
            <option value="manual">
              {t("settings.networkManual")}
            </option>
            <option value="auto">
              Automatic Multi-Network
            </option>
          </select>
        </label>
        {manualNetwork && (
          <label className="setting-row">
            {t("settings.networkAddress")}
            <input
              type="text"
              required
              maxLength={128}
              placeholder="192.168.1.10, 192.168.2.10"
              value={draft.networkBind}
              onChange={e => change("networkBind", e.target.value)}
            />
          </label>
        )}
        {automaticNetwork && (
          <div>
            {networkError && (
              <p role="alert">{networkError}</p>
            )}

            <p className="muted">
              {indonesian
                ? "Adapter tersedia"
                : "Available adapters"}
              {" : "}
              {networkAdapters.filter(a => a.eligible).length}
            </p>

            {networkAdapters.filter(a => a.eligible).map(adapter => (
              <div className="setting-row" key={adapter.id}>
                <div>
                  <strong>{adapter.name}</strong>
                  <div className="muted">
                    {adapter.description}
                  </div>
                  <div className="muted">
                    {adapter.ipv4.join(", ")}
                  </div>
                </div>
                <span>
                  {indonesian ? "Tersedia" : "Available"}
                </span>
              </div>
            ))}

            <p className="muted">
              {indonesian
                ? "IP dideteksi otomatis. Job baru dibagi ke adapter yang tersedia."
                : "IP addresses are detected automatically. New jobs are distributed across available adapters."}
            </p>
          </div>
        )}

        {!automaticNetwork && (
          <p className="muted">
            {t("settings.networkHelp")}
          </p>
        )}
      </section>
      <section><h2>{t("settings.advanced")}</h2>
        {([
          ["executable", "settings.executable", "executable", engine?.executable || t("settings.autoDetect")],
          ["configPath", "settings.config", "config", engine?.configPath || t("settings.configDefault")],
        ] as const).map(([key, label, picker, hint]) => <div className="setting-row path-row" key={key}>
          <label htmlFor={key}>{t(label)}</label>
          <div><input id={key} value={draft[key]} placeholder={hint} onChange={e => change(key, e.target.value)} maxLength={32768} />
            <IconButton label={t("settings.browse", { name: t(label) })} onClick={() => void browse(key, picker)}><FolderOpen size={17} /></IconButton></div>
        </div>)}
        <button type="button" onClick={() => void showLogs()}>{t("settings.showLogs")}</button>
      </section>
      <div className="settings-actions"><button className="primary" disabled={!changed || saving}>{saving && <Spinner />}{t("settings.save")}</button></div>
    </form>
    <section><h2>{t("settings.about")}</h2>
      <p>AlirDrive {engine?.appVersion ?? "0.3.2"} · {engine?.version ?? t("engine.unavailable")}</p>
      <p>{t("settings.license")} · Muhammad Nazim (acim1140)</p>
      <div className="button-group">
        {aboutLinks.map(([link, label]) => <button key={link} onClick={() => void call("open_link", { link }).catch(e => notify(errorText(e), true))}>
          {t(label)} <ExternalLink size={14} />
        </button>)}
      </div>
    </section>
    {logs !== null && <Modal title={t("settings.logTitle")} onClose={() => setLogs(null)}>
      {logs ? <pre className="preview-text">{logs}</pre> : <p>{t("settings.emptyLog")}</p>}
      <div className="dialog-actions"><button onClick={() => void showLogs()}><RefreshCw size={16} /> {t("action.refresh")}</button></div>
    </Modal>}
  </div>;
}

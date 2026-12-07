import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { listen } from "@tauri-apps/api/event";
import { Activity, ChevronDown, Cloud, HardDrive, History, Settings as SettingsIcon, UserRound, WifiOff, Trash2 } from "lucide-react";
import {
  accountLabel, call, endpointName, errorText, isActive,
  type Account, type Clipboard, type EngineInfo, type Job, type Remote, type Settings,
} from "./api";
import { FileBrowser } from "./FileBrowser";
import { TrashPanel } from "./TrashPanel";
import { AccountsPanel, Avatar, GlobalTransfers, NetworkMonitor, SettingsPanel, Storage, TransfersPanel, type PanelMode } from "./Panels";
import { I18nProvider, useI18n, type Language } from "./i18n";
import { Empty, ErrorBanner, Skeleton, Toast } from "./ui";
import appLogo from "../assets/alirdrive.svg";
import "./style.css";

type Page = "trash" | "drive" | "shared" | "transfers" | "history" | "accounts" | "settings";
const pages = [
  { id: "drive", icon: Cloud },
  { id: "shared", icon: HardDrive },
  { id: "transfers", icon: Activity },
  { id: "history", icon: History },
  { id: "trash", icon: Trash2 },
  { id: "accounts", icon: UserRound },
  { id: "settings", icon: SettingsIcon },
] as const;

function App({ setLanguage }: { setLanguage: (language: Language) => void }) {
  const { t, error: translateError, locale, number, indonesian } = useI18n();
  const [page, setPage] = useState<Page>("drive");
  const [browserPage, setBrowserPage] = useState<"drive" | "shared">("drive");
  const [settings, setSettings] = useState<Settings>();
  const [engine, setEngine] = useState<EngineInfo>();
  const [workspaceError, setWorkspaceError] = useState("");
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [activeName, setActiveName] = useState(() => localStorage.getItem("activeRemote") || "");
  const [accounts, setAccounts] = useState<Record<string, Account>>({});
  const [accountError, setAccountError] = useState("");
  const [accountLoading, setAccountLoading] = useState(false);
  const [accountMenu, setAccountMenu] = useState(false);
  const [configRevision, setConfigRevision] = useState(0);
  const [fileRevision, setFileRevision] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [panelMode, setPanelMode] = useState<PanelMode>("closed");
  const [panelIds, setPanelIds] = useState<Set<number>>(new Set());
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const accountSwitcher = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<Settings | undefined>(undefined);
  const activeRef = useRef(activeName);
  const refreshTimer = useRef<number | undefined>(undefined);
  const activeJobs = useRef(new Set<number>());
  const translations = useRef(t);
  const refreshSequence = useRef(0);
  const active = remotes.find(remote => remote.name === activeName);
  const account = active ? accounts[active.name] : undefined;
  const activeLabel = accountLabel(active, account, t(active ? "account.google" : "account.empty"));
  translations.current = t;

  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const notify = useCallback((message: string, error = false) => {
    window.clearTimeout(timer.current);
    setToast({ message, error });
    timer.current = window.setTimeout(() => setToast(null), error ? 9000 : 4500);
  }, []);

  function switchAccount(name: string) {
    activeRef.current = name;
    setActiveName(name);
    setAccountMenu(false);
    if (name) localStorage.setItem("activeRemote", name); else localStorage.removeItem("activeRemote");
    if (page === "shared" && remotes.find(remote => remote.name === name)?.type !== "drive") setPage("drive");
  }

  const refreshRemotes = useCallback(async (preferred?: string) => {
    const token = ++refreshSequence.current;
    try {
      const [info, list, cached] = await Promise.all([
        call<EngineInfo>("engine_info"), call<Remote[]>("remotes"), call<Record<string, Account>>("cached_accounts"),
      ]);
      if (token !== refreshSequence.current) return;
      setWorkspaceError("");
      setEngine(info);
      setRemotes(list);
      const selected = preferred || activeRef.current;
      const next = list.some(remote => remote.name === selected) ? selected : list[0]?.name || "";
      activeRef.current = next;
      setActiveName(next);
      if (next) localStorage.setItem("activeRemote", next); else localStorage.removeItem("activeRemote");
      const available = new Set(list.map(remote => remote.name));
      setAccounts(Object.fromEntries(Object.entries(cached).filter(([name]) => available.has(name))));
      setConfigRevision(value => value + 1);
    } catch (e) {
      if (token === refreshSequence.current) setWorkspaceError(errorText(e));
      throw e;
    }
  }, []);

  useEffect(() => {
    void call<Settings>("get_settings").then(value => {
      // Keep the appearance preference from earlier app versions.
      const previous = localStorage.getItem("theme");
      if (previous === "light" || previous === "dark" || previous === "system") {
        localStorage.removeItem("theme");
        void call<Settings>("save_settings", { settings: { ...value, theme: previous } })
          .then(setSettings).catch(() => setSettings(value));
      } else {
        setSettings(value);
      }
    }).catch(e => setWorkspaceError(errorText(e)));
    void refreshRemotes().catch(() => {});
  }, [refreshRemotes]);

  useEffect(() => {
    settingsRef.current = settings;
    if (settings) setLanguage(settings.language);
  }, [settings, setLanguage]);

  useEffect(() => {
    const theme = settings?.theme ?? "system";
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => { document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme; };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [settings?.theme]);

  const refreshAccount = useCallback(async (name: string) => {
    const token = refreshSequence.current;
    const value = await call<Account>("account", { name });
    if (token === refreshSequence.current) setAccounts(previous => ({ ...previous, [name]: value }));
  }, []);

  useEffect(() => {
    if (!activeName) return;
    let current = true;
    setAccountLoading(true);
    setAccountError("");
    void refreshAccount(activeName).catch(e => {
      if (current) setAccountError(errorText(e));
    }).finally(() => { if (current) setAccountLoading(false); });
    return () => { current = false; };
  }, [activeName, configRevision, refreshAccount]);

  useEffect(() => {
    let alive = true;
    const unsubscribers: (() => void)[] = [];
    function setListener(unsubscribe: () => void) {
      if (alive) unsubscribers.push(unsubscribe); else unsubscribe();
    }
    function reload() {
      void call<Job[]>("transfer_jobs").then(data => {
        if (!alive) return;
        setJobs(previous => {
          const merged = new Map(data.map(job => [job.id, job]));
          for (const job of previous) merged.set(job.id, job);
          return [...merged.values()].sort((a, b) => b.id - a.id).slice(0, 1200);
        });
      }).catch(e => { if (alive) notify(errorText(e), true); });
    }
    const status = listen<Job>("transfer-changed", ({ payload: job }) => {
      if (!alive) return;
      const active = activeJobs.current;
      const tracked = active.has(job.id);
      if (isActive(job)) {
        if (!tracked) {
          if (job.status === "queued" && (settingsRef.current?.autoShowTransfers ?? true)) {
            setPanelMode(mode => mode === "closed" ? "open" : mode);
          }
          active.add(job.id);
          setPanelIds(previous => new Set(previous).add(job.id));
        }
      } else if (tracked) {
        active.delete(job.id);
      }
      setJobs(previous => [job, ...previous.filter(item => item.id !== job.id)].sort((a, b) => b.id - a.id).slice(0, 1200));
      if (!isActive(job) && tracked) {
        if (settingsRef.current?.notifications && (job.status === "completed" || job.status === "failed")) {
          notify(translations.current(job.status === "completed" ? "transfer.completedNotice" : "transfer.failedNotice",
            { name: endpointName(job.request.source) }), job.status === "failed");
        }
        const endpoints = [job.request.destination, ...(job.request.action === "move" ? [job.request.source] : [])];
        if (endpoints.some(endpoint => endpoint.kind === "remote" && endpoint.location.remote === activeRef.current)) {
          window.clearTimeout(refreshTimer.current);
          refreshTimer.current = window.setTimeout(() => setFileRevision(n => n + 1), 250);
        }
      }
    }).then(setListener);
    void status.then(reload).catch(e => notify(errorText(e), true));
    return () => {
      alive = false;
      unsubscribers.forEach(fn => fn());
      window.clearTimeout(refreshTimer.current);
    };
  }, [notify]);

  useEffect(() => {
    if (!accountMenu) return;
    const outside = (event: PointerEvent) => {
      if (!accountSwitcher.current?.contains(event.target as Node)) setAccountMenu(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAccountMenu(false);
        accountSwitcher.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", key); };
  }, [accountMenu]);

  async function saveSettings(value: Settings) {
    const previous = settingsRef.current;
    const saved = await call<Settings>("save_settings", { settings: value });
    setSettings(saved);
    if (saved.executable !== previous?.executable || saved.configPath !== previous?.configPath) {
      setClipboard(null);
      await refreshRemotes();
    }
  }

  const view = (page === "shared" || page === "trash") && active?.type !== "drive" ? "drive" : page;
  const showBrowser = view === "drive" || view === "shared";
  const browser = active?.type === "drive" ? browserPage : "drive";
  const title = view === "trash" ? (indonesian ? "Sampah" : "Trash") : t(view === "drive" && active && active.type !== "drive" ? "nav.remoteFiles" : `nav.${view}`);
  const queueLength = jobs.filter(isActive).length;

  return <div className="app">
    <aside className="sidebar" aria-label={t("nav.workspace")}>
      <div className="brand"><img className="brand-icon" src={appLogo} alt="" />
        <strong>AlirDrive</strong>
      </div>
      <nav className="side-nav" aria-label={t("nav.main")}>
        {pages.filter(entry => (entry.id !== "shared" && entry.id !== "trash") || active?.type === "drive").map(({ id, icon: Icon }) =>
          <button key={id} className={id === view ? "current" : ""} onClick={() => {
            setPage(id);
            if (id === "drive" || id === "shared") setBrowserPage(id);
          }} aria-current={id === view ? "page" : undefined}>
            <Icon size={18} /><span>{id === "trash" ? (indonesian ? "Sampah" : "Trash") : t(id === "drive" && active && active.type !== "drive" ? "nav.remoteFiles" : `nav.${id}`)}</span>
            {id === "transfers" && queueLength > 0 && <span className="queue-count">{number.format(queueLength)}</span>}
          </button>)}
      </nav>
      <div className="sidebar-bottom">
        {active && <Storage account={account} loading={accountLoading} />}
        <div className="account-switcher" ref={accountSwitcher}>
          <button className="account-trigger" aria-label={t("account.switch")} aria-haspopup="listbox" aria-expanded={accountMenu}
            onClick={() => remotes.length ? setAccountMenu(value => !value) : setPage("accounts")}>
            <Avatar account={account} remote={active} />
            <span className="account-label"><strong title={activeLabel}>
              {activeLabel}</strong>
              <small title={account?.identity?.email || translateError(accountError || account?.identityError || "") || undefined}>
                {account?.identity?.email || t(active ? (active.type === "drive" ? (accountLoading ? "account.checking" : "account.identityUnavailable") : "account.external") : "account.manage")}
              </small>
            </span><ChevronDown size={16} />
          </button>
          {accountMenu && <div className="account-options" role="listbox" aria-label={t("nav.accounts")} onKeyDown={event => {
            if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')];
            const index = options.indexOf(document.activeElement as HTMLElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 :
              (index + (event.key === "ArrowUp" ? -1 : 1) + options.length) % options.length;
            options[next]?.focus();
          }}>
            {remotes.map(remote => <button key={remote.name} data-account={remote.name} role="option" aria-selected={remote.name === activeName}
              onClick={() => switchAccount(remote.name)} autoFocus={remote.name === activeName}>
              <Avatar account={accounts[remote.name]} remote={remote} />
              <span><strong>{accountLabel(remote, accounts[remote.name], t("account.google"))}</strong>
                <small title={accounts[remote.name]?.identity?.email || undefined}>{accounts[remote.name]?.identity?.email ||
                  t(remote.type === "drive" ? "account.identityUnavailable" : "account.external")}</small></span>
            </button>)}
          </div>}
        </div>
      </div>
    </aside>
    <main>
      <header className="page-header"><h1>{title}</h1>
        {view === "transfers" && settings && <NetworkMonitor />}
      </header>
      {workspaceError && view !== "drive" && <div className="workspace-error"><ErrorBanner message={workspaceError} onClose={() => setWorkspaceError("")} /></div>}
      {active && settings && <div className="workspace-browser" hidden={!showBrowser}>
        <FileBrowser key={active.name + browser + configRevision} account={active} shared={browser === "shared"}
          settings={settings} enabled={showBrowser} transferActive={queueLength > 0} revision={fileRevision} clipboard={clipboard} setClipboard={setClipboard}
          remotes={remotes} accounts={accounts} notify={notify} />
      </div>}
      {!settings && !workspaceError ? <Skeleton label={t("app.loading")} /> :
        showBrowser ? !active && <Empty icon={workspaceError ? <WifiOff size={36} /> : <Cloud size={36} />} title={t(workspaceError ? "engine.unavailable" : "account.connectFirst")}>
            {workspaceError && <p>{translateError(workspaceError)}</p>}
            <button className="primary" onClick={() => setPage(workspaceError ? "settings" : "accounts")}>
              {t(workspaceError ? "action.openSettings" : "account.manage")}
            </button>
          </Empty>
        : view === "trash" && active ? <TrashPanel key={active.name} remote={active.name} locked={queueLength > 0} onChanged={() => setFileRevision(n => n + 1)} />
        : view === "transfers" || view === "history" ? <TransfersPanel jobs={jobs} history={view === "history"}
          remotes={remotes} accounts={accounts} notify={notify} onDelete={async ids => {
            const removed = new Set(await call<number[]>("delete_transfer_history", { ids }));
            setJobs(previous => previous.filter(job => !removed.has(job.id)));
            setPanelIds(previous => new Set([...previous].filter(id => !removed.has(id))));
          }} />
        : view === "accounts" && settings ? <AccountsPanel remotes={remotes} accounts={accounts} activeName={activeName}
          refresh={refreshRemotes} refreshAccount={refreshAccount} notify={notify} />
        : view === "settings" && settings ? <SettingsPanel settings={settings} engine={engine} save={saveSettings} notify={notify} /> : null}
    </main>
    {view !== "transfers" && <GlobalTransfers jobs={jobs.filter(job => panelIds.has(job.id))} mode={panelMode} setMode={setPanelMode}
      remotes={remotes} accounts={accounts} notify={notify} viewAll={() => setPage(queueLength ? "transfers" : "history")}
      clearCompleted={status => setPanelIds(previous => new Set(jobs.filter(job => previous.has(job.id) && (isActive(job) || (status !== "all" && job.status !== status))).map(job => job.id)))} />}
    {toast && <Toast message={toast.message} error={toast.error} onClose={() => setToast(null)} />}
  </div>;
}

function Root() {
  const [language, setLanguage] = useState<Language>("system");
  return <I18nProvider language={language}><App setLanguage={setLanguage} /></I18nProvider>;
}

createRoot(document.getElementById("root")!).render(<Root />);

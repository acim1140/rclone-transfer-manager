import { memo, useEffect, useState, type FormEvent } from "react";
import { Activity, ArrowRight, ChevronDown, ChevronUp, Clock3, Cloud, ExternalLink, FolderOpen, HardDrive, History, Info, Plus, RefreshCw, Trash2, UserRound, X } from "lucide-react";
import {
  accountLabel, call, endpointName, errorText, isActive, pick,
  type Account, type Endpoint, type EngineInfo, type Job, type Picker, type Remote, type Settings,
} from "./api";
import { useI18n } from "./i18n";
import { Empty, ErrorBanner, IconButton, Modal, ProgressBar, Spinner } from "./ui";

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

function isUpload(job: Job) {
  return job.request.source.kind === "local" && job.request.destination.kind === "remote";
}

function finishingTransfer(job: Job) {
  const { bytes, totalBytes } = job.progress;
  return isUpload(job) && job.status === "running" && totalBytes > 0 && bytes >= totalBytes;
}

function TransferSummary({ jobs }: { jobs: Job[] }) {
  const { t, percent, bytes } = useI18n();
  const active = jobs.filter(isActive);
  const queued = active.filter(job => job.status === "queued").length;
  const known = jobs.every(job => job.progress.totalBytes > 0 && !finishingTransfer(job));
  const fraction = known && jobs.length ? jobs.reduce((sum, job) => sum + job.progress.bytes, 0) /
    jobs.reduce((sum, job) => sum + job.progress.totalBytes, 0) : null;
  const speed = active.reduce((sum, job) => sum + (finishingTransfer(job) ? 0 : job.progress.speed), 0);
  if (!active.length) return null;
  return <div className="transfer-overview">
    <div><strong>{t("transfer.active", { count: active.length })}</strong>
      {!!queued && <span>{t("transfer.queueCount", { count: queued })}</span>}
      {speed > 0 && <span title={t("transfer.speedHint")}>{t("transfer.speed", { amount: bytes(speed) })}</span>}
      {fraction != null && <span>{percent.format(fraction)}</span>}</div>
    <ProgressBar label={t("transfer.overall")} value={fraction == null ? null : fraction * 100} />
  </div>;
}

const TransferRow = memo(function TransferRow({ job, remotes, accounts, notify, compact }: Profiles & { job: Job; notify: Notify; compact?: boolean }) {
  const { t, bytes, duration, dateTime, percent, error } = useI18n();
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
  async function action(command: "cancel_transfer" | "retry_transfer" | "open_download_location") {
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
      {!compact && <div className="transfer-icon"><ArrowRight size={20} /></div>}
      <div className="transfer-name"><strong title={name}>{name}</strong><small title={route}>{route}</small></div>
      <span className={"job-state " + status}>{t(finishing ? "transfer.finishing" : `transfer.${status}`)}</span>
      {isActive(job) && <IconButton label={t("transfer.cancel", { name })} disabled={pending}
        onClick={() => void action("cancel_transfer")}><X size={17} /></IconButton>}
      {(status === "failed" || status === "cancelled" || status === "interrupted") && <IconButton
        label={t("action.retry")} disabled={pending} onClick={() => void action("retry_transfer")}><RefreshCw size={15} /></IconButton>}
    </div>
    {(status === "running" || status === "preparing" || fraction != null) &&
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
    {!compact && p.transferring?.map((file, index) => <div className="file-progress" key={file.name + index}>
      <span title={file.name}>{file.name}</span><span>{bytes(file.bytes)} / {bytes(file.size)}</span>
      <ProgressBar label={t("transfer.progress", { name: file.name })}
        value={file.size > 0 && (!isUpload(job) || file.bytes < file.size) ? file.percentage : null} />
    </div>)}
    {!!job.logs.length && <details className="log-details"><summary>{t("transfer.log")}</summary><pre>{job.logs.map(error).join("\n")}</pre></details>}
  </article>;
});

export function TransfersPanel({ jobs, history, remotes, accounts, notify }: Profiles & { jobs: Job[]; history: boolean; notify: Notify }) {
  const { t } = useI18n();
  const items = jobs.filter(job => history ? !isActive(job) : isActive(job));
  return <div className="page-scroll">
    {!history && <TransferSummary jobs={items} />}
    {!items.length && <Empty icon={history ? <History size={36} /> : <Activity size={36} />}
      title={t(history ? "transfer.noHistory" : "transfer.noQueue")}>
      <p>{t(history ? "transfer.historyHelp" : "transfer.queueHelp")}</p>
    </Empty>}
    {items.map(job => <TransferRow key={job.id} job={job} remotes={remotes} accounts={accounts} notify={notify} />)}
  </div>;
}

export type PanelMode = "open" | "minimized" | "closed";

export function GlobalTransfers({ jobs, mode, setMode, clearCompleted, viewAll, remotes, accounts, notify }: Profiles & {
  jobs: Job[]; mode: PanelMode; setMode: (mode: PanelMode) => void; clearCompleted: () => void; viewAll: () => void; notify: Notify;
}) {
  const { t } = useI18n();
  if (!jobs.length) return null;
  const active = jobs.filter(isActive);
  if (mode === "closed") return <button className="transfer-launcher" onClick={() => setMode("open")} aria-label={t("transfer.openPanel")}>
    <Activity size={18} /> {t("nav.transfers")} {!!active.length && <span className="queue-count">{active.length}</span>}
  </button>;
  return <section className="global-transfers" aria-label={t("nav.transfers")}>
    <header>
      <div><Activity size={17} /><strong>{t("nav.transfers")}</strong>
        {!!active.length && <small>{t("transfer.active", { count: active.length })}</small>}</div>
      <IconButton label={t(mode === "open" ? "transfer.minimizePanel" : "transfer.expandPanel")} aria-expanded={mode === "open"}
        onClick={() => setMode(mode === "open" ? "minimized" : "open")}>{mode === "open" ? <ChevronDown size={17} /> : <ChevronUp size={17} />}</IconButton>
      <IconButton label={t("transfer.closePanel")} onClick={() => setMode("closed")}><X size={16} /></IconButton>
    </header>
    {mode === "open" && <>
      <TransferSummary jobs={jobs} />
      <div className="global-transfer-list">
        {jobs.map(job => <TransferRow key={job.id} compact job={job} remotes={remotes} accounts={accounts} notify={notify} />)}
      </div>
      <footer><button className="text-button" onClick={viewAll}>{t("transfer.viewAll")}</button>
        {jobs.some(job => job.status === "completed") && <button className="text-button" onClick={clearCompleted}>{t("transfer.clearCompleted")}</button>}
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
  const [logs, setLogs] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const changed = JSON.stringify(settings) !== JSON.stringify(draft);
  useEffect(() => setDraft(settings), [settings]);
  function change<T extends keyof Settings>(key: T, value: Settings[T]) {
    setDraft(previous => ({ ...previous, [key]: value }));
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
        <label className="setting-row">{t("settings.theme")} <select value={draft.theme} onChange={e => change("theme", e.target.value as Settings["theme"])}>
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

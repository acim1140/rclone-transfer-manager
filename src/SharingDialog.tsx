import { useEffect, useRef, useState } from "react";
import { Link, Lock, Globe2, Trash2 } from "lucide-react";
import { call, errorText, type DriveItem } from "./api";
import { useI18n } from "./i18n";
import { ErrorBanner, IconButton, Modal, Spinner } from "./ui";

const roles = ["viewer", "commenter", "editor"] as const;
type Role = typeof roles[number];
type Permission = {
  id: string;
  kind: string;
  role: string;
  email?: string;
  domain?: string;
  name?: string;
  inherited: boolean;
  editable: boolean;
  discoverable: boolean;
};
type Sharing = { name: string; link: string; canShare: boolean; permissions: Permission[] };
type Change =
  | { action: "invite"; email: string; role: Role; notify: boolean }
  | { action: "public"; role: Role; confirmed: boolean }
  | { action: "restricted" }
  | { action: "edit"; permission: string; role: Role }
  | { action: "revoke"; permission: string };
type Notify = (message: string, error?: boolean) => void;

function appRole(role?: string): Role | undefined {
  if (role === "reader") return "viewer";
  if (role === "writer") return "editor";
  if (role === "commenter") return "commenter";
}

export function SharingDialog({ item, name, onClose, notify }: {
  item: DriveItem;
  name: string;
  onClose: () => void;
  notify: Notify;
}) {
  const { t } = useI18n();
  const [details, setDetails] = useState<Sharing>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Role>("viewer");
  const [sendEmail, setSendEmail] = useState(true);
  const [accessRole, setAccessRole] = useState<Role>("viewer");
  const [confirmation, setConfirmation] = useState<Extract<Change, { action: "public" | "restricted" | "revoke" }> | null>(null);
  const linkField = useRef<HTMLInputElement>(null);
  const { remote, id } = item;
  const anyone = details?.permissions.find(entry => entry.kind === "anyone");
  useEffect(() => {
    let current = true;
    void call<Sharing>("share_details", { item: { remote, id } }).then(result => {
      if (current) setDetails(result);
    }).catch(reason => {
      if (current) setError(errorText(reason));
    });
    return () => { current = false; };
  }, [remote, id]);
  useEffect(() => { setAccessRole(appRole(anyone?.role) ?? "viewer"); }, [anyone?.role]);

  async function update(change: Change) {
    setBusy(true);
    setConfirmation(null);
    setError("");
    try {
      setDetails(await call<Sharing>("share_change", { item, change }));
      if (change.action === "invite") {
        setEmail("");
        notify(t(change.notify ? "sharing.invited" : "sharing.granted"));
      }
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!details) return;
    try {
      await navigator.clipboard.writeText(details.link);
      notify(t("sharing.linkCopied"));
    } catch {
      linkField.current?.focus();
      linkField.current?.select();
    }
  }

  const options = roles.map(role => <option key={role} value={role}>{t(`sharing.${role}`)}</option>);
  const canShare = Boolean(details?.canShare);
  const confirmationMessage = {
    public: "sharing.confirmPublic",
    restricted: "sharing.confirmRestricted",
    revoke: "sharing.confirmRevoke",
  } as const;
  const roleLabel = (role: string) => {
    const regular = appRole(role);
    if (regular) return t(`sharing.${regular}`);
    if (role === "owner") return t("sharing.owner");
    if (role === "organizer") return t("sharing.organizer");
    if (role === "fileOrganizer") return t("sharing.fileOrganizer");
    return role;
  };
  return <Modal title={t("sharing.dialog", { name: details?.name ?? name })} onClose={onClose} busy={busy}>
    {error && <ErrorBanner message={error} />}
    {!details && !error && <p role="status"><Spinner /> {t("sharing.loading")}</p>}
    {details && <div className="sharing-dialog">
      {canShare && <form className="sharing-form" onSubmit={event => {
        event.preventDefault();
        void update({ action: "invite", email: email.trim(), role: inviteRole, notify: sendEmail });
      }}>
        <div className="sharing-row">
          <input type="email" maxLength={254} required aria-label={t("sharing.email")}
            placeholder={t("sharing.email")} value={email} onChange={event => setEmail(event.target.value)} disabled={busy} />
          <select value={inviteRole} aria-label={t("sharing.role")} onChange={event => setInviteRole(event.target.value as Role)} disabled={busy}>{options}</select>
          <button className="primary" disabled={busy || !email.trim()}>{t("sharing.send")}</button>
        </div>
        <label className="sharing-notify"><input type="checkbox" checked={sendEmail} disabled={busy}
          onChange={event => setSendEmail(event.target.checked)} /> {t("sharing.notify")}</label>
      </form>}
      <section>
        <h3>{t("sharing.people")}</h3>
        {details.permissions.filter(entry => entry.kind !== "anyone").map(entry => {
          const label = entry.name || entry.email || entry.domain || t("sharing.permission");
          return <div className="sharing-row sharing-permission" key={entry.id}>
            <div className="sharing-person">
              <strong title={label}>{label}</strong>
              {entry.email && entry.email !== label && <small title={entry.email}>{entry.email}</small>}
              {entry.inherited && <small>{t("sharing.inherited")}</small>}
            </div>
            {entry.editable ? <><select aria-label={t("sharing.roleFor", { name: label })}
              value={appRole(entry.role)} disabled={busy} onChange={event => void update({
                action: "edit", permission: entry.id, role: event.target.value as Role,
              })}>{options}</select><IconButton label={t("sharing.revoke")} disabled={busy}
                onClick={() => setConfirmation({ action: "revoke", permission: entry.id })}><Trash2 size={16} /></IconButton></>
              : <span className="muted">{roleLabel(entry.role)}</span>}
          </div>;
        })}
        {!details.permissions.some(entry => entry.kind !== "anyone") && <p className="muted">{t("sharing.noPeople")}</p>}
      </section>
      <section>
        <h3>{t("sharing.general")}</h3>
        <div className="sharing-row">
          {anyone ? <Globe2 size={20} /> : <Lock size={20} />}
          <select aria-label={t("sharing.general")} value={anyone ? "public" : "restricted"}
            disabled={!canShare || busy || Boolean(anyone?.inherited)} onChange={event => {
              if (event.target.value === "public") setConfirmation({ action: "public", role: accessRole, confirmed: true });
              else setConfirmation({ action: "restricted" });
            }}>
            <option value="restricted">{t("sharing.restricted")}</option>
            <option value="public">{t("sharing.anyone")}</option>
          </select>
          {anyone && !anyone.inherited && <select aria-label={t("sharing.linkRole")} disabled={!canShare || busy}
            value={appRole(anyone.role) ?? "viewer"} onChange={event =>
              setConfirmation({ action: "public", role: event.target.value as Role, confirmed: true })}>{options}</select>}
          {anyone?.inherited && <small className="muted">{t("sharing.inherited")}</small>}
        </div>
        {anyone?.discoverable && <small className="muted">{t("sharing.discoverable")}</small>}
      </section>
      {confirmation && <div className="sharing-confirm" role="alert">
        <p>{t(confirmationMessage[confirmation.action])}</p>
        <div className="dialog-actions">
          <button onClick={() => setConfirmation(null)}>{t("action.cancel")}</button>
          <button className="primary" onClick={() => void update(confirmation)}>{t("sharing.confirm")}</button>
        </div>
      </div>}
      <div className="sharing-row">
        <input ref={linkField} readOnly aria-label={t("sharing.link")} value={details.link} />
        <button onClick={() => void copy()}><Link size={15} /> {t("sharing.copyLink")}</button>
      </div>
    </div>}
  </Modal>;
}

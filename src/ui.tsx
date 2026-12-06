import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, LoaderCircle, X } from "lucide-react";
import { useI18n } from "./i18n";

export function IconButton({ label, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className="icon-button" title={label} aria-label={label} {...props}>{children}</button>;
}

export function ErrorBanner({ message, onClose }: { message: string; onClose?: () => void }) {
  const { t, error } = useI18n();
  return <div className="error-banner" role="alert"><AlertCircle size={17} /><span>{error(message)}</span>
    {onClose && <IconButton label={t("action.dismissError")} onClick={onClose}><X size={15} /></IconButton>}
  </div>;
}

export function Toast({ message, onClose, error }: { message: string; onClose: () => void; error?: boolean }) {
  const { t, error: translateError } = useI18n();
  const Icon = error ? AlertCircle : CheckCircle2;
  return <div className={"toast" + (error ? " failure" : "")} role={error ? "alert" : "status"}>
    <Icon size={18} /><span>{error ? translateError(message) : message}</span><IconButton label={t("action.dismissNotification")} onClick={onClose}><X size={15} /></IconButton>
  </div>;
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return <div className="empty-state">{icon}<h2>{title}</h2>{children}</div>;
}

export function Skeleton({ label, count = 6 }: { label: string; count?: number }) {
  return <div className="skeletons" role="status" aria-label={label}>
    {Array.from({ length: count }, (_, i) => <div key={i} />)}
  </div>;
}

export function Spinner() {
  return <LoaderCircle size={16} className="spinner" aria-hidden="true" />;
}

export function Modal({ title, children, onClose, busy = false }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return <dialog ref={ref} onCancel={e => { e.preventDefault(); if (!busy) onClose(); }} aria-label={title}>
    <header className="dialog-header"><h2>{title}</h2>
      <IconButton label={t("action.closeDialog")} onClick={onClose} disabled={busy}><X size={18} /></IconButton>
    </header>
    {children}
  </dialog>;
}

export function ProgressBar({ value, label }: { value: number | null; label: string }) {
  return <div className={"progress-track" + (value == null ? " indeterminate" : "")} role="progressbar"
    aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value == null ? undefined : Math.max(0, Math.min(100, Math.round(value)))}>
    <div style={value == null ? undefined : { width: Math.max(0, Math.min(100, value)) + "%" }} />
  </div>;
}

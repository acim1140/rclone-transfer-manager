import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Pause } from "lucide-react";
import { call, errorText } from "./api";
import { useI18n } from "./i18n";
import { ErrorBanner, Modal, Spinner } from "./ui";

type Picture = { mime: string; data: string };
type Result =
  | { kind: "image"; picture: Picture }
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "stream"; url: string; mime: string; size: number };

const PdfPreview = lazy(() => import("./PdfPreview"));
const srcFor = (image: Picture) => `data:${image.mime};base64,${image.data}`;
const closeRequest = (requestId: string) => void call("close_preview", { requestId }).catch(() => {});

export function DrivePreview({ remote, id, name, paused, onClose, onDownload }: {
  remote: string; id: string; name: string; paused: boolean; onClose: () => void; onDownload: () => void;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const playback = useRef(0);
  const media = useRef<HTMLMediaElement | null>(null);
  const attachMedia = useCallback((element: HTMLMediaElement | null) => {
    if (!element && media.current) {
      playback.current = media.current.currentTime;
      media.current.pause();
      media.current.removeAttribute("src");
      media.current.load();
    }
    media.current = element;
  }, []);
  useEffect(() => {
    setResult(undefined);
    setError("");
    if (paused) return;
    let active = true;
    const requestId = crypto.randomUUID();
    void call<Result>("drive_preview", { item: { remote, id }, requestId })
      .then(value => { if (active) setResult(value); })
      .catch(reason => { if (active) setError(errorText(reason)); })
      .finally(() => { if (!active) closeRequest(requestId); });
    return () => {
      active = false;
      closeRequest(requestId);
    };
  }, [remote, id, paused]);
  const events = {
    onError: () => setError(t("preview.unsupported")),
    onTimeUpdate: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      playback.current = event.currentTarget.currentTime;
    },
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      if (playback.current > 0) event.currentTarget.currentTime = playback.current;
    },
  };
  return <Modal title={name} onClose={onClose}>
    <div className="drive-preview">
      {paused ? <p className="preview-status" role="status"><Pause size={18} /> {t("preview.paused")}</p>
        : error ? <ErrorBanner message={error} />
        : !result ? <p className="preview-status" role="status"><Spinner /> {t("file.loadingPreview")}</p>
        : result.kind === "image" ? <img className="preview-image" alt={name} src={srcFor(result.picture)} />
        : result.kind === "text" ? <><pre className="preview-text">{result.text}</pre>
          {result.truncated && <p className="muted">{t("preview.truncated")}</p>}</>
        : result.mime === "application/pdf" ? <Suspense fallback={<Spinner />}>
          <PdfPreview url={result.url} size={result.size} onFailure={() => setError(t("preview.unsupported"))} />
        </Suspense>
        : result.mime.startsWith("video/")
          ? <video ref={attachMedia} className="preview-video" controls preload="none" crossOrigin="anonymous" src={result.url} {...events} />
          : <audio ref={attachMedia} className="preview-audio" controls preload="none" crossOrigin="anonymous" src={result.url} {...events} />}
      <div className="dialog-actions">
        <button onClick={onDownload}><ArrowDownToLine size={16} /> {t("file.downloadTo")}</button>
      </div>
    </div>
  </Modal>;
}

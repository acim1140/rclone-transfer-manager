import { useEffect, useRef, useState } from "react";
import { GlobalWorkerOptions, getDocument, PDFDataRangeTransport, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useI18n } from "./i18n";
import { Spinner } from "./ui";

const RANGE_CHUNK = 64 * 1024;
const MAX_REQUEST = 4 * 1024 * 1024;
const TOTAL_BUDGET = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_RESIZE_BYTES = 16 * 1024 * 1024;
GlobalWorkerOptions.workerSrc = workerUrl;

class PreviewTransport extends PDFDataRangeTransport {
  private readonly abortController = new AbortController();
  private remaining = TOTAL_BUDGET;
  private queue = Promise.resolve();

  constructor(private url: string, size: number, private failed: () => void) {
    super(size, new Uint8Array(), false);
  }

  requestDataRange(begin: number, end: number) {
    this.queue = this.queue.then(async () => {
      if (this.abortController.signal.aborted) return;
      const length = end - begin;
      if (length <= 0 || length > MAX_REQUEST || length > this.remaining) throw new Error("PDF range budget");
      this.remaining -= length;
      const chunk = new Uint8Array(length);
      for (let offset = begin; offset < end; offset += RANGE_CHUNK) {
        const last = Math.min(offset + RANGE_CHUNK, end) - 1;
        const response = await fetch(this.url, {
          signal: this.abortController.signal, credentials: "omit", cache: "no-store",
          headers: { Range: `bytes=${offset}-${last}` },
        });
        if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${offset}-${last}/${this.length}`) {
          throw new Error("PDF preview returned an unexpected range");
        }
        const part = new Uint8Array(await response.arrayBuffer());
        if (part.length !== last - offset + 1) throw new Error("PDF preview range was incomplete");
        chunk.set(part, offset - begin);
      }
      this.onDataRange(begin, chunk);
    }).catch(() => {
      if (!this.abortController.signal.aborted) {
        this.abort();
        this.failed();
      }
    });
  }

  abort() {
    this.abortController.abort();
  }
}

export default function PdfPreview({ url, size, onFailure }: { url: string; size: number; onFailure: () => void }) {
  const { t } = useI18n();
  const canvas = useRef<HTMLCanvasElement>(null);
  const failure = useRef(onFailure);
  failure.current = onFailure;
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [rendering, setRendering] = useState(true);
  useEffect(() => {
    let active = true;
    setDocument(undefined);
    setPage(1);
    setRendering(true);
    const transport = new PreviewTransport(url, size, () => failure.current());
    const task = getDocument({
      range: transport, rangeChunkSize: RANGE_CHUNK, disableAutoFetch: true, disableStream: true,
      enableXfa: false, useSystemFonts: true, disableFontFace: true,
      maxImageSize: MAX_IMAGE_PIXELS, canvasMaxAreaInBytes: MAX_RESIZE_BYTES,
    });
    void task.promise.then(pdf => { if (active) setDocument(pdf); }).catch(() => { if (active) failure.current(); });
    return () => {
      active = false;
      transport.abort();
      void task.destroy().catch(() => {});
    };
  }, [url, size]);
  useEffect(() => {
    if (!document || !canvas.current) return;
    const target = canvas.current;
    let active = true;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    setRendering(true);
    void document.getPage(page).then(pdfPage => {
      if (!active) return;
      const original = pdfPage.getViewport({ scale: 1 });
      const viewport = pdfPage.getViewport({ scale: Math.min(1.35, 1050 / original.width, 1500 / original.height) });
      target.width = Math.ceil(viewport.width);
      target.height = Math.ceil(viewport.height);
      renderTask = pdfPage.render({ canvas: target, viewport });
      return renderTask.promise;
    }).then(() => { if (active) setRendering(false); }).catch(() => { if (active) failure.current(); });
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [document, page]);
  return <div className="pdf-preview">
    {rendering && <p className="preview-status" role="status"><Spinner /> {t("file.loadingPreview")}</p>}
    <canvas ref={canvas} aria-label={t("preview.pdfPage", { page, total: document?.numPages ?? 1 })} hidden={rendering} />
    {document && <div className="preview-page-nav">
      <button disabled={page <= 1 || rendering} onClick={() => setPage(value => value - 1)}>{t("preview.previousPage")}</button>
      <span>{t("preview.pdfPage", { page, total: document.numPages })}</span>
      <button disabled={page >= document.numPages || rendering} onClick={() => setPage(value => value + 1)}>{t("preview.nextPage")}</button>
    </div>}
  </div>;
}

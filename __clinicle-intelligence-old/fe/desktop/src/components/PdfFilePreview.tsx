// One page at a time of a PDF in a message (a PDF file, or the PDF rendition of an Office file), drawn on a canvas.
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, LoaderCircle } from "lucide-react";
import { PREVIEW_MAX_BYTES } from "@/lib/composer-attachments";
import { t } from "@/lib/i18n";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { requestMessageFile, useLocalFileSave, type MessageAttachmentContext } from "./AttachmentPreview";

async function readPdfBytes(response: Response, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get("content-length")) > PREVIEW_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("size");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("load");
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > PREVIEW_MAX_BYTES) throw new Error("size");
      parts.push(new Uint8Array(part.value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

export default function PdfFilePreview({ path, name, message }: { path: string; name: string; message: MessageAttachmentContext }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<"size" | "load" | null>(null);
  const save = useLocalFileSave(path, name, message);

  useEffect(() => {
    const cancel = new AbortController();
    let dispose: (() => void) | undefined;
    setError(null);
    setPdf(null);
    setPage(1);
    void (async () => {
      try {
        const bytes = await readPdfBytes(await requestMessageFile(path, message, cancel.signal), cancel.signal);
        const [{ getDocument, GlobalWorkerOptions }, { default: workerUrl }] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        cancel.signal.throwIfAborted();
        GlobalWorkerOptions.workerSrc = workerUrl;
        const loaded = getDocument({ data: bytes, useWasm: false });
        dispose = () => { void loaded.destroy().catch(() => {}); };
        const document = await loaded.promise;
        cancel.signal.throwIfAborted();
        setPdf(document);
      } catch (reason) {
        if (!cancel.signal.aborted) setError(reason instanceof Error && reason.message === "size" ? "size" : "load");
      }
    })();
    return () => { cancel.abort(); dispose?.(); };
  }, [path, message.threadId, message.messageId]);

  useEffect(() => {
    if (!pdf) return;
    const screen = canvas.current!;
    const cancel = new AbortController();
    // pdf.js lets a canvas take one render at a time, so a page change cancels the page still drawing.
    let drawing: { cancel: () => void } | undefined;
    void (async () => {
      try {
        const source = await pdf.getPage(page);
        cancel.signal.throwIfAborted();
        const natural = source.getViewport({ scale: 1 });
        const viewport = source.getViewport({ scale: Math.min(1.6, (screen.parentElement?.clientWidth || natural.width) / natural.width) });
        const ratio = window.devicePixelRatio || 1;
        screen.width = Math.ceil(viewport.width * ratio);
        screen.height = Math.ceil(viewport.height * ratio);
        screen.style.width = `${viewport.width}px`;
        screen.style.height = `${viewport.height}px`;
        const task = source.render({ canvas: screen, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
        drawing = task;
        await task.promise;
      } catch {
        if (!cancel.signal.aborted) setError("load");
      }
    })();
    return () => { cancel.abort(); drawing?.cancel(); };
  }, [pdf, page]);

  const saveButton = <button type="button" className="table-action" aria-label={t("attach.saveAria", { name })} title={t("attach.saveAria", { name })} disabled={save.state === "saving"} onClick={() => void save.save()}><Download size={14} /></button>;
  if (error) return <div className="p-8 text-center text-sm">
    <p role="alert" className="mb-3 text-ink-secondary">{t(error === "size" ? "pdf.tooLarge" : "pdf.failed")}</p>
    {saveButton}
    {save.state === "failed" && <p role="alert" className="mt-2 text-[12px] text-danger">{save.reason}</p>}
  </div>;
  if (!pdf) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("pdf.loading")}</div>;
  return <div className="flex flex-col items-center gap-2">
    <div className="flex items-center gap-2">
      <button type="button" className="table-action" aria-label={t("pdf.previous")} title={t("pdf.previous")} disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={14} className="rtl:rotate-180" /></button>
      <span className="text-[12px] text-ink-secondary">{t("pdf.page", { page, pages: pdf.numPages })}</span>
      <button type="button" className="table-action" aria-label={t("pdf.next")} title={t("pdf.next")} disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight size={14} className="rtl:rotate-180" /></button>
      {saveButton}
    </div>
    <div className="w-full overflow-auto text-center"><canvas ref={canvas} className="inline-block rounded border border-hairline/40 bg-white" /></div>
  </div>;
}

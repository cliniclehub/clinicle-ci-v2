import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { KNOWLEDGE_SOURCE_CHANGED, type KnowledgeSource } from "../../../../../be/ai/shared/knowledge-base";
import { buttonCls } from "../bot-panel/rows";
import { evidenceRanges } from "./knowledge-highlight";

const KnowledgePdfPage = lazy(() => import("./KnowledgePdfPage"));

type Original = { state: "loading" } | { state: "pdf"; bytes: ArrayBuffer } | { state: "image"; url: string } | { state: "text"; reason?: "changed" | "unavailable" | "render" | "image" };

/** The quote marked inside the passage it came from, or the quote alone when the passage is not known or does not hold it. */
function PassageText({ source }: { source: KnowledgeSource }) {
  const { context, quote } = source;
  const [range] = context ? evidenceRanges([context], quote) : [];
  return (
    <blockquote dir="auto" className="whitespace-pre-wrap break-words text-[13px] text-ink">
      {context && range
        ? <>{context.slice(0, range.start)}<mark className="bg-yellow-300 text-black">{context.slice(range.start, range.end)}</mark>{context.slice(range.end)}</>
        : <mark className="bg-yellow-300 text-black">{quote}</mark>}
    </blockquote>
  );
}

/** Where in the original the passage is: the PDF page or image frame, the Excel sheet, or the PowerPoint slide. */
function placeOf(source: KnowledgeSource): string | null {
  const { kind, page, label } = source;
  if (kind === "xlsx") return label || page !== undefined ? t("knowledgeBase.sourceSheet", { label: label ? `⁨${label}⁩` : String(page) }) : null;
  if (kind === "pptx") return page !== undefined ? t("knowledgeBase.sourceSlide", { page }) : null;
  if (kind === "docx" || kind === "html") return null;
  return page !== undefined ? t("knowledgeBase.sourcePage", { page }) : null;
}

async function fetchOriginal(url: string, signal?: AbortSignal): Promise<ArrayBuffer | "changed" | "unavailable"> {
  try {
    const res = await fetch(url, { signal, credentials: "same-origin" });
    if (res.ok) return await res.arrayBuffer();
    const body = await res.json().catch(() => ({})) as { code?: unknown };
    return res.status === 409 && body.code === KNOWLEDGE_SOURCE_CHANGED ? "changed" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Chromium shows no TIFF in an <img>. */
const isTiff = (name: string) => /\.tiff?$/iu.test(name);

/** Opens one cited source: the original PDF on its page with the quote boxed, an image beside its quote, or the passage
 * with the quote marked (with the original to download for Word, Excel, PowerPoint, HTML and TIFF files, never shown
 * here). `path` is the agent's Knowledge Base route. */
export function KnowledgeSourceDialog({ path, source, onClose, showExcerpt = false }: { path: string; source: KnowledgeSource; onClose(): void; showExcerpt?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const hasRevision = Boolean(source.revision);
  const opensPdf = !source.kind && source.page !== undefined && hasRevision;
  const tiff = source.kind === "image" && isTiff(source.name);
  const opensImage = source.kind === "image" && !tiff && hasRevision;
  const downloads = source.kind !== undefined && (source.kind !== "image" || tiff) && hasRevision;
  const originalUrl = `${path}/${encodeURIComponent(source.id)}/original?revision=${encodeURIComponent(source.revision ?? "")}`;
  const [original, setOriginal] = useState<Original>(opensPdf || opensImage ? { state: "loading" } : { state: "text" });
  const [downloading, setDownloading] = useState(false);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    // Close before unmount so the browser puts focus back on the button that opened it.
    return () => { if (element.open) element.close(); };
  }, []);

  useEffect(() => {
    if (!opensPdf && !opensImage) return;
    const cancel = new AbortController();
    let imageUrl = "";
    void (async () => {
      const got = await fetchOriginal(originalUrl, cancel.signal);
      if (cancel.signal.aborted) return;
      if (typeof got === "string") setOriginal({ state: "text", reason: got });
      else if (opensPdf) setOriginal({ state: "pdf", bytes: got });
      else {
        imageUrl = URL.createObjectURL(new Blob([got]));
        setOriginal({ state: "image", url: imageUrl });
      }
    })();
    return () => {
      cancel.abort();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [originalUrl, opensPdf, opensImage]);

  async function download() {
    setDownloading(true);
    const got = await fetchOriginal(originalUrl);
    setDownloading(false);
    if (typeof got === "string") {
      setOriginal({ state: "text", reason: got });
      return;
    }
    const url = URL.createObjectURL(new Blob([got]));
    const link = document.createElement("a");
    link.href = url;
    link.download = source.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  const name = `⁨${source.name}⁩`;
  const reason = original.state === "text" ? original.reason : undefined;
  const place = placeOf(source);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="knowledge-source-title"
      data-knowledge-source-dialog
      className="m-auto flex max-h-[90vh] w-[min(820px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl border border-hairline/50 bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/60"
      // Escape closes this dialog only: the Bot Settings panel behind it listens for the same key.
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline/50 px-4 py-3">
        <h3 id="knowledge-source-title" className="min-w-0 flex-1 break-words text-[14px] font-medium">{name}</h3>
        {place && <span data-knowledge-source-place className="text-[12px] text-ink-secondary">{place}</span>}
        {downloads && <button type="button" className={buttonCls} disabled={downloading} onClick={() => void download()}>{t("knowledgeBase.downloadOriginal")}</button>}
        {source.location && <span className="text-[12px] text-ink-secondary" dir="auto">{source.location}</span>}
        {source.link && <a className="text-[12px] underline" href={source.link} target="_blank" rel="noopener noreferrer">{t("knowledgeSources.drive.open")}</a>}
        <button type="button" className={buttonCls} onClick={onClose}>{t("knowledgeBase.closeSource")}</button>
      </header>
      <div className="min-h-0 flex-1 space-y-2 overflow-auto px-4 py-3">
        {(showExcerpt || source.location || original.state === "text") && <PassageText source={source} />}
        {original.state === "loading" && <p role="status" className="text-[12px] text-ink-secondary">{t("knowledgeBase.sourceLoading")}</p>}
        {original.state === "pdf" && (
          <Suspense fallback={<p role="status" className="text-[12px] text-ink-secondary">{t("knowledgeBase.sourceLoading")}</p>}>
            <KnowledgePdfPage bytes={original.bytes} page={source.page!} quote={source.quote} anchor={source.context}
              onFailed={() => setOriginal({ state: "text", reason: "render" })} />
          </Suspense>
        )}
        {original.state === "image" && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <img src={original.url} alt={t("knowledgeBase.sourceImageAlt", { name })} className="max-h-[70vh] min-w-0 max-w-full object-contain sm:w-3/5"
              onError={() => setOriginal({ state: "text", reason: "image" })} />
            <div className="min-w-0 sm:w-2/5"><PassageText source={source} /></div>
          </div>
        )}
        {reason === "changed" && <p role="status" data-knowledge-source-changed className="text-[12px] text-warning">{t("knowledgeBase.sourceChanged")}</p>}
        {reason === "unavailable" && <p role="status" className="text-[12px] text-warning">{t("knowledgeBase.sourceUnavailable")}</p>}
        {reason === "image" && <p role="status" className="text-[12px] text-warning">{t("knowledgeBase.sourceImageFailed")}</p>}
        {tiff && <p role="status" data-knowledge-source-tiff className="text-[12px] text-ink-secondary">{t("knowledgeBase.sourceTiffNotShown")}</p>}
        {reason === "render" && <p role="status" className="text-[12px] text-warning">{t("knowledgeBase.sourceRenderFailed")}</p>}
      </div>
    </dialog>
  );
}

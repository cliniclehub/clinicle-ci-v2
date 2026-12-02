// One page of an original PDF, drawn sharp on a canvas, with the quoted excerpt boxed. Adapted from Clinicle
// Intelligence V1 (Apache-2.0, same owner); there is no OCR here, so a page without a text layer shows no box.
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { evidenceRanges } from "./knowledge-highlight";
import "pdfjs-dist/web/pdf_viewer.css";

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export default function KnowledgePdfPage({ bytes, page, quote, anchor, onFailed }: {
  bytes: ArrayBuffer;
  page: number;
  quote: string;
  anchor?: string;
  /** The page could not be drawn: the caller shows the passage instead. */
  onFailed?: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const firstHighlight = useRef<HTMLDivElement>(null);
  const failed = useRef(onFailed);
  failed.current = onFailed;
  const [ready, setReady] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [error, setError] = useState(false);

  useEffect(() => {
    const holder = frame.current!;
    const screen = canvas.current!;
    const textLayer = layer.current!;
    const cancel = new AbortController();
    let dispose: (() => void) | undefined;

    async function show() {
      const [{ getDocument, GlobalWorkerOptions, TextLayer }, { default: workerUrl }] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      ]);
      cancel.signal.throwIfAborted();
      GlobalWorkerOptions.workerSrc = workerUrl;
      // pdfjs-dist 6.5 has no eval path to disable (isEvalSupported is gone). pdf.js hands the bytes to its worker, which empties the buffer; a copy keeps the caller's.
      const loaded = getDocument({ data: new Uint8Array(bytes.slice(0)), useWasm: false });
      dispose = () => { void loaded.destroy().catch(() => {}); };
      const source = await (await loaded.promise).getPage(page);
      cancel.signal.throwIfAborted();
      const natural = source.getViewport({ scale: 1 });
      const viewport = source.getViewport({ scale: Math.min(1.6, (holder.clientWidth || natural.width) / natural.width) });
      const ratio = window.devicePixelRatio || 1;
      screen.width = Math.ceil(viewport.width * ratio);
      screen.height = Math.ceil(viewport.height * ratio);
      screen.style.width = `${viewport.width}px`;
      screen.style.height = `${viewport.height}px`;
      textLayer.style.setProperty("--total-scale-factor", String(viewport.scale));
      textLayer.style.setProperty("--scale-factor", String(viewport.scale));
      await source.render({ canvas: screen, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] }).promise;
      cancel.signal.throwIfAborted();

      const text = await source.getTextContent();
      const overlay = new TextLayer({ textContentSource: text, viewport, container: textLayer });
      const releasePdf = dispose;
      dispose = () => { overlay.cancel(); releasePdf?.(); };
      await overlay.render();
      const bounds = screen.getBoundingClientRect();
      const lineEnds = text.items.flatMap((item) => "str" in item ? [item.hasEOL] : []);
      const highlights = evidenceRanges(overlay.textContentItemsStr, quote, anchor, lineEnds).flatMap(({ item, start, end }) => {
        const node = overlay.textDivs[item]?.firstChild;
        if (!node || node.nodeType !== Node.TEXT_NODE || end > (node.textContent?.length ?? 0)) return [];
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        return Array.from(range.getClientRects(), (rect) => ({
          left: (rect.left - bounds.left) / bounds.width,
          top: (rect.top - bounds.top) / bounds.height,
          width: rect.width / bounds.width,
          height: rect.height / bounds.height,
        }));
      });
      if (!cancel.signal.aborted) {
        setBoxes(highlights);
        setReady(true);
      }
    }
    void show().catch(() => {
      if (cancel.signal.aborted) return;
      setError(true);
      failed.current?.();
    });
    return () => { cancel.abort(); dispose?.(); textLayer.replaceChildren(); };
  }, [bytes, page, quote, anchor]);

  useEffect(() => {
    if (ready) firstHighlight.current?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [ready]);

  return <div>
    {!ready && !error && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{t("knowledgeBase.sourceLoading")}</p>}
    {error && <p role="status" className="mb-2 text-[12px] text-warning">{t("knowledgeBase.sourceRenderFailed")}</p>}
    {ready && boxes.length === 0 && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{t("knowledgeBase.highlightUnavailable")}</p>}
    <div ref={frame} className={error ? "hidden" : "w-full"}>
      <div dir="ltr" className="relative mx-auto w-fit">
        <canvas ref={canvas} aria-label={t("knowledgeBase.openSourcePage", { page })} className="block" />
        <div ref={layer} aria-hidden className="textLayer pointer-events-none opacity-0" />
        {boxes.map(({ left, top, width, height }, index) => <div key={index} ref={index === 0 ? firstHighlight : undefined}
          aria-hidden className="pointer-events-none absolute border border-amber-600/70 bg-yellow-300/45 mix-blend-multiply"
          style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` }} />)}
      </div>
    </div>
  </div>;
}

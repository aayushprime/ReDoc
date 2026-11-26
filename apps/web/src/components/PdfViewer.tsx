import { normalizeWithMap } from "@redoc/core/text";
import { GlobalWorkerOptions, TextLayer, getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";

GlobalWorkerOptions.workerSrc = workerUrl;

/** A fixed scale, or fit the page width / the whole page into the available area. */
export type Zoom = number | "width" | "page";

interface Props {
  url: string;
  zoom: Zoom;
  /** Verbatim evidence to light up on the page (matched with the same normalisation as the backend). */
  quote: string | null;
  onPages?: (n: number) => void;
  /** Reports the scale actually used (useful to display "fit" modes as a percentage). */
  onScale?: (scale: number) => void;
}

/**
 * Renders every page of the PDF to canvas with a pdf.js text layer on top.
 * The text layer is what lets us find the evidence quote and highlight the
 * exact spans on the page, not just in the extracted text.
 * Mount it with key={url}: a new file is a new viewer.
 */
export function PdfViewer({ url, zoom, quote, onPages, onScale }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [renderTick, setRenderTick] = useState(0);

  // Load the document.
  useEffect(() => {
    let cancelled = false;
    const task = getDocument({ url });
    task.promise.then(
      (d) => {
        if (cancelled) return;
        setDoc(d);
        onPages?.(d.numPages);
      },
      (err: Error) => !cancelled && setError(err.message),
    );
    return () => {
      cancelled = true;
      void task.destroy();
    };
    // onPages is a callback prop; reloading on its identity would refetch the PDF.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // Track the scroll area's visible box (minus its padding) for the fit modes.
  useEffect(() => {
    const scroller = hostRef.current?.parentElement;
    if (!scroller) return;
    const measure = () => {
      const cs = getComputedStyle(scroller);
      const px = (v: string) => parseFloat(v) || 0;
      setBox({
        w: Math.floor(scroller.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight)),
        h: Math.floor(scroller.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom)),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, []);

  // Render pages whenever the document, zoom or width changes.
  useEffect(() => {
    const host = hostRef.current;
    if (!doc || !host || box.w === 0) return;
    let cancelled = false;
    const tasks: { cancel(): void }[] = [];

    (async () => {
      const first = await doc.getPage(1);
      const base = first.getViewport({ scale: 1 });
      const fitWidth = box.w / base.width;
      const fitPage = Math.min(fitWidth, box.h / base.height);
      const scale = Math.max(0.25, zoom === "width" ? fitWidth : zoom === "page" ? fitPage : zoom);
      onScale?.(scale);
      const dpr = window.devicePixelRatio || 1;
      const frag = document.createDocumentFragment();

      for (let n = 1; n <= doc.numPages; n++) {
        if (cancelled) return;
        const page = n === 1 ? first : await doc.getPage(n);
        const viewport = page.getViewport({ scale });
        const wrap = document.createElement("div");
        wrap.className = "pdf-page";
        wrap.style.width = `${Math.floor(viewport.width)}px`;
        wrap.style.height = `${Math.floor(viewport.height)}px`;
        wrap.style.setProperty("--total-scale-factor", String(scale));

        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        canvas.setAttribute("aria-label", `Page ${n}`);
        canvas.setAttribute("role", "img");
        wrap.appendChild(canvas);

        const textDiv = document.createElement("div");
        textDiv.className = "textLayer";
        wrap.appendChild(textDiv);
        frag.appendChild(wrap);

        const renderTask = page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
        tasks.push(renderTask);
        await renderTask.promise.catch(() => undefined);
        const tl = new TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport });
        tasks.push(tl);
        await tl.render().catch(() => undefined);
      }
      if (cancelled) return;
      host.replaceChildren(frag);
      setRenderTick((t) => t + 1);
    })().catch((err: Error) => !cancelled && setError(err.message));

    return () => {
      cancelled = true;
      tasks.forEach((t) => t.cancel());
    };
    // onScale is a callback prop; it must not trigger a re-render of every page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, zoom, box.w, box.h]);

  // Highlight the quote across text-layer spans.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.querySelectorAll(".textLayer .hl").forEach((el) => el.classList.remove("hl"));
    if (!quote) return;
    const spans = [...host.querySelectorAll<HTMLElement>(".textLayer span")].filter((s) => !s.querySelector("span"));
    const hit = matchSpans(spans, quote, " ") ?? matchSpans(spans, quote, "");
    if (!hit) return;
    hit.forEach((s) => s.classList.add("hl"));
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    hit[0]!.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  }, [quote, renderTick]);

  if (error) return <p className="viewer__msg">Could not render this PDF: {error}</p>;
  return (
    <>
      {!doc && <p className="viewer__msg">Loading PDF</p>}
      <div ref={hostRef} className="pdf-pages" />
    </>
  );
}

/** Join span texts with `sep`, find the normalised quote, return the spans it covers. */
function matchSpans(spans: HTMLElement[], quote: string, sep: string): HTMLElement[] | null {
  let joined = "";
  const owner: number[] = [];
  spans.forEach((s, i) => {
    const t = s.textContent ?? "";
    if (i > 0 && sep) {
      joined += sep;
      owner.push(i);
    }
    joined += t;
    for (let k = 0; k < t.length; k++) owner.push(i);
  });
  const hay = normalizeWithMap(joined);
  const q = normalizeWithMap(quote).text;
  if (!q) return null;
  const at = hay.text.indexOf(q);
  if (at < 0) return null;
  const startSpan = owner[hay.map[at]!]!;
  const endSpan = owner[hay.map[at + q.length - 1]!]!;
  return spans.slice(startSpan, endSpan + 1);
}

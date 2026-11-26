import { useEffect, useRef } from "react";

/** The parsed text of the viewed version, with the selected value's evidence lit. */
export function DocumentText({ text, highlight }: { text: string; highlight: { start: number; end: number } | null }) {
  const markRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    markRef.current?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [highlight?.start, highlight?.end]);

  const valid = highlight && highlight.start >= 0 && highlight.end <= text.length && highlight.start < highlight.end;
  return (
    <pre className="source">
      {valid ? (
        <>
          {text.slice(0, highlight.start)}
          <mark ref={markRef}>{text.slice(highlight.start, highlight.end)}</mark>
          {text.slice(highlight.end)}
        </>
      ) : (
        text
      )}
    </pre>
  );
}

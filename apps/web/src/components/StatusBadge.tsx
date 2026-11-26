import type { ExtractionStatus } from "@redoc/contracts";
import { InfoPopover } from "./InfoPopover";

const STATUS: Record<ExtractionStatus, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "chip chip--live" },
  extracting: { label: "Extracting", cls: "chip chip--live" },
  extracted: { label: "Extracted", cls: "chip chip--ink" },
  failed: { label: "Failed", cls: "chip chip--error" },
  superseded: { label: "Superseded", cls: "chip chip--muted" },
};

/** Extraction status chip. A failure carries its error behind an (i) popover instead of inline text. */
export function StatusBadge({ status, error }: { status: ExtractionStatus; error?: string | null }) {
  const s = STATUS[status];
  return (
    <span className="status">
      <span className={s.cls}>{s.label}</span>
      {status === "failed" && error && (
        <InfoPopover label="Why it failed">
          <strong className="popover__title">Extraction failed</strong>
          <span className="popover__body">{error}</span>
          <span className="popover__hint">Retry from the document page once the cause is fixed.</span>
        </InfoPopover>
      )}
    </span>
  );
}

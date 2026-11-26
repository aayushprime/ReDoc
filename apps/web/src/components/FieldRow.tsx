import type { ReviewRequest, ValueDto } from "@redoc/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { INPUT_HINT, displayValue, fieldLabel, relativeTime } from "../format";

export function statusTag(v: ValueDto): { label: string; cls: string } {
  if (v.reviewStatus === "pending") {
    if (v.carryStatus === "changed") return { label: "Changed", cls: "tag tag--todo" };
    if (v.value === null) return { label: "Gap", cls: "tag tag--gap" };
    return { label: "To review", cls: "tag tag--todo" };
  }
  if (v.reviewStatus === "carried_over") return { label: `Carried${v.review?.origin ? ` v${v.review.origin.versionNo}` : ""}`, cls: "tag tag--carried" };
  if (v.reviewStatus === "corrected") return { label: "Corrected", cls: "tag tag--ink" };
  return { label: "Approved", cls: "tag tag--ok" };
}

const verb = (action: string, corrected: boolean) => (action === "corrected" || (action === "carried_over" && corrected) ? "corrected" : "approved");

interface Props {
  value: ValueDto;
  documentId: string;
  readOnly: boolean;
  selected: boolean;
  /** Whether the correction form is open (owned by the page so the "e" shortcut can open it). */
  correcting: boolean;
  onCorrect: (open: boolean) => void;
  onSelect: () => void;
  onReviewed: () => void;
}

/** One compact line per field; the selected line opens to show its quote, history and the correction form. */
export function FieldRow({ value: v, documentId, readOnly, selected, correcting, onCorrect, onSelect, onReviewed }: Props) {
  const qc = useQueryClient();
  const rowRef = useRef<HTMLLIElement>(null);

  const mutation = useMutation({
    mutationFn: (body: ReviewRequest) => api.review(v.id, body),
    onSuccess: async () => {
      onCorrect(false);
      await qc.invalidateQueries({ queryKey: ["document", documentId] });
      qc.invalidateQueries({ queryKey: ["documents"] });
      onReviewed();
    },
  });

  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const tag = statusTag(v);
  const isGap = v.value === null;
  const corrected = v.review?.correctedValue != null;
  const numeric = v.type !== "string";
  const approved = v.reviewStatus === "approved";

  return (
    <li ref={rowRef} className="frow" data-selected={selected} data-pending={v.reviewStatus === "pending"}>
      <div className="frow__line">
        <button type="button" className="frow__main" onClick={onSelect} aria-expanded={selected}>
          <span className="frow__label">{fieldLabel(v.field)}</span>
          <span className={`frow__value${numeric ? " num" : ""}${isGap && !corrected ? " frow__value--gap" : ""}`} title={v.effectiveValue ?? v.gapReason ?? ""}>
            {isGap && !corrected ? "Not found" : displayValue(v.type, v.effectiveValue)}
          </span>
        </button>
        <span className={tag.cls}>{tag.label}</span>
        {!readOnly && (
          <span className="frow__actions">
            <button
              type="button"
              className="icon-btn"
              data-variant="approve"
              aria-pressed={approved}
              aria-label={approved ? `${fieldLabel(v.field)} approved` : v.reviewStatus === "carried_over" ? `Re-approve ${fieldLabel(v.field)}` : `Approve ${fieldLabel(v.field)}`}
              title={isGap ? "Enter a value to resolve a gap" : approved ? "Approved" : "Approve (a)"}
              disabled={isGap || approved || mutation.isPending}
              onClick={() => mutation.mutate({ action: "approve" })}
            >
              <Check size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={isGap ? `Enter a value for ${fieldLabel(v.field)}` : `Correct ${fieldLabel(v.field)}`}
              title="Correct (e)"
              disabled={mutation.isPending}
              onClick={() => onCorrect(true)}
            >
              <Pencil size={15} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>

      {selected && (
        <div className="frow__detail">
          {isGap ? (
            <p className="frow__gap">
              {v.gapReason}
              {v.rawValue && <> The model claimed “{v.rawValue}”, which is not in the document text.</>}
            </p>
          ) : (
            <blockquote className="quote">{v.evidence}</blockquote>
          )}
          {corrected && (
            <p className="frow__meta">
              Extracted as <s>{displayValue(v.type, v.value)}</s>
            </p>
          )}
          {v.previous && (
            <p className="frow__meta frow__prev">
              Version {v.previous.versionNo}: <span className={numeric ? "num" : undefined}>{displayValue(v.type, v.previous.effectiveValue)}</span>
              {v.previous.review ? `, ${verb(v.previous.review.action, v.previous.review.correctedValue != null)} by ${v.previous.review.reviewer}` : ", never reviewed"}
              {v.previous.evidence && <span className="frow__prevquote">“{v.previous.evidence}”</span>}
            </p>
          )}
          {v.review && !v.previous && (
            <p className="frow__meta">
              {verb(v.review.action, corrected) === "corrected" ? "Corrected" : "Approved"} by {v.review.reviewer}
              {v.review.origin ? ` in version ${v.review.origin.versionNo}` : ""}, {relativeTime(v.review.origin?.createdAt ?? v.review.createdAt)}
              {v.review.note && <>. “{v.review.note}”</>}
            </p>
          )}
          {correcting && !readOnly && (
            <CorrectForm
              value={v}
              pending={mutation.isPending}
              invalid={mutation.isError}
              onCancel={() => onCorrect(false)}
              onSave={(value, note) => mutation.mutate({ action: "correct", value, note })}
            />
          )}
          {mutation.error && (
            <p className="form-error" role="alert">
              {mutation.error.message}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** Mounted fresh each time the form opens, so it starts from the current value without an effect. */
function CorrectForm({
  value: v,
  pending,
  invalid,
  onCancel,
  onSave,
}: {
  value: ValueDto;
  pending: boolean;
  invalid: boolean;
  onCancel: () => void;
  onSave: (value: string, note: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(v.effectiveValue ?? "");
  const [note, setNote] = useState("");
  const numeric = v.type !== "string";
  return (
    <form
      className="frow__form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(draft, note.trim() || undefined);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onCancel();
      }}
    >
      <input
        autoFocus
        name="value"
        aria-label="Corrected value"
        autoComplete="off"
        inputMode={v.type === "string" || v.type === "date" ? "text" : "decimal"}
        className={`mini-input${numeric ? " num" : ""}`}
        value={draft}
        aria-invalid={invalid}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={INPUT_HINT[v.type]}
      />
      <input name="note" aria-label="Note" autoComplete="off" className="mini-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note, optional" />
      <button type="submit" className="btn btn--primary btn--sm" disabled={!draft.trim() || pending} aria-busy={pending}>
        Save
      </button>
      <button type="button" className="btn btn--quiet btn--sm" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

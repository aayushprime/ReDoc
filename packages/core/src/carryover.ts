import type { CarryStatus, FieldType, ReviewAction } from "@redoc/contracts";
import { containsEvidence, normalizeWithMap } from "./text.js";
import { valuesEqual } from "./values.js";

/**
 * Carry-over: deciding which reviews survive a new document version.
 *
 * Definition of "unchanged" (per field, compared against the most recent
 * previously *extracted* version of the same document):
 *
 *   both gaps                                                     -> unchanged
 *   exactly one gap                                               -> changed
 *   valuesEqual(type, prev.value, next.value)
 *     AND prev.evidence still occurs (normalised-verbatim) somewhere in the new text -> unchanged
 *   otherwise                                                     -> changed
 *
 * Why this holds up when text shifts: it never compares offsets, line numbers or
 * page positions — only "is the passage the reviewer looked at still in the
 * document" and "did the extracted value stay the same". Inserting a paragraph
 * above a field moves everything but changes neither condition. If the model
 * quotes a slightly different passage for the same field in v2, we still carry
 * over as long as the *old* passage survives and the value matches.
 *
 * It errs toward re-review: when in doubt (value differs, old passage edited or
 * removed), the value goes back to pending with the previous value + review shown.
 */

export interface PrevReview {
  id: string;
  action: ReviewAction;
  correctedValue: string | null;
  note: string | null;
  reviewer: string;
  /** For a carried_over review: the original human review it descends from. */
  carriedFromReviewId: string | null;
}

export interface PrevValueForCarry {
  id: string;
  field: string;
  type: FieldType;
  value: string | null;
  evidence: string | null;
  latestReview: PrevReview | null;
}

export interface NextValueForCarry {
  field: string;
  type: FieldType;
  value: string | null;
  evidence: string | null;
}

export interface CarryDecision {
  field: string;
  carryStatus: CarryStatus;
  prevValueId: string | null;
  /** Present when the previous review is carried over onto the new value. */
  carry: {
    /** The original human review this descends from (chain collapsed). */
    originReviewId: string;
    correctedValue: string | null;
    note: string | null;
    reviewer: string;
  } | null;
}

export function isUnchanged(prev: PrevValueForCarry, next: NextValueForCarry, newText: ReturnType<typeof normalizeWithMap>): boolean {
  if (prev.value === null && next.value === null) return true;
  if (prev.value === null || next.value === null) return false;
  if (!valuesEqual(next.type, prev.value, next.value)) return false;
  return containsEvidence(newText, prev.evidence);
}

export function planCarryOver(
  prev: readonly PrevValueForCarry[] | null,
  next: readonly NextValueForCarry[],
  newText: string,
): CarryDecision[] {
  const normalized = normalizeWithMap(newText);
  const prevByField = new Map((prev ?? []).map((p) => [p.field, p]));

  return next.map((n) => {
    const p = prevByField.get(n.field);
    if (!p) return { field: n.field, carryStatus: "new", prevValueId: null, carry: null };
    if (!isUnchanged(p, n, normalized)) {
      return { field: n.field, carryStatus: "changed", prevValueId: p.id, carry: null };
    }
    const r = p.latestReview;
    return {
      field: n.field,
      carryStatus: "unchanged",
      prevValueId: p.id,
      carry: r
        ? {
            originReviewId: r.carriedFromReviewId ?? r.id,
            correctedValue: r.correctedValue,
            note: r.note,
            reviewer: r.reviewer,
          }
        : null,
    };
  });
}

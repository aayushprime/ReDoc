import type { FieldSpec, FieldType } from "@redoc/contracts";
import { findEvidence, normalizeWithMap } from "./text.js";
import { evidenceSupportsValue, normalizeValue } from "./values.js";

/** What the LLM returned for one field (shape enforced by the LLM's JSON schema). */
export interface RawFieldResult {
  field: string;
  found: boolean;
  value: string | null;
  evidence: string | null;
  reason: string | null;
}

/** A value ready to be persisted: either a validated value with evidence, or a gap with a reason. */
export interface ValidatedValue {
  field: string;
  type: FieldType;
  /** Canonical value; null => gap. */
  value: string | null;
  /** What the model said, kept for debugging even when rejected. */
  rawValue: string | null;
  /** The model's quote (kept even when rejected, so reviewers/debuggers can see what was claimed). */
  evidence: string | null;
  /** Span of the evidence in the version's parsed text; null for gaps. */
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
}

function gap(spec: FieldSpec, reason: string, raw?: RawFieldResult): ValidatedValue {
  return {
    field: spec.field,
    type: spec.type,
    value: null,
    rawValue: raw?.value ?? null,
    evidence: raw?.evidence ?? null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason: reason,
  };
}

/**
 * Turn raw model output into values we are willing to store.
 * Invariant: a non-null `value` ALWAYS has evidence that occurs (normalised-verbatim)
 * in `text` — the parsed text of the exact version being extracted.
 * Exactly one result per expected field, in spec order; unknown fields are dropped.
 */
export function validateExtraction(
  specs: readonly FieldSpec[],
  text: string,
  results: readonly RawFieldResult[],
): ValidatedValue[] {
  const normalized = normalizeWithMap(text);
  const byField = new Map<string, RawFieldResult>();
  for (const r of results) if (!byField.has(r.field)) byField.set(r.field, r);

  return specs.map((spec) => {
    const r = byField.get(spec.field);
    if (!r) return gap(spec, "model did not return this field");
    if (!r.found || r.value === null || r.value.trim() === "") {
      return gap(spec, r.reason?.trim() || "not found in document", r);
    }
    if (!r.evidence || r.evidence.trim() === "") {
      return gap(spec, "model returned a value without evidence", r);
    }
    const span = findEvidence(normalized, r.evidence);
    if (!span) {
      return gap(spec, "evidence quote does not appear verbatim in the document text", r);
    }
    const norm = normalizeValue(spec.type, r.value);
    if (!norm.ok) return gap(spec, norm.reason, r);
    const unsupported = evidenceSupportsValue(spec.type, norm.value, r.evidence);
    if (unsupported) return gap(spec, unsupported, r);
    return {
      field: spec.field,
      type: spec.type,
      value: norm.value,
      rawValue: r.value,
      evidence: r.evidence,
      evidenceStart: span.start,
      evidenceEnd: span.end,
      gapReason: null,
    };
  });
}

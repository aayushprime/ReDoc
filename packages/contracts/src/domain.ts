/**
 * Domain vocabulary shared by every package. Kept as `as const` tuples so the
 * same lists drive Postgres enums (db), zod schemas (contracts) and UI labels.
 */

export const DOCUMENT_TYPES = ["invoice", "lease", "market_report"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const FIELD_TYPES = ["string", "date", "money", "number", "percent"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/**
 * Lifecycle of one extraction (there is exactly one extraction per document version).
 *  queued      -> waiting for a worker (the row itself is the outbox entry)
 *  extracting  -> a worker holds the lease
 *  extracted   -> values committed (terminal)
 *  failed      -> visible, retryable (terminal until retried)
 *  superseded  -> a newer version arrived before this one finished (terminal)
 */
export const EXTRACTION_STATUSES = ["queued", "extracting", "extracted", "failed", "superseded"] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];

/** Review state of a single extracted value (denormalised from the append-only reviews table). */
export const REVIEW_STATUSES = ["pending", "approved", "corrected", "carried_over"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Review actions as stored in the append-only `reviews` table. */
export const REVIEW_ACTIONS = ["approved", "corrected", "carried_over"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

/**
 * How a value relates to the previous extracted version of the same document.
 *  new        -> no previous version, or the field did not exist before
 *  unchanged  -> same value and the previous evidence still appears in this version's text
 *  changed    -> anything else; goes back to pending and shows the previous value + review
 */
export const CARRY_STATUSES = ["new", "unchanged", "changed"] as const;
export type CarryStatus = (typeof CARRY_STATUSES)[number];

export interface FieldSpec {
  field: string;
  type: FieldType;
}

/** Mirrors fixtures/expected-fields.json (asserted equal in tests). */
export const FIELD_SPECS: Record<DocumentType, readonly FieldSpec[]> = {
  invoice: [
    { field: "invoice_number", type: "string" },
    { field: "issue_date", type: "date" },
    { field: "due_date", type: "date" },
    { field: "vendor_name", type: "string" },
    { field: "total_amount", type: "money" },
  ],
  lease: [
    { field: "tenant_name", type: "string" },
    { field: "monthly_rent", type: "money" },
    { field: "security_deposit", type: "money" },
    { field: "lease_start", type: "date" },
    { field: "term_months", type: "number" },
  ],
  market_report: [
    { field: "report_quarter", type: "string" },
    { field: "market_area", type: "string" },
    { field: "vacancy_rate", type: "percent" },
    { field: "average_rent_1br", type: "money" },
    { field: "year_over_year_rent_growth", type: "percent" },
    { field: "median_household_income", type: "money" },
  ],
};

export function isDocumentType(x: unknown): x is DocumentType {
  return typeof x === "string" && (DOCUMENT_TYPES as readonly string[]).includes(x);
}

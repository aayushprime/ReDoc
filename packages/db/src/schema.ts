import { CARRY_STATUSES, EXTRACTION_STATUSES, FIELD_TYPES, REVIEW_ACTIONS, REVIEW_STATUSES } from "@redoc/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const extractionStatus = pgEnum("extraction_status", EXTRACTION_STATUSES);
export const reviewStatus = pgEnum("review_status", REVIEW_STATUSES);
export const reviewAction = pgEnum("review_action", REVIEW_ACTIONS);
export const carryStatus = pgEnum("carry_status", CARRY_STATUSES);
export const fieldType = pgEnum("field_type", FIELD_TYPES);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** A logical document (e.g. "Invoice INV-2025-0847"). Never changes content; versions do. */
export const documents = pgTable("documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable id from an external system (the fixtures manifest), used for idempotent seeding. */
  externalId: text("external_id").unique(),
  type: text("type").notNull(),
  title: text("title").notNull(),
  latestVersionNo: integer("latest_version_no").notNull().default(0),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  // List sorting/paging and the review queue's (updated_at, id) keyset.
  index("documents_updated_idx").on(t.updatedAt, t.id),
  index("documents_created_idx").on(t.createdAt, t.id),
]);

/** One uploaded file for a document. Immutable once parsed. */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id").notNull().references(() => documents.id),
    versionNo: integer("version_no").notNull(),
    storageKey: text("storage_key").notNull(),
    fileSha256: text("file_sha256").notNull(),
    fileSize: integer("file_size").notNull(),
    originalFilename: text("original_filename"),
    /** Parsed text, stored once: evidence validation + review UI for version N always use this. */
    parsedText: text("parsed_text"),
    parserVersion: text("parser_version"),
    pageCount: integer("page_count"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("document_versions_doc_version_uq").on(t.documentId, t.versionNo)],
);

/**
 * Exactly one extraction per version. This row is the durable record of the work
 * AND the outbox: Redis/BullMQ only ever holds a pointer (jobId = extraction id).
 * Everything a user can see about the job lives here.
 */
export const extractions = pgTable(
  "extractions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id").notNull().references(() => documentVersions.id),
    status: extractionStatus("status").notNull().default("queued"),
    /** Number of times a worker has claimed this extraction. */
    attempts: integer("attempts").notNull().default(0),
    /** Fencing token: only the worker holding this token may commit results. */
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: ts("lease_expires_at"),
    lastError: text("last_error"),
    /** Version whose reviews were considered for carry-over (null when there was none). */
    baselineVersionId: uuid("baseline_version_id").references(() => documentVersions.id),
    supersededByVersionId: uuid("superseded_by_version_id").references(() => documentVersions.id),
    queuedAt: ts("queued_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("extractions_version_uq").on(t.versionId),
    // The reconciler's scan: only non-terminal rows, so this stays tiny at any scale.
    index("extractions_active_idx").on(t.status, t.updatedAt).where(sql`${t.status} in ('queued','extracting')`),
  ],
);

/** Every LLM call, successful or not: prompt + raw response for debugging and cost tracking. */
export const extractionAttempts = pgTable(
  "extraction_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    extractionId: uuid("extraction_id").notNull().references(() => extractions.id),
    attemptNo: integer("attempt_no").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    prompt: jsonb("prompt").notNull(),
    rawResponse: jsonb("raw_response"),
    error: text("error"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    startedAt: ts("started_at").notNull(),
    finishedAt: ts("finished_at").notNull().defaultNow(),
  },
  (t) => [index("extraction_attempts_extraction_idx").on(t.extractionId)],
);

/**
 * One row per (version, expected field). Written once by the extraction commit and
 * never updated except for the denormalised review pointer. A gap is a row with
 * value = null and gap_reason set.
 */
export const extractedValues = pgTable(
  "extracted_values",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id").notNull().references(() => documentVersions.id),
    extractionId: uuid("extraction_id").notNull().references(() => extractions.id),
    field: text("field").notNull(),
    fieldType: fieldType("field_type").notNull(),
    value: text("value"),
    rawValue: text("raw_value"),
    evidence: text("evidence"),
    evidenceStart: integer("evidence_start"),
    evidenceEnd: integer("evidence_end"),
    gapReason: text("gap_reason"),
    carryStatus: carryStatus("carry_status").notNull(),
    /** Same field on the baseline version (for "what changed" display). */
    prevValueId: uuid("prev_value_id").references((): AnyPgColumn => extractedValues.id),
    /** Denormalised from the latest review row; updated in the same tx as each review insert. */
    reviewStatus: reviewStatus("review_status").notNull().default("pending"),
    currentReviewId: uuid("current_review_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Idempotency backstop: re-running an extraction can never duplicate values.
    uniqueIndex("extracted_values_version_field_uq").on(t.versionId, t.field),
    index("extracted_values_review_idx").on(t.versionId, t.reviewStatus),
    check("extracted_values_gap_ck", sql`(${t.value} is null) = (${t.gapReason} is not null)`),
  ],
);

/**
 * Append-only review log. Corrections are annotations: the extracted value is never
 * overwritten; the effective value is corrected_value ?? extracted value.
 * A carried_over row copies the decision forward and points at the original human review.
 */
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    valueId: uuid("value_id").notNull().references(() => extractedValues.id),
    action: reviewAction("action").notNull(),
    correctedValue: text("corrected_value"),
    note: text("note"),
    reviewer: text("reviewer").notNull(),
    carriedFromReviewId: uuid("carried_from_review_id").references((): AnyPgColumn => reviews.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("reviews_value_idx").on(t.valueId, t.createdAt),
    check(
      "reviews_carried_ck",
      sql`(${t.action} = 'carried_over') = (${t.carriedFromReviewId} is not null)`,
    ),
  ],
);

export type DocumentRow = typeof documents.$inferSelect;
export type DocumentVersionRow = typeof documentVersions.$inferSelect;
export type ExtractionRow = typeof extractions.$inferSelect;
export type ExtractedValueRow = typeof extractedValues.$inferSelect;
export type ReviewRow = typeof reviews.$inferSelect;

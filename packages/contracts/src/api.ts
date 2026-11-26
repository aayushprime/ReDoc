import { z } from "zod";
import {
  DOCUMENT_TYPES,
  EXTRACTION_STATUSES,
  type CarryStatus,
  type DocumentType,
  type ExtractionStatus,
  type FieldType,
  type ReviewAction,
  type ReviewStatus,
} from "./domain.js";

/* ───────────── Requests ───────────── */

export const uploadFieldsSchema = z.object({
  type: z.enum(DOCUMENT_TYPES),
  title: z.string().trim().min(1).max(300).optional(),
});
export type UploadFields = z.infer<typeof uploadFieldsSchema>;

export const reviewRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), note: z.string().max(2000).optional() }),
  z.object({
    action: z.literal("correct"),
    value: z.string().trim().min(1, "a corrected value is required").max(2000),
    note: z.string().max(2000).optional(),
  }),
]);
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;

/* GET /documents: server-side filtering, sorting and pagination. */
export const DOCUMENT_SORTS = ["updated", "created", "title", "pending"] as const;
export type DocumentSort = (typeof DOCUMENT_SORTS)[number];
/** The list's tabs: everything, documents with values left to review, fully reviewed, and failed extractions. */
export const LIST_VIEWS = ["all", "to_review", "reviewed", "issues"] as const;
export type ListView = (typeof LIST_VIEWS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

export const listDocumentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(200).optional().transform((v) => v || undefined),
  status: z.enum(EXTRACTION_STATUSES).optional(),
  view: z.enum(LIST_VIEWS).default("all"),
  type: z.enum(DOCUMENT_TYPES).optional(),
  /** Inclusive day range on the upload date (UTC). */
  from: isoDate.optional(),
  to: isoDate.optional(),
  sort: z.enum(DOCUMENT_SORTS).default("created"),
  dir: z.enum(["asc", "desc"]).default("desc"),
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

export const reviewQueueQuerySchema = z.object({ current: z.uuid().optional() });

export const documentQuerySchema = z.object({
  version: z.coerce.number().int().positive().optional(),
});

/* ───────────── Responses ───────────── */

export interface ProgressDto {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  /** Values that are gaps (value null), regardless of review state. */
  gaps: number;
}

export interface ExtractionDto {
  status: ExtractionStatus;
  attempts: number;
  lastError: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  supersededByVersionNo: number | null;
  baselineVersionNo: number | null;
}

export interface VersionSummaryDto {
  id: string;
  versionNo: number;
  originalFilename: string | null;
  fileSize: number;
  createdAt: string;
  extraction: ExtractionDto;
}

export interface ReviewDto {
  id: string;
  action: ReviewAction;
  correctedValue: string | null;
  note: string | null;
  reviewer: string;
  createdAt: string;
  /** For carried_over: the original human review and the version it was made on. */
  origin: { reviewId: string; action: ReviewAction; versionNo: number; createdAt: string } | null;
}

export interface PreviousValueDto {
  versionNo: number;
  value: string | null;
  evidence: string | null;
  gapReason: string | null;
  reviewStatus: ReviewStatus;
  review: ReviewDto | null;
  /** corrected value if reviewed as corrected, else extracted value */
  effectiveValue: string | null;
}

export interface ValueDto {
  id: string;
  field: string;
  type: FieldType;
  /** Extracted value (canonical). Null => gap. */
  value: string | null;
  /** Corrected value if the latest review is a correction (or carried correction), else `value`. */
  effectiveValue: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
  /** What the model claimed, kept when it was rejected (for gaps). */
  rawValue: string | null;
  carryStatus: CarryStatus;
  reviewStatus: ReviewStatus;
  review: ReviewDto | null;
  /** Only for carryStatus "changed": the baseline version's value and review. */
  previous: PreviousValueDto | null;
}

export interface DocumentSummaryDto {
  id: string;
  externalId: string | null;
  type: DocumentType;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Status of the latest version's extraction. */
  status: ExtractionStatus;
  currentVersionNo: number;
  lastError: string | null;
  /** Version currently shown for review (newest extracted), if any. */
  reviewVersionNo: number | null;
  progress: ProgressDto | null;
}

export interface DocumentDetailDto extends DocumentSummaryDto {
  currentVersion: VersionSummaryDto;
  versions: VersionSummaryDto[];
  /**
   * The version being viewed: ?version=N if given, else the newest extracted
   * version, else the latest version. `values` is that version's values.
   */
  view: {
    versionNo: number;
    extraction: ExtractionDto;
    /** True for any version other than the current reviewable one. */
    readOnly: boolean;
    text: string | null;
    progress: ProgressDto;
  };
  values: ValueDto[];
}

export interface ApiErrorDto {
  error: string;
  message: string;
  details?: unknown;
}

export interface DocumentPageDto {
  documents: DocumentSummaryDto[];
  /** Per-tab totals under the same search and date filters, for the tab labels. */
  counts: Record<ListView, number>;
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}

export interface QueueDocDto {
  id: string;
  title: string;
  pending: number;
}

/** The review queue: documents whose current version still has values to review, newest upload first (the list's default order). */
export interface ReviewQueueDto {
  remainingDocs: number;
  remainingValues: number;
  first: QueueDocDto | null;
  /** Relative to ?current=, wrapping around; never the current document itself. */
  next: QueueDocDto | null;
  prev: QueueDocDto | null;
}

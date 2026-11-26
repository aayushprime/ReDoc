import type {
  DocumentDetailDto,
  DocumentPageDto,
  ListDocumentsQuery,
  ReviewQueueDto,
  DocumentSummaryDto,
  DocumentType,
  ExtractionDto,
  ProgressDto,
  ReviewDto,
  ValueDto,
  VersionSummaryDto,
} from "@redoc/contracts";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { NotFoundError } from "./documents.js";
import {
  documentVersions,
  documents,
  extractedValues,
  extractionAttempts,
  extractions,
  reviews,
  type ExtractedValueRow,
  type ExtractionRow,
} from "./schema.js";

/* Read models for the API. Kept separate from the write paths on purpose. */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const emptyProgress = (): ProgressDto => ({ total: 0, pending: 0, approved: 0, corrected: 0, carriedOver: 0, gaps: 0 });

export async function progressByVersion(db: Db, versionIds: string[]): Promise<Map<string, ProgressDto>> {
  const out = new Map<string, ProgressDto>();
  if (versionIds.length === 0) return out;
  const rows = await db
    .select({
      versionId: extractedValues.versionId,
      total: sql<number>`count(*)::int`,
      pending: sql<number>`count(*) filter (where ${extractedValues.reviewStatus} = 'pending')::int`,
      approved: sql<number>`count(*) filter (where ${extractedValues.reviewStatus} = 'approved')::int`,
      corrected: sql<number>`count(*) filter (where ${extractedValues.reviewStatus} = 'corrected')::int`,
      carriedOver: sql<number>`count(*) filter (where ${extractedValues.reviewStatus} = 'carried_over')::int`,
      gaps: sql<number>`count(*) filter (where ${extractedValues.value} is null)::int`,
    })
    .from(extractedValues)
    .where(inArray(extractedValues.versionId, versionIds))
    .groupBy(extractedValues.versionId);
  for (const r of rows) {
    const { versionId, ...p } = r;
    out.set(versionId, p);
  }
  return out;
}

type SummaryRow = {
  id: string;
  external_id: string | null;
  type: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  latest_version_no: number;
  status: ExtractionRow["status"];
  last_error: string | null;
  review_version_id: string | null;
  review_version_no: number | null;
};

async function summaries(db: Db, where: ReturnType<typeof sql>): Promise<DocumentSummaryDto[]> {
  const res = await db.execute<SummaryRow>(sql`
    select d.id, d.external_id, d.type, d.title, d.created_at, d.updated_at, d.latest_version_no,
           lx.status, lx.last_error,
           rv.id as review_version_id, rv.version_no as review_version_no
    from documents d
    join document_versions lv on lv.document_id = d.id and lv.version_no = d.latest_version_no
    join extractions lx on lx.version_id = lv.id
    left join lateral (
      select v.id, v.version_no
      from document_versions v join extractions e on e.version_id = v.id
      where v.document_id = d.id and e.status = 'extracted'
      order by v.version_no desc limit 1
    ) rv on true
    where ${where}
    order by d.updated_at desc, d.id
  `);
  const progress = await progressByVersion(
    db,
    res.rows.map((r) => r.review_version_id).filter((x): x is string => !!x),
  );
  return res.rows.map((r) => ({
    id: r.id,
    externalId: r.external_id,
    type: r.type as DocumentType,
    title: r.title,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    status: r.status,
    currentVersionNo: r.latest_version_no,
    lastError: r.last_error,
    reviewVersionNo: r.review_version_no,
    progress: r.review_version_id ? (progress.get(r.review_version_id) ?? emptyProgress()) : null,
  }));
}

export function listDocuments(db: Db): Promise<DocumentSummaryDto[]> {
  return summaries(db, sql`true`);
}

function extractionDto(e: ExtractionRow, versionNoById: Map<string, number>): ExtractionDto {
  return {
    status: e.status,
    attempts: e.attempts,
    lastError: e.lastError,
    queuedAt: e.queuedAt.toISOString(),
    startedAt: iso(e.startedAt),
    finishedAt: iso(e.finishedAt),
    supersededByVersionNo: e.supersededByVersionId ? (versionNoById.get(e.supersededByVersionId) ?? null) : null,
    baselineVersionNo: e.baselineVersionId ? (versionNoById.get(e.baselineVersionId) ?? null) : null,
  };
}

/** Load reviews by id, resolving carried_over origins to the original review + its version. */
async function loadReviews(db: Db, ids: string[]): Promise<Map<string, ReviewDto>> {
  const out = new Map<string, ReviewDto>();
  if (ids.length === 0) return out;
  const rows = await db.select().from(reviews).where(inArray(reviews.id, ids));
  const originIds = [...new Set(rows.map((r) => r.carriedFromReviewId).filter((x): x is string => !!x))];
  const origins = originIds.length
    ? await db
        .select({ id: reviews.id, action: reviews.action, createdAt: reviews.createdAt, versionNo: documentVersions.versionNo })
        .from(reviews)
        .innerJoin(extractedValues, eq(extractedValues.id, reviews.valueId))
        .innerJoin(documentVersions, eq(documentVersions.id, extractedValues.versionId))
        .where(inArray(reviews.id, originIds))
    : [];
  const originById = new Map(origins.map((o) => [o.id, o]));
  for (const r of rows) {
    const o = r.carriedFromReviewId ? originById.get(r.carriedFromReviewId) : undefined;
    out.set(r.id, {
      id: r.id,
      action: r.action,
      correctedValue: r.correctedValue,
      note: r.note,
      reviewer: r.reviewer,
      createdAt: r.createdAt.toISOString(),
      origin: o ? { reviewId: o.id, action: o.action, versionNo: o.versionNo, createdAt: o.createdAt.toISOString() } : null,
    });
  }
  return out;
}

const effective = (value: string | null, review: ReviewDto | null) => review?.correctedValue ?? value;

export async function getDocumentDetail(db: Db, documentId: string, requestedVersionNo?: number): Promise<DocumentDetailDto> {
  const [summary] = await summaries(db, sql`d.id = ${documentId}`);
  if (!summary) throw new NotFoundError(`document ${documentId} not found`);

  const versionRows = await db
    .select({ v: documentVersions, e: extractions })
    .from(documentVersions)
    .innerJoin(extractions, eq(extractions.versionId, documentVersions.id))
    .where(eq(documentVersions.documentId, documentId))
    .orderBy(asc(documentVersions.versionNo));
  const versionNoById = new Map(versionRows.map((r) => [r.v.id, r.v.versionNo]));
  const versions: VersionSummaryDto[] = versionRows.map((r) => ({
    id: r.v.id,
    versionNo: r.v.versionNo,
    originalFilename: r.v.originalFilename,
    fileSize: r.v.fileSize,
    createdAt: r.v.createdAt.toISOString(),
    extraction: extractionDto(r.e, versionNoById),
  }));

  const viewNo = requestedVersionNo ?? summary.reviewVersionNo ?? summary.currentVersionNo;
  const viewRow = versionRows.find((r) => r.v.versionNo === viewNo);
  if (!viewRow) throw new NotFoundError(`document ${documentId} has no version ${viewNo}`);

  const valueRows = await db
    .select()
    .from(extractedValues)
    .where(eq(extractedValues.versionId, viewRow.v.id))
    .orderBy(asc(extractedValues.createdAt), asc(extractedValues.field));

  // Previous values for "changed" fields (shown beside the new value).
  const prevIds = valueRows.filter((v) => v.carryStatus === "changed" && v.prevValueId).map((v) => v.prevValueId!);
  const prevRows: ExtractedValueRow[] = prevIds.length
    ? await db.select().from(extractedValues).where(inArray(extractedValues.id, prevIds))
    : [];
  const prevById = new Map(prevRows.map((p) => [p.id, p]));

  const reviewIds = [...valueRows, ...prevRows].map((v) => v.currentReviewId).filter((x): x is string => !!x);
  const reviewById = await loadReviews(db, reviewIds);

  const values: ValueDto[] = valueRows.map((v) => {
    const review = v.currentReviewId ? (reviewById.get(v.currentReviewId) ?? null) : null;
    const p = v.carryStatus === "changed" && v.prevValueId ? prevById.get(v.prevValueId) : undefined;
    const pReview = p?.currentReviewId ? (reviewById.get(p.currentReviewId) ?? null) : null;
    return {
      id: v.id,
      field: v.field,
      type: v.fieldType,
      value: v.value,
      effectiveValue: effective(v.value, review),
      evidence: v.evidence,
      evidenceStart: v.evidenceStart,
      evidenceEnd: v.evidenceEnd,
      gapReason: v.gapReason,
      rawValue: v.value === null ? v.rawValue : null,
      carryStatus: v.carryStatus,
      reviewStatus: v.reviewStatus,
      review,
      previous: p
        ? {
            versionNo: versionNoById.get(p.versionId) ?? 0,
            value: p.value,
            evidence: p.evidence,
            gapReason: p.gapReason,
            reviewStatus: p.reviewStatus,
            review: pReview,
            effectiveValue: effective(p.value, pReview),
          }
        : null,
    };
  });

  const progress = (await progressByVersion(db, [viewRow.v.id])).get(viewRow.v.id) ?? emptyProgress();
  const currentVersion = versions.find((v) => v.versionNo === summary.currentVersionNo)!;

  return {
    ...summary,
    currentVersion,
    versions,
    view: {
      versionNo: viewNo,
      extraction: extractionDto(viewRow.e, versionNoById),
      readOnly: viewNo !== summary.reviewVersionNo,
      text: viewRow.v.parsedText,
      progress,
    },
    values,
  };
}

export async function getProgress(db: Db, documentId: string): Promise<{ versionNo: number | null; status: string; progress: ProgressDto }> {
  const [summary] = await summaries(db, sql`d.id = ${documentId}`);
  if (!summary) throw new NotFoundError(`document ${documentId} not found`);
  return { versionNo: summary.reviewVersionNo, status: summary.status, progress: summary.progress ?? emptyProgress() };
}

export async function documentExists(db: Db, id: string): Promise<boolean> {
  const [d] = await db.select({ id: documents.id }).from(documents).where(eq(documents.id, id));
  return !!d;
}

/** Debugging view: every LLM attempt (prompt + raw response) for one version. */
export async function listAttempts(db: Db, documentId: string, versionNo: number) {
  return db
    .select({ attempt: extractionAttempts })
    .from(extractionAttempts)
    .innerJoin(extractions, eq(extractions.id, extractionAttempts.extractionId))
    .innerJoin(documentVersions, eq(documentVersions.id, extractions.versionId))
    .where(sql`${documentVersions.documentId} = ${documentId} and ${documentVersions.versionNo} = ${versionNo}`)
    .orderBy(asc(extractionAttempts.startedAt))
    .then((rows) => rows.map((r) => r.attempt));
}

/* ───────────── paginated list + review queue ───────────── */

/**
 * Per-document facts the list filters and sorts on, computed in SQL:
 * latest version's extraction status, the reviewable (newest extracted) version,
 * and that version's review counts. Uses the (version_id, review_status) index.
 */
const docFacts = sql`
  select d.id, d.external_id, d.type, d.title, d.created_at, d.updated_at, d.latest_version_no,
         lx.status, lx.last_error,
         rv.id as review_version_id, rv.version_no as review_version_no,
         p.total, p.pending, p.approved, p.corrected, p.carried_over, p.gaps
  from documents d
  join document_versions lv on lv.document_id = d.id and lv.version_no = d.latest_version_no
  join extractions lx on lx.version_id = lv.id
  left join lateral (
    select v.id, v.version_no
    from document_versions v join extractions e on e.version_id = v.id
    where v.document_id = d.id and e.status = 'extracted'
    order by v.version_no desc limit 1
  ) rv on true
  left join lateral (
    select count(*)::int as total,
           count(*) filter (where ev.review_status = 'pending')::int as pending,
           count(*) filter (where ev.review_status = 'approved')::int as approved,
           count(*) filter (where ev.review_status = 'corrected')::int as corrected,
           count(*) filter (where ev.review_status = 'carried_over')::int as carried_over,
           count(*) filter (where ev.value is null)::int as gaps
    from extracted_values ev where ev.version_id = rv.id
  ) p on rv.id is not null`;

type FactsRow = SummaryRow & {
  total: number | null;
  pending: number | null;
  approved: number | null;
  corrected: number | null;
  carried_over: number | null;
  gaps: number | null;
  total_count?: string | number;
};

function factsToSummary(r: FactsRow): DocumentSummaryDto {
  return {
    id: r.id,
    externalId: r.external_id,
    type: r.type as DocumentType,
    title: r.title,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    status: r.status,
    currentVersionNo: r.latest_version_no,
    lastError: r.last_error,
    reviewVersionNo: r.review_version_no,
    progress: r.review_version_id
      ? { total: r.total ?? 0, pending: r.pending ?? 0, approved: r.approved ?? 0, corrected: r.corrected ?? 0, carriedOver: r.carried_over ?? 0, gaps: r.gaps ?? 0 }
      : null,
  };
}

const SORT_SQL: Record<ListDocumentsQuery["sort"], ReturnType<typeof sql>> = {
  updated: sql`f.updated_at`,
  created: sql`f.created_at`,
  title: sql`lower(f.title)`,
  pending: sql`coalesce(f.pending, -1)`,
};

export async function listDocumentsPage(db: Db, q: ListDocumentsQuery): Promise<DocumentPageDto> {
  // Filters shared by the page and the tab counts.
  const base: ReturnType<typeof sql>[] = [sql`true`];
  if (q.q) base.push(sql`f.title ilike ${"%" + q.q.replace(/[\\%_]/g, (c: string) => "\\" + c) + "%"}`);
  if (q.status) base.push(sql`f.status = ${q.status}`);
  if (q.type) base.push(sql`f.type = ${q.type}`);
  if (q.from) base.push(sql`f.created_at >= ${q.from}::date`);
  if (q.to) base.push(sql`f.created_at < (${q.to}::date + 1)`);

  const VIEW: Record<ListDocumentsQuery["view"], ReturnType<typeof sql>> = {
    all: sql`true`,
    to_review: sql`coalesce(f.pending, 0) > 0`,
    reviewed: sql`f.review_version_id is not null and coalesce(f.pending, 0) = 0`,
    issues: sql`f.status = 'failed'`,
  };
  const where = sql.join([...base, VIEW[q.view]], sql` and `);

  const dir = q.dir === "asc" ? sql`asc` : sql`desc`;
  const order = sql`${SORT_SQL[q.sort]} ${dir} nulls last, f.id ${dir}`;
  const offset = (q.page - 1) * q.pageSize;

  const [res, counts] = await Promise.all([
    db.execute<FactsRow>(sql`
      with f as (${docFacts})
      select f.*, count(*) over () as total_count
      from f where ${where}
      order by ${order}
      limit ${q.pageSize} offset ${offset}
    `),
    db.execute<{ all: number; to_review: number; reviewed: number; issues: number }>(sql`
      with f as (${docFacts})
      select count(*)::int as all,
             count(*) filter (where ${VIEW.to_review})::int as to_review,
             count(*) filter (where ${VIEW.reviewed})::int as reviewed,
             count(*) filter (where ${VIEW.issues})::int as issues
      from f where ${sql.join(base, sql` and `)}
    `),
  ]);
  const c = counts.rows[0] ?? { all: 0, to_review: 0, reviewed: 0, issues: 0 };
  const total = res.rows[0] ? Number(res.rows[0].total_count) : c[q.view];
  return {
    documents: res.rows.map(factsToSummary),
    counts: { all: c.all, to_review: c.to_review, reviewed: c.reviewed, issues: c.issues },
    total,
    page: q.page,
    pageSize: q.pageSize,
    pageCount: Math.max(1, Math.ceil(total / q.pageSize)),
  };
}

/**
 * Review queue in list order (created desc, id desc). next/prev are the queue
 * neighbours of `current` by that ordering, wrapping around, never `current` itself.
 */
export async function getReviewQueue(db: Db, current?: string): Promise<ReviewQueueDto> {
  type Q = { id: string; title: string; pending: number; created_at: Date };
  const queue = sql`select f.id, f.title, f.pending, f.created_at from (${docFacts}) f where coalesce(f.pending, 0) > 0`;
  const pick = (r: Q | undefined) => (r ? { id: r.id, title: r.title, pending: r.pending } : null);

  const stats = await db.execute<{ docs: number; vals: number }>(
    sql`select count(*)::int as docs, coalesce(sum(q.pending), 0)::int as vals from (${queue}) q`,
  );
  const first = await db.execute<Q>(sql`select * from (${queue}) q order by q.created_at desc, q.id desc limit 1`);

  let next: Q | undefined;
  let prev: Q | undefined;
  if (current) {
    const cur = await db.execute<{ created_at: Date }>(sql`select created_at from documents where id = ${current}`);
    const at = cur.rows[0]?.created_at;
    if (at) {
      next =
        (await db.execute<Q>(sql`select * from (${queue}) q where (q.created_at, q.id) < (${at}::timestamptz, ${current}::uuid) order by q.created_at desc, q.id desc limit 1`)).rows[0] ??
        (await db.execute<Q>(sql`select * from (${queue}) q where q.id <> ${current} order by q.created_at desc, q.id desc limit 1`)).rows[0];
      prev =
        (await db.execute<Q>(sql`select * from (${queue}) q where (q.created_at, q.id) > (${at}::timestamptz, ${current}::uuid) order by q.created_at asc, q.id asc limit 1`)).rows[0] ??
        (await db.execute<Q>(sql`select * from (${queue}) q where q.id <> ${current} order by q.created_at asc, q.id asc limit 1`)).rows[0];
    }
  } else {
    next = first.rows[0];
  }
  return {
    remainingDocs: stats.rows[0]?.docs ?? 0,
    remainingValues: stats.rows[0]?.vals ?? 0,
    first: pick(first.rows[0]),
    next: pick(next),
    prev: pick(prev),
  };
}

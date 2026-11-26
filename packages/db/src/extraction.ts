import { planCarryOver, type ValidatedValue, type PrevValueForCarry } from "@redoc/core";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Db } from "./client.js";
import {
  documentVersions,
  documents,
  extractedValues,
  extractionAttempts,
  extractions,
  reviews,
  type DocumentVersionRow,
  type ExtractionRow,
} from "./schema.js";

/**
 * Worker-side state machine for an extraction. All transitions are conditional
 * UPDATEs on the extraction row, so they are safe to call from any number of
 * workers, duplicated BullMQ jobs, or after crashes:
 *
 *   queued ──claim──▶ extracting ──commit──▶ extracted
 *     ▲                  │  │
 *     └──release(retry)──┘  └──fail──▶ failed ──(user retry)──▶ queued
 *   extracting with an expired lease can be re-claimed (crash recovery).
 *
 * Fencing: claim issues a fresh lease token; release/fail/commit only succeed
 * while the row still holds that token and is `extracting`. A worker that lost
 * its lease (stalled, superseded, re-claimed after a crash) cannot write.
 */

export interface Claimed {
  extraction: ExtractionRow;
  version: DocumentVersionRow;
  documentType: string;
  leaseToken: string;
}

export type ClaimResult =
  | { kind: "claimed"; claim: Claimed }
  | { kind: "skipped"; reason: string }
  | { kind: "exhausted"; extraction: ExtractionRow };

export async function claimExtraction(
  db: Db,
  extractionId: string,
  opts: { leaseMs: number; maxAttempts: number },
): Promise<ClaimResult> {
  const token = randomUUID();
  const [claimed] = await db
    .update(extractions)
    .set({
      status: "extracting",
      attempts: sql`${extractions.attempts} + 1`,
      leaseToken: token,
      leaseExpiresAt: sql`now() + make_interval(secs => ${opts.leaseMs / 1000})`,
      startedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(extractions.id, extractionId),
        or(
          eq(extractions.status, "queued"),
          and(eq(extractions.status, "extracting"), lt(extractions.leaseExpiresAt, sql`now()`)),
        ),
      ),
    )
    .returning();
  if (!claimed) {
    const [cur] = await db.select({ status: extractions.status }).from(extractions).where(eq(extractions.id, extractionId));
    return { kind: "skipped", reason: cur ? `status is ${cur.status} (or lease held by another worker)` : "extraction not found" };
  }
  if (claimed.attempts > opts.maxAttempts) {
    // Poison-pill guard: a job that keeps crashing the worker (so never reaches
    // fail()) must not loop forever via lease expiry.
    const [failed] = await db
      .update(extractions)
      .set({
        status: "failed",
        lastError: `gave up after ${opts.maxAttempts} attempts${claimed.lastError ? `; last error: ${claimed.lastError}` : " (worker crashed or timed out)"}`,
        leaseToken: null,
        leaseExpiresAt: null,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(extractions.id, extractionId), eq(extractions.leaseToken, token)))
      .returning();
    return { kind: "exhausted", extraction: failed ?? claimed };
  }
  const [row] = await db
    .select({ version: documentVersions, type: documents.type })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(eq(documentVersions.id, claimed.versionId));
  return { kind: "claimed", claim: { extraction: claimed, version: row!.version, documentType: row!.type, leaseToken: token } };
}

/** Extend the lease while working. Returns false if the lease was lost (stop working). */
export async function heartbeat(db: Db, extractionId: string, token: string, leaseMs: number): Promise<boolean> {
  const res = await db
    .update(extractions)
    .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})`, updatedAt: sql`now()` })
    .where(and(eq(extractions.id, extractionId), eq(extractions.leaseToken, token), eq(extractions.status, "extracting")))
    .returning({ id: extractions.id });
  return res.length === 1;
}

/** Persist parsed text once per version (first writer wins; text is deterministic for a given parser). */
export async function saveParsedText(db: Db, versionId: string, text: string, pages: number, parserVersion: string) {
  await db
    .update(documentVersions)
    .set({ parsedText: text, pageCount: pages, parserVersion })
    .where(and(eq(documentVersions.id, versionId), isNull(documentVersions.parsedText)));
  const [v] = await db.select({ parsedText: documentVersions.parsedText }).from(documentVersions).where(eq(documentVersions.id, versionId));
  return v!.parsedText!;
}

export async function recordAttempt(
  db: Db,
  a: {
    extractionId: string;
    attemptNo: number;
    provider: string;
    model: string;
    prompt: unknown;
    rawResponse: unknown;
    error: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    startedAt: Date;
  },
) {
  await db.insert(extractionAttempts).values({ ...a, prompt: a.prompt as object, rawResponse: (a.rawResponse ?? null) as object | null });
}

/** Transient failure: give the row back to `queued` so the BullMQ retry (or reconciler) can claim it again. */
export async function releaseForRetry(db: Db, extractionId: string, token: string, error: string): Promise<boolean> {
  const res = await db
    .update(extractions)
    .set({ status: "queued", lastError: error, leaseToken: null, leaseExpiresAt: null, updatedAt: sql`now()` })
    .where(and(eq(extractions.id, extractionId), eq(extractions.leaseToken, token), eq(extractions.status, "extracting")))
    .returning({ id: extractions.id });
  return res.length === 1;
}

/** Permanent failure: visible `failed` state with the reason. Retryable by the user. */
export async function failExtraction(db: Db, extractionId: string, token: string, error: string): Promise<boolean> {
  const res = await db
    .update(extractions)
    .set({ status: "failed", lastError: error, leaseToken: null, leaseExpiresAt: null, finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(extractions.id, extractionId), eq(extractions.leaseToken, token), eq(extractions.status, "extracting")))
    .returning({ id: extractions.id });
  return res.length === 1;
}

export type CommitResult = { committed: true; inserted: number; carried: number; changed: number } | { committed: false; reason: string };

/**
 * Commit an extraction atomically: values + carry-over reviews + status flip,
 * all-or-nothing, fenced by the lease token.
 *
 * Idempotency is layered:
 *   1. fencing: only the current lease holder of an `extracting` row gets past the FOR UPDATE check;
 *   2. once committed the row is `extracted`, so any later run is skipped at claim time;
 *   3. UNIQUE(version_id, field) + ON CONFLICT DO NOTHING as a final backstop.
 */
export async function commitExtraction(
  db: Db,
  args: { extractionId: string; token: string; versionId: string; documentId: string; versionNo: number; text: string; values: ValidatedValue[] },
): Promise<CommitResult> {
  return db.transaction(async (tx) => {
    const [ex] = await tx
      .select()
      .from(extractions)
      .where(and(eq(extractions.id, args.extractionId), eq(extractions.leaseToken, args.token), eq(extractions.status, "extracting")))
      .for("update");
    if (!ex) return { committed: false, reason: "lease lost (superseded, re-claimed, or already committed)" };

    // Baseline: most recent earlier version whose extraction completed.
    const [baseline] = await tx
      .select({ versionId: documentVersions.id })
      .from(documentVersions)
      .innerJoin(extractions, eq(extractions.versionId, documentVersions.id))
      .where(
        and(
          eq(documentVersions.documentId, args.documentId),
          lt(documentVersions.versionNo, args.versionNo),
          eq(extractions.status, "extracted"),
        ),
      )
      .orderBy(desc(documentVersions.versionNo))
      .limit(1);

    let prev: PrevValueForCarry[] | null = null;
    if (baseline) {
      // Lock the baseline values so a concurrent review on them serialises with
      // this commit (the review path re-checks "is this still the current version"
      // after acquiring the same lock).
      const prevRows = await tx
        .select()
        .from(extractedValues)
        .where(eq(extractedValues.versionId, baseline.versionId))
        .for("update");
      const reviewIds = prevRows.map((r) => r.currentReviewId).filter((x): x is string => !!x);
      const reviewRows = reviewIds.length ? await tx.select().from(reviews).where(inArray(reviews.id, reviewIds)) : [];
      const reviewById = new Map(reviewRows.map((r) => [r.id, r]));
      prev = prevRows.map((r) => {
        const rv = r.currentReviewId ? reviewById.get(r.currentReviewId) : undefined;
        return {
          id: r.id,
          field: r.field,
          type: r.fieldType,
          value: r.value,
          evidence: r.evidence,
          latestReview: rv
            ? { id: rv.id, action: rv.action, correctedValue: rv.correctedValue, note: rv.note, reviewer: rv.reviewer, carriedFromReviewId: rv.carriedFromReviewId }
            : null,
        };
      });
    }

    const plan = planCarryOver(prev, args.values, args.text);
    const planByField = new Map(plan.map((p) => [p.field, p]));

    const inserted = await tx
      .insert(extractedValues)
      .values(
        args.values.map((v) => {
          const p = planByField.get(v.field)!;
          return {
            versionId: args.versionId,
            extractionId: args.extractionId,
            field: v.field,
            fieldType: v.type,
            value: v.value,
            rawValue: v.rawValue,
            evidence: v.evidence,
            evidenceStart: v.evidenceStart,
            evidenceEnd: v.evidenceEnd,
            gapReason: v.gapReason,
            carryStatus: p.carryStatus,
            prevValueId: p.prevValueId,
          };
        }),
      )
      .onConflictDoNothing({ target: [extractedValues.versionId, extractedValues.field] })
      .returning({ id: extractedValues.id, field: extractedValues.field });

    let carried = 0;
    for (const row of inserted) {
      const c = planByField.get(row.field)?.carry;
      if (!c) continue;
      const [rv] = await tx
        .insert(reviews)
        .values({
          valueId: row.id,
          action: "carried_over",
          correctedValue: c.correctedValue,
          note: c.note,
          reviewer: c.reviewer,
          carriedFromReviewId: c.originReviewId,
        })
        .returning({ id: reviews.id });
      await tx.update(extractedValues).set({ reviewStatus: "carried_over", currentReviewId: rv!.id }).where(eq(extractedValues.id, row.id));
      carried++;
    }

    await tx
      .update(extractions)
      .set({
        status: "extracted",
        baselineVersionId: baseline?.versionId ?? null,
        lastError: null,
        leaseToken: null,
        leaseExpiresAt: null,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(extractions.id, args.extractionId));

    return { committed: true, inserted: inserted.length, carried, changed: plan.filter((p) => p.carryStatus === "changed").length };
  });
}

/**
 * Reconciler scan: everything that should be in the queue but may not be —
 *  - `queued` rows older than `graceMs` (enqueue-after-commit lost, Redis flushed, ...)
 *  - `extracting` rows whose lease expired (worker crashed / container killed)
 * Uses the partial index on non-terminal statuses.
 */
export async function findWorkToRecover(db: Db, graceMs: number, limit = 100): Promise<{ id: string; status: string }[]> {
  return db
    .select({ id: extractions.id, status: extractions.status })
    .from(extractions)
    .where(
      or(
        and(eq(extractions.status, "queued"), lt(extractions.updatedAt, sql`now() - make_interval(secs => ${graceMs / 1000})`)),
        and(eq(extractions.status, "extracting"), lt(extractions.leaseExpiresAt, sql`now()`)),
      ),
    )
    .orderBy(extractions.updatedAt)
    .limit(limit);
}

/** Run `fn` only if this process wins a cluster-wide advisory lock (one reconciler at a time). */
export async function withAdvisoryLock<T>(db: Db, key: number, fn: () => Promise<T>): Promise<T | undefined> {
  return db.transaction(async (tx) => {
    const res = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${key}) as locked`);
    if (!res.rows[0]?.locked) return undefined;
    return fn();
  });
}

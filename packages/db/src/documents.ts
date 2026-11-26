import type { DocumentType } from "@redoc/core";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { documentVersions, documents, extractions, type ExtractionRow } from "./schema.js";

export interface StoredFile {
  storageKey: string;
  sha256: string;
  size: number;
  filename?: string | null;
}

export interface CreatedVersion {
  documentId: string;
  versionId: string;
  versionNo: number;
  extractionId: string;
  /** Extractions of older versions that this upload superseded. */
  supersededExtractionIds: string[];
  /** True when nothing was created because the external id already existed (idempotent seed). */
  existed: boolean;
}

/**
 * Create a document and its version 1 in ONE transaction, with a `queued`
 * extraction row. The caller enqueues the BullMQ job after commit; if that
 * enqueue is lost (Redis down, process crash) the reconciler finds the queued row.
 */
export async function createDocument(
  db: Db,
  input: { type: DocumentType; title: string; externalId?: string; file: StoredFile },
): Promise<CreatedVersion> {
  return db.transaction(async (tx) => {
    if (input.externalId) {
      const [existing] = await tx.select().from(documents).where(eq(documents.externalId, input.externalId));
      if (existing) {
        const [v] = await tx
          .select({ versionId: documentVersions.id, versionNo: documentVersions.versionNo, extractionId: extractions.id })
          .from(documentVersions)
          .innerJoin(extractions, eq(extractions.versionId, documentVersions.id))
          .where(eq(documentVersions.documentId, existing.id))
          .orderBy(desc(documentVersions.versionNo))
          .limit(1);
        return { documentId: existing.id, versionId: v!.versionId, versionNo: v!.versionNo, extractionId: v!.extractionId, supersededExtractionIds: [], existed: true };
      }
    }
    const [doc] = await tx
      .insert(documents)
      .values({ type: input.type, title: input.title, externalId: input.externalId ?? null, latestVersionNo: 1 })
      .returning();
    const [version] = await tx
      .insert(documentVersions)
      .values({
        documentId: doc!.id,
        versionNo: 1,
        storageKey: input.file.storageKey,
        fileSha256: input.file.sha256,
        fileSize: input.file.size,
        originalFilename: input.file.filename ?? null,
      })
      .returning();
    const [ex] = await tx.insert(extractions).values({ versionId: version!.id }).returning();
    return { documentId: doc!.id, versionId: version!.id, versionNo: 1, extractionId: ex!.id, supersededExtractionIds: [], existed: false };
  });
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}
export class ConflictError extends Error {
  override name = "ConflictError";
}

/**
 * Add version N+1. Policy for a version that arrives while an older one is still
 * queued/extracting: SUPERSEDE. The older extraction is marked `superseded` in the
 * same transaction; its worker's commit is rejected by the fencing check, so it
 * can never write values or carry reviews. The new version diffs against the most
 * recent *extracted* version.
 *
 * The document row is locked FOR UPDATE so concurrent uploads get distinct,
 * gap-free version numbers.
 */
export async function addVersion(db: Db, documentId: string, file: StoredFile): Promise<CreatedVersion> {
  return db.transaction(async (tx) => {
    const [doc] = await tx.select().from(documents).where(eq(documents.id, documentId)).for("update");
    if (!doc) throw new NotFoundError(`document ${documentId} not found`);
    const versionNo = doc.latestVersionNo + 1;
    const [version] = await tx
      .insert(documentVersions)
      .values({
        documentId,
        versionNo,
        storageKey: file.storageKey,
        fileSha256: file.sha256,
        fileSize: file.size,
        originalFilename: file.filename ?? null,
      })
      .returning();
    const olderVersionIds = tx
      .select({ id: documentVersions.id })
      .from(documentVersions)
      .where(and(eq(documentVersions.documentId, documentId), sql`${documentVersions.versionNo} < ${versionNo}`));
    const superseded = await tx
      .update(extractions)
      .set({
        status: "superseded",
        supersededByVersionId: version!.id,
        leaseToken: null,
        leaseExpiresAt: null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(inArray(extractions.versionId, olderVersionIds), inArray(extractions.status, ["queued", "extracting"])))
      .returning({ id: extractions.id });
    const [ex] = await tx.insert(extractions).values({ versionId: version!.id }).returning();
    await tx
      .update(documents)
      .set({ latestVersionNo: versionNo, updatedAt: new Date() })
      .where(eq(documents.id, documentId));
    return {
      documentId,
      versionId: version!.id,
      versionNo,
      extractionId: ex!.id,
      supersededExtractionIds: superseded.map((s) => s.id),
      existed: false,
    };
  });
}

/**
 * Retry the latest version's extraction.
 *  - failed            -> back to queued (fresh attempt budget); caller enqueues
 *  - queued/extracting -> no-op (an impatient double-click must not start a second run)
 *  - extracted/superseded -> ConflictError
 */
export async function requestRetry(db: Db, documentId: string): Promise<{ extraction: ExtractionRow; requeued: boolean }> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ ex: extractions })
      .from(extractions)
      .innerJoin(documentVersions, eq(documentVersions.id, extractions.versionId))
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(and(eq(documents.id, documentId), eq(documentVersions.versionNo, documents.latestVersionNo)))
      .for("update", { of: extractions });
    if (!row) throw new NotFoundError(`document ${documentId} not found`);
    const ex = row.ex;
    if (ex.status === "queued" || ex.status === "extracting") return { extraction: ex, requeued: false };
    if (ex.status !== "failed") throw new ConflictError(`latest version is ${ex.status}; nothing to retry`);
    const [updated] = await tx
      .update(extractions)
      .set({ status: "queued", attempts: 0, leaseToken: null, leaseExpiresAt: null, finishedAt: null, queuedAt: new Date(), updatedAt: new Date() })
      .where(eq(extractions.id, ex.id))
      .returning();
    return { extraction: updated!, requeued: true };
  });
}

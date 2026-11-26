import { normalizeValue } from "@redoc/core";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "./client.js";
import { ConflictError, NotFoundError } from "./documents.js";
import { documentVersions, extractedValues, extractions, reviews, type ReviewRow } from "./schema.js";

export class ValidationError extends Error {
  override name = "ValidationError";
}

export type ReviewInput =
  | { action: "approve"; reviewer: string; note?: string | null }
  | { action: "correct"; reviewer: string; value: string; note?: string | null };

/**
 * Record a review. Reviews are append-only; the value row's review_status /
 * current_review_id are a denormalised pointer updated in the same transaction.
 *
 * Only the document's *current* version is reviewable (= the newest version with a
 * completed extraction). Older versions are history and read-only. The value row is
 * locked FOR UPDATE, which serialises with a concurrent extraction commit that is
 * carrying reviews forward from this version (it locks the same rows): either this
 * review lands first and gets carried over, or the commit lands first and this
 * request gets a 409 pointing at the new version.
 */
export async function reviewValue(db: Db, valueId: string, input: ReviewInput): Promise<ReviewRow> {
  return db.transaction(async (tx) => {
    const [v] = await tx.select().from(extractedValues).where(eq(extractedValues.id, valueId)).for("update");
    if (!v) throw new NotFoundError(`value ${valueId} not found`);

    const [ver] = await tx.select().from(documentVersions).where(eq(documentVersions.id, v.versionId));
    const [current] = await tx
      .select({ versionNo: documentVersions.versionNo })
      .from(documentVersions)
      .innerJoin(extractions, eq(extractions.versionId, documentVersions.id))
      .where(
        and(
          eq(documentVersions.documentId, ver!.documentId),
          eq(extractions.status, "extracted"),
        ),
      )
      .orderBy(desc(documentVersions.versionNo))
      .limit(1);
    if (current && current.versionNo !== ver!.versionNo) {
      throw new ConflictError(`version ${ver!.versionNo} is no longer current (version ${current.versionNo} is); review the current version instead`);
    }

    let correctedValue: string | null = null;
    if (input.action === "correct") {
      const norm = normalizeValue(v.fieldType, input.value);
      if (!norm.ok) throw new ValidationError(`invalid ${v.fieldType}: ${norm.reason}`);
      correctedValue = norm.value;
    }
    const [row] = await tx
      .insert(reviews)
      .values({
        valueId,
        action: input.action === "approve" ? "approved" : "corrected",
        correctedValue,
        note: input.note?.trim() || null,
        reviewer: input.reviewer,
      })
      .returning();
    await tx
      .update(extractedValues)
      .set({ reviewStatus: input.action === "approve" ? "approved" : "corrected", currentReviewId: row!.id })
      .where(eq(extractedValues.id, valueId));
    return row!;
  });
}

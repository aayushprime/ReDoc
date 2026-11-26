import { schema } from "@redoc/db";
import { MockExtractor } from "@redoc/llm";
import { processExtraction } from "@redoc/worker";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invoiceResponder, lastEnqueued, makeHarness, type Harness } from "./harness.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.close();
});

async function review(valueId: string, body: object, reviewer = "alice") {
  return h.app.inject({ method: "POST", url: `/values/${valueId}/review`, payload: body, headers: { "x-reviewer": reviewer } });
}

/** Upload v1, extract, review every value (one correction). */
async function reviewedV1() {
  const doc = await h.upload("invoice-001.pdf");
  await processExtraction(h.deps(), lastEnqueued(h));
  const v1 = await h.get(doc.id);
  for (const v of v1.values) {
    const res =
      v.field === "vendor_name"
        ? await review(v.id, { action: "correct", value: "Meridian Office Supplies, LLC", note: "legal name per W-9" })
        : await review(v.id, { action: "approve" });
    expect(res.statusCode).toBe(200);
  }
  return doc.id;
}

describe("review", () => {
  it("approve and correct update progress; corrections are annotations beside the extracted value", async () => {
    const id = await reviewedV1();
    const d = await h.get(id);
    expect(d.view.progress).toMatchObject({ total: 5, pending: 0, approved: 4, corrected: 1 });
    const vendor = d.values.find((v) => v.field === "vendor_name")!;
    expect(vendor.value).toBe("Meridian Office Supplies LLC"); // extracted value untouched
    expect(vendor.effectiveValue).toBe("Meridian Office Supplies, LLC");
    expect(vendor.review).toMatchObject({ action: "corrected", note: "legal name per W-9", reviewer: "alice" });

    const progress = JSON.parse((await h.app.inject({ method: "GET", url: `/documents/${id}/progress` })).body);
    expect(progress.progress).toMatchObject({ pending: 0, approved: 4, corrected: 1, carriedOver: 0 });
  });

  it("validates corrections against the field type", async () => {
    const doc = await h.upload("invoice-001.pdf");
    await processExtraction(h.deps(), lastEnqueued(h));
    const due = (await h.get(doc.id)).values.find((v) => v.field === "due_date")!;
    expect((await review(due.id, { action: "correct", value: "next tuesday" })).statusCode).toBe(400);
    expect((await review(due.id, { action: "correct", value: "" })).statusCode).toBe(400);
    const ok = await review(due.id, { action: "correct", value: "Oct 15, 2025" });
    expect(JSON.parse(ok.body).review.correctedValue).toBe("2025-10-15");
  });
});

describe("re-extraction with the revised invoice", () => {
  it("carries over unchanged reviews and re-opens exactly the two changed fields", async () => {
    const id = await reviewedV1();
    await h.uploadVersion(id, "invoice-001.v2.pdf");
    expect((await processExtraction(h.deps(), lastEnqueued(h))).outcome).toBe("extracted");

    const d = await h.get(id);
    expect(d.currentVersionNo).toBe(2);
    expect(d.view.versionNo).toBe(2);
    expect(d.view.progress).toMatchObject({ total: 5, pending: 2, carriedOver: 3 });

    const pending = d.values.filter((v) => v.reviewStatus === "pending");
    expect(pending.map((v) => v.field).sort()).toEqual(["due_date", "total_amount"]);
    const total = pending.find((v) => v.field === "total_amount")!;
    expect(total.carryStatus).toBe("changed");
    expect(total.value).toBe("6126.45 USD");
    expect(total.previous).toMatchObject({ versionNo: 1, value: "5230.29 USD", reviewStatus: "approved" });
    expect(total.previous!.review!.reviewer).toBe("alice");

    const vendor = d.values.find((v) => v.field === "vendor_name")!;
    expect(vendor.reviewStatus).toBe("carried_over");
    expect(vendor.effectiveValue).toBe("Meridian Office Supplies, LLC"); // the correction carried over
    expect(vendor.review!.origin).toMatchObject({ action: "corrected", versionNo: 1 });

    // v1 and its reviews are still fully queryable, and read-only
    const v1 = await h.get(id, 1);
    expect(v1.view.readOnly).toBe(true);
    expect(v1.view.progress).toMatchObject({ approved: 4, corrected: 1 });
    expect(v1.view.text).toContain("Total Due: $5,230.29");
    expect((await review(v1.values[0]!.id, { action: "approve" })).statusCode).toBe(409);
  });

  it("chains through v3: carried reviews keep pointing at the original human review", async () => {
    const id = await reviewedV1();
    await h.uploadVersion(id, "invoice-001.v2.pdf");
    await processExtraction(h.deps(), lastEnqueued(h));
    await h.uploadVersion(id, "invoice-001.v2.pdf");
    await processExtraction(h.deps(), lastEnqueued(h));
    const d = await h.get(id);
    expect(d.view.versionNo).toBe(3);
    const issue = d.values.find((v) => v.field === "issue_date")!;
    expect(issue.reviewStatus).toBe("carried_over");
    expect(issue.review!.origin!.versionNo).toBe(1);
    // pending ones from v2 stay pending (nothing to carry), but are "unchanged" relative to v2
    const due = d.values.find((v) => v.field === "due_date")!;
    expect(due).toMatchObject({ reviewStatus: "pending", carryStatus: "unchanged" });
  });

  it("a version uploaded while the previous one is extracting supersedes it", async () => {
    const doc = await h.upload("invoice-001.pdf");
    const v1Extraction = lastEnqueued(h);
    // v1's worker is mid-LLM-call when v2 arrives
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new MockExtractor(async (req) => {
      await gate;
      return invoiceResponder(req);
    });
    const v1Run = processExtraction(h.deps(slow), v1Extraction);
    await new Promise((r) => setTimeout(r, 200));

    const afterUpload = await h.uploadVersion(doc.id, "invoice-001.v2.pdf");
    expect(afterUpload.supersededExtractions).toBe(1);
    expect(afterUpload.versions.find((v) => v.versionNo === 1)!.extraction).toMatchObject({ status: "superseded", supersededByVersionNo: 2 });

    release();
    expect((await v1Run).outcome).toBe("lease-lost"); // v1's late result is discarded by the fencing check
    const v1Values = await h.handle.db.select().from(schema.extractedValues).where(eq(schema.extractedValues.extractionId, v1Extraction));
    expect(v1Values).toHaveLength(0);

    await processExtraction(h.deps(), lastEnqueued(h));
    const d = await h.get(doc.id);
    expect(d.status).toBe("extracted");
    expect(d.view.versionNo).toBe(2);
    expect(d.values.every((v) => v.carryStatus === "new" && v.reviewStatus === "pending")).toBe(true);
  });

  it("while v2 is extracting, v1 stays the reviewable version", async () => {
    const id = await reviewedV1();
    await h.uploadVersion(id, "invoice-001.v2.pdf");
    const d = await h.get(id);
    expect(d.status).toBe("queued");
    expect(d.currentVersionNo).toBe(2);
    expect(d.view.versionNo).toBe(1);
    expect(d.view.readOnly).toBe(false);
  });
});

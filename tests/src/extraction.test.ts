import { findWorkToRecover, schema } from "@redoc/db";
import { ExtractorError, MockExtractor } from "@redoc/llm";
import { createExtractionQueue, enqueueExtraction } from "@redoc/queue";
import { RetryLaterError, processExtraction, reconcileOnce } from "@redoc/worker";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { invoiceResponder, lastEnqueued, makeHarness, type Harness } from "./harness.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.close();
});

const extractionRow = async (id: string) =>
  (await h.handle.db.select().from(schema.extractions).where(eq(schema.extractions.id, id)))[0]!;
const valueCount = async (extractionId: string) =>
  (await h.handle.db.select().from(schema.extractedValues).where(eq(schema.extractedValues.extractionId, extractionId))).length;

describe("upload", () => {
  it("responds immediately with status queued and never calls the LLM", async () => {
    const doc = await h.upload("invoice-001.pdf");
    expect(doc.status).toBe("queued");
    expect(doc.values).toEqual([]);
    expect(h.extractor.calls).toBe(0);
    expect(h.enqueued).toHaveLength(1);
  });

  it("rejects non-PDF uploads", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/documents",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: '--x\r\nContent-Disposition: form-data; name="type"\r\n\r\ninvoice\r\n--x\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\nhello\r\n--x--\r\n',
    });
    expect(res.statusCode).toBe(415);
  });
});

describe("idempotency: the same version extracted twice never duplicates values", () => {
  it("second sequential run is a no-op", async () => {
    await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    expect((await processExtraction(h.deps(), id)).outcome).toBe("extracted");
    expect((await processExtraction(h.deps(), id)).outcome).toBe("skipped");
    expect(await valueCount(id)).toBe(5);
    expect(h.extractor.calls).toBe(1);
  });

  it("concurrent runs (duplicate jobs / impatient retries) produce one set of values", async () => {
    await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => processExtraction(h.deps(), id)));
    expect(outcomes.filter((o) => o.outcome === "extracted")).toHaveLength(1);
    expect(await valueCount(id)).toBe(5);
  });

  it("retry endpoint is a no-op while queued", async () => {
    const doc = await h.upload("invoice-001.pdf");
    const res = await h.app.inject({ method: "POST", url: `/documents/${doc.id}/retry` });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({ requeued: false, status: "queued" });
  });
});

describe("failure is a state", () => {
  it("permanent LLM error -> failed + visible error -> retry -> extracted", async () => {
    const doc = await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    const broken = new MockExtractor(() => {
      throw new ExtractorError("authentication failed", false);
    });
    expect((await processExtraction(h.deps(broken), id)).outcome).toBe("failed");
    let detail = await h.get(doc.id);
    expect(detail.status).toBe("failed");
    expect(detail.lastError).toMatch(/authentication failed/);

    const res = await h.app.inject({ method: "POST", url: `/documents/${doc.id}/retry` });
    expect(JSON.parse(res.body)).toMatchObject({ requeued: true });
    expect((await processExtraction(h.deps(), id)).outcome).toBe("extracted");
    detail = await h.get(doc.id);
    expect(detail.status).toBe("extracted");
    expect(detail.values).toHaveLength(5);
  });

  it("transient errors go back to queued for BullMQ backoff, then fail after the attempt budget", async () => {
    await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    const flaky = new MockExtractor(() => {
      throw new ExtractorError("rate limited", true);
    });
    await expect(processExtraction(h.deps(flaky), id)).rejects.toBeInstanceOf(RetryLaterError);
    expect((await extractionRow(id)).status).toBe("queued");
    await expect(processExtraction(h.deps(flaky), id)).rejects.toBeInstanceOf(RetryLaterError);
    expect((await processExtraction(h.deps(flaky), id)).outcome).toBe("failed");
    const row = await extractionRow(id);
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(3);
    // every attempt is recorded with its prompt for debugging
    const attempts = await h.handle.db.select().from(schema.extractionAttempts).where(eq(schema.extractionAttempts.extractionId, id));
    expect(attempts).toHaveLength(3);
  });

  it("a PDF that cannot be parsed fails visibly", async () => {
    const doc = await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    // point the version at a blob that is not a PDF
    const junk = await h.storage.put(new TextEncoder().encode("%PDF-1.4 this is not really a pdf"));
    await h.handle.db.execute(sql`update document_versions set storage_key = ${junk.key} where document_id = ${doc.id}`);
    expect((await processExtraction(h.deps(), id)).outcome).toBe("failed");
    expect((await h.get(doc.id)).status).toBe("failed");
  });
});

describe("crash recovery", () => {
  it("a worker killed mid-extraction leaves an expired lease that is re-claimed and completed", async () => {
    await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    // Simulate: worker claims, then the container is killed before committing.
    const hanging = new MockExtractor(() => new Promise(() => {}));
    void processExtraction(h.deps(hanging, { leaseMs: 1_000 }), id);
    await new Promise((r) => setTimeout(r, 200));
    expect((await extractionRow(id)).status).toBe("extracting");
    // Heartbeats would keep it alive in a live process; a killed process stops heartbeating.
    await h.handle.db.execute(sql`update extractions set lease_expires_at = now() - interval '1 second' where id = ${id}`);

    const recover = await findWorkToRecover(h.handle.db, 0);
    expect(recover.map((r) => r.id)).toContain(id);
    expect((await processExtraction(h.deps(), id)).outcome).toBe("extracted");
    expect((await extractionRow(id)).attempts).toBe(2);
    expect(await valueCount(id)).toBe(5);
  });

  it("a job that keeps crashing the worker is eventually marked failed, not retried forever", async () => {
    await h.upload("invoice-001.pdf");
    const id = lastEnqueued(h);
    await h.handle.db.execute(sql`update extractions set status = 'extracting', attempts = 3, lease_expires_at = now() - interval '1 second' where id = ${id}`);
    expect((await processExtraction(h.deps(), id)).outcome).toBe("failed");
    expect((await extractionRow(id)).lastError).toMatch(/gave up after 3 attempts/);
  });
});

describe("Redis FLUSHALL", () => {
  it("reconciler restores every queued / stale extraction from Postgres; nothing is lost", async () => {
    const redis = new Redis(inject("redisUrl"), { maxRetriesPerRequest: null });
    const queue = createExtractionQueue(redis);
    try {
      await h.upload("invoice-001.pdf");
      const doneId = lastEnqueued(h);
      await processExtraction(h.deps(), doneId);
      const reviewed = (await h.get((await h.handle.db.select().from(schema.documents))[0]!.id)).values[0]!;
      await h.app.inject({ method: "POST", url: `/values/${reviewed.id}/review`, payload: { action: "approve" } });

      await h.upload("invoice-001.pdf");
      const pendingId = lastEnqueued(h);
      await enqueueExtraction(queue, pendingId);
      expect(await queue.getJob(pendingId)).toBeTruthy();

      await redis.flushall();
      expect(await queue.getJob(pendingId)).toBeFalsy();

      await h.handle.db.execute(sql`update extractions set updated_at = now() - interval '1 minute' where id = ${pendingId}`);
      const n = await reconcileOnce(h.handle.db, queue, pino({ level: "silent" }), 5_000);
      expect(n).toBe(1);
      expect(await queue.getJob(pendingId)).toBeTruthy();
      // reconciling again is harmless (jobId dedup)
      await reconcileOnce(h.handle.db, queue, pino({ level: "silent" }), 5_000);
      expect(await queue.getJobCounts("waiting")).toMatchObject({ waiting: 1 });

      expect((await processExtraction(h.deps(), pendingId)).outcome).toBe("extracted");
      // the earlier extraction + review were never in Redis to begin with
      expect(await valueCount(doneId)).toBe(5);
      const [rv] = await h.handle.db.select().from(schema.reviews);
      expect(rv?.action).toBe("approved");
    } finally {
      await queue.close();
      redis.disconnect();
    }
  });
});

describe("hallucination defence end-to-end", () => {
  it("stores fabricated evidence as a gap with a reason", async () => {
    const doc = await h.upload("invoice-001.pdf");
    const liar = new MockExtractor((req) =>
      invoiceResponder(req).map((r) => (r.field === "total_amount" ? { ...r, evidence: "Grand total payable: $5,230.29" } : r)),
    );
    await processExtraction(h.deps(liar), lastEnqueued(h));
    const total = (await h.get(doc.id)).values.find((v) => v.field === "total_amount")!;
    expect(total.value).toBeNull();
    expect(total.gapReason).toMatch(/verbatim/);
    expect(total.rawValue).toBe("5230.29 USD");
  });
});

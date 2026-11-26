import type { DocumentPageDto, ReviewQueueDto } from "@redoc/contracts";
import { processExtraction } from "@redoc/worker";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lastEnqueued, makeHarness, type Harness } from "./harness.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.close();
});

const list = async (qs = "") => JSON.parse((await h.app.inject({ method: "GET", url: `/documents${qs}` })).body) as DocumentPageDto;
const queue = async (current?: string) =>
  JSON.parse((await h.app.inject({ method: "GET", url: `/review-queue${current ? `?current=${current}` : ""}` })).body) as ReviewQueueDto;

/** n invoices, the first `extracted` of them extracted; uploads spaced one day apart (doc 0 newest). */
async function seed(n: number, extracted: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = await h.upload("invoice-001.pdf");
    ids.push(d.id);
    if (i < extracted) await processExtraction(h.deps(), lastEnqueued(h));
    await h.handle.db.execute(sql`update documents set title = ${`Doc ${String(i).padStart(2, "0")}`}, created_at = now() - make_interval(days => ${i}), updated_at = now() - make_interval(days => ${i}) where id = ${d.id}`);
  }
  return ids;
}

describe("GET /documents", () => {
  it("paginates with a stable total and page count", async () => {
    await seed(7, 0);
    const p1 = await list("?pageSize=3");
    expect(p1).toMatchObject({ total: 7, page: 1, pageSize: 3, pageCount: 3 });
    expect(p1.documents.map((d) => d.title)).toEqual(["Doc 00", "Doc 01", "Doc 02"]);
    const p3 = await list("?pageSize=3&page=3");
    expect(p3.documents.map((d) => d.title)).toEqual(["Doc 06"]);
    const past = await list("?pageSize=3&page=9");
    expect(past).toMatchObject({ total: 7, documents: [] });
  });

  it("filters by name, tab, status and upload date, counts tabs, and sorts", async () => {
    const ids = await seed(5, 2);
    await h.handle.db.execute(sql`update extractions e set status = 'failed', last_error = 'boom' from document_versions v where v.id = e.version_id and v.document_id = ${ids[4]}`);
    expect((await list("?q=doc%2003")).documents.map((d) => d.title)).toEqual(["Doc 03"]);
    expect((await list("?q=%25")).total).toBe(0); // LIKE wildcards are escaped
    expect((await list("?status=extracted")).total).toBe(2);
    expect((await list("?status=queued")).total).toBe(2);
    expect((await list("?view=to_review")).total).toBe(2);
    expect((await list("?view=issues")).documents.map((d) => d.title)).toEqual(["Doc 04"]);
    const all = await list();
    expect(all.counts).toEqual({ all: 5, to_review: 2, reviewed: 0, issues: 1 });
    // counts follow the search, not the tab
    expect((await list("?view=issues&q=doc%2000")).counts).toEqual({ all: 1, to_review: 1, reviewed: 0, issues: 0 });
    const today = new Date().toISOString().slice(0, 10);
    expect((await list(`?from=${today}`)).documents.map((d) => d.title)).toEqual(["Doc 00"]);
    expect((await list(`?to=${today}&from=${today}`)).total).toBe(1);
    expect((await list("?sort=title&dir=asc")).documents[0]!.title).toBe("Doc 00");
    expect((await list("?sort=created&dir=asc")).documents[0]!.title).toBe("Doc 04");
    const byPending = await list("?sort=pending&dir=desc");
    expect(byPending.documents[0]!.progress?.pending).toBe(5);
  });

  it("rejects bad parameters", async () => {
    expect((await h.app.inject({ method: "GET", url: "/documents?page=0" })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "GET", url: "/documents?pageSize=1000" })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "GET", url: "/documents?sort=drop%20table" })).statusCode).toBe(400);
  });
});

describe("GET /review-queue", () => {
  it("walks the documents that still need review, in list order, wrapping", async () => {
    const ids = await seed(4, 3); // docs 0..2 extracted (pending), doc 3 queued
    const all = await queue();
    expect(all).toMatchObject({ remainingDocs: 3, remainingValues: 15 });
    expect(all.first!.id).toBe(ids[0]);

    expect((await queue(ids[0])).next!.id).toBe(ids[1]);
    expect((await queue(ids[2])).next!.id).toBe(ids[0]); // wraps
    expect((await queue(ids[0])).prev!.id).toBe(ids[2]); // wraps backwards
    expect((await queue(ids[3])).next!.id).toBe(ids[0]); // from a doc outside the queue
  });

  it("drops a document once everything in it is reviewed", async () => {
    const ids = await seed(2, 2);
    const d = await h.get(ids[0]!);
    for (const v of d.values) {
      if (v.value !== null) await h.app.inject({ method: "POST", url: `/values/${v.id}/review`, payload: { action: "approve" } });
    }
    const q = await queue(ids[0]);
    expect(q.remainingDocs).toBe(1);
    expect(q.next!.id).toBe(ids[1]);
    expect(q.prev!.id).toBe(ids[1]);
  });
});

import { buildApp } from "@redoc/api";
import type { DocumentDetailDto } from "@redoc/contracts";
import type { RawFieldResult } from "@redoc/core";
import { createDb, type DbHandle } from "@redoc/db";
import { MockExtractor, type ExtractionRequest, type Extractor } from "@redoc/llm";
import { LocalDiskStorage } from "@redoc/storage";
import type { PipelineDeps } from "@redoc/worker";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import { inject } from "vitest";

export const FIXTURES = fileURLToPath(new URL("../../fixtures/documents/", import.meta.url));

/**
 * A "regex LLM": reads the actual document text and answers with verbatim
 * evidence, like a well-behaved model would. Deterministic and free.
 */
export function invoiceResponder(req: ExtractionRequest): RawFieldResult[] {
  const t = req.text;
  const grab = (field: string, re: RegExp, toValue: (m: RegExpMatchArray) => string): RawFieldResult => {
    const m = t.match(re);
    return m
      ? { field, found: true, value: toValue(m), evidence: m[0], reason: null }
      : { field, found: false, value: null, evidence: null, reason: "not present" };
  };
  if (req.documentType !== "invoice") {
    return req.fields.map((f) => ({ field: f.field, found: false, value: null, evidence: null, reason: "mock only knows invoices" }));
  }
  return [
    grab("invoice_number", /Invoice Number: (\S+)/, (m) => m[1]!),
    grab("issue_date", /Issue Date: (\S+)/, (m) => m[1]!),
    grab("due_date", /Due Date: (\S+)/, (m) => m[1]!),
    grab("vendor_name", /^MERIDIAN OFFICE SUPPLIES LLC/m, () => "Meridian Office Supplies LLC"),
    grab("total_amount", /Total Due: \$([\d,.]+)/, (m) => `${m[1]!.replace(/,/g, "")} USD`),
  ];
}

export interface Harness {
  handle: DbHandle;
  storage: LocalDiskStorage;
  app: FastifyInstance;
  enqueued: string[];
  extractor: MockExtractor;
  deps: (extractor?: Extractor, overrides?: Partial<PipelineDeps["config"]>) => PipelineDeps;
  upload: (file: string, type?: string) => Promise<DocumentDetailDto>;
  uploadVersion: (documentId: string, file: string) => Promise<DocumentDetailDto & { supersededExtractions: number }>;
  get: (documentId: string, version?: number) => Promise<DocumentDetailDto>;
  close: () => Promise<void>;
}

function multipart(fields: Record<string, string>, file: { name: string; data: Buffer }) {
  const boundary = `----redoc${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/pdf\r\n\r\n`),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { payload: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

export async function makeHarness(): Promise<Harness> {
  const handle = createDb(inject("pgUrl"), { max: 10 });
  await handle.db.execute(
    sql`truncate reviews, extracted_values, extraction_attempts, extractions, document_versions, documents cascade`,
  );
  const storage = new LocalDiskStorage(mkdtempSync(join(tmpdir(), "redoc-test-")));
  const enqueued: string[] = [];
  const app = await buildApp({ db: handle.db, storage, enqueue: async (id) => enqueued.push(id) });
  const extractor = new MockExtractor(invoiceResponder);
  const log = pino({ level: "silent" });

  const json = <T>(res: { statusCode: number; body: string }, expected: number): T => {
    if (res.statusCode !== expected) throw new Error(`expected ${expected}, got ${res.statusCode}: ${res.body}`);
    return JSON.parse(res.body) as T;
  };

  return {
    handle,
    storage,
    app,
    enqueued,
    extractor,
    deps: (ex = extractor, overrides = {}) => ({
      db: handle.db,
      storage,
      extractor: ex,
      config: { leaseMs: 30_000, maxAttempts: 3, ...overrides },
      log,
    }),
    upload: async (file, type = "invoice") => {
      const mp = multipart({ type }, { name: file, data: readFileSync(join(FIXTURES, file)) });
      return json(await app.inject({ method: "POST", url: "/documents", ...mp }), 202);
    },
    uploadVersion: async (documentId, file) => {
      const mp = multipart({}, { name: file, data: readFileSync(join(FIXTURES, file)) });
      return json(await app.inject({ method: "POST", url: `/documents/${documentId}/versions`, ...mp }), 202);
    },
    get: async (documentId, version) =>
      json(await app.inject({ method: "GET", url: `/documents/${documentId}${version ? `?version=${version}` : ""}` }), 200),
    close: async () => {
      await app.close();
      await handle.close();
    },
  };
}

export const lastEnqueued = (h: Harness) => h.enqueued[h.enqueued.length - 1]!;

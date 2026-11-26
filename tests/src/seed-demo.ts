/**
 * Demo seeder: ~150 realistic documents for exercising the list (pagination,
 * filters, sorting) and the review flow, without calling any LLM.
 *
 * Every document is a real, distinct PDF (generated below) that goes through the
 * real pipeline: parse → extract (a deterministic "regex LLM" that quotes the
 * generated text) → evidence validation → commit with carry-over. Then a mix of
 * reviews, corrections, second versions and failures is applied, and dates are
 * spread over the last four months.
 *
 * Safe against the running worker: each extraction is claimed by this script the
 * moment it is created, and failures are non-retryable, so nothing is left for
 * the reconciler to send to a real LLM.
 *
 * Idempotent: documents are keyed demo-0001… and skipped if they exist.
 *   docker compose --profile demo run --rm seed-demo
 *   (or: DATABASE_URL=… STORAGE_DIR=… pnpm --filter @redoc/integration-tests seed:demo)
 */
import { FIELD_SPECS, type DocumentType, type RawFieldResult } from "@redoc/core";
import { addVersion, createDb, createDocument, reviewValue, schema } from "@redoc/db";
import { ExtractorError, MockExtractor, type ExtractionRequest } from "@redoc/llm";
import { storageFromEnv } from "@redoc/storage";
import { processExtraction, type PipelineDeps } from "@redoc/worker";
import { eq, sql } from "drizzle-orm";
import { pino } from "pino";

const COUNT = Number(process.env.DEMO_COUNT ?? 150);

/* ───────── deterministic randomness ───────── */
let seed = 20251126;
const rand = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const chance = (p: number) => rand() < p;
const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longDate = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
const NUMBER_WORDS: Record<number, string> = { 6: "six", 12: "twelve", 18: "eighteen", 24: "twenty-four", 36: "thirty-six" };

/* ───────── a minimal PDF writer (one page, Courier) ───────── */
export function makePdf(lines: string[]): Uint8Array {
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = ["BT", "/F1 10 Tf", "13 TL", "56 790 Td", ...lines.map((l, i) => `${i ? "T* " : ""}(${esc(l)}) Tj`), "ET"].join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

/* ───────── document generators ───────── */
const VENDORS = ["Meridian Office Supplies LLC", "Northwind Traders Inc.", "Harbor Freight Logistics", "Bluegate Printing Co.", "Summit Janitorial Services", "Copperline Electric LLC", "Atlas Courier Group", "Pinecrest IT Solutions", "Redwood Catering Co.", "Lumen Facility Partners", "Granite Security Systems", "Oakridge Furniture Works"];
const STREETS = ["Harbor Street", "Mission Avenue", "Cedar Lane", "Bayview Road", "Elm Court", "Dockside Way", "Ridge Drive", "Market Street"];
const TENANTS = ["Dana Okafor", "Luis Romero", "Priya Natarajan", "Ethan Brooks", "Mei Lin Chen", "Sofia Alvarez", "Jonah Weiss", "Aisha Bello", "Tomás Herrera", "Grace Kim"];
const AREAS = ["Eastport-Harborview Submarket", "Westfield Downtown", "North Bay Corridor", "Riverside Flats", "Old Mill District", "Lakeshore East"];

interface Spec {
  type: DocumentType;
  title: string;
  lines: (variant: number) => string[];
}

function invoiceSpec(n: number): Spec {
  const vendor = pick(VENDORS);
  const number = `INV-2025-${String(1000 + n).padStart(4, "0")}`;
  const issue = addDays(new Date(Date.UTC(2025, 0, 1)), int(0, 300));
  const terms = pick([15, 30, 45, 60]);
  const items = Array.from({ length: int(2, 5) }, () => ({ desc: pick(["Standing desk", "Ergonomic chair", "Monitor arm", "Printer toner", "Network switch", "Cleaning service", "Courier run", "Catering, team lunch", "Badge printer", "Cable kit"]), qty: int(1, 12), unit: int(20, 900) + pick([0, 0.5, 0.25, 0.99]) }));
  return {
    type: "invoice",
    title: `Invoice ${number} — ${vendor}`,
    lines: (variant) => {
      // variant 2: revised invoice (more of the first item, later due date)
      const its = items.map((it, i) => (variant === 2 && i === 0 ? { ...it, qty: it.qty + 2 } : it));
      const sub = its.reduce((s, it) => s + it.qty * it.unit, 0);
      const tax = Math.round(sub * 0.08625 * 100) / 100;
      const due = addDays(issue, variant === 2 ? terms + 30 : terms);
      return [
        vendor.toUpperCase(),
        `${int(10, 999)} ${pick(STREETS)}, Suite ${int(100, 400)}`,
        "Eastport, CA 94702",
        "",
        variant === 2 ? "INVOICE (REVISED)" : "INVOICE",
        `Invoice Number: ${number}`,
        `Issue Date: ${iso(issue)}`,
        `Due Date: ${iso(due)}`,
        `Payment Terms: Net ${variant === 2 ? terms + 30 : terms}`,
        "",
        "Bill To:",
        "Lomi Labs Inc.",
        "900 Mission Street, Floor 5",
        "",
        "Description                         Qty   Unit Price      Amount",
        ...its.map((it) => `${it.desc.padEnd(34)} ${String(it.qty).padStart(3)}  ${("$" + money(it.unit)).padStart(11)} ${("$" + money(it.qty * it.unit)).padStart(11)}`),
        "",
        `Subtotal: $${money(sub)}`,
        `Sales Tax (8.625%): $${money(tax)}`,
        `Total Due: $${money(sub + tax)}`,
        ...(variant === 2 ? ["This revised invoice supersedes the earlier version."] : []),
        "Please reference the invoice number on all payments.",
      ];
    },
  };
}

function leaseSpec(): Spec {
  const street = pick(STREETS);
  const unit = `${int(1, 9)}${pick(["A", "B", "C", "D"])}`;
  const tenant = pick(TENANTS);
  const rent = int(14, 42) * 50;
  const term = pick([6, 12, 18, 24, 36]);
  const start = new Date(Date.UTC(2025, int(0, 11), 1));
  return {
    type: "lease",
    title: `Lease — ${int(100, 2400)} ${street}, Unit ${unit}`,
    lines: () => [
      "RESIDENTIAL LEASE AGREEMENT (EXCERPT)",
      `Premises: ${street}, Unit ${unit}, Eastport, CA 94701`,
      "",
      "1. PARTIES. This Lease Agreement is entered into between Harborview",
      `Residential LP ("Landlord") and ${tenant} ("Tenant").`,
      `2. TERM. The initial term of this Lease shall be ${NUMBER_WORDS[term]} (${term})`,
      `months, commencing on ${longDate(start)}.`,
      `3. RENT. Tenant shall pay Landlord monthly rent of $${money(rent)}, due on`,
      "the first day of each calendar month.",
      "4. SECURITY DEPOSIT. Upon execution of this Agreement, Tenant shall",
      `deposit with Landlord the sum of $${money(rent * 1.5)} as a security deposit.`,
      "5. UTILITIES. Tenant is responsible for electricity, gas, and internet.",
    ],
  };
}

function reportSpec(): Spec {
  const area = pick(AREAS);
  const q = `Q${int(1, 4)} 2025`;
  const vac = (int(25, 79) / 10).toFixed(1);
  const rent = int(1400, 2600);
  const yoy = (int(-20, 65) / 10).toFixed(1);
  const income = chance(0.35) ? int(58, 120) * 1000 : null;
  return {
    type: "market_report",
    title: `Market report — ${area}, ${q}`,
    lines: () => [
      "RENTAL MARKET REPORT (EXCERPT)",
      "Prepared by Shoreline Market Analytics",
      `Reporting Period: ${q}`,
      `Market Area: ${area}`,
      "",
      `The overall vacancy rate moved to ${vac}% this quarter.`,
      `Average asking rent for a one-bedroom unit reached $${rent.toLocaleString("en-US")} per month,`,
      `a year-over-year change of ${yoy}%.`,
      ...(income ? [`Median household income in the area was $${income.toLocaleString("en-US")}.`] : []),
      "Concessions remain limited to select lease-ups.",
    ],
  };
}

/* ───────── the "regex LLM" ───────── */
function respond(req: ExtractionRequest): RawFieldResult[] {
  const t = req.text;
  const grab = (field: string, re: RegExp, value: (m: RegExpMatchArray) => string): RawFieldResult => {
    const m = t.match(re);
    if (!m) return { field, found: false, value: null, evidence: null, reason: "not stated in the document" };
    // Occasionally behave like a sloppy model: paraphrased quote → becomes a gap via evidence validation.
    if (chance(0.03)) return { field, found: true, value: value(m), evidence: `${field.replace(/_/g, " ")}: ${value(m)}`, reason: null };
    return { field, found: true, value: value(m), evidence: m[0], reason: null };
  };
  const num = (s: string) => s.replace(/,/g, "");
  switch (req.documentType) {
    case "invoice":
      return [
        grab("invoice_number", /Invoice Number: (\S+)/, (m) => m[1]!),
        grab("issue_date", /Issue Date: (\S+)/, (m) => m[1]!),
        grab("due_date", /Due Date: (\S+)/, (m) => m[1]!),
        grab("vendor_name", /^([A-Z][A-Z .,&-]+(?:LLC|INC\.|CO\.|GROUP|LOGISTICS|SERVICES|SOLUTIONS|PARTNERS|SYSTEMS|WORKS))$/m, (m) => m[1]!),
        grab("total_amount", /Total Due: \$([\d,.]+)/, (m) => `${num(m[1]!)} USD`),
      ];
    case "lease":
      return [
        grab("tenant_name", /and (.+?) \("Tenant"\)/, (m) => m[1]!),
        grab("monthly_rent", /monthly rent of \$([\d,.]+)/, (m) => `${num(m[1]!)} USD`),
        grab("security_deposit", /the sum of \$([\d,.]+)/, (m) => `${num(m[1]!)} USD`),
        grab("lease_start", /commencing on ([A-Z][a-z]+ \d{1,2}, \d{4})/, (m) => m[1]!),
        grab("term_months", /\((\d+)\)\s*months/, (m) => m[1]!),
      ];
    default:
      return [
        grab("report_quarter", /Reporting Period: (Q\d \d{4})/, (m) => m[1]!),
        grab("market_area", /Market Area: (.+)/, (m) => m[1]!.trim()),
        grab("vacancy_rate", /vacancy rate moved to ([\d.]+)%/, (m) => m[1]!),
        grab("average_rent_1br", /one-bedroom unit reached \$([\d,]+)/, (m) => `${num(m[1]!)} USD`),
        grab("year_over_year_rent_growth", /year-over-year change of (-?[\d.]+)%/, (m) => m[1]!),
        grab("median_household_income", /Median household income in the area was \$([\d,]+)/, (m) => `${num(m[1]!)} USD`),
      ];
  }
}

const FAILURES = [
  "OpenRouter HTTP 400: This model's maximum context length was exceeded",
  "model refused: the document appears to contain personal data the policy blocks",
  "PDF has no extractable text (scanned image? OCR is not supported)",
  "OpenRouter: insufficient credits: add credits to continue",
];

/* ───────── main ───────── */
async function main() {
  const h = createDb();
  const storage = storageFromEnv();
  const log = pino({ level: "silent" });
  const good = new MockExtractor(respond);
  const deps = (extractor: PipelineDeps["extractor"]): PipelineDeps => ({ db: h.db, storage, extractor, config: { leaseMs: 60_000, maxAttempts: 3 }, log });
  const reviewers = ["Priya", "Sam", "Alex", "Jordan"];
  let created = 0;
  let skipped = 0;

  try {
    for (let i = 1; i <= COUNT; i++) {
      const kind = i % 10 < 5 ? "invoice" : i % 10 < 8 ? "lease" : "market_report";
      const spec = kind === "invoice" ? invoiceSpec(i) : kind === "lease" ? leaseSpec() : reportSpec();
      const externalId = `demo-${String(i).padStart(4, "0")}`;
      const fate = rand();
      const willFail = fate < 0.08;
      const reviewDepth = rand(); // <0.3 untouched, <0.65 partial, else complete
      const reviseLater = spec.type === "invoice" && chance(0.25);
      const ageDays = int(0, 120);

      const v1 = await storage.put(makePdf(spec.lines(1)));
      const doc = await createDocument(h.db, {
        type: spec.type,
        title: spec.title,
        externalId,
        file: { storageKey: v1.key, sha256: v1.sha256, size: v1.size, filename: `${externalId}.pdf` },
      });
      if (doc.existed) {
        skipped++;
        continue;
      }
      created++;

      if (willFail) {
        const msg = pick(FAILURES);
        await processExtraction(deps(new MockExtractor(() => { throw new ExtractorError(msg, false); })), doc.extractionId);
      } else {
        await processExtraction(deps(good), doc.extractionId);
        await reviewSome(doc.versionId, reviewDepth, reviewers, spec.type);
        if (reviseLater) {
          const v2 = await storage.put(makePdf(spec.lines(2)));
          const nv = await addVersion(h.db, doc.documentId, { storageKey: v2.key, sha256: v2.sha256, size: v2.size, filename: `${externalId}-v2.pdf` });
          await processExtraction(deps(good), nv.extractionId);
          if (chance(0.4)) await reviewSome(nv.versionId, rand(), reviewers, spec.type);
        }
      }

      // Spread activity over the last four months.
      const createdAt = addDays(new Date(), -ageDays);
      const updatedAt = reviseLater ? addDays(createdAt, int(1, Math.min(ageDays, 20) || 1)) : createdAt;
      await h.db
        .update(schema.documents)
        .set({ createdAt, updatedAt: updatedAt > new Date() ? new Date() : updatedAt })
        .where(eq(schema.documents.id, doc.documentId));
      if (i % 25 === 0) console.log(`[seed-demo] ${i}/${COUNT}`);
    }
    const [{ n }] = (await h.db.execute<{ n: number }>(sql`select count(*)::int as n from documents`)).rows as [{ n: number }];
    console.log(`[seed-demo] created ${created}, skipped ${skipped} existing; ${n} documents in total`);
  } finally {
    await h.close();
  }

  async function reviewSome(versionId: string, depth: number, people: string[], type: DocumentType) {
    if (depth < 0.3) return;
    const values = await h.db.select().from(schema.extractedValues).where(eq(schema.extractedValues.versionId, versionId));
    const order = new Map(FIELD_SPECS[type].map((f, i) => [f.field, i]));
    values.sort((a, b) => (order.get(a.field) ?? 0) - (order.get(b.field) ?? 0));
    const share = depth < 0.65 ? 0.5 : 1;
    const reviewer = pick(people);
    for (const v of values) {
      if (v.reviewStatus !== "pending" || rand() > share) continue;
      if (v.value === null) {
        if (chance(0.5)) continue;
        await reviewValue(h.db, v.id, { action: "correct", reviewer, value: v.rawValue ?? "1", note: "entered from the paper copy" }).catch(() => undefined);
      } else if (chance(0.1) && v.fieldType === "string") {
        await reviewValue(h.db, v.id, { action: "correct", reviewer, value: `${v.value}`.replace(/\.$/, ""), note: "normalised name" });
      } else {
        await reviewValue(h.db, v.id, { action: "approve", reviewer });
      }
    }
  }
}

main().catch((err) => {
  console.error("[seed-demo] failed", err);
  process.exit(1);
});

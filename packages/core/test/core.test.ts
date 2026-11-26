import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  FIELD_SPECS,
  containsEvidence,
  evidenceSupportsValue,
  findEvidence,
  normalizeText,
  normalizeValue,
  parsePdfText,
  planCarryOver,
  validateExtraction,
  valuesEqual,
  type PrevValueForCarry,
  type RawFieldResult,
} from "../src/index.js";

const fixtures = fileURLToPath(new URL("../../../fixtures/", import.meta.url));
const pdf = (name: string) => new Uint8Array(readFileSync(`${fixtures}documents/${name}`));

let invoiceV1 = "";
let invoiceV2 = "";
let lease = "";

beforeAll(async () => {
  invoiceV1 = (await parsePdfText(pdf("invoice-001.pdf"))).text;
  invoiceV2 = (await parsePdfText(pdf("invoice-001.v2.pdf"))).text;
  lease = (await parsePdfText(pdf("lease-excerpt-001.pdf"))).text;
});

describe("FIELD_SPECS", () => {
  it("mirrors fixtures/expected-fields.json", () => {
    const expected = JSON.parse(readFileSync(`${fixtures}expected-fields.json`, "utf8"));
    expect(FIELD_SPECS).toEqual(expected);
  });
});

describe("text normalisation", () => {
  it("folds whitespace, ligatures, quotes and dashes but stays case-sensitive", () => {
    expect(normalizeText("  a\n\n b\t c ")).toBe("a b c");
    expect(normalizeText("ﬁnal")).toBe("final");
    expect(normalizeText("“Tenant” – x")).toBe('"Tenant" - x');
    expect(normalizeText("Total")).not.toBe(normalizeText("total"));
  });

  it("finds a quote that spans a PDF line break and maps back to original offsets", () => {
    const quote = 'Harborview Residential LP ("Landlord")';
    const span = findEvidence(lease, quote);
    expect(span).not.toBeNull();
    expect(lease.slice(span!.start, span!.end)).toBe('Harborview\nResidential LP ("Landlord")');
  });

  it("rejects paraphrases, changed digits and empty quotes", () => {
    expect(containsEvidence(invoiceV1, "Total Due: $5,230.29")).toBe(true);
    expect(containsEvidence(invoiceV1, "Total due: $5,230.29")).toBe(false);
    expect(containsEvidence(invoiceV1, "Total Due: $5,230.30")).toBe(false);
    expect(containsEvidence(invoiceV1, "   ")).toBe(false);
  });
});

describe("value normalisation", () => {
  it.each([
    ["date", "2025-09-14", "2025-09-14"],
    ["date", "March 1, 2025", "2025-03-01"],
    ["date", "1 March 2025", "2025-03-01"],
    ["money", "$5,230.29", "5230.29 USD"],
    ["money", "5230.29 USD", "5230.29 USD"],
    ["money", "1985", "1985.00"],
    ["percent", "4.2%", "4.2"],
    ["number", "24", "24"],
    ["string", "  Dana   Okafor ", "Dana Okafor"],
  ] as const)("%s %s -> %s", (type, raw, out) => {
    expect(normalizeValue(type, raw)).toEqual({ ok: true, value: out });
  });

  it("rejects garbage and impossible dates", () => {
    expect(normalizeValue("date", "2025-02-30").ok).toBe(false);
    expect(normalizeValue("date", "soon").ok).toBe(false);
    expect(normalizeValue("money", "n/a").ok).toBe(false);
    expect(normalizeValue("string", "  ").ok).toBe(false);
  });

  it("compares typed values", () => {
    expect(valuesEqual("money", "5230.29 USD", "5230.29")).toBe(true);
    expect(valuesEqual("money", "5230.29 USD", "5230.29 EUR")).toBe(false);
    expect(valuesEqual("string", "Meridian Office Supplies LLC", "MERIDIAN OFFICE SUPPLIES LLC")).toBe(true);
    expect(valuesEqual("percent", "4.20", "4.2")).toBe(true);
  });

  it("checks that numeric evidence contains the value", () => {
    expect(evidenceSupportsValue("money", "5230.29 USD", "Total Due: $5,230.29")).toBeNull();
    expect(evidenceSupportsValue("money", "4815.00 USD", "Total Due: $5,230.29")).not.toBeNull();
    expect(evidenceSupportsValue("number", "24", "twenty-four (24)\nmonths")).toBeNull();
    expect(evidenceSupportsValue("date", "2024-10-14", "Due Date: 2025-10-14")).not.toBeNull();
  });
});

const invoiceV1Raw: RawFieldResult[] = [
  { field: "invoice_number", found: true, value: "INV-2025-0847", evidence: "Invoice Number: INV-2025-0847", reason: null },
  { field: "issue_date", found: true, value: "2025-09-14", evidence: "Issue Date: 2025-09-14", reason: null },
  { field: "due_date", found: true, value: "2025-10-14", evidence: "Due Date: 2025-10-14", reason: null },
  { field: "vendor_name", found: true, value: "Meridian Office Supplies LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC", reason: null },
  { field: "total_amount", found: true, value: "5230.29 USD", evidence: "Total Due: $5,230.29", reason: null },
];
const invoiceV2Raw: RawFieldResult[] = [
  { field: "invoice_number", found: true, value: "INV-2025-0847", evidence: "Invoice Number: INV-2025-0847", reason: null },
  { field: "issue_date", found: true, value: "2025-09-14", evidence: "Issue Date: 2025-09-14", reason: null },
  { field: "due_date", found: true, value: "2025-11-13", evidence: "Due Date: 2025-11-13", reason: null },
  { field: "vendor_name", found: true, value: "Meridian Office Supplies LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC\n482 Commerce Way", reason: null },
  { field: "total_amount", found: true, value: "6126.45 USD", evidence: "Total Due: $6,126.45", reason: null },
];

describe("validateExtraction (hallucination defence)", () => {
  it("keeps values whose evidence is verbatim in the text", () => {
    const out = validateExtraction(FIELD_SPECS.invoice, invoiceV1, invoiceV1Raw);
    expect(out.every((v) => v.value !== null)).toBe(true);
    const total = out.find((v) => v.field === "total_amount")!;
    expect(invoiceV1.slice(total.evidenceStart!, total.evidenceEnd!)).toBe("Total Due: $5,230.29");
  });

  it("turns fabricated evidence into a gap with a reason (value: null)", () => {
    const raw = invoiceV1Raw.map((r) =>
      r.field === "total_amount" ? { ...r, evidence: "Amount payable: $5,230.29" } : r,
    );
    const total = validateExtraction(FIELD_SPECS.invoice, invoiceV1, raw).find((v) => v.field === "total_amount")!;
    expect(total.value).toBeNull();
    expect(total.gapReason).toMatch(/verbatim/);
    expect(total.rawValue).toBe("5230.29 USD"); // kept for debugging
  });

  it("validates against the version being extracted, not another one", () => {
    // v1's due-date quote does not exist in v2's text.
    const raw = invoiceV2Raw.map((r) => (r.field === "due_date" ? invoiceV1Raw[2]! : r));
    const due = validateExtraction(FIELD_SPECS.invoice, invoiceV2, raw).find((v) => v.field === "due_date")!;
    expect(due.value).toBeNull();
  });

  it("produces gaps for missing / not-found fields and drops unknown fields", () => {
    const out = validateExtraction(FIELD_SPECS.invoice, invoiceV1, [
      { field: "issue_date", found: false, value: null, evidence: null, reason: "no issue date in document" },
      { field: "made_up_field", found: true, value: "x", evidence: "INVOICE", reason: null },
    ]);
    expect(out).toHaveLength(5);
    expect(out.find((v) => v.field === "issue_date")!.gapReason).toBe("no issue date in document");
    expect(out.find((v) => v.field === "invoice_number")!.gapReason).toMatch(/did not return/);
  });

  it("rejects a value that its own evidence contradicts", () => {
    const raw = invoiceV1Raw.map((r) => (r.field === "total_amount" ? { ...r, value: "4815.00 USD" } : r));
    const total = validateExtraction(FIELD_SPECS.invoice, invoiceV1, raw).find((v) => v.field === "total_amount")!;
    expect(total.value).toBeNull();
  });
});

describe("planCarryOver on the real invoice v1 -> v2", () => {
  const prevFrom = (validated: ReturnType<typeof validateExtraction>): PrevValueForCarry[] =>
    validated.map((v, i) => ({
      id: `prev-${i}`,
      field: v.field,
      type: v.type,
      value: v.value,
      evidence: v.evidence,
      latestReview: { id: `rev-${i}`, action: "approved", correctedValue: null, note: null, reviewer: "r", carriedFromReviewId: null },
    }));

  it("re-opens exactly the two changed fields despite shifted text", () => {
    const v1 = validateExtraction(FIELD_SPECS.invoice, invoiceV1, invoiceV1Raw);
    const v2 = validateExtraction(FIELD_SPECS.invoice, invoiceV2, invoiceV2Raw);
    const plan = planCarryOver(prevFrom(v1), v2, invoiceV2);
    const changed = plan.filter((d) => d.carryStatus === "changed").map((d) => d.field);
    expect(changed.sort()).toEqual(["due_date", "total_amount"]);
    const carried = plan.filter((d) => d.carry !== null).map((d) => d.field);
    expect(carried.sort()).toEqual(["invoice_number", "issue_date", "vendor_name"]);
  });

  it("carries corrections and collapses carried-over chains to the original review", () => {
    const v1 = validateExtraction(FIELD_SPECS.invoice, invoiceV1, invoiceV1Raw);
    const prev = prevFrom(v1).map((p) =>
      p.field === "vendor_name"
        ? { ...p, latestReview: { id: "carried-2", action: "carried_over" as const, correctedValue: "Meridian Office Supplies, LLC", note: "legal name", reviewer: "r", carriedFromReviewId: "orig-1" } }
        : p,
    );
    const v2 = validateExtraction(FIELD_SPECS.invoice, invoiceV2, invoiceV2Raw);
    const vendor = planCarryOver(prev, v2, invoiceV2).find((d) => d.field === "vendor_name")!;
    expect(vendor.carry).toEqual({ originReviewId: "orig-1", correctedValue: "Meridian Office Supplies, LLC", note: "legal name", reviewer: "r" });
  });

  it("does not carry when the value is equal but the old passage is gone", () => {
    const prev: PrevValueForCarry[] = [
      { id: "p", field: "issue_date", type: "date", value: "2025-09-14", evidence: "Issue Date: 2025-09-14 (original)", latestReview: null },
    ];
    const plan = planCarryOver(prev, [{ field: "issue_date", type: "date", value: "2025-09-14", evidence: "Issue Date: 2025-09-14" }], invoiceV2);
    expect(plan[0]!.carryStatus).toBe("changed");
  });

  it("treats gap->gap as unchanged and gap<->value as changed; no previous version => new", () => {
    const prev: PrevValueForCarry[] = [
      { id: "a", field: "x", type: "money", value: null, evidence: null, latestReview: null },
      { id: "b", field: "y", type: "money", value: null, evidence: null, latestReview: null },
    ];
    const plan = planCarryOver(
      prev,
      [
        { field: "x", type: "money", value: null, evidence: null },
        { field: "y", type: "money", value: "1.00", evidence: "Total Due" },
        { field: "z", type: "money", value: null, evidence: null },
      ],
      invoiceV2,
    );
    expect(plan.map((d) => d.carryStatus)).toEqual(["unchanged", "changed", "new"]);
    expect(planCarryOver(null, [{ field: "x", type: "money", value: null, evidence: null }], "")[0]!.carryStatus).toBe("new");
  });
});

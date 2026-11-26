import type { FieldType } from "@redoc/contracts";

/**
 * Typed value normalisation. The LLM is asked for canonical forms, but we never
 * trust that: everything (LLM output and reviewer corrections alike) goes through
 * `normalizeValue`, and comparisons between versions use `valuesEqual`.
 *
 * Canonical forms (stored in extracted_values.value / reviews.corrected_value):
 *   string  -> trimmed, internal whitespace collapsed
 *   date    -> YYYY-MM-DD
 *   money   -> "1234.50 USD" (currency omitted when unknown)
 *   number  -> plain decimal, e.g. "24" or "3.5"
 *   percent -> plain decimal in percent units, e.g. "4.2" for 4.2%
 */

export type NormalizeResult = { ok: true; value: string } | { ok: false; reason: string };

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const CURRENCY_SYMBOLS: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP", "¥": "JPY", "₹": "INR" };

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1000 || y > 9999) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeDate(raw: string): NormalizeResult {
  const s = raw.trim();
  let y: number | undefined, m: number | undefined, d: number | undefined;
  let match: RegExpMatchArray | null;
  if ((match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/))) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/))) {
    m = MONTHS[match[1]!.toLowerCase()];
    [d, y] = [Number(match[2]), Number(match[3])];
  } else if ((match = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/))) {
    m = MONTHS[match[2]!.toLowerCase()];
    [d, y] = [Number(match[1]), Number(match[3])];
  } else if ((match = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    // Ambiguous; assume US M/D/Y (documented). Reviewers can correct.
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  if (y === undefined || m === undefined || d === undefined || !validDate(y, m, d)) {
    return { ok: false, reason: `"${raw}" is not a recognisable date (expected YYYY-MM-DD)` };
  }
  return { ok: true, value: `${y}-${pad(m)}-${pad(d)}` };
}

/** Parse a decimal from text like "$5,230.29" ("," is treated as a thousands separator). */
function parseDecimal(raw: string): number | null {
  const cleaned = raw.replace(/[,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
  const m = cleaned.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function canonicalNumber(n: number): string {
  // Avoid float noise like 0.30000000000000004 and drop trailing zeros.
  return String(Number(n.toFixed(6)));
}

function normalizeMoney(raw: string): NormalizeResult {
  const s = raw.trim();
  let currency: string | undefined;
  const code = s.match(/\b([A-Z]{3})\b/);
  if (code) currency = code[1];
  else {
    const sym = [...s].find((c) => c in CURRENCY_SYMBOLS);
    if (sym) currency = CURRENCY_SYMBOLS[sym];
  }
  const n = parseDecimal(s.replace(/\b[A-Z]{3}\b/g, ""));
  if (n === null) return { ok: false, reason: `"${raw}" is not a recognisable amount` };
  return { ok: true, value: currency ? `${n.toFixed(2)} ${currency}` : n.toFixed(2) };
}

function normalizePlainNumber(raw: string, kind: "number" | "percent"): NormalizeResult {
  const n = parseDecimal(raw.replace(/%/g, ""));
  if (n === null) return { ok: false, reason: `"${raw}" is not a recognisable ${kind}` };
  return { ok: true, value: canonicalNumber(n) };
}

export function normalizeValue(type: FieldType, raw: string): NormalizeResult {
  if (raw.trim().length === 0) return { ok: false, reason: "empty value" };
  switch (type) {
    case "string":
      return { ok: true, value: raw.trim().replace(/\s+/g, " ") };
    case "date":
      return normalizeDate(raw);
    case "money":
      return normalizeMoney(raw);
    case "number":
      return normalizePlainNumber(raw, "number");
    case "percent":
      return normalizePlainNumber(raw, "percent");
  }
}

/** Compare two canonical values of the same field type. */
export function valuesEqual(type: FieldType, a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  switch (type) {
    case "string":
      return a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
    case "money": {
      const [an, ac] = a.split(" ");
      const [bn, bc] = b.split(" ");
      if (Number(an) !== Number(bn)) return false;
      return !ac || !bc || ac === bc;
    }
    case "number":
    case "percent":
      return Number(a) === Number(b);
    case "date":
      return a === b;
  }
}

/**
 * Secondary hallucination guard: does the evidence plausibly support the value?
 * Only checks what can be checked cheaply and without false negatives on the
 * common case:
 *  - numeric types: if the evidence contains any numbers, one must equal the value
 *  - dates: if the evidence contains a 4-digit year, the value's year must be among them
 * Returns a reason string when unsupported, otherwise null.
 */
export function evidenceSupportsValue(type: FieldType, canonical: string, evidence: string): string | null {
  if (type === "money" || type === "number" || type === "percent") {
    const target = Number(canonical.split(" ")[0]);
    const nums = [...evidence.replace(/(\d),(?=\d{3}\b)/g, "$1").matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
    if (nums.length === 0) return null; // e.g. "twenty-four months" — can't check, allow
    if (nums.some((n) => Math.abs(n - target) < 1e-9)) return null;
    return `value ${canonical} does not appear in its evidence`;
  }
  if (type === "date") {
    const years = [...evidence.matchAll(/\b(\d{4})\b/g)].map((m) => m[1]);
    if (years.length === 0) return null;
    const year = canonical.slice(0, 4);
    return years.includes(year) ? null : `date ${canonical} does not match the year in its evidence`;
  }
  return null;
}

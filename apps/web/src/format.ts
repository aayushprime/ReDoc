import type { DocumentType, ExtractionStatus, FieldType } from "@redoc/contracts";

export const TYPE_LABELS: Record<DocumentType, string> = {
  invoice: "Invoice",
  lease: "Lease",
  market_report: "Market report",
};

export const fieldLabel = (field: string) =>
  field
    .split("_")
    .map((w, i) => (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ")
    .replace(/\b1br\b/, "1BR");

const money = (v: string) => {
  const [amount, currency] = v.split(" ");
  const n = Number(amount);
  if (!Number.isFinite(n)) return v;
  try {
    return currency
      ? new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n)
      : new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  } catch {
    return v;
  }
};

/** Display a canonical value; the canonical form is shown on hover. */
export function displayValue(type: FieldType, v: string | null): string {
  if (v === null) return "None";
  switch (type) {
    case "money":
      return money(v);
    case "percent":
      return `${v}%`;
    case "date": {
      const d = new Date(`${v}T00:00:00Z`);
      return Number.isNaN(d.getTime())
        ? v
        : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
    }
    default:
      return v;
  }
}

export const INPUT_HINT: Record<FieldType, string> = {
  string: "Text",
  date: "YYYY-MM-DD",
  money: "e.g. 1234.50 USD",
  number: "e.g. 24",
  percent: "e.g. 4.2",
};

export const isActive = (s: ExtractionStatus) => s === "queued" || s === "extracting";

export function relativeTime(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

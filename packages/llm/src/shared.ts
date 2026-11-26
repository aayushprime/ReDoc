import type { FieldSpec, RawFieldResult } from "@redoc/core";

export interface ExtractionRequest {
  documentType: string;
  fields: readonly FieldSpec[];
  text: string;
}

export interface ExtractionResponse {
  provider: string;
  model: string;
  /** Exactly what was sent (stored per attempt for debugging). */
  prompt: unknown;
  /** Exactly what came back (stored per attempt for debugging). */
  raw: unknown;
  results: RawFieldResult[];
  inputTokens: number | null;
  outputTokens: number | null;
}

/**
 * Failure that carries what we know about the call (so the attempt is still
 * recorded) and whether retrying could help.
 */
export class ExtractorError extends Error {
  override name = "ExtractorError";
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly prompt: unknown = null,
    readonly raw: unknown = null,
  ) {
    super(message);
  }
}

export interface Extractor {
  readonly provider: string;
  readonly model: string;
  extract(req: ExtractionRequest): Promise<ExtractionResponse>;
}

const TYPE_HINTS: Record<FieldSpec["type"], string> = {
  string: "the text as written (trimmed)",
  date: "ISO date YYYY-MM-DD",
  money: 'amount and ISO currency code, e.g. "1234.50 USD"',
  number: 'plain number, e.g. "24"',
  percent: 'number in percent units without the % sign, e.g. "4.2" for 4.2%',
};

export const SYSTEM_PROMPT = `You extract specific fields from business documents for a human review workflow.

Rules:
- Return exactly one entry per requested field, in the order requested.
- "evidence" must be copied VERBATIM from the document text: a contiguous passage (one line or sentence is usually enough) that states the value. Do not paraphrase, reorder, abbreviate, or fix typos. Evidence is machine-checked against the document; any mismatch discards the value.
- If a field is not stated in the document, set found=false, value=null, evidence=null, and give a short reason. Never guess, compute, or infer a value that is not written in the document.
- Format "value" as described for each field type. Otherwise reason=null.`;

/** JSON schema for structured outputs (all properties required, no extras). */
export function outputSchema(fields: readonly FieldSpec[]) {
  const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] };
  return {
    type: "object",
    additionalProperties: false,
    required: ["fields"],
    properties: {
      fields: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["field", "found", "value", "evidence", "reason"],
          properties: {
            field: { type: "string", enum: fields.map((f) => f.field) },
            found: { type: "boolean" },
            value: nullableString,
            evidence: nullableString,
            reason: nullableString,
          },
        },
      },
    },
  };
}

export function buildUserPrompt(req: ExtractionRequest): string {
  const fieldList = req.fields.map((f) => `- ${f.field} (${f.type}: ${TYPE_HINTS[f.type]})`).join("\n");
  return `Document type: ${req.documentType}

Fields to extract:
${fieldList}

<document>
${req.text}
</document>`;
}


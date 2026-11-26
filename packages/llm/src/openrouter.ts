import type { FieldSpec, RawFieldResult } from "@redoc/core";
import {
  ExtractorError,
  SYSTEM_PROMPT,
  buildUserPrompt,
  type ExtractionRequest,
  type ExtractionResponse,
  type Extractor,
} from "./shared.js";

/**
 * OpenRouter provider (OpenAI-compatible Chat Completions API), so any model
 * OpenRouter serves can do the extraction. Default: openai/gpt-4o-mini, a cheap
 * model whose occasional sloppy quoting is exactly what evidence validation catches.
 *
 * Uses `response_format: json_schema` with `strict: true` (OpenAI strict mode:
 * every property required, nullable via type arrays, no extra properties).
 * Plain fetch, no SDK: the surface is one endpoint.
 */

export const OPENROUTER_DEFAULT_MODEL = "openai/gpt-4o-mini";

/** Strict-mode schema (OpenAI dialect: nullable as type arrays). */
export function strictOutputSchema(fields: readonly FieldSpec[]) {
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
            value: { type: ["string", "null"] },
            evidence: { type: ["string", "null"] },
            reason: { type: ["string", "null"] },
          },
        },
      },
    },
  };
}

interface ChatCompletion {
  id?: string;
  model?: string;
  choices?: { finish_reason?: string | null; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { code?: number | string; message?: string };
}

export interface OpenRouterOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export class OpenRouterExtractor implements Extractor {
  readonly provider = "openrouter";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenRouterOptions) {
    this.apiKey = opts.apiKey;
    this.model = opts.model ?? OPENROUTER_DEFAULT_MODEL;
    this.baseUrl = (opts.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async extract(req: ExtractionRequest): Promise<ExtractionResponse> {
    const body = {
      model: this.model,
      temperature: 0,
      max_tokens: 4_000,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(req) },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "extraction", strict: true, schema: strictOutputSchema(req.fields) },
      },
      // Only route to providers that actually honour the JSON schema.
      provider: { require_parameters: true },
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          "x-title": "ReDoc",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const what = e.name === "TimeoutError" ? `timed out after ${this.timeoutMs}ms` : `network error: ${e.message}`;
      throw new ExtractorError(`OpenRouter ${what}`, true, body);
    }

    const text = await res.text();
    let json: ChatCompletion | null = null;
    try {
      json = JSON.parse(text) as ChatCompletion;
    } catch {
      /* non-JSON error page */
    }

    if (!res.ok) {
      const msg = json?.error?.message ?? text.slice(0, 300);
      if (res.status === 401) throw new ExtractorError(`OpenRouter authentication failed (check OPENROUTER_API_KEY): ${msg}`, false, body, json);
      if (res.status === 402) throw new ExtractorError(`OpenRouter: insufficient credits: ${msg}`, false, body, json);
      throw new ExtractorError(`OpenRouter HTTP ${res.status}: ${msg}`, RETRYABLE_STATUS.has(res.status), body, json ?? text);
    }
    if (!json) throw new ExtractorError("OpenRouter returned a non-JSON body", true, body, text);
    // OpenRouter can return 200 with an error object (e.g. upstream provider failure mid-route).
    if (json.error) {
      const code = Number(json.error.code);
      throw new ExtractorError(`OpenRouter error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"}`, !code || RETRYABLE_STATUS.has(code), body, json);
    }

    const choice = json.choices?.[0];
    if (!choice?.message) throw new ExtractorError("OpenRouter response had no choices", true, body, json);
    if (choice.message.refusal) throw new ExtractorError(`model refused: ${choice.message.refusal}`, false, body, json);
    if (choice.finish_reason === "length") throw new ExtractorError("model output was truncated (max_tokens)", true, body, json);

    let parsed: { fields?: RawFieldResult[] };
    try {
      parsed = JSON.parse(choice.message.content ?? "");
    } catch {
      throw new ExtractorError("model returned invalid JSON", true, body, json);
    }
    if (!Array.isArray(parsed.fields)) throw new ExtractorError("model JSON had no fields array", true, body, json);

    return {
      provider: this.provider,
      model: json.model ?? this.model,
      prompt: body,
      raw: json,
      results: parsed.fields,
      inputTokens: json.usage?.prompt_tokens ?? null,
      outputTokens: json.usage?.completion_tokens ?? null,
    };
  }
}

import Anthropic from "@anthropic-ai/sdk";
import type { RawFieldResult } from "@redoc/core";
import { ExtractorError, SYSTEM_PROMPT, buildUserPrompt, outputSchema, type ExtractionRequest, type ExtractionResponse, type Extractor } from "./shared.js";

export class AnthropicExtractor implements Extractor {
  readonly provider = "anthropic";
  private readonly client: Anthropic;

  constructor(
    readonly model: string = process.env.LLM_MODEL ?? "claude-opus-5-5",
    opts: { apiKey?: string; timeoutMs?: number } = {},
  ) {
    // SDK retries 429/5xx/connection errors twice itself; BullMQ adds job-level retries on top.
    this.client = new Anthropic({ apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 120_000, maxRetries: 2 });
  }

  async extract(req: ExtractionRequest): Promise<ExtractionResponse> {
    const params = {
      model: this.model,
      max_tokens: 16_000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user" as const, content: buildUserPrompt(req) }],
      // Simple, well-specified task: low effort keeps latency/cost down.
      output_config: { effort: "low" as const, format: { type: "json_schema" as const, schema: outputSchema(req.fields) } },
    };

    let message: Anthropic.Message;
    try {
      message = await this.client.messages.create(params);
    } catch (err) {
      // Most specific first. APIConnectionError is a subclass of APIError in the TS SDK.
      if (err instanceof Anthropic.RateLimitError) throw new ExtractorError(`rate limited: ${err.message}`, true, params);
      if (err instanceof Anthropic.APIConnectionError) throw new ExtractorError(`connection error: ${err.message}`, true, params);
      if (err instanceof Anthropic.AuthenticationError) throw new ExtractorError(`authentication failed (check ANTHROPIC_API_KEY): ${err.message}`, false, params);
      if (err instanceof Anthropic.APIError) {
        const retryable = typeof err.status === "number" && (err.status >= 500 || err.status === 408 || err.status === 409);
        throw new ExtractorError(`API error ${err.status ?? ""}: ${err.message}`, retryable, params);
      }
      throw new ExtractorError(`unexpected error calling LLM: ${(err as Error).message}`, false, params);
    }

    const usage = { inputTokens: message.usage?.input_tokens ?? null, outputTokens: message.usage?.output_tokens ?? null };
    if (message.stop_reason === "refusal") {
      throw new ExtractorError(`model declined the request (${message.stop_details?.category ?? "unspecified"})`, false, params, message);
    }
    if (message.stop_reason === "max_tokens") {
      throw new ExtractorError("model output was truncated (max_tokens)", true, params, message);
    }
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    let parsed: { fields?: RawFieldResult[] };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ExtractorError("model returned invalid JSON", true, params, message);
    }
    if (!Array.isArray(parsed.fields)) throw new ExtractorError("model JSON had no fields array", true, params, message);
    return { provider: this.provider, model: this.model, prompt: params, raw: message, results: parsed.fields, ...usage };
  }
}


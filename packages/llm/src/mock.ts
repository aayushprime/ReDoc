import type { RawFieldResult } from "@redoc/core";
import { SYSTEM_PROMPT, buildUserPrompt, type ExtractionRequest, type ExtractionResponse, type Extractor } from "./shared.js";

/**
 * Deterministic extractor for tests and offline demos. `respond` receives the
 * request and returns field results (or throws an ExtractorError).
 */
export class MockExtractor implements Extractor {
  readonly provider = "mock";
  readonly model = "mock";
  calls = 0;
  constructor(private readonly respond: (req: ExtractionRequest) => RawFieldResult[] | Promise<RawFieldResult[]>) {}

  async extract(req: ExtractionRequest): Promise<ExtractionResponse> {
    this.calls++;
    const prompt = { system: SYSTEM_PROMPT, user: buildUserPrompt(req) };
    const results = await this.respond(req);
    return { provider: this.provider, model: this.model, prompt, raw: { results }, results, inputTokens: null, outputTokens: null };
  }
}


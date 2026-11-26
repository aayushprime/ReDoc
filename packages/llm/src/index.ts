import { AnthropicExtractor } from "./anthropic.js";
import { MockExtractor } from "./mock.js";
import { OPENROUTER_DEFAULT_MODEL, OpenRouterExtractor } from "./openrouter.js";
import { ExtractorError, type Extractor } from "./shared.js";

export * from "./shared.js";
export * from "./anthropic.js";
export * from "./openrouter.js";
export * from "./mock.js";

export type ProviderName = "anthropic" | "openrouter" | "mock";

/** An extractor that always fails with a clear, non-retryable message (missing config). */
function misconfigured(provider: string, model: string, message: string): Extractor {
  return {
    provider,
    model,
    async extract() {
      throw new ExtractorError(message, false);
    },
  };
}

/**
 * Pick the extractor from env.
 *   LLM_PROVIDER = anthropic | openrouter | mock   (default: whichever key is set, Anthropic first)
 *   LLM_MODEL    = provider-specific model id       (anthropic: claude-opus-5-5, openrouter: openai/gpt-4o-mini)
 *
 * Without a key we still start (so the stack comes up and the UI works);
 * extractions fail visibly and are retryable once a key is configured.
 */
export function extractorFromEnv(env: NodeJS.ProcessEnv = process.env): Extractor {
  const requested = env.LLM_PROVIDER?.trim().toLowerCase();
  const provider: ProviderName =
    requested === "anthropic" || requested === "openrouter" || requested === "mock"
      ? requested
      : env.ANTHROPIC_API_KEY
        ? "anthropic"
        : env.OPENROUTER_API_KEY
          ? "openrouter"
          : "anthropic";
  const model = env.LLM_MODEL?.trim() || undefined;

  switch (provider) {
    case "mock":
      return new MockExtractor(() => {
        throw new ExtractorError("LLM_PROVIDER=mock has no canned responses outside tests", false);
      });
    case "openrouter":
      if (!env.OPENROUTER_API_KEY) {
        return misconfigured("openrouter", model ?? OPENROUTER_DEFAULT_MODEL, "OPENROUTER_API_KEY is not set; set it and retry");
      }
      return new OpenRouterExtractor({ apiKey: env.OPENROUTER_API_KEY, model, baseUrl: env.OPENROUTER_BASE_URL || undefined });
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) {
        return misconfigured(
          "anthropic",
          model ?? "claude-opus-5-5",
          "No LLM API key configured: set ANTHROPIC_API_KEY or OPENROUTER_API_KEY, then retry",
        );
      }
      return new AnthropicExtractor(model);
  }
}

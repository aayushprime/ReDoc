import { FIELD_SPECS } from "@redoc/core";
import { describe, expect, it } from "vitest";
import { ExtractorError, OpenRouterExtractor, extractorFromEnv } from "../src/index.js";

const req = { documentType: "invoice", fields: FIELD_SPECS.invoice, text: "Invoice Number: INV-1" };

function fakeFetch(status: number, body: unknown, capture?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    if (capture) Object.assign(capture, { url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const ok = (content: unknown, finish = "stop") => ({
  id: "gen-1",
  model: "openai/gpt-4o-mini",
  choices: [{ finish_reason: finish, message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
  usage: { prompt_tokens: 100, completion_tokens: 20 },
});

const fields = [{ field: "invoice_number", found: true, value: "INV-1", evidence: "Invoice Number: INV-1", reason: null }];

describe("OpenRouterExtractor", () => {
  it("sends a strict json_schema request and parses the result", async () => {
    const cap: { url?: string; init?: RequestInit } = {};
    const ex = new OpenRouterExtractor({ apiKey: "k", fetch: fakeFetch(200, ok({ fields }), cap) });
    const res = await ex.extract(req);
    expect(cap.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const sent = JSON.parse(String(cap.init!.body));
    expect(sent.model).toBe("openai/gpt-4o-mini");
    expect(sent.response_format.json_schema.strict).toBe(true);
    expect(sent.response_format.json_schema.schema.properties.fields.items.properties.field.enum).toEqual(
      FIELD_SPECS.invoice.map((f) => f.field),
    );
    expect((cap.init!.headers as Record<string, string>).authorization).toBe("Bearer k");
    expect(res).toMatchObject({ provider: "openrouter", results: fields, inputTokens: 100, outputTokens: 20 });
  });

  it.each([
    [401, { error: { message: "bad key" } }, false],
    [402, { error: { message: "no credits" } }, false],
    [400, { error: { message: "bad request" } }, false],
    [429, { error: { message: "slow down" } }, true],
    [502, "<html>bad gateway</html>", true],
  ])("HTTP %i -> retryable=%s", async (status, body, retryable) => {
    const ex = new OpenRouterExtractor({ apiKey: "k", fetch: fakeFetch(status, body) });
    const err = await ex.extract(req).catch((e) => e);
    expect(err).toBeInstanceOf(ExtractorError);
    expect(err.retryable).toBe(retryable);
    expect(err.prompt).toBeTruthy(); // prompt is kept for the attempt log
  });

  it("treats a 200 with an error object, truncation and bad JSON as retryable; refusals as permanent", async () => {
    const cases: [unknown, boolean][] = [
      [{ error: { code: 502, message: "upstream" } }, true],
      [ok({ fields }, "length"), true],
      [ok("not json"), true],
      [{ choices: [{ finish_reason: "stop", message: { content: null, refusal: "no" } }] }, false],
    ];
    for (const [body, retryable] of cases) {
      const err = await new OpenRouterExtractor({ apiKey: "k", fetch: fakeFetch(200, body) }).extract(req).catch((e) => e);
      expect(err).toBeInstanceOf(ExtractorError);
      expect(err.retryable).toBe(retryable);
    }
  });

  it("network failures are retryable", async () => {
    const boom = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const err = await new OpenRouterExtractor({ apiKey: "k", fetch: boom }).extract(req).catch((e) => e);
    expect(err.retryable).toBe(true);
  });
});

describe("extractorFromEnv", () => {
  it("picks the provider from LLM_PROVIDER or whichever key is set", () => {
    expect(extractorFromEnv({ OPENROUTER_API_KEY: "x" })).toMatchObject({ provider: "openrouter", model: "openai/gpt-4o-mini" });
    expect(extractorFromEnv({ ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "x" }).provider).toBe("anthropic");
    expect(extractorFromEnv({ ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "x", LLM_PROVIDER: "openrouter", LLM_MODEL: "openai/gpt-4.1-mini" })).toMatchObject({
      provider: "openrouter",
      model: "openai/gpt-4.1-mini",
    });
  });

  it("without keys, extraction fails with a clear non-retryable error", async () => {
    const err = await extractorFromEnv({}).extract(req).catch((e) => e);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/OPENROUTER_API_KEY/);
  });
});

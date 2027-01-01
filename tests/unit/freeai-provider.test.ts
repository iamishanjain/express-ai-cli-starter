import { afterEach, expect, it, vi } from "vitest";
import { FreeAIProvider, freeaiDefinition } from "../../src/infrastructure/providers/freeai/freeai-provider.js";
import { geminiDefinition } from "../../src/infrastructure/providers/gemini/gemini-provider.js";
import { runCli } from "../../src/presentation/cli/run.js";
import { createTestEnvironment } from "../helpers/context.js";
import { VALID_SPEC } from "../helpers/fakes.js";

const key = "fixture-free-token";
const input = { description: "A bookstore with books and authors", database: "postgresql" };
const model = "auto/coding:free";
const context = { apiKey: key, model, timeoutMs: 1000 };
const completion = (content: string) => Response.json({ choices: [{ message: { content } }] });
const providers = [geminiDefinition, freeaiDefinition];
afterEach(() => {
  vi.unstubAllGlobals();
});

it("uses the provider picked at first setup for the same project", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: model }] }))
    .mockResolvedValueOnce(completion(JSON.stringify(VALID_SPEC)));
  vi.stubGlobal("fetch", send);
  const env = createTestEnvironment({
    providers,
    env: { GEMINI_MODEL: "unrelated" },
    answers: [true, "freeai", key, "books", input.description, "typescript", input.database, true, false]
  });
  try {
    expect(await runCli([], env.ctx)).toBe(0);
    expect(env.keyring.entries.get("freeai")).toBe(key);
    expect(env.ui.all).not.toContain(key);
    expect(env.ui.all).toContain("Book (books)");
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      "https://www.freeai.com/api/v1/models",
      "https://www.freeai.com/api/v1/chat/completions"
    ]);
    for (const [, init] of send.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
    }
    expect(send.mock.calls[0]?.[1]?.method).toBe("GET");
    const post = send.mock.calls[1]?.[1];
    expect(post?.method).toBe("POST");
    expect(post?.body).not.toContain(key);
    const request = JSON.parse(String(post?.body));
    expect(request.model).toBe(model);
    expect(request).not.toHaveProperty("response_format");
    expect(JSON.parse(request.messages[1].content)).toEqual(input);
  } finally {
    env.cleanup();
  }
});

it("uses an existing environment key after first-run selection without saving it", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(completion(JSON.stringify(VALID_SPEC)));
  vi.stubGlobal("fetch", send);
  const env = createTestEnvironment({
    providers,
    env: { FREEAI_API_KEY: key },
    answers: [true, "freeai", "books", input.description, "typescript", input.database, true, false]
  });
  try {
    expect(await runCli([], env.ctx)).toBe(0);
    expect(env.prompter.asked.join(" ")).not.toContain("API key:");
    expect(env.keyring.entries.size).toBe(0);
    expect(await env.ctx.config.exists()).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    const [url, options] = send.mock.calls[0]!;
    expect(url).toBe("https://www.freeai.com/api/v1/chat/completions");
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer " + key);
  } finally {
    env.cleanup();
  }
});

it("still accepts explicit key replacement through config set when an environment key exists", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ id: model }] }));
  vi.stubGlobal("fetch", send);
  const env = createTestEnvironment({ providers, env: { FREEAI_API_KEY: key }, answers: ["replacement-key"] });
  try {
    expect(await runCli(["config", "set", "--provider", "freeai"], env.ctx)).toBe(0);
    expect(env.keyring.entries.get("freeai")).toBe("replacement-key");
    expect((await env.ctx.credentials.resolve("freeai")).apiKey).toBe(key);
  } finally {
    env.cleanup();
  }
});

it("keeps file storage specific to the provider that opted in", async () => {
  const env = createTestEnvironment({ providers });
  try {
    const { setup, credentials, config } = env.ctx;
    await setup.persist({ providerId: "gemini", apiKey: "initial-gemini-key" });
    await setup.persist({ providerId: "freeai", apiKey: key, backend: "file", model });
    expect(await credentials.resolve("gemini")).toEqual({ source: "keyring", apiKey: "initial-gemini-key" });
    expect(await setup.persist({ providerId: "gemini", apiKey: "replacement-key" })).toBe("keyring");
    expect(env.keyring.entries.get("gemini")).toBe("replacement-key");
    expect(await credentials.resolve("freeai")).toEqual({ source: "file", apiKey: key });
    await config.update({ defaultProvider: "freeai" });
    expect(await runCli(["config", "get", "backend"], env.ctx)).toBe(0);
    expect(env.ui.all).toContain("file");
    expect((await config.get()).providers.freeai?.model).toBe(model);
  } finally {
    env.cleanup();
  }
});

it("keeps legacy Gemini file keys readable without applying that choice to FreeAI", async () => {
  const env = createTestEnvironment({ providers });
  try {
    const { setup, credentials, config } = env.ctx;
    await credentials.save("gemini", "legacy-gemini-key", "file");
    await config.update({ credentialBackend: "file", defaultProvider: "gemini" });
    expect(await setup.persist({ providerId: "freeai", apiKey: key })).toBe("keyring");
    expect(env.keyring.entries.get("freeai")).toBe(key);
    expect(await credentials.resolve("gemini")).toEqual({ source: "file", apiKey: "legacy-gemini-key" });
  } finally {
    env.cleanup();
  }
});

it("keeps Gemini as default and isolates stored and environment keys", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: key }, { status: 401 }));
  vi.stubGlobal("fetch", send);
  const vars = { FREEAI_API_KEY: key, GEMINI_API_KEY: "different-key" };
  const env = createTestEnvironment({ providers, env: vars, debug: true });
  try {
    expect((await env.ctx.settings.resolve()).providerId).toBe("gemini");
    expect(send).not.toHaveBeenCalled();
    expect(await runCli(["config", "validate", "--provider", "freeai"], env.ctx)).toBe(3);
    expect(env.ui.all).not.toContain(key);
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer " + key);
    vars.FREEAI_API_KEY = " ";
    env.keyring.entries.set("gemini", vars.GEMINI_API_KEY);
    await expect(env.ctx.factory.create("freeai")).rejects.toMatchObject({ code: "MISSING_API_KEY" });
  } finally {
    env.cleanup();
  }
});

it.each(["", "malformed", "{}", JSON.stringify({ ...VALID_SPEC, projectSummary: key })])(
  "rejects invalid or credential-bearing proposals",
  async (text) => {
    const provider = new FreeAIProvider(context, async () => completion(text));
    await expect(provider.proposeProjectSpec(input)).rejects.toMatchObject({
      code: "INVALID_AI_RESPONSE",
      message: expect.not.stringContaining(key)
    });
  }
);

it.each([{ finish_reason: "length" }, { finish_reason: "content_filter" }, { refusal: "declined" }])(
  "rejects incomplete or refused replies even with valid content",
  async ({ finish_reason, refusal }) => {
    const message = { content: JSON.stringify(VALID_SPEC), refusal };
    const provider = new FreeAIProvider(context, async () => Response.json({ choices: [{ message, finish_reason }] }));
    await expect(provider.proposeProjectSpec(input)).rejects.toMatchObject({ code: "INVALID_AI_RESPONSE" });
  }
);

it("rejects credential-bearing model IDs and descriptions", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ id: key }] }));
  const provider = new FreeAIProvider(context, send);
  await expect(provider.listModels()).rejects.toMatchObject({ code: "INVALID_AI_RESPONSE" });
  await expect(provider.proposeProjectSpec({ ...input, description: key })).rejects.toMatchObject({
    code: "INVALID_INPUT"
  });
  expect(send).toHaveBeenCalledOnce();
});

it("blocks another FreeAI token in a description or a returned schema", async () => {
  const other = "fai_" + "unregistered-token";
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(completion(JSON.stringify({ ...VALID_SPEC, projectSummary: other })));
  const provider = new FreeAIProvider(context, send);
  await expect(provider.proposeProjectSpec({ ...input, description: "Avoid " + other })).rejects.toMatchObject({
    code: "INVALID_INPUT"
  });
  expect(send).not.toHaveBeenCalled();
  await expect(provider.proposeProjectSpec(input)).rejects.toMatchObject({ code: "INVALID_AI_RESPONSE" });
});

it("allows a model override without requiring JSON mode and still checks the reply", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(completion("{}"));
  const provider = new FreeAIProvider({ ...context, model: "custom" }, send);
  await expect(provider.proposeProjectSpec(input)).rejects.toMatchObject({ code: "INVALID_AI_RESPONSE" });
  expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).not.toHaveProperty("response_format");
});

it.each([
  [401, "INVALID_API_KEY"],
  [403, "ACCESS_DENIED"],
  [404, "UNSUPPORTED_MODEL"],
  [429, "RATE_LIMITED"],
  [503, "PROVIDER_UNAVAILABLE"]
] as const)("maps HTTP %i without forwarding errors", async (status, code) => {
  const response = new Response(key, { status });
  const cancel = vi.spyOn(response.body!, "cancel");
  const provider = new FreeAIProvider(context, async () => response);
  await expect(provider.proposeProjectSpec(input)).rejects.toMatchObject({
    code,
    message: expect.not.stringContaining(key)
  });
  expect(cancel).toHaveBeenCalledOnce();
});

it("reports access denial without prompting for another token or saving an unchecked model", async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => new Response(key, { status: 403 }));
  vi.stubGlobal("fetch", send);
  const env = createTestEnvironment({ providers, answers: [key] });
  try {
    expect(await runCli(["config", "set", "--provider", "freeai"], env.ctx)).toBe(3);
    expect(env.prompter.asked).toHaveLength(1);
    expect(env.ui.all).toContain("ACCESS_DENIED");
    expect(env.ui.all).not.toContain(key);
    expect(env.keyring.entries.size).toBe(0);
    await expect(env.ctx.setup.checkModel("freeai", model, { apiKey: key })).rejects.toMatchObject({
      code: "ACCESS_DENIED"
    });
  } finally {
    env.cleanup();
  }
});

it("distinguishes cancellation, timeout and transport failures without disclosing keys", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new DOMException(key, "TimeoutError"))
    .mockRejectedValueOnce(new Error(key));
  const provider = new FreeAIProvider(context, send);
  await expect(provider.validateCredentials({ signal: AbortSignal.abort() })).rejects.toMatchObject({
    code: "CANCELLED"
  });
  await expect(provider.validateCredentials()).rejects.toMatchObject({ code: "NETWORK_TIMEOUT" });
  await expect(provider.validateCredentials()).rejects.toMatchObject({
    code: "PROVIDER_UNAVAILABLE",
    message: expect.not.stringContaining(key)
  });
});

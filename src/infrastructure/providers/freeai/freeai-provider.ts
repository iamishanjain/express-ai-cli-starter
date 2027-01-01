import { z } from "zod";
import type {
  AIProvider,
  ProjectAnalysisInput,
  ProviderContext,
  ProviderDefinition,
  RequestOptions
} from "../../../domain/ai-provider.js";
import { parseProjectSpec, ProjectSpecSchema } from "../../../domain/project-spec.js";
import { ExpressForgeError } from "../../../shared/errors.js";
import { redact } from "../../../shared/redact.js";

const metadata = {
  id: "freeai",
  displayName: "FreeAI",
  envVar: "FREEAI_API_KEY",
  defaultModel: "auto/coding:free",
  credentialHint: "Create a token in FreeAI Settings → API. Some upstream models may train on your input."
};
const base = "https://www.freeai.com/api/v1";
const models = z.object({ data: z.array(z.object({ id: z.string().regex(/^[!-~]{1,256}$/) })).min(1) });
const completion = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.literal("stop").optional(),
      message: z.object({ content: z.string(), refusal: z.null().optional() })
    })
  )
});
const instructions = [
  "Propose a logical data model for an Express API, without code, SQL or credentials.",
  "Use a primary key named id with type uuid on every entity. Return only JSON matching this schema:",
  JSON.stringify(z.toJSONSchema(ProjectSpecSchema, { io: "input" }))
].join("\n");

function invalidReply() {
  return new ExpressForgeError("INVALID_AI_RESPONSE", "FreeAI returned an invalid response.");
}

export class FreeAIProvider implements AIProvider {
  readonly metadata = metadata;

  constructor(
    private readonly context: ProviderContext,
    private readonly send: typeof fetch = fetch
  ) {
    if (!context.apiKey || /\s/.test(context.apiKey))
      throw new ExpressForgeError("INVALID_API_KEY", "Check your FreeAI token.");
  }

  async validateCredentials(options?: RequestOptions) {
    await this.listModels(options);
  }

  async listModels(options?: RequestOptions) {
    const result = models.safeParse(await this.request(options));
    if (!result.success || result.data.data.some(({ id }) => this.containsSecret(id))) throw invalidReply();
    return result.data.data;
  }

  async proposeProjectSpec(input: ProjectAnalysisInput, options?: RequestOptions) {
    const body = JSON.stringify({
      model: this.context.model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: JSON.stringify({ database: input.database, description: input.description }) }
      ]
    });
    if (this.containsSecret(body)) throw new ExpressForgeError("INVALID_INPUT", "Remove credentials from the request.");
    const reply = completion.safeParse(await this.request(options, body));
    const text = reply.data?.choices[0]?.message.content;
    if (!text) throw invalidReply();
    try {
      const spec = parseProjectSpec(JSON.parse(text));
      if (this.containsSecret(JSON.stringify(spec))) throw invalidReply();
      return spec;
    } catch {
      // Neither JSON parser errors nor invalid model output should reach CLI diagnostics.
      throw invalidReply();
    }
  }

  private containsSecret(value: string) {
    return value.includes(this.context.apiKey) || redact(value) !== value;
  }

  private async request(options?: RequestOptions, body?: string): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.context.timeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await this.send(base + (body ? "/chat/completions" : "/models"), {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${this.context.apiKey}`, "Content-Type": "application/json" },
        redirect: "error",
        signal,
        body
      });
      if (response.ok) return await response.json();
      // The upstream body can contain request details. Release it without reading it.
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (options?.signal?.aborted) throw new ExpressForgeError("CANCELLED", "The request was cancelled.");
      if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new ExpressForgeError("NETWORK_TIMEOUT", "FreeAI did not respond in time.");
      }
      if (error instanceof SyntaxError) throw invalidReply();
      throw new ExpressForgeError("PROVIDER_UNAVAILABLE", "Could not reach FreeAI.");
    }
    if (response.status === 401) throw new ExpressForgeError("INVALID_API_KEY", "Check your FreeAI token.");
    if (response.status === 403)
      throw new ExpressForgeError("ACCESS_DENIED", "FreeAI denied access. Check your token permissions.");
    if (response.status === 429) throw new ExpressForgeError("RATE_LIMITED", "FreeAI rate limit reached.");
    if (body && response.status === 404) throw new ExpressForgeError("UNSUPPORTED_MODEL", "FreeAI model unavailable.");
    throw new ExpressForgeError("PROVIDER_UNAVAILABLE", "FreeAI could not complete the request.");
  }
}

export const freeaiDefinition: ProviderDefinition = { metadata, create: (context) => new FreeAIProvider(context) };

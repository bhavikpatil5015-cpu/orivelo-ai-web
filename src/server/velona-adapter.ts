import type { ModelOption } from "../lib/models.ts";
import type { Turn, ToolDefinition, ToolCallRecord } from "./intelligence.ts";

export const VELONA_PREFIX = "velona:";
export const VELONA_AUTO = "velona:auto";
const ROOT = "https://velona.in";
const MAX_OUTPUT = 2048;
const MAX_CATALOG = 2000;
type Fetcher = typeof fetch;
type Config = { key: string; dailyPaise: number; keyCapPaise: number; inrPerUsdCeiling: number };
export type PaidModel = ModelOption & { inputPaisePerMillion: number; outputPaisePerMillion: number; remoteId: string };
export type InferenceResult = {
  text: string; input: number | null; output: number | null;
  estimatedInput: number; estimatedOutput: number; toolCalls?: ToolCallRecord[];
};
export interface InferenceProvider {
  discover(signal: AbortSignal): Promise<PaidModel[]>;
  complete(model: PaidModel, messages: Turn[], signal: AbortSignal, delta: (s: string) => void,
    options?: { tools?: ToolDefinition[]; toolChoice?: "auto" | "none"; structured?: boolean; actionTurn?: boolean }): Promise<InferenceResult>;
}
export class ProviderUnavailable extends Error {}
export function velonaConfig(env: Record<string, string | undefined> = process.env): Config | null {
  if (env.ORIVELO_VELONA_ENABLED !== "1") return null;
  const key = env.VELONA_API_KEY?.trim();
  const dailyPaise = Number(env.ORIVELO_VELONA_DAILY_BUDGET_PAISE);
  const keyCapPaise = Number(env.ORIVELO_VELONA_KEY_CAP_PAISE);
  const inrPerUsdCeiling = Number(env.ORIVELO_VELONA_INR_PER_USD_CEILING);
  if (!key || !Number.isSafeInteger(dailyPaise) || dailyPaise <= 0 ||
      !Number.isSafeInteger(keyCapPaise) || keyCapPaise <= 0 || dailyPaise > keyCapPaise ||
      !Number.isFinite(inrPerUsdCeiling) || inrPerUsdCeiling <= 0) return null;
  return { key, dailyPaise, keyCapPaise, inrPerUsdCeiling };
}
function obj(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {};
}
function rate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
export function parseVelonaCatalog(payload: unknown, fx: number): PaidModel[] {
  const rows = obj(obj(payload).data).models;
  if (!Array.isArray(rows) || !Number.isFinite(fx) || fx <= 0) return [];
  const seen = new Set<string>();
  return rows.slice(0, MAX_CATALOG).flatMap((entry): PaidModel[] => {
    const m = obj(entry), p = obj(m.pricing);
    const id = m.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{1,110}$/.test(id) ||
        id.endsWith(":batch") || id === "auto" || seen.has(id) || m.type !== "text" ||
        p.price_unit !== "1m_tokens") return [];
    const input = rate(p.input_per_1m_usd), output = rate(p.output_per_1m_usd);
    if (input === null || output === null || !Number.isSafeInteger(m.context_window) || Number(m.context_window) < 4096) return [];
    // Provider returns USD rates in the documented JSON. Use an operator-approved conservative
    // INR/USD ceiling; include the largest published cache rate, never assume discounted tokens.
    const extras = [p.cached_input_per_1m_usd, p.cache_write_per_1m_usd];
    if (extras.some(v => v !== undefined && rate(v) === null)) return [];
    const inPaise = Math.ceil(Math.max(input, ...extras.map(v => rate(v) ?? 0)) * fx * 100);
    const outPaise = Math.ceil(output * fx * 100);
    if (!Number.isSafeInteger(inPaise) || !Number.isSafeInteger(outPaise)) return [];
    const caps = new Set(Array.isArray(m.capabilities) ? m.capabilities.filter(x => typeof x === "string") : []);
    if (!caps.has("streaming") || !caps.has("text")) return [];
    seen.add(id);
    const tools = caps.has("tools") || caps.has("tool_calling") || caps.has("function_calling");
    const reasoning = caps.has("reasoning");
    const label = typeof m.name === "string" ? m.name.slice(0,100) : id;
    return [{ id: VELONA_PREFIX + id, remoteId: id, provider: "velona", label, shortLabel: label,
      free: false, status: "available", contextLimit: Number(m.context_window),
      category: reasoning ? "reasoning" : tools ? "tools" : "general",
      description: "Velona prepaid text inference (INR budget required)",
      capabilities: { coding: caps.has("coding"), reasoning, vision: false, tools,
        structuredOutputs: caps.has("structured_outputs"), inputModalities: ["text"], outputModalities: ["text"] },
      pricing: { promptPerMillion: inPaise / 100, completionPerMillion: outPaise / 100, isFree: false },
      inputPaisePerMillion: inPaise, outputPaisePerMillion: outPaise }];
  });
}
export function reserveEstimate(model: PaidModel, messages: unknown, tools: unknown, maxTokens = MAX_OUTPUT) {
  // UTF-8 bytes + protocol overhead deliberately overestimates normal text tokenization.
  // This is a local conservative reservation, not a guaranteed provider invoice.
  const estimatedInput = new TextEncoder().encode(JSON.stringify({ messages, tools })).length + 1024;
  if (estimatedInput + maxTokens > model.contextLimit) throw new ProviderUnavailable("Model context budget exceeded.");
  const paise = Math.max(1, Math.ceil((estimatedInput * model.inputPaisePerMillion + maxTokens * model.outputPaisePerMillion) / 1e6));
  if (!Number.isSafeInteger(paise)) throw new ProviderUnavailable("Unknown cost.");
  return { paise, estimatedInput, estimatedOutput: maxTokens };
}
export type VelonaReservationOutcome = boolean | { ok: boolean; ledgerId?: string; reason?: string };
export type VelonaSettlementFn = (params: {
  ledgerId: string;
  nextState: "confirmed" | "released" | "estimated";
  actualPaise?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  source: "provider" | "estimated";
}) => Promise<boolean>;

export class VelonaAdapter implements InferenceProvider {
  private readonly config: Config;
  private readonly reserve: (
    paise: number,
    dailyCap: number,
    meta?: { modelId: string; estimatedInput: number; estimatedOutput: number },
  ) => Promise<VelonaReservationOutcome>;
  private readonly transport: Fetcher;
  private readonly settle?: VelonaSettlementFn;
  constructor(
    config: Config,
    reserve: (
      paise: number,
      dailyCap: number,
      meta?: { modelId: string; estimatedInput: number; estimatedOutput: number },
    ) => Promise<VelonaReservationOutcome>,
    transport: Fetcher = fetch,
    settle?: VelonaSettlementFn,
  ) {
    this.config = config; this.reserve = reserve; this.transport = transport; this.settle = settle;
  }
  private async request(path: string, signal: AbortSignal, payload?: unknown) {
    // Fixed HTTPS origin, no redirects or caller-supplied headers.
    return this.transport(ROOT + path, { method: payload === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + this.config.key, ...(payload === undefined ? {} : {"Content-Type":"application/json"}) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      redirect: "error", cache: "no-store", signal });
  }
  async discover(signal: AbortSignal) {
    const response = await this.request("/gateway/v1/models", AbortSignal.any([signal, AbortSignal.timeout(12000)]));
    if (!response.ok) throw new ProviderUnavailable("Velona catalog unavailable.");
    return parseVelonaCatalog(await response.json(), this.config.inrPerUsdCeiling);
  }
  async complete(model: PaidModel, messages: Turn[], signal: AbortSignal, delta: (s: string) => void,
    options?: { tools?: ToolDefinition[]; toolChoice?: "auto" | "none"; structured?: boolean; actionTurn?: boolean }): Promise<InferenceResult> {
    if (options?.tools?.length && !model.capabilities.tools) throw new ProviderUnavailable("Tool calling unavailable.");
    if (options?.structured && !model.capabilities.structuredOutputs) throw new ProviderUnavailable("Structured output unavailable.");
    const aliases = new Map<string,string>();
    const tools = options?.tools?.map((tool, i) => {
      const name = "orivelo_tool_" + i;
      aliases.set(name, tool.function.name);
      return { ...tool, function: { ...tool.function, name } };
    });
    const estimate = reserveEstimate(model, messages, tools);
    signal.throwIfAborted();
    if (estimate.paise > this.config.dailyPaise)
      throw new ProviderUnavailable("Velona daily budget unavailable or exhausted.");
    const reservedRaw = await this.reserve(estimate.paise, this.config.dailyPaise, {
      modelId: model.id,
      estimatedInput: estimate.estimatedInput,
      estimatedOutput: estimate.estimatedOutput,
    });
    const reservedOk = typeof reservedRaw === "boolean" ? reservedRaw : reservedRaw.ok === true;
    const ledgerId = typeof reservedRaw === "object" && reservedRaw ? reservedRaw.ledgerId : undefined;
    if (!reservedOk)
      throw new ProviderUnavailable("Paid inference budget unavailable, disabled, or exhausted.");
    if (signal.aborted) {
      if (ledgerId && this.settle) {
        await this.settle({ ledgerId, nextState: "released", actualPaise: 0, source: "estimated" }).catch(() => {});
      }
      signal.throwIfAborted();
    }
    // No automatic charged retries; ambiguous failures retain the reservation.
    const response = await this.request("/v1/chat/completions", signal, {
      model: model.remoteId, messages, stream: true, max_tokens: MAX_OUTPUT,
      stream_options: { include_usage: true },
      ...(options?.structured ? { response_format: { type: "json_object" } } : {}),
      ...(tools?.length ? { tools, tool_choice: options?.toolChoice ?? "auto" } : {}),
    });
    if (!response.ok) {
      if ([401,402,403,404,422,429].includes(response.status)) {
        // Explicit pre-inference rejection from provider: safe to release ledger reservation.
        if (ledgerId && this.settle) {
          await this.settle({ ledgerId, nextState: "released", actualPaise: 0, source: "provider" }).catch(() => {});
        }
        throw new ProviderUnavailable("Velona request rejected (" + response.status + ").");
      }
      throw new Error("Velona inference failed; no automatic paid retry.");
    }
    if (!response.body) throw new Error("Velona response missing stream.");
    const reader = response.body.getReader(), decoder = new TextDecoder();
    const calls = new Map<number, {id:string; name:string; args:string}>();
    let buffer = "", text = "", input: number | null = null, output: number | null = null, done = false, finish: string | null = null;
    function line(raw: string) {
      if (!raw.startsWith("data:")) return;
      const data = raw.slice(5).trim();
      if (!data) return;
      if (data === "[DONE]") { done = true; return; }
      const chunk = obj(JSON.parse(data));
      if (chunk.error) throw new Error("Velona stream error.");
      const usage = obj(chunk.usage);
      if (Number.isSafeInteger(usage.prompt_tokens) && Number(usage.prompt_tokens) >= 0) input = Number(usage.prompt_tokens);
      if (Number.isSafeInteger(usage.completion_tokens) && Number(usage.completion_tokens) >= 0) output = Number(usage.completion_tokens);
      const choice = obj(Array.isArray(chunk.choices) ? chunk.choices[0] : null), d = obj(choice.delta);
      if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
      if (typeof d.content === "string") {
        text += d.content;
        if (text.length > 100000) throw new Error("Velona output too large.");
        if (!options?.actionTurn) delta(d.content);
      }
      if (Array.isArray(d.tool_calls)) for (const item of d.tool_calls) {
        const tc = obj(item), fn = obj(tc.function), index = Number(tc.index);
        if (!Number.isInteger(index) || index < 0 || index >= 16) throw new Error("Invalid tool call index.");
        const current = calls.get(index) ?? {id:"",name:"",args:""};
        if (typeof tc.id === "string") current.id += tc.id;
        if (typeof fn.name === "string") current.name += fn.name;
        if (typeof fn.arguments === "string") current.args += fn.arguments;
        if (current.args.length > 64000 || current.name.length > 100 || current.id.length > 256) throw new Error("Oversized tool call.");
        calls.set(index,current);
      }
    }
    try {
      while (!done) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) { buffer += decoder.decode(); if (buffer) line(buffer); break; }
        buffer += decoder.decode(chunk.value, {stream:true});
        if (buffer.length > 256000) throw new Error("Oversized Velona stream frame.");
        const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
        for (const l of lines) { line(l.trimEnd()); if (done) break; }
      }
      if (!done) throw new Error("Velona stream interrupted.");
      if (calls.size && finish !== "tool_calls") throw new Error("Velona tool calls did not finish safely.");
      if (!calls.size && finish !== "stop") throw new Error("Velona response incomplete or filtered.");
      const toolCalls: ToolCallRecord[] = [...calls.entries()].sort((a,b)=>a[0]-b[0]).map(([i,c])=>{
        const name = aliases.get(c.name);
        if (!name) throw new Error("Unregistered tool requested.");
        const args: unknown = JSON.parse(c.args || "{}");
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments.");
        return {id:c.id || "call_"+i,type:"function",function:{name,arguments:JSON.stringify(args)}};
      });
      if (ledgerId && this.settle) {
        const hasAuthoritativeUsage = input !== null && output !== null;
        const actualPaise = hasAuthoritativeUsage
          ? Math.max(1, Math.ceil((input! * model.inputPaisePerMillion + output! * model.outputPaisePerMillion) / 1e6))
          : estimate.paise;
        await this.settle({
          ledgerId,
          nextState: hasAuthoritativeUsage ? "confirmed" : "estimated",
          actualPaise,
          inputTokens: input,
          outputTokens: output,
          source: hasAuthoritativeUsage ? "provider" : "estimated",
        }).catch(() => {});
      }
      return { text, input, output, estimatedInput: estimate.estimatedInput,
        estimatedOutput: estimate.estimatedOutput, ...(toolCalls.length ? {toolCalls} : {}) };
    } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
  }
}

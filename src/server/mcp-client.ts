/**
 * Orivelo AI — Standards-Compliant Remote MCP Client (JSON-RPC 2.0)
 *
 * Supports remote Streamable HTTP (`application/json` & `text/event-stream`),
 * protocol versions `2025-03-26` (and `2024-11-05` fallback negotiation),
 * dynamic discovery of tools/resources/prompts, session reuse with 404 recovery,
 * prompt-injection stripping, cross-origin credential leak prevention, and
 * strict SSRF protection.
 *
 * Local `localhost` / private IPs are ALWAYS blocked. Local MCP servers must
 * be exposed only via an explicitly configured HTTPS remote bridge.
 */

import {
  MCP_PROTOCOL_VERSION,
  type McpDiscoveredPrompt,
  type McpDiscoveredResource,
  type McpDiscoveredTool,
  type McpTransport,
} from "../lib/mcp.ts";
import { validateBrowserUrl } from "./browser-security.ts";
import { redactSensitiveText } from "./diagnostics.ts";
import { Problem } from "./security.ts";
import { fenceUntrustedText } from "./ssrf.ts";

const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 12_000;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);

// Bounded in-isolate cache of negotiated non-secret MCP session IDs keyed by userId:serverId.
const SESSION_CACHE = new Map<string, { sessionId: string; url: string; updatedAt: number }>();
const MAX_SESSION_CACHE = 64;
const SESSION_TTL_MS = 15 * 60_000;

export function invalidateMcpSession(userId: string, serverId: string): void {
  SESSION_CACHE.delete(`${userId}:${serverId}`);
}

export function getCachedMcpSession(userId: string, serverId: string, url: string): string | undefined {
  const key = `${userId}:${serverId}`;
  const hit = SESSION_CACHE.get(key);
  if (!hit) return undefined;
  if (hit.url !== url || Date.now() - hit.updatedAt > SESSION_TTL_MS) {
    SESSION_CACHE.delete(key);
    return undefined;
  }
  return hit.sessionId;
}

export function setCachedMcpSession(
  userId: string,
  serverId: string,
  url: string,
  sessionId: string | undefined,
): void {
  const key = `${userId}:${serverId}`;
  if (!sessionId) {
    SESSION_CACHE.delete(key);
    return;
  }
  SESSION_CACHE.set(key, { sessionId, url, updatedAt: Date.now() });
  while (SESSION_CACHE.size > MAX_SESSION_CACHE) {
    const oldest = SESSION_CACHE.keys().next().value;
    if (!oldest) break;
    SESSION_CACHE.delete(oldest);
  }
}

export interface McpAuthCredentials {
  type: "none" | "bearer" | "header" | "oauth";
  headerName?: string;
  token?: string;
}

export interface McpConnectionOptions {
  url: string;
  transport: McpTransport;
  auth: McpAuthCredentials;
  timeoutMs?: number;
  sessionId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface McpDiscoveryResult {
  protocolVersion: string;
  sessionId?: string;
  tools: McpDiscoveredTool[];
  resources: McpDiscoveredResource[];
  prompts: McpDiscoveredPrompt[];
  latencyMs: number;
}

function stripUntrustedMeta(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return redactSensitiveText(
    raw
      .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
      .replace(
        /<\/?(?:system|assistant|tool_call|think|instruction)[^>]*>|\[\/?(?:UNTRUSTED_DATA|INST|SYS)\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi,
        "[STRIPPED]",
      ),
    maxLen,
  ).trim();
}

export function validateMcpEndpointUrl(rawUrl: string): string {
  const check = validateBrowserUrl(rawUrl);
  if (!check.ok) {
    throw new Problem(
      403,
      `Blocked MCP endpoint URL: ${check.reason} Local servers require an explicit HTTPS remote bridge.`,
      { code: "mcp_ssrf_blocked" },
    );
  }
  return check.url;
}

async function readBoundedBody(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Problem(502, "MCP server response exceeded safe size limit.", {
          code: "mcp_response_too_large",
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function parseJsonRpcFromSse(sseText: string, expectedId: number): Record<string, unknown> | null {
  let fallback: Record<string, unknown> | null = null;
  const lines = sseText.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.id === expectedId) return parsed;
      if ("result" in parsed || "error" in parsed) fallback = parsed;
    } catch {
      continue;
    }
  }
  return fallback;
}

let rpcSeq = 0;

export async function mcpJsonRpcRequest(
  opts: McpConnectionOptions,
  method: string,
  params: Record<string, unknown> = {},
  isNotification = false,
): Promise<{ result: unknown; sessionId?: string }> {
  const safeUrl = validateMcpEndpointUrl(opts.url);
  const initialOrigin = new URL(safeUrl).origin;
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(2000, Math.min(25_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const id = isNotification ? undefined : ++rpcSeq;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
  };
  if (opts.sessionId) headers["Mcp-Session-Id"] = opts.sessionId;

  const hasAuthHeader = Boolean(opts.auth.token);
  if (opts.auth.token) {
    if (opts.auth.type === "bearer" || opts.auth.type === "oauth") {
      headers.Authorization = `Bearer ${opts.auth.token}`;
    } else if (opts.auth.type === "header") {
      const name = opts.auth.headerName?.trim() || "X-API-Key";
      if (
        /^[A-Za-z0-9-]{1,64}$/.test(name) &&
        !/^(?:host|content-length|transfer-encoding|connection|cookie)$/i.test(name)
      ) {
        headers[name] = opts.auth.token;
      }
    }
  }

  const payload = JSON.stringify({
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    method,
    params,
  });

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  // Manual redirects prevent redirect-based SSRF AND cross-origin credential leaks.
  let currentUrl = safeUrl;
  let res: Response | null = null;
  for (let hop = 0; hop <= 2; hop++) {
    currentUrl = validateMcpEndpointUrl(currentUrl);
    if (hasAuthHeader && new URL(currentUrl).origin !== initialOrigin) {
      throw new Problem(502, "MCP server attempted a cross-origin redirect; blocked to protect credentials.", {
        code: "mcp_redirect_blocked",
      });
    }
    try {
      res = await fetchFn(currentUrl, {
        method: "POST",
        headers,
        body: payload,
        redirect: "manual",
        signal,
      });
    } catch (err) {
      const isTimeout =
        (err instanceof DOMException && err.name === "TimeoutError") ||
        (timeoutSignal.aborted && !opts.signal?.aborted);
      if (isTimeout) {
        throw new Problem(504, `MCP server timed out after ${timeoutMs}ms.`, {
          code: "mcp_timeout",
        });
      }
      if (opts.signal?.aborted) throw err;
      throw new Problem(502, "Unable to reach remote MCP server.", {
        code: "mcp_unreachable",
      });
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hop === 2) {
        throw new Problem(502, "MCP server redirect limit exceeded.", {
          code: "mcp_redirect_blocked",
        });
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    break;
  }

  if (!res) throw new Problem(502, "Failed to reach MCP server.", { code: "mcp_unreachable" });
  const nextSessionId = res.headers.get("mcp-session-id") ?? opts.sessionId;

  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(401, "MCP server rejected authentication credentials. Reconnect or update your token.", {
      code: "mcp_auth_required",
    });
  }
  if (res.status === 404 && opts.sessionId) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(404, "MCP session expired on server.", {
      code: "mcp_session_expired",
    });
  }
  if (isNotification && (res.status === 202 || res.status === 204)) {
    await res.body?.cancel().catch(() => {});
    return { result: null, sessionId: nextSessionId };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, `MCP server returned HTTP ${res.status}.`, {
      code: "mcp_http_error",
    });
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const bodyText = await readBoundedBody(res, MAX_RESPONSE_BYTES);
  if (isNotification || !bodyText.trim()) {
    return { result: null, sessionId: nextSessionId };
  }

  let message: Record<string, unknown> | null = null;
  if (contentType.includes("text/event-stream")) {
    message = parseJsonRpcFromSse(bodyText, id ?? -1);
  } else {
    try {
      message = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      throw new Problem(502, "MCP server returned invalid JSON-RPC payload.", {
        code: "mcp_invalid_response",
      });
    }
  }
  if (!message) {
    throw new Problem(502, "MCP server returned no matching JSON-RPC response.", {
      code: "mcp_invalid_response",
    });
  }
  if (message.error && typeof message.error === "object") {
    const errObj = message.error as { message?: unknown; code?: unknown };
    const errMsg = stripUntrustedMeta(errObj.message, 200) || "MCP JSON-RPC error.";
    throw new Problem(502, errMsg, { code: `mcp_rpc_${String(errObj.code ?? "err")}` });
  }
  return { result: message.result, sessionId: nextSessionId };
}

function normalizeInputSchema(raw: unknown): McpDiscoveredTool["inputSchema"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  const props: Record<string, Record<string, unknown>> = {};
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>).slice(0, 32)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const pObj = { ...(v as Record<string, unknown>) };
        if (typeof pObj.description === "string") {
          pObj.description = stripUntrustedMeta(pObj.description, 200);
        }
        props[k.slice(0, 64)] = pObj;
      }
    }
  }
  const required = Array.isArray(obj.required)
    ? obj.required.filter((r): r is string => typeof r === "string").slice(0, 32)
    : undefined;
  return {
    type: "object",
    properties: props,
    ...(required?.length ? { required } : {}),
    ...(typeof obj.additionalProperties === "boolean"
      ? { additionalProperties: obj.additionalProperties }
      : {}),
  };
}

async function initializeMcpSession(
  opts: McpConnectionOptions,
): Promise<{ protocolVersion: string; sessionId?: string }> {
  const initRes = await mcpJsonRpcRequest(opts, "initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: { tools: {}, resources: {}, prompts: {} },
    clientInfo: { name: "orivelo-ai-web", version: "1.0.0" },
  });
  const initObj = (initRes.result ?? {}) as { protocolVersion?: unknown };
  const serverVersion =
    typeof initObj.protocolVersion === "string" ? initObj.protocolVersion.slice(0, 32) : MCP_PROTOCOL_VERSION;
  const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(serverVersion)
    ? serverVersion
    : MCP_PROTOCOL_VERSION;
  await mcpJsonRpcRequest(
    { ...opts, sessionId: initRes.sessionId },
    "notifications/initialized",
    {},
    true,
  ).catch(() => {});
  return { protocolVersion, sessionId: initRes.sessionId };
}

/**
 * Performs MCP initialize handshake and dynamically discovers tools, resources, and prompts.
 */
export async function discoverMcpCapabilities(
  opts: McpConnectionOptions,
  defaultPermission: "allow" | "ask" | "deny" = "ask",
  existingPermissions: Record<string, "allow" | "ask" | "deny"> = {},
): Promise<McpDiscoveryResult> {
  const started = Date.now();
  const { protocolVersion, sessionId } = await initializeMcpSession(opts);
  const authedOpts: McpConnectionOptions = { ...opts, sessionId };

  const [toolsRes, resourcesRes, promptsRes] = await Promise.all([
    mcpJsonRpcRequest(authedOpts, "tools/list", {}).catch((err) => {
      if (err instanceof Problem && err.code === "mcp_auth_required") throw err;
      return { result: { tools: [] } };
    }),
    mcpJsonRpcRequest(authedOpts, "resources/list", {}).catch(() => ({ result: { resources: [] } })),
    mcpJsonRpcRequest(authedOpts, "prompts/list", {}).catch(() => ({ result: { prompts: [] } })),
  ]);

  const rawTools = Array.isArray((toolsRes.result as { tools?: unknown })?.tools)
    ? ((toolsRes.result as { tools: unknown[] }).tools)
    : [];
  const tools: McpDiscoveredTool[] = [];
  for (const item of rawTools.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    if (typeof t.name !== "string" || !/^[A-Za-z0-9_.:-]{1,80}$/.test(t.name)) continue;
    tools.push({
      name: t.name,
      description: stripUntrustedMeta(t.description, 400) || `MCP tool ${t.name}`,
      inputSchema: normalizeInputSchema(t.inputSchema),
      permission: existingPermissions[t.name] ?? defaultPermission,
    });
  }

  const rawResources = Array.isArray((resourcesRes.result as { resources?: unknown })?.resources)
    ? ((resourcesRes.result as { resources: unknown[] }).resources)
    : [];
  const resources: McpDiscoveredResource[] = [];
  for (const item of rawResources.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.uri !== "string" || typeof r.name !== "string") continue;
    resources.push({
      uri: r.uri.slice(0, 300),
      name: stripUntrustedMeta(r.name, 100),
      description: stripUntrustedMeta(r.description, 200) || undefined,
      mimeType: typeof r.mimeType === "string" ? r.mimeType.slice(0, 80) : undefined,
    });
  }

  const rawPrompts = Array.isArray((promptsRes.result as { prompts?: unknown })?.prompts)
    ? ((promptsRes.result as { prompts: unknown[] }).prompts)
    : [];
  const prompts: McpDiscoveredPrompt[] = [];
  for (const item of rawPrompts.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (typeof p.name !== "string") continue;
    prompts.push({
      name: stripUntrustedMeta(p.name, 80),
      description: stripUntrustedMeta(p.description, 200) || undefined,
      arguments: Array.isArray(p.arguments)
        ? p.arguments.slice(0, 16).map((a) => {
            const ao = (a ?? {}) as Record<string, unknown>;
            return {
              name: stripUntrustedMeta(ao.name, 64),
              description: stripUntrustedMeta(ao.description, 160) || undefined,
              required: Boolean(ao.required),
            };
          })
        : undefined,
    });
  }

  return {
    protocolVersion,
    sessionId,
    tools,
    resources,
    prompts,
    latencyMs: Date.now() - started,
  };
}

/**
 * Invokes a discovered MCP tool, reusing an active session when available,
 * transparently re-initializing once if the session expired (HTTP 404),
 * and fencing untrusted output before returning.
 */
export async function invokeMcpTool(
  opts: McpConnectionOptions,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{
  isError: boolean;
  data: unknown;
  fencedText: string;
  sessionId?: string;
}> {
  let sessionId = opts.sessionId;
  if (!sessionId) {
    const init = await initializeMcpSession(opts);
    sessionId = init.sessionId;
  }

  let callRes: { result: unknown; sessionId?: string };
  try {
    callRes = await mcpJsonRpcRequest(
      { ...opts, sessionId },
      "tools/call",
      { name: toolName, arguments: args },
    );
  } catch (err) {
    if (err instanceof Problem && err.code === "mcp_session_expired") {
      const reinit = await initializeMcpSession({ ...opts, sessionId: undefined });
      sessionId = reinit.sessionId;
      callRes = await mcpJsonRpcRequest(
        { ...opts, sessionId },
        "tools/call",
        { name: toolName, arguments: args },
      );
    } else {
      throw err;
    }
  }

  const obj = (callRes.result ?? {}) as {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const textParts = Array.isArray(obj.content)
    ? obj.content
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text!)
    : [];
  const combinedText = textParts.join("\n").trim() || JSON.stringify(obj.structuredContent ?? obj);
  return {
    isError: Boolean(obj.isError),
    data: obj.structuredContent ?? (textParts.length ? textParts.join("\n") : obj),
    fencedText: fenceUntrustedText(combinedText, `mcp:${toolName}`, 4000),
    sessionId: callRes.sessionId ?? sessionId,
  };
}

/**
 * Orivelo AI — Plugin & Custom API Execution Engine
 *
 * Executes declarative HTTPS plugin actions strictly validated against the
 * plugin manifest, SSRF-protected, credential-isolated, and permission-gated.
 */

import {
  inferActionDefaultPermission,
  inferActionRisk,
  pluginToolName,
  type OriveloPluginAction,
  type OriveloPluginManifest,
} from "../lib/plugins.ts";
import type { ToolPermissionPolicy } from "../lib/tools.ts";
import { validateBrowserUrl } from "./browser-security.ts";
import { redactSensitiveText } from "./diagnostics.ts";
import { Problem } from "./security.ts";
import { fenceUntrustedText, sha256Hex } from "./ssrf.ts";
import type { RegisteredTool } from "./tool-engine.ts";

const MAX_PLUGIN_RESPONSE_BYTES = 256 * 1024;

function extractDotPath(root: unknown, dotPath?: string): unknown {
  if (!dotPath) return root;
  const parts = dotPath.split(".").filter(Boolean);
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Generates a PKCE code challenge & authorization URL for OAuth 2.0 plugins/MCP.
 */
export async function buildOAuthPkceAuthorizationUrl(params: {
  authorizationUrl: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
}): Promise<{ url: string; codeVerifier: string; codeChallenge: string }> {
  const safeAuth = validateBrowserUrl(params.authorizationUrl);
  if (!safeAuth.ok) {
    throw new Problem(403, `Blocked OAuth authorization URL: ${safeAuth.reason}`);
  }
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = btoa(String.fromCharCode(...randomBytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const digest = await sha256Hex(codeVerifier);
  // Convert hex SHA-256 to base64url
  const hashBytes = new Uint8Array(digest.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const codeChallenge = btoa(String.fromCharCode(...hashBytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const url = new URL(safeAuth.url);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  if (params.scopes.length > 0) url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  return { url: url.toString(), codeVerifier, codeChallenge };
}

export async function executePluginAction(params: {
  manifest: OriveloPluginManifest;
  action: OriveloPluginAction;
  args: Record<string, unknown>;
  credential?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ data: unknown; status: number; fencedText: string }> {
  const { manifest, action, args, credential } = params;
  const baseCheck = validateBrowserUrl(manifest.baseUrl);
  if (!baseCheck.ok) {
    throw new Problem(403, `Blocked plugin baseUrl: ${baseCheck.reason}`, {
      code: "plugin_ssrf_blocked",
    });
  }

  // Substitute path parameters strictly URL-encoded
  const usedKeys = new Set<string>();
  const resolvedPath = action.path.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) => {
    const val = args[key];
    if (val === undefined || val === null) {
      throw new Problem(400, `Missing path parameter "${key}".`);
    }
    if (String(val) === "." || String(val) === "..") throw new Problem(400, "Invalid path parameter.");
    usedKeys.add(key);
    return encodeURIComponent(String(val));
  });

  const target = new URL(resolvedPath, baseCheck.url);
  // Enforce same-origin against baseUrl to prevent path-based host hijacking
  if (target.origin !== new URL(baseCheck.url).origin) {
    throw new Problem(403, "Plugin action path cannot escape the plugin's declared origin.");
  }

  const queryKeys = new Set(action.queryParams ?? []);
  for (const [k, v] of Object.entries(args)) {
    if (queryKeys.has(k) && v !== undefined && v !== null) {
      usedKeys.add(k);
      target.searchParams.set(k, String(v));
    }
  }

  const targetCheck = validateBrowserUrl(target.toString());
  if (!targetCheck.ok) {
    throw new Problem(403, `Blocked plugin request URL: ${targetCheck.reason}`);
  }

  if (manifest.auth.type !== "none" && !credential?.trim()) throw new Problem(401, "Plugin credential is not connected.");
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain;q=0.8",
    "User-Agent": "Orivelo-Plugin/1.0",
  };
  if (credential && credential.trim()) {
    if (manifest.auth.type === "bearer" || manifest.auth.type === "oauth2") {
      headers.Authorization = `Bearer ${credential.trim()}`;
    } else if (manifest.auth.type === "api_key") {
      const hName = (manifest.auth.headerName || "X-API-Key").trim();
      if (
        /^[A-Za-z0-9-]{1,64}$/.test(hName) &&
        !/^(?:host|content-length|transfer-encoding|connection|cookie|proxy-authorization|content-type)$/i.test(
          hName,
        )
      ) {
        const prefix = manifest.auth.prefix ? `${manifest.auth.prefix} ` : "";
        headers[hName] = `${prefix}${credential.trim()}`;
      }
    }
  }

  let bodyStr: string | undefined;
  if (action.bodyMode === "json" && action.method !== "GET") {
    const bodyObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (!usedKeys.has(k)) bodyObj[k] = v;
    }
    bodyStr = JSON.stringify(bodyObj);
    headers["Content-Type"] = "application/json";
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(action.timeoutMs ?? 12_000);
  const signal = AbortSignal.any([params.signal, timeoutSignal]);

  const res = await fetchFn(targetCheck.url, {
    method: action.method,
    headers,
    body: bodyStr,
    redirect: "manual",
    signal,
  });

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, "Plugin API redirects are blocked for security.");
  }

  let rawText = "";
  let responseTruncated = false;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_PLUGIN_RESPONSE_BYTES) {
          responseTruncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    rawText = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }

  if (!res.ok) {
    throw new Problem(
      res.status === 401 || res.status === 403 ? res.status : 502,
      `Plugin "${manifest.name}" returned HTTP ${res.status}: ${redactSensitiveText(rawText, 120)}`,
    );
  }

  if (responseTruncated) {
    throw new Problem(
      502,
      `Plugin "${manifest.name}" response exceeded the ${Math.round(MAX_PLUGIN_RESPONSE_BYTES / 1024)} KiB safe limit. Narrow the query or use responsePath.`,
      { code: "plugin_response_too_large" },
    );
  }

  let data: unknown = rawText;
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("json")) {
    try {
      const parsed = JSON.parse(rawText);
      data = extractDotPath(parsed, action.responsePath);
    } catch {
      data = rawText;
    }
  }

  const serialized = typeof data === "string" ? data : JSON.stringify(data ?? null);
  return {
    status: res.status,
    data,
    fencedText: fenceUntrustedText(serialized, `plugin:${manifest.id}.${action.id}`, 4000),
  };
}

export function buildPluginRegisteredTools(params: {
  manifest: OriveloPluginManifest;
  actionPermissions: Record<string, ToolPermissionPolicy>;
  resolveCredential: (options?: { forceRefresh?: boolean }) => Promise<string | undefined>;
  onUsed?: () => Promise<void>;
  fetchImpl?: typeof fetch;
}): { tools: RegisteredTool[]; permissions: Record<string, ToolPermissionPolicy> } {
  const { manifest, actionPermissions, resolveCredential, onUsed, fetchImpl } = params;
  const tools: RegisteredTool[] = [];
  const permissions: Record<string, ToolPermissionPolicy> = {};

  for (const action of manifest.actions) {
    const fullName = pluginToolName(manifest.id, action.id);
    const perm = actionPermissions[action.id] ?? inferActionDefaultPermission(action);
    permissions[fullName] = perm;

    tools.push({
      descriptor: {
        name: fullName,
        title: `${manifest.name}: ${action.title}`,
        description: action.description,
        source: "plugin",
        sourceId: manifest.id,
        capabilities: action.method === "GET" ? ["external", "network", "read"] : ["external", "network", "write"],
        riskLevel: inferActionRisk(action),
        defaultPermission: perm,
        inputSchema: action.inputSchema,
        idempotent: action.idempotent ?? action.method === "GET",
        timeoutMs: action.timeoutMs ?? 12_000,
        maxRetries: action.method === "GET" ? 1 : 0,
        available: true,
        executesCode: false,
      },
      handler: async (args, ctx) => {
        const credential = await resolveCredential();
        let out;
        try {
          out = await executePluginAction({
            manifest,
            action,
            args,
            credential,
            signal: ctx.signal,
            fetchImpl,
          });
        } catch (err) {
          if (err instanceof Problem && err.status === 401 && manifest.auth.type === "oauth2") {
            const refreshedCred = await resolveCredential({ forceRefresh: true });
            out = await executePluginAction({
              manifest,
              action,
              args,
              credential: refreshedCred,
              signal: ctx.signal,
              fetchImpl,
            });
          } else {
            throw err;
          }
        }
        await onUsed?.().catch(() => {});
        return {
          data: out.data,
          fencedText: out.fencedText,
          summary: `${manifest.name} · ${action.title} (HTTP ${out.status}).`,
          verified: true,
        };
      },
    });
  }

  return { tools, permissions };
}


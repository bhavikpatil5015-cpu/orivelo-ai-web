/**
 * Orivelo AI — OAuth 2.0 PKCE Transaction Store, Code Exchange & Token Refresh
 *
 * Manages per-user, TTL-bounded, single-use OAuth 2.0 PKCE authorization flows
 * for third-party plugins and remote MCP servers. All verifiers and tokens are
 * encrypted with AES-256-GCM bound to `(userId, purpose, recordId)` and all
 * endpoints are SSRF-validated (public HTTPS only, redirects blocked).
 */

import { validateBrowserUrl } from "./browser-security.ts";
import { buildOAuthPkceAuthorizationUrl } from "./plugin-engine.ts";
import { Problem } from "./security.ts";
import { timingSafeEqualSecret } from "./ssrf.ts";
import { decryptSecret, encryptSecret } from "./vault.ts";

export interface OAuthTransaction {
  state: string;
  userId: string;
  targetType: "plugin" | "mcp";
  targetId: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  encryptedVerifier: string;
  encryptedClientSecret?: string;
  expiresAt: number;
  consumed: boolean;
}

export interface OAuthTokenBundle {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: string | null;
  scope?: string;
}

const TX_TTL_MS = 10 * 60_000;
const TRANSACTIONS = new Map<string, OAuthTransaction>();

export function resetOAuthTransactionsForTests(): void {
  TRANSACTIONS.clear();
}

function pruneTransactions(now = Date.now()): void {
  for (const [k, tx] of TRANSACTIONS) {
    if (tx.expiresAt <= now || tx.consumed) TRANSACTIONS.delete(k);
  }
  while (TRANSACTIONS.size > 128) {
    const oldest = TRANSACTIONS.keys().next().value;
    if (!oldest) break;
    TRANSACTIONS.delete(oldest);
  }
}

export async function beginOAuthPkceFlow(params: {
  userId: string;
  targetType: "plugin" | "mcp";
  targetId: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string[];
}): Promise<{ authorizationUrl: string; state: string; expiresAt: string }> {
  pruneTransactions();
  const authCheck = validateBrowserUrl(params.authorizationUrl);
  const tokenCheck = validateBrowserUrl(params.tokenUrl);
  if (!authCheck.ok || !tokenCheck.ok) {
    throw new Problem(403, "OAuth endpoints must be public HTTPS URLs.");
  }
  const state = `${crypto.randomUUID()}.${crypto.randomUUID().slice(0, 8)}`;
  const pkce = await buildOAuthPkceAuthorizationUrl({
    authorizationUrl: authCheck.url,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    state,
  });

  const encryptedVerifier = await encryptSecret(pkce.codeVerifier, {
    userId: params.userId,
    purpose: "oauth_token",
    recordId: `pkce:${state}`,
  });
  const encryptedClientSecret = params.clientSecret?.trim()
    ? await encryptSecret(params.clientSecret.trim(), {
        userId: params.userId,
        purpose: "oauth_token",
        recordId: `secret:${state}`,
      })
    : undefined;

  const expiresAtMs = Date.now() + TX_TTL_MS;
  TRANSACTIONS.set(state, {
    state,
    userId: params.userId,
    targetType: params.targetType,
    targetId: params.targetId,
    authorizationUrl: authCheck.url,
    tokenUrl: tokenCheck.url,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    encryptedVerifier,
    encryptedClientSecret,
    expiresAt: expiresAtMs,
    consumed: false,
  });

  return {
    authorizationUrl: pkce.url,
    state,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export async function consumeAndExchangeOAuthCode(params: {
  userId: string;
  state: string;
  code: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  targetType: "plugin" | "mcp";
  targetId: string;
  tokens: OAuthTokenBundle;
}> {
  pruneTransactions();
  const tx = TRANSACTIONS.get(params.state);
  if (!tx) {
    throw new Problem(400, "Invalid or expired OAuth state parameter.");
  }
  const stateMatches = await timingSafeEqualSecret(tx.state, params.state);
  if (!stateMatches || tx.userId !== params.userId) {
    throw new Problem(403, "OAuth state ownership mismatch.");
  }
  if (tx.consumed || tx.expiresAt <= Date.now()) {
    TRANSACTIONS.delete(params.state);
    throw new Problem(410, "OAuth authorization session expired or already used.");
  }
  tx.consumed = true;
  TRANSACTIONS.delete(params.state);

  const codeVerifier = await decryptSecret(tx.encryptedVerifier, {
    userId: tx.userId,
    purpose: "oauth_token",
    recordId: `pkce:${tx.state}`,
  });
  const clientSecret = tx.encryptedClientSecret
    ? await decryptSecret(tx.encryptedClientSecret, {
        userId: tx.userId,
        purpose: "oauth_token",
        recordId: `secret:${tx.state}`,
      })
    : undefined;

  const tokenCheck = validateBrowserUrl(tx.tokenUrl);
  if (!tokenCheck.ok) {
    throw new Problem(403, `Blocked OAuth token URL: ${tokenCheck.reason}`);
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: tx.redirectUri,
    client_id: tx.clientId,
    code_verifier: codeVerifier,
  });
  if (clientSecret) form.set("client_secret", clientSecret);

  const fetchFn = params.fetchImpl ?? fetch;
  const res = await fetchFn(tokenCheck.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(12_000),
  });

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, "OAuth token endpoint redirects are blocked for security.");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, `OAuth token exchange failed (HTTP ${res.status}).`);
  }

  const payload = (await res.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new Problem(502, "OAuth provider response omitted access_token.");
  }
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 365 * 24 * 3600)
      : null;

  return {
    targetType: tx.targetType,
    targetId: tx.targetId,
    tokens: {
      accessToken: payload.access_token.trim(),
      refreshToken:
        typeof payload.refresh_token === "string" && payload.refresh_token.trim()
          ? payload.refresh_token.trim()
          : undefined,
      tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
      scope: typeof payload.scope === "string" ? payload.scope : undefined,
    },
  };
}

export async function refreshOAuthAccessToken(params: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<OAuthTokenBundle> {
  const tokenCheck = validateBrowserUrl(params.tokenUrl);
  if (!tokenCheck.ok) {
    throw new Problem(403, `Blocked OAuth token URL: ${tokenCheck.reason}`);
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: params.clientId,
  });
  if (params.clientSecret) form.set("client_secret", params.clientSecret);

  const fetchFn = params.fetchImpl ?? fetch;
  const res = await fetchFn(tokenCheck.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(12_000),
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, "OAuth refresh redirects are blocked for security.");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(
      res.status === 400 || res.status === 401 ? 401 : 502,
      `OAuth token refresh failed (HTTP ${res.status}).`,
      { code: "oauth_refresh_failed" },
    );
  }
  const payload = (await res.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
    expires_in?: unknown;
  };
  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new Problem(502, "OAuth refresh response omitted access_token.");
  }
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 365 * 24 * 3600)
      : null;

  return {
    accessToken: payload.access_token.trim(),
    refreshToken:
      typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : params.refreshToken,
    tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
    expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
  };
}

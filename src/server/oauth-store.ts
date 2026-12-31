/**
 * Orivelo AI — Durable OAuth 2.0 PKCE Transaction Store, Code Exchange & Token Lifecycle
 *
 * Manages per-user, TTL-bounded, atomic single-use OAuth 2.0 PKCE transactions
 * persisted in Supabase (`public.oauth_transactions`) with ZERO silent
 * isolate-memory fallback in production. All PKCE verifiers, client secrets,
 * access tokens, and refresh tokens are AES-256-GCM encrypted bound to
 * `(userId, "oauth_token", recordId)`.
 */

import { validateBrowserUrl } from "./browser-security.ts";
import { durableStorageError, isSupabaseConfigured } from "./persistence.ts";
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
  expiresAt: string;
  consumedAt?: string | null;
}

export interface OAuthTokenBundle {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: string | null;
  scope?: string;
  scopes?: string[];
  /** Retained encrypted server-side for automatic token refresh & rotation. */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface OAuthTransactionRepository {
  insert(tx: OAuthTransaction): Promise<void>;
  findByState(state: string): Promise<OAuthTransaction | null>;
  consumeAtomically(state: string, userId: string): Promise<OAuthTransaction | null>;
  purgeExpired?(nowIso: string): Promise<void>;
}

const TX_TTL_MS = 10 * 60_000;
let testRepository: OAuthTransactionRepository | null = null;

/**
 * Explicit test injection hook. Production NEVER uses in-memory storage.
 */
export function setOAuthRepositoryForTests(repo: OAuthTransactionRepository | null): void {
  testRepository = repo;
}

/**
 * Convenience helper for unit tests that verifies OAuth flow logic without a live DB.
 */
export function createInMemoryOAuthTestRepo(): OAuthTransactionRepository & {
  size(): number;
  clear(): void;
} {
  const map = new Map<string, OAuthTransaction>();
  return {
    async insert(tx) {
      map.set(tx.state, { ...tx });
    },
    async findByState(state) {
      const hit = map.get(state);
      return hit ? { ...hit } : null;
    },
    async consumeAtomically(state, userId) {
      const hit = map.get(state);
      if (!hit) return null;
      if (hit.userId !== userId) return null;
      if (hit.consumedAt) return null;
      if (Date.parse(hit.expiresAt) <= Date.now()) return null;
      hit.consumedAt = new Date().toISOString();
      map.set(state, hit);
      return { ...hit };
    },
    async purgeExpired(nowIso) {
      const now = Date.parse(nowIso);
      for (const [k, v] of map) {
        if (Date.parse(v.expiresAt) <= now) map.delete(k);
      }
    },
    size: () => map.size,
    clear: () => map.clear(),
  };
}

function rowToTx(row: Record<string, unknown>): OAuthTransaction {
  return {
    state: String(row.state),
    userId: String(row.user_id),
    targetType: row.target_type === "mcp" ? "mcp" : "plugin",
    targetId: String(row.target_id),
    authorizationUrl: String(row.authorization_url),
    tokenUrl: String(row.token_url),
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [],
    encryptedVerifier: String(row.encrypted_verifier),
    encryptedClientSecret:
      typeof row.encrypted_client_secret === "string" ? row.encrypted_client_secret : undefined,
    expiresAt: String(row.expires_at),
    consumedAt: typeof row.consumed_at === "string" ? row.consumed_at : null,
  };
}

async function getDb() {
  const { database } = await import("./database.ts");
  return database();
}

const supabaseRepository: OAuthTransactionRepository = {
  async insert(tx) {
    if (!isSupabaseConfigured()) {
      throw new Problem(
        503,
        "Durable OAuth storage is not configured. Please check backend database configuration.",
        { code: "oauth_storage_unavailable" },
      );
    }
    const db = await getDb();
    const { error } = await db.from("oauth_transactions").insert({
      state: tx.state,
      user_id: tx.userId,
      target_type: tx.targetType,
      target_id: tx.targetId,
      authorization_url: tx.authorizationUrl,
      token_url: tx.tokenUrl,
      client_id: tx.clientId,
      redirect_uri: tx.redirectUri,
      scopes: tx.scopes,
      encrypted_verifier: tx.encryptedVerifier,
      encrypted_client_secret: tx.encryptedClientSecret ?? null,
      expires_at: tx.expiresAt,
    });
    if (error) {
      throw durableStorageError("OAuth transactions", error);
    }
  },
  async findByState(state) {
    if (!isSupabaseConfigured()) {
      throw new Problem(
        503,
        "Durable OAuth storage is not configured.",
        { code: "oauth_storage_unavailable" },
      );
    }
    const db = await getDb();
    const { data, error } = await db
      .from("oauth_transactions")
      .select("*")
      .eq("state", state)
      .maybeSingle();
    if (error) throw durableStorageError("OAuth transactions", error);
    return data ? rowToTx(data as Record<string, unknown>) : null;
  },
  async consumeAtomically(state, userId) {
    if (!isSupabaseConfigured()) {
      throw new Problem(
        503,
        "Durable OAuth storage is not configured.",
        { code: "oauth_storage_unavailable" },
      );
    }
    const db = await getDb();
    const { data, error } = await db.rpc("consume_oauth_transaction", {
      p_state: state,
      p_user_id: userId,
    });
    if (error) throw durableStorageError("OAuth transactions", error);
    const row = Array.isArray(data) ? data[0] : data;
    return row ? rowToTx(row as Record<string, unknown>) : null;
  },
  async purgeExpired(nowIso) {
    if (!isSupabaseConfigured()) return;
    const db = await getDb();
    await db.from("oauth_transactions").delete().lt("expires_at", nowIso);
  },
};

function activeRepo(): OAuthTransactionRepository {
  return testRepository ?? supabaseRepository;
}

function parseScopes(rawScope: unknown, fallback: string[]): string[] {
  if (typeof rawScope === "string" && rawScope.trim()) {
    return rawScope
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 32);
  }
  return fallback;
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
  const authCheck = validateBrowserUrl(params.authorizationUrl);
  const tokenCheck = validateBrowserUrl(params.tokenUrl);
  const redirectCheck = validateBrowserUrl(params.redirectUri);
  if (!authCheck.ok || !tokenCheck.ok) {
    throw new Problem(403, "OAuth endpoints must be public HTTPS URLs.");
  }
  if (!redirectCheck.ok && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(params.redirectUri)) {
    throw new Problem(400, "Invalid OAuth redirect URI.");
  }

  const state = `${crypto.randomUUID()}.${crypto.randomUUID().slice(0, 12)}`;
  const pkce = await buildOAuthPkceAuthorizationUrl({
    authorizationUrl: authCheck.url,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    state,
  });

  const [encryptedVerifier, encryptedClientSecret] = await Promise.all([
    encryptSecret(pkce.codeVerifier, {
      userId: params.userId,
      purpose: "oauth_token",
      recordId: `pkce:${state}`,
    }),
    params.clientSecret?.trim()
      ? encryptSecret(params.clientSecret.trim(), {
          userId: params.userId,
          purpose: "oauth_token",
          recordId: `secret:${state}`,
        })
      : Promise.resolve(undefined),
  ]);

  const expiresAt = new Date(Date.now() + TX_TTL_MS).toISOString();
  const repo = activeRepo();

  // Best-effort cleanup of stale transactions without blocking the start flow
  void repo.purgeExpired?.(new Date().toISOString()).catch(() => {});

  await repo.insert({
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
    expiresAt,
    consumedAt: null,
  });

  return {
    authorizationUrl: pkce.url,
    state,
    expiresAt,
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
  const repo = activeRepo();
  const cleanState = params.state.trim();
  const cleanCode = params.code.trim();
  if (!cleanState || !cleanCode) {
    throw new Problem(400, "Missing OAuth state or authorization code.");
  }

  // First perform atomic single-use consumption scoped to (state, userId).
  const consumed = await repo.consumeAtomically(cleanState, params.userId);
  if (!consumed) {
    // Diagnose precise failure without leaking another user's transaction details.
    const existing = await repo.findByState(cleanState).catch(() => null);
    if (!existing) {
      throw new Problem(400, "Invalid or expired OAuth state parameter.", {
        code: "oauth_state_invalid",
      });
    }
    const stateMatches = await timingSafeEqualSecret(existing.state, cleanState);
    if (!stateMatches || existing.userId !== params.userId) {
      throw new Problem(403, "OAuth state ownership mismatch.", {
        code: "oauth_state_mismatch",
      });
    }
    if (existing.consumedAt) {
      throw new Problem(409, "OAuth authorization session has already been used.", {
        code: "oauth_state_replayed",
      });
    }
    if (Date.parse(existing.expiresAt) <= Date.now()) {
      throw new Problem(410, "OAuth authorization session expired.", {
        code: "oauth_state_expired",
      });
    }
    throw new Problem(409, "OAuth authorization session could not be consumed.", {
      code: "oauth_state_conflict",
    });
  }

  const stateMatches = await timingSafeEqualSecret(consumed.state, cleanState);
  if (!stateMatches || consumed.userId !== params.userId) {
    throw new Problem(403, "OAuth state ownership mismatch.", {
      code: "oauth_state_mismatch",
    });
  }

  const [codeVerifier, clientSecret] = await Promise.all([
    decryptSecret(consumed.encryptedVerifier, {
      userId: consumed.userId,
      purpose: "oauth_token",
      recordId: `pkce:${consumed.state}`,
    }),
    consumed.encryptedClientSecret
      ? decryptSecret(consumed.encryptedClientSecret, {
          userId: consumed.userId,
          purpose: "oauth_token",
          recordId: `secret:${consumed.state}`,
        })
      : Promise.resolve(undefined),
  ]);

  const tokenCheck = validateBrowserUrl(consumed.tokenUrl);
  if (!tokenCheck.ok) {
    throw new Problem(403, `Blocked OAuth token URL: ${tokenCheck.reason}`);
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: cleanCode,
    redirect_uri: consumed.redirectUri,
    client_id: consumed.clientId,
    code_verifier: codeVerifier,
  });
  if (clientSecret) form.set("client_secret", clientSecret);

  const fetchFn = params.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(tokenCheck.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Problem(502, "OAuth token endpoint could not be reached or timed out.", {
      code: "oauth_exchange_unreachable",
    });
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, "OAuth token endpoint redirects are blocked for security.", {
      code: "oauth_redirect_blocked",
    });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, `OAuth token exchange failed (HTTP ${res.status}).`, {
      code: "oauth_exchange_failed",
    });
  }

  let payload: {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    throw new Problem(502, "OAuth provider returned invalid JSON response.", {
      code: "oauth_invalid_response",
    });
  }

  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new Problem(502, "OAuth provider response omitted access_token.", {
      code: "oauth_missing_access_token",
    });
  }
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 365 * 24 * 3600)
      : null;
  const resolvedScopes = parseScopes(payload.scope, consumed.scopes);

  return {
    targetType: consumed.targetType,
    targetId: consumed.targetId,
    tokens: {
      accessToken: payload.access_token.trim(),
      refreshToken:
        typeof payload.refresh_token === "string" && payload.refresh_token.trim()
          ? payload.refresh_token.trim()
          : undefined,
      tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
      scope: resolvedScopes.join(" ") || undefined,
      scopes: resolvedScopes,
      tokenUrl: tokenCheck.url,
      clientId: consumed.clientId,
      clientSecret,
    },
  };
}

export async function refreshOAuthAccessToken(params: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  previousScopes?: string[];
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
  let res: Response;
  try {
    res = await fetchFn(tokenCheck.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Problem(502, "OAuth token refresh endpoint timed out or could not be reached.", {
      code: "oauth_refresh_unreachable",
    });
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(502, "OAuth refresh redirects are blocked for security.", {
      code: "oauth_redirect_blocked",
    });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Problem(
      res.status === 400 || res.status === 401 ? 401 : 502,
      `OAuth token refresh failed (HTTP ${res.status}). Reconnect the integration.`,
      { code: "oauth_refresh_failed" },
    );
  }
  let payload: {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    throw new Problem(502, "OAuth refresh returned invalid JSON.", {
      code: "oauth_invalid_response",
    });
  }
  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new Problem(502, "OAuth refresh response omitted access_token.", {
      code: "oauth_missing_access_token",
    });
  }
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 365 * 24 * 3600)
      : null;
  const resolvedScopes = parseScopes(payload.scope, params.previousScopes ?? []);

  return {
    accessToken: payload.access_token.trim(),
    // Token rotation: adopt the newly issued refresh token when provided, otherwise retain previous.
    refreshToken:
      typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : params.refreshToken,
    tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
    expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
    scope: resolvedScopes.join(" ") || undefined,
    scopes: resolvedScopes,
    tokenUrl: tokenCheck.url,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
  };
}

export async function encryptOAuthTokenBundle(
  userId: string,
  recordId: string,
  bundle: OAuthTokenBundle,
): Promise<string> {
  return encryptSecret(JSON.stringify(bundle), {
    userId,
    purpose: "oauth_token",
    recordId,
  });
}

export async function decryptOAuthTokenBundle(
  userId: string,
  recordId: string,
  envelope: string,
): Promise<OAuthTokenBundle> {
  const raw = await decryptSecret(envelope, {
    userId,
    purpose: "oauth_token",
    recordId,
  });
  const parsed = JSON.parse(raw) as Partial<OAuthTokenBundle>;
  if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) {
    throw new Problem(403, "Stored OAuth token bundle is invalid or corrupted.");
  }
  return {
    accessToken: parsed.accessToken,
    tokenType: typeof parsed.tokenType === "string" ? parsed.tokenType : "Bearer",
    expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null,
    ...(typeof parsed.refreshToken === "string" ? { refreshToken: parsed.refreshToken } : {}),
    ...(typeof parsed.scope === "string" ? { scope: parsed.scope } : {}),
    ...(Array.isArray(parsed.scopes) ? { scopes: parsed.scopes.map(String) } : {}),
    ...(typeof parsed.tokenUrl === "string" ? { tokenUrl: parsed.tokenUrl } : {}),
    ...(typeof parsed.clientId === "string" ? { clientId: parsed.clientId } : {}),
    ...(typeof parsed.clientSecret === "string" ? { clientSecret: parsed.clientSecret } : {}),
  };
}

export function isOAuthTokenExpiringSoon(
  expiresAt: string | null | undefined,
  leewayMs = 60_000,
): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return false;
  return ts - leewayMs <= Date.now();
}

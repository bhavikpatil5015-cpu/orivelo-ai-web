/**
 * Orivelo AI — Server-Side Admin RBAC, Mandatory MFA Assurance & Step-Up Guards
 *
 * Defense-in-depth:
 * - Resolves role from env allowlist (`ORIVELO_ADMIN_IDS`/`FORGE_ADMIN_IDS` -> super_admin)
 *   AND `public.admin_roles` table (taking the highest verified role).
 * - Fails closed on database errors when resolving non-env admin roles.
 * - Enforces permission matrix strictly on every admin API route.
 * - Enforces MANDATORY TOTP MFA (`aal2`) for privileged roles in production.
 *   (`ORIVELO_ADMIN_MFA_ENFORCE=0` is ignored in production environments.)
 * - Provides `requireRecentAuth()` step-up check for highly sensitive operations.
 * - Applies fail-closed distributed rate limiting and logs unauthorized probes.
 */

import {
  ADMIN_ROLE_RANK,
  ROLE_PERMISSIONS,
  hasAdminPermission,
  isPrivilegedRole,
  type AdminPermission,
  type AdminRole,
  type AdminSessionInfo,
} from "../../lib/admin.ts";
import type { identity as IdentityFn } from "../auth.ts";
import {
  Problem,
  admin as envAdmin,
  checkDistributedRateLimit,
  getClientIp,
} from "../security.ts";
import { checkIpRestriction, getPlatformSettings, isUserSuspendedByAdmin } from "./platform.ts";
import { captureSecurityEvent } from "./telemetry.ts";

export interface ResolvedAdminRole {
  role: AdminRole;
  source: "env" | "database" | "env+database";
  mfaRequired: boolean;
}

const VALID_ROLES = new Set<AdminRole>(["super_admin", "admin", "developer", "support"]);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function isProductionRuntime(): boolean {
  if (process.env.NODE_ENV === "production") return true;
  const origin = process.env.APP_ORIGIN?.trim() ?? "";
  return Boolean(origin && origin.startsWith("https://"));
}

export async function resolveAdminRole(userId: string): Promise<ResolvedAdminRole | null> {
  if (!userId) return null;
  const fromEnv = envAdmin(userId);
  let dbRole: AdminRole | null = null;
  let dbMfaRequired = true;

  if (process.env.SUPABASE_SECRET_KEY?.trim()) {
    try {
      const { database } = await import("../database.ts");
      const { data, error } = await database()
        .from("admin_roles")
        .select("role,mfa_required")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) {
        if (!fromEnv) {
          throw new Problem(
            503,
            "Administrator authorization verification unavailable.",
            { code: "admin_auth_unavailable", retryAfterSeconds: 15 },
          );
        }
      } else if (data) {
        const r = data as { role?: unknown; mfa_required?: unknown };
        if (typeof r.role === "string" && VALID_ROLES.has(r.role as AdminRole)) {
          dbRole = r.role as AdminRole;
          // Privileged roles ALWAYS require MFA regardless of DB column value.
          dbMfaRequired = isPrivilegedRole(dbRole) ? true : r.mfa_required !== false;
        }
      }
    } catch (err) {
      if (!fromEnv) {
        if (err instanceof Problem) throw err;
        throw new Problem(
          503,
          "Administrator authorization verification unavailable.",
          { code: "admin_auth_unavailable", retryAfterSeconds: 15 },
        );
      }
    }
  }

  if (fromEnv && dbRole) {
    const chosen: AdminRole =
      ADMIN_ROLE_RANK.super_admin >= ADMIN_ROLE_RANK[dbRole] ? "super_admin" : dbRole;
    return { role: chosen, source: "env+database", mfaRequired: true };
  }
  if (fromEnv) {
    return { role: "super_admin", source: "env", mfaRequired: true };
  }
  if (dbRole) {
    return { role: dbRole, source: "database", mfaRequired: dbMfaRequired };
  }
  return null;
}

export async function isAnyAdmin(userId: string): Promise<boolean> {
  return (await resolveAdminRole(userId)) !== null;
}

export function getConfiguredAdminHost(): string | null {
  const raw =
    process.env.ORIVELO_ADMIN_HOST?.trim() ||
    process.env.NEXT_PUBLIC_ADMIN_HOST?.trim() ||
    "";
  if (!raw) return null;
  return raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
}

export async function inspectMfaStatus(
  client: Awaited<ReturnType<typeof IdentityFn>>["client"],
  role: AdminRole,
  mfaRequiredByRole: boolean,
  platformMfaEnforced: boolean,
): Promise<AdminSessionInfo["mfa"]> {
  const allowDevBypass =
    !isProductionRuntime() && process.env.ORIVELO_ADMIN_MFA_ENFORCE === "0";
  const enforced = isPrivilegedRole(role) ? !allowDevBypass : (!allowDevBypass && platformMfaEnforced);
  const requiredForRole =
    enforced && (isPrivilegedRole(role) || mfaRequiredByRole);

  let currentLevel: "aal1" | "aal2" | null = null;
  let hasVerifiedFactor = false;

  try {
    const [aalRes, factorsRes] = await Promise.all([
      client.auth.mfa.getAuthenticatorAssuranceLevel(),
      client.auth.mfa.listFactors(),
    ]);
    if (requiredForRole && (aalRes.error || factorsRes.error || !aalRes.data || !Array.isArray(factorsRes.data?.totp))) {
      throw new Problem(503, "MFA assurance verification unavailable.", { code: "mfa_unavailable" });
    }
    if (!aalRes.error && aalRes.data) {
      const lvl = aalRes.data.currentLevel;
      currentLevel = lvl === "aal2" ? "aal2" : lvl === "aal1" ? "aal1" : null;
    }
    if (!factorsRes.error && factorsRes.data) {
      const totp = Array.isArray(factorsRes.data.totp) ? factorsRes.data.totp : [];
      hasVerifiedFactor = totp.some((f) => f.status === "verified");
    }
  } catch {
    if (requiredForRole) {
      throw new Problem(503, "MFA assurance verification unavailable.", { code: "mfa_unavailable" });
    }
  }

  return {
    enforced,
    requiredForRole,
    currentLevel,
    hasVerifiedFactor,
    needsEnrollment: requiredForRole && !hasVerifiedFactor,
    needsVerification: requiredForRole && hasVerifiedFactor && currentLevel !== "aal2",
  };
}

export interface AdminAuthContext {
  client: Awaited<ReturnType<typeof IdentityFn>>["client"];
  userId: string;
  email: string;
  name: string;
  role: AdminRole;
  source: ResolvedAdminRole["source"];
  permissions: readonly AdminPermission[];
  mfa: AdminSessionInfo["mfa"];
  ip: string;
  requestId: string;
}

/**
 * Verifies that the current admin session was freshly authenticated within
 * `maxAgeSeconds` (default 15 minutes) for step-up sensitive operations.
 * Checks verified JWT `amr` timestamp OR `public.admin_recent_session` RPC.
 * FAILS CLOSED if freshness cannot be verified.
 */
export async function requireRecentAuth(
  ctx: AdminAuthContext,
  maxAgeSeconds = 900,
): Promise<void> {
  // Dev-only MFA bypass never skips recent auth in production.
  const maxAge = Math.max(60, Math.min(3600, Math.floor(maxAgeSeconds)));
  const nowSec = Math.floor(Date.now() / 1000);

  let verifiedFresh = false;
  try {
    const claimsRes = await ctx.client.auth.getClaims();
    const claims = claimsRes.data?.claims as Record<string, unknown> | undefined;
    if (!claimsRes.error && claims) {
      // Check Supabase AMR entries for a recent totp/password/oauth authentication timestamp.
      const amr = Array.isArray(claims.amr) ? claims.amr : [];
      const hasRecentTotp = amr.some((entry) => {
        if (!entry || typeof entry !== "object") return false;
        const e = entry as { method?: unknown; timestamp?: unknown };
        const ts = typeof e.timestamp === "number" ? e.timestamp : 0;
        const method = typeof e.method === "string" ? e.method.toLowerCase() : "";
        return (
          ts > 0 &&
          ts <= nowSec && nowSec - ts <= maxAge &&
          (method === "totp" || method === "mfa/totp" || !ctx.mfa.requiredForRole)
        );
      });
      if (hasRecentTotp) {
        verifiedFresh = true;
      } else {
        // Fallback to server-side session creation check in auth.sessions.
        const sid = typeof claims.session_id === "string" ? claims.session_id : "";
        if (UUID_RE.test(sid) && process.env.SUPABASE_SECRET_KEY?.trim()) {
          const { database } = await import("../database.ts");
          const rpc = await database().rpc("admin_recent_session", {
            p_user_id: ctx.userId,
            p_session_id: sid,
            p_max_age_seconds: maxAge,
          });
          if (!rpc.error && rpc.data === true) {
            verifiedFresh = true;
          }
        }
      }
    }
  } catch {
    verifiedFresh = false;
  }

  if (!verifiedFresh) {
    void captureSecurityEvent({
      eventType: "admin_step_up_required",
      severity: "medium",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Recent authentication (${maxAge}s) required for sensitive admin operation.`,
    });
    throw new Problem(
      403,
      "Recent authentication is required for this sensitive operation. Re-verify your MFA code or sign in again.",
      { code: "recent_auth_required" },
    );
  }
}

export async function requireAdmin(
  req: Request,
  permission?: AdminPermission,
  options?: { allowMfaPending?: boolean; rateLimitMax?: number; requireRecentAuth?: boolean; maxAuthAgeSeconds?: number },
): Promise<AdminAuthContext> {
  const { identity } = await import("../auth.ts");
  const session = await identity(req);
  const ip = getClientIp(req);
  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();

  // Fail-closed IP restriction check before role resolution.
  const ipCheck = await checkIpRestriction(ip);
  if (ipCheck.action === "block") {
    throw new Problem(403, ipCheck.reason || "Access restricted.", {
      code: "ip_restricted",
    });
  }

  const resolved = await resolveAdminRole(session.id);

  if (!resolved) {
    void captureSecurityEvent({
      eventType: "admin_unauthorized_access",
      severity: "high",
      sourceIp: ip,
      userId: session.id,
      requestId,
      path: new URL(req.url).pathname,
      detail: "Authenticated non-admin user attempted to access a private admin endpoint.",
    });
    throw new Problem(403, "Administrator access required.", { code: "admin_forbidden" });
  }

  // Env-backed Super Admin can never be locked out by a compromised lower admin suspending them in DB.
  if (resolved.source === "database") {
    const suspension = await isUserSuspendedByAdmin(session.id);
    if (suspension.suspended) {
      throw new Problem(403, "Administrator account is suspended.", {
        code: "account_suspended",
      });
    }
  }

  const rl = await checkDistributedRateLimit(
    "admin",
    session.id,
    options?.rateLimitMax ?? 60,
    60,
    { failClosed: true },
  );
  if (!rl.ok) {
    void captureSecurityEvent({
      eventType: "admin_rate_limit",
      severity: "medium",
      sourceIp: ip,
      userId: session.id,
      requestId,
      path: new URL(req.url).pathname,
      detail: `Admin rate limit triggered (${rl.source}).`,
    });
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }

  const settings = await getPlatformSettings();
  const mfa = await inspectMfaStatus(
    session.client,
    resolved.role,
    resolved.mfaRequired,
    settings.mfaEnforced,
  );

  if (!options?.allowMfaPending) {
    if (mfa.needsVerification) {
      throw new Problem(403, "Multi-factor verification (MFA) is required to continue.", {
        code: "mfa_required",
      });
    }
    if (mfa.needsEnrollment) {
      throw new Problem(
        403,
        "Enroll a TOTP authenticator app in the Admin Portal before accessing privileged controls.",
        { code: "mfa_enrollment_required" },
      );
    }
  }

  if (permission && !hasAdminPermission(resolved.role, permission)) {
    void captureSecurityEvent({
      eventType: "admin_privilege_denied",
      severity: "high",
      sourceIp: ip,
      userId: session.id,
      requestId,
      path: new URL(req.url).pathname,
      detail: `Role ${resolved.role} denied permission ${permission}.`,
    });
    throw new Problem(403, `Your role (${resolved.role}) does not have permission: ${permission}.`, {
      code: "permission_denied",
    });
  }

  const ctx: AdminAuthContext = {
    client: session.client,
    userId: session.id,
    email: session.profile.email,
    name: session.profile.name,
    role: resolved.role,
    source: resolved.source,
    permissions: ROLE_PERMISSIONS[resolved.role],
    mfa,
    ip,
    requestId,
  };

  if (options?.requireRecentAuth) {
    await requireRecentAuth(ctx, options.maxAuthAgeSeconds ?? 900);
  }

  return ctx;
}

export async function getServerAdminSession(): Promise<AdminSessionInfo | null> {
  const { identity } = await import("../auth.ts");
  const session = await identity().catch(() => null);
  if (!session) return null;
  const resolved = await resolveAdminRole(session.id).catch(() => null);
  if (!resolved) return null;
  const settings = await getPlatformSettings().catch(() => null);
  if (!settings) return null;
  const mfa = await inspectMfaStatus(
    session.client,
    resolved.role,
    resolved.mfaRequired,
    settings.mfaEnforced,
  );
  return {
    userId: session.id,
    email: session.profile.email,
    name: session.profile.name,
    role: resolved.role,
    source: resolved.source,
    permissions: [...ROLE_PERMISSIONS[resolved.role]],
    mfa,
    adminHost: getConfiguredAdminHost(),
  };
}

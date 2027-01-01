/**
 * Orivelo AI — Server-Side Admin RBAC, MFA Assurance & Authorization Guards
 *
 * Defense-in-depth:
 * - Resolves role from env allowlist (`ORIVELO_ADMIN_IDS`/`FORGE_ADMIN_IDS` -> super_admin)
 *   AND `public.admin_roles` table (taking the highest verified role).
 * - Enforces permission matrix strictly on every admin API route.
 * - Enforces MFA (`aal2`) for privileged roles when MFA enforcement is active.
 * - Applies distributed rate limiting and logs unauthorized probes to security events.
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
import { identity } from "../auth.ts";
import { isMissingRelationError } from "../persistence.ts";
import {
  Problem,
  admin as envAdmin,
  checkDistributedRateLimit,
  getClientIp,
} from "../security.ts";
import { getPlatformSettings } from "./platform.ts";
import { captureSecurityEvent } from "./telemetry.ts";

export interface ResolvedAdminRole {
  role: AdminRole;
  source: "env" | "database" | "env+database";
  mfaRequired: boolean;
}

const VALID_ROLES = new Set<AdminRole>(["super_admin", "admin", "developer", "support"]);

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
      if (!error && data) {
        const r = data as { role?: unknown; mfa_required?: unknown };
        if (typeof r.role === "string" && VALID_ROLES.has(r.role as AdminRole)) {
          dbRole = r.role as AdminRole;
          dbMfaRequired = r.mfa_required !== false;
        }
      } else if (error && !isMissingRelationError(error)) {
        // Non-fatal: env allowlist can still authenticate bootstrap super admin.
      }
    } catch {
      /* Fallback to env allowlist check below */
    }
  }

  if (fromEnv && dbRole) {
    const chosen: AdminRole =
      ADMIN_ROLE_RANK.super_admin >= ADMIN_ROLE_RANK[dbRole] ? "super_admin" : dbRole;
    return { role: chosen, source: "env+database", mfaRequired: dbMfaRequired };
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
  client: Awaited<ReturnType<typeof identity>>["client"],
  role: AdminRole,
  mfaRequiredByRole: boolean,
  platformMfaEnforced: boolean,
): Promise<AdminSessionInfo["mfa"]> {
  const envDisabled = process.env.ORIVELO_ADMIN_MFA_ENFORCE === "0";
  const enforced = !envDisabled && platformMfaEnforced;
  const requiredForRole = enforced && isPrivilegedRole(role) && mfaRequiredByRole;

  let currentLevel: "aal1" | "aal2" | null = null;
  let hasVerifiedFactor = false;

  try {
    const [aalRes, factorsRes] = await Promise.all([
      client.auth.mfa.getAuthenticatorAssuranceLevel(),
      client.auth.mfa.listFactors(),
    ]);
    if (!aalRes.error && aalRes.data) {
      const lvl = aalRes.data.currentLevel;
      currentLevel = lvl === "aal2" ? "aal2" : lvl === "aal1" ? "aal1" : null;
    }
    if (!factorsRes.error && factorsRes.data) {
      const totp = Array.isArray(factorsRes.data.totp) ? factorsRes.data.totp : [];
      hasVerifiedFactor = totp.some((f) => f.status === "verified");
    }
  } catch {
    // Keep conservative defaults if Auth MFA metadata cannot be fetched.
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
  client: Awaited<ReturnType<typeof identity>>["client"];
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

export async function requireAdmin(
  req: Request,
  permission?: AdminPermission,
  options?: { allowMfaPending?: boolean; rateLimitMax?: number },
): Promise<AdminAuthContext> {
  const session = await identity(req);
  const ip = getClientIp(req);
  const requestId = req.headers.get("x-request-id")?.trim() || crypto.randomUUID();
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

  const rl = await checkDistributedRateLimit(
    "admin",
    session.id,
    options?.rateLimitMax ?? 60,
    60,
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

  return {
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
}

export async function getServerAdminSession(): Promise<AdminSessionInfo | null> {
  const session = await identity().catch(() => null);
  if (!session) return null;
  const resolved = await resolveAdminRole(session.id);
  if (!resolved) return null;
  const settings = await getPlatformSettings();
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

import { canVerifyOwnedTotp, ownedTotpFactors } from "@/server/admin/mfa-factors";
import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { requireAdmin } from "@/server/admin/rbac";
import { captureSecurityEvent } from "@/server/admin/telemetry";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const mfaSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("enroll"),
    friendlyName: z.string().trim().min(1).max(60).optional(),
  }),
  z.strictObject({
    action: z.literal("verify"),
    factorId: z.string().min(8).max(120),
    code: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit authenticator code."),
  }),
  z.strictObject({
    action: z.literal("unenroll"),
    factorId: z.string().min(8).max(120),
  }),
]);

export const GET = route(async (req) => {
  const ctx = await requireAdmin(req, undefined, { allowMfaPending: true });
  const { data, error } = await ctx.client.auth.mfa.listFactors();
  if (error) throw new Problem(503, "Unable to read MFA factors.");
  if (!Array.isArray(data?.all)) throw new Problem(503, "Unable to read MFA factors.");
  const totp = ownedTotpFactors(data.all).map((f) => ({
    id: f.id,
    friendlyName: f.friendly_name ?? "Authenticator",
    status: f.status,
    createdAt: f.created_at,
  }));
  return {
    mfa: ctx.mfa,
    factors: totp,
  };
});

export const POST = route(async (req) => {
  const ctx = await requireAdmin(req, undefined, {
    allowMfaPending: true,
    rateLimitMax: 20,
  });
  const payload = await body(req, mfaSchema, 2048);

  if (payload.action === "enroll") {
    // Prevent an AAL1 attacker from enrolling a rogue factor on an account that already has MFA.
    if (ctx.mfa.hasVerifiedFactor && ctx.mfa.currentLevel !== "aal2") {
      void captureSecurityEvent({
        eventType: "mfa_unauthorized_enroll",
        severity: "high",
        sourceIp: ctx.ip,
        userId: ctx.userId,
        requestId: ctx.requestId,
        path: "/api/admin/mfa",
        detail: "Blocked MFA factor enrollment attempt without AAL2 verification.",
      });
      throw new Problem(
        403,
        "Verify your existing MFA factor before enrolling an additional authenticator.",
        { code: "mfa_required" },
      );
    }

    // A new first enrollment replaces only this caller's unfinished TOTP setup.
    // Never remove a verified factor during enrollment.
    if (!ctx.mfa.hasVerifiedFactor && ctx.mfa.currentLevel === "aal1") {
      const { data: listed, error: listErr } = await ctx.client.auth.mfa.listFactors();
      if (listErr || !Array.isArray(listed?.all)) {
        throw new Problem(503, "Unable to read pending MFA factors.");
      }
      const owned = ownedTotpFactors(listed.all);
      if (owned.some((f) => f.status === "verified")) {
        throw new Problem(403, "Verify your existing authenticator before enrolling again.", { code: "mfa_required" });
      }
      for (const factor of owned.filter((f) => f.status === "unverified")) {
        await writeMandatoryAuditLog({
          actorId: ctx.userId,
          actorRole: ctx.role,
          action: "mfa.pending_reset_requested",
          targetType: "mfa_factor",
          targetId: factor.id,
          severity: "warn",
          requestId: ctx.requestId,
        });
        const { error: removeErr } = await ctx.client.auth.mfa.unenroll({ factorId: factor.id });
        if (removeErr) throw new Problem(409, "Unable to replace the pending authenticator. Reload and retry.");
        await writeMandatoryAuditLog({
          actorId: ctx.userId,
          actorRole: ctx.role,
          action: "mfa.pending_reset",
          targetType: "mfa_factor",
          targetId: factor.id,
          severity: "warn",
          requestId: ctx.requestId,
        });
      }
    }

    const { data, error } = await ctx.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: payload.friendlyName || "Orivelo Admin",
      issuer: "Orivelo AI",
    });
    if (error || !data) {
      throw new Problem(400, "Could not start MFA enrollment.");
    }
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.enroll_started",
      targetType: "mfa_factor",
      targetId: data.id,
      severity: "warn",
      requestId: ctx.requestId,
    });
    return {
      factorId: data.id,
      qrCode: data.totp.qr_code,
      secret: data.totp.secret,
      uri: data.totp.uri,
    };
  }

  if (payload.action === "verify") {
    // Strict fail-closed brute-force protection for 6-digit TOTP codes (per user & per IP).
    const [userRl, ipRl] = await Promise.all([
      checkDistributedRateLimit("mfa_verify_user", ctx.userId, 5, 300, { failClosed: true }),
      checkDistributedRateLimit("mfa_verify_ip", ctx.ip, 10, 300, { failClosed: true }),
    ]);
    if (!userRl.ok || !ipRl.ok) {
      const retry = !userRl.ok ? userRl.retryAfterSeconds : (!ipRl.ok ? ipRl.retryAfterSeconds : 300);
      void captureSecurityEvent({
        eventType: "mfa_brute_force_blocked",
        severity: "high",
        sourceIp: ctx.ip,
        userId: ctx.userId,
        requestId: ctx.requestId,
        path: "/api/admin/mfa",
        detail: "Blocked repeated TOTP verification attempts.",
      });
      throw new Problem(429, `Too many verification attempts. Retry in ${retry}s.`, {
        code: "rate_limit",
        retryAfterSeconds: retry,
      });
    }

    // Verify the factor belongs to the authenticated admin before creating a challenge.
    const { data: ownedFactors, error: ownErr } = await ctx.client.auth.mfa.listFactors();
    if (ownErr || !Array.isArray(ownedFactors?.all)) {
      throw new Problem(503, "Unable to verify MFA factor ownership.");
    }
    const owned = ownedTotpFactors(ownedFactors.all);
    const ownsFactor = owned.some((f) => f.id === payload.factorId);
    if (!ownsFactor) {
      void captureSecurityEvent({
        eventType: "mfa_factor_ownership_mismatch",
        severity: "high",
        sourceIp: ctx.ip,
        userId: ctx.userId,
        requestId: ctx.requestId,
        path: "/api/admin/mfa",
        detail: "Blocked MFA verification referencing a factor not owned by caller.",
      });
      throw new Problem(403, "Invalid MFA factor for this account.");
    }

    // A stale pending setup must not become a substitute for an existing verified factor.
    if (!canVerifyOwnedTotp(owned, payload.factorId, ctx.mfa.currentLevel)) {
      throw new Problem(403, "Verify your existing authenticator before completing an additional enrollment.", {
        code: "mfa_required",
      });
    }

    const { data: challenge, error: chErr } = await ctx.client.auth.mfa.challenge({
      factorId: payload.factorId,
    });
    if (chErr || !challenge) {
      throw new Problem(400, "Unable to create MFA challenge.");
    }
    const { error: verErr } = await ctx.client.auth.mfa.verify({
      factorId: payload.factorId,
      challengeId: challenge.id,
      code: payload.code,
    });
    if (verErr) {
      void captureSecurityEvent({
        eventType: "mfa_verify_failed",
        severity: "medium",
        sourceIp: ctx.ip,
        userId: ctx.userId,
        requestId: ctx.requestId,
        path: "/api/admin/mfa",
        detail: "Invalid or expired TOTP verification code submitted.",
      });
      throw new Problem(401, "Invalid or expired verification code.");
    }
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.verified",
      targetType: "mfa_factor",
      targetId: payload.factorId,
      severity: "info",
      metadata: { phase: "completed" },
      requestId: ctx.requestId,
    });
    return { ok: true, level: "aal2" };
  }

  if (payload.action === "unenroll") {
    if (ctx.mfa.requiredForRole && ctx.mfa.currentLevel !== "aal2") {
      throw new Problem(403, "Verify your current MFA factor before removing one.");
    }
    // Never allow privileged accounts to remove their last verified TOTP factor.
    const { data: listed, error: listErr } = await ctx.client.auth.mfa.listFactors();
    if (listErr || !Array.isArray(listed?.all)) throw new Problem(503, "Unable to verify enrolled MFA factors.");
    const owned = ownedTotpFactors(listed.all);
    const verifiedTotp = owned.filter((f) => f.status === "verified");
    const targetIsVerified = verifiedTotp.some((f) => f.id === payload.factorId);
    if (!owned.some((f) => f.id === payload.factorId)) {
      throw new Problem(403, "Invalid MFA factor for this account.");
    }
    if (ctx.mfa.requiredForRole && targetIsVerified && verifiedTotp.length <= 1) {
      throw new Problem(
        409,
        "Cannot remove your last verified TOTP factor while MFA is mandatory. Enroll a replacement first.",
        { code: "last_mfa_factor" },
      );
    }
    // Operation-state tracking for external Auth mutation: record started -> completed/failed.
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.unenroll_requested",
      targetType: "mfa_factor",
      targetId: payload.factorId,
      severity: "critical",
      metadata: { phase: "started" },
      requestId: ctx.requestId,
    });
    const { error } = await ctx.client.auth.mfa.unenroll({
      factorId: payload.factorId,
    });
    if (error) {
      await writeMandatoryAuditLog({
        actorId: ctx.userId,
        actorRole: ctx.role,
        action: "mfa.unenroll_failed",
        targetType: "mfa_factor",
        targetId: payload.factorId,
        severity: "critical",
        metadata: { phase: "failed" },
        requestId: ctx.requestId,
      }).catch(() => {});
      throw new Problem(400, "Unable to remove MFA factor.");
    }
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.unenrolled",
      targetType: "mfa_factor",
      targetId: payload.factorId,
      severity: "critical",
      metadata: { phase: "completed" },
      requestId: ctx.requestId,
    });
    return { ok: true };
  }

  throw new Problem(400, "Unsupported MFA action.");
});

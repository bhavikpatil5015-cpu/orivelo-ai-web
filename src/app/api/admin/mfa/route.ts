import { writeAuditLog } from "@/server/admin/audit";
import { requireAdmin } from "@/server/admin/rbac";
import { body, Problem, route } from "@/server/security";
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
  const totp = (data?.totp ?? []).map((f) => ({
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
    const { data, error } = await ctx.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: payload.friendlyName || "Orivelo Admin",
      issuer: "Orivelo AI",
    });
    if (error || !data) {
      throw new Problem(400, error?.message || "Could not start MFA enrollment.");
    }
    await writeAuditLog({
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
    const { data: challenge, error: chErr } = await ctx.client.auth.mfa.challenge({
      factorId: payload.factorId,
    });
    if (chErr || !challenge) {
      throw new Problem(400, chErr?.message || "Unable to create MFA challenge.");
    }
    const { error: verErr } = await ctx.client.auth.mfa.verify({
      factorId: payload.factorId,
      challengeId: challenge.id,
      code: payload.code,
    });
    if (verErr) {
      throw new Problem(401, "Invalid or expired verification code.");
    }
    await writeAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.verified",
      targetType: "mfa_factor",
      targetId: payload.factorId,
      severity: "info",
      requestId: ctx.requestId,
    });
    return { ok: true, level: "aal2" };
  }

  if (payload.action === "unenroll") {
    if (ctx.mfa.requiredForRole && ctx.mfa.currentLevel !== "aal2") {
      throw new Problem(403, "Verify your current MFA factor before removing one.");
    }
    const { error } = await ctx.client.auth.mfa.unenroll({
      factorId: payload.factorId,
    });
    if (error) throw new Problem(400, error.message || "Unable to remove MFA factor.");
    await writeAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "mfa.unenrolled",
      targetType: "mfa_factor",
      targetId: payload.factorId,
      severity: "critical",
      requestId: ctx.requestId,
    });
    return { ok: true };
  }

  throw new Problem(400, "Unsupported MFA action.");
});

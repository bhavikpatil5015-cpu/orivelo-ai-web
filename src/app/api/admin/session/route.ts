import { getConfiguredAdminHost, requireAdmin } from "@/server/admin/rbac";
import { route } from "@/server/security";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const ctx = await requireAdmin(req, undefined, { allowMfaPending: true });
  return {
    userId: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    role: ctx.role,
    source: ctx.source,
    permissions: [...ctx.permissions],
    mfa: ctx.mfa,
    adminHost: getConfiguredAdminHost(),
  };
});

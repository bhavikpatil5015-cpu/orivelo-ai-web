import { verifyAuditChain, type AuditLogEntry } from "@/server/admin/audit";
import { requireAdmin } from "@/server/admin/rbac";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { route } from "@/server/security";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireAdmin(req, "audit:read");
  const url = new URL(req.url);
  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page") || "1") || 1));
  const perPage = Math.max(10, Math.min(100, Number(url.searchParams.get("perPage") || "30") || 30));
  const action = (url.searchParams.get("action") || "").trim();
  const severity = (url.searchParams.get("severity") || "all").toLowerCase();
  const verify = url.searchParams.get("verify") === "1";

  const db = database();
  let query = db
    .from("admin_audit_logs")
    .select("*", { count: "exact" })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range((page - 1) * perPage, page * perPage - 1);

  if (severity !== "all") query = query.eq("severity", severity);
  if (action) {
    const safe = action.replace(/[%_,()]/g, "");
    if (safe) query = query.ilike("action", `%${safe}%`);
  }

  const res = await query;
  const migrationPending = Boolean(res.error && isMissingRelationError(res.error));
  const logs = !res.error && Array.isArray(res.data) ? (res.data as AuditLogEntry[]) : [];

  let integrity: { intact: boolean; checked: number; brokenAtId: string | null } | null = null;
  if (verify && !migrationPending) {
    const { data: chainRows } = await db
      .from("admin_audit_logs")
      .select("*")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(500);
    integrity = await verifyAuditChain(
      Array.isArray(chainRows) ? (chainRows as AuditLogEntry[]) : [],
    );
  }

  return {
    migrationPending,
    logs,
    total: !res.error && typeof res.count === "number" ? res.count : 0,
    page,
    perPage,
    integrity,
  };
});

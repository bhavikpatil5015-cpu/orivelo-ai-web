import { z } from "zod";
import { mcpServerCreateSchema, mcpServerUpdateSchema } from "@/lib/mcp";
import { identity } from "@/server/auth";
import {
  createMcpServer,
  deleteMcpServer,
  listMcpServers,
  refreshMcpServerHealth,
  updateMcpServer,
} from "@/server/mcp-store";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, checkDistributedRateLimit, getClientIp, Problem, route } from "@/server/security";
import { listToolAudit } from "@/server/tool-governance-store";

export const dynamic = "force-dynamic";

const testActionSchema = z.object({
  action: z.literal("test"),
  id: z.string().min(1).max(64),
});

export const GET = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const url = new URL(req.url);
  const includeAudit = url.searchParams.get("audit") === "1";
  const [servers, audit] = await Promise.all([
    listMcpServers(id),
    includeAudit ? listToolAudit(id, 30) : Promise.resolve([]),
  ]);
  return {
    servers,
    ...(includeAudit ? { audit: audit.filter((a) => a.source === "mcp") } : {}),
  };
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("mcp-write", id, 25, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many MCP requests. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const raw = await body(req, z.union([testActionSchema, mcpServerCreateSchema]), 32 * 1024);
  if ("action" in raw && raw.action === "test") {
    const res = await refreshMcpServerHealth(id, raw.id);
    return { ok: res.server.healthStatus === "healthy", server: res.server, latencyMs: res.latencyMs };
  }
  const created = await createMcpServer(id, raw as z.infer<typeof mcpServerCreateSchema>);
  return { ok: true, server: created.server, secretPreview: created.secretPreview };
});

export const PATCH = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("mcp-write", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many MCP updates. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const patch = await body(req, mcpServerUpdateSchema, 32 * 1024);
  const server = await updateMcpServer(id, patch);
  return { ok: true, server };
});

export const DELETE = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const payload = await body(req, z.strictObject({ id: z.string().min(1).max(64) }));
  const deleted = await deleteMcpServer(id, payload.id);
  if (!deleted) throw new Problem(404, "MCP server not found.");
  return { ok: true };
});

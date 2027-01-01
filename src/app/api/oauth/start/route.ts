import { z } from "zod";
import { identity } from "@/server/auth";
import { getOwnedMcpServer } from "@/server/mcp-store";
import { beginOAuthPkceFlow } from "@/server/oauth-store";
import { getOwnedPlugin } from "@/server/plugin-store";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, checkDistributedRateLimit, getClientIp, Problem, route } from "@/server/security";

export const dynamic = "force-dynamic";

const startSchema = z.strictObject({
  targetType: z.enum(["plugin", "mcp"]),
  targetId: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
  authorizationUrl: z.string().url().max(500),
  tokenUrl: z.string().url().max(500),
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().max(512).optional(),
  scopes: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("oauth-start", id, 20, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many OAuth attempts. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const origin = process.env.APP_ORIGIN?.trim();
  if (!origin) {
    throw new Problem(503, "APP_ORIGIN is not configured for OAuth callbacks.", {
      code: "oauth_unconfigured",
    });
  }
  const input = await body(req, startSchema, 16 * 1024);

  // Enforce ownership of the target MCP server or plugin BEFORE creating a durable transaction.
  if (input.targetType === "mcp") {
    const owned = await getOwnedMcpServer(id, input.targetId);
    if (!owned) throw new Problem(404, "Target MCP server not found or not owned by your account.");
  } else {
    const owned = await getOwnedPlugin(id, input.targetId);
    if (!owned) throw new Problem(404, "Target plugin not found or not owned by your account.");
  }

  const redirectUri = `${origin.replace(/\/+$/, "")}/api/oauth/callback`;
  const started = await beginOAuthPkceFlow({
    userId: id,
    ...input,
    redirectUri,
  });
  return { ok: true, ...started, redirectUri };
});

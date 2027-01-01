import { z } from "zod";
import { INTEGRATION_CATALOG } from "@/lib/integration-catalog";
import { validatePluginManifest } from "@/lib/plugins";
import { identity } from "@/server/auth";
import { beginOAuthPkceFlow } from "@/server/oauth-store";
import {
  deletePlugin,
  getOwnedPlugin,
  installPlugin,
  listUserPlugins,
  updatePlugin,
  testCatalogPlugin,
} from "@/server/plugin-store";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, checkDistributedRateLimit, getClientIp, Problem, route } from "@/server/security";
import { listToolAudit } from "@/server/tool-governance-store";

export const dynamic = "force-dynamic";

const installSchema = z.object({
  action: z.literal("install").default("install"),
  manifest: z.unknown(),
  credential: z.string().max(4096).optional(),
  enabled: z.boolean().optional(),
});

const testCatalogSchema = z.object({ action: z.literal("test_catalog"), id: z.string().min(1).max(64) });

const validateSchema = z.object({
  action: z.literal("validate"),
  manifest: z.unknown(),
});

const oauthUrlSchema = z.object({
  action: z.literal("oauth_url"),
  targetId: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
  authorizationUrl: z.string().url().max(500),
  tokenUrl: z.string().url().max(500),
  clientId: z.string().min(1).max(256),
  clientSecret: z.string().max(512).optional(),
  scopes: z.array(z.string().max(128)).max(16).default([]),
});

const patchSchema = z.object({
  id: z.string().min(1).max(64),
  enabled: z.boolean().optional(),
  visibility: z.enum(["private", "public"]).optional(),
  credential: z.string().max(4096).optional(),
  revokeCredential: z.boolean().optional(),
  actionPermissions: z.record(z.string().max(64), z.enum(["allow", "ask", "deny"])).optional(),
});

export const GET = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const url = new URL(req.url);
  const includePublic = url.searchParams.get("marketplace") === "1";
  const includeAudit = url.searchParams.get("audit") === "1";
  const [plugins, audit] = await Promise.all([
    listUserPlugins(id, { includePublic }),
    includeAudit ? listToolAudit(id, 40) : Promise.resolve([]),
  ]);
  return {
    plugins,
    ...(includePublic ? { catalog: INTEGRATION_CATALOG } : {}),
    ...(includeAudit ? { audit: audit.filter((a) => a.source === "plugin") } : {}),
  };
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("plugins-write", id, 25, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many plugin requests. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const payload = await body(req, z.union([testCatalogSchema, validateSchema, oauthUrlSchema, installSchema]), 64 * 1024);
  if (payload.action === "test_catalog") return testCatalogPlugin(id, payload.id, req.signal);
  if (payload.action === "validate") {
    return validatePluginManifest(payload.manifest);
  }
  if (payload.action === "oauth_url") {
    const owned = await getOwnedPlugin(id, payload.targetId);
    if (!owned) throw new Problem(404, "Plugin not found.");
    const origin = process.env.APP_ORIGIN?.trim();
    if (!origin) {
      throw new Problem(503, "APP_ORIGIN is not configured for OAuth callbacks.", {
        code: "oauth_unconfigured",
      });
    }
    const redirectUri = `${origin.replace(/\/+$/, "")}/api/oauth/callback`;
    const started = await beginOAuthPkceFlow({
      userId: id,
      targetType: "plugin",
      targetId: payload.targetId,
      authorizationUrl: payload.authorizationUrl,
      tokenUrl: payload.tokenUrl,
      clientId: payload.clientId,
      clientSecret: payload.clientSecret,
      redirectUri,
      scopes: payload.scopes,
    });
    return { ok: true, ...started, redirectUri };
  }
  const installed = await installPlugin(id, payload.manifest, {
    credential: payload.credential,
    enabled: payload.enabled,
  });
  return { ok: true, plugin: installed.plugin, credentialPreview: installed.credentialPreview };
});

export const PATCH = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const patch = await body(req, patchSchema, 32 * 1024);
  const plugin = await updatePlugin(id, patch);
  return { ok: true, plugin };
});

export const DELETE = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const payload = await body(req, z.strictObject({ id: z.string().min(1).max(64) }));
  const deleted = await deletePlugin(id, payload.id);
  if (!deleted) throw new Problem(404, "Plugin not found.");
  return { ok: true };
});


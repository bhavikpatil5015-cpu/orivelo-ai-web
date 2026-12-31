/**
 * Orivelo AI — Extensible Plugin & Integration SDK Contract (v1)
 *
 * Allows users and developers to integrate arbitrary compatible REST/HTTPS APIs
 * and OAuth services without modifying core application code or hardcoding apps.
 */

import { z } from "zod";
import type { ToolPermissionPolicy, ToolRiskLevel } from "./tools.ts";

export const PLUGIN_SDK_VERSION = "1.0.0";

const idPattern = /^[a-z0-9][a-z0-9_-]{1,47}$/;

export const pluginActionSchema = z.object({
  id: z.string().regex(idPattern),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  /** Relative path starting with "/" appended to the plugin's verified baseUrl. Supports `{param}` substitution. */
  path: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .refine((p) => p.startsWith("/") && !p.startsWith("//") && !p.includes(".."), {
      message: "Action path must start with '/' and must not contain '..' or '//'.",
    }),
  queryParams: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/)).max(20).optional(),
  bodyMode: z.enum(["none", "json"]).default("none"),
  riskLevel: z.enum(["low", "medium", "high", "critical"]).optional(),
  defaultPermission: z.enum(["allow", "ask", "deny"]).optional(),
  idempotent: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(20000).optional(),
  inputSchema: z.object({
    type: z.literal("object"),
    properties: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
    required: z.array(z.string()).max(32).optional(),
    additionalProperties: z.boolean().optional(),
  }),
  /** Optional dot-path (e.g. "data.items") to select a focused slice of the JSON response. */
  responsePath: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
    .optional(),
});

export const pluginAuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({
    type: z.literal("bearer"),
    label: z.string().max(60).optional(),
  }),
  z.object({
    type: z.literal("api_key"),
    headerName: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .default("X-API-Key"),
    prefix: z.string().max(24).optional(),
    label: z.string().max(60).optional(),
  }),
  z.object({
    type: z.literal("oauth2"),
    authorizationUrl: z.string().url().max(500),
    tokenUrl: z.string().url().max(500),
    scopes: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
    clientId: z.string().trim().max(256).optional(),
    pkceRequired: z.boolean().default(true),
  }),
]);

export const oriveloPluginManifestSchema = z.object({
  sdkVersion: z.literal("1.0.0").default("1.0.0"),
  id: z.string().regex(idPattern),
  name: z.string().trim().min(1).max(80),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/).default("1.0.0"),
  description: z.string().trim().min(1).max(400),
  visibility: z.enum(["private", "public"]).default("private"),
  baseUrl: z.string().url().max(400),
  author: z.string().trim().max(80).optional(),
  homepage: z.string().url().max(400).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(10).default([]),
  auth: pluginAuthSchema.default({ type: "none" }),
  actions: z.array(pluginActionSchema).min(1).max(24),
});

export type OriveloPluginManifest = z.infer<typeof oriveloPluginManifestSchema>;
export type OriveloPluginAction = z.infer<typeof pluginActionSchema>;
export type OriveloPluginAuth = z.infer<typeof pluginAuthSchema>;

export interface PluginPublicRecord {
  id: string;
  manifest: OriveloPluginManifest;
  enabled: boolean;
  visibility: "private" | "public";
  ownerId: string;
  isOwner: boolean;
  hasCredential: boolean;
  credentialPreview: string | null;
  oauthExpiresAt: string | null;
  oauthScopes?: string[];
  oauthConnected?: boolean;
  actionPermissions: Record<string, ToolPermissionPolicy>;
  usageCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export function inferActionRisk(action: OriveloPluginAction): ToolRiskLevel {
  if (action.riskLevel) return action.riskLevel;
  if (action.method === "DELETE") return "high";
  if (action.method === "POST" || action.method === "PUT" || action.method === "PATCH") {
    return "medium";
  }
  return "low";
}

export function inferActionDefaultPermission(action: OriveloPluginAction): ToolPermissionPolicy {
  if (action.defaultPermission) return action.defaultPermission;
  return action.method === "GET" ? "allow" : "ask";
}

export function validatePluginManifest(
  raw: unknown,
): { ok: true; manifest: OriveloPluginManifest } | { ok: false; errors: string[] } {
  const parsed = oriveloPluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "manifest"}: ${i.message}`),
    };
  }
  const m = parsed.data;
  const seen = new Set<string>();
  const errors: string[] = [];
  if (!m.baseUrl.startsWith("https://")) {
    errors.push("baseUrl: Plugin API endpoints must use HTTPS.");
  }
  if (m.auth.type === "oauth2") {
    if (!m.auth.authorizationUrl.startsWith("https://")) {
      errors.push("auth.authorizationUrl: Must use HTTPS.");
    }
    if (!m.auth.tokenUrl.startsWith("https://")) {
      errors.push("auth.tokenUrl: Must use HTTPS.");
    }
  }
  for (const action of m.actions) {
    if (seen.has(action.id)) {
      errors.push(`actions.${action.id}: Duplicate action id.`);
    }
    seen.add(action.id);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, manifest: m };
}

export function pluginToolName(pluginId: string, actionId: string): string {
  return `plugin.${pluginId.toLowerCase()}.${actionId.toLowerCase()}`;
}

/**
 * Orivelo AI — Model Context Protocol (MCP) Shared Contracts
 *
 * Standards-aligned remote MCP protocol types (JSON-RPC 2.0, Streamable HTTP
 * protocol version 2025-03-26, and explicit secure remote bridge mode).
 */

import { z } from "zod";
import type { ToolPermissionPolicy } from "./tools.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export const mcpTransportSchema = z.enum(["remote-http", "remote-bridge"]);
export type McpTransport = z.infer<typeof mcpTransportSchema>;

export const mcpAuthTypeSchema = z.enum(["none", "bearer", "header", "oauth"]);
export type McpAuthType = z.infer<typeof mcpAuthTypeSchema>;

export const mcpPermissionSchema = z.enum(["allow", "ask", "deny"]);

export const mcpServerCreateSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,47}$/).optional(),
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().url().max(500),
  transport: mcpTransportSchema.default("remote-http"),
  authType: mcpAuthTypeSchema.default("none"),
  authHeaderName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .optional(),
  authToken: z.string().max(4096).optional(),
  oauthClientId: z.string().trim().max(256).optional(),
  oauthAuthorizeUrl: z.string().trim().url().max(500).optional(),
  oauthTokenUrl: z.string().trim().url().max(500).optional(),
  oauthScopes: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  defaultPermission: mcpPermissionSchema.default("ask"),
  toolPermissions: z.record(z.string().max(120), mcpPermissionSchema).default({}),
  enabled: z.boolean().default(true),
  description: z.string().trim().max(300).optional(),
});

export const mcpServerUpdateSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().url().max(500).optional(),
  transport: mcpTransportSchema.optional(),
  authType: mcpAuthTypeSchema.optional(),
  authHeaderName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .optional(),
  authToken: z.string().max(4096).optional(),
  clearAuth: z.boolean().optional(),
  defaultPermission: mcpPermissionSchema.optional(),
  toolPermissions: z.record(z.string().max(120), mcpPermissionSchema).optional(),
  enabled: z.boolean().optional(),
  description: z.string().trim().max(300).optional(),
});

export interface McpDiscoveredTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
    [key: string]: unknown;
  };
  permission: ToolPermissionPolicy;
}

export interface McpDiscoveredResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpDiscoveredPrompt {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpServerPublic {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  authType: McpAuthType;
  authHeaderName?: string;
  hasSecret: boolean;
  secretPreview: string | null;
  oauthConfigured: boolean;
  oauthExpiresAt?: string | null;
  oauthScopes?: string[];
  oauthConnected?: boolean;
  defaultPermission: ToolPermissionPolicy;
  toolPermissions: Record<string, ToolPermissionPolicy>;
  enabled: boolean;
  description?: string;
  healthStatus: "unknown" | "healthy" | "degraded" | "offline" | "auth_required";
  lastCheckedAt?: string;
  lastError?: string;
  protocolVersion?: string;
  tools: McpDiscoveredTool[];
  resources: McpDiscoveredResource[];
  prompts: McpDiscoveredPrompt[];
  createdAt: string;
  updatedAt: string;
}

export function sanitizeMcpToolName(serverId: string, toolName: string): string {
  const s = serverId.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 32);
  const t = toolName.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 48);
  return `mcp.${s}.${t}`;
}

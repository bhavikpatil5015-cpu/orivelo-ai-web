/**
 * Orivelo AI — Shared Admin Types, RBAC Matrix & Formatters (Browser-Safe)
 */

export type AdminRole = "super_admin" | "admin" | "developer" | "support";

export type AdminPermission =
  | "overview:read"
  | "users:read"
  | "users:write"
  | "users:suspend"
  | "roles:manage"
  | "providers:read"
  | "providers:write"
  | "billing:read"
  | "billing:write"
  | "kill_switch:toggle"
  | "paid_inference:manage"
  | "incidents:read"
  | "incidents:write"
  | "integrations:read"
  | "integrations:write"
  | "security:read"
  | "security:write"
  | "deployments:read"
  | "deployments:write"
  | "audit:read"
  | "settings:read"
  | "settings:write"
  | "limits:write";

export const ADMIN_ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: "Super Admin",
  admin: "Admin",
  developer: "Developer",
  support: "Support",
};

export const ADMIN_ROLE_RANK: Record<AdminRole, number> = {
  super_admin: 4,
  admin: 3,
  developer: 2,
  support: 1,
};

export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  super_admin: [
    "overview:read",
    "users:read",
    "users:write",
    "users:suspend",
    "roles:manage",
    "providers:read",
    "providers:write",
    "billing:read",
    "billing:write",
    "kill_switch:toggle",
    "paid_inference:manage",
    "incidents:read",
    "incidents:write",
    "integrations:read",
    "integrations:write",
    "security:read",
    "security:write",
    "deployments:read",
    "deployments:write",
    "audit:read",
    "settings:read",
    "settings:write",
    "limits:write",
  ],
  admin: [
    "overview:read",
    "users:read",
    "users:write",
    "users:suspend",
    "providers:read",
    "providers:write",
    "billing:read",
    "billing:write",
    "kill_switch:toggle",
    "incidents:read",
    "incidents:write",
    "integrations:read",
    "integrations:write",
    "security:read",
    "security:write",
    "deployments:read",
    "audit:read",
    "settings:read",
    "limits:write",
  ],
  developer: [
    "overview:read",
    "providers:read",
    "incidents:read",
    "incidents:write",
    "integrations:read",
    "deployments:read",
    "audit:read",
  ],
  support: [
    "overview:read",
    "users:read",
    "incidents:read",
    "integrations:read",
  ],
};

export function hasAdminPermission(role: AdminRole, permission: AdminPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function isPrivilegedRole(role: AdminRole): boolean {
  return role === "super_admin" || role === "admin";
}

export type AdminSectionId =
  | "overview"
  | "users"
  | "providers"
  | "billing"
  | "incidents"
  | "integrations"
  | "security"
  | "deployments"
  | "audit"
  | "settings";

export interface AdminSessionInfo {
  userId: string;
  email: string;
  name: string;
  role: AdminRole;
  source: "env" | "database" | "env+database";
  permissions: AdminPermission[];
  mfa: {
    enforced: boolean;
    requiredForRole: boolean;
    currentLevel: "aal1" | "aal2" | null;
    hasVerifiedFactor: boolean;
    needsEnrollment: boolean;
    needsVerification: boolean;
  };
  adminHost: string | null;
}

export function formatInr(amount: number | null | undefined, digits = 2): string {
  const safe = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(safe);
  } catch {
    return `₹${safe.toFixed(digits)}`;
  }
}

export function formatCompactNumber(value: number | null | undefined): string {
  const safe = typeof value === "number" && Number.isFinite(value) ? value : 0;
  if (Math.abs(safe) >= 1_000_000) return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (Math.abs(safe) >= 1_000) return `${(safe / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return safe.toLocaleString("en-IN");
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return diffSec <= 5 ? "Just now" : `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

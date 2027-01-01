"use client";

import { useCallback, useEffect, useState } from "react";
import { Eye, RefreshCw, Search, Shield, Users } from "lucide-react";
import {
  ADMIN_ROLE_LABELS,
  formatRelativeTime,
  type AdminPermission,
  type AdminRole,
} from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DetailModal,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  Pagination,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface AdminUserRow {
  id: string;
  email: string;
  name: string;
  provider: string;
  emailVerified: boolean;
  suspended: boolean;
  suspendedReason: string | null;
  dailyLimitOverride: number | null;
  concurrentLimitOverride: number | null;
  monthlyBudgetInrOverride: number | null;
  role: AdminRole | null;
  roleLabel: string;
  tasksTotal: number;
  tasksFailed: number;
  activeAt: string | null;
  lastSignInAt: string | null;
  createdAt: string;
}

interface InspectPayload {
  user: {
    id: string;
    email: string;
    name: string;
    provider: string;
    emailVerified: boolean;
    createdAt: string;
    lastSignInAt: string | null;
    role: AdminRole | null;
    control: {
      suspended?: boolean;
      suspended_reason?: string | null;
      daily_limit_override?: number | null;
      concurrent_limit_override?: number | null;
      monthly_budget_inr_override?: number | null;
      notes?: string | null;
    } | null;
  };
  diagnostics: {
    recentTasks: Array<{ id: string; kind: string; status: string; created_at: string }>;
    usageSampleCount: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    mcpServers: Array<{ id: string; name: string; enabled: boolean; health_status: string }>;
    plugins: Array<{ id: string; enabled: boolean; visibility: string; usage_count: number }>;
    privacyNotice: string;
  };
}

export function UsersView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [rows, setRows] = useState<AdminUserRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [roleFilter, setRoleFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [migrationPending, setMigrationPending] = useState(false);

  const [inspected, setInspected] = useState<InspectPayload | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);

  const [reason, setReason] = useState("");
  const [dailyOverride, setDailyOverride] = useState("");
  const [concurrentOverride, setConcurrentOverride] = useState("");
  const [budgetOverride, setBudgetOverride] = useState("");
  const [selectedRole, setSelectedRole] = useState<string>("none");

  const [confirmAction, setConfirmAction] = useState<
    | null
    | { type: "suspend"; user: AdminUserRow }
    | { type: "restore"; user: AdminUserRow }
    | { type: "revoke_sessions"; user: AdminUserRow }
    | { type: "set_role"; user: AdminUserRow; role: string }
  >(null);
  const [mutating, setMutating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({
        page: String(page),
        perPage: "25",
        status,
        role: roleFilter,
        ...(q.trim() ? { q: q.trim() } : {}),
      });
      const res = (await api(userId, `admin/users?${qs.toString()}`)) as {
        users: AdminUserRow[];
        total: number;
        migrationPending: boolean;
      };
      setRows(res.users);
      setTotal(res.total);
      setMigrationPending(res.migrationPending);
    } catch (err) {
      setError((err as Error).message || "Unable to load users.");
    } finally {
      setLoading(false);
    }
  }, [userId, page, q, status, roleFilter]);

  useEffect(() => {
    let live = true;
    const qs = new URLSearchParams({
      page: String(page),
      perPage: "25",
      status,
      role: roleFilter,
      ...(q.trim() ? { q: q.trim() } : {}),
    });
    api(userId, `admin/users?${qs.toString()}`)
      .then((raw) => {
        if (!live) return;
        const res = raw as {
          users: AdminUserRow[];
          total: number;
          migrationPending: boolean;
        };
        setRows(res.users);
        setTotal(res.total);
        setMigrationPending(res.migrationPending);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load users.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId, page, q, status, roleFilter]);

  async function inspectUser(u: AdminUserRow) {
    setInspectBusy(true);
    setNotice("");
    try {
      const res = (await api(userId, `admin/users?inspect=${encodeURIComponent(u.id)}`)) as InspectPayload;
      setInspected(res);
      setDailyOverride(
        res.user.control?.daily_limit_override != null
          ? String(res.user.control.daily_limit_override)
          : "",
      );
      setConcurrentOverride(
        res.user.control?.concurrent_limit_override != null
          ? String(res.user.control.concurrent_limit_override)
          : "",
      );
      setBudgetOverride(
        res.user.control?.monthly_budget_inr_override != null
          ? String(res.user.control.monthly_budget_inr_override)
          : "",
      );
      setSelectedRole(res.user.role ?? "none");
      setReason("");
    } catch (err) {
      setError((err as Error).message || "Unable to inspect account.");
    } finally {
      setInspectBusy(false);
    }
  }

  async function saveLimits() {
    if (!inspected) return;
    setMutating(true);
    setNotice("");
    try {
      await api(userId, "admin/users", "PATCH", {
        action: "update_limits",
        userId: inspected.user.id,
        dailyLimitOverride: dailyOverride.trim() ? Number(dailyOverride) : null,
        concurrentLimitOverride: concurrentOverride.trim() ? Number(concurrentOverride) : null,
        monthlyBudgetInrOverride: budgetOverride.trim() ? Number(budgetOverride) : null,
      });
      setNotice("Per-user limits updated.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Failed to save limits.");
    } finally {
      setMutating(false);
    }
  }

  async function runConfirmed() {
    if (!confirmAction) return;
    setMutating(true);
    setError("");
    setNotice("");
    try {
      const cleanReason = reason.trim() || "Administrative action from Orivelo Console";
      if (confirmAction.type === "suspend") {
        await api(userId, "admin/users", "PATCH", {
          action: "suspend",
          userId: confirmAction.user.id,
          reason: cleanReason.length >= 5 ? cleanReason : "Suspended by administrator",
          confirm: "SUSPEND",
        });
        setNotice(`Account suspended: ${confirmAction.user.email}`);
      } else if (confirmAction.type === "restore") {
        await api(userId, "admin/users", "PATCH", {
          action: "restore",
          userId: confirmAction.user.id,
          reason: cleanReason,
        });
        setNotice(`Account restored: ${confirmAction.user.email}`);
      } else if (confirmAction.type === "revoke_sessions") {
        await api(userId, "admin/users", "PATCH", {
          action: "revoke_sessions",
          userId: confirmAction.user.id,
          reason: cleanReason.length >= 5 ? cleanReason : "Session revoked for security",
          confirm: "REVOKE",
        });
        setNotice(`Active sessions revoked for ${confirmAction.user.email}`);
      } else if (confirmAction.type === "set_role") {
        await api(userId, "admin/users", "PATCH", {
          action: "set_role",
          userId: confirmAction.user.id,
          role: confirmAction.role,
          reason: cleanReason.length >= 5 ? cleanReason : "RBAC role update by Super Admin",
          confirm: "CHANGE_ROLE",
        });
        setNotice(`Role updated to ${confirmAction.role} for ${confirmAction.user.email}`);
      }
      setConfirmAction(null);
      setInspected(null);
      await load();
    } catch (err) {
      setError((err as Error).message || "Action failed.");
      setConfirmAction(null);
    } finally {
      setMutating(false);
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Account Administration"
        title="Users & Roles"
        description="Inspect accounts with privacy-preserving diagnostics, manage quotas and roles, suspend/restore with recorded reasons, and revoke sessions."
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </Button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {notice && (
        <div className="adm-banner adm-banner-success" role="status">
          {notice}
        </div>
      )}
      <MigrationNotice show={migrationPending} />

      <div className="adm-filter-bar">
        <div className="adm-search-box">
          <Search size={14} />
          <input
            className="field"
            placeholder="Search email, name, or UUID…"
            value={q}
            onChange={(e) => {
              setPage(1);
              setQ(e.target.value);
            }}
          />
        </div>
        <select
          className="field"
          value={status}
          onChange={(e) => {
            setPage(1);
            setStatus(e.target.value);
          }}
        >
          <option value="all">Status: All</option>
          <option value="active">Active</option>
          <option value="suspended">Suspended</option>
          <option value="unverified">Unverified</option>
        </select>
        <select
          className="field"
          value={roleFilter}
          onChange={(e) => {
            setPage(1);
            setRoleFilter(e.target.value);
          }}
        >
          <option value="all">Role: All</option>
          <option value="admin">Any Admin Role</option>
          <option value="super_admin">Super Admin</option>
          <option value="admin">Admin</option>
          <option value="developer">Developer</option>
          <option value="support">Support</option>
        </select>
      </div>

      {loading && rows.length === 0 ? (
        <LoadingBlock label="Loading user directory…" />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<Users size={18} />}
          title="No matching accounts"
          description="Try clearing search or filter criteria."
        />
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Role</th>
                <th>Status</th>
                <th>Tasks (Failed)</th>
                <th>Last sign-in</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div className="adm-cell-primary">{u.name}</div>
                    <div className="adm-cell-sub">{u.email}</div>
                  </td>
                  <td>
                    <StatusBadge tone={u.role ? "accent" : "neutral"}>
                      {u.role ? ADMIN_ROLE_LABELS[u.role] : "User"}
                    </StatusBadge>
                  </td>
                  <td>
                    {u.suspended ? (
                      <StatusBadge tone="danger">Suspended</StatusBadge>
                    ) : u.emailVerified ? (
                      <StatusBadge tone="success">Active</StatusBadge>
                    ) : (
                      <StatusBadge tone="warn">Unverified</StatusBadge>
                    )}
                  </td>
                  <td className="adm-mono">
                    {u.tasksTotal} ({u.tasksFailed})
                  </td>
                  <td className="adm-muted">{formatRelativeTime(u.lastSignInAt || u.createdAt)}</td>
                  <td>
                    <div className="adm-row-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={inspectBusy}
                        onClick={() => void inspectUser(u)}
                      >
                        <Eye size={13} /> Inspect
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pagination page={page} perPage={25} total={total} onChange={setPage} />

      <DetailModal
        open={Boolean(inspected)}
        title={inspected ? inspected.user.name : ""}
        subtitle={inspected ? `${inspected.user.email} · ${inspected.user.id}` : ""}
        onClose={() => setInspected(null)}
      >
        {inspected && (
          <div className="adm-stack">
            <div className="adm-banner adm-banner-neutral">
              <Shield size={14} />
              <span>{inspected.diagnostics.privacyNotice}</span>
            </div>

            <div className="adm-meta-grid">
              <div>
                <span>Auth provider</span>
                <strong>{inspected.user.provider}</strong>
              </div>
              <div>
                <span>Sampled usage tokens</span>
                <strong>
                  {(
                    inspected.diagnostics.totalInputTokens +
                    inspected.diagnostics.totalOutputTokens
                  ).toLocaleString("en-IN")}
                </strong>
              </div>
              <div>
                <span>MCP servers</span>
                <strong>{inspected.diagnostics.mcpServers.length}</strong>
              </div>
              <div>
                <span>Installed plugins</span>
                <strong>{inspected.diagnostics.plugins.length}</strong>
              </div>
            </div>

            {can("users:write") && (
              <div className="adm-subpanel">
                <h4>Per-user usage limit overrides</h4>
                <div className="adm-form-row">
                  <label>
                    <span>Daily runs</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="Global default"
                      value={dailyOverride}
                      onChange={(e) => setDailyOverride(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Concurrent</span>
                    <input
                      className="field"
                      type="number"
                      min={1}
                      max={16}
                      placeholder="Global default"
                      value={concurrentOverride}
                      onChange={(e) => setConcurrentOverride(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Monthly INR cap</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="Disabled"
                      value={budgetOverride}
                      onChange={(e) => setBudgetOverride(e.target.value)}
                    />
                  </label>
                </div>
                <Button type="button" variant="accent" size="sm" disabled={mutating} onClick={() => void saveLimits()}>
                  Save overrides
                </Button>
              </div>
            )}

            {(can("users:suspend") || can("roles:manage")) && (
              <div className="adm-subpanel">
                <h4>Moderation, sessions &amp; RBAC</h4>
                <label style={{ display: "grid", gap: 6, fontSize: 12.5 }}>
                  <span>Recorded reason (required for audit log)</span>
                  <input
                    className="field"
                    placeholder="Reason for suspension, restoration, session revocation, or role change…"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </label>
                <div className="adm-btn-group">
                  {can("users:suspend") && (
                    <>
                      {inspected.user.control?.suspended ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setConfirmAction({
                              type: "restore",
                              user: rows.find((r) => r.id === inspected.user.id) ?? {
                                id: inspected.user.id,
                                email: inspected.user.email,
                                name: inspected.user.name,
                                provider: inspected.user.provider,
                                emailVerified: inspected.user.emailVerified,
                                suspended: true,
                                suspendedReason: null,
                                dailyLimitOverride: null,
                                concurrentLimitOverride: null,
                                monthlyBudgetInrOverride: null,
                                role: inspected.user.role,
                                roleLabel: "User",
                                tasksTotal: 0,
                                tasksFailed: 0,
                                activeAt: null,
                                lastSignInAt: inspected.user.lastSignInAt,
                                createdAt: inspected.user.createdAt,
                              },
                            })
                          }
                        >
                          Restore account
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          disabled={inspected.user.id === userId}
                          onClick={() => {
                            const match = rows.find((r) => r.id === inspected.user.id);
                            if (match) setConfirmAction({ type: "suspend", user: match });
                          }}
                        >
                          Suspend account
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const match = rows.find((r) => r.id === inspected.user.id);
                          if (match) setConfirmAction({ type: "revoke_sessions", user: match });
                        }}
                      >
                        Revoke all sessions
                      </Button>
                    </>
                  )}
                </div>

                {can("roles:manage") && (
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
                    <select
                      className="field"
                      style={{ maxWidth: 200 }}
                      value={selectedRole}
                      onChange={(e) => setSelectedRole(e.target.value)}
                    >
                      <option value="none">No admin role</option>
                      <option value="support">Support</option>
                      <option value="developer">Developer</option>
                      <option value="admin">Admin</option>
                      <option value="super_admin">Super Admin</option>
                    </select>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const match = rows.find((r) => r.id === inspected.user.id);
                        if (match) {
                          setConfirmAction({ type: "set_role", user: match, role: selectedRole });
                        }
                      }}
                    >
                      Update role
                    </Button>
                  </div>
                )}
              </div>
            )}

            <div className="adm-subpanel">
              <h4>Recent task statuses (metadata only)</h4>
              {inspected.diagnostics.recentTasks.length === 0 ? (
                <p className="adm-muted" style={{ margin: 0, fontSize: 13 }}>No tasks recorded.</p>
              ) : (
                <div className="adm-list">
                  {inspected.diagnostics.recentTasks.slice(0, 8).map((t) => (
                    <div className="adm-list-row" key={t.id}>
                      <span className="adm-mono">{t.kind}</span>
                      <span className="adm-muted">{formatRelativeTime(t.created_at)}</span>
                      <StatusBadge tone={t.status === "failed" ? "danger" : t.status === "done" ? "success" : "neutral"}>
                        {t.status}
                      </StatusBadge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </DetailModal>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.type === "suspend"
            ? "Suspend user account?"
            : confirmAction?.type === "restore"
              ? "Restore user account?"
              : confirmAction?.type === "revoke_sessions"
                ? "Revoke all active sessions?"
                : "Change administrator role?"
        }
        description={
          confirmAction?.type === "suspend"
            ? `Suspending ${confirmAction.user.email} blocks sign-in and inference immediately.`
            : confirmAction?.type === "revoke_sessions"
              ? `Forces ${confirmAction.user.email} to sign out across all devices.`
              : confirmAction?.type === "set_role"
                ? `Sets role for ${confirmAction.user.email} to "${confirmAction.role}".`
                : `Restores access for ${confirmAction?.user.email ?? ""}.`
        }
        destructive={confirmAction?.type === "suspend" || confirmAction?.type === "revoke_sessions" || confirmAction?.type === "set_role"}
        requiredText={
          confirmAction?.type === "suspend"
            ? "SUSPEND"
            : confirmAction?.type === "revoke_sessions"
              ? "REVOKE"
              : confirmAction?.type === "set_role"
                ? "CHANGE_ROLE"
                : undefined
        }
        busy={mutating}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => runConfirmed()}
      />
    </div>
  );
}

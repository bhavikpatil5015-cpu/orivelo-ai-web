"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Bell,
  Check,
  Clock,
  Copy,
  KeyRound,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { api } from "@/lib/cloud";
import {
  formatScheduleLabel,
  type AutomationCreateInput,
  type AutomationTemplate,
  type ParsedAutomationDraft,
  type ScheduleConfig,
} from "@/lib/automations";
import { useSignal } from "../realtime";
import { AutomationEditorModal } from "./automation-editor-modal";

interface Summary {
  total: number;
  active: number;
  paused: number;
  disabled: number;
  running: number;
  awaitingApproval: number;
  completed: number;
  failed: number;
  deadLetter: number;
  unreadNotifications: number;
  killSwitch: boolean;
  globalMaxConcurrent: number;
}

interface AutomationRecord {
  id: string;
  name: string;
  description: string;
  instructions: string;
  template_id: AutomationCreateInput["templateId"];
  status: "active" | "paused" | "disabled";
  trigger_type: AutomationCreateInput["triggerType"];
  schedule_config: ScheduleConfig;
  timezone: string;
  event_conditions: AutomationCreateInput["eventConditions"];
  capabilities: AutomationCreateInput["capabilities"];
  required_tools: AutomationCreateInput["requiredTools"];
  target_ref: AutomationCreateInput["targetRef"];
  permissions: AutomationCreateInput["permissions"];
  notifications: AutomationCreateInput["notifications"];
  hooks: AutomationCreateInput["hooks"];
  budget: AutomationCreateInput["budget"];
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  total_runs: number;
  success_count: number;
  failure_count: number;
  updated_at: string;
}

interface RunRecord {
  id: string;
  automation_id: string;
  status: string;
  trigger_source: string;
  attempt: number;
  max_attempts: number;
  started_at: string | null;
  finished_at: string | null;
  checkpoint?: Record<string, unknown> | null;
  output_summary: string | null;
  error_message: string | null;
  runtime_limitation: string | null;
  neurons_estimated: number;
  duration_ms: number | null;
  created_at: string;
}

interface RunStepRecord {
  id: string;
  step_index: number;
  phase: string;
  name: string;
  status: string;
  detail: string;
  duration_ms: number | null;
}

interface NotificationRecord {
  id: string;
  automation_id: string | null;
  run_id: string | null;
  kind: string;
  severity: string;
  title: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

interface Capabilities {
  workersAiAvailable?: boolean;
  webSearchConfigured: boolean;
  githubConfigured: boolean;
  webhookHmacConfigured: boolean;
  dispatchSecretConfigured: boolean;
  shellRuntimeAvailable: boolean;
}

type Tab = "mine" | "templates" | "history" | "notifications";

function statusPillClass(status: string): string {
  switch (status) {
    case "active":
    case "completed":
      return "pill pill-success";
    case "running":
    case "queued":
      return "pill pill-accent";
    case "paused":
    case "awaiting_approval":
      return "pill pill-warning";
    case "failed":
    case "dead_letter":
    case "disabled":
      return "pill pill-danger";
    default:
      return "pill";
  }
}

export function AutomationsDashboard({ userId }: { userId: string }) {
  const signalRev = useSignal(userId, "operations");
  const [tab, setTab] = useState<Tab>("mine");
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [summary, setSummary] = useState<Summary>({
    total: 0,
    active: 0,
    paused: 0,
    disabled: 0,
    running: 0,
    awaitingApproval: 0,
    completed: 0,
    failed: 0,
    deadLetter: 0,
    unreadNotifications: 0,
    killSwitch: false,
    globalMaxConcurrent: 6,
  });
  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [automationNames, setAutomationNames] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [templates, setTemplates] = useState<AutomationTemplate[]>([]);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [suggestionsDisabled, setSuggestionsDisabled] = useState(() => {
    try {
      return (
        typeof localStorage !== "undefined" &&
        localStorage.getItem(`orivelo:auto-suggestions-disabled:${userId}`) === "1"
      );
    } catch {
      return false;
    }
  });
  const [confirmPauseAll, setConfirmPauseAll] = useState(false);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [nlPrompt, setNlPrompt] = useState("");
  const [interpreting, setInterpreting] = useState(false);
  const [draftPreview, setDraftPreview] = useState<ParsedAutomationDraft | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState<AutomationRecord | null>(null);
  const [editorInitial, setEditorInitial] = useState<Partial<AutomationCreateInput> | undefined>();
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [newWebhookToken, setNewWebhookToken] = useState<{ name: string; token: string; url: string } | null>(null);
  const [selectedRun, setSelectedRun] = useState<{ run: RunRecord; steps: RunStepRecord[] } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadSeqRef = useRef(0);

  const notify = (msg: string) => {
    clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => setToast(""), 3500);
  };

  useEffect(() => {
    return () => clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (!selectedRun) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setSelectedRun(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedRun]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const qs = new URLSearchParams();
      if (debouncedSearch) qs.set("search", debouncedSearch);
      if (statusFilter !== "all") qs.set("status", statusFilter);
      const data = (await api(
        userId,
        `automations${qs.toString() ? `?${qs.toString()}` : ""}`,
        "GET",
      )) as {
        summary: Summary;
        automations: AutomationRecord[];
        automationNames?: Record<string, string>;
        runs: RunRecord[];
        notifications: NotificationRecord[];
        templates: AutomationTemplate[];
        capabilities: Capabilities;
        isAdmin: boolean;
      };
      // Discard out-of-order stale responses so rapid searches/filters never regress UI.
      if (seq !== loadSeqRef.current) return;
      setError("");
      setHasLoaded(true);
      setSummary(data.summary);
      setAutomations(data.automations);
      if (data.automationNames) {
        setAutomationNames((prev) => ({ ...prev, ...data.automationNames }));
      }
      setRuns(data.runs);
      setNotifications(data.notifications);
      setTemplates(data.templates);
      setCapabilities(data.capabilities);
      setIsAdmin(data.isAdmin);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      // Preserve previously loaded cloud data — never wipe with empty defaults.
      setError(err instanceof Error ? err.message : "Failed to load automations.");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [userId, debouncedSearch, statusFilter]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (active) void load();
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load, signalRev]);

  // Fallback visible-tab polling ONLY while runs are actively queued/running so
  // status stays synchronized even if Supabase Realtime drops on mobile networks.
  useEffect(() => {
    if (!hasLoaded || summary.running <= 0) return;
    const id = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) {
        void load();
      }
    }, 10_000);
    return () => clearInterval(id);
  }, [hasLoaded, summary.running, load]);

  async function handleInterpret(e: React.FormEvent) {
    e.preventDefault();
    if (!nlPrompt.trim()) return;
    setInterpreting(true);
    setError("");
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const res = (await api(userId, "automations", "POST", {
        action: "interpret",
        prompt: nlPrompt.trim(),
        timezone: tz,
        useAi: true,
      })) as ParsedAutomationDraft;
      setDraftPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not interpret prompt.");
    } finally {
      setInterpreting(false);
    }
  }

  async function handleSaveAutomation(payload: AutomationCreateInput) {
    setSaving(true);
    try {
      if (editingRecord) {
        await api(userId, `automations/${editingRecord.id}`, "PATCH", payload);
        notify(`Updated "${payload.name}"`);
      } else {
        const res = (await api(userId, "automations", "POST", {
          action: "create",
          automation: payload,
        })) as { automation: AutomationRecord; webhookToken?: string };
        if (res.webhookToken) {
          setNewWebhookToken({
            name: res.automation.name,
            token: res.webhookToken,
            url: `${window.location.origin}/api/automations/webhooks/${res.automation.id}`,
          });
        }
        notify(`Created "${payload.name}"`);
      }
      setEditorOpen(false);
      setEditingRecord(null);
      setEditorInitial(undefined);
      setDraftPreview(null);
      setNlPrompt("");
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus(a: AutomationRecord, next: "active" | "paused" | "disabled") {
    setBusyId(a.id);
    try {
      await api(userId, `automations/${a.id}`, "PATCH", { status: next });
      notify(`${a.name}: ${next}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Status update failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunNow(a: AutomationRecord) {
    setBusyId(a.id);
    try {
      const res = (await api(userId, `automations/${a.id}/run`, "POST", {
        idempotencyKey: `ui:${a.id}:${crypto.randomUUID()}`,
      })) as { status?: string; run?: { status?: string } };
      notify(`Executed "${a.name}" → ${res.status ?? res.run?.status ?? "queued"}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Run failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDuplicate(a: AutomationRecord) {
    setBusyId(a.id);
    try {
      await api(userId, `automations/${a.id}`, "POST", { action: "duplicate" });
      notify(`Duplicated "${a.name}"`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Duplicate failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRotateWebhook(a: AutomationRecord) {
    setBusyId(a.id);
    try {
      const res = (await api(userId, `automations/${a.id}`, "PATCH", {
        rotateWebhookToken: true,
      })) as { webhookToken?: string };
      if (res.webhookToken) {
        setNewWebhookToken({
          name: a.name,
          token: res.webhookToken,
          url: `${window.location.origin}/api/automations/webhooks/${a.id}`,
        });
        notify(`Rotated webhook token for "${a.name}"`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rotate webhook token.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(a: AutomationRecord) {
    setBusyId(a.id);
    try {
      await api(userId, `automations/${a.id}`, "DELETE");
      setConfirmDeleteId(null);
      notify(`Deleted "${a.name}"`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function inspectRun(runId: string) {
    try {
      const detail = (await api(userId, `automations/runs/${runId}`, "GET")) as {
        run: RunRecord;
        steps: RunStepRecord[];
      };
      setSelectedRun(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load run logs.");
    }
  }

  async function handleRunAction(runId: string, action: "cancel" | "approve" | "reject" | "retry") {
    setBusyId(runId);
    try {
      await api(userId, `automations/runs/${runId}`, "POST", { action });
      notify(`Run ${action} completed.`);
      await load();
      if (selectedRun?.run.id === runId) {
        await inspectRun(runId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `Run ${action} failed.`);
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkNotificationRead(notificationIds?: string[]) {
    try {
      await api(userId, "automations", "POST", {
        action: "mark_notifications_read",
        ...(notificationIds ? { notificationIds } : {}),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to mark notifications read.");
    }
  }

  async function handleKillSwitchToggle() {
    try {
      await api(userId, "automations/admin", "PATCH", {
        killSwitch: !summary.killSwitch,
        killSwitchReason: !summary.killSwitch ? "Paused by administrator from dashboard." : "",
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to toggle kill switch.");
    }
  }

  function handleToggleSuggestions() {
    setSuggestionsDisabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(
          `orivelo:auto-suggestions-disabled:${userId}`,
          next ? "1" : "0",
        );
      } catch {
        /* Ignore storage errors */
      }
      return next;
    });
  }

  async function handlePauseAll() {
    try {
      await api(userId, "automations", "POST", { action: "pause_all" });
      setConfirmPauseAll(false);
      await load();
    } catch (err) {
      setConfirmPauseAll(false);
      setError(err instanceof Error ? err.message : "Failed to pause all automations.");
    }
  }

  function openEdit(a: AutomationRecord) {
    setEditingRecord(a);
    setEditorInitial({
      name: a.name,
      description: a.description,
      instructions: a.instructions,
      templateId: a.template_id,
      status: a.status,
      triggerType: a.trigger_type,
      scheduleConfig: a.schedule_config,
      timezone: a.timezone,
      eventConditions: a.event_conditions,
      capabilities: a.capabilities,
      requiredTools: a.required_tools,
      targetRef: a.target_ref,
      permissions: a.permissions,
      notifications: a.notifications,
      hooks: a.hooks,
      budget: a.budget,
    });
    setEditorOpen(true);
  }

  function openFromTemplate(t: AutomationTemplate) {
    setEditingRecord(null);
    setEditorInitial({
      ...t.defaults,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      status: "active",
    });
    setEditorOpen(true);
  }

  const resolveName = (id: string) =>
    automationNames[id] ?? automations.find((a) => a.id === id)?.name ?? "Automation run";

  return (
    <div className="module-page auto-page">
      <div className="auto-header">
        <div>
          <h1>Automations</h1>
          <p className="module-intro">
            Schedule checks, reminders, research briefings, and gated engineering workflows powered by Qwen and Cloudflare.
          </p>
        </div>
        <div className="auto-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-pressed={!suggestionsDisabled}
            title="Toggle optional automation suggestions in chat"
            onClick={handleToggleSuggestions}
          >
            {suggestionsDisabled ? "Suggestions off" : "Suggestions on"}
          </button>
          {summary.active > 0 && !confirmPauseAll && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setConfirmPauseAll(true)}
            >
              Pause all
            </button>
          )}
          {confirmPauseAll && (
            <span className="auto-confirm-inline">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handlePauseAll()}
              >
                Confirm pause all
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setConfirmPauseAll(false)}
              >
                Cancel
              </button>
            </span>
          )}
          {isAdmin && (
            <button
              type="button"
              className={`btn btn-sm ${summary.killSwitch ? "btn-danger" : "btn-ghost"}`}
              onClick={() => void handleKillSwitchToggle()}
            >
              <ShieldAlert size={13} aria-hidden="true" />
              {summary.killSwitch ? "Kill switch ON" : "Kill switch"}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void load()}
            aria-label="Refresh automations"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setEditingRecord(null);
              setEditorInitial(undefined);
              setEditorOpen(true);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            New Automation
          </button>
        </div>
      </div>

      {summary.killSwitch && (
        <div className="auto-error-banner" role="alert">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>Emergency kill switch is active. Scheduled and manual runs are paused.</span>
        </div>
      )}

      {/* Real backend stats */}
      <div className="auto-stats-grid" aria-label="Automation metrics">
        <div className="card auto-stat">
          <span className="auto-stat-label">Total</span>
          <strong>{summary.total}</strong>
          <span className="auto-stat-sub">{summary.active} active · {summary.paused} paused</span>
        </div>
        <div className="card auto-stat">
          <span className="auto-stat-label">Successful</span>
          <strong>{summary.completed}</strong>
          <span className="auto-stat-sub">completed runs</span>
        </div>
        <div className="card auto-stat">
          <span className="auto-stat-label">Failed</span>
          <strong>{summary.failed}</strong>
          <span className="auto-stat-sub">{summary.deadLetter} dead-letter</span>
        </div>
        <div className="card auto-stat">
          <span className="auto-stat-label">Running</span>
          <strong>{summary.running}</strong>
          <span className="auto-stat-sub">{summary.awaitingApproval} awaiting approval</span>
        </div>
      </div>

      {/* Natural-language automation creation composer */}
      <form className="card auto-nl-composer" onSubmit={(e) => void handleInterpret(e)}>
        <div className="auto-nl-row">
          <Sparkles size={15} className="muted" aria-hidden="true" />
          <input
            className="auto-nl-input"
            aria-label="Describe an automation"
            value={nlPrompt}
            onChange={(e) => setNlPrompt(e.target.value)}
            maxLength={1500}
            placeholder="Check https://example.com every 30 minutes and notify me if it goes down…"
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={interpreting || !nlPrompt.trim()}
          >
            {interpreting ? "Parsing…" : "Create"}
          </button>
        </div>

        {draftPreview && (
          <div className="auto-draft-preview">
            <div className="auto-draft-head">
              <strong>{draftPreview.draft.name}</strong>
              <span className={`pill ${draftPreview.needsConfirmation ? "pill-warning" : "pill-success"}`}>
                {draftPreview.confidence} confidence
              </span>
            </div>
            <p className="muted" style={{ margin: "4px 0 8px", fontSize: 12.5 }}>
              {formatScheduleLabel(
                draftPreview.draft.triggerType,
                draftPreview.draft.scheduleConfig,
                draftPreview.draft.timezone,
              )}{" "}
              · {draftPreview.draft.permissions.allowAiInference ? "Qwen hybrid" : "Deterministic (0 neurons)"}
            </p>
            {(draftPreview.ambiguousFields.length > 0 || draftPreview.sensitivePermissions.length > 0) && (
              <div className="auto-warning-banner" style={{ marginBottom: 8 }}>
                <ShieldAlert size={13} aria-hidden="true" />
                <span>
                  {[
                    draftPreview.ambiguousFields.length
                      ? `Confirm: ${draftPreview.ambiguousFields.join(", ")}`
                      : "",
                    draftPreview.sensitivePermissions.join(", "),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>
            )}
            <div className="auto-row-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleSaveAutomation({ ...draftPreview.draft, status: "active" })}
                disabled={saving}
              >
                Activate now
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setEditingRecord(null);
                  setEditorInitial(draftPreview.draft);
                  setEditorOpen(true);
                }}
              >
                Customize
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setDraftPreview(null)}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
      </form>

      {newWebhookToken && (
        <div className="card auto-webhook-banner">
          <div className="auto-draft-head">
            <strong>Webhook credentials for {newWebhookToken.name} (shown once)</strong>
            <div className="auto-row-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(
                      `curl -X POST "${newWebhookToken.url}" -H "Authorization: Bearer ${newWebhookToken.token}" -H "Content-Type: application/json" -d '{"event":"ping"}'`,
                    )
                    .then(
                      () => notify("Copied curl command."),
                      () => notify("Copy failed — select manually."),
                    );
                }}
              >
                <Copy size={12} aria-hidden="true" />
                Copy curl
              </button>
              <button type="button" className="iconbtn" onClick={() => setNewWebhookToken(null)} aria-label="Close">
                <X size={14} />
              </button>
            </div>
          </div>
          <code className="auto-code-line">POST {newWebhookToken.url}</code>
          <code className="auto-code-line">Authorization: Bearer {newWebhookToken.token}</code>
        </div>
      )}

      {error && <div className="auto-error-banner" role="alert">{error}</div>}
      {toast && <div className="workspace-toast" role="status">{toast}</div>}

      {/* Tabs + search/filter */}
      <div className="auto-controls-bar">
        <div className="auto-tabs" role="tablist" aria-label="Automations sections">
          <button type="button" role="tab" aria-selected={tab === "mine"} className={`auto-tab ${tab === "mine" ? "active" : ""}`} onClick={() => setTab("mine")}>
            My Automations ({summary.total})
          </button>
          <button type="button" role="tab" aria-selected={tab === "templates"} className={`auto-tab ${tab === "templates" ? "active" : ""}`} onClick={() => setTab("templates")}>
            Explore Templates ({templates.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === "history"} className={`auto-tab ${tab === "history" ? "active" : ""}`} onClick={() => setTab("history")}>
            Execution History
          </button>
          <button type="button" role="tab" aria-selected={tab === "notifications"} className={`auto-tab ${tab === "notifications" ? "active" : ""}`} onClick={() => setTab("notifications")}>
            <Bell size={12} aria-hidden="true" />
            Alerts {summary.unreadNotifications > 0 ? `(${summary.unreadNotifications})` : ""}
          </button>
        </div>

        {(tab === "mine" || tab === "history") && (
          <div className="auto-filter-row">
            <div className="auto-search-wrap">
              <Search size={13} className="muted" aria-hidden="true" />
              <input
                className="auto-search-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search…"
                aria-label="Search automations"
              />
            </div>
            <select
              className="field auto-status-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by status"
            >
              <option value="all">All states</option>
              <option value="active">Active</option>
              <option value="paused">Paused</option>
              <option value="running">Running</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
              <option value="dead_letter">Dead-letter</option>
            </select>
          </div>
        )}
      </div>

      {/* Tab content */}
      {loading ? (
        <div className="card auto-empty">Loading automations…</div>
      ) : !hasLoaded && error ? (
        <div className="card auto-empty" role="alert">
          <ShieldAlert size={20} className="muted" aria-hidden="true" />
          <strong>Could not load automations from cloud</strong>
          <p className="muted">
            Your existing automations were not modified. Check your connection and retry.
          </p>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setLoading(true);
              void load();
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : tab === "mine" ? (
        automations.length === 0 ? (
          <div className="card auto-empty">
            <Workflow size={20} className="muted" aria-hidden="true" />
            <strong>No automations yet</strong>
            <p className="muted">
              Describe an automation above or start from one of the 11 executable templates.
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab("templates")}>
              Explore Templates
            </button>
          </div>
        ) : (
          <div className="auto-list">
            {automations.map((a) => (
              <div key={a.id} className="card auto-item">
                <div className="auto-item-main">
                  <div className="auto-item-head">
                    <strong>{a.name}</strong>
                    <span className={statusPillClass(a.status)}>{a.status}</span>
                    {a.last_status && a.last_status !== a.status && (
                      <span className={statusPillClass(a.last_status)}>
                        last: {a.last_status}
                      </span>
                    )}
                  </div>
                  <p className="auto-item-desc">{a.description || a.instructions}</p>
                  <div className="auto-item-meta">
                    <span>
                      <Clock size={12} aria-hidden="true" />
                      {formatScheduleLabel(a.trigger_type, a.schedule_config, a.timezone)}
                    </span>
                    <span>
                      <Activity size={12} aria-hidden="true" />
                      {a.success_count} ok · {a.failure_count} fail
                    </span>
                    {a.next_run_at && (
                      <span>Next: {new Date(a.next_run_at).toLocaleString()}</span>
                    )}
                    {a.permissions?.allowAiInference === false && (
                      <span>0 neurons</span>
                    )}
                  </div>
                  {a.last_error && (
                    <div className="auto-item-error">{a.last_error}</div>
                  )}
                </div>

                <div className="auto-item-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busyId === a.id}
                    onClick={() => void handleRunNow(a)}
                    title="Run now"
                  >
                    <Play size={12} aria-hidden="true" />
                    Run
                  </button>
                  {a.status === "active" ? (
                    <button
                      type="button"
                      className="iconbtn"
                      disabled={busyId === a.id}
                      onClick={() => void handleToggleStatus(a, "paused")}
                      title="Pause"
                      aria-label={`Pause ${a.name}`}
                    >
                      <Pause size={14} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="iconbtn"
                      disabled={busyId === a.id}
                      onClick={() => void handleToggleStatus(a, "active")}
                      title="Resume / Enable"
                      aria-label={`Resume ${a.name}`}
                    >
                      <Check size={14} />
                    </button>
                  )}
                  {a.trigger_type === "webhook" && (
                    <button
                      type="button"
                      className="iconbtn"
                      disabled={busyId === a.id}
                      onClick={() => void handleRotateWebhook(a)}
                      title="Rotate webhook token"
                      aria-label={`Rotate webhook token for ${a.name}`}
                    >
                      <KeyRound size={14} />
                    </button>
                  )}
                  <button type="button" className="iconbtn" onClick={() => openEdit(a)} title="Edit" aria-label={`Edit ${a.name}`}>
                    <Pencil size={14} />
                  </button>
                  <button type="button" className="iconbtn" disabled={busyId === a.id} onClick={() => void handleDuplicate(a)} title="Duplicate" aria-label={`Duplicate ${a.name}`}>
                    <Copy size={14} />
                  </button>
                  {confirmDeleteId === a.id ? (
                    <span className="auto-confirm-inline">
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busyId === a.id}
                        onClick={() => void handleDelete(a)}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="iconbtn"
                      disabled={busyId === a.id}
                      onClick={() => setConfirmDeleteId(a.id)}
                      title="Delete"
                      aria-label={`Delete ${a.name}`}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )
      ) : tab === "templates" ? (
        <div className="auto-template-grid">
          {templates.map((t) => (
            <div key={t.id} className="card auto-template-card">
              <div className="auto-item-head">
                <strong>{t.name}</strong>
                <span className="pill">{t.category}</span>
              </div>
              <p className="auto-item-desc">{t.summary}</p>
              <p className="auto-runtime-note">{t.runtimeNote}</p>
              <div className="auto-template-foot">
                <span className="muted" style={{ fontSize: 11.5 }}>
                  {t.executionMode} · {t.backgroundReady ? "Background ready" : "Approval / runtime host"}
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openFromTemplate(t)}
                >
                  Use template
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : tab === "history" ? (
        runs.length === 0 ? (
          <div className="card auto-empty">
            <Activity size={20} className="muted" aria-hidden="true" />
            <strong>No execution runs yet</strong>
            <p className="muted">Runs triggered by schedules, webhooks, chat, or Run now appear here.</p>
          </div>
        ) : (
          <div className="auto-list">
            {runs.map((r) => (
              <div key={r.id} className="card auto-item">
                <div className="auto-item-main">
                  <div className="auto-item-head">
                    <strong>{resolveName(r.automation_id)}</strong>
                    <span className={statusPillClass(r.status)}>
                      {(r.status === "running" || r.status === "queued") && (
                        <span className="auto-live-dot" aria-hidden="true" />
                      )}
                      {r.status}
                    </span>
                    <span className="pill">{r.trigger_source}</span>
                  </div>
                  {r.output_summary && <p className="auto-item-desc">{r.output_summary.slice(0, 260)}</p>}
                  {r.runtime_limitation && <p className="auto-runtime-note">{r.runtime_limitation}</p>}
                  <div className="auto-item-meta">
                    <span>Attempt {r.attempt}/{r.max_attempts}</span>
                    {r.duration_ms !== null && <span>{r.duration_ms}ms</span>}
                    <span>{r.neurons_estimated} est. neurons</span>
                    <span>{new Date(r.created_at).toLocaleString()}</span>
                  </div>
                </div>
                <div className="auto-item-actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void inspectRun(r.id)}>
                    Inspect
                  </button>
                  {r.status === "awaiting_approval" && (
                    <>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busyId === r.id} onClick={() => void handleRunAction(r.id, "approve")}>
                        Approve
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busyId === r.id} onClick={() => void handleRunAction(r.id, "reject")}>
                        Reject
                      </button>
                    </>
                  )}
                  {(r.status === "running" || r.status === "queued") && (
                    <button type="button" className="iconbtn" disabled={busyId === r.id} onClick={() => void handleRunAction(r.id, "cancel")} title="Cancel run" aria-label="Cancel run">
                      <Square size={13} />
                    </button>
                  )}
                  {(r.status === "failed" || r.status === "dead_letter" || r.status === "cancelled") && (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busyId === r.id} onClick={() => void handleRunAction(r.id, "retry")}>
                      Retry
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="auto-list">
          {notifications.some((n) => !n.read_at) && (
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleMarkNotificationRead()}>
                Mark all read
              </button>
            </div>
          )}
          {notifications.length === 0 ? (
            <div className="card auto-empty">
              <Bell size={20} className="muted" aria-hidden="true" />
              <strong>No notifications</strong>
              <p className="muted">Completion, failure, reminder, and approval alerts appear here.</p>
            </div>
          ) : (
            notifications.map((n) => (
              <div key={n.id} className={`card auto-item ${n.read_at ? "is-read" : ""}`}>
                <div className="auto-item-main">
                  <div className="auto-item-head">
                    {!n.read_at && <span className="auto-unread-dot" aria-label="Unread" />}
                    <strong>{n.title}</strong>
                    <span className={statusPillClass(n.severity === "error" ? "failed" : n.severity === "warning" ? "paused" : "completed")}>
                      {n.kind}
                    </span>
                  </div>
                  <p className="auto-item-desc">{n.body}</p>
                  <div className="auto-item-meta">
                    <span>{new Date(n.created_at).toLocaleString()}</span>
                  </div>
                </div>
                <div className="auto-item-actions">
                  {n.run_id && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void inspectRun(n.run_id!)}>
                      Inspect run
                    </button>
                  )}
                  {!n.read_at && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleMarkNotificationRead([n.id])}>
                      Mark read
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Runtime & credentials status strip */}
      {capabilities && (
        <div className="auto-cap-strip">
          <span>Qwen Workers AI: {capabilities.workersAiAvailable === false ? "unavailable" : "active"}</span>
          <span>Web Search: {capabilities.webSearchConfigured ? "configured" : "needs TAVILY_API_KEY"}</span>
          <span>GitHub PRs: {capabilities.githubConfigured ? "configured" : "needs GITHUB_TOKEN"}</span>
          <span>Cron dispatch: {capabilities.dispatchSecretConfigured ? "configured" : "needs AUTOMATION_DISPATCH_SECRET"}</span>
          <span>Webhook HMAC: {capabilities.webhookHmacConfigured ? "configured" : "bearer token only"}</span>
          <span>Shell / Cloud Agents: disabled</span>
        </div>
      )}

      {editorOpen && (
        <AutomationEditorModal
          title={editingRecord ? `Edit · ${editingRecord.name}` : "New Automation"}
          initial={editorInitial}
          saving={saving}
          onClose={() => {
            setEditorOpen(false);
            setEditingRecord(null);
            setEditorInitial(undefined);
          }}
          onSave={handleSaveAutomation}
        />
      )}

      {selectedRun && (
        <div
          className="auto-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Execution logs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedRun(null);
          }}
        >
          <div className="auto-modal card">
            <div className="auto-modal-head">
              <h2>{resolveName(selectedRun.run.automation_id)} · Logs</h2>
              <button type="button" className="iconbtn" onClick={() => setSelectedRun(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="auto-modal-body">
              <div className="auto-item-head">
                <span className={statusPillClass(selectedRun.run.status)}>
                  {(selectedRun.run.status === "running" || selectedRun.run.status === "queued") && (
                    <span className="auto-live-dot" aria-hidden="true" />
                  )}
                  {selectedRun.run.status}
                </span>
                <span className="pill">{selectedRun.run.trigger_source}</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  Attempt {selectedRun.run.attempt}/{selectedRun.run.max_attempts} · {selectedRun.run.neurons_estimated} est. neurons · {selectedRun.run.duration_ms ?? 0}ms
                </span>
              </div>
              {selectedRun.run.error_message && (
                <div className="auto-error-banner" role="alert">{selectedRun.run.error_message}</div>
              )}
              {selectedRun.run.output_summary && (
                <pre className="auto-log-pre">{selectedRun.run.output_summary}</pre>
              )}
              {selectedRun.run.runtime_limitation && (
                <div className="auto-warning-banner">{selectedRun.run.runtime_limitation}</div>
              )}
              {selectedRun.run.checkpoint && Object.keys(selectedRun.run.checkpoint).length > 0 && (
                <div className="auto-section-block">
                  <span className="auto-block-label">Persistent checkpoint</span>
                  <pre className="auto-log-pre">{JSON.stringify(selectedRun.run.checkpoint, null, 2)}</pre>
                </div>
              )}
              <div className="auto-step-list">
                {selectedRun.steps.length === 0 ? (
                  <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>No step logs recorded yet.</p>
                ) : (
                  selectedRun.steps.map((s) => (
                    <div key={s.id} className="auto-step-row">
                      <div className="auto-item-head">
                        <strong>{s.name}</strong>
                        <span className="pill">{s.phase}</span>
                        <span className={statusPillClass(s.status)}>{s.status}</span>
                        {s.duration_ms !== null && <span className="muted" style={{ fontSize: 11 }}>{s.duration_ms}ms</span>}
                      </div>
                      <p className="auto-item-desc">{s.detail}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="auto-modal-foot">
              {selectedRun.run.status === "awaiting_approval" && (
                <>
                  <button type="button" className="btn btn-primary btn-sm" disabled={busyId === selectedRun.run.id} onClick={() => void handleRunAction(selectedRun.run.id, "approve")}>
                    Approve
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busyId === selectedRun.run.id} onClick={() => void handleRunAction(selectedRun.run.id, "reject")}>
                    Reject
                  </button>
                </>
              )}
              {(selectedRun.run.status === "running" || selectedRun.run.status === "queued") && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busyId === selectedRun.run.id} onClick={() => void handleRunAction(selectedRun.run.id, "cancel")}>
                  Cancel run
                </button>
              )}
              {(selectedRun.run.status === "failed" || selectedRun.run.status === "dead_letter" || selectedRun.run.status === "cancelled") && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busyId === selectedRun.run.id} onClick={() => void handleRunAction(selectedRun.run.id, "retry")}>
                  Retry
                </button>
              )}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setSelectedRun(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

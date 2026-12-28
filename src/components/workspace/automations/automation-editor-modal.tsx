"use client";

import { useEffect, useState } from "react";
import { ShieldAlert, X } from "lucide-react";
import {
  AUTOMATION_TEMPLATES,
  AUTOMATION_TOOLS,
  validateCronExpression,
  type AutomationCreateInput,
  type AutomationTemplateId,
  type AutomationTool,
  type AutomationTriggerType,
} from "@/lib/automations";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "America/Los_Angeles",
  "America/Chicago",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Australia/Sydney",
];

function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function AutomationEditorModal({
  initial,
  title = "New Automation",
  saving = false,
  onClose,
  onSave,
}: {
  initial?: Partial<AutomationCreateInput>;
  title?: string;
  saving?: boolean;
  onClose: () => void;
  onSave: (value: AutomationCreateInput) => Promise<void>;
}) {
  const defaultTz = initial?.timezone || localTimezone();
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [templateId, setTemplateId] = useState<AutomationTemplateId | "">(
    initial?.templateId ?? "website_monitor",
  );
  const [status, setStatus] = useState<"active" | "paused" | "disabled">(
    initial?.status ?? "active",
  );
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>(
    initial?.triggerType ?? "recurring",
  );
  const [frequency, setFrequency] = useState<
    "manual" | "once" | "interval" | "daily" | "weekly" | "cron"
  >(initial?.scheduleConfig?.frequency ?? "interval");
  const [intervalMinutes, setIntervalMinutes] = useState(
    initial?.scheduleConfig?.intervalMinutes ?? 30,
  );
  const [hour, setHour] = useState(initial?.scheduleConfig?.hour ?? 9);
  const [minute, setMinute] = useState(initial?.scheduleConfig?.minute ?? 0);
  const [cron, setCron] = useState(initial?.scheduleConfig?.cron ?? "0 9 * * 1-5");
  const [runAt, setRunAt] = useState(
    initial?.scheduleConfig?.runAt ? initial.scheduleConfig.runAt.slice(0, 16) : "",
  );
  const [timezone, setTimezone] = useState(defaultTz);
  const [missedPolicy, setMissedPolicy] = useState<"skip" | "run_once">(
    initial?.scheduleConfig?.missedPolicy ?? "run_once",
  );
  const [url, setUrl] = useState(
    initial?.eventConditions?.url ?? initial?.targetRef?.url ?? "",
  );
  const [httpMethod, setHttpMethod] = useState<"GET" | "HEAD">(
    initial?.eventConditions?.method ?? "GET",
  );
  const [expectedStatus, setExpectedStatus] = useState(
    initial?.eventConditions?.expectedStatus ?? 200,
  );
  const [maxLatencyMs, setMaxLatencyMs] = useState(
    initial?.eventConditions?.maxLatencyMs ?? 4000,
  );
  const [notifyOn, setNotifyOn] = useState<"always" | "on_failure" | "on_change">(
    initial?.eventConditions?.notifyOn ?? "on_failure",
  );
  const [bodyContains, setBodyContains] = useState(
    initial?.eventConditions?.bodyContains ?? "",
  );
  const [jsonPath, setJsonPath] = useState(
    initial?.eventConditions?.jsonPathEquals?.path ?? "",
  );
  const [jsonValue, setJsonValue] = useState(
    initial?.eventConditions?.jsonPathEquals?.value ?? "",
  );
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(
    initial?.scheduleConfig?.daysOfWeek?.length ? initial.scheduleConfig.daysOfWeek : [1],
  );
  const [eventType, setEventType] = useState(
    initial?.eventConditions?.eventType ?? "",
  );
  const [thresholdMetric, setThresholdMetric] = useState<
    "consecutive_failures" | "failure_count" | "latency_ms" | "daily_runs"
  >(initial?.eventConditions?.metricThreshold?.metric ?? "consecutive_failures");
  const [thresholdOp, setThresholdOp] = useState<"gt" | "gte" | "lt" | "lte" | "eq">(
    initial?.eventConditions?.metricThreshold?.op ?? "gte",
  );
  const [thresholdValue, setThresholdValue] = useState(
    initial?.eventConditions?.metricThreshold?.value ?? 3,
  );
  const [projectId, setProjectId] = useState(initial?.targetRef?.projectId ?? "");
  const [githubRepo, setGithubRepo] = useState(initial?.targetRef?.githubRepo ?? "");
  const [prNumber, setPrNumber] = useState(
    initial?.targetRef?.prNumber ? String(initial.targetRef.prNumber) : "",
  );
  const [tools, setTools] = useState<AutomationTool[]>(
    (initial?.requiredTools as AutomationTool[]) ?? ["http_monitor", "notifications"],
  );
  const [allowNetworkRead, setAllowNetworkRead] = useState(
    initial?.permissions?.allowNetworkRead ?? true,
  );
  const [allowAiInference, setAllowAiInference] = useState(
    initial?.permissions?.allowAiInference ?? false,
  );
  const [allowRepoWrite, setAllowRepoWrite] = useState(
    initial?.permissions?.allowRepoWrite ?? false,
  );
  const [allowDestructive, setAllowDestructive] = useState(
    initial?.permissions?.allowDestructive ?? false,
  );
  const [allowMerge, setAllowMerge] = useState(
    initial?.permissions?.allowMerge ?? false,
  );
  const [allowDeploy, setAllowDeploy] = useState(
    initial?.permissions?.allowDeploy ?? false,
  );
  const [onSuccess, setOnSuccess] = useState(initial?.notifications?.onSuccess ?? false);
  const [onFailure, setOnFailure] = useState(initial?.notifications?.onFailure ?? true);
  const [inChat, setInChat] = useState(initial?.notifications?.inChat ?? true);
  const [maxRunsPerDay, setMaxRunsPerDay] = useState(
    initial?.budget?.maxRunsPerDay ?? 24,
  );
  const [maxNeuronsPerRun, setMaxNeuronsPerRun] = useState(
    initial?.budget?.maxNeuronsPerRun ?? 0,
  );
  const [maxRetries, setMaxRetries] = useState(initial?.budget?.maxRetries ?? 1);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function toggleDay(day: number) {
    setDaysOfWeek((prev) => {
      if (prev.includes(day)) {
        return prev.length > 1 ? prev.filter((d) => d !== day) : prev;
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  }

  function toggleTool(tool: AutomationTool) {
    setTools((prev) =>
      prev.includes(tool) ? prev.filter((t) => t !== tool) : [...prev, tool],
    );
  }

  function applyTemplate(nextId: AutomationTemplateId | "") {
    setTemplateId(nextId);
    const tpl = AUTOMATION_TEMPLATES.find((t) => t.id === nextId);
    if (!tpl) return;
    if (!name.trim()) setName(tpl.defaults.name);
    if (!instructions.trim()) setInstructions(tpl.defaults.instructions);
    setTriggerType(tpl.defaults.triggerType);
    setFrequency(tpl.defaults.scheduleConfig.frequency);
    setIntervalMinutes(tpl.defaults.scheduleConfig.intervalMinutes ?? 30);
    setTools(tpl.defaults.requiredTools as AutomationTool[]);
    setAllowNetworkRead(tpl.defaults.permissions.allowNetworkRead);
    setAllowAiInference(tpl.defaults.permissions.allowAiInference);
    setAllowRepoWrite(tpl.defaults.permissions.allowRepoWrite);
    setMaxNeuronsPerRun(tpl.defaults.budget.maxNeuronsPerRun);
    setMaxRunsPerDay(tpl.defaults.budget.maxRunsPerDay);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError("");
    if (!name.trim() || !instructions.trim()) {
      setFormError("Name and instructions are required.");
      return;
    }
    const cleanUrl = url.trim();
    if (
      (templateId === "website_monitor" || templateId === "api_health_monitor") &&
      !cleanUrl.startsWith("https://")
    ) {
      setFormError("Monitoring requires a public https:// URL.");
      return;
    }
    if (frequency === "cron" && !validateCronExpression(cron).valid) {
      setFormError("Invalid 5-field cron expression (e.g. 0 9 * * 1-5).");
      return;
    }
    const payload: AutomationCreateInput = {
      name: name.trim(),
      description: description.trim(),
      instructions: instructions.trim(),
      templateId: templateId || null,
      status,
      triggerType,
      scheduleConfig: {
        frequency: triggerType === "manual" || triggerType === "webhook" ? "manual" : frequency,
        ...(frequency === "interval" ? { intervalMinutes: Number(intervalMinutes) || 30 } : {}),
        ...(frequency === "daily" || frequency === "weekly" ? { hour: Number(hour), minute: Number(minute) } : {}),
        ...(frequency === "weekly" ? { daysOfWeek: daysOfWeek.length ? daysOfWeek : [1] } : {}),
        ...(frequency === "cron" ? { cron: cron.trim() } : {}),
        ...(frequency === "once" && runAt ? { runAt: new Date(runAt).toISOString() } : {}),
        missedPolicy,
      },
      timezone,
      eventConditions: {
        ...(cleanUrl ? { url: cleanUrl } : {}),
        method: httpMethod,
        expectedStatus: Number(expectedStatus) || 200,
        maxLatencyMs: Number(maxLatencyMs) || 4000,
        ...(bodyContains.trim() ? { bodyContains: bodyContains.trim() } : {}),
        ...(jsonPath.trim() && jsonValue.trim()
          ? { jsonPathEquals: { path: jsonPath.trim(), value: jsonValue.trim() } }
          : {}),
        ...(eventType.trim() ? { eventType: eventType.trim() } : {}),
        notifyOn,
        ...(templateId === "conditional_notification"
          ? {
              metricThreshold: {
                metric: thresholdMetric,
                op: thresholdOp,
                value: Number(thresholdValue) || 0,
              },
            }
          : initial?.eventConditions?.metricThreshold
            ? { metricThreshold: initial.eventConditions.metricThreshold }
            : {}),
      },
      capabilities: initial?.capabilities?.length
        ? initial.capabilities
        : ["background_automation"],
      requiredTools: tools.length ? tools : ["notifications"],
      targetRef: {
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(projectId.trim() ? { projectId: projectId.trim() } : {}),
        ...(githubRepo.trim() ? { githubRepo: githubRepo.trim() } : {}),
        ...(prNumber.trim() && Number(prNumber) > 0 ? { prNumber: Number(prNumber) } : {}),
      },
      permissions: {
        allowNetworkRead,
        allowAiInference,
        allowRepoRead: Boolean(githubRepo.trim() || projectId.trim()),
        allowRepoWrite,
        allowDestructive,
        allowMerge,
        allowDeploy,
        requireApprovalForWrites: true,
      },
      notifications: {
        onSuccess,
        onFailure,
        onCondition: true,
        inApp: true,
        inChat,
      },
      hooks: initial?.hooks ?? {
        before: { enabled: true, checkQuota: true, checkKillSwitch: true },
        after: { enabled: true, notifyOnResult: true, verifyOutput: true },
      },
      budget: {
        maxRunsPerDay: Math.max(1, Math.min(144, Number(maxRunsPerDay) || 24)),
        maxNeuronsPerRun: Math.max(0, Math.min(4000, Number(maxNeuronsPerRun) || 0)),
        maxRetries: Math.max(0, Math.min(4, Number(maxRetries) || 1)),
        timeoutSeconds: 60,
        maxRepairLoops: 2,
        maxHookDepth: 2,
      },
    };
    try {
      await onSave(payload);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save automation.");
    }
  }

  const hasSensitive = allowRepoWrite || allowDestructive || allowMerge || allowDeploy;

  return (
    <div
      className="auto-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="auto-modal card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="auto-modal-head">
          <h2>{title}</h2>
          <button type="button" className="iconbtn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="auto-modal-body">
          <div className="auto-form-grid">
            <label className="auto-field">
              <span>Name</span>
              <input
                className="field"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
                placeholder="Production website monitor"
                required
              />
            </label>
            <label className="auto-field">
              <span>Template / Handler</span>
              <select
                className="field"
                value={templateId}
                onChange={(e) => applyTemplate(e.target.value as AutomationTemplateId | "")}
              >
                {AUTOMATION_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.executionMode})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="auto-field">
            <span>Instructions</span>
            <textarea
              className="field"
              rows={3}
              maxLength={6000}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Describe what this automation should check, analyze, or remind you about."
              required
            />
          </label>

          <label className="auto-field">
            <span>Short description (optional)</span>
            <input
              className="field"
              value={description}
              maxLength={500}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Concise summary shown in dashboard"
            />
          </label>

          <div className="auto-form-grid-3">
            <label className="auto-field">
              <span>Trigger type</span>
              <select
                className="field"
                value={triggerType}
                onChange={(e) => setTriggerType(e.target.value as AutomationTriggerType)}
              >
                <option value="recurring">Recurring schedule</option>
                <option value="once">One-time schedule</option>
                <option value="webhook">Authenticated webhook</option>
                <option value="condition">Conditional check</option>
                <option value="manual">Manual only</option>
              </select>
            </label>
            <label className="auto-field">
              <span>Timezone</span>
              <select className="field" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                {Array.from(new Set([defaultTz, ...COMMON_TIMEZONES])).map((tz) => (
                  <option key={tz} value={tz}>{tz}</option>
                ))}
              </select>
            </label>
            <label className="auto-field">
              <span>Initial status</span>
              <select
                className="field"
                value={status}
                onChange={(e) => setStatus(e.target.value as "active" | "paused" | "disabled")}
              >
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="disabled">Disabled</option>
              </select>
            </label>
          </div>

          {(triggerType === "recurring" || triggerType === "once" || triggerType === "condition") && (
            <div className="auto-form-grid-3">
              <label className="auto-field">
                <span>Frequency</span>
                <select
                  className="field"
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value as typeof frequency)}
                >
                  <option value="interval">Interval (minutes)</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="cron">Cron (5-field)</option>
                  <option value="once">Once at time</option>
                </select>
              </label>

              {frequency === "interval" && (
                <label className="auto-field">
                  <span>Every (minutes)</span>
                  <input
                    className="field"
                    type="number"
                    min={5}
                    max={10080}
                    value={intervalMinutes}
                    onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                  />
                </label>
              )}

              {(frequency === "daily" || frequency === "weekly") && (
                <div className="auto-form-grid">
                  <label className="auto-field">
                    <span>Hour (0-23)</span>
                    <input className="field" type="number" min={0} max={23} value={hour} onChange={(e) => setHour(Number(e.target.value))} />
                  </label>
                  <label className="auto-field">
                    <span>Minute</span>
                    <input className="field" type="number" min={0} max={59} value={minute} onChange={(e) => setMinute(Number(e.target.value))} />
                  </label>
                </div>
              )}

              {frequency === "cron" && (
                <label className="auto-field">
                  <span>Cron expression</span>
                  <input className="field" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * 1-5" />
                </label>
              )}

              {frequency === "once" && (
                <label className="auto-field">
                  <span>Run at</span>
                  <input className="field" type="datetime-local" value={runAt} onChange={(e) => setRunAt(e.target.value)} />
                </label>
              )}

              <label className="auto-field">
                <span>Missed runs</span>
                <select className="field" value={missedPolicy} onChange={(e) => setMissedPolicy(e.target.value as "skip" | "run_once")}>
                  <option value="run_once">Run once</option>
                  <option value="skip">Skip to next</option>
                </select>
              </label>
            </div>
          )}

          {(triggerType === "recurring" || triggerType === "condition") && frequency === "weekly" && (
            <div className="auto-section-block">
              <span className="auto-block-label">Days of week ({timezone})</span>
              <div className="auto-chip-row">
                {DAY_LABELS.map((label, idx) => (
                  <button
                    key={label}
                    type="button"
                    className={`auto-chip ${daysOfWeek.includes(idx) ? "is-selected" : ""}`}
                    onClick={() => toggleDay(idx)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {triggerType === "webhook" && (
            <label className="auto-field">
              <span>Event type filter (optional)</span>
              <input
                className="field"
                value={eventType}
                onChange={(e) => setEventType(e.target.value)}
                placeholder="e.g. pull_request or error_report"
              />
            </label>
          )}

          {templateId === "conditional_notification" && (
            <div className="auto-form-grid-3">
              <label className="auto-field">
                <span>Metric</span>
                <select
                  className="field"
                  value={thresholdMetric}
                  onChange={(e) => setThresholdMetric(e.target.value as typeof thresholdMetric)}
                >
                  <option value="consecutive_failures">Consecutive failures</option>
                  <option value="failure_count">Total failures</option>
                  <option value="daily_runs">Active + completed runs</option>
                  <option value="latency_ms">Latency (ms)</option>
                </select>
              </label>
              <label className="auto-field">
                <span>Condition</span>
                <select
                  className="field"
                  value={thresholdOp}
                  onChange={(e) => setThresholdOp(e.target.value as typeof thresholdOp)}
                >
                  <option value="gte">&gt;=</option>
                  <option value="gt">&gt;</option>
                  <option value="lte">&lt;=</option>
                  <option value="lt">&lt;</option>
                  <option value="eq">==</option>
                </select>
              </label>
              <label className="auto-field">
                <span>Threshold value</span>
                <input
                  className="field"
                  type="number"
                  value={thresholdValue}
                  onChange={(e) => setThresholdValue(Number(e.target.value))}
                />
              </label>
            </div>
          )}

          {(templateId === "website_monitor" || templateId === "api_health_monitor") && (
            <div className="auto-form-grid">
              <label className="auto-field">
                <span>Target HTTPS URL</span>
                <input
                  className="field"
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/health"
                  required
                />
              </label>
              <div className="auto-form-grid-3">
                <label className="auto-field">
                  <span>Method</span>
                  <select className="field" value={httpMethod} onChange={(e) => setHttpMethod(e.target.value as "GET" | "HEAD")}>
                    <option value="GET">GET</option>
                    <option value="HEAD">HEAD</option>
                  </select>
                </label>
                <label className="auto-field">
                  <span>Expected HTTP</span>
                  <input className="field" type="number" min={100} max={599} value={expectedStatus} onChange={(e) => setExpectedStatus(Number(e.target.value))} />
                </label>
                <label className="auto-field">
                  <span>Max ms</span>
                  <input className="field" type="number" min={100} max={15000} value={maxLatencyMs} onChange={(e) => setMaxLatencyMs(Number(e.target.value))} />
                </label>
              </div>
              <label className="auto-field">
                <span>Alert on</span>
                <select className="field" value={notifyOn} onChange={(e) => setNotifyOn(e.target.value as typeof notifyOn)}>
                  <option value="on_failure">Failure</option>
                  <option value="on_change">State change</option>
                  <option value="always">Always</option>
                </select>
              </label>
              <label className="auto-field">
                <span>Body contains (optional)</span>
                <input className="field" value={bodyContains} onChange={(e) => setBodyContains(e.target.value)} placeholder="ok" />
              </label>
              {templateId === "api_health_monitor" && (
                <>
                  <label className="auto-field">
                    <span>JSON path (optional)</span>
                    <input className="field" value={jsonPath} onChange={(e) => setJsonPath(e.target.value)} placeholder="status" />
                  </label>
                  <label className="auto-field">
                    <span>Expected JSON value</span>
                    <input className="field" value={jsonValue} onChange={(e) => setJsonValue(e.target.value)} placeholder="ok" />
                  </label>
                </>
              )}
            </div>
          )}

          <div className="auto-form-grid-3">
            <label className="auto-field">
              <span>Studio project ID (optional)</span>
              <input className="field" value={projectId} onChange={(e) => setProjectId(e.target.value)} placeholder="my-app" />
            </label>
            <label className="auto-field">
              <span>GitHub repo (owner/repo)</span>
              <input className="field" value={githubRepo} onChange={(e) => setGithubRepo(e.target.value)} placeholder="org/repo" />
            </label>
            <label className="auto-field">
              <span>PR # (optional)</span>
              <input className="field" type="number" min={1} value={prNumber} onChange={(e) => setPrNumber(e.target.value)} placeholder="42" />
            </label>
          </div>

          <div className="auto-section-block">
            <span className="auto-block-label">Required tools</span>
            <div className="auto-chip-row">
              {AUTOMATION_TOOLS.map((tool) => (
                <button
                  key={tool}
                  type="button"
                  className={`auto-chip ${tools.includes(tool) ? "is-selected" : ""}`}
                  onClick={() => toggleTool(tool)}
                >
                  {tool}
                </button>
              ))}
            </div>
          </div>

          <div className="auto-form-grid">
            <div className="auto-section-block">
              <span className="auto-block-label">Permissions & approval gates</span>
              <label className="auto-check"><input type="checkbox" checked={allowNetworkRead} onChange={(e) => setAllowNetworkRead(e.target.checked)} /> Network read (SSRF-protected)</label>
              <label className="auto-check"><input type="checkbox" checked={allowAiInference} onChange={(e) => setAllowAiInference(e.target.checked)} /> Qwen Workers AI inference</label>
              <label className="auto-check"><input type="checkbox" checked={allowRepoWrite} onChange={(e) => setAllowRepoWrite(e.target.checked)} /> Repo writes (requires approval)</label>
              <label className="auto-check"><input type="checkbox" checked={allowDestructive} onChange={(e) => setAllowDestructive(e.target.checked)} /> Destructive actions (requires approval)</label>
              <label className="auto-check"><input type="checkbox" checked={allowMerge} onChange={(e) => setAllowMerge(e.target.checked)} /> PR merge (requires approval)</label>
              <label className="auto-check"><input type="checkbox" checked={allowDeploy} onChange={(e) => setAllowDeploy(e.target.checked)} /> Production deploy (requires approval)</label>
            </div>

            <div className="auto-section-block">
              <span className="auto-block-label">Budget & notifications</span>
              <div className="auto-form-grid-3">
                <label className="auto-field">
                  <span>Runs / day</span>
                  <input className="field" type="number" min={1} max={144} value={maxRunsPerDay} onChange={(e) => setMaxRunsPerDay(Number(e.target.value))} />
                </label>
                <label className="auto-field">
                  <span>Max neurons</span>
                  <input className="field" type="number" min={0} max={4000} value={maxNeuronsPerRun} onChange={(e) => setMaxNeuronsPerRun(Number(e.target.value))} />
                </label>
                <label className="auto-field">
                  <span>Max retries</span>
                  <input className="field" type="number" min={0} max={4} value={maxRetries} onChange={(e) => setMaxRetries(Number(e.target.value))} />
                </label>
              </div>
              <label className="auto-check"><input type="checkbox" checked={onFailure} onChange={(e) => setOnFailure(e.target.checked)} /> Notify on failure / condition</label>
              <label className="auto-check"><input type="checkbox" checked={onSuccess} onChange={(e) => setOnSuccess(e.target.checked)} /> Notify on every success</label>
              <label className="auto-check"><input type="checkbox" checked={inChat} onChange={(e) => setInChat(e.target.checked)} /> Deliver results in chat</label>
            </div>
          </div>

          {hasSensitive && (
            <div className="auto-warning-banner">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>Sensitive permissions require explicit human approval on every execution run.</span>
            </div>
          )}

          {formError && <div className="auto-error-banner">{formError}</div>}
        </div>

        <div className="auto-modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Save Automation"}
          </button>
        </div>
      </form>
    </div>
  );
}

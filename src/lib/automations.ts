/**
 * Orivelo AI — Core Automations Domain, Timezone Scheduler, Templates & NL Parser
 *
 * Pure, zero-dependency (except zod) module shared across server routes,
 * Cloudflare Workers, Node tests, and client dashboard.
 *
 * Guarantees:
 * - Deterministic scheduling using Intl.DateTimeFormat (no extra deps)
 * - No Cloud Agents, no new AI providers (Qwen stays sole inference provider)
 * - Explicit runtime honesty flags for capabilities that need external auth/runtime
 */

import { z } from "zod";
import { resolveTimezone } from "./system-context.ts";

export const AUTOMATION_TEMPLATE_IDS = [
  "auto_coding",
  "bug_fix",
  "pr_review",
  "code_maintenance",
  "auto_testing",
  "daily_research",
  "website_monitor",
  "api_health_monitor",
  "scheduled_reminder",
  "recurring_report",
  "conditional_notification",
] as const;

export type AutomationTemplateId = (typeof AUTOMATION_TEMPLATE_IDS)[number];

export const AUTOMATION_STATUSES = ["active", "paused", "disabled"] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

export const AUTOMATION_TRIGGER_TYPES = [
  "manual",
  "once",
  "recurring",
  "webhook",
  "condition",
] as const;
export type AutomationTriggerType = (typeof AUTOMATION_TRIGGER_TYPES)[number];

export const AUTOMATION_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "dead_letter",
] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];

export const AUTOMATION_TOOLS = [
  "http_monitor",
  "web_search",
  "qwen_ai",
  "studio_files",
  "github_read",
  "github_write",
  "command_exec",
  "notifications",
] as const;
export type AutomationTool = (typeof AUTOMATION_TOOLS)[number];

export const AUTOMATION_CAPABILITIES = [
  "conversation",
  "research",
  "coding",
  "debugging",
  "testing",
  "github",
  "scheduling",
  "monitoring",
  "background_automation",
] as const;
export type AutomationCapability = (typeof AUTOMATION_CAPABILITIES)[number];

export const scheduleConfigSchema = z.object({
  frequency: z
    .enum(["manual", "once", "interval", "daily", "weekly", "cron"])
    .default("daily"),
  runAt: z.string().datetime().optional(),
  startAt: z.string().datetime().optional(),
  endAt: z.string().datetime().optional(),
  intervalMinutes: z.number().int().min(5).max(10080).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  cron: z.string().trim().min(9).max(80).optional(),
  missedPolicy: z.enum(["skip", "run_once"]).default("run_once"),
});
export type ScheduleConfig = z.infer<typeof scheduleConfigSchema>;

const scheduleConfigPatchSchema = z.object({
  frequency: z.enum(["manual", "once", "interval", "daily", "weekly", "cron"]).optional(),
  runAt: z.string().datetime().optional(),
  startAt: z.string().datetime().optional(),
  endAt: z.string().datetime().optional(),
  intervalMinutes: z.number().int().min(5).max(10080).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  cron: z.string().trim().min(9).max(80).optional(),
  missedPolicy: z.enum(["skip", "run_once"]).optional(),
});

export const eventConditionsSchema = z.object({
  url: z.string().url().max(500).optional(),
  method: z.enum(["GET", "HEAD"]).default("GET").optional(),
  expectedStatus: z.number().int().min(100).max(599).default(200).optional(),
  maxLatencyMs: z.number().int().min(100).max(15000).optional(),
  bodyContains: z.string().max(200).optional(),
  jsonPathEquals: z
    .object({
      path: z.string().trim().min(1).max(120),
      value: z.string().max(200),
    })
    .optional(),
  eventType: z.string().trim().max(80).optional(),
  notifyOn: z.enum(["always", "on_failure", "on_change"]).default("on_failure").optional(),
  metricThreshold: z
    .object({
      metric: z.enum(["failure_count", "consecutive_failures", "latency_ms", "daily_runs"]),
      op: z.enum(["gt", "gte", "lt", "lte", "eq"]),
      value: z.number().finite(),
    })
    .optional(),
});
export type EventConditions = z.infer<typeof eventConditionsSchema>;

export const targetRefSchema = z.object({
  projectId: z.string().trim().min(1).max(100).optional(),
  projectName: z.string().trim().max(120).optional(),
  githubRepo: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .optional(),
  prNumber: z.number().int().min(1).max(10000000).optional(),
  url: z.string().url().max(500).optional(),
});
export type TargetRef = z.infer<typeof targetRefSchema>;

export const permissionsSchema = z.object({
  allowNetworkRead: z.boolean().default(true),
  allowAiInference: z.boolean().default(true),
  allowRepoRead: z.boolean().default(false),
  allowRepoWrite: z.boolean().default(false),
  allowDestructive: z.boolean().default(false),
  allowMerge: z.boolean().default(false),
  allowDeploy: z.boolean().default(false),
  requireApprovalForWrites: z.boolean().default(true),
});
export type AutomationPermissions = z.infer<typeof permissionsSchema>;

export const notificationsSchema = z.object({
  onSuccess: z.boolean().default(true),
  onFailure: z.boolean().default(true),
  onCondition: z.boolean().default(true),
  inApp: z.boolean().default(true),
  inChat: z.boolean().default(true),
  quietHoursStart: z.number().int().min(0).max(23).optional(),
  quietHoursEnd: z.number().int().min(0).max(23).optional(),
  dedupeMinutes: z.number().int().min(0).max(1440).optional(),
});
export type AutomationNotifications = z.infer<typeof notificationsSchema>;

const notificationsPatchSchema = z.object({
  onSuccess: z.boolean().optional(),
  onFailure: z.boolean().optional(),
  onCondition: z.boolean().optional(),
  inApp: z.boolean().optional(),
  inChat: z.boolean().optional(),
  quietHoursStart: z.number().int().min(0).max(23).optional(),
  quietHoursEnd: z.number().int().min(0).max(23).optional(),
  dedupeMinutes: z.number().int().min(0).max(1440).optional(),
});

export const hooksSchema = z.object({
  before: z
    .object({
      enabled: z.boolean().default(false),
      checkQuota: z.boolean().default(true),
      checkKillSwitch: z.boolean().default(true),
      note: z.string().max(240).optional(),
    })
    .optional(),
  after: z
    .object({
      enabled: z.boolean().default(false),
      notifyOnResult: z.boolean().default(true),
      verifyOutput: z.boolean().default(true),
      note: z.string().max(240).optional(),
    })
    .optional(),
});
export type AutomationHooks = z.infer<typeof hooksSchema>;

export const budgetSchema = z.object({
  maxRunsPerDay: z.number().int().min(1).max(144).default(24),
  maxNeuronsPerRun: z.number().int().min(0).max(4000).default(1500),
  maxRetries: z.number().int().min(0).max(4).default(2),
  timeoutSeconds: z.number().int().min(10).max(120).default(60),
  maxRepairLoops: z.number().int().min(0).max(3).default(2),
  maxHookDepth: z.number().int().min(1).max(3).default(2),
});
export type AutomationBudget = z.infer<typeof budgetSchema>;

export const automationCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  instructions: z.string().trim().min(1).max(6000),
  templateId: z.enum(AUTOMATION_TEMPLATE_IDS).nullable().optional(),
  status: z.enum(AUTOMATION_STATUSES).default("active"),
  triggerType: z.enum(AUTOMATION_TRIGGER_TYPES),
  scheduleConfig: scheduleConfigSchema.default({ frequency: "manual", missedPolicy: "run_once" }),
  timezone: z.string().trim().min(1).max(80).default("UTC"),
  eventConditions: eventConditionsSchema.default({}),
  capabilities: z.array(z.enum(AUTOMATION_CAPABILITIES)).max(12).default(["background_automation"]),
  requiredTools: z.array(z.enum(AUTOMATION_TOOLS)).max(12).default(["notifications"]),
  targetRef: targetRefSchema.default({}),
  permissions: permissionsSchema.default({
    allowNetworkRead: true,
    allowAiInference: true,
    allowRepoRead: false,
    allowRepoWrite: false,
    allowDestructive: false,
    allowMerge: false,
    allowDeploy: false,
    requireApprovalForWrites: true,
  }),
  notifications: notificationsSchema.default({
    onSuccess: true,
    onFailure: true,
    onCondition: true,
    inApp: true,
    inChat: true,
  }),
  hooks: hooksSchema.default({}),
  budget: budgetSchema.default({
    maxRunsPerDay: 24,
    maxNeuronsPerRun: 1500,
    maxRetries: 2,
    timeoutSeconds: 60,
    maxRepairLoops: 2,
    maxHookDepth: 2,
  }),
  conversationId: z.string().min(1).max(128).nullable().optional(),
});
export type AutomationCreateInput = z.infer<typeof automationCreateSchema>;

// Default-free partial update schema so Zod v4 NEVER overwrites omitted fields
// with defaults during pause, resume, rename, token rotation, or partial edits.
export const automationUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().min(1).max(6000).optional(),
  templateId: z.enum(AUTOMATION_TEMPLATE_IDS).nullable().optional(),
  status: z.enum(AUTOMATION_STATUSES).optional(),
  triggerType: z.enum(AUTOMATION_TRIGGER_TYPES).optional(),
  scheduleConfig: scheduleConfigPatchSchema.optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  eventConditions: z
    .object({
      url: z.string().url().max(500).optional(),
      method: z.enum(["GET", "HEAD"]).optional(),
      expectedStatus: z.number().int().min(100).max(599).optional(),
      maxLatencyMs: z.number().int().min(100).max(15000).optional(),
      bodyContains: z.string().max(200).optional(),
      jsonPathEquals: z
        .object({
          path: z.string().trim().min(1).max(120),
          value: z.string().max(200),
        })
        .optional(),
      eventType: z.string().trim().max(80).optional(),
      notifyOn: z.enum(["always", "on_failure", "on_change"]).optional(),
      metricThreshold: z
        .object({
          metric: z.enum(["failure_count", "consecutive_failures", "latency_ms", "daily_runs"]),
          op: z.enum(["gt", "gte", "lt", "lte", "eq"]),
          value: z.number().finite(),
        })
        .optional(),
    })
    .optional(),
  capabilities: z.array(z.enum(AUTOMATION_CAPABILITIES)).max(12).optional(),
  requiredTools: z.array(z.enum(AUTOMATION_TOOLS)).max(12).optional(),
  targetRef: targetRefSchema.partial().optional(),
  permissions: z
    .object({
      allowNetworkRead: z.boolean().optional(),
      allowAiInference: z.boolean().optional(),
      allowRepoRead: z.boolean().optional(),
      allowRepoWrite: z.boolean().optional(),
      allowDestructive: z.boolean().optional(),
      allowMerge: z.boolean().optional(),
      allowDeploy: z.boolean().optional(),
      requireApprovalForWrites: z.boolean().optional(),
    })
    .optional(),
  notifications: notificationsPatchSchema.optional(),
  hooks: z
    .object({
      before: z
        .object({
          enabled: z.boolean().optional(),
          checkQuota: z.boolean().optional(),
          checkKillSwitch: z.boolean().optional(),
          note: z.string().max(240).optional(),
        })
        .optional(),
      after: z
        .object({
          enabled: z.boolean().optional(),
          notifyOnResult: z.boolean().optional(),
          verifyOutput: z.boolean().optional(),
          note: z.string().max(240).optional(),
        })
        .optional(),
    })
    .optional(),
  budget: z
    .object({
      maxRunsPerDay: z.number().int().min(1).max(144).optional(),
      maxNeuronsPerRun: z.number().int().min(0).max(4000).optional(),
      maxRetries: z.number().int().min(0).max(4).optional(),
      timeoutSeconds: z.number().int().min(10).max(120).optional(),
      maxRepairLoops: z.number().int().min(0).max(3).optional(),
      maxHookDepth: z.number().int().min(1).max(3).optional(),
    })
    .optional(),
  conversationId: z.string().min(1).max(128).nullable().optional(),
});
export type AutomationUpdateInput = z.infer<typeof automationUpdateSchema>;

export interface AutomationTemplate {
  id: AutomationTemplateId;
  name: string;
  category: "Engineering" | "Monitoring" | "Research" | "Operations";
  summary: string;
  executionMode: "deterministic" | "hybrid" | "ai_agent";
  backgroundReady: boolean;
  runtimeNote: string;
  defaults: Omit<AutomationCreateInput, "name" | "description"> & {
    name: string;
    description: string;
  };
}

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: "website_monitor",
    name: "Website Monitoring",
    category: "Monitoring",
    summary: "Check HTTPS uptime, status code, response latency, and keyword presence with zero AI cost.",
    executionMode: "deterministic",
    backgroundReady: true,
    runtimeNote: "Runs fully server-side with strict SSRF protection and zero Workers AI neurons.",
    defaults: {
      name: "Website Uptime Monitor",
      description: "Monitors a public HTTPS site and alerts on downtime or slow responses.",
      instructions: "Check the configured HTTPS website URL, verify status 200 and latency threshold, and notify on failure.",
      templateId: "website_monitor",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "interval", intervalMinutes: 30, missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { url: "https://example.com", method: "GET", expectedStatus: 200, maxLatencyMs: 4000, notifyOn: "on_failure" },
      capabilities: ["monitoring", "scheduling", "background_automation"],
      requiredTools: ["http_monitor", "notifications"],
      targetRef: { url: "https://example.com" },
      permissions: {
        allowNetworkRead: true,
        allowAiInference: false,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: false, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 48, maxNeuronsPerRun: 0, maxRetries: 1, timeoutSeconds: 20, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "api_health_monitor",
    name: "API Health Monitoring",
    category: "Monitoring",
    summary: "Probe JSON API health endpoints, check latency budgets, and verify expected payload fields.",
    executionMode: "deterministic",
    backgroundReady: true,
    runtimeNote: "Runs fully server-side using deterministic fetch checks and zero AI tokens.",
    defaults: {
      name: "API Health Check",
      description: "Validates API HTTP status, latency, and JSON body health field.",
      instructions: "Probe the configured HTTPS API health endpoint and verify HTTP 200 plus expected JSON status field.",
      templateId: "api_health_monitor",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "interval", intervalMinutes: 15, missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { url: "https://example.com", method: "GET", expectedStatus: 200, maxLatencyMs: 3000, notifyOn: "on_failure" },
      capabilities: ["monitoring", "scheduling", "background_automation"],
      requiredTools: ["http_monitor", "notifications"],
      targetRef: { url: "https://example.com" },
      permissions: {
        allowNetworkRead: true,
        allowAiInference: false,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: false, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 96, maxNeuronsPerRun: 0, maxRetries: 1, timeoutSeconds: 20, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "scheduled_reminder",
    name: "Scheduled Reminders",
    category: "Operations",
    summary: "Timezone-aware one-time or recurring reminders delivered to your inbox and chat.",
    executionMode: "deterministic",
    backgroundReady: true,
    runtimeNote: "Deterministic server-side reminder delivery with zero AI usage.",
    defaults: {
      name: "Daily Standup Reminder",
      description: "Sends a concise scheduled reminder at the configured local time.",
      instructions: "Review today's open tasks, active deployments, and pending pull requests.",
      templateId: "scheduled_reminder",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "daily", hour: 9, minute: 0, missedPolicy: "run_once" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["scheduling", "background_automation"],
      requiredTools: ["notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: false,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: {},
      budget: { maxRunsPerDay: 4, maxNeuronsPerRun: 0, maxRetries: 1, timeoutSeconds: 15, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "conditional_notification",
    name: "Conditional Notifications",
    category: "Operations",
    summary: "Alert only when real metrics cross thresholds (failures, latency, or webhook conditions).",
    executionMode: "deterministic",
    backgroundReady: true,
    runtimeNote: "Evaluates persisted metrics or authenticated webhook payloads deterministically.",
    defaults: {
      name: "Failure Spike Alert",
      description: "Notifies when consecutive automation failures reach a threshold.",
      instructions: "Evaluate automation failure count and send a notification when the threshold condition matches.",
      templateId: "conditional_notification",
      status: "paused",
      triggerType: "condition",
      scheduleConfig: { frequency: "interval", intervalMinutes: 60, missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: {
        notifyOn: "on_change",
        metricThreshold: { metric: "consecutive_failures", op: "gte", value: 3 },
      },
      capabilities: ["monitoring", "background_automation"],
      requiredTools: ["notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: false,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: false, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: {},
      budget: { maxRunsPerDay: 24, maxNeuronsPerRun: 0, maxRetries: 1, timeoutSeconds: 15, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "recurring_report",
    name: "Recurring Reports",
    category: "Operations",
    summary: "Generate real daily or weekly operational digests from persisted execution history.",
    executionMode: "hybrid",
    backgroundReady: true,
    runtimeNote: "Aggregates real database metrics deterministically; uses Qwen only if AI summary is enabled.",
    defaults: {
      name: "Weekly Operations Digest",
      description: "Summarizes automation executions, uptime checks, and failures.",
      instructions: "Compile a concise weekly report of active automations, success/failure counts, and notable alerts.",
      templateId: "recurring_report",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "weekly", daysOfWeek: [1], hour: 9, minute: 0, missedPolicy: "run_once" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["scheduling", "monitoring", "background_automation"],
      requiredTools: ["notifications", "qwen_ai"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: true,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 4, maxNeuronsPerRun: 800, maxRetries: 1, timeoutSeconds: 45, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "daily_research",
    name: "Daily Online Research",
    category: "Research",
    summary: "Run cited web research via Tavily and synthesize concise briefings using Qwen.",
    executionMode: "hybrid",
    backgroundReady: true,
    runtimeNote: "Requires TAVILY_API_KEY configured on the server; respects free-tier search and AI quotas.",
    defaults: {
      name: "Daily Tech Briefing",
      description: "Searches public web sources and delivers a cited summary.",
      instructions: "Search the web for latest Cloudflare Workers and Next.js release updates with citations.",
      templateId: "daily_research",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "daily", hour: 8, minute: 30, missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["research", "scheduling", "background_automation"],
      requiredTools: ["web_search", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: true,
        allowAiInference: true,
        allowRepoRead: false,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 2, maxNeuronsPerRun: 1600, maxRetries: 1, timeoutSeconds: 60, maxRepairLoops: 0, maxHookDepth: 1 },
    },
  },
  {
    id: "pr_review",
    name: "Pull Request Review",
    category: "Engineering",
    summary: "Fetch GitHub PR diffs via authorized API token and deliver a structured Qwen code review.",
    executionMode: "ai_agent",
    backgroundReady: true,
    runtimeNote: "Requires server-side GITHUB_TOKEN with read access to the target repo. Merges and writes are gated.",
    defaults: {
      name: "GitHub PR Reviewer",
      description: "Reviews pull request diffs for bugs, security risks, and test gaps.",
      instructions: "Fetch the pull request metadata and diff, check correctness, security, edge cases, and report actionable review comments.",
      templateId: "pr_review",
      status: "paused",
      triggerType: "webhook",
      scheduleConfig: { frequency: "manual", missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { eventType: "pull_request", notifyOn: "always" },
      capabilities: ["github", "coding", "background_automation"],
      requiredTools: ["github_read", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: true,
        allowAiInference: true,
        allowRepoRead: true,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 12, maxNeuronsPerRun: 2000, maxRetries: 1, timeoutSeconds: 75, maxRepairLoops: 1, maxHookDepth: 2 },
    },
  },
  {
    id: "code_maintenance",
    name: "Code Maintenance",
    category: "Engineering",
    summary: "Inspect stored Studio project files for dead code, dependency drift, and security smells.",
    executionMode: "ai_agent",
    backgroundReady: true,
    runtimeNote: "Analyzes real persisted Studio project files; shell builds and git pushes require an external runtime.",
    defaults: {
      name: "Repository Maintenance Audit",
      description: "Audits project files for outdated patterns, risks, and cleanup items.",
      instructions: "Inspect linked project files, flag maintenance issues, outdated dependencies, and propose minimal diffs without modifying production.",
      templateId: "code_maintenance",
      status: "paused",
      triggerType: "recurring",
      scheduleConfig: { frequency: "weekly", daysOfWeek: [1], hour: 10, minute: 0, missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["coding", "scheduling", "background_automation"],
      requiredTools: ["studio_files", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: true,
        allowRepoRead: true,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 4, maxNeuronsPerRun: 2000, maxRetries: 1, timeoutSeconds: 75, maxRepairLoops: 1, maxHookDepth: 2 },
    },
  },
  {
    id: "bug_fix",
    name: "Bug Detection & Fixing",
    category: "Engineering",
    summary: "Perform root-cause analysis on Studio files or webhook error payloads and propose gated patches.",
    executionMode: "ai_agent",
    backgroundReady: false,
    runtimeNote: "Analysis & patch proposals run server-side; applying edits, tests, or git pushes require approval and a runtime host.",
    defaults: {
      name: "Automated Bug Triage",
      description: "Performs root-cause analysis and proposes minimal repair patches with approval gates.",
      instructions: "Analyze error details and linked project files, isolate the root cause, and prepare a minimal fix proposal for approval.",
      templateId: "bug_fix",
      status: "paused",
      triggerType: "webhook",
      scheduleConfig: { frequency: "manual", missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { eventType: "error_report", notifyOn: "always" },
      capabilities: ["debugging", "coding", "background_automation"],
      requiredTools: ["studio_files", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: true,
        allowRepoRead: true,
        allowRepoWrite: true,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 12, maxNeuronsPerRun: 2200, maxRetries: 1, timeoutSeconds: 75, maxRepairLoops: 2, maxHookDepth: 2 },
    },
  },
  {
    id: "auto_coding",
    name: "Automatic Coding",
    category: "Engineering",
    summary: "Generate implementation plans and gated code change proposals for linked Studio projects.",
    executionMode: "ai_agent",
    backgroundReady: false,
    runtimeNote: "Generates real proposals from linked files; shell execution and repo writes require approval and a runtime host (no Cloud Agents).",
    defaults: {
      name: "Feature Implementation Draft",
      description: "Prepares structured code changes and awaits explicit approval before writing.",
      instructions: "Analyze the linked project structure, draft a minimal implementation plan and file-level patch proposal, and request approval before writes.",
      templateId: "auto_coding",
      status: "paused",
      triggerType: "manual",
      scheduleConfig: { frequency: "manual", missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["coding", "background_automation"],
      requiredTools: ["studio_files", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: true,
        allowRepoRead: true,
        allowRepoWrite: true,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 8, maxNeuronsPerRun: 2500, maxRetries: 1, timeoutSeconds: 90, maxRepairLoops: 2, maxHookDepth: 2 },
    },
  },
  {
    id: "auto_testing",
    name: "Automatic Testing",
    category: "Engineering",
    summary: "Design targeted regression checks and report explicit runtime status for test execution.",
    executionMode: "ai_agent",
    backgroundReady: false,
    runtimeNote: "Cloudflare Workers cannot spawn Node/shell test runners. Never simulates passing tests; reports runtime requirement honestly.",
    defaults: {
      name: "Regression Test Plan",
      description: "Reviews changed files and prepares executable test cases; requires external CI/runtime to run.",
      instructions: "Identify high-risk code paths in the linked project, draft regression test cases, and report exact runtime commands for CI execution.",
      templateId: "auto_testing",
      status: "paused",
      triggerType: "manual",
      scheduleConfig: { frequency: "manual", missedPolicy: "skip" },
      timezone: "UTC",
      eventConditions: { notifyOn: "always" },
      capabilities: ["testing", "coding", "background_automation"],
      requiredTools: ["studio_files", "command_exec", "qwen_ai", "notifications"],
      targetRef: {},
      permissions: {
        allowNetworkRead: false,
        allowAiInference: true,
        allowRepoRead: true,
        allowRepoWrite: false,
        allowDestructive: false,
        allowMerge: false,
        allowDeploy: false,
        requireApprovalForWrites: true,
      },
      notifications: { onSuccess: true, onFailure: true, onCondition: true, inApp: true, inChat: true },
      hooks: { before: { enabled: true, checkQuota: true, checkKillSwitch: true }, after: { enabled: true, notifyOnResult: true, verifyOutput: true } },
      budget: { maxRunsPerDay: 8, maxNeuronsPerRun: 1800, maxRetries: 1, timeoutSeconds: 60, maxRepairLoops: 1, maxHookDepth: 2 },
    },
  },
];

export function getAutomationTemplate(id: string | null | undefined): AutomationTemplate | undefined {
  if (!id) return undefined;
  return AUTOMATION_TEMPLATES.find((t) => t.id === id);
}

// ============================================================================
// Pure Timezone-Aware Schedule Calculation (zero external dependencies)
// ============================================================================

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sun ... 6 = Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalParts(date: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour === "24" ? 0 : map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_MAP[map.weekday] ?? 0,
  };
}

/**
 * Converts a local calendar timestamp in `timeZone` to the corresponding UTC Date.
 * Uses a two-pass offset convergence so DST spring-forward / fall-back boundaries
 * never drift by 1 hour.
 */
function zonedPartsToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const pass = (utcMs: number) => {
    const actual = getLocalParts(new Date(utcMs), timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    return targetAsUtc - (actualAsUtc - utcMs);
  };
  const first = pass(targetAsUtc);
  const second = pass(first);
  return new Date(second);
}

/**
 * Checks whether `now` falls inside an automation's configured local quiet hours.
 */
export function isWithinQuietHours(
  now: Date,
  timeZone: string,
  quietHoursStart?: number,
  quietHoursEnd?: number,
): boolean {
  if (
    typeof quietHoursStart !== "number" ||
    typeof quietHoursEnd !== "number" ||
    quietHoursStart === quietHoursEnd
  ) {
    return false;
  }
  const hour = getLocalParts(now, resolveTimezone(timeZone)).hour;
  if (quietHoursStart < quietHoursEnd) {
    return hour >= quietHoursStart && hour < quietHoursEnd;
  }
  // Overnight range, e.g., 22 -> 7
  return hour >= quietHoursStart || hour < quietHoursEnd;
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  const parts = field.split(",");
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return null;
    if (part === "*") {
      for (let i = min; i <= max; i++) values.add(i);
      continue;
    }
    const stepMatch = part.match(/^(\*|\d+-\d+)\/(\d+)$/);
    if (stepMatch) {
      const step = Number(stepMatch[2]);
      if (!Number.isInteger(step) || step <= 0) return null;
      let start = min;
      let end = max;
      if (stepMatch[1] !== "*") {
        const [s, e] = stepMatch[1].split("-").map(Number);
        if (!Number.isInteger(s) || !Number.isInteger(e) || s < min || e > max || s > e) return null;
        start = s;
        end = e;
      }
      for (let i = start; i <= end; i += step) values.add(i);
      continue;
    }
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const s = Number(rangeMatch[1]);
      const e = Number(rangeMatch[2]);
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < min || e > max || s > e) return null;
      for (let i = s; i <= e; i++) values.add(i);
      continue;
    }
    if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n < min || n > max) return null;
      values.add(n);
      continue;
    }
    return null;
  }
  return values.size > 0 ? values : null;
}

export function validateCronExpression(cron: string): {
  valid: boolean;
  minutes?: Set<number>;
  hours?: Set<number>;
  daysOfMonth?: Set<number>;
  months?: Set<number>;
  daysOfWeek?: Set<number>;
} {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return { valid: false };
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const daysOfWeek = parseCronField(fields[4], 0, 6);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
    return { valid: false };
  }
  return { valid: true, minutes, hours, daysOfMonth, months, daysOfWeek };
}

/**
 * Computes the next scheduled UTC timestamp for an automation strictly after `from`.
 * Returns `null` for non-scheduled triggers (manual, webhook) or expired one-time schedules.
 */
export function computeNextRunAt(
  triggerType: AutomationTriggerType,
  config: ScheduleConfig,
  rawTimezone = "UTC",
  from: Date = new Date(),
): Date | null {
  if (triggerType === "manual" || triggerType === "webhook") return null;
  const tz = resolveTimezone(rawTimezone);
  const startBound = config.startAt ? new Date(config.startAt) : null;
  const endBound = config.endAt ? new Date(config.endAt) : null;
  const effectiveFrom =
    startBound && Number.isFinite(startBound.getTime()) && startBound.getTime() > from.getTime()
      ? new Date(startBound.getTime() - 1000)
      : from;
  const clampEnd = (candidate: Date | null): Date | null => {
    if (!candidate) return null;
    if (endBound && Number.isFinite(endBound.getTime()) && candidate.getTime() > endBound.getTime()) {
      return null;
    }
    return candidate;
  };
  const freq = config.frequency;

  if (triggerType === "once" || freq === "once") {
    if (!config.runAt) return null;
    const target = new Date(config.runAt);
    if (!Number.isFinite(target.getTime())) return null;
    if (target.getTime() <= from.getTime()) {
      return clampEnd(
        config.missedPolicy === "run_once" ? new Date(from.getTime() + 1000) : null,
      );
    }
    return clampEnd(target);
  }

  if (freq === "manual") return null;

  if (freq === "interval") {
    const mins = Math.max(5, Math.min(10080, config.intervalMinutes ?? 60));
    return clampEnd(new Date(effectiveFrom.getTime() + mins * 60_000));
  }

  if (freq === "daily") {
    const targetHour = config.hour ?? 9;
    const targetMinute = config.minute ?? 0;
    const local = getLocalParts(effectiveFrom, tz);
    let candidate = zonedPartsToUtc(local.year, local.month, local.day, targetHour, targetMinute, tz);
    if (candidate.getTime() <= effectiveFrom.getTime()) {
      const tomorrow = zonedPartsToUtc(local.year, local.month, local.day + 1, targetHour, targetMinute, tz);
      candidate = tomorrow;
    }
    return clampEnd(candidate);
  }

  if (freq === "weekly") {
    const targetHour = config.hour ?? 9;
    const targetMinute = config.minute ?? 0;
    const allowedDays = new Set(
      config.daysOfWeek?.length ? config.daysOfWeek : [1],
    );
    const local = getLocalParts(effectiveFrom, tz);
    for (let offset = 0; offset <= 7; offset++) {
      const candidate = zonedPartsToUtc(
        local.year,
        local.month,
        local.day + offset,
        targetHour,
        targetMinute,
        tz,
      );
      if (candidate.getTime() <= effectiveFrom.getTime()) continue;
      const candLocal = getLocalParts(candidate, tz);
      if (allowedDays.has(candLocal.weekday)) return clampEnd(candidate);
    }
    return null;
  }

  if (freq === "cron" && config.cron) {
    const parsed = validateCronExpression(config.cron);
    if (!parsed.valid) return null;
    const cursor = new Date(effectiveFrom.getTime());
    cursor.setUTCSeconds(0, 0);
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
    // Bound search to 366 days * 24 * 60 minutes using smart skips.
    const limit = effectiveFrom.getTime() + 366 * 86_400_000;
    while (cursor.getTime() <= limit) {
      const lp = getLocalParts(cursor, tz);
      if (!parsed.months!.has(lp.month)) {
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        cursor.setUTCHours(0, 0, 0, 0);
        continue;
      }
      if (!parsed.daysOfMonth!.has(lp.day) || !parsed.daysOfWeek!.has(lp.weekday)) {
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        cursor.setUTCHours(0, 0, 0, 0);
        continue;
      }
      if (!parsed.hours!.has(lp.hour)) {
        cursor.setUTCMinutes(cursor.getUTCMinutes() + (60 - lp.minute));
        continue;
      }
      if (!parsed.minutes!.has(lp.minute)) {
        cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
        continue;
      }
      return clampEnd(new Date(cursor.getTime()));
    }
    return null;
  }

  return null;
}

export function formatScheduleLabel(
  triggerType: AutomationTriggerType,
  config: ScheduleConfig,
  timezone = "UTC",
): string {
  const tz = resolveTimezone(timezone);
  if (triggerType === "webhook") return "Webhook event";
  if (triggerType === "manual" || config.frequency === "manual") return "Manual";
  if (triggerType === "once" || config.frequency === "once") {
    if (!config.runAt) return "One-time (time not set)";
    try {
      return `Once · ${new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(config.runAt))} (${tz})`;
    } catch {
      return `Once · ${config.runAt}`;
    }
  }
  const hh = String(config.hour ?? 9).padStart(2, "0");
  const mm = String(config.minute ?? 0).padStart(2, "0");
  if (config.frequency === "interval") {
    const mins = config.intervalMinutes ?? 60;
    if (mins % 60 === 0) return `Every ${mins / 60}h`;
    return `Every ${mins}m`;
  }
  if (config.frequency === "daily") return `Daily at ${hh}:${mm} (${tz})`;
  if (config.frequency === "weekly") {
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = (config.daysOfWeek?.length ? config.daysOfWeek : [1])
      .map((d) => names[d] ?? "?")
      .join(", ");
    return `Weekly (${days}) at ${hh}:${mm} (${tz})`;
  }
  if (config.frequency === "cron") return `Cron ${config.cron ?? ""} (${tz})`;
  return "Scheduled";
}

// ============================================================================
// Natural-Language Automation Parser (Deterministic First, Zero AI Cost)
// ============================================================================

export interface ParsedAutomationDraft {
  draft: AutomationCreateInput;
  confidence: "high" | "medium" | "low";
  ambiguousFields: string[];
  sensitivePermissions: string[];
  needsConfirmation: boolean;
  summary: string;
}

const CREATE_AUTOMATION_INTENT_RE =
  /\b(?:automate|create\s+(?:an?\s+)?automation|set\s*up\s+(?:an?\s+)?(?:automation|monitor|reminder|alert|check|report|digest|schedule|shadule|shedule)|(?:set|make|create|add)\s+(?:a\s+|an\s+)?(?:schedule|shadule|shedule|reminder|riminder)\b|(?:schedule|shadule|shedule)\s+(?:an?\s+)?(?:task|check|report|reminder|research|review|audit|run|meeting|call|for)|remind\s+me\s+(?!what\b|how\b|why\b|who\b|where\b|when\b|which\b)|monitor\s+(?:my\s+)?(?:website|site|url|api|endpoint|https?:\/\/)|check\s+(?:my\s+)?(?:website|site|url|api|endpoint|https?:\/\/)\s+every|every\s+(?:\d+\s*(?:min(?:ute)?s?|hrs?|hours?)|day|morning|afternoon|evening|night|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b.{0,80}\b(?:check|monitor|notify|alert|remind|research|report|summarize|review|audit|scan|test|fix))\b/i;

const MULTILINGUAL_CREATE_INTENT_RE =
  /(?:याद\s*दिला(?:\s*(?:देना|दो|दीजिए|ओ|ना|एं|इए))|रिमाइंडर\s*(?:सेट|लगा)|शेड्यूल\s*(?:सेट|लगा|बना)|हर\s*(?:दिन|सुबह|शाम|रात|घंटे|\d+\s*(?:मिनट|घंट))|वेबसाइट.{0,30}(?:मॉनिटर|चेक)|yaad\s+dila(?:o|na|dena|do|\s+dena|\s+do|\s+dijiye)|(?:reminder|riminder|schedule|shadule|shedule)\s+(?:set|lagao|lgao|banao|karo|kro|krdo|kardo|karjo)|(?:\d{1,2}\s*(?:bje|baje|vagye|vage|vajta|wajta)\s+(?:ka|ko|no|cha|nu)?\s*(?:schedule|shadule|shedule|reminder|riminder))|har\s+(?:din|roz|subah|shaam|raat|ghante|\d+\s*(?:min|minute|ghante))|યાદ\s*(?:અપાવજો|કરાવજો)|રિમાઇન્ડર|શેડ્યૂલ|દર\s*(?:\d+\s*(?:મિનિટે|કલાકે)|રોજ|સવારે|સાંજે)|आठवण\s*(?:करून\s*दे|ठेव)|वेळापत्रक|recuérdame|recordatorio|rappelle[- ]moi|erinnere\s+mich|ذكرني|تذكير)/iu;

const FALSE_POSITIVE_GUARD_RE =
  /^(?:how|what|why|when|where|who|which|can\s+you\s+explain|explain|help\s+me\s+understand|define|describe|tell\s+me\s+about|what\s+if|suppose|in\s+theory)\b|\b(?:yesterday|last\s+week|last\s+month|ago\s+i|i\s+already\s+scheduled)\b/i;

export function isAutomationCreationPrompt(prompt: string): boolean {
  const clean = prompt.trim();
  if (clean.length < 8 || clean.length > 1500) return false;
  if (FALSE_POSITIVE_GUARD_RE.test(clean)) return false;
  // Avoid triggering on coding/concept questions that happen to mention "monitor" or "remind"
  if (/\?\s*$/.test(clean) && !/\b(?:can\s+you|could\s+you|please|will\s+you)\s+(?:set\s*up|create|schedule|remind|monitor)\b/i.test(clean) && !MULTILINGUAL_CREATE_INTENT_RE.test(clean)) {
    return false;
  }
  return CREATE_AUTOMATION_INTENT_RE.test(clean) || MULTILINGUAL_CREATE_INTENT_RE.test(clean);
}

/**
 * Parses explicit natural one-time date/time phrases (e.g., "in 30 minutes",
 * "tomorrow at 9am", "kal subah 9 baje", "today at 6pm") in `timeZone`.
 */
function parseOneTimeSchedule(
  text: string,
  tz: string,
  now = new Date(),
): Date | null {
  const relMin = text.match(/\bin\s+(\d{1,4})\s*(?:m|min|mins|minute|minutes)\b/i);
  if (relMin) {
    const mins = Number(relMin[1]);
    if (mins >= 1 && mins <= 10080) return new Date(now.getTime() + mins * 60_000);
  }
  const relHr = text.match(/\bin\s+(\d{1,3})\s*(?:h|hr|hrs|hour|hours)\b/i);
  if (relHr) {
    const hrs = Number(relHr[1]);
    if (hrs >= 1 && hrs <= 168) return new Date(now.getTime() + hrs * 3_600_000);
  }
  const isTomorrow = /\b(?:tomorrow|kal|aavtikale|udya|mañana|demain|morgen)\b|कल|આવતીકાલે|उद्या|غداً/iu.test(text);
  const isToday = /\b(?:today|aaj|aaje|hoy|aujourd'hui|heute)\b|आज|આજે|اليوم/iu.test(text);
  if (isTomorrow || isToday) {
    const time = parseTimeOfDay(text) ?? { hour: 9, minute: 0 };
    const local = getLocalParts(now, tz);
    const dayOffset = isTomorrow ? 1 : 0;
    const target = zonedPartsToUtc(local.year, local.month, local.day + dayOffset, time.hour, time.minute, tz);
    if (target.getTime() > now.getTime()) return target;
    if (isToday) return zonedPartsToUtc(local.year, local.month, local.day + 1, time.hour, time.minute, tz);
  }
  return null;
}

const DAY_NAME_MAP: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

function parseTimeOfDay(text: string): { hour: number; minute: number; meridiemAmbiguous?: boolean } | null {
  const m12 = text.match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (m12) {
    let hour = Number(m12[1]);
    const minute = m12[2] ? Number(m12[2]) : 0;
    const period = m12[3].toLowerCase();
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      if (period === "pm" && hour !== 12) hour += 12;
      if (period === "am" && hour === 12) hour = 0;
      return { hour, minute, meridiemAmbiguous: false };
    }
  }
  const m24 = text.match(/\bat\s+(\d{1,2}):(\d{2})\b/i);
  if (m24) {
    const hour = Number(m24[1]);
    const minute = Number(m24[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute, meridiemAmbiguous: false };
    }
  }
  const mBaje = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(?:bje|baje|bj|bja|vagye|vage|vaje|vajta|wajta|o'?\s*clock|वाग्ये|बजे|वाजता|वाजे)\b/iu);
  if (mBaje) {
    let hour = Number(mBaje[1]);
    const minute = mBaje[2] ? Number(mBaje[2]) : 0;
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      const hasEvening = /(?:shaam|sham|sanje|sandhyakali|evening|raat|rat|ratre|ratri|night|dopahar|bapore|afternoon|शाम|रात|दोपहर|સાંજે|રાત્રે|બપોરે|संध्याकाळी|रात्री|दुपारी)/i.test(text);
      const hasMorning = /(?:subah|subh|savare|sakali|morning|सुबह|સવારે|सकाळी)/i.test(text);
      if (hasEvening && hour < 12) {
        hour += 12;
        return { hour, minute, meridiemAmbiguous: false };
      }
      if (hasMorning) {
        if (hour === 12) hour = 0;
        return { hour, minute, meridiemAmbiguous: false };
      }
      return { hour, minute, meridiemAmbiguous: true };
    }
    if (hour >= 13 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute, meridiemAmbiguous: false };
    }
  }
  if (/\b(?:morning|subah|savare|sakali)\b|सुबह|સવારે|सकाळी/i.test(text)) return { hour: 9, minute: 0 };
  if (/\b(?:afternoon|dopahar|bapore)\b|दोपहर|બપોરે|दुपारी/i.test(text)) return { hour: 14, minute: 0 };
  if (/\b(?:evening|shaam|sham|sanje)\b|शाम|સાંજે|संध्याकाळी/i.test(text)) return { hour: 18, minute: 0 };
  if (/\b(?:night|raat|rat|ratre)\b|रात|રાત્રે|रात्री/i.test(text)) return { hour: 21, minute: 0 };
  return null;
}

export function parseAutomationPrompt(
  prompt: string,
  defaultTimezone = "UTC",
): ParsedAutomationDraft {
  const text = prompt.trim();
  const tz = resolveTimezone(defaultTimezone);
  const ambiguousFields: string[] = [];
  const sensitivePermissions: string[] = [];

  const urlMatch = text.match(/https?:\/\/[^\s<>"')]+/i);
  const extractedUrl = urlMatch?.[0]?.replace(/[.,;!?]+$/, "");
  const repoMatch = text.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/);
  const prMatch = text.match(/\b(?:pr|pull\s+request)\s*#?(\d{1,7})\b/i);
  const cronMatch = text.match(/\bcron[:\s]+([*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+)/i);

  // Detect template/handler
  let templateId: AutomationTemplateId = "scheduled_reminder";
  if (/\b(?:api\s+health|health\s+endpoint|\/health|api\s+status|monitor\s+(?:my\s+)?api|check\s+(?:my\s+)?api)\b/i.test(text)) {
    templateId = "api_health_monitor";
  } else if (/\b(?:website|site|uptime|goes?\s+down|downtime|monitor\s+https?:\/\/|check\s+https?:\/\/)\b/i.test(text) || (extractedUrl && /\b(?:check|monitor|ping|watch|uptime|down)\b/i.test(text))) {
    templateId = "website_monitor";
  } else if (/\b(?:pull\s+request|pr\s+review|review\s+(?:my\s+)?pr|review\s+pull)\b/i.test(text)) {
    templateId = "pr_review";
  } else if (/\b(?:fix\s+bugs?|bug\s+detection|bug\s+triage|auto[\s-]?fix)\b/i.test(text)) {
    templateId = "bug_fix";
  } else if (/\b(?:auto[\s-]?test|run\s+tests?|regression\s+tests?|automatic\s+testing)\b/i.test(text)) {
    templateId = "auto_testing";
  } else if (/\b(?:code\s+maintenance|maintenance\s+audit|dependency\s+check|outdated\s+dependencies)\b/i.test(text)) {
    templateId = "code_maintenance";
  } else if (/\b(?:auto[\s-]?coding|implement|write\s+code|edit\s+files?)\b/i.test(text)) {
    templateId = "auto_coding";
  } else if (/\b(?:research|news|updates?|briefing|search\s+(?:the\s+)?web)\b/i.test(text)) {
    templateId = "daily_research";
  } else if (/\b(?:report|digest|summary\s+of\s+(?:runs|failures|automations))\b/i.test(text)) {
    templateId = "recurring_report";
  } else if (/\b(?:alert\s+if|notify\s+(?:me\s+)?(?:if|when)|condition|threshold|failure\s+spike)\b/i.test(text) && !extractedUrl) {
    templateId = "conditional_notification";
  }

  const template = getAutomationTemplate(templateId)!;
  let triggerType: AutomationTriggerType = template.defaults.triggerType;
  let scheduleConfig: ScheduleConfig = { ...template.defaults.scheduleConfig };
  let scheduleRecognized = false;

  const everyMin = text.match(/\b(?:every|har|dar)\s+(\d+)\s*(?:m|min|mins|minute|minutes|मिनट|મિનિટ)\b/i) ?? text.match(/(?:हर|દર)\s+(\d+)\s*(?:मिनट|મિનિટ|મિનિટે)/i);
  const everyHour = text.match(/\b(?:every|har|dar)\s+(\d+)\s*(?:h|hr|hrs|hour|hours|ghante|घंटे|કલાક)\b/i) ?? text.match(/(?:हर|દર)\s+(\d+)\s*(?:घंटे|કલાક|કલાકે)/i);
  const hourly = /\bhourly|every\s+hour|har\s+ghante\b|हर\s*घंटे|દર\s*કલાકે/i.test(text);
  const daily = /\bdaily|every\s+(?:day|morning|afternoon|evening|night)|har\s+(?:din|roz|subah|shaam|raat)\b|हर\s*(?:दिन|सुबह|शाम|रात)|रोज|દરરોજ|દર\s*(?:રોજ|સવારે|સાંજે)/iu.test(text);
  const weeklyMatch = text.match(/\bevery\s+(sunday|sun|monday|mon|tuesday|tue|wednesday|wed|thursday|thu|friday|fri|saturday|sat)\b/i);
  const timeOfDay = parseTimeOfDay(text);
  if (timeOfDay?.meridiemAmbiguous) {
    ambiguousFields.push("schedule.meridiem");
  }
  const oneTimeTarget = !daily && !weeklyMatch && !everyMin && !everyHour && !hourly
    ? parseOneTimeSchedule(text, tz)
    : null;

  if (cronMatch) {
    const valid = validateCronExpression(cronMatch[1]);
    if (valid.valid) {
      triggerType = "recurring";
      scheduleConfig = { frequency: "cron", cron: cronMatch[1].trim(), missedPolicy: "skip" };
      scheduleRecognized = true;
    } else {
      ambiguousFields.push("schedule.cron");
    }
  } else if (/\bwebhook|on\s+push|on\s+pull\s+request|when\s+an?\s+event\b/i.test(text)) {
    triggerType = "webhook";
    scheduleConfig = { frequency: "manual", missedPolicy: "skip" };
    scheduleRecognized = true;
  } else if (oneTimeTarget) {
    triggerType = "once";
    scheduleConfig = {
      frequency: "once",
      runAt: oneTimeTarget.toISOString(),
      missedPolicy: "run_once",
    };
    scheduleRecognized = true;
  } else if (everyMin) {
    const mins = Number(everyMin[1]);
    if (mins >= 5 && mins <= 10080) {
      triggerType = "recurring";
      scheduleConfig = { frequency: "interval", intervalMinutes: mins, missedPolicy: "skip" };
      scheduleRecognized = true;
    } else {
      ambiguousFields.push("schedule.intervalMinutes");
      scheduleConfig = { frequency: "interval", intervalMinutes: Math.max(5, Math.min(10080, mins)), missedPolicy: "skip" };
    }
  } else if (everyHour) {
    const hrs = Number(everyHour[1]);
    const mins = Math.max(5, Math.min(10080, hrs * 60));
    triggerType = "recurring";
    scheduleConfig = { frequency: "interval", intervalMinutes: mins, missedPolicy: "skip" };
    scheduleRecognized = true;
  } else if (hourly) {
    triggerType = "recurring";
    scheduleConfig = { frequency: "interval", intervalMinutes: 60, missedPolicy: "skip" };
    scheduleRecognized = true;
  } else if (weeklyMatch) {
    const day = DAY_NAME_MAP[weeklyMatch[1].toLowerCase()] ?? 1;
    triggerType = "recurring";
    scheduleConfig = {
      frequency: "weekly",
      daysOfWeek: [day],
      hour: timeOfDay?.hour ?? 9,
      minute: timeOfDay?.minute ?? 0,
      missedPolicy: "run_once",
    };
    scheduleRecognized = Boolean(timeOfDay);
    if (!timeOfDay) ambiguousFields.push("schedule.time");
  } else if (daily) {
    triggerType = "recurring";
    scheduleConfig = {
      frequency: "daily",
      hour: timeOfDay?.hour ?? 9,
      minute: timeOfDay?.minute ?? 0,
      missedPolicy: "run_once",
    };
    scheduleRecognized = true;
    if (!timeOfDay) ambiguousFields.push("schedule.time");
  } else if (timeOfDay) {
    triggerType = "recurring";
    scheduleConfig = {
      frequency: "daily",
      hour: timeOfDay.hour,
      minute: timeOfDay.minute,
      missedPolicy: "run_once",
    };
    scheduleRecognized = true;
  } else if (/\bweekly|every\s+week\b/i.test(text)) {
    triggerType = "recurring";
    scheduleConfig = { frequency: "weekly", daysOfWeek: [1], hour: 9, minute: 0, missedPolicy: "run_once" };
    ambiguousFields.push("schedule.dayAndTime");
  } else {
    ambiguousFields.push("schedule");
  }

  // Missing required monitor URL
  if ((templateId === "website_monitor" || templateId === "api_health_monitor") && !extractedUrl) {
    ambiguousFields.push("eventConditions.url");
  }

  // Sensitive permission detection
  const permissions: AutomationPermissions = { ...template.defaults.permissions };
  if (/\b(?:push|commit|write\s+(?:to\s+)?(?:repo|files?)|edit\s+files?|modify\s+files?|auto[\s-]?fix)\b/i.test(text)) {
    permissions.allowRepoWrite = true;
    permissions.requireApprovalForWrites = true;
    sensitivePermissions.push("Repository writes (approval required)");
  }
  if (/\b(?:delete|remove|drop|purge|wipe)\b/i.test(text)) {
    permissions.allowDestructive = true;
    permissions.requireApprovalForWrites = true;
    sensitivePermissions.push("Destructive operations (approval required)");
  }
  if (/\b(?:merge|auto[\s-]?merge)\b/i.test(text)) {
    permissions.allowMerge = true;
    permissions.requireApprovalForWrites = true;
    sensitivePermissions.push("Pull request merge (approval required)");
  }
  if (/\b(?:deploy|release\s+to\s+prod|production\s+deploy)\b/i.test(text)) {
    permissions.allowDeploy = true;
    permissions.requireApprovalForWrites = true;
    sensitivePermissions.push("Production deployment (approval required)");
  }
  if (permissions.allowRepoWrite && !sensitivePermissions.length) {
    sensitivePermissions.push("Repository writes (approval required)");
  }

  const eventConditions: EventConditions = {
    ...template.defaults.eventConditions,
    ...(extractedUrl ? { url: extractedUrl } : {}),
    notifyOn:
      /\bonly\s+(?:if|when)\s+(?:it\s+)?(?:fails?|goes?\s+down|errors?|breaks?)|if\s+(?:it\s+)?goes?\s+down\b/i.test(text)
        ? "on_failure"
        : template.defaults.eventConditions.notifyOn,
  };

  const targetRef: TargetRef = {
    ...(extractedUrl ? { url: extractedUrl } : {}),
    ...(repoMatch && !extractedUrl?.includes(repoMatch[1]) ? { githubRepo: repoMatch[1] } : {}),
    ...(prMatch ? { prNumber: Number(prMatch[1]) } : {}),
  };

  const shortName = (() => {
    if (templateId === "website_monitor" && extractedUrl) {
      try {
        return `Monitor ${new URL(extractedUrl).hostname}`;
      } catch {
        return "Website Monitor";
      }
    }
    if (templateId === "api_health_monitor" && extractedUrl) {
      try {
        return `API Health · ${new URL(extractedUrl).hostname}`;
      } catch {
        return "API Health Monitor";
      }
    }
    if (templateId === "pr_review" && targetRef.githubRepo) {
      return `PR Review · ${targetRef.githubRepo}`;
    }
    if (templateId === "scheduled_reminder") {
      const cleaned = text
        .replace(/^(?:please\s+)?remind\s+me\s+/i, "")
        .replace(/\b(?:every\s+[\w\s:]+|daily|hourly|weekly|tomorrow|today|kal|aaj|subah|shaam|sham|raat|rat|dopahar|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{1,2}(?::\d{2})?\s*(?:bje|baje|bj|vagye|vage|vajta|am|pm)|(?:ka|ko|ki|no|nu|cha)\s+(?:schedule|shadule|shedule|reminder)|(?:schedule|shadule|shedule|reminder)\s+(?:set|lagao|lgao|banao|karo|kro|karjo)|set\s+(?:a\s+)?(?:schedule|shadule|shedule|reminder)|yaad\s+dilao|set|karo|kro|krdo|kardo|lagao|banao|karjo|please|ka|ko|ki)\b/gi, "")
        .replace(/^to\s+/i, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!cleaned || cleaned.length < 2) {
        ambiguousFields.push("task");
      }
      return cleaned ? `Remind: ${cleaned.slice(0, 60)}` : "Scheduled Reminder";
    }
    return template.name;
  })();

  const draft: AutomationCreateInput = {
    ...template.defaults,
    name: shortName.slice(0, 120),
    description: template.summary.slice(0, 500),
    instructions: text.slice(0, 6000),
    templateId,
    status: "active",
    triggerType,
    scheduleConfig,
    timezone: tz,
    eventConditions,
    targetRef,
    permissions,
  };

  const needsConfirmation =
    ambiguousFields.length > 0 ||
    sensitivePermissions.length > 0 ||
    !template.backgroundReady;

  const confidence: ParsedAutomationDraft["confidence"] =
    !ambiguousFields.length && scheduleRecognized
      ? "high"
      : ambiguousFields.length <= 1
        ? "medium"
        : "low";

  return {
    draft,
    confidence,
    ambiguousFields,
    sensitivePermissions,
    needsConfirmation,
    summary: `${draft.name} · ${formatScheduleLabel(draft.triggerType, draft.scheduleConfig, draft.timezone)}`,
  };
}

// ============================================================================
// Natural-Language Automation Management Parser (Chat CRUD)
// ============================================================================

export type AutomationChatCommand =
  | { type: "list"; statusFilter?: "active" | "paused" | "disabled" }
  | { type: "pause"; query: string }
  | { type: "resume"; query: string }
  | { type: "run_now"; query: string }
  | { type: "cancel"; query: string }
  | { type: "delete"; query: string }
  | {
      type: "edit";
      query: string;
      schedulePatch?: Partial<ScheduleConfig>;
      triggerType?: AutomationTriggerType;
      url?: string;
    };

function cleanTargetQuery(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/^(?:the|my|this|that)\s+/i, "")
    .replace(/\s+(?:automation|workflow|monitor|reminder|job|task|run|check)$/i, "")
    .replace(/[.!?]+$/, "")
    .trim();
}

const META_QUESTION_RE =
  /^(?:how|what|why|when|where|can\s+you\s+explain|explain|help\s+me\s+understand|tell\s+me\s+about)\b/i;

/**
 * Parses natural-language commands to list, pause, resume, run, cancel, edit, or
 * delete existing automations directly in chat without invoking an AI model.
 * Returns `null` for ordinary chat prompts so Assistant/Agent modes stay untouched.
 */
export function parseAutomationManagementCommand(
  prompt: string,
): AutomationChatCommand | null {
  const text = prompt.trim();
  if (text.length < 6 || text.length > 400 || META_QUESTION_RE.test(text)) {
    return null;
  }

  // List / show automations
  if (
    /^(?:list|show|view|display|get)\s+(?:all\s+)?(?:my\s+)?(active|paused|disabled)?\s*automations?(?:\s+please)?[.!?]?$/i.test(
      text,
    ) ||
    /^what\s+automations?\s+(?:do\s+i\s+have|are\s+(?:active|running|paused))[.!?]?$/i.test(
      text,
    ) ||
    /^(?:mere|meri|my|all)?\s*(?:saare|sab|all)?\s*(active|paused|disabled)?\s*automations?\s+(?:dikhao|batao|list\s+k(?:a)?ro|show\s+k(?:a)?ro)[.!?]?$/i.test(
      text,
    )
  ) {
    const statusMatch = text.match(/\b(active|paused|disabled)\b/i);
    return {
      type: "list",
      ...(statusMatch
        ? { statusFilter: statusMatch[1].toLowerCase() as "active" | "paused" | "disabled" }
        : {}),
    };
  }

  // Hinglish pause / resume / delete
  const hinglishPause = text.match(
    /^(.+?)\s+(?:automation|monitor|reminder|schedule)\s+(?:ko\s+)?(?:pause|band|stop)\s+k(?:a)?ro[.!?]?$/i,
  );
  if (hinglishPause) {
    const query = cleanTargetQuery(hinglishPause[1]);
    if (query.length >= 2) return { type: "pause", query };
  }
  const hinglishResume = text.match(
    /^(.+?)\s+(?:automation|monitor|reminder|schedule)\s+(?:ko\s+)?(?:resume|chalu|start|enable)\s+k(?:a)?ro[.!?]?$/i,
  );
  if (hinglishResume) {
    const query = cleanTargetQuery(hinglishResume[1]);
    if (query.length >= 2) return { type: "resume", query };
  }
  const hinglishDelete = text.match(
    /^(.+?)\s+(?:automation|monitor|reminder|schedule)\s+(?:ko\s+)?(?:delete|hatao|remove)\s+k(?:a)?ro[.!?]?$/i,
  );
  if (hinglishDelete) {
    const query = cleanTargetQuery(hinglishDelete[1]);
    if (query.length >= 2) return { type: "delete", query };
  }

  // Pause
  const pauseMatch = text.match(
    /^(?:pause|disable|stop|halt)\s+(?:the\s+|my\s+)?(?:automation\s+|monitor\s+|reminder\s+|workflow\s+)?(.+?)(?:\s+automation|\s+monitor|\s+reminder|\s+workflow)?[.!?]?$/i,
  );
  if (pauseMatch && /\b(?:automation|monitor|reminder|workflow|check|report|digest|briefing|alert)\b/i.test(text)) {
    const query = cleanTargetQuery(pauseMatch[1]);
    if (query.length >= 2) return { type: "pause", query };
  }

  // Resume / enable
  const resumeMatch = text.match(
    /^(?:resume|unpause|enable|re-?enable|reactivate|start)\s+(?:the\s+|my\s+)?(?:automation\s+|monitor\s+|reminder\s+|workflow\s+)?(.+?)(?:\s+automation|\s+monitor|\s+reminder|\s+workflow)?[.!?]?$/i,
  );
  if (resumeMatch && /\b(?:automation|monitor|reminder|workflow|check|report|digest|briefing|alert)\b/i.test(text)) {
    const query = cleanTargetQuery(resumeMatch[1]);
    if (query.length >= 2) return { type: "resume", query };
  }

  // Run now / trigger
  const runMatch = text.match(
    /^(?:run|trigger|execute)\s+(?:the\s+|my\s+)?(?:automation\s+|monitor\s+|reminder\s+|workflow\s+)?(.+?)(?:\s+automation|\s+monitor|\s+reminder|\s+workflow)?(?:\s+(?:now|right\s+now|immediately))?[.!?]?$/i,
  );
  if (runMatch && /\b(?:automation|monitor|reminder|workflow|check|report|digest|briefing)\b/i.test(text)) {
    const query = cleanTargetQuery(runMatch[1]);
    if (query.length >= 2) return { type: "run_now", query };
  }

  // Cancel active run
  const cancelMatch = text.match(
    /^(?:cancel|abort)\s+(?:the\s+|my\s+)?(?:running\s+|queued\s+|active\s+)?(?:automation\s+|run\s+|job\s+)?(.+?)(?:\s+run|\s+automation|\s+job)?[.!?]?$/i,
  );
  if (cancelMatch && /\b(?:automation|run|job|monitor|reminder|workflow)\b/i.test(text)) {
    const query = cleanTargetQuery(cancelMatch[1]);
    if (query.length >= 2) return { type: "cancel", query };
  }

  // Delete (will ALWAYS require confirmation in UI)
  const deleteMatch = text.match(
    /^(?:delete|remove)\s+(?:the\s+|my\s+)?(?:automation\s+|monitor\s+|reminder\s+|workflow\s+)?(.+?)(?:\s+automation|\s+monitor|\s+reminder|\s+workflow)?[.!?]?$/i,
  );
  if (deleteMatch && /\b(?:automation|monitor|reminder|workflow)\b/i.test(text)) {
    const query = cleanTargetQuery(deleteMatch[1]);
    if (query.length >= 2) return { type: "delete", query };
  }

  // Edit / reschedule
  const editMatch = text.match(
    /^(?:edit|update|change|reschedule|move)\s+(?:the\s+|my\s+)?(?:automation\s+|monitor\s+|reminder\s+|workflow\s+)?(.+?)\s+(?:to|every|at)\s+(.+)[.!?]?$/i,
  );
  if (editMatch && /\b(?:automation|monitor|reminder|workflow|schedule|daily|hourly|weekly|minutes?|hours?|am|pm|https?:\/\/)\b/i.test(text)) {
    const rawTarget = editMatch[1];
    const targetPhrase = editMatch[2].trim();
    const query = cleanTargetQuery(rawTarget);
    if (query.length >= 2) {
      const fullChange = `${text.match(/\b(?:to|every|at)\s+/i)?.[0] ?? "to "}${targetPhrase}`;
      const schedulePatch: Partial<ScheduleConfig> = {};
      let triggerType: AutomationTriggerType | undefined;
      let url: string | undefined;

      const urlMatch = targetPhrase.match(/https?:\/\/[^\s<>"')]+/i);
      if (urlMatch) url = urlMatch[0].replace(/[.,;!?]+$/, "");

      const everyMin = fullChange.match(/\bevery\s+(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
      const everyHour = fullChange.match(/\bevery\s+(\d+)\s*(?:h|hr|hrs|hour|hours)\b/i);
      const hourly = /\bhourly|every\s+hour\b/i.test(fullChange);
      const weeklyMatch = fullChange.match(/\bevery\s+(sunday|sun|monday|mon|tuesday|tue|wednesday|wed|thursday|thu|friday|fri|saturday|sat)\b/i);
      const cronMatch = fullChange.match(/\bcron[:\s]+([*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+\s+[*0-9,\-/]+)/i);
      const timeOfDay = parseTimeOfDay(fullChange);

      if (cronMatch && validateCronExpression(cronMatch[1]).valid) {
        triggerType = "recurring";
        schedulePatch.frequency = "cron";
        schedulePatch.cron = cronMatch[1].trim();
      } else if (everyMin) {
        const mins = Math.max(5, Math.min(10080, Number(everyMin[1])));
        triggerType = "recurring";
        schedulePatch.frequency = "interval";
        schedulePatch.intervalMinutes = mins;
      } else if (everyHour) {
        const mins = Math.max(5, Math.min(10080, Number(everyHour[1]) * 60));
        triggerType = "recurring";
        schedulePatch.frequency = "interval";
        schedulePatch.intervalMinutes = mins;
      } else if (hourly) {
        triggerType = "recurring";
        schedulePatch.frequency = "interval";
        schedulePatch.intervalMinutes = 60;
      } else if (weeklyMatch) {
        triggerType = "recurring";
        schedulePatch.frequency = "weekly";
        schedulePatch.daysOfWeek = [DAY_NAME_MAP[weeklyMatch[1].toLowerCase()] ?? 1];
        if (timeOfDay) {
          schedulePatch.hour = timeOfDay.hour;
          schedulePatch.minute = timeOfDay.minute;
        }
      } else if (timeOfDay) {
        triggerType = "recurring";
        schedulePatch.frequency = "daily";
        schedulePatch.hour = timeOfDay.hour;
        schedulePatch.minute = timeOfDay.minute;
      }

      if (Object.keys(schedulePatch).length > 0 || url) {
        return {
          type: "edit",
          query,
          ...(Object.keys(schedulePatch).length > 0 ? { schedulePatch } : {}),
          ...(triggerType ? { triggerType } : {}),
          ...(url ? { url } : {}),
        };
      }
    }
  }

  return null;
}

export function isAutomationPrompt(prompt: string): boolean {
  return (
    isAutomationCreationPrompt(prompt) ||
    parseAutomationManagementCommand(prompt) !== null
  );
}

// ============================================================================
// Non-Intrusive Context-Aware Automation Suggestion Engine
// ============================================================================

export interface AutomationSuggestion {
  fingerprint: string;
  title: string;
  reason: string;
  scheduleLabel: string;
  templateId: AutomationTemplateId;
  draft: AutomationCreateInput;
}

const GREETING_OR_CASUAL_RE =
  /^(?:hi+|hello+|hey+|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|ok|okay|cool|great|nice|bye|namaste|kem\s+cho|how\s+are\s+you|who\s+are\s+you|what\s+is|explain|define|write\s+a\s+(?:poem|story|joke|essay))\b/i;

const HIGH_VALUE_SUGGESTION_RE =
  /(?:https?:\/\/[^\s<>"')]+.{0,60}\b(?:uptime|downtime|status|alive|health|goes?\s+down|keeps?\s+failing|monitor|watch)\b|\b(?:keep\s+(?:me\s+)?updated|track\s+(?:this|the|latest|price|updates?|news|releases?)|let\s+me\s+know\s+when|every\s+(?:week|day|morning|month)|need\s+to\s+remember\s+to|upcoming\s+deadline|recurring\s+report|weekly\s+digest|daily\s+news|stay\s+informed\s+on)\b)/i;

/**
 * Deterministically evaluates whether the user's message represents a genuinely
 * valuable background automation opportunity. Strict rules:
 * - Never suggests for greetings, explanations, casual chat, or existing explicit requests.
 * - Never activates anything automatically; returns a draft awaiting user consent.
 * - Respects disabled preference and dismissed fingerprints.
 */
export function evaluateAutomationSuggestion(
  prompt: string,
  options?: {
    timezone?: string;
    disabled?: boolean;
    dismissedFingerprints?: ReadonlySet<string>;
  },
): AutomationSuggestion | null {
  if (options?.disabled) return null;
  const text = prompt.trim();
  if (text.length < 22 || text.length > 1500) return null;
  if (GREETING_OR_CASUAL_RE.test(text)) return null;
  if (isAutomationPrompt(text)) return null;
  if (!HIGH_VALUE_SUGGESTION_RE.test(text)) return null;

  const tz = resolveTimezone(options?.timezone ?? "UTC");
  const urlMatch = text.match(/https?:\/\/[^\s<>"')]+/i);
  const url = urlMatch?.[0]?.replace(/[.,;!?]+$/, "");

  let templateId: AutomationTemplateId = "daily_research";
  let title = "Track updates automatically";
  let reason = "Run cited checks in the background instead of asking manually each time.";
  let triggerType: AutomationTriggerType = "recurring";
  let scheduleConfig: ScheduleConfig = { frequency: "daily", hour: 9, minute: 0, missedPolicy: "skip" };

  if (url) {
    templateId = "website_monitor";
    let host = "this site";
    try {
      host = new URL(url).hostname;
    } catch {
      /* fallback */
    }
    title = `Monitor ${host} automatically`;
    reason = "Checks uptime and latency in the background with zero AI cost.";
    scheduleConfig = { frequency: "interval", intervalMinutes: 30, missedPolicy: "skip" };
  } else if (/\b(?:remember\s+to|upcoming\s+deadline)\b/i.test(text)) {
    templateId = "scheduled_reminder";
    const oneTime = parseOneTimeSchedule(text, tz);
    if (oneTime) {
      triggerType = "once";
      scheduleConfig = { frequency: "once", runAt: oneTime.toISOString(), missedPolicy: "run_once" };
    } else {
      scheduleConfig = { frequency: "daily", hour: 9, minute: 0, missedPolicy: "run_once" };
    }
    title = "Set a scheduled reminder";
    reason = "Sends a single reminder in your timezone even if this tab is closed.";
  } else if (/\b(?:weekly\s+digest|recurring\s+report)\b/i.test(text)) {
    templateId = "recurring_report";
    scheduleConfig = { frequency: "weekly", daysOfWeek: [1], hour: 9, minute: 0, missedPolicy: "run_once" };
    title = "Automate a weekly digest";
    reason = "Compiles your summary on schedule automatically.";
  }

  const fingerprint = `${templateId}:${(url ?? text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 48))}`;
  if (options?.dismissedFingerprints?.has(fingerprint)) return null;

  const tpl = getAutomationTemplate(templateId)!;
  const draft: AutomationCreateInput = {
    ...tpl.defaults,
    name: title.slice(0, 120),
    description: reason.slice(0, 500),
    instructions: text.slice(0, 2000),
    templateId,
    status: "paused",
    triggerType,
    scheduleConfig,
    timezone: tz,
    eventConditions: {
      ...tpl.defaults.eventConditions,
      ...(url ? { url } : {}),
    },
    targetRef: {
      ...tpl.defaults.targetRef,
      ...(url ? { url } : {}),
    },
  };

  return {
    fingerprint,
    title,
    reason,
    scheduleLabel: formatScheduleLabel(triggerType, scheduleConfig, tz),
    templateId,
    draft,
  };
}

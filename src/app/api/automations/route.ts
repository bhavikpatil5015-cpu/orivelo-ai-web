import { z } from "zod";
import { AUTOMATION_TEMPLATES, automationCreateSchema } from "@/lib/automations";
import { identity } from "@/server/auth";
import { admin, body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { isWorkersAiAvailable } from "@/server/workers-ai";
import {
  createAutomation,
  interpretAutomationPrompt,
  listAutomationsDashboard,
  markNotificationsRead,
  pauseAllUserAutomations,
} from "@/server/automations/orchestrator";

export const GET = route(async (req) => {
  const { id } = await identity(req);
  const params = new URL(req.url).searchParams;
  const search = params.get("search") ?? "";
  const status = params.get("status") ?? "";
  const [data, workersAiAvailable] = await Promise.all([
    listAutomationsDashboard(id, { search, status }),
    isWorkersAiAvailable(),
  ]);
  return {
    ...data,
    templates: AUTOMATION_TEMPLATES,
    isAdmin: admin(id),
    capabilities: {
      workersAiAvailable,
      webSearchConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
      githubConfigured: Boolean(process.env.GITHUB_TOKEN?.trim()),
      webhookHmacConfigured: Boolean(
        process.env.AUTOMATION_WEBHOOK_MASTER_KEY &&
          process.env.AUTOMATION_WEBHOOK_MASTER_KEY.trim().length >= 16,
      ),
      dispatchSecretConfigured: Boolean(
        process.env.AUTOMATION_DISPATCH_SECRET &&
          process.env.AUTOMATION_DISPATCH_SECRET.trim().length >= 16,
      ),
      shellRuntimeAvailable: false,
    },
  };
});

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("interpret"),
    prompt: z.string().trim().min(4).max(1500),
    timezone: z.string().trim().max(80).default("UTC"),
    useAi: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("create"),
    automation: automationCreateSchema,
    generateWebhookToken: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("mark_notifications_read"),
    notificationIds: z.array(z.uuid()).max(50).optional(),
  }),
  z.object({
    action: z.literal("pause_all"),
  }),
]);

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:write", id, 25, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many automation requests. Wait ${rl.retryAfterSeconds}s and retry.`,
      { code: "rate_limit", retryAfterSeconds: rl.retryAfterSeconds },
    );
  }
  const input = await body(req, postSchema, 32768);
  if (input.action === "interpret") {
    if (input.useAi) {
      const interpretRl = await checkDistributedRateLimit(
        "automations:interpret",
        id,
        15,
        60,
      );
      if (!interpretRl.ok) {
        throw new Problem(
          429,
          `Too many AI interpretation requests. Wait ${interpretRl.retryAfterSeconds}s and retry.`,
          { code: "rate_limit", retryAfterSeconds: interpretRl.retryAfterSeconds },
        );
      }
    }
    return interpretAutomationPrompt(
      input.prompt,
      input.timezone,
      input.useAi,
      req.signal,
      id,
    );
  }
  if (input.action === "mark_notifications_read") {
    return markNotificationsRead(id, input.notificationIds);
  }
  if (input.action === "pause_all") {
    return pauseAllUserAutomations(id);
  }
  return createAutomation(id, input.automation, {
    generateWebhookToken: input.generateWebhookToken,
  });
});

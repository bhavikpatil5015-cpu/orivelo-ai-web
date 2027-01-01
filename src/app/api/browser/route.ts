import { z } from "zod";
import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import {
  body,
  checkDistributedRateLimit,
  getClientIp,
  Problem,
  route,
} from "@/server/security";
import {
  approveAndResumeBrowserTask,
  getOwnedBrowserTaskAsync,
  requestCancelBrowserTask,
  requestPauseBrowserTaskAsync,
  resumePausedBrowserTask,
  serializeTaskPublic,
} from "@/server/browser-agent";
import {
  closeBrowserSession,
  getBrowserQuotaSnapshot,
  listUserBrowserSessions,
} from "@/server/browser-session";
import {
  getBrowserPersistenceMode,
  listUserPersistedBrowserTasks,
} from "@/server/browser-store";
import { getBrowserVisionCapability } from "@/lib/browser";

export const dynamic = "force-dynamic";

const controlSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("cancel"),
    taskId: z.string().min(4).max(128),
  }),
  z.object({
    action: z.literal("pause"),
    taskId: z.string().min(4).max(128),
  }),
  z.object({
    action: z.literal("resume"),
    taskId: z.string().min(4).max(128),
  }),
  z.object({
    action: z.literal("approve"),
    taskId: z.string().min(4).max(128),
    approvalId: z.string().min(4).max(128),
  }),
  z.object({
    action: z.literal("deny"),
    taskId: z.string().min(4).max(128),
  }),
  z.object({
    action: z.literal("close_session"),
    sessionId: z.string().min(4).max(128),
  }),
]);

export const GET = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const url = new URL(req.url);
  const taskId = url.searchParams.get("taskId");
  if (taskId) {
    const task = await getOwnedBrowserTaskAsync(id, taskId);
    if (!task) throw new Problem(404, "Browser task not found.");
    return {
      task: serializeTaskPublic(task),
      persistence: getBrowserPersistenceMode(id),
    };
  }
  const [quota, sessions, recentTasks] = await Promise.all([
    getBrowserQuotaSnapshot(),
    Promise.resolve(listUserBrowserSessions(id)),
    listUserPersistedBrowserTasks(id, 8),
  ]);
  return {
    quota,
    sessions,
    recentTasks: recentTasks.map((t) => ({
      taskId: t.taskId,
      status: t.status,
      step: t.step,
      maxSteps: t.maxSteps,
      currentUrl: t.currentUrl,
      updatedAt: t.updatedAt,
    })),
    persistence: getBrowserPersistenceMode(id),
    vision: getBrowserVisionCapability(),
  };
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("browser_control", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many browser control requests. Wait ${rl.retryAfterSeconds}s.`,
      { retryAfterSeconds: rl.retryAfterSeconds },
    );
  }
  const payload = await body(req, controlSchema, 16 * 1024);
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]);
  switch (payload.action) {
    case "cancel":
    case "deny":
      return {
        ok: true,
        task: await requestCancelBrowserTask(id, payload.taskId),
      };
    case "pause":
      return {
        ok: true,
        task: await requestPauseBrowserTaskAsync(id, payload.taskId),
      };
    case "resume": {
      const resumed = await resumePausedBrowserTask(id, payload.taskId, signal);
      return {
        ok: true,
        task: serializeTaskPublic(resumed.task),
        card: resumed.card,
        markdown: resumed.markdown,
      };
    }
    case "approve": {
      const approved = await approveAndResumeBrowserTask(
        id,
        payload.taskId,
        payload.approvalId,
        signal,
      );
      return {
        ok: true,
        task: serializeTaskPublic(approved.task),
        card: approved.card,
        markdown: approved.markdown,
      };
    }
    case "close_session":
      return {
        ok: await closeBrowserSession(id, payload.sessionId),
      };
  }
});

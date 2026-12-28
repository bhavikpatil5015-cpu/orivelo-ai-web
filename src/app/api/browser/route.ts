import { z } from "zod";
import { identity } from "@/server/auth";
import {
  body,
  checkDistributedRateLimit,
  Problem,
  route,
} from "@/server/security";
import {
  getOwnedBrowserTask,
  requestCancelBrowserTask,
  requestPauseBrowserTask,
  serializeTaskPublic,
} from "@/server/browser-agent";
import {
  closeBrowserSession,
  getBrowserQuotaSnapshot,
  listUserBrowserSessions,
} from "@/server/browser-session";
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
  const url = new URL(req.url);
  const taskId = url.searchParams.get("taskId");
  if (taskId) {
    const task = getOwnedBrowserTask(id, taskId);
    if (!task) throw new Problem(404, "Browser task not found.");
    return { task: serializeTaskPublic(task) };
  }
  const [quota, sessions] = await Promise.all([
    getBrowserQuotaSnapshot(),
    Promise.resolve(listUserBrowserSessions(id)),
  ]);
  return {
    quota,
    sessions,
    vision: getBrowserVisionCapability(),
  };
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("browser_control", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many browser control requests. Wait ${rl.retryAfterSeconds}s.`,
      { retryAfterSeconds: rl.retryAfterSeconds },
    );
  }
  const payload = await body(req, controlSchema, 16 * 1024);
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
        task: requestPauseBrowserTask(id, payload.taskId),
      };
    case "close_session":
      return {
        ok: await closeBrowserSession(id, payload.sessionId),
      };
  }
});

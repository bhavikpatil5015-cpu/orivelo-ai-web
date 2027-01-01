import { z } from "zod";
import { memoryCreateSchema, memoryUpdateSchema } from "@/lib/memory";
import { identity } from "@/server/auth";
import {
  clearUserMemories,
  createUserMemory,
  deleteUserMemory,
  listUserMemories,
  searchUserMemories,
  updateUserMemory,
} from "@/server/memory-store";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, checkDistributedRateLimit, getClientIp, Problem, route } from "@/server/security";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim();
  const isExport = url.searchParams.get("export") === "1";

  const memories = q
    ? await searchUserMemories(id, q, { maxItems: 20, maxChars: 6000 })
    : await listUserMemories(id);

  if (isExport) {
    return new Response(JSON.stringify({ exportedAt: new Date().toISOString(), memories }, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="orivelo-memories.json"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return { memories, count: memories.length };
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("memory-write", id, 40, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many memory updates. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, memoryCreateSchema, 16 * 1024);
  const memory = await createUserMemory(id, { ...input, source: "user" });
  return { ok: true, memory };
});

export const PATCH = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const patch = await body(req, memoryUpdateSchema, 16 * 1024);
  const memory = await updateUserMemory(id, patch);
  return { ok: true, memory };
});

export const DELETE = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const payload = await body(
    req,
    z.union([
      z.strictObject({ id: z.string().uuid() }),
      z.strictObject({ clearAll: z.literal(true) }),
    ]),
  );
  if ("clearAll" in payload) {
    const deleted = await clearUserMemories(id);
    return { ok: true, deleted };
  }
  const deleted = await deleteUserMemory(id, payload.id);
  if (!deleted) throw new Problem(404, "Memory not found.");
  return { ok: true };
});

import { identity } from "@/server/auth";
import { route, body, admin, Problem } from "@/server/security";
import { database, checked } from "@/server/database";
import { runtime } from "@/server/intelligence";
import { isWorkersAiAvailable } from "@/server/workers-ai";
import { z } from "zod";
async function authorize(req: Request) {
  const { id } = await identity(req);
  if (!admin(id)) throw new Problem(403, "Administrator access required.");
  return database();
}
export const GET = route(async (req) => {
  const db = await authorize(req);
  const stats = checked(await db.rpc("forge_stats"));
  const users = await db.auth.admin.listUsers({ page: 1, perPage: 1 });
  if (users.error) throw new Problem(503, "Unable to count accounts.");
  const workersAiReady = await isWorkersAiAvailable();
  let kadoReady = false;
  try {
    runtime();
    kadoReady = true;
  } catch {}
  const ai =
    workersAiReady && kadoReady
      ? "Workers AI (AI) + Kado configured · connectivity unverified"
      : workersAiReady
        ? "Workers AI (AI) bound · connectivity unverified"
        : kadoReady
          ? "Configured · connectivity unverified"
          : "Not configured";
  return { ...stats, registered: users.data.total, database: "Connected", ai };
});
export const PUT = route(async (req) => {
  const db = await authorize(req);
  const limits = await body(
    req,
    z.object({
      daily: z.int().min(1).max(500),
      concurrent: z.int().min(1).max(4),
    }),
  );
  checked(await db.from("usage_limits").update(limits).eq("singleton", true));
  return { ok: true };
});

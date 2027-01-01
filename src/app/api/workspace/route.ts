import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import {
  route,
  body,
  checkDistributedRateLimit,
  getClientIp,
  Problem,
} from "@/server/security";
import { checked } from "@/server/database";
import { readWorkspace, saveSchema } from "@/server/conversations";
import { validateUniqueWorkspaceIds } from "@/lib/storage";
export const GET = route(async (req) => {
  const { id, user, client } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rawRevision = new URL(req.url).searchParams.get("revision");
  const known =
    rawRevision !== null && rawRevision.trim() !== ""
      ? Number(rawRevision)
      : -1;
  return readWorkspace(
    client,
    id,
    Number.isSafeInteger(known) && known >= -1 ? known : -1,
    String(
      user.user_metadata.display_name ??
        user.user_metadata.full_name ??
        user.user_metadata.name ??
        "Member",
    ),
  );
});
export const PUT = route(async (req) => {
  const { client, id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("workspace-write", id, 60, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many workspace saves. Please wait ${rl.retryAfterSeconds}s and try again.`,
      {
        code: "rate_limit",
        scope: "workspace-write",
        retryAfterSeconds: rl.retryAfterSeconds,
      },
    );
  }
  const { revision, state, importing } = await body(
    req,
    saveSchema,
    2 * 1024 * 1024,
  );
  if (!validateUniqueWorkspaceIds(state)) {
    throw new Problem(400, "Invalid or duplicate records.");
  }
  const next = checked(
    await client.rpc("forge_save_own", {
      expected: revision,
      value: state,
      importing,
    }),
  );
  if (next === -1)
    throw new Problem(409, "Cloud data changed. Refresh and retry.");
  return { revision: next };
});

import { checkIpRestriction, isUserSuspendedByAdmin } from "@/server/admin/platform";
import { identity } from "@/server/auth";
import { saveMcpOAuthTokens } from "@/server/mcp-store";
import { consumeAndExchangeOAuthCode } from "@/server/oauth-store";
import { savePluginOAuthTokens } from "@/server/plugin-store";
import { getClientIp, privateHeaders, Problem } from "@/server/security";

export const dynamic = "force-dynamic";

function redirectSettings(status: string) {
  return new Response(null, {
    status: 303,
    headers: {
      ...privateHeaders,
      Location: `/workspace?view=settings&oauth=${encodeURIComponent(status)}`,
    },
  });
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const oauthError = params.get("error");
  if (oauthError) return redirectSettings("denied");

  const code = params.get("code")?.trim();
  const state = params.get("state")?.trim();
  if (!code || !state || code.length > 2048 || state.length > 160) {
    return redirectSettings("invalid");
  }

  try {
    // External OAuth redirects are top-level GET navigations (no custom headers).
    // Cookie-authenticated user ID is verified against the durable transaction owner.
    const { id } = await identity();
    const ipCheck = await checkIpRestriction(getClientIp(request));
    if (ipCheck.action === "block") return redirectSettings("denied");
    const suspension = await isUserSuspendedByAdmin(id);
    if (suspension.suspended) return redirectSettings("denied");
    const exchanged = await consumeAndExchangeOAuthCode({
      userId: id,
      state,
      code,
    });
    if (exchanged.targetType === "plugin") {
      await savePluginOAuthTokens(id, exchanged.targetId, exchanged.tokens);
    } else {
      await saveMcpOAuthTokens(id, exchanged.targetId, exchanged.tokens);
    }
    return redirectSettings("connected");
  } catch (err) {
    if (err instanceof Problem) {
      if (err.status === 401) return redirectSettings("unauthenticated");
      if (err.code === "oauth_state_mismatch") return redirectSettings("mismatch");
      if (err.code === "oauth_state_replayed") return redirectSettings("replayed");
      if (err.code === "oauth_state_expired") return redirectSettings("expired");
      if (err.code === "oauth_state_invalid") return redirectSettings("invalid");
      if (err.code === "oauth_storage_unavailable" || err.code === "migration_pending") {
        return redirectSettings("unavailable");
      }
    }
    return redirectSettings("failed");
  }
}

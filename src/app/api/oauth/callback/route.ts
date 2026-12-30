import { identity } from "@/server/auth";
import { updateMcpServer } from "@/server/mcp-store";
import { consumeAndExchangeOAuthCode } from "@/server/oauth-store";
import { updatePlugin } from "@/server/plugin-store";
import { privateHeaders } from "@/server/security";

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
  if (!code || !state) return redirectSettings("invalid");

  try {
    const { id } = await identity();
    const exchanged = await consumeAndExchangeOAuthCode({
      userId: id,
      state,
      code,
    });
    if (exchanged.targetType === "plugin") {
      await updatePlugin(id, {
        id: exchanged.targetId,
        credential: exchanged.tokens.accessToken,
      });
    } else {
      await updateMcpServer(id, {
        id: exchanged.targetId,
        authType: "oauth",
        authToken: exchanged.tokens.accessToken,
      });
    }
    return redirectSettings("connected");
  } catch {
    return redirectSettings("failed");
  }
}

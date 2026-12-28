import { authClient } from "@/server/auth";
import { logDiagnosticEvent } from "@/server/diagnostics";
import { privateHeaders } from "@/server/security";
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const oauthError = params.get("error");
  let target = "/auth?error=link";
  if (oauthError) {
    target =
      oauthError === "access_denied"
        ? "/auth?error=cancelled"
        : "/auth?error=oauth";
    logDiagnosticEvent("warn", {
      scope: "auth",
      event: "oauth_callback_error",
      errorCode: oauthError,
    });
  } else {
    try {
      if (code) {
        const res = await (await authClient()).auth.exchangeCodeForSession(code);
        if (!res.error) {
          target =
            params.get("recovery") === "1" ? "/auth?mode=reset" : "/workspace";
        } else {
          logDiagnosticEvent("warn", {
            scope: "auth",
            event: "code_exchange_failed",
            errorCode: res.error.code ?? null,
            status: res.error.status ?? null,
          });
        }
      }
    } catch (err) {
      logDiagnosticEvent("warn", {
        scope: "auth",
        event: "callback_exception",
        errorCategory: err instanceof Error ? err.name : "UnknownError",
      });
    }
  }
  return new Response(null, {
    status: 303,
    headers: {
      ...privateHeaders,
      Location: target,
      "Referrer-Policy": "no-referrer",
    },
  });
}

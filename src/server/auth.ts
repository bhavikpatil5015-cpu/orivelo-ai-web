import { serverConfig } from "./supabase-config";
import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { Problem } from "./security";
export async function authClient() {
  const config = serverConfig();
  if (!config || !process.env.APP_ORIGIN)
    throw new Problem(503, "Supabase authentication is not configured.");
  const jar = await cookies();
  return createServerClient(config.url, config.key, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll(items) {
        for (const { name, value, options } of items) {
          try {
            jar.set(name, value, {
              ...options,
              path: options?.path ?? "/",
              httpOnly: true,
              sameSite: "lax",
              secure:
                Boolean(process.env.APP_ORIGIN?.startsWith("https:")) ||
                (process.env.NODE_ENV === "production" &&
                  !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(
                    process.env.APP_ORIGIN ?? "",
                  )),
            });
          } catch {
            /* Server components are read-only. Proxy refreshes the page cookies. */
          }
        }
      },
    },
  });
}
const ALLOWED_PROVIDERS = new Set(["email", "google"]);

export function profileFromUser(user: {
  email?: string | null;
  user_metadata?: Record<string, unknown>;
}) {
  const meta = user.user_metadata ?? {};
  const rawName = meta.display_name ?? meta.full_name ?? meta.name;
  const name =
    typeof rawName === "string" && rawName.trim() ? rawName.trim() : "Member";
  const email = typeof user.email === "string" ? user.email : "";
  const rawAvatar = meta.avatar_url ?? meta.picture;
  let avatarUrl: string | null = null;
  if (typeof rawAvatar === "string") {
    try {
      const parsed = new URL(rawAvatar);
      if (parsed.protocol === "https:") avatarUrl = parsed.toString();
    } catch {
      avatarUrl = null;
    }
  }
  return { name, email, avatarUrl };
}

export async function identity(req?: Request) {
  const client = await authClient();
  const {
    data: { user },
    error,
  } = await client.auth.getUser();
  if (
    error &&
    ((typeof error.status === "number" && error.status >= 500) ||
      error.name === "AuthRetryableFetchError")
  )
    throw new Problem(
      503,
      "Authentication service temporarily unavailable. Please retry.",
    );
  const provider = user?.app_metadata?.provider;
  if (
    error ||
    !user ||
    !user.email_confirmed_at ||
    user.is_anonymous ||
    (provider && !ALLOWED_PROVIDERS.has(String(provider)))
  )
    throw new Problem(401, "Sign in with a verified email to continue.");
  if (req && req.headers.get("x-forge-user") !== user.id)
    throw new Problem(
      412,
      "The signed-in account changed. Reload to continue.",
    );
  // Verify the signed session identifier against the authoritative database.
  // A refreshed JWT cannot revive an application-revoked session.
  const claims = await client.auth.getClaims();
  const sid = claims.data?.claims?.session_id;
  if (claims.error || typeof sid !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) {
    throw new Problem(401, "Sign in again to continue.", { code: "invalid_session" });
  }
  const { database } = await import("./database");
  const active = await database().rpc("admin_session_is_active", {
    p_user_id: user.id, p_session_id: sid,
  });
  if (active.error) throw new Problem(503, "Session verification unavailable.", { code: "session_verification_unavailable" });
  if (active.data !== true) throw new Problem(401, "Your session has expired or been revoked. Sign in again.", { code: "session_revoked" });
  return { client, user, id: user.id, profile: profileFromUser(user) };
}

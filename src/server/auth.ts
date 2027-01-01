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

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.APP_ORIGIN?.startsWith("https://"))
  );
}

/**
 * Verifies the presented Supabase session has NOT been revoked server-side
 * (checks both `auth.sessions` existence and `admin_user_controls.sessions_revoked_at`
 * against JWT `iat` so stale unexpired access tokens are immediately rejected).
 */
async function assertSessionActive(
  client: Awaited<ReturnType<typeof authClient>>,
  userId: string,
): Promise<string | null> {
  const hasBackend = Boolean(process.env.SUPABASE_SECRET_KEY?.trim());
  if (!hasBackend) {
    if (isProductionRuntime()) {
      throw new Problem(503, "Session verification backend unavailable.", {
        code: "session_verification_unavailable",
      });
    }
    return null;
  }

  let claims: Record<string, unknown> | undefined;
  try {
    const claimsRes = await client.auth.getClaims();
    if (claimsRes.error || !claimsRes.data?.claims) {
      throw new Problem(401, "Session verification failed. Please sign in again.", {
        code: "session_revoked",
      });
    }
    claims = claimsRes.data.claims as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(503, "Session verification temporarily unavailable.", {
      code: "session_verification_unavailable",
    });
  }

  const sid = typeof claims.session_id === "string" ? claims.session_id : "";
  const iat =
    typeof claims.iat === "number" && Number.isFinite(claims.iat)
      ? Math.floor(claims.iat)
      : null;
  if (!UUID_RE.test(sid)) {
    throw new Problem(401, "Invalid session. Please sign in again.", {
      code: "session_revoked",
    });
  }

  const { database } = await import("./database");
  const { data, error } = await database().rpc("admin_is_session_active", {
    p_user_id: userId,
    p_session_id: sid,
    p_iat: iat,
  });
  if (error) {
    throw new Problem(503, "Session revocation check unavailable. Please retry.", {
      code: "session_verification_unavailable",
    });
  }
  if (data !== true) {
    throw new Problem(401, "Your session has been revoked. Please sign in again.", {
      code: "session_revoked",
    });
  }
  return sid;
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
  const sessionId = await assertSessionActive(client, user.id);
  return { client, user, id: user.id, sessionId, profile: profileFromUser(user) };
}

import { serverConfig } from "@/server/supabase-config";
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const SUPABASE_HTTPS = "https://xmcbdyslpsnjkkqphpvx.supabase.co";
const SUPABASE_WSS = "wss://xmcbdyslpsnjkkqphpvx.supabase.co";

function getAdminHost(): string | null {
  const raw =
    process.env.ORIVELO_ADMIN_HOST?.trim() ||
    process.env.NEXT_PUBLIC_ADMIN_HOST?.trim() ||
    "";
  if (!raw) return null;
  return raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
}

function generateNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function buildNonceCsp(nonce: string): string {
  const isProd = process.env.NODE_ENV === "production";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isProd ? "" : " 'unsafe-eval'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self' ${SUPABASE_HTTPS} ${SUPABASE_WSS}`,
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    ...(isProd ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

function applyNonceHeaders(target: Headers, nonce: string, csp: string): void {
  target.set("x-nonce", nonce);
  target.set("Content-Security-Policy", csp);
}

export async function proxy(request: NextRequest) {
  const host = (request.headers.get("host") ?? "").toLowerCase();
  const hostname = host.split(":")[0] ?? "";
  const configuredAdminHost = getAdminHost();
  const isAdminSubdomain = Boolean(configuredAdminHost && hostname === configuredAdminHost);
  const pathname = request.nextUrl.pathname;

  const isDynamicAppRoute =
    isAdminSubdomain ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/workspace") ||
    pathname === "/auth";

  const nonce = isDynamicAppRoute ? generateNonce() : null;
  const csp = nonce ? buildNonceCsp(nonce) : null;

  const requestHeaders = new Headers(request.headers);
  if (nonce && csp) {
    applyNonceHeaders(requestHeaders, nonce, csp);
  }

  if (isAdminSubdomain && pathname === "/") {
    const redirectRes = NextResponse.redirect(new URL("/admin", request.url), 307);
    redirectRes.headers.set("Cache-Control", "private, no-store");
    redirectRes.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    redirectRes.headers.set("X-Frame-Options", "DENY");
    return redirectRes;
  }

  const makeResponse = () =>
    NextResponse.next({ request: { headers: requestHeaders } });

  let response = makeResponse();

  const settings = serverConfig();
  if (settings) {
    const client = createServerClient(settings.url, settings.key, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(items, headers) {
          for (const { name, value } of items) request.cookies.set(name, value);
          const previousHeaders = new Headers(response.headers);
          const previousCookies = response.cookies.getAll();
          response = makeResponse();
          for (const [key, value] of previousHeaders.entries()) {
            if (key.toLowerCase() !== "set-cookie") {
              response.headers.set(key, value);
            }
          }
          for (const existing of previousCookies) {
            response.cookies.set(existing);
          }
          for (const { name, value, options } of items)
            response.cookies.set(name, value, {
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
          for (const [key, value] of Object.entries(headers))
            response.headers.set(key, value);
        },
      },
    });
    try {
      await client.auth.getClaims();
    } catch {
      /* Preserve existing cookies on transient refresh failures; page handles retry. */
    }
  }

  if (csp) {
    response.headers.set("Content-Security-Policy", csp);
  }
  response.headers.set("Cache-Control", "private, no-store");
  if (isAdminSubdomain || pathname.startsWith("/admin")) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    response.headers.set("X-Frame-Options", "DENY");
  }
  return response;
}
export const config = {
  matcher: ["/", "/workspace/:path*", "/admin/:path*", "/auth"],
};

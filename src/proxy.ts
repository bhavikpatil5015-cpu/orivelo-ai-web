import { serverConfig } from "@/server/supabase-config";
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

function getAdminHost(): string | null {
  const raw =
    process.env.ORIVELO_ADMIN_HOST?.trim() ||
    process.env.NEXT_PUBLIC_ADMIN_HOST?.trim() ||
    "";
  if (!raw) return null;
  return raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
}

export async function proxy(request: NextRequest) {
  const host = (request.headers.get("host") ?? "").toLowerCase();
  const hostname = host.split(":")[0] ?? "";
  const configuredAdminHost = getAdminHost();
  const isAdminSubdomain = Boolean(configuredAdminHost && hostname === configuredAdminHost);
  const pathname = request.nextUrl.pathname;

  // Rewrite root requests on the dedicated admin subdomain directly into the private portal.
  let response =
    isAdminSubdomain && pathname === "/"
      ? NextResponse.rewrite(new URL("/admin", request.url), { request })
      : NextResponse.next({ request });

  const settings = serverConfig();
  if (settings) {
    const client = createServerClient(settings.url, settings.key, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(items, headers) {
          for (const { name, value } of items) request.cookies.set(name, value);
          const previousHeaders = new Headers(response.headers);
          const previousCookies = response.cookies.getAll();
          response =
            isAdminSubdomain && pathname === "/"
              ? NextResponse.rewrite(new URL("/admin", request.url), { request })
              : NextResponse.next({ request });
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

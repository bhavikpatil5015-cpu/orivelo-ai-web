import type { NextConfig } from "next";

const enableCoopCoep = process.env.ORIVELO_ENABLE_COOP_COEP === "1";

const baseSecurityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=31536000; includeSubDomains",
  },
  {
    key: "Content-Security-Policy",
    value:
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

const nextConfig: NextConfig = {
  webpack(config, { isServer }) {
    // Tree-sitter loads and parses only in the browser indexing Worker.
    if (isServer) config.resolve.alias["web-tree-sitter$"] = false;
    if (!isServer)
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        "fs/promises": false,
        module: false,
      };
    return config;
  },
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/linux/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
      // Default global policy keeps Google Drive GIS popup auth intact.
      // Cross-origin isolation (required by WebContainer / SharedArrayBuffer)
      // is gated behind explicit opt-in via ORIVELO_ENABLE_COOP_COEP=1 or the
      // dedicated /runtime/webcontainer route.
      {
        source: "/:path*",
        headers: [
          ...baseSecurityHeaders,
          {
            key: "Cross-Origin-Opener-Policy",
            value: enableCoopCoep ? "same-origin" : "same-origin-allow-popups",
          },
          ...(enableCoopCoep
            ? [{ key: "Cross-Origin-Embedder-Policy", value: "credentialless" }]
            : []),
        ],
      },
      {
        source: "/runtime/webcontainer/:path*",
        headers: [
          ...baseSecurityHeaders,
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
    ];
  },
};

export default nextConfig;

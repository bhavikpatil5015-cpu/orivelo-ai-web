# Orivelo AI Plugin & Integration SDK (v1.0.0)

Orivelo AI supports arbitrary third-party HTTPS REST API integrations and remote MCP servers without modifying core application code.

## Plugin Manifest Contract

Validate any manifest with `POST /api/plugins` using `{ "action": "validate", "manifest": { ... } }`, or install it with `{ "action": "install", "manifest": { ... }, "credential": "..." }`.

```json
{
  "sdkVersion": "1.0.0",
  "id": "my-service",
  "name": "My Service",
  "version": "1.0.0",
  "description": "Short description of what this integration provides.",
  "visibility": "private",
  "baseUrl": "https://api.example.com",
  "auth": {
    "type": "bearer"
  },
  "actions": [
    {
      "id": "list_items",
      "title": "List Items",
      "description": "Fetch recent items matching a query.",
      "method": "GET",
      "path": "/v1/items",
      "queryParams": ["q"],
      "bodyMode": "none",
      "riskLevel": "low",
      "defaultPermission": "allow",
      "inputSchema": {
        "type": "object",
        "properties": {
          "q": { "type": "string", "maxLength": 120 }
        },
        "required": ["q"]
      },
      "responsePath": "data.items"
    }
  ]
}
```

## Security Requirements

- `baseUrl` and all OAuth endpoints must use public HTTPS (`443`). Private IPs, loopback (`localhost`), link-local metadata, and DNS-rebinding wildcard domains are blocked.
- Action `path` values must start with `/` and cannot escape the plugin's declared origin or follow HTTP redirects.
- Credentials (`bearer`, `api_key`, `oauth2`) are encrypted at rest with AES-256-GCM bound via AAD to `(userId, purpose, pluginId)`.
- Write/delete actions (`POST`, `PUT`, `PATCH`, `DELETE`) default to `ask` (explicit single-use user approval via `POST /api/agent/approve`).
- All external plugin responses are fenced as untrusted data before entering model context.

## Auth Types

- `none` — Public unauthenticated endpoints.
- `bearer` — Sends `Authorization: Bearer <secret>`.
- `api_key` — Sends `<headerName>: <prefix?><secret>`.
- `oauth2` — Supports PKCE (`S256`) authorization URL generation via `POST /api/plugins` (`action: "oauth_url"`).

## Remote MCP Servers

Connect remote Streamable HTTP MCP servers (`MCP-Protocol-Version: 2025-03-26`) via `/api/mcp`. Local MCP servers are never exposed automatically; use an explicitly configured, authenticated HTTPS remote bridge (`transport: "remote-bridge"`).


## Marketplace recipes

Settings → Integrations & Tools → Integration Marketplace loads the built-in
manifest catalog and public plugin listings from the authenticated plugins API.
GitHub, Supabase and Cloudflare recipes use restricted user-provided bearer
tokens with read-only action definitions. Review the manifest, install the private
copy (disabled by default), save a scoped token, and select Test connection.
A saved credential alone is not proof of provider access. The test validates an
actual provider response, returns only status and latency, and never returns the
provider payload. Enable the integration separately and review each action's
permissions. Published recipes are templates, not shared credentials; install a
private copy to use them. Duplicate IDs return a conflict rather than replacing
existing credentials. Existing custom manifests, OAuth PKCE connections and
remote MCP servers remain supported. Never paste database service-role keys or
broad administrative tokens into a recipe. No paid provider service is enabled
by installing a recipe; provider usage is governed by the connected account.

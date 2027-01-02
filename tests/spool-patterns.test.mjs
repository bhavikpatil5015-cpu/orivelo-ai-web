import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (path) => fs.readFileSync(path, "utf8");

test("SSE and service client propagate sanitized route and trace summaries", () => {
  const sse = read("src/lib/sse.ts");
  const svc = read("src/lib/orivelo-service.ts");
  const run = read("src/app/api/run/route.ts");

  assert.match(sse, /route\?: \{/);
  assert.match(sse, /trace\?: \{/);
  assert.match(sse, /grounding\?: \{/);
  assert.match(svc, /if \(event\.route\) route = event\.route;/);
  assert.match(svc, /if \(event\.trace\) trace = event\.trace;/);
  assert.match(svc, /if \(event\.grounding\) grounding = event\.grounding;/);
  assert.match(run, /routingOverheadMs: routeDiag\.routingOverheadMs/);
  assert.match(run, /totalFallbacksUsed \+= fbOut\.fallbacksUsed/);
  assert.match(run, /trace: \{[\s\S]*runId: key,[\s\S]*durationMs: totalDurationMs,/);
});

test("admin providers API and UI surface sanitized isolate route diagnostics behind RBAC", () => {
  const api = read("src/app/api/admin/providers/route.ts");
  const ui = read("src/components/admin/views/providers-view.tsx");

  assert.match(api, /requireAdmin\(req, "providers:read"\)/);
  assert.match(api, /routeDiagnostics: getRouteDiagnostics\(\)/);
  assert.match(ui, /Live isolate route telemetry &amp; circuit breakers/);
  assert.match(ui, /circuitOpen/);
  assert.match(ui, /Free-only guard/);
});

test("chat UI uses token-backed source cards, activity trace metadata, and agent plan panel", () => {
  const messages = read("src/components/workspace/messages.tsx");
  const css = read("src/app/globals.css");

  assert.match(messages, /className="source-cards"/);
  assert.match(messages, /className="source-card-link"/);
  assert.doesNotMatch(messages, /border:"1px solid currentColor"/);
  assert.match(messages, /className="run-log agent-plan-panel"/);
  assert.match(messages, /className="run-trace-meta"/);
  assert.match(messages, /data-status=\{s\.status\}/);
  assert.match(css, /\.source-card\s*\{/);
  assert.match(css, /\.agent-plan-panel\s*\{/);
  assert.match(css, /\.run-trace-meta\s*\{/);
});

test("landing page adds SEO structured data, canonical metadata, and avoids permanent will-change on arches", () => {
  const page = read("src/app/page.tsx");
  const layout = read("src/app/layout.tsx");
  const css = read("src/app/fernhollow.css");

  assert.match(page, /application\/ld\+json/);
  assert.match(page, /SoftwareApplication/);
  assert.match(layout, /alternates:\s*\{\s*canonical:\s*"\/"/);

  // Extract .fh-arch and .fh-arch-media blocks and verify no permanent will-change
  const archBlock = css.match(/\.fh-arch\s*\{[^}]*\}/)?.[0] ?? "";
  const mediaBlock = css.match(/\.fh-arch-media\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(archBlock.length > 0);
  assert.ok(mediaBlock.length > 0);
  assert.doesNotMatch(archBlock, /will-change/);
  assert.doesNotMatch(mediaBlock, /will-change/);
});

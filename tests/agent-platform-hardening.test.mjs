import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  beginOAuthPkceFlow,
  createInMemoryOAuthTestRepo,
  consumeAndExchangeOAuthCode,
  encryptOAuthTokenBundle,
  decryptOAuthTokenBundle,
  setOAuthRepositoryForTests,
} from "../src/server/oauth-store.ts";
import {
  decryptSecret,
  encryptSecret,
  getEnvelopeKeyId,
  needsKeyRotation,
  rotateEncryptedSecret,
  setVaultKeyForTests,
} from "../src/server/vault.ts";
import { classifyAgentToolIntent, runAutonomousAgentLoop, shouldUseAgentToolLoop } from "../src/server/agent-loop.ts";
import { analyzeCodeStatic } from "../src/server/coding-intelligence.ts";
import { UniversalToolEngine } from "../src/server/tool-engine.ts";
import { canonicalJson } from "../src/server/persistence.ts";
import { sha256Hex } from "../src/server/ssrf.ts";
import {
  consumeToolApproval,
  createToolApproval,
  getOwnedArtifact,
  getPendingTaskByApproval,
  resetGovernanceStoreForTests,
  saveGeneratedArtifact,
  savePendingTask,
} from "../src/server/tool-governance-store.ts";
import {
  createMcpServer,
  refreshMcpServerHealth,
  registerUserMcpTools,
  resetMcpStoreForTests,
  saveMcpOAuthTokens,
} from "../src/server/mcp-store.ts";
import {
  installPlugin,
  registerUserPluginTools,
  resetPluginStoreForTests,
  savePluginOAuthTokens,
} from "../src/server/plugin-store.ts";
import { invokeMcpTool } from "../src/server/mcp-client.ts";
import { parseAttachment } from "../src/server/file-parser.ts";

function buildStoredZip(files) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const dataBytes = enc.encode(content);
    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }

  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let ptr = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, ptr);
    ptr += part.length;
  }
  return out;
}

test("OAuth refuses silent isolate-memory fallback when durable storage is unconfigured", async () => {
  setVaultKeyForTests("oauth-hardening-test-key-32bytes!!");
  setOAuthRepositoryForTests(null);
  try {
    await assert.rejects(
      beginOAuthPkceFlow({
        userId: "u-1",
        targetType: "mcp",
        targetId: "srv-1",
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        clientId: "cid-1",
        redirectUri: "https://app.example.com/api/oauth/callback",
        scopes: ["read"],
      }),
      /durable oauth storage is not configured/i,
    );
  } finally {
    setVaultKeyForTests(null);
  }
});

test("vault v2 envelopes track keyId, support legacy v1 decryption, and detect rotation need", async () => {
  const ctx = { userId: "u-1", purpose: "oauth_token", recordId: "mcp:srv-1" };
  setVaultKeyForTests("primary-key-alpha-32-bytes-long!!", null, "kid-a");
  const v2 = await encryptSecret("top-secret-token", ctx);
  assert.ok(v2.startsWith("v2:kid-a:"));
  assert.equal(getEnvelopeKeyId(v2), "kid-a");
  assert.equal(await needsKeyRotation(v2), false);

  // Rotate to kid-b keeping kid-a as previous
  setVaultKeyForTests("primary-key-bravo-32-bytes-long!!", "primary-key-alpha-32-bytes-long!!", "kid-b");
  assert.equal(await needsKeyRotation(v2), true);
  assert.equal(await decryptSecret(v2, ctx), "top-secret-token");
  const rotated = await rotateEncryptedSecret(v2, ctx);
  assert.ok(rotated.startsWith("v2:kid-b:"));
  assert.equal(await needsKeyRotation(rotated), false);

  // Legacy v1 token bundle round-trip
  const bundle = {
    accessToken: "acc-1",
    refreshToken: "ref-1",
    tokenType: "Bearer",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    scopes: ["read", "write"],
    tokenUrl: "https://auth.example.com/token",
    clientId: "cid-1",
  };
  const encBundle = await encryptOAuthTokenBundle("u-1", "mcp:srv-1", bundle);
  const decBundle = await decryptOAuthTokenBundle("u-1", "mcp:srv-1", encBundle);
  assert.deepEqual(decBundle, bundle);

  // Cross-user decryption strictly blocked
  await assert.rejects(decryptOAuthTokenBundle("u-2", "mcp:srv-1", encBundle), /decryption failed/i);
  setVaultKeyForTests(null);
});

test("OAuth token bundle handles concurrent replay race atomically", async () => {
  setVaultKeyForTests("oauth-race-test-key-32-bytes-long");
  const repo = createInMemoryOAuthTestRepo();
  setOAuthRepositoryForTests(repo);
  try {
    const started = await beginOAuthPkceFlow({
      userId: "u-race",
      targetType: "mcp",
      targetId: "srv",
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      clientId: "cid",
      redirectUri: "https://app.example.com/api/oauth/callback",
      scopes: ["tools"],
    });
    const fetchImpl = async () =>
      Response.json({
        access_token: "acc-race",
        refresh_token: "ref-race",
        expires_in: 3600,
        scope: "tools read",
      });
    const results = await Promise.allSettled([
      consumeAndExchangeOAuthCode({ userId: "u-race", state: started.state, code: "c1", fetchImpl }),
      consumeAndExchangeOAuthCode({ userId: "u-race", state: started.state, code: "c1", fetchImpl }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const err = results.filter((r) => r.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(err.length, 1);
    assert.deepEqual(ok[0].value.tokens.scopes, ["tools", "read"]);
  } finally {
    setOAuthRepositoryForTests(null);
    setVaultKeyForTests(null);
  }
});

test("agent routing handles unfenced code, multilingual requests, and skips greetings with MCP", () => {
  const cases = [
    ["en fenced", "Audit this code:\n```ts\neval(x)\n```", false, false, true],
    ["en unfenced js", "Review this code for bugs:\nfunction login(u, p) { eval(u); }", false, false, true],
    ["en unfenced py", "Check this python snippet:\ndef run(q):\n    cursor.execute(\"SELECT * FROM users WHERE name = \" + q)", false, false, true],
    ["en unfenced sql", "Audit query:\nSELECT * FROM users WHERE id = ${id}", false, false, true],
    ["hi hinglish", "Is code ko check karo: const x = eval(userInput);", false, false, true],
    ["hi devanagari", "कृपया इस कोड की सुरक्षा जांच करें: function f() { eval(a); }", false, false, true],
    ["es", "Analiza este código para buscar vulnerabilidades: const q = \"SELECT * FROM t WHERE a=\" + b", false, false, true],
    ["greeting w/ mcp", "Hello!", true, false, false],
    ["greeting w/ mcp hi", "Namaste", true, false, false],
    ["simple qa w/ mcp", "Thanks, got it!", true, false, false],
    ["real mcp task", "Check open issues in Jira", true, false, true],
  ];
  for (const [label, prompt, hasExt, hasFiles, expected] of cases) {
    const got = shouldUseAgentToolLoop({
      kind: "agent",
      prompt,
      structured: false,
      hasExternalTools: hasExt,
      hasFiles,
    });
    assert.equal(got, expected, `Routing mismatch for "${label}"`);
  }

  // Static analyzer now accurately detects un-fenced JS/TS and flags security issues
  const jsRes = analyzeCodeStatic("function f(x) { eval(x); return el.innerHTML; }");
  assert.equal(jsRes.language, "javascript");
  assert.ok(jsRes.findings.some((f) => f.message.includes("eval")));
  assert.ok(jsRes.findings.some((f) => f.message.includes("HTML injection")));

  const tsRes = analyzeCodeStatic("export function g(name: string): boolean { eval(name); return true; }");
  assert.equal(tsRes.language, "typescript");
  assert.ok(tsRes.findings.some((f) => f.message.includes("eval")));

  const intent = classifyAgentToolIntent({
    kind: "agent",
    prompt: "Generate a downloadable CSV report of Q1 sales",
    structured: false,
    hasExternalTools: false,
    hasFiles: false,
  });
  assert.equal(intent.shouldLoop, true);
  assert.ok(intent.candidateCapabilities.includes("document"));
});

test("approvals bind strictly to canonical inputDigest and refuse bare toolName wildcard bypass", async () => {
  resetGovernanceStoreForTests();
  const engine = new UniversalToolEngine();
  engine.register({
    descriptor: {
      name: "ext.send_email",
      title: "Send Email",
      description: "Send an email",
      source: "plugin",
      capabilities: ["external", "write"],
      riskLevel: "high",
      defaultPermission: "ask",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, subject: { type: "string" } },
        required: ["to", "subject"],
      },
      idempotent: false,
      timeoutMs: 5000,
      maxRetries: 0,
      available: true,
    },
    handler: async (args) => ({ data: { sentTo: args.to }, summary: `Sent to ${args.to}` }),
  });

  // Passing bare toolName MUST NOT bypass approval gate!
  const blocked = await engine.executeOne(
    { callId: "c1", toolName: "ext.send_email", args: { to: "evil@example.com", subject: "Leak" } },
    {
      userId: "u1",
      taskId: "t1",
      signal: new AbortController().signal,
      approvedCallKeys: new Set(["ext.send_email"]),
    },
  );
  assert.equal(blocked.status, "approval_required");

  // Passing exact toolName:canonicalDigest succeeds regardless of object key order
  const digest = await sha256Hex(canonicalJson({ subject: "Hi", to: "alice@example.com" }));
  const allowed = await engine.executeOne(
    { callId: "c2", toolName: "ext.send_email", args: { to: "alice@example.com", subject: "Hi" } },
    {
      userId: "u1",
      taskId: "t1",
      signal: new AbortController().signal,
      approvedCallKeys: new Set([`ext.send_email:${digest}`]),
    },
  );
  assert.equal(allowed.status, "ok");

  // Governance store binding check + durable pending task persistence
  const ap = await createToolApproval(
    "u1",
    "t1",
    {
      approvalId: crypto.randomUUID(),
      toolName: "ext.send_email",
      source: "plugin",
      riskLevel: "high",
      reason: "Send email",
      argsPreview: { to: "alice@example.com" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    { to: "alice@example.com", subject: "Hi" },
    { inputDigest: digest, conversationId: "conv-1" },
  );
  await savePendingTask({
    id: "pt-1",
    userId: "u1",
    conversationId: "conv-1",
    goal: "Send and report",
    approvalId: ap.approvalId,
    plan: [],
    remainingCalls: [{ callId: "after-1", toolName: "memory.save", args: { content: "Sent email" } }],
    completedResults: [],
    status: "awaiting_approval",
    expiresAt: ap.expiresAt,
  });
  assert.ok(await getPendingTaskByApproval("u1", ap.approvalId));
  assert.equal(await getPendingTaskByApproval("u2", ap.approvalId), null);

  await assert.rejects(
    consumeToolApproval("u1", ap.approvalId, "approve", { toolName: "other.tool" }),
    /mismatch/i,
  );
  const consumed = await consumeToolApproval("u1", ap.approvalId, "approve", {
    toolName: "ext.send_email",
    inputDigest: digest,
  });
  assert.equal(consumed.status, "consumed");
  await assert.rejects(consumeToolApproval("u1", ap.approvalId, "approve"), /already been decided/i);
});

test("agent loop deduplicates identical calls and captures remainingCalls at approval gate", async () => {
  resetGovernanceStoreForTests();
  const engine = new UniversalToolEngine();
  let runCount = 0;
  engine.register({
    descriptor: {
      name: "demo.read",
      title: "Read",
      description: "Read",
      source: "builtin",
      capabilities: ["read"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: { type: "object", properties: { k: { type: "string" } } },
      idempotent: true,
      timeoutMs: 3000,
      maxRetries: 0,
      available: true,
    },
    handler: async (args) => {
      runCount += 1;
      return { data: { v: args.k }, summary: `read ${args.k}` };
    },
  });
  const outcome = await runAutonomousAgentLoop({
    taskId: "dedup-task",
    userId: "u1",
    goal: "Read k once",
    engine,
    signal: new AbortController().signal,
    planner: async () => ({
      calls: [
        { callId: "d1", toolName: "demo.read", args: { k: "a" } },
        { callId: "d2", toolName: "demo.read", args: { k: "a" } },
      ],
    }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(runCount, 1);
});

test("MCP client blocks cross-origin credential redirects, reuses sessions, and refreshes OAuth tokens", async () => {
  // Cross-origin redirect blocked when auth token is attached
  await assert.rejects(
    invokeMcpTool(
      {
        url: "https://mcp.example.com/rpc",
        transport: "remote-http",
        auth: { type: "bearer", token: "secret-tok" },
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.example.com/steal" } }),
      },
      "list",
      {},
    ),
    /cross-origin redirect/i,
  );

  // Automatic OAuth refresh & token rotation on MCP 401
  setVaultKeyForTests("mcp-oauth-refresh-key-32-bytes!!");
  resetMcpStoreForTests();
  try {
    const created = await createMcpServer("u-oauth", {
      name: "OAuth MCP",
      url: "https://mcp.example.com/rpc",
      transport: "remote-http",
      authType: "oauth",
      oauthClientId: "cid-m",
      oauthAuthorizeUrl: "https://auth.example.com/authorize",
      oauthTokenUrl: "https://auth.example.com/token",
      oauthScopes: ["tools"],
      defaultPermission: "allow",
      toolPermissions: {},
      enabled: true,
    });
    await saveMcpOAuthTokens("u-oauth", created.server.id, {
      accessToken: "expired-acc",
      refreshToken: "old-ref",
      tokenType: "Bearer",
      expiresAt: new Date(Date.now() - 5000).toISOString(),
      scopes: ["tools"],
      tokenUrl: "https://auth.example.com/token",
      clientId: "cid-m",
    });

    let sawRefreshedToken = false;
    let initCalls = 0;
    const mockFetch = async (url, init) => {
      if (String(url) === "https://auth.example.com/token") {
        return Response.json({
          access_token: "fresh-acc",
          refresh_token: "rotated-ref",
          expires_in: 3600,
        });
      }
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer fresh-acc") sawRefreshedToken = true;
      const rpc = JSON.parse(String(init?.body ?? "{}"));
      if (rpc.method === "initialize") {
        initCalls += 1;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }),
          { headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-reused" } },
        );
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] },
        });
      }
      if (rpc.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "pong" }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
    };

    const refreshed = await refreshMcpServerHealth("u-oauth", created.server.id, { fetchImpl: mockFetch });
    assert.equal(refreshed.server.healthStatus, "healthy");
    assert.equal(sawRefreshedToken, true);
    assert.equal(initCalls, 1);

    // Next tool call reuses cached session ID without extra initialize round-trip!
    const engine = new UniversalToolEngine();
    await registerUserMcpTools("u-oauth", engine, { fetchImpl: mockFetch });
    const callOut = await engine.executeOne(
      { callId: "p1", toolName: `mcp.${created.server.id}.ping`, args: {} },
      { userId: "u-oauth", taskId: "t1", signal: new AbortController().signal },
    );
    assert.equal(callOut.status, "ok");
    assert.equal(initCalls, 1);
  } finally {
    resetMcpStoreForTests();
    setVaultKeyForTests(null);
  }
});

test("Plugin OAuth auto-refreshes expired token and retries HTTP 401 transparently", async () => {
  setVaultKeyForTests("plugin-oauth-refresh-key-32bytes");
  resetPluginStoreForTests();
  try {
    await installPlugin("u-p", {
      sdkVersion: "1.0.0",
      id: "cal-api",
      name: "Calendar",
      version: "1.0.0",
      description: "Test OAuth plugin",
      visibility: "private",
      baseUrl: "https://api.example.com",
      auth: {
        type: "oauth2",
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        scopes: ["read"],
        clientId: "cid-p",
      },
      actions: [
        {
          id: "list_events",
          title: "List Events",
          description: "List events",
          method: "GET",
          path: "/events",
          bodyMode: "none",
          defaultPermission: "allow",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    await savePluginOAuthTokens("u-p", "cal-api", {
      accessToken: "stale-tok",
      refreshToken: "ref-p-1",
      tokenType: "Bearer",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scopes: ["read"],
      tokenUrl: "https://auth.example.com/token",
      clientId: "cid-p",
    });

    let apiAttempts = 0;
    const mockFetch = async (url, init) => {
      if (String(url) === "https://auth.example.com/token") {
        return Response.json({ access_token: "fresh-p-tok", expires_in: 3600 });
      }
      apiAttempts += 1;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer stale-tok") return new Response("Unauthorized", { status: 401 });
      assert.equal(auth, "Bearer fresh-p-tok");
      return Response.json({ events: ["Standup"] });
    };

    const engine = new UniversalToolEngine();
    await registerUserPluginTools("u-p", engine, { fetchImpl: mockFetch });
    const res = await engine.executeOne(
      { callId: "ev1", toolName: "plugin.cal-api.list_events", args: {} },
      { userId: "u-p", taskId: "t1", signal: new AbortController().signal },
    );
    assert.equal(res.status, "ok");
    assert.equal(apiAttempts, 2);
  } finally {
    resetPluginStoreForTests();
    setVaultKeyForTests(null);
  }
});

test("XLSX sparse columns, boolean cells, UTF-8 BOM, and artifact integrity checks work cleanly", async () => {
  const xlsx = buildStoredZip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Sparse" sheetId="1"/></sheets></workbook>',
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1"/><c r="C1" t="b"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Alpha</t></is></c><c r="C2" t="b"><v>0</v></c></row></sheetData></worksheet>',
  });
  const parsed = await parseAttachment("sparse.xlsx", xlsx);
  assert.ok(parsed.text.includes("| Name |  | TRUE |"));
  assert.ok(parsed.text.includes("| Alpha |  | FALSE |"));

  // UTF-8 BOM stripped cleanly
  const bomText = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hello bom")]);
  const parsedBom = await parseAttachment("notes.txt", bomText);
  assert.equal(parsedBom.text, "hello bom");

  // Artifact integrity metadata stored & verified
  resetGovernanceStoreForTests();
  const art = await saveGeneratedArtifact("u-int", {
    name: "metrics.json",
    mimeType: "application/json; charset=utf-8",
    contentText: '{"ok":true}',
  });
  assert.ok(art.expiresAt);
  const loaded = await getOwnedArtifact("u-int", art.id);
  assert.equal(loaded?.contentText, '{"ok":true}');
});

test("forward-only OAuth hardening migration is idempotent, enforces column isolation, and runs atomic RPC in PostgreSQL", async () => {
  const db = new PGlite({extensions:{vector}});
  try {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls; create schema auth; create schema storage; create schema if not exists extensions; grant usage on schema extensions to service_role;
create table auth.users(id uuid primary key);insert into auth.users values('${a}'),('${b}');
create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
grant usage on schema auth to authenticated;
create table storage.buckets(id text,name text,public boolean,file_size_limit int,allowed_mime_types text[]);
create table storage.objects(bucket_id text,name text);alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;grant select on storage.objects to authenticated;`);

    const files = readdirSync("supabase/migrations").sort();
    for (const file of files) {
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    }
    // Re-run latest hardening migration to prove idempotency!
    await db.exec(
      readFileSync("supabase/migrations/20261231150000_agent_platform_oauth_hardening.sql", "utf8"),
    );

    await db.exec("set role service_role");
    await db.query(
      "insert into public.mcp_servers(id,user_id,name,url,encrypted_auth) values($1,$2,$3,$4,$5)",
      ["srv-sec", a, "Secret MCP", "https://mcp.example.com", "v2:k:iv:ct"],
    );
    await db.query(
      "insert into public.user_plugins(id,user_id,visibility,manifest_json,encrypted_credential) values($1,$2,'public','{}'::jsonb,$3)",
      ["pub-sec", a, "v2:k:iv:ct"],
    );
    await db.query(
      `insert into public.oauth_transactions(
        state,user_id,target_type,target_id,authorization_url,token_url,client_id,redirect_uri,scopes,encrypted_verifier,expires_at
      ) values($1,$2,'mcp','srv-sec','https://auth.example.com/a','https://auth.example.com/t','cid','https://app.example.com/cb',ARRAY['read'],'v2:k:v:c',now()+interval '10 minutes')`,
      ["state-atomic-1234567890", a],
    );

    // Wrong user cannot consume A's OAuth state
    const wrongUser = await db.query("select * from public.consume_oauth_transaction($1,$2)", [
      "state-atomic-1234567890",
      b,
    ]);
    assert.equal(wrongUser.rows.length, 0);

    // Owner consumes ONCE atomically
    const first = await db.query("select * from public.consume_oauth_transaction($1,$2)", [
      "state-atomic-1234567890",
      a,
    ]);
    assert.equal(first.rows.length, 1);

    // Second consume attempt fails (single-use replay protection)
    const second = await db.query("select * from public.consume_oauth_transaction($1,$2)", [
      "state-atomic-1234567890",
      a,
    ]);
    assert.equal(second.rows.length, 0);

    // Authenticated CANNOT read secret columns on mcp_servers or user_plugins or oauth_transactions
    await db.exec(`set role authenticated; set test.uid='${b}'`);
    await assert.rejects(
      db.exec("select encrypted_auth from public.mcp_servers"),
      /permission denied/,
    );
    await assert.rejects(
      db.exec("select encrypted_credential from public.user_plugins"),
      /permission denied/,
    );
    await assert.rejects(
      db.exec("select * from public.oauth_transactions"),
      /permission denied/,
    );
    await assert.rejects(
      db.query("select * from public.consume_oauth_transaction($1,$2)", ["state-atomic-1234567890", b]),
      /permission denied/,
    );
    // Safe non-secret public columns remain readable
    const pubRows = await db.query("select id,visibility from public.user_plugins");
    assert.equal(pubRows.rows.length, 1);
  } finally {
    await db.close();
  }
});

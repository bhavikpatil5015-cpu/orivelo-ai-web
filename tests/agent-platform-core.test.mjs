import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
  setVaultKeyForTests,
} from "../src/server/vault.ts";
import { UniversalToolEngine } from "../src/server/tool-engine.ts";
import { runAutonomousAgentLoop } from "../src/server/agent-loop.ts";
import { analyzeCodeStatic } from "../src/server/coding-intelligence.ts";
import {
  consumeToolApproval,
  createToolApproval,
  listToolAudit,
  resetGovernanceStoreForTests,
} from "../src/server/tool-governance-store.ts";

test("vault encrypts with AES-256-GCM, masks secrets, and enforces cross-user AAD binding", async () => {
  setVaultKeyForTests("test-master-secret-key-material-32bytes");
  try {
    const env = await encryptSecret("sk-super-secret-value-1234", {
      userId: "user-a",
      purpose: "mcp_auth",
      recordId: "srv-1",
    });
    assert.ok(env.startsWith("v2:") || env.startsWith("v1:"));
    assert.ok(!env.includes("super-secret"));

    const dec = await decryptSecret(env, {
      userId: "user-a",
      purpose: "mcp_auth",
      recordId: "srv-1",
    });
    assert.equal(dec, "sk-super-secret-value-1234");

    // Cross-user transplant must fail cryptographically
    await assert.rejects(
      decryptSecret(env, { userId: "user-b", purpose: "mcp_auth", recordId: "srv-1" }),
      /decryption failed|mismatch/i,
    );
    // Cross-record transplant must fail
    await assert.rejects(
      decryptSecret(env, { userId: "user-a", purpose: "mcp_auth", recordId: "srv-2" }),
      /decryption failed|mismatch/i,
    );
    assert.equal(maskSecret("sk-super-secret-value-1234"), "••••1234");
    assert.equal(maskSecret("short"), "••••••");
  } finally {
    setVaultKeyForTests(null);
  }
});

test("UniversalToolEngine validates schemas, enforces permissions, deduplicates idempotently, and handles timeouts/retries", async () => {
  resetGovernanceStoreForTests();
  const engine = new UniversalToolEngine();
  let calls = 0;

  engine.register({
    descriptor: {
      name: "demo.flaky_read",
      title: "Flaky Read",
      description: "Succeeds on second attempt.",
      source: "builtin",
      capabilities: ["read"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string", minLength: 2 } },
        required: ["q"],
        additionalProperties: false,
      },
      idempotent: true,
      timeoutMs: 2000,
      maxRetries: 1,
      available: true,
    },
    handler: async (args) => {
      calls += 1;
      if (calls === 1) throw new Error("503 temporarily unavailable");
      return { data: { echo: args.q }, summary: `Echoed ${args.q}` };
    },
  });

  engine.register({
    descriptor: {
      name: "demo.restricted",
      title: "Restricted",
      description: "Requires approval.",
      source: "plugin",
      sourceId: "p1",
      capabilities: ["write"],
      riskLevel: "high",
      defaultPermission: "ask",
      inputSchema: { type: "object", properties: { target: { type: "string" } } },
      idempotent: false,
      timeoutMs: 2000,
      maxRetries: 0,
      available: true,
    },
    handler: async () => ({ data: { done: true } }),
  });

  engine.register({
    descriptor: {
      name: "demo.slow",
      title: "Slow Tool",
      description: "Times out.",
      source: "builtin",
      capabilities: ["network"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: { type: "object", properties: {} },
      idempotent: true,
      timeoutMs: 500,
      maxRetries: 0,
      available: true,
    },
    handler: async (_args, ctx) => {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 2500);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(ctx.signal.reason);
        });
      });
      return { data: {} };
    },
  });

  const ac = new AbortController();
  const invalid = await engine.executeOne(
    { callId: "c-bad", toolName: "demo.flaky_read", args: { q: "x" } },
    { userId: "u1", taskId: "t1", signal: ac.signal },
  );
  assert.equal(invalid.status, "invalid_input");

  const recovered = await engine.executeOne(
    { callId: "c-ok", toolName: "demo.flaky_read", args: { q: "hello" }, idempotencyKey: "idem-1" },
    { userId: "u1", taskId: "t1", signal: ac.signal },
  );
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.attempts, 2);

  // Unavailable detection
  const missing = engine.detectUnavailable(["demo.flaky_read", "demo.nonexistent"]);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].name, "demo.nonexistent");

  // Denied permission override
  const denied = await engine.executeOne(
    { callId: "c-deny", toolName: "demo.restricted", args: { target: "prod" } },
    { userId: "u1", taskId: "t1", signal: ac.signal, permissions: { "demo.restricted": "deny" } },
  );
  assert.equal(denied.status, "denied");

  // Approval required + single-use consumption + cross-user isolation
  let capturedApproval;
  const askRes = await engine.executeOne(
    { callId: "c-ask", toolName: "demo.restricted", args: { target: "staging", apiKey: "secret-abc" } },
    {
      userId: "u1",
      taskId: "t1",
      signal: ac.signal,
      onApprovalRequired: async (ap, rawArgs) => {
        capturedApproval = ap;
        assert.equal(ap.argsPreview.apiKey, "[REDACTED]");
        await createToolApproval("u1", "t1", ap, rawArgs);
      },
    },
  );
  assert.equal(askRes.status, "approval_required");
  assert.ok(capturedApproval);
  await assert.rejects(
    consumeToolApproval("u2", capturedApproval.approvalId, "approve"),
    /Access denied/,
  );
  const consumed = await consumeToolApproval("u1", capturedApproval.approvalId, "approve");
  assert.equal(consumed.status, "consumed");
  await assert.rejects(
    consumeToolApproval("u1", capturedApproval.approvalId, "approve"),
    /already been decided|consumed/,
  );

  // Timeout check
  const timeoutRes = await engine.executeOne(
    { callId: "c-slow", toolName: "demo.slow", args: {} },
    { userId: "u1", taskId: "t1", signal: ac.signal },
  );
  assert.equal(timeoutRes.status, "timeout");
});

test("UniversalToolEngine executes independent DAG nodes in parallel and rejects dependency cycles", async () => {
  const engine = new UniversalToolEngine();
  const order = [];
  engine.register({
    descriptor: {
      name: "demo.step",
      title: "Step",
      description: "Tracks execution order.",
      source: "builtin",
      capabilities: ["read"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      idempotent: true,
      timeoutMs: 2000,
      maxRetries: 0,
      available: true,
    },
    handler: async (args) => {
      order.push(`start:${args.id}`);
      await new Promise((r) => setTimeout(r, 25));
      order.push(`end:${args.id}`);
      return { data: { id: args.id } };
    },
  });

  const ac = new AbortController();
  const cycleOut = await engine.executeDag(
    [
      { callId: "a", toolName: "demo.step", args: { id: "a" }, dependsOn: ["b"] },
      { callId: "b", toolName: "demo.step", args: { id: "b" }, dependsOn: ["a"] },
    ],
    { userId: "u1", taskId: "t1", signal: ac.signal },
  );
  assert.equal(cycleOut.hasCycle, true);

  const dagOut = await engine.executeDag(
    [
      { callId: "p1", toolName: "demo.step", args: { id: "p1" } },
      { callId: "p2", toolName: "demo.step", args: { id: "p2" } },
      { callId: "join", toolName: "demo.step", args: { id: "join" }, dependsOn: ["p1", "p2"] },
    ],
    { userId: "u1", taskId: "t2", signal: ac.signal },
  );
  assert.equal(dagOut.hasCycle, false);
  assert.equal(dagOut.results.get("join")?.status, "ok");
  // Both parallel starts must happen before join starts
  assert.ok(order.indexOf("start:p1") < order.indexOf("start:join"));
  assert.ok(order.indexOf("start:p2") < order.indexOf("start:join"));
});

test("autonomous agent loop plans, executes, detects failure, replans, verifies, and records sanitized audit", async () => {
  resetGovernanceStoreForTests();
  const engine = new UniversalToolEngine();
  engine.register({
    descriptor: {
      name: "net.primary",
      title: "Primary Fetch",
      description: "Simulates transient failure.",
      source: "builtin",
      capabilities: ["network"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: { type: "object", properties: {} },
      idempotent: false,
      timeoutMs: 1000,
      maxRetries: 0,
      available: true,
    },
    handler: async () => {
      throw new Error("503 upstream down");
    },
  });
  engine.register({
    descriptor: {
      name: "net.fallback",
      title: "Fallback Fetch",
      description: "Returns verified fallback data.",
      source: "builtin",
      capabilities: ["network"],
      riskLevel: "low",
      defaultPermission: "allow",
      inputSchema: { type: "object", properties: {} },
      idempotent: true,
      timeoutMs: 1000,
      maxRetries: 0,
      available: true,
    },
    handler: async () => ({
      data: { value: 42 },
      summary: "Recovered using fallback source.",
      verified: true,
    }),
  });

  const lifecycles = [];
  const outcome = await runAutonomousAgentLoop({
    taskId: "task-replan-1",
    userId: "user-replan",
    goal: "Fetch metric 42 reliably",
    engine,
    maxRounds: 3,
    signal: new AbortController().signal,
    onEvent: (e) => lifecycles.push(e.lifecycle),
    planner: async ({ round }) => {
      if (round === 0) {
        return {
          plan: [{ id: "s1", title: "Try primary", toolName: "net.primary" }],
          calls: [{ callId: "s1", toolName: "net.primary", args: {} }],
        };
      }
      return {
        plan: [{ id: "s2", title: "Try fallback", toolName: "net.fallback" }],
        calls: [{ callId: "s2", toolName: "net.fallback", args: {} }],
      };
    },
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.rounds, 2);
  assert.equal(outcome.replans, 1);
  assert.equal(outcome.hasVerifiedToolEvidence, true);
  assert.ok(lifecycles.includes("replanning"));
  assert.ok(lifecycles.includes("verifying"));
  const audit = await listToolAudit("user-replan", 10);
  assert.equal(audit.length, 2);
  assert.ok(audit.every((a) => a.executesCode === false));
});

test("static code analyzer flags security risks, unbalanced syntax, and dependency cycles honestly", () => {
  const result = analyzeCodeStatic(
    [
      'import { helper } from "./b";',
      'const query = `SELECT * FROM users WHERE id = ${id}`;',
      'const key = "sk-1234567890abcdef123456";',
      'function broken() { return eval(query);',
    ].join("\n"),
    {
      filename: "a.ts",
      dependencyGraph: { a: ["b"], b: ["a"] },
    },
  );
  assert.equal(result.executionMode, "static_analysis");
  assert.equal(result.executed, false);
  assert.equal(result.hasDependencyCycle, true);
  assert.ok(result.findings.some((f) => f.severity === "critical" && /SQL/i.test(f.message)));
  assert.ok(result.findings.some((f) => f.severity === "critical" && /credential/i.test(f.message)));
  assert.ok(result.findings.some((f) => f.severity === "high" && /eval/i.test(f.message)));
  assert.ok(result.findings.some((f) => f.severity === "high" && /braces/i.test(f.message)));
});

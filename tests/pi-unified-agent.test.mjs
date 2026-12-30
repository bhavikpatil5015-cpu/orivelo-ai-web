import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  buildCodingAgentEvidenceSummary,
  classifyTerminalStatus,
  deriveScopedAgentKey,
} from "../src/server/pi-coding-runtime.ts";
import {
  createPiEditorTools,
  installPiEditorTools,
} from "../src/server/pi-editor-tools.ts";
import { createMeteredPiProvider } from "../src/server/pi-metered-provider.ts";
import {
  bloodAnalyzeTokenStats,
  bloodCountLines,
  bloodEstimateTokens,
  bloodFnv1a32,
  bloodValidateText,
  countLinesBytesFallback,
  disableBloodWasm,
  fnv1a32BytesFallback,
  getBloodRuntimeStatus,
  registerBloodWasmModule,
  tokenStatsBytesFallback,
} from "../src/lib/blood/runtime.ts";

const USER_A = "10000000-0000-4000-8000-000000000001";
const USER_B = "10000000-0000-4000-8000-000000000002";
const PROJ_A = "20000000-0000-4000-8000-000000000001";
const PROJ_B = "20000000-0000-4000-8000-000000000002";

const readMigration = (name) =>
  readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");

async function createRealSchemaDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO authenticated;
    INSERT INTO auth.users VALUES ('${USER_A}'), ('${USER_B}');
  `);
  await db.exec(await readMigration("20261229140000_editor_foundation.sql"));
  await db.exec(await readMigration("20261230_durable_task_journal.sql"));
  await db.exec(await readMigration("20261231000000_editor_idempotency_and_evidence.sql"));
  await db.exec(await readMigration("20261231001000_pi_editor_receipts.sql"));
  await db.exec(`
    INSERT INTO public.editor_projects (id, user_id, name) VALUES
      ('${PROJ_A}', '${USER_A}', 'Project A'),
      ('${PROJ_B}', '${USER_B}', 'Project B');
  `);
  return db;
}

function makePgliteEditorClient(db) {
  return {
    from(table) {
      assert.equal(table, "editor_files");
      const filters = [];
      let selected = "path,content,revision";
      let orderCol = null;
      let rowLimit = null;
      const q = {
        select(cols) {
          selected = cols;
          return q;
        },
        eq(k, v) {
          assert.ok(["user_id", "project_id", "path", "kind"].includes(k));
          filters.push([k, v]);
          return q;
        },
        order(col) {
          orderCol = col;
          return q;
        },
        limit(n) {
          rowLimit = n;
          return q;
        },
        async maybeSingle() {
          const where = filters.map(([k], i) => `${k} = $${i + 1}`).join(" AND ");
          const res = await db.query(
            `SELECT ${selected} FROM editor_files WHERE ${where}`,
            filters.map(([, v]) => v),
          );
          return { data: res.rows[0] ?? null, error: null };
        },
        then(resolve, reject) {
          const where = filters.map(([k], i) => `${k} = $${i + 1}`).join(" AND ");
          const sql = `SELECT ${selected} FROM editor_files WHERE ${where}${
            orderCol ? ` ORDER BY ${orderCol} ASC` : ""
          }${rowLimit ? ` LIMIT ${rowLimit}` : ""}`;
          return db
            .query(sql, filters.map(([, v]) => v))
            .then((res) => ({ data: res.rows, error: null }))
            .then(resolve, reject);
        },
      };
      return q;
    },
    async rpc(name, args) {
      try {
        if (name === "editor_save_file_once") {
          const r = await db.query(
            "SELECT public.editor_save_file_once($1,$2,$3,$4,$5,$6,$7) AS result",
            [
              args.p_project_id,
              args.p_run_id,
              args.p_operation_id,
              args.p_path,
              args.p_content,
              args.p_language,
              args.p_expected_revision,
            ],
          );
          return { data: r.rows[0].result, error: null };
        }
        if (name === "editor_rename_file_once") {
          const r = await db.query(
            "SELECT public.editor_rename_file_once($1,$2,$3,$4,$5) AS result",
            [
              args.p_project_id,
              args.p_run_id,
              args.p_operation_id,
              args.p_old_path,
              args.p_new_path,
            ],
          );
          return { data: r.rows[0].result, error: null };
        }
        throw new Error(`Unsupported RPC: ${name}`);
      } catch (error) {
        return { data: null, error };
      }
    },
  };
}

test("Real PostgreSQL schema + RLS + atomic save/rename receipts + retention + trusted evidence denial", { timeout: 60000 }, async () => {
  const db = await createRealSchemaDb();
  try {
    await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${USER_A}', false);`);
    const client = makePgliteEditorClient(db);
    const tools = createPiEditorTools(client, {
      userId: USER_A,
      projectId: PROJ_A,
      runId: "run-schema-1",
    });

    // Atomic create (revision 0)
    const created = await tools.edit({
      path: "math.js",
      content: "export const sum = (a, b) => a - b;\n",
      revision: 0,
      operationId: "create-math",
    });
    assert.equal(created.file_revision, 1);
    assert.equal(created.replayed, false);

    // Exact replay returns replayed:true without bumping revision
    const replay = await tools.edit({
      path: "math.js",
      content: "export const sum = (a, b) => a - b;\n",
      revision: 0,
      operationId: "create-math",
    });
    assert.equal(replay.file_revision, 1);
    assert.equal(replay.replayed, true);

    // Mismatched operationId payload conflict rejected
    await assert.rejects(
      tools.edit({
        path: "math.js",
        content: "export const sum = (a, b) => a * b;\n",
        revision: 0,
        operationId: "create-math",
      }),
      /save rejected/,
    );

    // Revision 0 overwrite of existing file rejected
    await assert.rejects(
      tools.edit({
        path: "math.js",
        content: "export const sum = (a, b) => a + b;\n",
        revision: 0,
        operationId: "overwrite-zero",
      }),
      /save rejected/,
    );

    // Targeted hunk patch succeeds and independently executes in Node
    const patched = await tools.patch({
      path: "math.js",
      hunks: [{ search: "a - b", replace: "a + b" }],
      revision: 1,
      operationId: "patch-math",
    });
    assert.equal(patched.file_revision, 2);

    const latest = await tools.read("math.js");
    assert.equal(latest.revision, 2);
    const mod = await import(`data:text/javascript,${encodeURIComponent(latest.content)}`);
    assert.equal(mod.sum(2, 3), 5);
    assert.equal(mod.sum(-1, 1), 0);
    assert.equal(mod.sum(0, 7), 7);

    // Stale manual-edit conflict rejected
    await assert.rejects(
      tools.patch({
        path: "math.js",
        hunks: [{ search: "a + b", replace: "a * b" }],
        revision: 1,
        operationId: "stale-patch",
      }),
      /revision conflict/,
    );

    // Atomic rename + replay
    const ren1 = await tools.rename({
      oldPath: "math.js",
      newPath: "calc.js",
      operationId: "rename-math",
    });
    assert.equal(ren1.replayed, false);
    const ren2 = await tools.rename({
      oldPath: "math.js",
      newPath: "calc.js",
      operationId: "rename-math",
    });
    assert.equal(ren2.replayed, true);

    // CodeGraph + honest Blood/Python/server execution reporting
    const analysis = await tools.analyzeProject("calc sum");
    assert.equal(analysis.fileCount, 1);
    const analysisCached = await tools.analyzeProject("calc sum");
    assert.equal(analysisCached.cacheHit, true);

    await tools.edit({
      path: "main.blood",
      content: "fn main() -> i32 { let mut x = 1; x }\n",
      revision: 0,
      operationId: "create-blood",
    });
    const bloodCheck = await tools.bundleCheck("main.blood");
    assert.equal(bloodCheck.executionMode, "static-preflight-only");
    assert.equal(bloodCheck.compilerExecuted, false);

    const pyCheck = await tools.runVerificationNotice("app.py");
    assert.equal(pyCheck.executionMode, "unsupported");
    assert.equal(pyCheck.compilerExecuted, false);

    const serverRun = await tools.runVerificationNotice("calc.js");
    assert.equal(serverRun.executionMode, "unsupported");
    assert.equal(serverRun.trustedServerEvidence, false);

    // Sensitive paths, traversal, and delete approval guard
    await assert.rejects(tools.read(".env"), /unsafe or sensitive/);
    await assert.rejects(tools.read("../escape.js"), /unsafe or sensitive/);
    const del = await tools.requestDelete("calc.js");
    assert.equal(del.requiresApproval, true);
    assert.equal(del.ok, false);

    // Cross-user / cross-project isolation
    const foreign = createPiEditorTools(client, {
      userId: USER_A,
      projectId: PROJ_B,
      runId: "cross-proj",
    });
    await assert.rejects(foreign.read("calc.js"), /file unavailable/);
    await assert.rejects(
      foreign.edit({ path: "evil.js", content: "x", revision: 0, operationId: "evil" }),
      /save rejected/,
    );

    // Direct writes to receipts & trusted execution denied to authenticated role
    await assert.rejects(
      db.exec(
        `INSERT INTO public.editor_operation_receipts VALUES ('${USER_A}','${PROJ_A}','f','o',repeat('a',64),'{}')`,
      ),
      /permission denied/,
    );
    await assert.rejects(
      db.exec(
        `INSERT INTO public.editor_trusted_execution (user_id,project_id,kind,status,step_index,completed_step_ids,has_mutations,checkpoint_sha256,checkpoint_json)
         VALUES ('${USER_A}','${PROJ_A}','regression_run','completed',1,'{}',false,repeat('a',64),'{}')`,
      ),
      /permission denied/,
    );

    // Retention pruning leaves fresh receipts intact
    const pruned = await db.query(
      "SELECT public.editor_prune_operation_receipts($1, 7) AS n",
      [PROJ_A],
    );
    assert.equal(pruned.rows[0].n, 0);

    await db.exec("RESET ROLE");
    const receiptCount = (
      await db.query("SELECT count(*)::int AS c FROM public.editor_operation_receipts")
    ).rows[0].c;
    assert.equal(receiptCount, 4);
    assert.equal(
      (await db.query("SELECT count(*)::int AS c FROM public.editor_trusted_execution")).rows[0].c,
      0,
    );
  } finally {
    await db.close();
  }
});

test("Metered PiHarness end-to-end tool loop, usage metering, fail-closed quota & turn limit", { timeout: 30000 }, async () => {
  const db = await createRealSchemaDb();
  try {
    await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${USER_A}', false);`);
    const client = makePgliteEditorClient(db);
    const seed = createPiEditorTools(client, { userId: USER_A, projectId: PROJ_A, runId: "seed" });
    await seed.edit({
      path: "sum.js",
      content: "export const sum = (a, b) => a - b;\n",
      revision: 0,
      operationId: "seed-sum",
    });

    const meteredRows = [];
    const evidence = [];
    let callIdx = 0;

    const metered = createMeteredPiProvider({
      userId: USER_A,
      taskId: "pi-run-1",
      freeOnly: true,
      recordUsage: async (row) => {
        meteredRows.push(row);
        return { data: null, error: null };
      },
      runCompletion: async (_model, _turns, _signal, delta) => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            text: "",
            input: 120,
            output: 30,
            estimatedNeurons: 2,
            outputBudgetUsed: 2048,
            continuationsUsed: 0,
            quotaSource: "injected-test",
            toolCalls: [
              { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "sum.js" }) } },
            ],
          };
        }
        if (callIdx === 2) {
          return {
            text: "",
            input: 180,
            output: 40,
            estimatedNeurons: 3,
            outputBudgetUsed: 2048,
            continuationsUsed: 0,
            quotaSource: "injected-test",
            toolCalls: [
              {
                id: "c2",
                type: "function",
                function: {
                  name: "patch_file",
                  arguments: JSON.stringify({
                    path: "sum.js",
                    hunks: [{ search: "a - b", replace: "a + b" }],
                    revision: 1,
                    operationId: "pi-fix-sum",
                  }),
                },
              },
            ],
          };
        }
        if (callIdx === 3) {
          return {
            text: "",
            input: 210,
            output: 25,
            estimatedNeurons: 2,
            outputBudgetUsed: 2048,
            continuationsUsed: 0,
            quotaSource: "injected-test",
            toolCalls: [
              { id: "c3", type: "function", function: { name: "bundle_check", arguments: JSON.stringify({ entryPath: "sum.js" }) } },
            ],
          };
        }
        delta("Patched sum.js (r2) and verified static bundle cleanly.");
        return {
          text: "Patched sum.js (r2) and verified static bundle cleanly.",
          input: 240,
          output: 20,
          estimatedNeurons: 2,
          outputBudgetUsed: 2048,
          continuationsUsed: 0,
          quotaSource: "injected-test",
        };
      },
    });

    const models = createModels();
    models.setProvider(metered.provider);
    const registry = createRegistry();
    installPiEditorTools(
      registry,
      client,
      { userId: USER_A, projectId: PROJ_A, runId: "pi-run-1" },
      { onEvidence: (e) => evidence.push(e) },
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    const conv = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: { provider: metered.defaultModel.provider, modelId: metered.defaultModel.id },
        maxTurns: 6,
      },
    });
    const submission = await conv.submit(
      { type: "input", content: "Fix subtraction bug in sum.js", requestId: "op-pi-run-1" },
      BACKGROUND_CONTEXT,
    );
    assert.ok(submission.id);
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(meteredRows.length, 4);
    assert.ok(meteredRows.every((r) => r.provider === "cloudflare-workers-ai" && r.model_id === "@cf/qwen/qwen3.8-27b"));

    const repaired = await seed.read("sum.js");
    assert.equal(repaired.revision, 2);
    const mod = await import(`data:text/javascript,${encodeURIComponent(repaired.content)}`);
    assert.equal(mod.sum(10, 5), 15);

    const classified = classifyTerminalStatus({
      cancelled: false,
      piStatus: settled.status,
      piReason: settled.reason,
      evidence,
    });
    assert.equal(classified.status, "completed");
    const summary = buildCodingAgentEvidenceSummary({
      status: classified.status,
      reason: classified.reason,
      evidence,
    });
    assert.match(summary, /sum\.js/);
    assert.match(summary, /Static preflight only/);

    // Verify fail-closed when quota check is unverified
    let bindingInvoked = false;
    const failClosed = createMeteredPiProvider({
      userId: USER_A,
      taskId: "pi-fail-closed",
      freeOnly: true,
      binding: {
        run: async () => {
          bindingInvoked = true;
          throw new Error("should not be called");
        },
      },
      accountQuotaCheck: async () => ({
        verified: false,
        usedNeurons: 0,
        maxDailyNeurons: 8000,
        remainingNeurons: 0,
        requestCount: 0,
        maxDailyRequests: 200,
        source: "supabase-all-usage",
        error: "db unreachable",
      }),
      recordUsage: async () => ({ data: null, error: null }),
    });
    const models2 = createModels();
    models2.setProvider(failClosed.provider);
    const h2 = await Harness.open(new MemoryStorage(), { models: models2, registry: createRegistry() }, BACKGROUND_CONTEXT);
    const c2 = await h2.root(BACKGROUND_CONTEXT, { agent: { model: { provider: failClosed.defaultModel.provider, modelId: failClosed.defaultModel.id }, maxTurns: 2 } });
    const sub2 = await c2.submit(
      { type: "input", content: "hello", requestId: "fc-1" },
      BACKGROUND_CONTEXT,
    );
    const res2 = await sub2.wait(BACKGROUND_CONTEXT);
    assert.equal(res2.status, "unanswered");
    assert.equal(bindingInvoked, false);

    // Distinct scoped namespace keys
    const k1 = await deriveScopedAgentKey({ userId: USER_A, conversationId: "c1", projectId: PROJ_A });
    const k2 = await deriveScopedAgentKey({ userId: USER_B, conversationId: "c1", projectId: PROJ_A });
    const k3 = await deriveScopedAgentKey({ userId: USER_A, conversationId: "c2", projectId: PROJ_A });
    const k4 = await deriveScopedAgentKey({ userId: USER_A, conversationId: "c1", projectId: PROJ_B });
    assert.equal(new Set([k1, k2, k3, k4]).size, 4);

    // Terminal status edge cases
    assert.equal(
      classifyTerminalStatus({ cancelled: true, piStatus: "unanswered", piReason: "aborted", evidence: [] }).status,
      "cancelled",
    );
    assert.equal(
      classifyTerminalStatus({
        cancelled: false,
        piStatus: "unanswered",
        piReason: "turn_limit",
        evidence: [{ tool: "edit_file", ok: true, projectId: PROJ_A, files: ["a.js"], summary: "saved" }],
      }).status,
      "partially_completed",
    );
    assert.equal(
      classifyTerminalStatus({
        cancelled: false,
        piStatus: "done",
        evidence: [{ tool: "delete_file", ok: false, projectId: PROJ_A, files: ["a.js"], requiresApproval: true, summary: "wait" }],
      }).status,
      "awaiting_approval",
    );
  } finally {
    await db.close();
  }
});

test("Blood WASM scratch optimization preserves bit-identical parity across ASCII, UTF-8, and >64 KiB inputs", () => {
  const wasmBytes = readFileSync(new URL("../src/lib/blood/orivelo-core.wasm", import.meta.url));
  const mod = new WebAssembly.Module(wasmBytes);
  const reg = registerBloodWasmModule(mod, { byteLength: wasmBytes.byteLength });
  assert.equal(reg.ok, true);
  assert.equal(getBloodRuntimeStatus().engine, "blood-wasm");

  const samples = [
    "",
    "hello world\nline 2\n",
    "नमस्ते दुनिया 🚀\nexport const x = { a: [1, 2, 3] };\n",
    "export function f(x) { return x + 1; }\n".repeat(2200), // > 64 KiB forces blood_alloc path
  ];
  const enc = new TextEncoder();
  for (const s of samples) {
    const bytes = enc.encode(s);
    assert.equal(bloodFnv1a32(s), fnv1a32BytesFallback(bytes));
    assert.equal(bloodCountLines(s), countLinesBytesFallback(bytes));
    assert.deepEqual(
      { ...bloodAnalyzeTokenStats(s), engine: "x" },
      { ...tokenStatsBytesFallback(bytes), engine: "x" },
    );
    assert.ok(bloodEstimateTokens(s) >= 0);
    assert.equal(bloodValidateText(s, 128_000, { rejectControlChars: true }).ok, true);
  }

  disableBloodWasm("test_cleanup");
  assert.equal(getBloodRuntimeStatus().engine, "typescript-fallback");
});

test("Metered provider records partial usage on mid-stream failure and agent route enforces reserve/UUID/finish", async () => {
  const recorded = [];
  const provider = createMeteredPiProvider({
    userId: USER_A,
    taskId: "30000000-0000-4000-8000-000000000099",
    freeOnly: true,
    recordUsage: async (row) => {
      recorded.push(row);
      return { data: null, error: null };
    },
    runCompletion: async (_m, _t, _s, _d, opts) => {
      opts?.onUsage?.({
        input: 150,
        output: 42,
        estimatedInput: 150,
        estimatedOutput: 42,
        estimatedNeurons: 2,
        partial: true,
      });
      throw new Error("stream_cut_mid_turn");
    },
  });
  const models = createModels();
  models.setProvider(provider.provider);
  const h = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  const c = await h.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: provider.defaultModel.provider, modelId: provider.defaultModel.id }, maxTurns: 2 },
  });
  const sub = await c.submit({ type: "input", content: "hi", requestId: "partial-1" }, BACKGROUND_CONTEXT);
  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "unanswered");
  assert.ok(recorded.length >= 1, "partial usage MUST be recorded even when stream fails");
  assert.equal(recorded[0].input_tokens, 150);
  assert.equal(recorded[0].output_tokens, 42);
  assert.equal(recorded[0].provider, "cloudflare-workers-ai");

  // Audit check: /api/editor/agent reserves agent_tasks, verifies session user, emits X-Orivelo-Project-Id, and releases slot
  const agentRoute = await readFile(new URL("../src/app/api/editor/agent/route.ts", import.meta.url), "utf8");
  assert.match(agentRoute, /runId:\s*z\.string\(\)\.uuid\(\)/);
  assert.match(agentRoute, /await reserve\(id,\s*input\.runId,\s*"agent"\)/);
  assert.match(agentRoute, /sessionData\.session\?\.user\?\.id !== id/);
  assert.match(agentRoute, /X-Orivelo-Project-Id/);
  assert.match(agentRoute, /await finishOnce\(/);

  // Audit check: DO has synchronous concurrency lock, purge conflict guard & no persisted JWT
  const doSrc = await readFile(new URL("../src/server/coding-agent-do.ts", import.meta.url), "utf8");
  assert.match(doSrc, /this\.activeTurn \|\| this\.startingTurn/);
  assert.match(doSrc, /Cannot purge namespace while a coding run is active/);
  assert.doesNotMatch(doSrc, /sql\.exec\([^)]*accessToken/);
});

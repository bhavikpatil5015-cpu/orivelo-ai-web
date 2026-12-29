import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

import {
  computeCheckpointSha256,
  constantTimeHexEqual,
  isValidSha256Hex,
  verifyCheckpointSha256,
} from "../src/lib/editor/crypto-integrity.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Cryptographic SHA-256 checkpoint integrity verification rejects tampering", async () => {
  const payload = { proposalId: "prop-1", files: ["src/a.js"] };
  const sha = await computeCheckpointSha256(1, ["step-1"], true, payload);
  assert.equal(isValidSha256Hex(sha), true);
  assert.equal(sha.length, 64);

  assert.equal(
    await verifyCheckpointSha256(sha, 1, ["step-1"], true, payload),
    true,
  );
  // Tampered payload fails verification
  assert.equal(
    await verifyCheckpointSha256(sha, 1, ["step-1"], true, { proposalId: "prop-2", files: ["src/a.js"] }),
    false,
  );
  // Tampered mutation flag fails verification
  assert.equal(
    await verifyCheckpointSha256(sha, 1, ["step-1"], false, payload),
    false,
  );
  // Constant-time comparison rejects wrong length & mismatched hex
  assert.equal(constantTimeHexEqual(sha, sha), true);
  assert.equal(constantTimeHexEqual(sha, "deadbeef"), false);
  assert.equal(isValidSha256Hex("not-a-sha256"), false);
});

test("Public /api/health hides internal Blood runtime metadata; /api/admin gates monitoring", () => {
  const healthSrc = readFileSync(path.join(ROOT, "src/app/api/health/route.ts"), "utf8");
  assert.equal(healthSrc.includes("bloodRuntime"), false);
  assert.equal(healthSrc.includes("getBloodRuntimeStatus"), false);
  assert.equal(healthSrc.includes("abiVersion"), false);
  assert.equal(healthSrc.includes("wasmBytes"), false);

  const adminSrc = readFileSync(path.join(ROOT, "src/app/api/admin/route.ts"), "utf8");
  assert.ok(adminSrc.includes("authorize(req)"));
  assert.ok(adminSrc.includes("getBloodRuntimeStatus"));
  assert.ok(adminSrc.includes("abiVersion"));

  const verifySrc = readFileSync(path.join(ROOT, "src/app/api/editor/verify/route.ts"), "utf8");
  assert.ok(verifySrc.includes("static-preflight-only"));
  assert.ok(verifySrc.includes("compilerExecuted: false"));

  const previewSrc = readFileSync(path.join(ROOT, "src/components/workspace/editor/preview-panel.tsx"), "utf8");
  assert.ok(previewSrc.includes("buildMultiFileRunnerDocument"));
});

test("PostgreSQL durable task_journal migration enforces RLS, SHA-256 constraint, atomic leases & fencing tokens", async () => {
  const db = new PGlite();
  try {
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema auth;
      create schema storage;
      create table auth.users(id uuid primary key);
      insert into auth.users values('${userA}'),('${userB}');
      create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.uid', true), '')::uuid$$;
      grant usage on schema auth to authenticated;
      create table storage.buckets(id text,name text,public boolean,file_size_limit int,allowed_mime_types text[]);
      create table storage.objects(bucket_id text,name text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to authenticated;
      grant select on storage.objects to authenticated;
      insert into storage.objects values('forge-private','${userA}/file');
    `);

    const migDir = path.join(ROOT, "supabase/migrations");
    for (const file of readdirSync(migDir).sort()) {
      await db.exec(readFileSync(path.join(migDir, file), "utf8"));
    }

    const validSha = await computeCheckpointSha256(0, [], false, { ok: true });
    const updatedSha = await computeCheckpointSha256(1, ["s1"], true, { ok: true });

    // Rejects non-SHA-256 (e.g. 8-char FNV-1a) at DB level!
    await assert.rejects(
      db.query(
        `insert into public.task_journal (user_id, project_id, kind, checkpoint_sha256) values ($1, 'p1', 'multi_file_patch', 'deadbeef')`,
        [userA],
      ),
    );

    // Insert expired task for User A
    const ins = await db.query(
      `insert into public.task_journal (user_id, project_id, kind, status, attempt, max_attempts, lease_owner, lease_expires_at, checkpoint_sha256, checkpoint_json)
       values ($1, 'p1', 'multi_file_patch', 'running', 1, 3, 'dead-worker', now() - interval '2 minutes', $2, '{"ok":true}'::jsonb)
       returning id, fencing_token`,
      [userA, validSha],
    );
    const taskId = ins.rows[0].id;
    const oldToken = Number(ins.rows[0].fencing_token);

    // RLS isolates User B completely from User A's rows
    await db.exec(`set role authenticated; select set_config('test.uid', '${userB}', false);`);
    const bRows = await db.query(`select id from public.task_journal`);
    assert.equal(bRows.rows.length, 0, "User B must not see User A tasks");

    // User A sees own row
    await db.exec(`select set_config('test.uid', '${userA}', false);`);
    const aRows = await db.query(`select id from public.task_journal`);
    assert.equal(aRows.rows.length, 1);

    // Switch back to service_role to exercise atomic recovery RPCs
    await db.exec(`reset role;`);

    // Claim & recover expired lease -> fencing_token increments
    const claimed = await db.query(
      `select * from public.task_claim_or_recover($1, 'p1', 'recovery-worker-2', 45, 5)`,
      [userA],
    );
    assert.equal(claimed.rows.length, 1);
    assert.equal(claimed.rows[0].status, "recovering");
    const newToken = Number(claimed.rows[0].fencing_token);
    assert.equal(newToken, oldToken + 1);

    // Stale fencing token write is REJECTED
    const staleWrite = await db.query(
      `select public.task_save_checkpoint($1, $2, $3, 1, ARRAY['s1'], true, $4, '{"ok":true}'::jsonb) as ok`,
      [userA, taskId, oldToken, updatedSha],
    );
    assert.equal(staleWrite.rows[0].ok, false);

    // Current fencing token write SUCCEEDS
    const freshWrite = await db.query(
      `select public.task_save_checkpoint($1, $2, $3, 1, ARRAY['s1'], true, $4, '{"ok":true}'::jsonb) as ok`,
      [userA, taskId, newToken, updatedSha],
    );
    assert.equal(freshWrite.rows[0].ok, true);

    // User B cannot finish User A's task
    const crossFinish = await db.query(
      `select public.task_finish($1, $2, $3, 'completed', null) as ok`,
      [userB, taskId, newToken],
    );
    assert.equal(crossFinish.rows[0].ok, false);

    // Valid owner finish releases lease
    const okFinish = await db.query(
      `select public.task_finish($1, $2, $3, 'completed', null) as ok`,
      [userA, taskId, newToken],
    );
    assert.equal(okFinish.rows[0].ok, true);
    const finalRow = await db.query(`select status, lease_owner from public.task_journal where id = $1`, [taskId]);
    assert.equal(finalRow.rows[0].status, "completed");
    assert.equal(finalRow.rows[0].lease_owner, null);
  } finally {
    await db.close();
  }
});

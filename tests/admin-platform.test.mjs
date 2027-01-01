import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  ADMIN_ROLE_RANK,
  hasAdminPermission,
  isPrivilegedRole,
  formatInr,
} from "../src/lib/admin.ts";
import {
  computeAuditEntryHash,
  sanitizeAuditMetadata,
  verifyAuditChain,
} from "../src/server/admin/audit.ts";
import {
  analyzeIncidentRootCause,
  buildSanitizedIncidentExport,
  computeIncidentFingerprint,
  scrubDiagnosticText,
} from "../src/server/admin/telemetry.ts";
import {
  DEFAULT_BUDGET_CONFIG,
  isPaidInferencePermitted,
} from "../src/server/admin/budget.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const ADMIN_ID = "99999999-9999-4999-8999-999999999999";

async function createSeededDb() {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists storage;
    create table if not exists auth.users (
      id uuid primary key,
      email text,
      created_at timestamptz default now()
    );
    create table if not exists public.profiles (
      user_id uuid primary key references auth.users(id) on delete cascade,
      name text not null default '',
      revision bigint not null default 0,
      imported boolean not null default false,
      active_at timestamptz not null default now()
    );
    create table if not exists public.agent_tasks (
      user_id uuid references auth.users(id) on delete cascade,
      id uuid not null,
      kind text not null,
      status text not null default 'running',
      created_at timestamptz not null default now(),
      finished_at timestamptz,
      primary key (user_id, id)
    );
    create table if not exists public.usage_records (
      user_id uuid,
      task_id uuid,
      step int,
      input_tokens integer,
      output_tokens integer,
      provider text,
      model_id text,
      created_at timestamptz not null default now(),
      primary key (user_id, task_id, step)
    );
    create table if not exists public.usage_limits (
      singleton boolean primary key default true,
      daily integer not null,
      concurrent integer not null
    );
    insert into public.usage_limits (singleton, daily, concurrent) values (true, 200, 2);
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
    end $$;
    insert into auth.users (id, email) values
      ('${USER_A}', 'usera@example.com'),
      ('${USER_B}', 'userb@example.com'),
      ('${ADMIN_ID}', 'admin@example.com');
    insert into public.profiles (user_id, name) values
      ('${USER_A}', 'User A'),
      ('${USER_B}', 'User B'),
      ('${ADMIN_ID}', 'Admin');
  `);

  const migrationSql = fs.readFileSync(
    "supabase/migrations/20270101000000_admin_platform.sql",
    "utf8",
  );
  await db.exec(migrationSql);
  // Idempotency check: running migration twice must succeed cleanly.
  await db.exec(migrationSql);
  return db;
}

test("RBAC matrix enforces strict least privilege and prevents escalation", () => {
  assert.ok(ADMIN_ROLE_RANK.super_admin > ADMIN_ROLE_RANK.admin);
  assert.ok(ADMIN_ROLE_RANK.admin > ADMIN_ROLE_RANK.developer);
  assert.ok(ADMIN_ROLE_RANK.developer > ADMIN_ROLE_RANK.support);

  assert.equal(isPrivilegedRole("super_admin"), true);
  assert.equal(isPrivilegedRole("admin"), true);
  assert.equal(isPrivilegedRole("developer"), false);
  assert.equal(isPrivilegedRole("support"), false);

  // Only super_admin can manage roles or authorize paid inference.
  assert.equal(hasAdminPermission("super_admin", "roles:manage"), true);
  assert.equal(hasAdminPermission("admin", "roles:manage"), false);
  assert.equal(hasAdminPermission("developer", "roles:manage"), false);
  assert.equal(hasAdminPermission("support", "roles:manage"), false);

  assert.equal(hasAdminPermission("super_admin", "paid_inference:manage"), true);
  assert.equal(hasAdminPermission("admin", "paid_inference:manage"), false);

  // Support cannot suspend users, toggle kill switch, or edit billing/settings.
  assert.equal(hasAdminPermission("support", "users:read"), true);
  assert.equal(hasAdminPermission("support", "users:suspend"), false);
  assert.equal(hasAdminPermission("support", "kill_switch:toggle"), false);
  assert.equal(hasAdminPermission("support", "billing:write"), false);
  assert.equal(hasAdminPermission("support", "settings:write"), false);

  // Developer can read/write incidents but cannot manage users or billing.
  assert.equal(hasAdminPermission("developer", "incidents:write"), true);
  assert.equal(hasAdminPermission("developer", "users:suspend"), false);
  assert.equal(hasAdminPermission("developer", "billing:write"), false);
});

test("paid inference stays disabled by default and kill switch always overrides", () => {
  assert.equal(DEFAULT_BUDGET_CONFIG.paidInferenceEnabled, false);
  assert.equal(isPaidInferencePermitted(DEFAULT_BUDGET_CONFIG), false);
  assert.equal(
    isPaidInferencePermitted({
      ...DEFAULT_BUDGET_CONFIG,
      paidInferenceEnabled: true,
      emergencyKillSwitch: true,
    }),
    false,
  );
  assert.equal(
    isPaidInferencePermitted({
      ...DEFAULT_BUDGET_CONFIG,
      paidInferenceEnabled: true,
      emergencyKillSwitch: false,
    }),
    true,
  );
  assert.match(formatInr(1250.5), /1,250\.50/);
});

test("secret & PII redaction scrubs keys, tokens, JWTs, passwords, and emails", () => {
  const dirty =
    "Error calling https://x.test?api_key=SECRET123 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.sigsk sk-live1234567890 password=myPassword! user@orivelo.in";
  const cleaned = scrubDiagnosticText(dirty, 500);
  assert.doesNotMatch(cleaned, /SECRET123/);
  assert.doesNotMatch(cleaned, /sk-live1234567890/);
  assert.doesNotMatch(cleaned, /myPassword!/);
  assert.doesNotMatch(cleaned, /user@orivelo\.in/);

  const meta = sanitizeAuditMetadata({
    dailyLimit: 200,
    apiKey: "super-secret-value",
    nested: { accessToken: "tok_abc", ok: true },
  });
  assert.deepEqual(meta, {
    dailyLimit: 200,
    apiKey: "[REDACTED]",
    nested: { accessToken: "[REDACTED]", ok: true },
  });

  const exported = buildSanitizedIncidentExport({
    id: "inc-1",
    fingerprint: "abc",
    title: "Failed with sk-1234567890abcdef",
    severity: "high",
    category: "ai",
    status: "open",
    error_message: "Token leak test user@example.com password=hunter2",
    stack_trace: "at fn (x.ts:1) Bearer secret_tok_999999",
  });
  assert.equal(exported.sanitized, true);
  assert.doesNotMatch(exported.title, /sk-1234567890/);
  assert.doesNotMatch(exported.errorMessage, /hunter2/);
  assert.doesNotMatch(exported.errorMessage, /user@example\.com/);
  assert.doesNotMatch(String(exported.stackTrace), /secret_tok_999999/);
});

test("root cause analysis produces actionable guidance & incident fingerprinting normalizes IDs", async () => {
  const rcaQuota = analyzeIncidentRootCause({
    category: "ai",
    errorCode: "4006",
    errorMessage: "Daily free allocation of 10,000 neurons exhausted",
  });
  assert.match(rcaQuota.analysis, /Workers AI free-tier/i);

  const rcaMigration = analyzeIncidentRootCause({
    category: "database",
    errorCode: "PGRST205",
    errorMessage: "relation admin_roles does not exist",
  });
  assert.match(rcaMigration.suggestedFix, /migrations/i);

  const fp1 = await computeIncidentFingerprint({
    category: "api",
    errorCode: "500",
    component: "/api/run",
    errorMessage: "Timeout for 11111111-1111-4111-8111-111111111111 at 2027-01-01T10:00:00Z after 45000 ms",
  });
  const fp2 = await computeIncidentFingerprint({
    category: "api",
    errorCode: "500",
    component: "/api/run",
    errorMessage: "Timeout for 22222222-2222-4222-8222-222222222222 at 2027-01-01T12:30:00Z after 46100 ms",
  });
  assert.equal(fp1, fp2);
});

test("audit log hash-chain verification catches tampering", async () => {
  const h1 = await computeAuditEntryHash({
    prevHash: "GENESIS",
    actorId: ADMIN_ID,
    actorRole: "super_admin",
    action: "limits.update",
    targetType: "usage_limits",
    targetId: "singleton",
    severity: "warn",
    reason: "Initial change",
    metadata: { daily: 200 },
    requestId: "req-1",
  });
  const h2 = await computeAuditEntryHash({
    prevHash: h1,
    actorId: ADMIN_ID,
    actorRole: "super_admin",
    action: "billing.kill_switch_activated",
    targetType: "budget_config",
    targetId: "singleton",
    severity: "critical",
    reason: "Safety drill",
    metadata: {},
    requestId: "req-2",
  });

  const validChain = [
    {
      id: "e1",
      actor_id: ADMIN_ID,
      actor_role: "super_admin",
      action: "limits.update",
      target_type: "usage_limits",
      target_id: "singleton",
      severity: "warn",
      reason: "Initial change",
      metadata_json: { daily: 200 },
      request_id: "req-1",
      prev_hash: "GENESIS",
      entry_hash: h1,
      created_at: "2027-01-01T00:00:00Z",
    },
    {
      id: "e2",
      actor_id: ADMIN_ID,
      actor_role: "super_admin",
      action: "billing.kill_switch_activated",
      target_type: "budget_config",
      target_id: "singleton",
      severity: "critical",
      reason: "Safety drill",
      metadata_json: {},
      request_id: "req-2",
      prev_hash: h1,
      entry_hash: h2,
      created_at: "2027-01-01T00:01:00Z",
    },
  ];
  assert.deepEqual(await verifyAuditChain(validChain), {
    intact: true,
    checked: 2,
    brokenAtId: null,
  });

  const tampered = [
    validChain[0],
    { ...validChain[1], reason: "Altered reason" },
  ];
  const res = await verifyAuditChain(tampered);
  assert.equal(res.intact, false);
  assert.equal(res.brokenAtId, "e2");
});

test("Postgres migration enforces append-only audit logs, atomic INR budgets, incident grouping & real metrics", async () => {
  const db = await createSeededDb();

  // 1. All admin tables must have RLS enabled.
  const rlsRows = await db.query(`
    select tablename, rowsecurity from pg_tables
    where schemaname = 'public' and tablename like 'admin_%'
    order by tablename;
  `);
  assert.ok(rlsRows.rows.length >= 12);
  for (const row of rlsRows.rows) {
    assert.equal(row.rowsecurity, true, `RLS must be enabled on ${row.tablename}`);
  }

  // 2. Tamper-resistant audit logs forbid UPDATE and DELETE.
  const dummyHash = "a".repeat(64);
  await db.query(
    `insert into public.admin_audit_logs (actor_id, actor_role, action, target_type, entry_hash)
     values ($1, 'super_admin', 'test.action', 'system', $2)`,
    [ADMIN_ID, dummyHash],
  );
  await assert.rejects(
    db.query(`update public.admin_audit_logs set action = 'tampered'`),
    /append-only/i,
  );
  await assert.rejects(
    db.query(`delete from public.admin_audit_logs`),
    /append-only/i,
  );

  // 3. Atomic INR budget enforcement: paid disabled by default.
  const deniedDefault = await db.query(
    `select public.admin_reserve_budget_inr('idem-key-0001', $1, 'r1', 'prov', 'model', 10.0) as res`,
    [USER_A],
  );
  assert.equal(deniedDefault.rows[0].res.ok, false);
  assert.equal(deniedDefault.rows[0].res.reason, "paid_inference_disabled");

  // Authorize paid with ₹100 monthly limit & ₹50 daily limit.
  await db.query(`
    update public.admin_budget_config
    set paid_inference_enabled = true, daily_limit_inr = 50, weekly_limit_inr = 100, monthly_limit_inr = 100
    where singleton = true
  `);

  const okRes = await db.query(
    `select public.admin_reserve_budget_inr('idem-key-0001', $1, 'r1', 'prov', 'model', 35.0, 100, 200, 'estimated') as res`,
    [USER_A],
  );
  assert.equal(okRes.rows[0].res.ok, true);
  const ledgerId = okRes.rows[0].res.id;

  // Duplicate idempotency key returns duplicate=true without double reserving.
  const dupRes = await db.query(
    `select public.admin_reserve_budget_inr('idem-key-0001', $1, 'r1', 'prov', 'model', 35.0) as res`,
    [USER_A],
  );
  assert.equal(dupRes.rows[0].res.ok, true);
  assert.equal(dupRes.rows[0].res.duplicate, true);

  // Next ₹20 call exceeds ₹50 daily cap atomically.
  const overRes = await db.query(
    `select public.admin_reserve_budget_inr('idem-key-0002', $1, 'r2', 'prov', 'model', 20.0) as res`,
    [USER_A],
  );
  assert.equal(overRes.rows[0].res.ok, false);
  assert.equal(overRes.rows[0].res.reason, "daily_limit_exceeded");

  // Settle first entry to confirmed ₹30.
  const settled = await db.query(
    `select public.admin_settle_budget_inr($1, 'confirmed', 30.0, 100, 180, 'provider') as res`,
    [ledgerId],
  );
  assert.equal(settled.rows[0].res.ok, true);
  assert.equal(settled.rows[0].res.state, "confirmed");

  // Emergency kill switch blocks immediately.
  await db.query(`update public.admin_budget_config set emergency_kill_switch = true where singleton = true`);
  const killed = await db.query(
    `select public.admin_reserve_budget_inr('idem-key-0003', $1, 'r3', 'prov', 'model', 5.0) as res`,
    [USER_A],
  );
  assert.equal(killed.rows[0].res.ok, false);
  assert.equal(killed.rows[0].res.reason, "kill_switch_active");

  // 4. Incident grouping & auto-reopen on recurrence.
  const inc1 = await db.query(
    `select public.admin_record_incident('fp-12345678', 'AI Timeout', 'medium', 'ai', '504', 'Upstream timeout', null, 'api/run', '0.1.0', 'abc1234', 'req-1', '[]'::jsonb, 'analysis', 'fix') as res`,
  );
  assert.equal(inc1.rows[0].res.occurrences, 1);
  assert.equal(inc1.rows[0].res.status, "open");

  await db.query(`update public.admin_incidents set status = 'resolved', resolved_at = now() where fingerprint = 'fp-12345678'`);
  const inc2 = await db.query(
    `select public.admin_record_incident('fp-12345678', 'AI Timeout', 'high', 'ai', '504', 'Upstream timeout', null, 'api/run', '0.1.0', 'abc1234', 'req-2', '[]'::jsonb, null, null) as res`,
  );
  assert.equal(inc2.rows[0].res.occurrences, 2);
  assert.equal(inc2.rows[0].res.status, "reopened");

  // 5. Real aggregation metrics reflect exact inserted rows.
  const task1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const task2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await db.query(
    `insert into public.agent_tasks (user_id, id, kind, status) values ($1, $3, 'assistant', 'done'), ($2, $4, 'agent', 'failed')`,
    [USER_A, USER_B, task1, task2],
  );
  await db.query(
    `insert into public.usage_records (user_id, task_id, step, input_tokens, output_tokens, provider, model_id)
     values ($1, $2, 0, 120, 340, 'cloudflare-workers-ai', '@cf/qwen/qwen3.8-27b')`,
    [USER_A, task1],
  );

  const overview = await db.query(`select public.admin_overview_metrics() as res`);
  const ov = overview.rows[0].res;
  assert.equal(ov.profilesTotal, 3);
  assert.equal(ov.active24h, 2);
  assert.equal(ov.requests.day, 2);
  assert.equal(ov.requests.done, 1);
  assert.equal(ov.requests.failed, 1);
  assert.equal(ov.tokens.total, 460);
  assert.equal(Number(ov.spendInr.monthConfirmed), 30);
  assert.equal(ov.incidents.open, 1);

  const breakdown = await db.query(`select public.admin_usage_breakdown(30) as res`);
  const bd = breakdown.rows[0].res;
  assert.equal(bd.byProvider[0].provider, "cloudflare-workers-ai");
  assert.equal(Number(bd.byProvider[0].calls), 1);
  assert.equal(Number(bd.byModel[0].inputTokens), 120);
  assert.equal(Number(bd.ledger.confirmedInr), 30);
});

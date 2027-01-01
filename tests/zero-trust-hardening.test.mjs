import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  verifyAuditChain,
  writeMandatoryAuditLog,
} from "../src/server/admin/audit.ts";
import { inspectMfaStatus } from "../src/server/admin/rbac.ts";
import {
  body,
  checkDistributedRateLimit,
  getClientIp,
  resetRateLimitsForTests,
  sameOrigin,
} from "../src/server/security.ts";
import {
  ProviderUnavailable,
  VelonaAdapter,
  parseVelonaCatalog,
  velonaConfig,
} from "../src/server/velona-adapter.ts";
import { z } from "zod";

const USER_A = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "99999999-9999-4999-8999-999999999999";
const SESSION_FRESH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_OLD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function createHardenedDb() {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists storage;
    create table if not exists auth.users (
      id uuid primary key,
      email text,
      created_at timestamptz default now()
    );
    create table if not exists auth.sessions (
      id uuid primary key,
      user_id uuid not null references auth.users(id) on delete cascade,
      created_at timestamptz not null default now(),
      not_after timestamptz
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
      ('${ADMIN_ID}', 'admin@example.com');
    insert into auth.sessions (id, user_id, created_at) values
      ('${SESSION_FRESH}', '${ADMIN_ID}', now() - interval '2 minutes'),
      ('${SESSION_OLD}', '${ADMIN_ID}', now() - interval '30 minutes');
    insert into public.profiles (user_id, name) values
      ('${USER_A}', 'User A'),
      ('${ADMIN_ID}', 'Admin');
  `);

  const baseSql = fs.readFileSync(
    "supabase/migrations/20270101000000_admin_platform.sql",
    "utf8",
  );
  const hardeningSql = fs.readFileSync(
    "supabase/migrations/20270102000000_zero_trust_hardening.sql",
    "utf8",
  );
  await db.exec(baseSql);
  await db.exec(hardeningSql);
  // Idempotency: running hardening migration twice must succeed cleanly.
  await db.exec(hardeningSql);
  return db;
}

test("PostgreSQL hardening: atomic audit chain, fork prevention, immutability, grants & verify RPC", async () => {
  const db = await createHardenedDb();
  try {
    // Append three chained entries atomically.
    const r1 = (
      await db.query(
        `select public.admin_append_audit_log($1, 'super_admin', 'test.one', 'system', 's1', 'info', 'first', '{"k":1}'::jsonb, 'req-1') as r`,
        [ADMIN_ID],
      )
    ).rows[0].r;
    const r2 = (
      await db.query(
        `select public.admin_append_audit_log($1, 'super_admin', 'test.two', 'system', 's2', 'warn', 'second', '{"k":2}'::jsonb, 'req-2') as r`,
        [ADMIN_ID],
      )
    ).rows[0].r;
    const r3 = (
      await db.query(
        `select public.admin_append_audit_log($1, 'super_admin', 'test.three', 'system', 's3', 'critical', 'third', '{"k":3}'::jsonb, 'req-3') as r`,
        [ADMIN_ID],
      )
    ).rows[0].r;

    assert.equal(r1.prev_hash, "GENESIS");
    assert.equal(r2.prev_hash, r1.entry_hash);
    assert.equal(r3.prev_hash, r2.entry_hash);
    assert.equal(r1.chain_version, 2);

    // Unique index on prev_hash mathematically prevents any chain fork.
    await assert.rejects(
      db.query(
        `insert into public.admin_audit_logs (actor_id, actor_role, action, target_type, prev_hash, entry_hash, chain_version)
         values ($1, 'super_admin', 'fork.attempt', 'system', $2, $3, 2)`,
        [ADMIN_ID, r1.entry_hash, "f".repeat(64)],
      ),
      /unique|duplicate/i,
    );

    // TRUNCATE, UPDATE, and DELETE must all be blocked.
    await assert.rejects(db.query(`update public.admin_audit_logs set action = 'x'`), /append-only/i);
    await assert.rejects(db.query(`delete from public.admin_audit_logs`), /append-only/i);
    await assert.rejects(db.query(`truncate table public.admin_audit_logs`), /append-only/i);

    // service_role must only hold SELECT and INSERT (no UPDATE/DELETE/TRUNCATE) on admin_audit_logs.
    const privs = (
      await db.query(`
        select
          has_table_privilege('service_role', 'public.admin_audit_logs', 'SELECT') as sr_sel,
          has_table_privilege('service_role', 'public.admin_audit_logs', 'INSERT') as sr_ins,
          has_table_privilege('service_role', 'public.admin_audit_logs', 'UPDATE') as sr_upd,
          has_table_privilege('service_role', 'public.admin_audit_logs', 'DELETE') as sr_del,
          has_table_privilege('service_role', 'public.admin_audit_logs', 'TRUNCATE') as sr_trunc,
          has_table_privilege('anon', 'public.admin_audit_logs', 'SELECT') as anon_sel,
          has_table_privilege('authenticated', 'public.admin_audit_logs', 'SELECT') as auth_sel
      `)
    ).rows[0];
    assert.deepEqual(privs, {
      sr_sel: true,
      sr_ins: true,
      sr_upd: false,
      sr_del: false,
      sr_trunc: false,
      anon_sel: false,
      auth_sel: false,
    });

    // SQL-side verifier confirms chain intact.
    const verified = (await db.query(`select public.admin_verify_audit_chain(100) as v`)).rows[0].v;
    assert.deepEqual(verified, { intact: true, checked: 3, brokenAtId: null });

    // RPC privileges: anon & authenticated denied; service_role allowed.
    for (const sig of [
      "public.admin_append_audit_log(uuid,text,text,text,text,text,text,jsonb,text)",
      "public.admin_verify_audit_chain(integer)",
      "public.admin_reserve_budget_inr(text,uuid,text,text,text,numeric,integer,integer,text)",
      "public.admin_recent_session(uuid,uuid,integer)",
    ]) {
      const g = (
        await db.query(
          `select
            has_function_privilege('anon', $1, 'EXECUTE') as anon,
            has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
            has_function_privilege('service_role', $1, 'EXECUTE') as sr`,
          [sig],
        )
      ).rows[0];
      assert.deepEqual(g, { anon: false, auth: false, sr: true }, `Bad grants on ${sig}`);
    }
  } finally {
    await db.close();
  }
});

test("PostgreSQL hardening: DB-enforced MFA, recent session RPC, and provider/model budget gates", async () => {
  const db = await createHardenedDb();
  try {
    // DB triggers prevent disabling MFA for privileged roles or platform settings.
    await assert.rejects(
      db.query(`update public.admin_platform_settings set mfa_enforced = false where singleton = true`),
      /MFA enforcement cannot be disabled/i,
    );
    await assert.rejects(
      db.query(
        `insert into public.admin_roles (user_id, role, mfa_required) values ($1, 'super_admin', false)`,
        [ADMIN_ID],
      ),
      /MFA is mandatory/i,
    );
    await assert.rejects(
      db.query(
        `insert into public.admin_roles (user_id, role, mfa_required) values ($1, 'admin', false)`,
        [USER_A],
      ),
      /MFA is mandatory/i,
    );

    // Recent session verification RPC enforces freshness and ownership.
    const freshOk = (
      await db.query(`select public.admin_recent_session($1, $2, 900) as ok`, [ADMIN_ID, SESSION_FRESH])
    ).rows[0].ok;
    const oldDenied = (
      await db.query(`select public.admin_recent_session($1, $2, 900) as ok`, [ADMIN_ID, SESSION_OLD])
    ).rows[0].ok;
    const wrongUser = (
      await db.query(`select public.admin_recent_session($1, $2, 900) as ok`, [USER_A, SESSION_FRESH])
    ).rows[0].ok;
    assert.equal(freshOk, true);
    assert.equal(oldDenied, false);
    assert.equal(wrongUser, false);

    // Budget RPC rejects invalid amounts & missing monthly limit & disabled provider/model.
    await db.query(`update public.admin_budget_config set paid_inference_enabled = true, monthly_limit_inr = 0 where singleton = true`);
    const noCap = (
      await db.query(`select public.admin_reserve_budget_inr('idem-no-cap', $1, 'r1', 'velona', 'velona:m1', 5.0) as res`, [USER_A])
    ).rows[0].res;
    assert.equal(noCap.ok, false);
    assert.equal(noCap.reason, "monthly_limit_not_configured");

    await db.query(`update public.admin_budget_config set monthly_limit_inr = 500 where singleton = true`);
    const negAmt = (
      await db.query(`select public.admin_reserve_budget_inr('idem-neg', $1, 'r1', 'velona', 'velona:m1', -5.0) as res`, [USER_A])
    ).rows[0].res;
    assert.equal(negAmt.ok, false);
    assert.equal(negAmt.reason, "invalid_amount");

    await db.query(
      `insert into public.admin_provider_registry (id, label, enabled, routing_policy) values ('velona', 'Velona', false, 'disabled')`,
    );
    const provOff = (
      await db.query(`select public.admin_reserve_budget_inr('idem-prov-off', $1, 'r1', 'velona', 'velona:m1', 5.0) as res`, [USER_A])
    ).rows[0].res;
    assert.equal(provOff.ok, false);
    assert.equal(provOff.reason, "provider_disabled");

    await db.query(`update public.admin_provider_registry set enabled = true, routing_policy = 'auto' where id = 'velona'`);
    await db.query(
      `insert into public.admin_models (id, provider_id, label, enabled, status) values ('velona:m1', 'velona', 'M1', false, 'disabled')`,
    );
    const modelOff = (
      await db.query(`select public.admin_reserve_budget_inr('idem-mod-off', $1, 'r1', 'velona', 'velona:m1', 5.0) as res`, [USER_A])
    ).rows[0].res;
    assert.equal(modelOff.ok, false);
    assert.equal(modelOff.reason, "model_disabled");

    // Atomic single-transaction budget config update + chained audit row.
    const atomicGrants = (
      await db.query(
        `select
          has_function_privilege('anon', 'public.admin_update_budget_config_audited(uuid,text,text,text,text,text,jsonb)', 'EXECUTE') as anon,
          has_function_privilege('authenticated', 'public.admin_update_budget_config_audited(uuid,text,text,text,text,text,jsonb)', 'EXECUTE') as auth,
          has_function_privilege('service_role', 'public.admin_update_budget_config_audited(uuid,text,text,text,text,text,jsonb)', 'EXECUTE') as sr`,
      )
    ).rows[0];
    assert.deepEqual(atomicGrants, { anon: false, auth: false, sr: true });

    const beforeCount = Number((await db.query(`select count(*) as c from public.admin_audit_logs`)).rows[0].c);
    const killOut = (
      await db.query(
        `select public.admin_update_budget_config_audited($1, 'super_admin', 'req-kill', 'billing.kill_switch_activated', 'critical', 'Drill', '{"emergency_kill_switch":true}'::jsonb) as r`,
        [ADMIN_ID],
      )
    ).rows[0].r;
    assert.equal(killOut.config.emergency_kill_switch, true);
    assert.equal(killOut.config.paid_inference_enabled, false);
    assert.equal(killOut.audit.chain_version, 2);
    assert.equal(
      Number((await db.query(`select count(*) as c from public.admin_audit_logs`)).rows[0].c),
      beforeCount + 1,
    );

    // Invalid transition (enable paid while kill switch active) rolls back BOTH config and audit row.
    await assert.rejects(
      db.query(
        `select public.admin_update_budget_config_audited($1, 'super_admin', 'req-bad', 'billing.paid_enabled', 'critical', 'Should fail', '{"paid_inference_enabled":true}'::jsonb)`,
        [ADMIN_ID],
      ),
      /kill switch/i,
    );
    assert.equal(
      Number((await db.query(`select count(*) as c from public.admin_audit_logs`)).rows[0].c),
      beforeCount + 1,
    );
    const verifiedAfter = (await db.query(`select public.admin_verify_audit_chain(100) as v`)).rows[0].v;
    assert.equal(verifiedAfter.intact, true);
  } finally {
    await db.close();
  }
});

test("writeMandatoryAuditLog fails closed when backend is unconfigured", async () => {
  const prev = process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SECRET_KEY;
  try {
    await assert.rejects(
      writeMandatoryAuditLog({
        actorId: ADMIN_ID,
        actorRole: "super_admin",
        action: "test.action",
        targetType: "system",
      }),
      (err) => err.status === 503 && err.code === "audit_unavailable",
    );
  } finally {
    if (prev !== undefined) process.env.SUPABASE_SECRET_KEY = prev;
  }
});

test("verifyAuditChain rejects entries not anchored to GENESIS", async () => {
  const res = await verifyAuditChain([
    {
      id: "e1",
      actor_id: ADMIN_ID,
      actor_role: "super_admin",
      action: "a",
      target_type: "t",
      target_id: null,
      severity: "info",
      reason: null,
      metadata_json: {},
      request_id: null,
      prev_hash: "not-genesis",
      entry_hash: "a".repeat(64),
      created_at: "2027-01-01T00:00:00Z",
    },
  ]);
  assert.equal(res.intact, false);
  assert.equal(res.brokenAtId, "e1");
});

test("inspectMfaStatus ignores ORIVELO_ADMIN_MFA_ENFORCE=0 in production", async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevMfa = process.env.ORIVELO_ADMIN_MFA_ENFORCE;
  process.env.NODE_ENV = "production";
  process.env.ORIVELO_ADMIN_MFA_ENFORCE = "0";
  try {
    const fakeClient = {
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: "aal1" }, error: null }),
          listFactors: async () => ({ data: { totp: [{ status: "verified" }] }, error: null }),
        },
      },
    };
    const mfa = await inspectMfaStatus(fakeClient, "super_admin", false, false);
    assert.equal(mfa.enforced, true);
    assert.equal(mfa.requiredForRole, true);
    assert.equal(mfa.needsVerification, true);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevMfa === undefined) delete process.env.ORIVELO_ADMIN_MFA_ENFORCE;
    else process.env.ORIVELO_ADMIN_MFA_ENFORCE = prevMfa;
  }
});

test("checkDistributedRateLimit failClosed throws 503 on RPC failure", async () => {
  resetRateLimitsForTests();
  await assert.rejects(
    checkDistributedRateLimit("auth:login", "1.2.3.4", 5, 60, {
      failClosed: true,
      rpc: async () => ({ data: null, error: { code: "08006", message: "connection failure" } }),
    }),
    (err) => err.status === 503 && err.code === "rate_limit_unavailable",
  );
  resetRateLimitsForTests();
});

test("sameOrigin isolates admin subdomain to admin/auth routes and blocks cross-site", () => {
  const prevAdminHost = process.env.ORIVELO_ADMIN_HOST;
  process.env.ORIVELO_ADMIN_HOST = "admin.orivelo.test";
  try {
    sameOrigin(
      new Request("https://admin.orivelo.test/api/admin/billing", {
        method: "POST",
        headers: { origin: "https://admin.orivelo.test" },
      }),
      "https://orivelo.test",
    );
    assert.throws(() =>
      sameOrigin(
        new Request("https://admin.orivelo.test/api/workspace", {
          method: "PUT",
          headers: { origin: "https://admin.orivelo.test" },
        }),
        "https://orivelo.test",
      ),
    );
    assert.throws(() =>
      sameOrigin(
        new Request("https://orivelo.test/api/admin/billing", {
          method: "POST",
          headers: {
            origin: "https://orivelo.test",
            "sec-fetch-site": "cross-site",
          },
        }),
        "https://orivelo.test",
      ),
    );
  } finally {
    if (prevAdminHost === undefined) delete process.env.ORIVELO_ADMIN_HOST;
    else process.env.ORIVELO_ADMIN_HOST = prevAdminHost;
  }
});

test("body() rejects prototype pollution payloads and getClientIp() rejects non-IP spoofing", async () => {
  const req = new Request("https://orivelo.test/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"ok":true,"__proto__":{"polluted":true}}',
  });
  await assert.rejects(
    body(req, z.object({ ok: z.boolean() })),
    (err) => err.status === 400,
  );
  const spoofReq = new Request("https://orivelo.test/api/test", {
    headers: { "cf-connecting-ip": "not-an-ip;drop table", "x-forwarded-for": "evil" },
  });
  assert.equal(getClientIp(spoofReq), "unknown");
  const validReq = new Request("https://orivelo.test/api/test", {
    headers: { "cf-connecting-ip": "203.0.113.10" },
  });
  assert.equal(getClientIp(validReq), "203.0.113.10");
});

test("VelonaAdapter settlement lifecycle: release on 401, confirm on usage, retain on 500", async () => {
  const cfg = velonaConfig({
    ORIVELO_VELONA_ENABLED: "1",
    VELONA_API_KEY: "test-key",
    ORIVELO_VELONA_DAILY_BUDGET_PAISE: "1000",
    ORIVELO_VELONA_KEY_CAP_PAISE: "1000",
    ORIVELO_VELONA_INR_PER_USD_CEILING: "100",
  });
  const model = parseVelonaCatalog(
    {
      data: {
        models: [
          {
            id: "test/m",
            name: "M",
            type: "text",
            context_window: 32000,
            pricing: { price_unit: "1m_tokens", input_per_1m_usd: 1, output_per_1m_usd: 2 },
            capabilities: ["text", "streaming"],
          },
        ],
      },
    },
    100,
  )[0];
  const msgs = [{ role: "user", content: "hi" }];
  const signal = new AbortController().signal;
  const events = [];

  const a401 = new VelonaAdapter(
    cfg,
    async () => ({ ok: true, ledgerId: "led-401" }),
    async () => new Response("nope", { status: 401 }),
    async (s) => {
      events.push(s);
      return true;
    },
  );
  await assert.rejects(a401.complete(model, msgs, signal, () => {}), ProviderUnavailable);
  assert.equal(events.at(-1).nextState, "released");
  assert.equal(events.at(-1).ledgerId, "led-401");

  const a500 = new VelonaAdapter(
    cfg,
    async () => ({ ok: true, ledgerId: "led-500" }),
    async () => new Response("boom", { status: 500 }),
    async (s) => {
      events.push(s);
      return true;
    },
  );
  const countBefore500 = events.length;
  await assert.rejects(a500.complete(model, msgs, signal, () => {}), /no automatic paid retry/);
  assert.equal(events.length, countBefore500, "Ambiguous 500 must retain reservation");

  const aOk = new VelonaAdapter(
    cfg,
    async () => ({ ok: true, ledgerId: "led-ok" }),
    async () =>
      new Response(
        [
          'data: {"choices":[{"delta":{"content":"ok"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}',
          "data: [DONE]",
        ].join("\n\n") + "\n\n",
      ),
    async (s) => {
      events.push(s);
      return true;
    },
  );
  await aOk.complete(model, msgs, signal, () => {});
  assert.equal(events.at(-1).nextState, "confirmed");
  assert.equal(events.at(-1).ledgerId, "led-ok");
  assert.equal(events.at(-1).source, "provider");
});


test("required MFA fails closed when factor or assurance lookup fails", async () => {
  const fakeClient = {
    auth: { mfa: {
      getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: "aal2" }, error: null }),
      listFactors: async () => ({ data: null, error: new Error("unavailable") }),
    } },
  };
  await assert.rejects(
    inspectMfaStatus(fakeClient, "super_admin", true, true),
    (err) => err.status === 503 && err.code === "mfa_unavailable",
  );
});

test("production policy checks deny when the privileged backend key is missing", async () => {
  const { getPlatformSettings, checkIpRestriction, isUserSuspendedByAdmin, isIntegrationBlockedByAdmin, invalidatePlatformCaches } = await import("../src/server/admin/platform.ts");
  const previous = { NODE_ENV: process.env.NODE_ENV, SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY };
  process.env.NODE_ENV = "production";
  delete process.env.SUPABASE_SECRET_KEY;
  invalidatePlatformCaches();
  try {
    for (const check of [
      () => getPlatformSettings(),
      () => checkIpRestriction("203.0.113.10"),
      () => isUserSuspendedByAdmin("00000000-0000-4000-8000-000000000001"),
      () => isIntegrationBlockedByAdmin("mcp", "test"),
    ]) {
      await assert.rejects(check(), (err) => err.status === 503 && err.code === "security_policy_unavailable");
    }
  } finally {
    if (previous.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous.NODE_ENV;
    if (previous.SUPABASE_SECRET_KEY !== undefined) process.env.SUPABASE_SECRET_KEY = previous.SUPABASE_SECRET_KEY;
    invalidatePlatformCaches();
  }
});


test("application session revocation is atomic, denies old sessions and preserves other users", async () => {
  const db = await createHardenedDb();
  try {
    const active = async (uid, sid) => (await db.query(
      "select public.admin_session_is_active($1,$2) as ok", [uid,sid]
    )).rows[0].ok;
    assert.equal(await active(ADMIN_ID, SESSION_FRESH), true);
    assert.equal(await active(USER_A, SESSION_FRESH), false);
    const count = (await db.query(
      "select public.admin_revoke_app_sessions_audited($1,'super_admin',array[$2::uuid],'test revoke','test-session') as n",
      [ADMIN_ID, ADMIN_ID]
    )).rows[0].n;
    assert.equal(count, 1);
    assert.equal(await active(ADMIN_ID, SESSION_FRESH), false);
    assert.equal(await active(ADMIN_ID, SESSION_OLD), false);
    const fresh = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await db.query("insert into auth.sessions(id,user_id,created_at) values ($1,$2,clock_timestamp()+interval '1 second')", [fresh, ADMIN_ID]);
    assert.equal(await active(ADMIN_ID, fresh), true);
    const logs = (await db.query("select count(*)::int as n from public.admin_audit_logs where action='security.app_sessions_revoked'")).rows[0].n;
    assert.equal(logs, 1);
    const grants = (await db.query("select has_function_privilege('authenticated','public.admin_revoke_app_sessions_audited(uuid,text,uuid[],text,text)','EXECUTE') as allowed")).rows[0].allowed;
    assert.equal(grants, false);
  } finally {
    await db.close();
  }
});

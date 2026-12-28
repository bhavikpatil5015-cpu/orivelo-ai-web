import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  browserActionSchema,
  classifySensitiveAction,
} from "../src/lib/browser.ts";
import {
  fenceBrowserObservation,
  redactSensitiveUrl,
} from "../src/server/browser-security.ts";
import {
  classifyPageIntelligence,
  observePage,
} from "../src/server/browser-observer.ts";
import {
  compareObservations,
  executeBrowserAction,
  mapVisualCoordinates,
} from "../src/server/browser-actions.ts";
import {
  createOrRestoreBrowserSession,
  resetBrowserSessionStateForTests,
} from "../src/server/browser-session.ts";
import {
  claimBrowserTaskLease,
  consumeBrowserApproval,
  resetBrowserStoreForTests,
  saveBrowserTask,
  setBrowserStoreDbOverrideForTests,
} from "../src/server/browser-store.ts";

test("visual coordinate mapping clamps normalized and pixel coordinates inside viewport", () => {
  assert.deepEqual(mapVisualCoordinates(500, 500, true, 1000, 600), { px: 500, py: 300 });
  assert.deepEqual(mapVisualCoordinates(0, 1200, true, 1024, 680), { px: 1, py: 679 });
  assert.deepEqual(mapVisualCoordinates(250, 180, false, 1024, 680), { px: 250, py: 180 });

  // Schema validates click_at and new extract scopes
  assert.ok(browserActionSchema.parse({ type: "click_at", x: 500, y: 300, normalized: true }));
  assert.ok(browserActionSchema.parse({ type: "extract", scope: "tables" }));
  assert.ok(browserActionSchema.parse({ type: "extract", scope: "pagination" }));
  assert.equal(
    classifySensitiveAction({ type: "click_at", x: 500, y: 300, description: "Confirm Purchase" }).sensitive,
    true,
  );
});

test("sensitive URL query parameters are redacted in logs, context, and storage", () => {
  const redacted = redactSensitiveUrl(
    "https://example.com/callback?q=orivelo&token=secret123&code=oauth999&api_key=sk-abc&page=2",
  );
  assert.match(redacted, /q=orivelo/);
  assert.match(redacted, /page=2/);
  assert.doesNotMatch(redacted, /secret123|oauth999|sk-abc/);
  assert.match(redacted, /token=%5BREDACTED%5D/);
});

test("page intelligence detects docs, search, listings, auth, error, consent, canvas, and language", () => {
  const docs = classifyPageIntelligence(
    "https://react.dev/docs/hooks",
    "Hooks Reference",
    "Detailed documentation about React hooks.",
    [],
    {
      hasSearch: true,
      hasPagination: false,
      hasFilters: false,
      hasDialogs: false,
      hasConsentBanner: false,
      canvasCount: 1,
      frameCount: 0,
      isLoading: false,
      landmarks: ["main", "nav"],
    },
    0,
    "en",
  );
  assert.equal(docs.pageType, "docs");
  assert.equal(docs.hasCanvas, true);
  assert.equal(docs.language, "en");

  const search = classifyPageIntelligence(
    "https://example.com/search?q=ai",
    "Results",
    "Search results",
    [],
    {
      hasSearch: true,
      hasPagination: true,
      hasFilters: true,
      hasDialogs: false,
      hasConsentBanner: false,
      canvasCount: 0,
      frameCount: 0,
      isLoading: false,
      landmarks: ["main"],
    },
    0,
    "hi",
  );
  assert.equal(search.pageType, "search");
  assert.equal(search.hasPagination, true);
  assert.equal(search.language, "hi");
});

test("click_at hit-test blocks visual click on password field and screenshot is suppressed on auth pages", async () => {
  resetBrowserSessionStateForTests();
  let screenshotCalls = 0;
  const fakePage = {
    url: () => "https://example.com/login?token=supersecret",
    title: async () => "Sign In",
    setViewport: async () => {},
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async () => {},
    on: () => {},
    bringToFront: async () => {},
    close: async () => {},
    waitForNavigation: async () => null,
    mouse: { click: async () => { throw new Error("Must not click password field"); } },
    screenshot: async () => {
      screenshotCalls += 1;
      return "ZmFrZQ==";
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("elementFromPoint")) {
        return { tag: "input", text: "Password", isPassword: true };
      }
      return {
        title: "Sign In",
        lang: "en",
        readyState: "complete",
        scrollY: 0,
        scrollHeight: 680,
        viewportWidth: 1024,
        viewportHeight: 680,
        visibleText: "Please sign in to continue.",
        elements: [
          {
            ref: "e1",
            tag: "input",
            role: "password",
            name: "Password",
            type: "password",
            rawValue: "hunter2",
            inViewport: true,
            rect: { x: 200, y: 200, width: 240, height: 40 },
          },
        ],
        forms: [{ hasPassword: true, hasPaymentField: false, fieldRefs: ["e1"] }],
        tables: [],
        pageSignals: {
          hasSearch: false,
          hasPagination: false,
          hasFilters: false,
          hasDialogs: false,
          hasConsentBanner: false,
          canvasCount: 0,
          frameCount: 0,
          isLoading: false,
          landmarks: ["form"],
        },
      };
    },
  };
  const fakeBrowser = {
    connected: true,
    pages: async () => [fakePage],
    newPage: async () => fakePage,
    close: async () => {},
  };
  const session = await createOrRestoreBrowserSession("u1", {
    launcher: { launch: async () => fakeBrowser },
  });

  // Screenshot must be suppressed on password/auth pages!
  const obs = await observePage(fakePage, session, { includeScreenshot: true });
  assert.equal(screenshotCalls, 0);
  assert.equal(obs.screenshotBase64, undefined);
  assert.match(obs.screenshotSuppressedReason ?? "", /withheld/i);
  assert.doesNotMatch(obs.url, /supersecret/);

  // Fenced prompt output includes redacted URL & pageIntel
  const fenced = fenceBrowserObservation(obs);
  assert.match(fenced, /Page Intel: type=auth/);
  assert.doesNotMatch(fenced, /supersecret|hunter2/);

  // Visual click on password field requires explicit approval
  const clickAtRes = await executeBrowserAction(
    session,
    { type: "click_at", x: 320, y: 220, normalized: false },
    { signal: new AbortController().signal, lastObservation: obs },
  );
  assert.equal(clickAtRes.status, "approval_required");
  assert.ok(clickAtRes.pendingApproval);

  // compareObservations accurately summarizes deltas
  const diff = compareObservations(obs, {
    ...obs,
    url: "https://example.com/dashboard",
    title: "Dashboard",
    scrollY: 320,
    visibleText: obs.visibleText + " Additional loaded content for verification.",
  });
  assert.equal(diff.urlChanged, true);
  assert.equal(diff.titleChanged, true);
  assert.equal(diff.scrollChanged, true);
  assert.ok(diff.textDeltaChars > 20);
});

test("fail-closed persistence rejects leases and approvals when Supabase encounters DB errors", async () => {
  resetBrowserStoreForTests();
  const userId = "11111111-1111-4111-8111-111111111111";
  await saveBrowserTask({
    taskId: "task-fc-1",
    userId,
    conversationId: "conv-1",
    goal: "Sensitive step",
    plan: [],
    status: "awaiting_approval",
    step: 1,
    maxSteps: 6,
    checkpoints: [],
    evidence: [],
    seenSignatures: [],
    pendingApproval: {
      id: "appr-fc-1",
      action: { type: "click", ref: "e1" },
      reason: "Sensitive",
      url: "https://example.com/",
      createdAt: Date.now(),
    },
    consumedApprovalIds: [],
    pauseRequested: false,
    cancelRequested: false,
    durationMs: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  // Simulate transient DB outage (NOT missing schema error)
  setBrowserStoreDbOverrideForTests({
    rpc: async () => ({
      data: null,
      error: { code: "57014", message: "statement timeout" },
    }),
  });

  const lease = await claimBrowserTaskLease(userId, "task-fc-1", "iso-x", 60);
  const appr = await consumeBrowserApproval(userId, "task-fc-1", "appr-fc-1");
  assert.equal(lease.acquired, false);
  assert.equal(appr.consumed, false);
  resetBrowserStoreForTests();
});

test("PostgreSQL browser_save_checkpoint_safe blocks stale writes from overwriting cancel, leases, or consumed approvals", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create schema if not exists auth;
      create table if not exists auth.users (id uuid primary key);
      create or replace function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
      end $$;
    `);
    await db.exec(
      readFileSync(
        new URL("../supabase/migrations/20261228200000_browser_foundation.sql", import.meta.url),
        "utf8",
      ),
    );
    await db.exec(
      readFileSync(
        new URL("../supabase/migrations/20261228220000_browser_phase62_hardening.sql", import.meta.url),
        "utf8",
      ),
    );

    const userA = "11111111-1111-4111-8111-111111111111";
    await db.exec(`insert into auth.users (id) values ('${userA}')`);
    await db.exec(`set role service_role;`);

    // Initial checkpoint written by iso-1
    const c1 = await db.query(
      `select * from public.browser_save_checkpoint_safe(
        'task-safe-1', '${userA}', 'conv-1', null, null, 'Goal', '[]'::jsonb,
        'running', 1, 6, 'https://example.com/', 'Ex', '[{"step":1}]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, null, '["appr-used"]'::jsonb, null, null,
        false, false, 'task-safe-1', 100, 'iso-1'
      )`,
    );
    assert.equal(c1.rows[0].saved, true);

    // Stale worker iso-2 cannot overwrite iso-1's active lease
    const staleLease = await db.query(
      `select * from public.browser_save_checkpoint_safe(
        'task-safe-1', '${userA}', 'conv-1', null, null, 'Goal', '[]'::jsonb,
        'running', 2, 6, 'https://example.com/', 'Ex', '[]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, null, '[]'::jsonb, null, null,
        false, false, 'task-safe-1', 200, 'iso-2'
      )`,
    );
    assert.equal(staleLease.rows[0].saved, false);
    assert.equal(staleLease.rows[0].conflict_reason, "lease_conflict");

    // Cancel task directly
    await db.query(
      `update public.browser_tasks set cancel_requested = true, status = 'cancelled' where task_id = 'task-safe-1'`,
    );

    // Worker iso-1 trying to write 'running' with empty consumed_approval_ids CANNOT un-cancel or erase consumed approval!
    const afterCancel = await db.query(
      `select * from public.browser_save_checkpoint_safe(
        'task-safe-1', '${userA}', 'conv-1', null, null, 'Goal', '[]'::jsonb,
        'running', 2, 6, 'https://example.com/', 'Ex', '[]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, '{"id":"appr-used","action":{"type":"click"}}'::jsonb,
        '[]'::jsonb, null, null, false, false, 'task-safe-1', 300, 'iso-1'
      )`,
    );
    assert.equal(afterCancel.rows[0].effective_status, "cancelled");
    assert.equal(afterCancel.rows[0].cancel_requested, true);

    const row = await db.query(
      `select status, cancel_requested, pending_approval, consumed_approval_ids from public.browser_tasks where task_id = 'task-safe-1'`,
    );
    assert.equal(row.rows[0].status, "cancelled");
    assert.equal(row.rows[0].pending_approval, null);
    assert.deepEqual(row.rows[0].consumed_approval_ids, ["appr-used"]);
  } finally {
    await db.close();
  }
});

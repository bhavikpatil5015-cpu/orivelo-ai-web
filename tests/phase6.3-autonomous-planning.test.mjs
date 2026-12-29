import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  browserCardPayloadSchema,
  computeObservationFingerprint,
  computePlanProgress,
  detectAmbiguousGoal,
  getNextExecutableStep,
  isConsequentialAction,
  normalizePlanSteps,
} from "../src/lib/browser.ts";
import { fenceBrowserObservation } from "../src/server/browser-security.ts";
import {
  configureSafePage,
  createOrRestoreBrowserSession,
  resetBrowserSessionStateForTests,
} from "../src/server/browser-session.ts";
import { executeBrowserAction } from "../src/server/browser-actions.ts";
import {
  resetBrowserTasksForTests,
  runBrowserTask,
} from "../src/server/browser-agent.ts";
import {
  saveBrowserTaskIntelligence,
} from "../src/server/browser-store.ts";
import {
  clearSearchCache,
  computeEvidenceVerification,
  research,
  researchPlan,
} from "../src/server/research.ts";
import { workersAiQuota } from "../src/server/workers-ai.ts";

async function createPhase63Db() {
  const db = new PGlite();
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
  for (const file of [
    "20261228200000_browser_foundation.sql",
    "20261228220000_browser_phase62_hardening.sql",
    "20261228233000_browser_phase621_stabilization.sql",
    "20261228235500_browser_phase622_final_stabilization.sql",
    "20261229103000_browser_phase63_autonomous_planning.sql",
    "20261229104500_browser_phase64_final_stabilization.sql",
  ]) {
    await db.exec(
      readFileSync(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8"),
    );
  }
  return db;
}

function makeFakeBrowser(state) {
  const listeners = new Map();
  const makePage = (initialUrl = "about:blank") => {
    const pageState = { url: initialUrl, title: "Blank", text: "" };
    state.pages.push(pageState);
    const page = {
      url: () => pageState.url,
      title: async () => pageState.title,
      setViewport: async () => {},
      setJavaScriptEnabled: async () => {},
      setRequestInterception: async () => {},
      on: (ev, fn) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      bringToFront: async () => {
        state.active = pageState;
      },
      close: async () => {},
      waitForNetworkIdle: async () => {},
      waitForNavigation: async () => null,
      mouse: { click: async () => {} },
      keyboard: {
        press: async (key) => {
          state.pressedKeys.push(key);
          if (key === "Escape" && state.onEscape) state.onEscape();
        },
        type: async () => {},
      },
      $: async (sel) => (state.hasSelector ? state.hasSelector(sel) : null),
      goto: async (url) => {
        state.navigated.push(url);
        pageState.url = url;
        state.active = pageState;
        if (state.onGoto) return state.onGoto(url, pageState);
        pageState.title = `Loaded ${new URL(url).hostname}`;
        pageState.text = `Verified documentation content from ${url}.`;
        return { ok: () => true, status: () => 200 };
      },
      evaluate: async (fn, ...args) => {
        const src = String(fn);
        if (src.includes("data-orivelo-ref") && src.includes("readyState")) {
          return {
            title: pageState.title,
            lang: "en",
            readyState: "complete",
            scrollY: state.scrollY ?? 0,
            scrollHeight: 1200,
            viewportWidth: 1024,
            viewportHeight: 680,
            visibleText: pageState.text,
            elements: state.elements ?? [],
            forms: state.forms ?? [],
            tables: [],
            pageSignals: {
              hasSearch: false,
              hasPagination: false,
              hasFilters: false,
              hasDialogs: Boolean(state.hasDialog),
              hasConsentBanner: false,
              canvasCount: 0,
              frameCount: 0,
              isLoading: false,
              landmarks: ["main"],
            },
          };
        }
        if (state.onEvaluate) return state.onEvaluate(src, args, pageState);
        return undefined;
      },
    };
    return page;
  };
  return {
    connected: true,
    sessionId: () => "cf-phase63",
    pages: async () => [makePage()],
    newPage: async () => makePage(),
    close: async () => {},
    emitDialog: (dialog) => {
      for (const fn of listeners.get("dialog") ?? []) fn(dialog);
    },
  };
}

test("Phase 6.3 planning normalizes IDs, strips cyclic/missing dependencies, and tracks progress", () => {
  const steps = normalizePlanSteps([
    { id: "s1", title: "Open docs", status: "completed" },
    { id: "s1", title: "Extract section", status: "pending", dependsOn: ["s1", "missing", "s3"] },
    { id: "s3", title: "Verify table", status: "pending", dependsOn: ["s1_2"] },
  ]);
  assert.equal(steps[0].id, "s1");
  assert.equal(steps[1].id, "s1_2");
  assert.deepEqual(steps[1].dependsOn, ["s1"]);
  assert.deepEqual(steps[2].dependsOn, ["s1_2"]);

  const next = getNextExecutableStep(steps);
  assert.equal(next?.id, "s1_2");
  assert.equal(computePlanProgress(steps).percent, 33);

  steps[1].status = "completed";
  assert.equal(getNextExecutableStep(steps)?.id, "s3");
  assert.equal(computePlanProgress(steps).percent, 67);
});

test("Phase 6.3 ambiguity detection stops cleanly as blocked without launching Chromium", async () => {
  resetBrowserTasksForTests();
  let sessionLaunched = false;
  const check = detectAmbiguousGoal("click the button", []);
  assert.equal(check.ambiguous, true);
  assert.ok(check.clarification?.question);
  assert.equal(detectAmbiguousGoal("Compare React and Next.js docs", ["https://react.dev"]).ambiguous, false);

  const res = await runBrowserTask({
    taskId: "task-ambig-63",
    userId: "user-63",
    conversationId: "conv-63",
    goal: "click the button",
    signal: new AbortController().signal,
    onProgress: () => {},
    sessionFactory: async () => {
      sessionLaunched = true;
      throw new Error("Should not launch browser for ambiguous request");
    },
  });
  assert.equal(sessionLaunched, false);
  assert.equal(res.task.status, "blocked");
  assert.equal(res.task.outcomeKind, "blocked");
  assert.ok(res.card.clarification?.question);
  assert.equal(browserCardPayloadSchema.safeParse(res.card).success, true);
});

test("Phase 6.3 consequential action timeout NEVER auto-replays and marks task blocked", async () => {
  resetBrowserSessionStateForTests();
  resetBrowserTasksForTests();
  assert.equal(isConsequentialAction({ type: "type", ref: "e1", text: "hi", submit: true }), true);
  assert.equal(isConsequentialAction({ type: "click", text: "Place Order" }), true);
  assert.equal(isConsequentialAction({ type: "scroll", direction: "down" }), false);

  const state = { pages: [], navigated: [], pressedKeys: [] };
  const fakeBrowser = makeFakeBrowser(state);
  const session = await createOrRestoreBrowserSession("user-63", {
    launcher: { launch: async () => fakeBrowser },
  });

  let actionCalls = 0;
  let deciderCalls = 0;
  const res = await runBrowserTask({
    taskId: "task-conseq-63",
    userId: "user-63",
    conversationId: "conv-63",
    goal: "Submit search form on https://example.com",
    startUrls: ["https://example.com"],
    signal: new AbortController().signal,
    onProgress: () => {},
    sessionFactory: async () => session,
    closeSessionOnFinish: false,
    decider: async () => {
      deciderCalls += 1;
      return {
        planSteps: [{ id: "s1", title: "Submit form", status: "in_progress" }],
        action: { type: "type", ref: "e1", text: "hello", submit: true },
      };
    },
    actionExecutor: async (_sess, action, opts) => {
      if (action.type === "navigate") {
        return {
          action,
          status: "ok",
          verified: true,
          message: "Loaded example.com",
          beforeUrl: "about:blank",
          afterUrl: "https://example.com/",
          stateChanged: true,
          observation: {
            url: "https://example.com/",
            title: "Example",
            readyState: "complete",
            activeTabId: "t1",
            tabs: [{ tabId: "t1", url: "https://example.com/", title: "Example", active: true }],
            scrollY: 0,
            scrollHeight: 800,
            viewportHeight: 680,
            visibleText: "Example form page",
            interactiveElements: [{ ref: "e1", tag: "input", role: "textbox", name: "Query", inViewport: true }],
            accessibilityOutline: [],
            forms: [{ fieldRefs: ["e1"], hasPassword: false, hasPaymentField: false }],
            status: "ready",
            observedAt: Date.now(),
          },
          durationMs: 10,
        };
      }
      actionCalls += 1;
      assert.equal(opts.lastObservation?.url, "https://example.com/");
      return {
        action,
        status: "timeout",
        verified: false,
        uncertainOutcome: true,
        message: "Navigation timed out after submit",
        beforeUrl: "https://example.com/",
        afterUrl: "https://example.com/",
        stateChanged: false,
        durationMs: 5000,
      };
    },
  });

  assert.equal(actionCalls, 1);
  assert.equal(deciderCalls, 1);
  assert.equal(res.task.status, "blocked");
  assert.equal(res.task.recoveryEvents.some((e) => e.autoRetryBlocked === true), true);
  assert.equal(res.task.planState[0]?.status, "blocked");
  assert.match(res.task.summary ?? "", /uncertain/i);
});

test("Phase 6.3 safe dialog dismissal, overlay Escape recovery, and repeated-strategy blocking", async () => {
  resetBrowserSessionStateForTests();
  resetBrowserTasksForTests();
  let confirmDismissed = false;
  let confirmAccepted = false;
  const fakePage = {
    url: () => "https://example.com/",
    setViewport: async () => {},
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async () => {},
    on: (ev, fn) => {
      if (ev === "dialog") {
        fakePage._dialogHandler = fn;
      }
    },
    close: async () => {},
  };
  await configureSafePage(fakePage);
  const state = { pages: [], navigated: [], pressedKeys: [], hasDialog: true };
  const fakeBrowser = makeFakeBrowser(state);
  const session = await createOrRestoreBrowserSession("user-63", {
    launcher: { launch: async () => fakeBrowser },
  });
  // Verify dialog handler strictly dismisses `confirm` (never accepts consequential dialog).
  const fakeSessionPage = (await fakeBrowser.pages())[0];
  await configureSafePage(fakeSessionPage);
  fakeBrowser.emitDialog({
    type: () => "confirm",
    message: () => "Delete item permanently?",
    accept: async () => { confirmAccepted = true; },
    dismiss: async () => { confirmDismissed = true; },
  });
  assert.equal(confirmAccepted, false);
  assert.equal(confirmDismissed, true);

  // Test overlay Escape recovery & repeated-strategy blocking inside runBrowserTask.
  let escapeSent = false;
  let deciderCall = 0;
  const res = await runBrowserTask({
    taskId: "task-recovery-63",
    userId: "user-63",
    conversationId: "conv-63",
    goal: "Open Docs section on https://example.com",
    startUrls: ["https://example.com"],
    maxSteps: 6,
    signal: new AbortController().signal,
    onProgress: () => {},
    sessionFactory: async () => session,
    closeSessionOnFinish: false,
    decider: async (input) => {
      deciderCall += 1;
      if (deciderCall === 1) {
        return { action: { type: "click", ref: "e1", text: "Docs" } };
      }
      if (deciderCall === 2) {
        assert.match(input.lastError ?? "", /Overlay dismissed/i);
        return { action: { type: "click", ref: "e1", text: "Docs" } };
      }
      if (deciderCall === 3) {
        assert.ok(input.blockedStrategies?.some((s) => s.includes("click")));
        return { action: { type: "click", ref: "e1", text: "Docs" } };
      }
      return { done: true, summary: "Finished" };
    },
    actionExecutor: async (_sess, action) => {
      if (action.type === "press_key" && action.key === "Escape") {
        escapeSent = true;
        return {
          action,
          status: "ok",
          verified: true,
          message: "Pressed Escape.",
          beforeUrl: "https://example.com/",
          afterUrl: "https://example.com/",
          stateChanged: true,
          durationMs: 10,
        };
      }
      if (action.type === "click") {
        return {
          action,
          status: "stale_element",
          verified: false,
          message: "Target element is covered by an overlay (<div>).",
          beforeUrl: "https://example.com/",
          afterUrl: "https://example.com/",
          stateChanged: false,
          durationMs: 10,
        };
      }
      return {
        action,
        status: "ok",
        verified: true,
        message: "Loaded https://example.com/",
        beforeUrl: "about:blank",
        afterUrl: "https://example.com/",
        stateChanged: true,
        observation: {
          url: "https://example.com/",
          title: "Example",
          readyState: "complete",
          activeTabId: "t1",
          tabs: [{ tabId: "t1", url: "https://example.com/", title: "Example", active: true }],
          scrollY: 0,
          scrollHeight: 800,
          viewportHeight: 680,
          visibleText: "Initial content",
          interactiveElements: [{ ref: "e1", tag: "a", role: "link", name: "Docs", inViewport: true }],
          accessibilityOutline: [],
          forms: [],
          status: "ready",
          observedAt: Date.now(),
        },
        durationMs: 10,
      };
    },
  });
  assert.equal(escapeSent, true);
  assert.equal(res.task.recoveryEvents.some((r) => r.kind === "unexpected_dialog" && r.resolved), true);
  assert.equal(res.task.recoveryEvents.some((r) => r.strategy === "block_repeated_strategy"), true);
});

test("Phase 6.3 multi-website fast path, honest partial goal verification, and compact observation budget", async () => {
  resetBrowserSessionStateForTests();
  resetBrowserTasksForTests();
  const state = { pages: [], navigated: [], pressedKeys: [] };
  const fakeBrowser = makeFakeBrowser(state);
  const session = await createOrRestoreBrowserSession("user-63", {
    launcher: { launch: async () => fakeBrowser },
  });

  // Verify compact observation fencing is strictly smaller than full mode.
  const bigObs = {
    url: "https://example.com/docs",
    title: "Docs",
    readyState: "complete",
    activeTabId: "t1",
    tabs: [
      { tabId: "t1", url: "https://example.com/docs", title: "Docs", active: true },
      { tabId: "t2", url: "https://react.dev/", title: "React", active: false },
    ],
    scrollY: 0,
    scrollHeight: 3000,
    viewportWidth: 1024,
    viewportHeight: 680,
    visibleText: "Documentation content ".repeat(160),
    interactiveElements: Array.from({ length: 35 }, (_, i) => ({
      ref: `e${i + 1}`,
      tag: "a",
      role: "link",
      name: `Link number ${i + 1} documentation entry`,
      href: `https://example.com/page-${i + 1}`,
      inViewport: i < 15,
    })),
    accessibilityOutline: Array.from({ length: 20 }, (_, i) => `link: "Item ${i + 1}"`),
    forms: [],
    status: "ready",
    observedAt: Date.now(),
  };
  assert.ok(
    fenceBrowserObservation(bigObs, { compact: true }).length <
      fenceBrowserObservation(bigObs, { compact: false }).length,
  );
  assert.equal(
    computeObservationFingerprint(bigObs),
    computeObservationFingerprint({ ...bigObs }),
  );

  // Two startUrls: second fails -> agent tries done:true -> MUST downgrade to partially_completed.
  let openTabTried = false;
  const multiRes = await runBrowserTask({
    taskId: "task-multi-63",
    userId: "user-63",
    conversationId: "conv-63",
    goal: "Compare https://example.com and https://react.dev",
    startUrls: ["https://example.com", "https://react.dev"],
    maxSteps: 6,
    signal: new AbortController().signal,
    onProgress: () => {},
    sessionFactory: async () => session,
    closeSessionOnFinish: false,
    decider: async () => ({
      done: true,
      summary: "Tried comparing both websites.",
    }),
    actionExecutor: async (_sess, action) => {
      if (action.type === "open_tab") {
        openTabTried = true;
        return {
          action,
          status: "navigation_failed",
          verified: false,
          message: "HTTP 503",
          beforeUrl: "https://example.com/",
          afterUrl: "https://react.dev/",
          stateChanged: false,
          durationMs: 20,
        };
      }
      return {
        action,
        status: "ok",
        verified: true,
        message: "Loaded example.com",
        beforeUrl: "about:blank",
        afterUrl: "https://example.com/",
        stateChanged: true,
        observation: {
          ...bigObs,
          visibleText: "Verified docs from example.com",
          interactiveElements: [],
        },
        durationMs: 20,
      };
    },
  });
  assert.equal(openTabTried, true);
  assert.equal(multiRes.task.status, "partially_completed");
  assert.equal(multiRes.task.outcomeKind, "partially_completed");
});

test("Phase 6.3 expired session hands off as awaiting_user with recovery event", async () => {
  resetBrowserSessionStateForTests();
  const state = {
    pages: [],
    navigated: [],
    pressedKeys: [],
    forms: [{ hasPassword: true, hasPaymentField: false, fieldRefs: ["e1"] }],
    onGoto: (url, ps) => {
      ps.url = "https://app.example.com/login";
      ps.title = "Sign in";
      ps.text = "Your session expired. Please sign in to continue.";
      return { ok: () => true, status: () => 200 };
    },
  };
  const fakeBrowser = makeFakeBrowser(state);
  const session = await createOrRestoreBrowserSession("user-63", {
    launcher: { launch: async () => fakeBrowser },
  });
  const navRes = await executeBrowserAction(
    session,
    { type: "navigate", url: "https://app.example.com/dashboard" },
    { signal: new AbortController().signal },
  );
  assert.equal(navRes.status, "user_intervention_required");
  assert.equal(navRes.intervention?.kind, "auth_required");
  assert.equal(navRes.sessionExpired, true);
});

test("Phase 6.3 advanced Tavily research verifies independent domains and refines single-source comparisons", async (t) => {
  clearSearchCache();
  const oldKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture-key";
  t.after(() => {
    clearSearchCache();
    if (oldKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = oldKey;
  });

  const vMulti = computeEvidenceVerification([
    { url: "https://react.dev/learn", text: "React 2026 official docs." },
    { url: "https://nextjs.org/docs", text: "Next.js 2026 official docs." },
  ]);
  assert.equal(vMulti.corroborationLevel, "multi-source");
  assert.equal(vMulti.independentDomains, 2);
  assert.equal(vMulti.officialOrAuthoritativeCount, 2);

  const vSingle = computeEvidenceVerification([
    { url: "https://old-blog.example.org/post", text: "Written in 2019 archive guide." },
  ]);
  assert.equal(vSingle.corroborationLevel, "single-source");
  assert.equal(vSingle.outdatedWarnings.length, 1);

  const calls = [];
  const plan = researchPlan({
    kind: "assistant",
    prompt: "search the web to compare Next.js and Astro",
    files: [],
  });
  assert.equal(plan?.compare, true);
  const out = await research(
    plan,
    "cmp-63",
    true,
    new AbortController().signal,
    () => {},
    {
      search: async (q, _sig, _send, _docs, opts) => {
        calls.push({ q, opts });
        if (opts?.excludeDomains?.length) {
          return [{ url: "https://astro.build/docs", title: "Astro", text: "Astro official docs 2026." }];
        }
        return [{ url: "https://nextjs.org/docs", title: "Next.js", text: "Next.js official docs 2026." }];
      },
    },
  );
  const parsed = JSON.parse(out);
  assert.equal(calls.some((c) => c.opts?.excludeDomains?.includes("nextjs.org")), true);
  assert.equal(parsed.verification.corroborationLevel, "multi-source");
  assert.equal(parsed.verification.independentDomains, 2);
});

test("PostgreSQL Phase 6.3 migration enforces blocked immutability, fenced intelligence RPC, and strict RLS", async () => {
  const db = await createPhase63Db();
  try {
    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    await db.exec(`
      insert into auth.users (id) values ('${userA}'), ('${userB}');
    `);

    const created = await db.query(
      `select * from public.browser_create_task_with_lease($1, $2, 'conv-1', 'Compare docs', 6, $1, 'worker-1', 90)`,
      ["task-p63-pg", userA],
    );
    assert.equal(created.rows[0].created, true);
    const token = Number(created.rows[0].fencing_token);
    const rev = Number(created.rows[0].checkpoint_revision);

    // Valid fenced intelligence save succeeds.
    const intelOk = await db.query(
      `select * from public.browser_save_task_intelligence($1, $2, 'worker-1', $3, $4::jsonb, $5::jsonb, $6::jsonb, null)`,
      [
        "task-p63-pg",
        userA,
        token,
        JSON.stringify([{ id: "s1", title: "Open docs", status: "in_progress" }]),
        JSON.stringify([{ id: "c1", description: "Verify docs", met: false }]),
        JSON.stringify([{ step: 1, kind: "stale_element", strategy: "escape", resolved: true, detail: "Dismissed modal", timestamp: Date.now() }]),
      ],
    );
    assert.equal(intelOk.rows[0].saved, true);

    // Wrong fencing token is rejected.
    const badToken = await db.query(
      `select * from public.browser_save_task_intelligence($1, $2, 'worker-1', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null)`,
      ["task-p63-pg", userA, token + 99],
    );
    assert.equal(badToken.rows[0].saved, false);
    assert.equal(badToken.rows[0].conflict_reason, "fencing_token_mismatch");

    // Cross-user access denied with 42501.
    await assert.rejects(
      db.query(
        `select * from public.browser_save_task_intelligence($1, $2, 'worker-1', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null)`,
        ["task-p63-pg", userB, token],
      ),
      /browser_task_forbidden/,
    );

    // Transition to `blocked` via 29-arg `browser_save_checkpoint_fenced` (backward compatible!).
    const blockedSave = await db.query(
      `select * from public.browser_save_checkpoint_fenced(
        $1, $2, 'conv-1', null, null, 'Compare docs', '["Open docs"]'::jsonb,
        'blocked', 'blocked', 1, 6, 'https://example.com', 'Example',
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null, '[]'::jsonb,
        null, 'Needs clarification', false, false, $1, 100, 'worker-1', $3, $4, 90
      )`,
      ["task-p63-pg", userA, token, rev],
    );
    assert.equal(blockedSave.rows[0].saved, true);
    assert.equal(blockedSave.rows[0].effective_status, "blocked");

    // Blocked task cannot be resumed, claimed, or overwritten by stale workers.
    const resumeBlocked = await db.query(
      `select * from public.browser_resume_task($1, $2, 'worker-2', 90)`,
      ["task-p63-pg", userA],
    );
    assert.equal(resumeBlocked.rows[0].resumed, false);
    assert.equal(resumeBlocked.rows[0].conflict_reason, "terminal_state");

    const claimBlocked = await db.query(
      `select * from public.browser_claim_task_lease_v2($1, $2, 'worker-2', 90)`,
      ["task-p63-pg", userA],
    );
    assert.equal(claimBlocked.rows[0].acquired, false);
    assert.equal(claimBlocked.rows[0].conflict_reason, "terminal_state");

    const overwriteBlocked = await db.query(
      `select * from public.browser_save_task_intelligence($1, $2, 'worker-1', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null)`,
      ["task-p63-pg", userA, token],
    );
    assert.equal(overwriteBlocked.rows[0].saved, false);
    assert.equal(overwriteBlocked.rows[0].conflict_reason, "terminal_state");

    // Phase 6.4: pause, cancel, and approval RPCs all protect `blocked` consistently.
    const pauseBlocked = await db.query(
      `select * from public.browser_request_pause($1, $2)`,
      ["task-p63-pg", userA],
    );
    assert.equal(pauseBlocked.rows[0].applied, false);
    assert.equal(pauseBlocked.rows[0].effective_status, "blocked");

    const cancelBlocked = await db.query(
      `select * from public.browser_request_cancel($1, $2)`,
      ["task-p63-pg", userA],
    );
    assert.equal(cancelBlocked.rows[0].applied, false);
    assert.equal(cancelBlocked.rows[0].effective_status, "blocked");

    const approveBlocked = await db.query(
      `select * from public.browser_consume_approval($1, $2, 'appr-1')`,
      ["task-p63-pg", userA],
    );
    assert.equal(approveBlocked.rows[0].consumed, false);

    // Strict RLS: authenticated can SELECT own row only, cannot write, cannot call RPC.
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${userA}', false);`);
    const ownRows = await db.query(`select task_id, status from public.browser_tasks`);
    assert.equal(ownRows.rows.length, 1);
    assert.equal(ownRows.rows[0].status, "blocked");
    await assert.rejects(
      db.query(`update public.browser_tasks set status = 'running' where task_id = 'task-p63-pg'`),
      /permission denied/,
    );
    await assert.rejects(
      db.query(`select * from public.browser_save_task_intelligence('task-p63-pg', '${userA}', 'worker-1', 1, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null)`),
      /permission denied/,
    );
    await db.exec(`reset role;`);
  } finally {
    await db.close();
  }
});

test("Phase 6.3 memory fallback parity & vision quota guard check", async () => {
  resetBrowserTasksForTests();
  const prevVision = process.env.ORIVELO_BROWSER_VISION;
  process.env.ORIVELO_BROWSER_VISION = "1";
  workersAiQuota.reset();
  try {
    // Low remaining neurons check is respected by quota guard.
    workersAiQuota.reserve(7500, { maxDailyNeurons: 8000 });
    assert.ok(workersAiQuota.snapshot({ freeOnly: true }).remainingNeurons < 1200);
  } finally {
    workersAiQuota.reset();
    if (prevVision === undefined) delete process.env.ORIVELO_BROWSER_VISION;
    else process.env.ORIVELO_BROWSER_VISION = prevVision;
  }

  const missing = await saveBrowserTaskIntelligence({
    taskId: "nonexistent-task-63",
    userId: "user-63",
    leaseOwner: "worker-1",
    fencingToken: 1,
    planState: [],
  });
  assert.equal(missing.saved, false);

  // Phase 6.4: SSRF-blocked startUrl throws 403 WITHOUT leaving an orphan task row.
  await assert.rejects(
    runBrowserTask({
      taskId: "task-ssrf-orphan-64",
      userId: "user-63",
      conversationId: "conv-64",
      goal: "Read https://127.0.0.1/admin",
      startUrls: ["https://127.0.0.1/admin"],
      signal: new AbortController().signal,
      onProgress: () => {},
    }),
    /Blocked URL/,
  );
  const { loadBrowserTask } = await import("../src/server/browser-store.ts");
  assert.equal(await loadBrowserTask("user-63", "task-ssrf-orphan-64"), null);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyBrowserRoute,
  detectPageError,
  detectUserIntervention,
  extractCleanUrls,
  sanitizeUrlCandidate,
} from "../src/lib/browser.ts";
import { routeIntent } from "../src/lib/router.ts";
import {
  classifySearchResult,
  cleanSearchQuery,
  clearSearchCache,
  deduplicateEvidence,
  getSearchProviderStatus,
  refineSearchQuery,
  research,
  researchPlan,
  search,
} from "../src/server/research.ts";
import { extractWebpage } from "../src/server/browser-extract.ts";
import { executeBrowserAction } from "../src/server/browser-actions.ts";
import {
  createOrRestoreBrowserSession,
  resetBrowserSessionStateForTests,
} from "../src/server/browser-session.ts";
import {
  requestPauseBrowserTaskAsync,
  resetBrowserTasksForTests,
  runBrowserTask,
} from "../src/server/browser-agent.ts";

test("URL extraction handles balanced parens, multilingual punctuation, and malformed URLs", () => {
  assert.equal(
    sanitizeUrlCandidate("https://en.wikipedia.org/wiki/Python_(programming_language)."),
    "https://en.wikipedia.org/wiki/Python_(programming_language)",
  );
  assert.equal(
    sanitizeUrlCandidate("(https://example.com/docs/intro),"),
    "https://example.com/docs/intro",
  );
  assert.equal(
    sanitizeUrlCandidate("https://example.com/guide?"),
    "https://example.com/guide",
  );
  assert.equal(
    sanitizeUrlCandidate("https://example.com/hindi।"),
    "https://example.com/hindi",
  );
  assert.equal(sanitizeUrlCandidate("https://"), null);
  assert.equal(sanitizeUrlCandidate("https://example.com:notaport/"), null);

  const extracted = extractCleanUrls(
    "Compare https://en.wikipedia.org/wiki/Python_(programming_language), https://example.com/docs? and https://example.com/docs! Ignore https://.",
  );
  assert.deepEqual(extracted, [
    "https://en.wikipedia.org/wiki/Python_(programming_language)",
    "https://example.com/docs",
  ]);
});

test("intelligent routing handles Google-style, multilingual, extract, and browser requests", () => {
  assert.equal(classifyBrowserRoute("Search Google for latest Next.js features").mode, "search");
  assert.equal(classifyBrowserRoute("Google Cloudflare Workers AI pricing").mode, "search");
  assert.equal(classifyBrowserRoute("गूगल पर खोजो आज का मौसम").mode, "search");
  assert.equal(classifyBrowserRoute("ગૂગલ પર શોધો તાજા સમાચાર").mode, "search");
  assert.equal(classifyBrowserRoute("What is Google Cloud?").mode, "normal");
  assert.equal(classifyBrowserRoute("Read https://example.com/docs?").mode, "extract");
  assert.equal(
    classifyBrowserRoute("Click Next on https://en.wikipedia.org/wiki/Python_(programming_language)").mode,
    "browser",
  );
  assert.equal(routeIntent("Search Google for React 19").intent, "agent");
  assert.equal(routeIntent("ગૂગલ પર શોધો AI news").intent, "agent");
});

test("search provider status is honest about Google deprecation and Tavily fallback", () => {
  const status = getSearchProviderStatus();
  assert.equal(status.google.available, false);
  assert.equal(status.google.compliantFreeOpenWebApi, false);
  assert.equal(status.google.sunsetDate, "2027-01-01");
  assert.equal(status.tavily.freeTier, true);
  assert.equal(status.tavily.role, "primary_and_fallback");
});

test("source classification filters ads and unreliable pages and prioritizes domain diversity", () => {
  const ad1 = classifySearchResult("https://www.googleadservices.com/pagead/aclk?sa=L", "Best Deal", "Buy now");
  assert.equal(ad1.kind, "advertisement");
  assert.equal(ad1.isAd, true);

  const ad2 = classifySearchResult("https://example.org/item", "[Sponsored] Buy Hosting", "Fast hosting");
  assert.equal(ad2.kind, "advertisement");

  const parked = classifySearchResult("https://dead-site.example.org/", "Domain for Sale", "This domain is for sale.");
  assert.equal(parked.kind, "unreliable");

  const deduped = deduplicateEvidence([
    { url: "https://www.googleadservices.com/pagead/aclk", title: "Ad", text: "Sponsored ad content" },
    { url: "https://blog.example.org/post-1", title: "Blog 1", text: "First independent blog article about TypeScript types." },
    { url: "https://blog.example.org/post-2", title: "Blog 2", text: "Second post on same blog domain about generics." },
    { url: "https://www.typescriptlang.org/docs/handbook/intro.html", title: "TS Docs", text: "Official TypeScript handbook documentation for 2026." },
    { url: "https://other.example.net/guide", title: "Other Guide", text: "Independent guide comparing TypeScript patterns." },
  ]);
  assert.equal(deduped.some((d) => d.url.includes("googleadservices")), false);
  assert.equal(deduped[0].url, "https://www.typescriptlang.org/docs/handbook/intro.html");
  // Independent host appears before second page from same host.
  const hostOrder = deduped.map((d) => new URL(d.url).hostname.replace(/^www\./, ""));
  assert.equal(new Set(hostOrder.slice(0, 3)).size, 3);
});

test("multilingual query cleaning, refinement, and single refinement hop on empty results", async (t) => {
  assert.equal(cleanSearchQuery("Search Google for latest React docs"), "latest React docs");
  assert.equal(cleanSearchQuery("गूगल पर खोजो भारत की राजधानी"), "भारत की राजधानी");
  assert.equal(cleanSearchQuery("ગૂગલ પર શોધો હવામાન"), "હવામાન");
  assert.equal(
    refineSearchQuery('Please explain the exact latest official "React Compiler" release notes website'),
    "React Compiler release notes",
  );

  clearSearchCache();
  const oldKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture-key";
  t.after(() => {
    clearSearchCache();
    if (oldKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = oldKey;
  });

  const queries = [];
  const plan = researchPlan({
    kind: "assistant",
    prompt: "search the web for exact latest official React Compiler release",
    files: [],
  });
  const out = await research(
    plan,
    "refine-scope",
    true,
    new AbortController().signal,
    () => {},
    {
      search: async (q) => {
        queries.push(q);
        if (queries.length === 1) {
          const { Problem } = await import("../src/server/security.ts");
          throw new Problem(422, "No usable public search results.");
        }
        return [{ url: "https://react.dev/learn", title: "React Docs", text: "React Compiler overview and release details." }];
      },
    },
  );
  assert.equal(queries.length, 2);
  assert.notEqual(queries[0], queries[1]);
  assert.match(out, /React Compiler/);
});

test("search supports pagination and excludeDomains without leaking ad results", async (t) => {
  clearSearchCache();
  const oldKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture-key";
  t.after(() => {
    clearSearchCache();
    if (oldKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = oldKey;
  });

  let capturedBody = null;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return Response.json({
      results: [
        { url: "https://example.org/p1", title: "Page 1", content: "First page result content." },
        { url: "https://example.net/p2", title: "Page 2", content: "Second page result content." },
        { url: "https://doubleclick.net/ad", title: "Ad", content: "Sponsored ad." },
      ],
    });
  });

  const res = await search("orivelo test pagination", new AbortController().signal, () => {}, false, {
    page: 2,
    maxResults: 1,
    excludeDomains: ["spam.example.com"],
  });
  assert.deepEqual(capturedBody.exclude_domains, ["spam.example.com"]);
  assert.equal(capturedBody.max_results, 2);
  assert.equal(res.length, 1);
  assert.equal(res[0].url, "https://example.net/p2");
});

test("HTTP error, soft 404, doc false-positive immunity, and Google sorry CAPTCHA detection", async () => {
  assert.equal(detectPageError({ status: 404, title: "Not Found" }).kind, "http_error");
  assert.equal(detectPageError({ status: 503, title: "Service Unavailable" }).kind, "unavailable");
  assert.equal(
    detectPageError({
      status: 200,
      title: "404 - Page Not Found",
      text: "Sorry, the page you are looking for does not exist.",
    }).kind,
    "soft_404",
  );
  // Technical docs discussing HTTP 404 must NOT be flagged as error pages.
  assert.equal(
    detectPageError({
      status: 200,
      url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/404",
      title: "404 Not Found - HTTP | MDN",
      text: "The HTTP 404 Not Found response status code indicates that the server cannot find the requested resource. ".repeat(15),
    }).isError,
    false,
  );

  // Google sorry anti-bot page triggers compliant stop (never bypass).
  assert.equal(
    detectUserIntervention({
      url: "https://www.google.com/sorry/index?continue=https://www.google.com/search",
      title: "About this page",
      visibleText: "Our systems have detected unusual traffic from your computer network.",
      forms: [],
    })?.kind,
    "captcha_detected",
  );

  // extractWebpage flags soft 404 without escalating to Chromium.
  const soft404 = await extractWebpage("https://example.com/missing", {
    fetchImpl: async () =>
      new Response("<html><head><title>404 Page Not Found</title></head><body><p>We couldn't find that page.</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  assert.equal(soft404.isError, true);
  assert.equal(soft404.errorKind, "soft_404");
  assert.equal(soft404.needsBrowser, false);
});

test("browser actions detect soft 404, sanitize trailing URL punctuation, and agent never marks failed goals completed", async () => {
  resetBrowserSessionStateForTests();
  resetBrowserTasksForTests();
  let activeUrl = "about:blank";
  let activeTitle = "Blank";
  let activeText = "";
  let firstResumeObserve = true;
  const navigatedUrls = [];

  const fakePage = {
    url: () => activeUrl,
    title: async () => activeTitle,
    setViewport: async () => {},
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async () => {},
    on: () => {},
    bringToFront: async () => {},
    close: async () => {},
    waitForNetworkIdle: async () => {},
    waitForNavigation: async () => null,
    mouse: { click: async () => {} },
    keyboard: { press: async () => {}, type: async () => {} },
    $: async () => null,
    goto: async (url) => {
      navigatedUrls.push(url);
      activeUrl = url;
      if (url.includes("missing")) {
        activeTitle = "404 - Page Not Found";
        activeText = "Sorry, this page does not exist.";
        return { ok: () => true, status: () => 200 };
      }
      activeTitle = "Recovered Docs";
      activeText = "Verified authoritative documentation content for Orivelo.";
      return { ok: () => true, status: () => 200 };
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("data-orivelo-ref") && src.includes("readyState")) {
        return {
          title: activeTitle,
          lang: "en",
          readyState: "complete",
          scrollY: 0,
          scrollHeight: 800,
          viewportWidth: 1024,
          viewportHeight: 680,
          visibleText: activeText,
          elements: [],
          forms: [],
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
            landmarks: ["main"],
          },
        };
      }
      return undefined;
    },
  };

  const fakeBrowser = {
    connected: true,
    sessionId: () => "cf-phase623",
    pages: async () => [fakePage],
    newPage: async () => fakePage,
    close: async () => {},
  };

  const session = await createOrRestoreBrowserSession("user-623", {
    launcher: { launch: async () => fakeBrowser },
  });
  const signal = new AbortController().signal;

  // Soft 404 navigation with trailing punctuation is sanitized and flagged navigation_failed.
  const navErr = await executeBrowserAction(
    session,
    { type: "navigate", url: "https://example.com/missing!" },
    { signal },
  );
  assert.equal(navErr.status, "navigation_failed");
  assert.equal(navErr.verified, false);
  assert.equal(navigatedUrls[0], "https://example.com/missing");

  // Agent refuses to mark unsuccessful soft-404 goal as completed.
  const failedRun = await runBrowserTask({
    taskId: "task-soft404",
    userId: "user-623",
    conversationId: "conv-1",
    goal: "Read https://example.com/missing",
    startUrls: ["https://example.com/missing"],
    signal,
    onProgress: () => {},
    sessionFactory: async () => session,
    closeSessionOnFinish: false,
    decider: async () => ({ done: true, summary: "Done!" }),
  });
  assert.equal(failedRun.task.status, "failed");
  assert.equal(failedRun.evidence.length, 0);

  // Cross-isolate pause/resume restores saved URL from about:blank and preserves plan/remainingSteps/evidence.
  const resumedSession = await createOrRestoreBrowserSession("user-623", {
    launcher: { launch: async () => fakeBrowser },
  });
  let pauseStep = 0;
  const pausedRun = await runBrowserTask({
    taskId: "task-resume-623",
    userId: "user-623",
    conversationId: "conv-1",
    goal: "Extract docs from example.com",
    startUrls: ["https://example.com/docs"],
    maxSteps: 5,
    signal,
    onProgress: () => {},
    sessionFactory: async () => resumedSession,
    closeSessionOnFinish: false,
    keepSessionAliveOnPause: true,
    decider: async () => {
      pauseStep += 1;
      if (pauseStep === 1) {
        return {
          plan: ["Open docs", "Extract details", "Summarize"],
          action: { type: "scroll", direction: "down" },
        };
      }
      if (pauseStep === 2) {
        await requestPauseBrowserTaskAsync("user-623", "task-resume-623");
        return { action: { type: "scroll", direction: "up" } };
      }
      return { done: true, summary: "Done" };
    },
  });
  assert.equal(pausedRun.task.status, "paused");

  // Simulate brand new Worker isolate launching a fresh browser stuck on about:blank.
  const freshIsolateSession = await createOrRestoreBrowserSession("user-623", {
    launcher: { launch: async () => fakeBrowser },
  });
  activeUrl = "about:blank";
  activeTitle = "Blank";
  activeText = "";
  let seenResumeInput = null;
  const resumedRun = await runBrowserTask({
    taskId: "task-resume-623",
    resumeTaskId: "task-resume-623",
    userId: "user-623",
    conversationId: "conv-1",
    goal: "Extract docs from example.com",
    signal,
    onProgress: () => {},
    sessionFactory: async () => {
      if (firstResumeObserve) {
        firstResumeObserve = false;
        activeUrl = "about:blank";
      }
      return freshIsolateSession;
    },
    decider: async (input) => {
      seenResumeInput = input;
      return { done: true, summary: "Verified restored docs after resume." };
    },
  });
  assert.equal(resumedRun.task.status, "completed");
  assert.equal(activeUrl, "https://example.com/docs");
  assert.equal(seenResumeInput.goal, "Extract docs from example.com");
  assert.deepEqual(seenResumeInput.plan, ["Open docs", "Extract details", "Summarize"]);
  assert.equal(seenResumeInput.remainingSteps, 3);
  assert.ok(seenResumeInput.evidenceSummary.length >= 1);
});

test("chat stop() and BrowserActivityCard synchronize cancellation status with database", () => {
  const useConv = readFileSync(
    new URL("../src/components/workspace/use-conversations.ts", import.meta.url),
    "utf8",
  );
  assert.match(useConv, /action:\s*"cancel"/);
  assert.match(useConv, /keepalive:\s*true/);
  assert.match(useConv, /\/api\/browser/);

  const card = readFileSync(
    new URL("../src/components/workspace/browser/browser-activity-card.tsx", import.meta.url),
    "utf8",
  );
  assert.match(card, /syncStatus/);
  assert.match(card, /currentStatus\s*===\s*"running"/);
});

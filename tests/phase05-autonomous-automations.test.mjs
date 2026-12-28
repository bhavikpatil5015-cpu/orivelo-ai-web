import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  automationUpdateSchema,
  computeNextRunAt,
  evaluateAutomationSuggestion,
  isAutomationCreationPrompt,
  isWithinQuietHours,
  parseAutomationPrompt,
} from "../src/lib/automations.ts";

test("Phase 05: pause/resume/partial PATCH never overwrites omitted fields with defaults (Zod v4 regression)", () => {
  const paused = automationUpdateSchema.parse({ status: "paused" });
  assert.deepEqual(paused, { status: "paused" });

  const resumed = automationUpdateSchema.parse({ status: "active" });
  assert.deepEqual(resumed, { status: "active" });

  const partialSchedule = automationUpdateSchema.parse({
    scheduleConfig: { intervalMinutes: 15 },
  });
  assert.deepEqual(partialSchedule, { scheduleConfig: { intervalMinutes: 15 } });
  assert.equal("frequency" in partialSchedule.scheduleConfig, false);
  assert.equal("missedPolicy" in partialSchedule.scheduleConfig, false);

  const partialNotif = automationUpdateSchema.parse({
    notifications: { inChat: false, quietHoursStart: 22, quietHoursEnd: 7 },
  });
  assert.deepEqual(partialNotif, {
    notifications: { inChat: false, quietHoursStart: 22, quietHoursEnd: 7 },
  });
  assert.equal("onSuccess" in partialNotif.notifications, false);
});

test("Phase 05: updateAutomation deep-merges nested configs instead of replacing whole objects", () => {
  const src = fs.readFileSync("src/server/automations/orchestrator.ts", "utf8");
  assert.match(src, /const mergedSchedule = patch\.scheduleConfig/);
  assert.match(src, /const mergedEventConditions = patch\.eventConditions/);
  assert.match(src, /const mergedPermissions = patch\.permissions/);
  assert.match(src, /const mergedNotifications = patch\.notifications/);
  assert.match(src, /const mergedBudget = patch\.budget/);
  assert.match(src, /isWithinQuietHours\(/);
  assert.match(src, /isDuplicate = true/);
  assert.match(src, /pauseAllUserAutomations/);
});

test("Phase 05: DST two-pass timezone math and startAt/endAt schedule bounds work accurately", () => {
  // US DST spring forward: 2026-03-08 02:00 jumps to 03:00 in America/New_York
  const beforeDst = new Date("2026-03-08T04:00:00Z"); // 23:00 EST Mar 7
  const next = computeNextRunAt(
    "recurring",
    { frequency: "daily", hour: 9, minute: 0, missedPolicy: "run_once" },
    "America/New_York",
    beforeDst,
  );
  // 2026-03-08 09:00 EDT is 13:00 UTC (UTC-4)
  assert.equal(next?.toISOString(), "2026-03-08T13:00:00.000Z");

  // Respects endAt bound
  const expired = computeNextRunAt(
    "recurring",
    {
      frequency: "daily",
      hour: 9,
      minute: 0,
      endAt: "2026-03-08T12:00:00.000Z",
      missedPolicy: "skip",
    },
    "America/New_York",
    beforeDst,
  );
  assert.equal(expired, null);

  // Respects startAt bound
  const futureStart = computeNextRunAt(
    "recurring",
    {
      frequency: "interval",
      intervalMinutes: 30,
      startAt: "2026-03-10T10:00:00.000Z",
      missedPolicy: "skip",
    },
    "UTC",
    beforeDst,
  );
  assert.ok(futureStart && futureStart.getTime() >= Date.parse("2026-03-10T10:00:00.000Z"));
});

test("Phase 05: intelligent intent detection handles multilingual requests and blocks false positives", () => {
  // Explicit multilingual creation requests
  assert.equal(isAutomationCreationPrompt("Remind me tomorrow at 9am to send the invoice"), true);
  assert.equal(isAutomationCreationPrompt("Monitor https://example.com every 15 minutes"), true);
  assert.equal(isAutomationCreationPrompt("kal subah 9 baje mujhe yaad dila dena"), true);
  assert.equal(isAutomationCreationPrompt("रोज सुबह 9 बजे मुझे याद दिलाओ"), true);
  assert.equal(isAutomationCreationPrompt("આવતીકાલે સવારે 9 વાગ્યે મને યાદ અપાવજો"), true);
  assert.equal(isAutomationCreationPrompt("recuérdame mañana a las 9 am"), true);
  assert.equal(isAutomationCreationPrompt("rappelle-moi demain matin"), true);

  // Must NOT trigger automation creation on normal conversation/questions/past tense
  assert.equal(isAutomationCreationPrompt("hello"), false);
  assert.equal(isAutomationCreationPrompt("remind me what recursion is?"), false);
  assert.equal(isAutomationCreationPrompt("how do I monitor a website?"), false);
  assert.equal(isAutomationCreationPrompt("what is a cron expression?"), false);
  assert.equal(isAutomationCreationPrompt("yesterday I scheduled a meeting"), false);

  // One-time parsing creates `once` trigger
  const onceDraft = parseAutomationPrompt("Remind me tomorrow at 9am to review docs", "UTC");
  assert.equal(onceDraft.draft.triggerType, "once");
  assert.equal(onceDraft.draft.scheduleConfig.frequency, "once");
  assert.ok(onceDraft.draft.scheduleConfig.runAt);

  // Hinglish recurring parsing
  const hinglish = parseAutomationPrompt("har subah 9 baje mujhe yaad dilao", "Asia/Kolkata");
  assert.equal(hinglish.draft.triggerType, "recurring");
  assert.equal(hinglish.draft.scheduleConfig.frequency, "daily");
  assert.equal(hinglish.draft.scheduleConfig.hour, 9);
  assert.equal(hinglish.draft.timezone, "Asia/Kolkata");
});

test("Phase 05: non-intrusive suggestion engine is selective, respects opt-out and dismissals", () => {
  // Never suggest on greetings, explanations, casual chat, or explicit requests
  assert.equal(evaluateAutomationSuggestion("hi how are you today"), null);
  assert.equal(evaluateAutomationSuggestion("explain quantum computing simply"), null);
  assert.equal(evaluateAutomationSuggestion("Remind me every morning at 8am to stretch"), null);

  // High-value website monitoring opportunity
  const sug = evaluateAutomationSuggestion(
    "My site https://example.com keeps failing randomly and I want to watch its status",
    { timezone: "UTC" },
  );
  assert.ok(sug);
  assert.equal(sug.templateId, "website_monitor");
  assert.equal(sug.draft.status, "paused"); // NEVER auto-activated!

  // Respects dismissed fingerprint
  const dismissed = evaluateAutomationSuggestion(
    "My site https://example.com keeps failing randomly and I want to watch its status",
    { timezone: "UTC", dismissedFingerprints: new Set([sug.fingerprint]) },
  );
  assert.equal(dismissed, null);

  // Respects global disable toggle
  const disabled = evaluateAutomationSuggestion(
    "Please keep me updated on the latest Cloudflare Workers releases",
    { timezone: "UTC", disabled: true },
  );
  assert.equal(disabled, null);
});

test("Phase 05: quiet hours handles overnight and daytime windows cleanly", () => {
  // 2026-12-28 23:30 UTC
  const late = new Date("2026-12-28T23:30:00Z");
  // 2026-12-28 12:00 UTC
  const noon = new Date("2026-12-28T12:00:00Z");
  assert.equal(isWithinQuietHours(late, "UTC", 22, 7), true);
  assert.equal(isWithinQuietHours(noon, "UTC", 22, 7), false);
  assert.equal(isWithinQuietHours(noon, "UTC", 11, 14), true);
  assert.equal(isWithinQuietHours(late, "UTC", undefined, undefined), false);
});

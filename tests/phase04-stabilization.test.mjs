import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { MAX_INSTRUCTIONS_CHARS, MAX_PROMPT_CHARS } from "../src/lib/workspace.ts";
import { job } from "../src/server/agent.ts";
import {
  buildOriveloSystemPrompt,
  detectUserLanguage,
} from "../src/lib/system-context.ts";

test("Phase 04: raised prompt limit aligns across client, agent schema, and live DB bounds", () => {
  assert.equal(MAX_PROMPT_CHARS, 48_000);
  assert.equal(MAX_INSTRUCTIONS_CHARS, 1_200);

  const validLong = job.safeParse({
    request: "00000000-0000-4000-8000-000000000001",
    kind: "assistant",
    prompt: "a".repeat(32_000),
    conversation: "conv-1",
    promptId: "msg-1",
  });
  assert.equal(validLong.success, true);

  const tooLong = job.safeParse({
    request: "00000000-0000-4000-8000-000000000001",
    kind: "assistant",
    prompt: "a".repeat(MAX_PROMPT_CHARS + 1),
    conversation: "conv-1",
    promptId: "msg-1",
  });
  assert.equal(tooLong.success, false);
});

test("Phase 04: /api/run uses 160 KiB body limit, UTF-8 byte guard, and zero-floor history budget", () => {
  const src = fs.readFileSync("src/app/api/run/route.ts", "utf8");
  assert.match(src, /body\(req,\s*job,\s*160 \* 1024\)/);
  assert.match(src, /promptBytes > 62_000/);
  assert.match(src, /const availableHistoryBytes = Math\.max\(\s*0,/);
  assert.match(src, /code:\s*"prompt_too_large"/);
});

test("Phase 04: /api/usage parallelizes account-wide Workers AI quota lookup", () => {
  const src = fs.readFileSync("src/app/api/usage/route.ts", "utf8");
  assert.match(src, /const \[recentUsage, exactCount, account, workersAiBound, accountQuota\] =\s*await Promise\.all\(/);
});

test("Phase 04: SSE client distinguishes empty completion from interrupted stream", () => {
  const src = fs.readFileSync("src/lib/orivelo-service.ts", "utf8");
  assert.match(src, /AI returned an empty response\. Please retry\./);
});

test("Phase 04: worldwide multilingual detection covers Indic, Arabic, Cyrillic, Greek, Hebrew, Thai, and CJK scripts", () => {
  const cases = [
    ["Explain recursion clearly", "english"],
    ["नमस्ते, आप कैसे हैं?", "hindi"],
    ["aaj ka mausam kaisa hai bhai", "hinglish"],
    ["કેમ છો? આજનો દિવસ કેવો છે?", "gujarati"],
    ["বাংলা ভাষায় একটি ছোট গল্প লিখুন", "bengali"],
    ["தமிழில் ஒரு விளக்கம் கொடுங்கள்", "tamil"],
    ["తెలుగులో సమాధానం ఇవ్వండి", "telugu"],
    ["ಕನ್ನಡದಲ್ಲಿ ಉತ್ತರಿಸಿ", "kannada"],
    ["മലയാളത്തിൽ വിശദീകരിക്കുക", "malayalam"],
    ["ਪੰਜਾਬੀ ਵਿੱਚ ਜਵਾਬ ਦਿਓ", "punjabi"],
    ["ଓଡ଼ିଆରେ ଉତ୍ତର ଦିଅନ୍ତୁ", "odia"],
    ["اشرح لي البرمجة ببساطة", "arabic"],
    ["Объясни квантовые вычисления", "cyrillic"],
    ["Εξήγησε τον αλγόριθμο", "greek"],
    ["הסבר לי על בינה מלאכותית", "hebrew"],
    ["อธิบายเรื่อง AI ให้หน่อย", "thai"],
    ["간단하게 설명해 주세요", "korean"],
    ["日本語で説明してください", "japanese"],
    ["请用中文简要解释", "chinese"],
  ];
  for (const [sample, expected] of cases) {
    assert.equal(detectUserLanguage(sample), expected, sample);
    const sys = buildOriveloSystemPrompt({
      mode: "assistant",
      prompt: sample,
      tools: { tavilyConfigured: true, browserEnabled: false },
    });
    assert.ok(sys.includes("Orivelo AI (assistant, Qwen 3.8 27B)"));
  }
});

test("Phase 04: legacy RPC lockdown migration revokes obsolete grants safely in PostgreSQL", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create function public.studio_push(text, text, bigint, jsonb, boolean) returns bigint language sql as $$ select 1::bigint $$;
      create function public.engine_task(text, uuid, text, bigint, jsonb, uuid) returns text language sql as $$ select 'ok' $$;
      create function public.project_checkpoint_upsert(text, text, text, jsonb) returns void language sql as $$ select $$;
      create table public.studio_projects (id text primary key);
      grant execute on function public.studio_push(text, text, bigint, jsonb, boolean) to authenticated;
      grant execute on function public.engine_task(text, uuid, text, bigint, jsonb, uuid) to authenticated;
      grant execute on function public.project_checkpoint_upsert(text, text, text, jsonb) to authenticated;
      grant insert, update, delete on table public.studio_projects to authenticated;
    `);
    const sql = fs.readFileSync(
      "supabase/migrations/20261228180000_phase04_legacy_rpc_lockdown.sql",
      "utf8",
    );
    await db.exec(sql);

    const fnCheck = await db.query(`
      select
        has_function_privilege('authenticated', 'public.studio_push(text, text, bigint, jsonb, boolean)', 'EXECUTE') as studio_exec,
        has_function_privilege('authenticated', 'public.engine_task(text, uuid, text, bigint, jsonb, uuid)', 'EXECUTE') as engine_exec,
        has_function_privilege('authenticated', 'public.project_checkpoint_upsert(text, text, text, jsonb)', 'EXECUTE') as ckpt_exec,
        has_table_privilege('authenticated', 'public.studio_projects', 'INSERT') as studio_ins,
        has_table_privilege('authenticated', 'public.studio_projects', 'UPDATE') as studio_upd,
        has_table_privilege('authenticated', 'public.studio_projects', 'DELETE') as studio_del
    `);
    assert.deepEqual(fnCheck.rows[0], {
      studio_exec: false,
      engine_exec: false,
      ckpt_exec: false,
      studio_ins: false,
      studio_upd: false,
      studio_del: false,
    });
    // Idempotency check
    await db.exec(sql);
  } finally {
    await db.close();
  }
});

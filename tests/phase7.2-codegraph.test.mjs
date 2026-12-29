import assert from "node:assert/strict";
import test from "node:test";

import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import { execute } from "../src/server/agent.ts";

function makeFile(path, content, language = "typescript") {
  return {
    id: `id:${path}`,
    projectId: "proj-1",
    path,
    kind: "file",
    language,
    content,
    byteSize: content.length,
    contentHash: `h:${content.length}`,
    revision: 1,
    updatedAt: "2026-12-29T00:00:00Z",
    loaded: true,
  };
}

test("Phase 7.2: CodeGraph indexes TS/React, Python, SQL, package.json and traces cross-file dependencies", async () => {
  const graph = new ProjectCodeGraph();
  const files = [
    makeFile(
      "package.json",
      JSON.stringify({
        dependencies: { next: "16.5.3", react: "19.0.0", zod: "4.0.0" },
      }),
      "json",
    ),
    makeFile(
      "src/lib/auth.ts",
      `import { z } from "zod";\nexport interface UserSession { id: string; }\nexport function verifySession(token: string) { return z.string().parse(token); }`,
      "typescript",
    ),
    makeFile(
      "src/app/api/profile/route.ts",
      `import { verifySession } from "@/lib/auth";\nexport async function GET(req: Request) { return verifySession("tok"); }`,
      "typescript",
    ),
    makeFile(
      "src/components/ProfileCard.tsx",
      `"use client";\nimport type { UserSession } from "../lib/auth";\nexport function ProfileCard({ user }: { user: UserSession }) { return null; }`,
      "tsx",
    ),
    makeFile(
      "supabase/migrations/001_users.sql",
      `CREATE TABLE public.user_profiles (id uuid primary key);\nCREATE POLICY profiles_own ON public.user_profiles FOR SELECT USING (true);`,
      "sql",
    ),
    makeFile(
      "scripts/worker.py",
      `import json\nfrom dataclasses import dataclass\ndef run_sync(items): return json.dumps(items)`,
      "python",
    ),
    makeFile(".env.local", `SUPABASE_SECRET_KEY=super_secret_do_not_leak`, "plaintext"),
  ];

  await graph.indexProject("proj-1", files);

  // Symbol search
  const syms = await graph.findSymbols("proj-1", "verifySession");
  assert.equal(syms.length, 1);
  assert.equal(syms[0].path, "src/lib/auth.ts");

  // Context retrieval for auth/API question + active file proximity
  const intel = graph.retrieveRelevantContext(
    "proj-1",
    "Where is user session authentication verified in the API?",
    { activeFilePath: "src/app/api/profile/route.ts" },
  );
  assert.match(intel.architectureSummary, /Next\.js/);
  assert.match(intel.architectureSummary, /React/);
  assert.match(intel.architectureSummary, /Zod/);
  assert.equal(intel.diagnostics.length, 0);

  const authFile = intel.relevantFiles.find((f) => f.path === "src/lib/auth.ts");
  assert.ok(authFile, "src/lib/auth.ts should be retrieved");
  assert.ok(authFile.importedBy.includes("src/app/api/profile/route.ts"));
  assert.ok(authFile.importedBy.includes("src/components/ProfileCard.tsx"));

  // Sensitive .env.local must NEVER be returned in automatic retrieval
  assert.equal(
    intel.relevantFiles.some((f) => f.path === ".env.local"),
    false,
  );
});

test("Phase 7.2: CodeGraph detects broken imports, undeclared packages, cycles, and updates incrementally", async () => {
  const graph = new ProjectCodeGraph();
  await graph.indexProject("proj-2", [
    makeFile("package.json", JSON.stringify({ dependencies: { react: "19.0.0" } }), "json"),
    makeFile(
      "src/a.ts",
      `import { b } from "./b";\nimport { missing } from "./does-not-exist";\nimport axios from "axios";\nexport const a = b + 1;`,
    ),
    makeFile("src/b.ts", `import { a } from "./a";\nexport const b = 1;`),
  ]);

  const diags = graph.analyzeDiagnostics("proj-2");
  assert.ok(diags.some((d) => d.kind === "broken_import" && d.target === "./does-not-exist"));
  assert.ok(diags.some((d) => d.kind === "undeclared_dependency" && d.target === "axios"));
  assert.ok(diags.some((d) => d.kind === "circular_dependency"));

  // Incremental rename & fix removes broken import
  await graph.indexFile("proj-2", "src/does-not-exist.ts", "export const missing = 42;");
  await graph.renamePath("proj-2", "src/does-not-exist.ts", "src/real.ts");
  await graph.indexFile(
    "proj-2",
    "src/a.ts",
    `import { missing } from "./real";\nexport const a = missing;`,
  );
  const afterFix = graph.analyzeDiagnostics("proj-2");
  assert.equal(afterFix.some((d) => d.kind === "broken_import"), false);

  await graph.removeFile("proj-2", "src/real.ts");
  const afterDelete = graph.analyzeDiagnostics("proj-2");
  assert.ok(afterDelete.some((d) => d.kind === "broken_import" && d.target === "./real"));
});

test("Phase 7.2: agent.execute injects CodeGraph summary, diagnostics, and relevant files in Assistant & Agent modes", async () => {
  let capturedUser = "";
  await execute(
    {
      request: "00000000-0000-4000-8000-000000000099",
      kind: "assistant",
      prompt: "Why is src/a.ts failing to import ./missing?",
      conversation: "conv-1",
      promptId: "p-1",
      files: [],
      structured: false,
      clientContext: {
        editorContext: {
          projectId: "proj-2",
          projectName: "DemoApp",
          activeFilePath: "src/a.ts",
          projectSummary: "Files: 2 (shared:2)\nStack: TypeScript",
          diagnostics: ['src/a.ts:1 imports "./missing" which was not found in the project.'],
          relevantFiles: [
            {
              path: "src/a.ts",
              language: "typescript",
              role: "shared",
              reason: "active file, has diagnostic",
              exports: ["a"],
              imports: ["./missing"],
              importedBy: [],
              snippet: 'import { x } from "./missing";',
            },
          ],
        },
      },
    },
    [],
    [],
    "",
    AbortSignal.timeout(5000),
    async (_label, messages) => {
      capturedUser = messages[messages.length - 1]?.content ?? "";
      return "ok";
    },
    true,
  );

  assert.match(capturedUser, /\[PROJECT CODEGRAPH SUMMARY\]/);
  assert.match(capturedUser, /\[DETECTED DIAGNOSTICS\]/);
  assert.match(capturedUser, /\[CODEGRAPH RELEVANT FILE\] src\/a\.ts/);
});

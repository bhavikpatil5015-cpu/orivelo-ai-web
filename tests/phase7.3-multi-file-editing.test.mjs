import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import {
  applyPatchHunks,
  computeLineDiff,
  isSensitiveFilePath,
  prepareMultiFileProposal,
} from "../src/lib/editor/patch-engine.ts";
import { parseEditorEvent } from "../src/lib/editor/events.ts";
import { parseEditorCommand } from "../src/lib/editor/agent-tools.ts";
import {
  idbDeleteCheckpoint,
  idbListCheckpoints,
  idbPutCheckpoint,
} from "../src/lib/editor/indexeddb.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";

function makeFile(path, content, opts = {}) {
  return {
    id: opts.id ?? `id-${path}`,
    projectId: opts.projectId ?? "11111111-1111-4111-8111-111111111111",
    path,
    kind: "file",
    language: opts.language ?? (path.endsWith(".tsx") ? "tsx" : "typescript"),
    content,
    byteSize: Buffer.byteLength(content, "utf8"),
    contentHash: "h",
    revision: opts.revision ?? 1,
    updatedAt: "2026-12-29T00:00:00.000Z",
    loaded: true,
    dirty: Boolean(opts.dirty),
  };
}

test("Phase 7.3: computeLineDiff and applyPatchHunks patch precisely without full rewrites", () => {
  const original = [
    "export function add(a: number, b: number) {",
    "  return a + b;",
    "}",
    "",
    "export function mul(a: number, b: number) {",
    "  return a * b;",
    "}",
  ].join("\n");

  const patched = applyPatchHunks(original, [
    {
      search: "export function add(a: number, b: number) {\n  return a + b;\n}",
      replace:
        "export function add(a: number, b: number, c = 0) {\n  return a + b + c;\n}",
    },
  ]);
  assert.equal(patched.ok, true);
  assert.match(patched.content, /return a \+ b \+ c;/);
  assert.match(patched.content, /export function mul/);

  const diff = computeLineDiff(original, patched.content);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 2);
  assert.equal(diff.hunks.length, 1);

  // Re-applying via unified FileDiffHunk works too
  const viaUnified = applyPatchHunks(original, diff.hunks);
  assert.equal(viaUnified.ok, true);
  assert.equal(viaUnified.content, patched.content);

  // Mismatched search block fails cleanly
  const badPatch = applyPatchHunks(original, [
    { search: "nonexistentFunction()", replace: "x()" },
  ]);
  assert.equal(badPatch.ok, false);
});

test("Phase 7.3: multi-file proposal integrates CodeGraph impact analysis and all operations", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const files = [
    makeFile(
      "src/lib/math.ts",
      "export function sum(a: number, b: number) {\n  return a + b;\n}\n",
      { projectId, revision: 3 },
    ),
    makeFile(
      "src/app/page.tsx",
      'import { sum } from "../lib/math";\nexport default function Page() {\n  return <div>{sum(1, 2)}</div>;\n}\n',
      { projectId, revision: 2 },
    ),
    makeFile("src/old.ts", "export const legacy = true;\n", { projectId }),
    makeFile("src/unused.ts", "export const dead = 1;\n", { projectId }),
  ];

  const graph = new ProjectCodeGraph();
  await graph.indexProject(projectId, files);

  const proposal = prepareMultiFileProposal({
    proposalId: "prop-1",
    projectId,
    projectRevision: 5,
    summary: "Extend sum(), add stats.ts, rename old.ts, remove unused.ts",
    files,
    codeGraph: graph,
    changes: [
      {
        path: "src/lib/math.ts",
        operation: "modify",
        hunks: [
          {
            search: "export function sum(a: number, b: number) {\n  return a + b;\n}",
            replace:
              "export function sum(...nums: number[]) {\n  return nums.reduce((a, b) => a + b, 0);\n}",
          },
        ],
        expectedRevision: 3,
      },
      {
        path: "src/lib/stats.ts",
        operation: "create",
        proposedContent:
          'import { sum } from "./math";\nexport function avg(nums: number[]) {\n  return nums.length ? sum(...nums) / nums.length : 0;\n}\n',
      },
      {
        path: "src/old.ts",
        operation: "rename",
        targetPath: "src/legacy.ts",
      },
      {
        path: "src/unused.ts",
        operation: "delete",
      },
    ],
  });

  assert.equal(proposal.conflicts?.length ?? 0, 0);
  assert.equal(proposal.prepared?.length, 4);

  const mathChange = proposal.prepared.find((c) => c.path === "src/lib/math.ts");
  assert.ok(mathChange);
  assert.equal(mathChange.selected, true);
  assert.ok(mathChange.impactedBy?.includes("src/app/page.tsx"));
  assert.match(mathChange.proposedContent, /nums\.reduce/);
});

test("Phase 7.3: conflict detection & security guardrails block dirty, concurrent, sensitive, traversal & cross-project edits", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const otherProjectId = "22222222-2222-4222-8222-222222222222";
  const files = [
    makeFile("src/dirty.ts", "const x = 1;\n", { projectId, dirty: true, revision: 2 }),
    makeFile("src/concurrent.ts", "const y = 2;\n", { projectId, revision: 5 }),
  ];

  // Cross-project blocked
  const cross = prepareMultiFileProposal({
    proposalId: "p-cross",
    projectId,
    proposalProjectId: otherProjectId,
    projectRevision: 1,
    summary: "Cross project",
    files,
    changes: [{ path: "src/dirty.ts", operation: "modify", proposedContent: "x" }],
  });
  assert.ok(cross.conflicts?.some((c) => c.kind === "invalid_path"));
  assert.equal(cross.prepared?.length, 0);

  // Dirty + revision mismatch + sensitive + traversal
  const guarded = prepareMultiFileProposal({
    proposalId: "p-guard",
    projectId,
    projectRevision: 1,
    summary: "Guarded",
    files,
    changes: [
      {
        path: "src/dirty.ts",
        operation: "modify",
        hunks: [{ search: "const x = 1;", replace: "const x = 2;" }],
      },
      {
        path: "src/concurrent.ts",
        operation: "modify",
        hunks: [{ search: "const y = 2;", replace: "const y = 3;" }],
        expectedRevision: 3,
      },
      {
        path: ".env.local",
        operation: "create",
        proposedContent: "SECRET=123",
      },
      {
        path: "../outside.ts",
        operation: "create",
        proposedContent: "bad",
      },
    ],
  });

  const kinds = new Set((guarded.conflicts ?? []).map((c) => c.kind));
  assert.ok(kinds.has("unsaved_local_changes"));
  assert.ok(kinds.has("revision_mismatch"));
  assert.ok(kinds.has("sensitive_file"));
  assert.ok(kinds.has("invalid_path"));
  assert.equal(isSensitiveFilePath("config/credentials.json"), true);
  assert.equal(isSensitiveFilePath("src/auth/login.ts"), false);
});

test("Phase 7.3: events, agent commands, checkpoints, and system prompt integration", async () => {
  const evt = parseEditorEvent(
    JSON.stringify({
      type: "propose_edits",
      summary: "Refactor helper",
      changes: [
        {
          path: "src/a.ts",
          operation: "modify",
          hunks: [{ search: "old()", replace: "newFn()" }],
        },
      ],
    }),
  );
  assert.ok(evt);
  assert.equal(evt.type, "propose_edits");

  // Traversal in propose_edits is rejected
  const badEvt = parseEditorEvent(
    JSON.stringify({
      type: "propose_edits",
      changes: [{ path: "../evil.ts", operation: "create", content: "x" }],
    }),
  );
  assert.equal(badEvt, null);

  // parseEditorCommand supports rename and delete, ignores tutorials
  const ren = parseEditorCommand("rename file src/a.ts to src/b.ts");
  assert.deepEqual(ren, { tool: "rename_file", oldPath: "src/a.ts", newPath: "src/b.ts" });
  const del = parseEditorCommand("delete file src/old.ts");
  assert.deepEqual(del, { tool: "delete_file", path: "src/old.ts" });
  assert.equal(parseEditorCommand("how do I delete a file in TypeScript?"), null);

  // Checkpoint persistence round-trip
  const userId = "user-73";
  const projectId = "proj-73";
  await idbPutCheckpoint({
    id: "cp-1",
    userId,
    projectId,
    summary: "Before refactor",
    entries: [
      {
        path: "src/a.ts",
        existed: true,
        kind: "file",
        language: "typescript",
        content: "const a = 1;",
        revision: 1,
      },
    ],
    createdAt: "2026-12-29T10:00:00.000Z",
  });
  const list = await idbListCheckpoints(userId, projectId);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "cp-1");
  await idbDeleteCheckpoint(userId, projectId, "cp-1");
  const afterDel = await idbListCheckpoints(userId, projectId);
  assert.equal(afterDel.length, 0);

  // System prompt mentions propose_edits and CodeGraph
  const sys = buildOriveloSystemPrompt({
    mode: "agent",
    prompt: "Update math.ts",
    tools: {
      tavilyConfigured: false,
      browserEnabled: false,
      supabaseConfigured: false,
    },
    editorContext: { projectName: "Demo", activeFilePath: "src/lib/math.ts" },
  });
  assert.match(sys, /propose_edits/);
  assert.match(sys, /CodeGraph/);

  // Mobile coding workspace check in layout.tsx
  const layoutSrc = readFileSync("src/components/workspace/layout.tsx", "utf8");
  assert.match(layoutSrc, /if \(isMobileEditor\) setCodingPane\("editor"\)/);
  assert.match(layoutSrc, /if \(isMobileEditor\) setCodingPane\("chat"\)/);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

import {
  buildFileTree,
  detectLanguageFromPath,
  remapMovedPath,
  validateEditorPath,
} from "../src/lib/editor/paths.ts";
import {
  detectEditorIntent,
  parseEditorEvent,
  shouldAutoOpenEditor,
} from "../src/lib/editor/events.ts";
import {
  computeLayoutMode,
  initialWorkspacePanelState,
  workspacePanelReducer,
} from "../src/lib/editor/workspace-state.ts";
import {
  crc32,
  exportProjectToZip,
  importProjectFromZip,
} from "../src/lib/editor/zip.ts";
import { buildTemplateFiles } from "../src/lib/editor/templates.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";
import { execute } from "../src/server/agent.ts";
import { parseEditorCommand } from "../src/lib/editor/agent-tools.ts";

test("validateEditorPath blocks traversal, unsafe chars, reserved names, and excessive depth", () => {
  assert.deepEqual(validateEditorPath("src/index.ts"), { ok: true, path: "src/index.ts" });
  assert.deepEqual(validateEditorPath("README.md"), { ok: true, path: "README.md" });
  assert.equal(validateEditorPath("../secret.txt").ok, false);
  assert.equal(validateEditorPath("src/../secret.txt").ok, false);
  assert.equal(validateEditorPath("/etc/passwd").ok, false);
  assert.equal(validateEditorPath("src\\index.ts").ok, false);
  assert.equal(validateEditorPath("src/index.ts/").ok, false);
  assert.equal(validateEditorPath("C:windows/system.ini").ok, false);
  assert.equal(validateEditorPath("src/CON.txt").ok, false);
  assert.equal(validateEditorPath("src/file\0.ts").ok, false);
  assert.equal(validateEditorPath("a/b/c/d/e/f/g/h/i/j/k/l/m.ts").ok, false);
  assert.equal(validateEditorPath("src/trailing.").ok, false);
});

test("detectLanguageFromPath, remapMovedPath, and buildFileTree handle common languages and sorting", () => {
  assert.equal(detectLanguageFromPath("src/app.ts"), "typescript");
  assert.equal(detectLanguageFromPath("src/App.tsx"), "tsx");
  assert.equal(detectLanguageFromPath("main.js"), "javascript");
  assert.equal(detectLanguageFromPath("Button.jsx"), "jsx");
  assert.equal(detectLanguageFromPath("script.py"), "python");
  assert.equal(detectLanguageFromPath("index.html"), "html");
  assert.equal(detectLanguageFromPath("styles.css"), "css");
  assert.equal(detectLanguageFromPath("package.json"), "json");
  assert.equal(detectLanguageFromPath("schema.sql"), "sql");
  assert.equal(detectLanguageFromPath("README.md"), "markdown");

  assert.equal(remapMovedPath("src/a/b.ts", "src/a", "lib/x"), "lib/x/b.ts");
  assert.equal(remapMovedPath("src/ab.ts", "src/a", "lib/x"), "src/ab.ts");

  const tree = buildFileTree([
    { id: "1", projectId: "p", path: "README.md", kind: "file", language: "markdown", content: "", byteSize: 0, contentHash: "", revision: 1, updatedAt: "" },
    { id: "2", projectId: "p", path: "src/index.ts", kind: "file", language: "typescript", content: "", byteSize: 0, contentHash: "", revision: 1, updatedAt: "" },
    { id: "3", projectId: "p", path: "app.css", kind: "file", language: "css", content: "", byteSize: 0, contentHash: "", revision: 1, updatedAt: "" },
  ]);
  assert.equal(tree[0].name, "src");
  assert.equal(tree[0].kind, "folder");
  assert.equal(tree[1].name, "app.css");
  assert.equal(tree[2].name, "README.md");
});

test("editor event validation and intent detection stay strict and safe", () => {
  assert.deepEqual(
    parseEditorEvent(JSON.stringify({ type: "open_file", path: "src/index.ts", line: 12 })),
    { type: "open_file", path: "src/index.ts", line: 12 },
  );
  assert.equal(
    parseEditorEvent(JSON.stringify({ type: "open_file", path: "../../etc/passwd" })),
    null,
  );
  assert.equal(
    parseEditorEvent(JSON.stringify({ type: "exec_shell", command: "rm -rf /" })),
    null,
  );
  assert.equal(parseEditorEvent("{broken json"), null);

  assert.equal(detectEditorIntent("What is the weather in Tokyo?"), "general_chat");
  assert.equal(shouldAutoOpenEditor("general_chat"), false);

  assert.equal(detectEditorIntent("Create a new TypeScript app with login"), "project_creation");
  assert.equal(shouldAutoOpenEditor("project_creation"), true);

  assert.equal(detectEditorIntent("Debug this TypeError in my function"), "debugging");
  assert.equal(shouldAutoOpenEditor("debugging"), true);

  assert.equal(detectEditorIntent("Edit src/index.ts to export greet"), "file_editing");
  assert.equal(shouldAutoOpenEditor("file_editing"), true);
});

test("workspace state controller respects manual lock/close and classifies all breakpoints", () => {
  let state = initialWorkspacePanelState;

  // Unlocked + no manual close -> auto-opens for project creation
  state = workspacePanelReducer(state, { type: "APPLY_INTENT", intent: "project_creation", autoOpen: true });
  assert.equal(state.panelOpen, true);

  // Manual close sets manualOverride='closed' -> next intent MUST NOT override!
  state = workspacePanelReducer(state, { type: "SET_OPEN", open: false, manual: true });
  assert.equal(state.panelOpen, false);
  state = workspacePanelReducer(state, { type: "APPLY_INTENT", intent: "debugging", autoOpen: true });
  assert.equal(state.panelOpen, false);

  // Manual open + lock -> never auto-overridden
  state = workspacePanelReducer(state, { type: "SET_OPEN", open: true, manual: true });
  state = workspacePanelReducer(state, { type: "SET_LOCKED", locked: true });
  assert.equal(state.panelLocked, true);

  // Multi-file tabs + rename + delete subtree
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "src/a.ts" });
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "src/b.ts" });
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "README.md" });
  state = workspacePanelReducer(state, { type: "RENAME_PATH", oldPath: "src", newPath: "lib" });
  assert.deepEqual(state.openFilePaths, ["lib/a.ts", "lib/b.ts", "README.md"]);
  state = workspacePanelReducer(state, { type: "DELETE_PATH", path: "lib" });
  assert.deepEqual(state.openFilePaths, ["README.md"]);
  assert.equal(state.activeFilePath, "README.md");

  // Breakpoint verification across 360, 390, 412, 768, 1024, 1440, 1920
  assert.equal(computeLayoutMode(360, 740), "mobile-portrait");
  assert.equal(computeLayoutMode(390, 844), "mobile-portrait");
  assert.equal(computeLayoutMode(412, 915), "mobile-portrait");
  assert.equal(computeLayoutMode(768, 1024), "tablet");
  assert.equal(computeLayoutMode(844, 390), "mobile-landscape-split");
  assert.equal(computeLayoutMode(1024, 768), "laptop");
  assert.equal(computeLayoutMode(1440, 900), "large-desktop");
  assert.equal(computeLayoutMode(1920, 1080), "large-desktop");
});

test("ZIP export and import round-trip safely and reject tampered/unsafe archives", async () => {
  const starter = buildTemplateFiles("typescript", "DemoApp").map((f) => ({
    path: `DemoApp/${f.path}`,
    content: f.content,
  }));
  starter.push({ path: "DemoApp/docs/नमस्ते.md", content: "# नमस्ते\nMultilingual UTF-8 content." });

  const archive = await exportProjectToZip(starter);
  assert.ok(archive.byteLength > 100);

  const imported = await importProjectFromZip(archive);
  assert.equal(imported.files.length, starter.length);
  assert.equal(imported.skipped.length, 0);
  // Common top-level wrapper folder stripped automatically
  assert.ok(imported.files.some((f) => f.path === "src/index.ts"));
  assert.ok(imported.files.some((f) => f.path === "docs/नमस्ते.md"));

  // Corrupted file payload byte must fail CRC32 integrity check
  const tampered = new Uint8Array(archive);
  tampered[50] ^= 0xff;
  await assert.rejects(() => importProjectFromZip(tampered));

  // Verify CRC32 determinism
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);

  // Empty buffer must fail
  await assert.rejects(() => importProjectFromZip(new Uint8Array(0)));
});

test("editor SQL migration enforces strict per-user RLS, ownership, revisions, rename & delete", async () => {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create role anon;
    create role authenticated;
    create table auth.users (id uuid primary key);
    insert into auth.users values
      ('00000000-0000-4000-8000-00000000000a'),
      ('00000000-0000-4000-8000-00000000000b');
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
  `);

  const sql = fs.readFileSync(
    "supabase/migrations/20261229140000_editor_foundation.sql",
    "utf8",
  );
  await db.exec(sql);

  // Act as User A
  await db.exec(`
    set role authenticated;
    set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000a';
  `);
  const projRes = await db.query(
    `insert into public.editor_projects (user_id, name) values (auth.uid(), 'Alpha') returning id`,
  );
  const projectId = projRes.rows[0].id;

  const save1 = await db.query(
    `select * from public.editor_save_file($1, 'src/index.ts', 'file', 'const x = 1;', 'typescript', 'h1', null, 'init')`,
    [projectId],
  );
  assert.equal(save1.rows[0].file_revision, 1);

  const save2 = await db.query(
    `select * from public.editor_save_file($1, 'src/index.ts', 'file', 'const x = 2;', 'typescript', 'h2', 1, 'update')`,
    [projectId],
  );
  assert.equal(save2.rows[0].file_revision, 2);

  // Stale expected_revision must fail with conflict
  await assert.rejects(() =>
    db.query(
      `select * from public.editor_save_file($1, 'src/index.ts', 'file', 'stale', 'typescript', 'h3', 1, 'stale')`,
      [projectId],
    ),
  );

  // Revision snapshot recorded
  const revs = await db.query(`select revision, content from public.editor_file_revisions`);
  assert.equal(revs.rows.length, 1);
  assert.equal(revs.rows[0].revision, 1);
  assert.equal(revs.rows[0].content, "const x = 1;");

  // Path traversal blocked by CHECK & RPC
  await assert.rejects(() =>
    db.query(
      `select * from public.editor_save_file($1, '../evil.ts', 'file', 'bad', 'typescript', 'hb', null, '')`,
      [projectId],
    ),
  );

  // Rename folder subtree
  await db.query(
    `select * from public.editor_save_file($1, 'src', 'folder', '', 'plaintext', '', null, '')`,
    [projectId],
  );
  const moved = await db.query(
    `select * from public.editor_rename_path($1, 'src', 'lib')`,
    [projectId],
  );
  assert.equal(moved.rows[0].moved_count, 2);

  // Act as User B — MUST NOT see or touch User A's project/files
  await db.exec(`set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000b';`);
  const seenProjects = await db.query(`select * from public.editor_projects`);
  const seenFiles = await db.query(`select * from public.editor_files`);
  assert.equal(seenProjects.rows.length, 0);
  assert.equal(seenFiles.rows.length, 0);

  await assert.rejects(() =>
    db.query(
      `select * from public.editor_save_file($1, 'hack.ts', 'file', 'evil', 'typescript', 'he', null, '')`,
      [projectId],
    ),
  );

  // User A can cleanly delete subtree
  await db.exec(`set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000a';`);
  const deleted = await db.query(
    `select * from public.editor_delete_path($1, 'lib')`,
    [projectId],
  );
  assert.equal(deleted.rows[0].deleted_count, 2);

  // --- Cross-user revision ownership & quota bypass tests ---
  const ownerFile = await db.query(
    `select * from public.editor_save_file($1, 'secret.txt', 'file', 'owner data', 'plaintext', 'ho1', null, 'init')`,
    [projectId],
  );
  const ownerFileId = ownerFile.rows[0].file_id;

  // Act as User B with User B's own project, attempt to attach a revision to User A's file_id
  await db.exec(`set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000b';`);
  const projB = await db.query(
    `insert into public.editor_projects (user_id, name) values (auth.uid(), 'Beta') returning id`,
  );
  const projectBId = projB.rows[0].id;

  await assert.rejects(
    () =>
      db.query(
        `insert into public.editor_file_revisions (file_id, project_id, user_id, revision, content, byte_size, content_hash, summary)
         values ($1, $2, auth.uid(), 99, 'spoofed', 7, 'bad', 'cross-user')`,
        [ownerFileId, projectBId],
      ),
    /foreign key|violates/i,
  );

  // Spoofed byte_size must be blocked by CHECK constraint
  await assert.rejects(
    () =>
      db.query(
        `insert into public.editor_files (project_id, user_id, path, kind, language, content, byte_size)
         values ($1, auth.uid(), 'spoof.txt', 'file', 'plaintext', 'hello world', 0)`,
        [projectBId],
      ),
    /byte_size|check/i,
  );

  // Project storage quota bypass via UPDATE growing files past 20 MiB MUST fail
  const chunk = "a".repeat(524288); // 512 KiB
  for (let i = 0; i < 40; i++) {
    await db.query(
      `select * from public.editor_save_file($1, $2, 'file', 'x', 'plaintext', 'hx', null, '')`,
      [projectBId, `f${i}.txt`],
    );
  }
  await db.query(
    `select * from public.editor_save_file($1, 'overflow.txt', 'file', 'x', 'plaintext', 'hx', null, '')`,
    [projectBId],
  );
  for (let i = 0; i < 39; i++) {
    await db.query(
      `select * from public.editor_save_file($1, $2, 'file', $3, 'plaintext', 'hc', 1, 'grow')`,
      [projectBId, `f${i}.txt`, chunk],
    );
  }
  // 40th full 512 KiB file plus existing bytes exceeds 20 MiB (20,971,520 bytes)
  await assert.rejects(
    () =>
      db.query(
        `select * from public.editor_save_file($1, 'f39.txt', 'file', $2, 'plaintext', 'hc', 1, 'grow')`,
        [projectBId, chunk],
      ),
    /editor_project_size_limit/,
  );

  // Revision pruning trigger bounds revisions to max 20 even on direct inserts
  const revTestFile = await db.query(
    `select * from public.editor_save_file($1, 'hist.txt', 'file', 'v0', 'plaintext', 'h0', null, '')`,
    [projectBId],
  );
  const revTestFileId = revTestFile.rows[0].file_id;
  for (let r = 1; r <= 25; r++) {
    const content = `v${r}`;
    await db.query(
      `insert into public.editor_file_revisions (file_id, project_id, user_id, revision, content, byte_size, content_hash, summary)
       values ($1, $2, auth.uid(), $3, $4, octet_length($4), 'hr', 'direct')`,
      [revTestFileId, projectBId, r, content],
    );
  }
  const revCount = await db.query(
    `select count(*)::int as cnt from public.editor_file_revisions where file_id = $1`,
    [revTestFileId],
  );
  assert.equal(revCount.rows[0].cnt, 20);
});

test("parseEditorCommand handles all 7 validated agent tools and ignores tutorials", () => {
  assert.deepEqual(parseEditorCommand("Create project name is hello"), {
    tool: "create_project",
    name: "hello",
    template: "typescript",
  });
  assert.deepEqual(parseEditorCommand("create a new python project named data-lab"), {
    tool: "create_project",
    name: "data-lab",
    template: "python",
  });
  assert.deepEqual(parseEditorCommand("open project hello"), {
    tool: "open_project",
    name: "hello",
  });
  assert.deepEqual(parseEditorCommand("list files"), { tool: "list_files" });
  assert.deepEqual(parseEditorCommand("create file src/utils.ts"), {
    tool: "create_file",
    path: "src/utils.ts",
    kind: "file",
    content: "",
  });
  assert.deepEqual(parseEditorCommand("read file src/index.ts"), {
    tool: "read_file",
    path: "src/index.ts",
  });
  assert.deepEqual(
    parseEditorCommand("edit file src/index.ts\n```ts\nexport const ok = true;\n```"),
    {
      tool: "edit_file",
      path: "src/index.ts",
      content: "export const ok = true;\n",
    },
  );
  assert.deepEqual(parseEditorCommand("save changes"), { tool: "save_file" });
  assert.deepEqual(parseEditorCommand("save file src/index.ts"), {
    tool: "save_file",
    path: "src/index.ts",
  });

  // Path traversal MUST be rejected
  assert.equal(parseEditorCommand("create file ../secret.txt"), null);
  assert.equal(parseEditorCommand("read file /etc/passwd"), null);

  // Tutorials & general questions MUST NOT be intercepted
  assert.equal(parseEditorCommand("How do I create a project in TypeScript?"), null);
  assert.equal(parseEditorCommand("Explain what a project structure is"), null);
  assert.equal(parseEditorCommand("What is the capital of France?"), null);
});

test("chat integration preserves honest baseline prompt and attaches editor context safely", async () => {
  const baseline = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "Hi",
    tools: { tavilyConfigured: false, browserEnabled: false, supabaseConfigured: true },
  });
  assert.match(baseline, /no IDE, terminal, sandbox, shell, or code execution/i);
  assert.doesNotMatch(baseline, /Connected Editor Panel/);

  const withEditor = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "Explain this function",
    tools: { tavilyConfigured: false, browserEnabled: false, supabaseConfigured: true },
    editorContext: {
      projectName: "Alpha",
      activeFilePath: "src/index.ts",
      selectedRange: { startLine: 2, endLine: 10, language: "typescript" },
      fileRefPaths: ["src/utils.ts"],
    },
  });
  assert.match(withEditor, /Connected Editor Panel/);
  assert.match(withEditor, /project="Alpha"/);
  assert.match(withEditor, /src\/index\.ts/);
  assert.match(withEditor, /orivelo-editor/);

  let capturedUser = "";
  await execute(
    {
      request: "00000000-0000-4000-8000-000000000009",
      kind: "assistant",
      prompt: "Explain this",
      conversation: "conv-1",
      promptId: "p-1",
      files: [],
      structured: false,
      clientContext: {
        editorContext: {
          projectId: "proj-1",
          projectName: "Alpha",
          activeFilePath: "src/index.ts",
          selectedCode: "export const a = 1;",
          selectedLanguage: "typescript",
          selectedStartLine: 1,
          selectedEndLine: 1,
          fileRefs: [{ path: "README.md", language: "markdown", snippet: "# Alpha" }],
        },
      },
    },
    [],
    [],
    "",
    new AbortController().signal,
    async (_label, messages) => {
      capturedUser = messages.at(-1)?.content ?? "";
      return "Looks clean.";
    },
    true,
  );
  assert.match(capturedUser, /EDITOR SELECTION/);
  assert.match(capturedUser, /export const a = 1;/);
  assert.match(capturedUser, /EDITOR FILE REF/);
});

test("editor UI avoids window.prompt/confirm/alert and keeps legacy studio_push locked", () => {
  const editorFiles = [
    "src/components/workspace/editor/editor-panel.tsx",
    "src/components/workspace/editor/file-explorer.tsx",
    "src/components/workspace/editor/code-editor.tsx",
    "src/components/workspace/editor/use-editor-store.ts",
    "src/components/workspace/editor/use-workspace-layout.ts",
  ];
  for (const file of editorFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /window\.(prompt|confirm|alert)\s*\(/, file);
    assert.doesNotMatch(content, /studio_push|studio_projects|engine_jobs|cloud_sandboxes/i, file);
  }
});

test("nav rail exposes AI Code Editor below Automations with shared controller and project hub", () => {
  const navRail = fs.readFileSync("src/components/workspace/nav-rail.tsx", "utf8");
  const layout = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const panel = fs.readFileSync("src/components/workspace/editor/editor-panel.tsx", "utf8");
  const css = fs.readFileSync("src/app/globals.css", "utf8");

  // AI Code Editor sits directly after primaryItems (below Automations)
  const primaryIdx = navRail.indexOf("primaryItems.map");
  const editorIdx = navRail.indexOf('title="AI Code Editor"');
  assert.ok(primaryIdx >= 0 && editorIdx > primaryIdx, "AI Code Editor must follow Automations in rail-group");
  assert.match(navRail, /<Code2 size=\{17\}/);
  assert.match(navRail, /aria-label="AI Code Editor"/);
  assert.match(navRail, /aria-current=\{view === "editor"/);

  // Single shared controller in layout.tsx, drawer auto-closes on mobile
  const layoutHookMatches = layout.match(/useWorkspaceLayout\(/g) || [];
  assert.equal(layoutHookMatches.length, 1, "Must use a single shared useWorkspaceLayout controller");
  assert.match(layout, /const openEditorFromRail = useCallback/);
  assert.match(layout, /if \(mobile\) closeMenu\(\)/);
  assert.match(layout, /onOpenEditor=\{openEditorFromRail\}/);
  assert.match(layout, /const showEditorPanel = isCoding/);
  assert.match(layout, /navigate\("editor"\)/);
  assert.match(layout, /isChat && !isCoding/);
  assert.match(layout, /codingWorkspace=\{isCoding\}/);
  assert.doesNotMatch(layout, /Toggle AI Code Editor|ed-toggle-btn/);
  assert.match(layout, /aria-label="Coding workspace"/);
  assert.match(panel, /showExplorerDrawer/);
  assert.doesNotMatch(panel, /ed-mobile-tabs|ed-explorer-pane/);

  // Project hub actions in EditorPanel
  assert.match(panel, /New Project/);
  assert.match(panel, /Open Project/);
  assert.match(panel, /Import Project/);
  assert.match(panel, /Recent Projects/);

  // Sidebar horizontal overflow hardening
  assert.match(css, /\.sidebar\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(css, /\.side-scroll\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(css, /\.thread-list\s*\{[^}]*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.thread-row\s*\{[^}]*min-width:\s*0/);
});

test("Phase 7.1.2: SQL migration blocks 500-file quota bypass on cross-project UPDATE and stale resurrection", async () => {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create role anon;
    create role authenticated;
    create table auth.users (id uuid primary key);
    insert into auth.users values ('00000000-0000-4000-8000-00000000000a');
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
  `);

  const sql = fs.readFileSync(
    "supabase/migrations/20261229140000_editor_foundation.sql",
    "utf8",
  );
  await db.exec(sql);
  await db.exec(`
    set role authenticated;
    set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000a';
  `);

  const projA = (
    await db.query(
      `insert into public.editor_projects (user_id, name) values (auth.uid(), 'ProjA') returning id`,
    )
  ).rows[0].id;
  const projB = (
    await db.query(
      `insert into public.editor_projects (user_id, name) values (auth.uid(), 'ProjB') returning id`,
    )
  ).rows[0].id;

  // Fill ProjB to 500 files
  await db.query(
    `insert into public.editor_files (project_id, user_id, path, kind, language, content, byte_size, content_hash)
     select $1, auth.uid(), 'f_' || i || '.ts', 'file', 'typescript', '', 0, ''
     from generate_series(1, 500) as i`,
    [projB],
  );

  // Create 1 file in ProjA (with no revisions) and try to move it to full ProjB via direct UPDATE
  const fileA = (
    await db.query(
      `insert into public.editor_files (project_id, user_id, path, kind, language, content, byte_size, content_hash)
       values ($1, auth.uid(), 'extra.ts', 'file', 'typescript', 'x', 1, 'h') returning id`,
      [projA],
    )
  ).rows[0].id;

  await assert.rejects(
    () =>
      db.query(`update public.editor_files set project_id = $1 where id = $2`, [
        projB,
        fileA,
      ]),
    /editor_project_file_limit/,
  );

  // Stale expected_revision on non-existent/deleted file must fail with conflict
  await assert.rejects(
    () =>
      db.query(
        `select * from public.editor_save_file($1, 'deleted.ts', 'file', 'x', 'typescript', 'h', 2, '')`,
        [projA],
      ),
    /editor_revision_conflict/,
  );
});

test("Phase 7.1.2: workspace state preserves per-project tabs, scroll positions, and migrates local project IDs", () => {
  let state = initialWorkspacePanelState;
  state = workspacePanelReducer(state, { type: "SET_PROJECT", projectId: "proj-a" });
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "src/a.ts" });
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "src/b.ts" });
  state = workspacePanelReducer(state, {
    type: "SET_SCROLL",
    path: "src/b.ts",
    position: { scrollTop: 120, scrollLeft: 0, cursorPos: 45 },
  });

  // Switch to proj-b
  state = workspacePanelReducer(state, { type: "SET_PROJECT", projectId: "proj-b" });
  assert.deepEqual(state.openFilePaths, []);
  assert.equal(state.activeFilePath, null);
  state = workspacePanelReducer(state, { type: "OPEN_FILE", path: "main.py" });

  // Switch back to proj-a — open tabs, active file, and scroll position must be preserved!
  state = workspacePanelReducer(state, { type: "SET_PROJECT", projectId: "proj-a" });
  assert.deepEqual(state.openFilePaths, ["src/a.ts", "src/b.ts"]);
  assert.equal(state.activeFilePath, "src/b.ts");
  assert.deepEqual(state.scrollPositions["src/b.ts"], {
    scrollTop: 120,
    scrollLeft: 0,
    cursorPos: 45,
  });

  // Replace local project ID with cloud UUID
  state = workspacePanelReducer(state, {
    type: "REPLACE_PROJECT_ID",
    oldId: "proj-a",
    newId: "cloud-uuid-a",
  });
  assert.equal(state.activeProjectId, "cloud-uuid-a");
});

test("Phase 7.1.2: file management, project rename, conflict resolution, and status bar polish are wired", () => {
  const store = fs.readFileSync("src/components/workspace/editor/use-editor-store.ts", "utf8");
  const explorer = fs.readFileSync("src/components/workspace/editor/file-explorer.tsx", "utf8");
  const panel = fs.readFileSync("src/components/workspace/editor/editor-panel.tsx", "utf8");

  assert.match(store, /renameProject/);
  assert.match(store, /duplicateEntry/);
  assert.match(store, /copyEntryTo/);
  assert.match(store, /resolveConflictLoadCloud/);
  assert.match(store, /resolveConflictOverwriteCloud/);
  assert.match(store, /syncLocalProjectToCloud/);
  assert.match(store, /dirtyCacheRef/);

  assert.match(explorer, /onContextMenu/);
  assert.match(explorer, /ed-context-menu/);
  assert.match(explorer, /ed-tree-more-btn/);
  assert.match(explorer, /Move to…/);
  assert.match(explorer, /Duplicate/);
  assert.match(explorer, /Paste Here/);

  assert.match(panel, /ed-conflict-bar/);
  assert.match(panel, /Load Cloud/);
  assert.match(panel, /Overwrite Cloud/);
  assert.match(panel, /lineCount/);
  assert.match(panel, /confirmCloseDirtyTab/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { parseAttachment } from "../src/server/file-parser.ts";
import {
  compareDocuments,
  generateSafeCsv,
  summarizeCsvData,
} from "../src/lib/file-intelligence.ts";
import {
  getOwnedArtifact,
  resetGovernanceStoreForTests,
  saveGeneratedArtifact,
} from "../src/server/tool-governance-store.ts";

/**
 * Helper to build a minimal valid ZIP archive with stored (method 0) entries
 * for testing real DOCX & XLSX parsing without extra npm dependencies.
 */
function buildStoredZip(files) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const dataBytes = enc.encode(content);
    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // stored
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }

  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let ptr = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, ptr);
    ptr += part.length;
  }
  return out;
}

test("file parser extracts PDF text, DOCX paragraphs, XLSX sheets, validates images, and blocks spoofing/traversal", async () => {
  // PDF uncompressed text stream
  const pdf = new TextEncoder().encode(
    "%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Length 44 >> stream\nBT /F1 12 Tf (Hello Orivelo PDF) Tj ET\nendstream\nendobj\n%%EOF",
  );
  const parsedPdf = await parseAttachment("report.pdf", pdf);
  assert.equal(parsedPdf.kind, "pdf");
  assert.ok(parsedPdf.text.includes("Hello Orivelo PDF"));

  // Spoofed PDF signature rejected
  await assert.rejects(
    parseAttachment("fake.pdf", new TextEncoder().encode("not a pdf")),
    /Invalid PDF/i,
  );

  // Real DOCX archive
  const docx = buildStoredZip({
    "word/document.xml":
      '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Architecture &amp; Security</w:t></w:r></w:p></w:body></w:document>',
  });
  const parsedDocx = await parseAttachment("spec.docx", docx);
  assert.equal(parsedDocx.kind, "docx");
  assert.ok(parsedDocx.text.includes("Architecture & Security"));

  // Real XLSX archive
  const xlsx = buildStoredZip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Revenue" sheetId="1"/></sheets></workbook>',
    "xl/sharedStrings.xml": "<sst><si><t>Quarter</t></si><si><t>Amount</t></si><si><t>Q1</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1200</v></c></row></sheetData></worksheet>',
  });
  const parsedXlsx = await parseAttachment("metrics.xlsx", xlsx);
  assert.equal(parsedXlsx.kind, "xlsx");
  assert.ok(parsedXlsx.text.includes("### Sheet: Revenue"));
  assert.ok(parsedXlsx.text.includes("| Q1 | 1200 |"));

  // Path traversal ZIP rejected
  const evilZip = buildStoredZip({ "../evil.txt": "pwn" });
  await assert.rejects(parseAttachment("evil.docx", evilZip), /unsafe file path/i);

  // Valid PNG magic bytes vs spoofed PNG
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const parsedPng = await parseAttachment("shot.png", png);
  assert.equal(parsedPng.kind, "image");
  assert.ok(parsedPng.imageDataUrl?.startsWith("data:image/png;base64,"));
  await assert.rejects(
    parseAttachment("fake.png", new TextEncoder().encode("<html>")),
    /Invalid PNG/i,
  );
});

test("CSV analysis, formula-safe generation, document comparison, and per-user artifact isolation", async () => {
  const csv = generateSafeCsv(["item", "note"], [["widget", "=SUM(A1:A2)"], ["gear", "ok"]]);
  assert.ok(csv.includes("'=SUM(A1:A2)"));

  const stats = summarizeCsvData("name,score\nA,10\nB,20");
  assert.equal(stats.rowCount, 2);
  assert.equal(stats.columns[1].sum, 30);

  const cmp = compareDocuments(
    { name: "v1.md", text: "alpha\nbeta" },
    { name: "v2.md", text: "alpha\ngamma" },
  );
  assert.equal(cmp.commonCount, 1);
  assert.equal(cmp.addedCount, 1);
  assert.equal(cmp.removedCount, 1);

  resetGovernanceStoreForTests();
  const art = await saveGeneratedArtifact("user-a", {
    name: "summary.md",
    mimeType: "text/markdown; charset=utf-8",
    contentText: "# Report\nVerified.",
  });
  assert.ok(await getOwnedArtifact("user-a", art.id));
  assert.equal(await getOwnedArtifact("user-b", art.id), null);
});

test("additive agent platform migration enforces strict RLS cross-user isolation in PostgreSQL", async () => {
  const db = new PGlite({extensions:{vector}});
  try {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls; create schema auth; create schema storage; create schema if not exists extensions; grant usage on schema extensions to service_role;
create table auth.users(id uuid primary key);insert into auth.users values('${a}'),('${b}');
create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
grant usage on schema auth to authenticated;
create table storage.buckets(id text,name text,public boolean,file_size_limit int,allowed_mime_types text[]);
create table storage.objects(bucket_id text,name text);alter table storage.objects enable row level security;
grant usage on schema storage to authenticated;grant select on storage.objects to authenticated;`);
    for (const file of readdirSync("supabase/migrations").sort()) {
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    }

    const scalar = async (sql, ...params) => Object.values((await db.query(sql, params)).rows[0])[0];
    await db.exec("set role service_role");
    await db.query(
      "insert into public.mcp_servers(id,user_id,name,url) values($1,$2,$3,$4)",
      ["srv-a", a, "User A MCP", "https://mcp.example.com"],
    );
    await db.query(
      "insert into public.user_memories(user_id,kind,content) values($1,'preference','Prefer strict TS')",
      [a],
    );
    await db.query(
      "insert into public.user_plugins(id,user_id,visibility,manifest_json) values($1,$2,'private','{}'::jsonb),($3,$2,'public','{}'::jsonb)",
      ["priv-a", a, "pub-a"],
    );

    // User A sees own rows
    await db.exec(`set role authenticated; set test.uid='${a}'`);
    assert.equal(await scalar("select count(*) from public.mcp_servers"), 1);
    assert.equal(await scalar("select count(*) from public.user_memories"), 1);
    assert.equal(await scalar("select count(*) from public.user_plugins"), 2);

    // User B cannot see A's private MCP, memories, or private plugin, only public plugin
    await db.exec(`set test.uid='${b}'`);
    assert.equal(await scalar("select count(*) from public.mcp_servers"), 0);
    assert.equal(await scalar("select count(*) from public.user_memories"), 0);
    assert.equal(await scalar("select count(*) from public.user_plugins"), 1);

    // Anon blocked completely
    await db.exec("set role anon");
    await assert.rejects(db.exec("select * from public.mcp_servers"), /permission denied/);
    await assert.rejects(db.exec("select * from public.user_memories"), /permission denied/);
  } finally {
    await db.close();
  }
});

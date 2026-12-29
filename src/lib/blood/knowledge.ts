/**
 * Orivelo AI — Blood v0.0.26 Language Knowledge & Model-Agnostic Skill Context
 *
 * Compact, verified reference injected into Orivelo's system prompt ONLY when
 * a prompt or connected editor file involves Blood (`.blood`, `blood-lang`,
 * Blood compiler errors, or `package.blood`). Zero token cost for unrelated chats.
 */

import { parseBloodCompilerOutput } from "./diagnostics.ts";

const BLOOD_PROMPT_RE =
  /\b(?:blood\s+(?:lang|language|compiler|code|wasm|test|check|build|lint|lsp|map|new|pkg)|\.blood\b|package\.blood|workspace\.blood|blood_alloc|blood_free|orivelo_core\.blood|\[load\]\s+rejected|let\s+mut.*blood|@overflow\(wrap\)|@export\(["'])\b/i;

const BLOOD_SYNTAX_ERROR_RE =
  /\[load\]\s+rejected|-->\s*[^\s]+\.blood:\d+:\d+|blood\s+test\s+--replay/i;

export function isBloodPrompt(
  prompt: string,
  editorHints?: { activeFilePath?: string; selectedLanguage?: string; fileRefPaths?: string[] },
): boolean {
  if (editorHints?.selectedLanguage?.toLowerCase() === "blood") return true;
  if (editorHints?.activeFilePath && /\.blood$/i.test(editorHints.activeFilePath)) return true;
  if (editorHints?.fileRefPaths?.some((p) => /\.blood$/i.test(p))) return true;
  if (!prompt) return false;
  if (BLOOD_PROMPT_RE.test(prompt) || BLOOD_SYNTAX_ERROR_RE.test(prompt)) return true;
  return /\bblood\b/i.test(prompt) &&
    /\b(?:fn|pub|priv|namespace|struct|enum|wasm|compiler|syntax|error|stdlib|std\.|test|build|code|program|write|fix|debug|explain)\b/i.test(
      prompt,
    );
}

/**
 * Returns compact, verified Blood v0.0.26 rules, stdlib summary, CLI commands,
 * and parsed diagnostic hints (if the user pasted compiler output).
 */
export function buildBloodIntelligenceContext(prompt = ""): string {
  const sections = [
    [
      "Blood Language Context (pinned v0.0.26, pre-alpha — no back-compat before 1.0; crypto/TLS unaudited):",
      "- Files: `.blood` with `namespace <name>;` header (manifests use `Package { name, src, entry, caps, test_caps, ffi }` in `package.blood`).",
      "- Write THIS (not old syntax): `pub`/`priv` visibility; `let i: u64 = 0` (NO `let mut` — locals mutable until borrowed); NO `use` keyword (write full paths like `std.text.trim(s)`, declare external packages under `deps` in `package.blood`); `f(mut x)` / `f(move x)`; `fn f(x: T) -> U needs { S } fails { E }`; `.Some(x)` / `.None` / `.Ok(x)` / `.Err(e)`; `xs.filter { x => x.ok }` (not `|x|`); `@derive(Copy)` / `linear struct` (not `copy struct`); `provide { std.mem.Arena } { .. }` (not `region`); `s.len()` (not `s.len`); `\"$name ${expr}\"` and `s.push(t)` (not `+` on `str`); `@overflow(wrap)` only when wrapping math is required.",
      "- Host/CLI: `pub fn main() -> u8` returns exit status; `std.sys.Stdio.write_out(s)?` with `std.sys.Host` (not `std.os.print`/`std.os.exit`); `std.os.args()[0]` is first arg (not program name).",
      "- Verified `std` modules: `std.arena`, `std.bigint`, `std.bits`, `std.btree`, `std.bytes`, `std.cli`, `std.compress`, `std.core`, `std.enc`, `std.ffi`, `std.hash` (non-crypto fast hash; BLAKE3 unaudited), `std.hot`, `std.io`, `std.iter`, `std.json`, `std.log`, `std.map`, `std.math`, `std.mem`, `std.meta`, `std.mime`, `std.num`, `std.option`, `std.ord`, `std.os`, `std.parse`, `std.path`, `std.perf`, `std.rand`, `std.result`, `std.simd`, `std.slice`, `std.slot_map`, `std.soa`, `std.sort`, `std.sync`, `std.sys`, `std.tape`, `std.tasks`, `std.test`, `std.text`, `std.time`, `std.tuple`, `std.unicode`, `std.url`, `std.utf16`, `std.uuid`, `std.vec`, `std.worklist`, `std.ws`.",
      "- Freestanding WASM: `blood build <entry> --target wasm32-unknown-unknown --emit cdylib -o out.wasm`; zero host imports when `caps: []`; `@export(\"sym\") pub fn f(data: [u8], mut out: [u32]) -> u32`; host allocates via `blood_alloc(n, align)` and frees via `blood_free(p, n)`, calls `__wasm_call_ctors()` once if exported. Never use native Blood Browser inside Cloudflare Workers.",
      "- CLI workflow: `blood new`, `blood test` (property tests via `std.Tape` with shrinking + `--replay`), `blood check`, `blood lint`, `blood build`, `blood lsp`, `blood map '*sym*'` (`bgrep` is not bundled in release archive).",
    ].join("\n"),
  ];

  const parsed = parseBloodCompilerOutput(prompt);
  if (parsed.length > 0) {
    const hints = parsed
      .slice(0, 5)
      .map((d) => {
        const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "";
        return `- [${d.code}]${loc ? ` ${loc}` : ""}: ${d.message}${d.suggestedFix ? ` Fix: ${d.suggestedFix}` : ""}`;
      })
      .join("\n");
    sections.push(`Parsed Blood compiler diagnostics:\n${hints}`);
  }

  return sections.join("\n");
}

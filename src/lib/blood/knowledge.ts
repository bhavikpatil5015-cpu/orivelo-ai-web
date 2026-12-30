/**
 * Orivelo AI — Blood v0.0.26 Language Knowledge & Model-Agnostic Skill Context
 *
 * Compact, verified reference injected into Orivelo's system prompt ONLY when
 * a prompt involves Blood (`.blood`, `blood-lang`, Blood compiler errors, or
 * `package.blood`). Zero token cost for unrelated chats.
 */

const BLOOD_PROMPT_RE =
  /\b(?:blood\s+(?:lang|language|compiler|code|wasm|test|check|build|lint|lsp|map|new|pkg)|\.blood\b|package\.blood|workspace\.blood|blood_alloc|blood_free|orivelo_core\.blood|\[load\]\s+rejected|let\s+mut.*blood|@overflow\(wrap\)|@export\(["'])\b/i;

const BLOOD_SYNTAX_ERROR_RE =
  /\[load\]\s+rejected|-->\s*[^\s]+\.blood:\d+:\d+|blood\s+test\s+--replay/i;

function suggestFix(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (lower.includes("let mut")) return "Replace `let mut name` with `let name`.";
  if (lower.includes("no `use`") || lower.includes("blood has no `use`")) {
    return "Remove `use ...;` and write full module paths inline (e.g. `std.text.trim(s)`).";
  }
  if (lower.includes("copy struct")) return "Use `@derive(Copy)` instead of `copy struct`.";
  return undefined;
}

function parseCompilerHints(output: string): Array<{ code: string; file?: string; line?: number; message: string; suggestedFix?: string }> {
  const out: Array<{ code: string; file?: string; line?: number; message: string; suggestedFix?: string }> = [];
  const rejectedRe = /\[([^\]]+)\]\s+rejected\s+([a-z0-9_]+):\s*(.+?)(?:\s+at\s+([^\s:]+):(\d+)(?::\d+)?)?$/i;
  for (const raw of output.split(/\r?\n/)) {
    const m = raw.trim().match(rejectedRe);
    if (!m) continue;
    const message = m[3]?.trim() ?? "";
    out.push({
      code: m[2]?.trim() || m[1]?.trim() || "blood_error",
      file: m[4]?.trim() || undefined,
      line: m[5] ? Number(m[5]) : undefined,
      message,
      suggestedFix: suggestFix(message),
    });
    if (out.length >= 5) break;
  }
  return out;
}

export function isBloodPrompt(prompt: string): boolean {
  if (!prompt) return false;
  if (BLOOD_PROMPT_RE.test(prompt) || BLOOD_SYNTAX_ERROR_RE.test(prompt)) return true;
  return (
    /\bblood\b/i.test(prompt) &&
    /\b(?:fn|pub|priv|namespace|struct|enum|wasm|compiler|syntax|error|stdlib|std\.|test|build|code|program|write|fix|debug|explain)\b/i.test(
      prompt,
    )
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

  const parsed = parseCompilerHints(prompt);
  if (parsed.length > 0) {
    const hints = parsed
      .map((d) => {
        const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "";
        return `- [${d.code}]${loc ? ` ${loc}` : ""}: ${d.message}${d.suggestedFix ? ` Fix: ${d.suggestedFix}` : ""}`;
      })
      .join("\n");
    sections.push(`Parsed Blood compiler diagnostics:\n${hints}`);
  }

  return sections.join("\n");
}

/**
 * Orivelo AI — Evidence-Based Numeric, Identifier & Tool-Output Grounding Verification
 *
 * Inspired by CrewAI `govern-agent-actions` §6. Compares numbers and structured
 * identifiers appearing in an answer against verified evidence (tool outputs +
 * user message). Never crashes on normal prose; ignores dates and bare small
 * integers (< 10) commonly used in numbered lists and step counts.
 */

export interface GroundingItem {
  kind: "number" | "identifier";
  raw: string;
  normalized: string;
  grounded: boolean;
}

export interface GroundingReport {
  total: number;
  verified: number;
  ungrounded: GroundingItem[];
  groundedPct: number;
  items: GroundingItem[];
}

export interface GroundingOptions {
  /** Custom regex matching domain-specific identifiers (must NOT use stateful /g flag). */
  idPattern?: RegExp;
  /** Ignore bare integers strictly below this threshold (default: 10). */
  minBareInteger?: number;
}

const DEFAULT_ID_PATTERN =
  /\b(?:(?:ORD|INV|SKU|INC|REQ|TKT|PR|REF|JOB|TXN|USR|MEM|ART)[-_#]?[A-Z0-9]{2,16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

// ISO dates (2027-01-02), slash dates (01/02/2027), and times (12:34:56)
const DATE_TIME_RE =
  /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

// Currency values, percentages, decimals, and comma-grouped/multi-digit numbers
const NUMBER_RE =
  /(?:[$€£₹¥]\s*)?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|(?:[$€£₹¥]\s*)?\d+\.\d+%?|(?:[$€£₹¥]\s*)\d+(?:\.\d+)?|\b\d+(?:\.\d+)?%/g;

// Bare integers >= 2 digits (filtered by minBareInteger and year check)
const BARE_INT_RE = /\b\d{2,}\b/g;

// Markdown links & inline code URLs shouldn't pollute number extraction
const URL_RE = /https?:\/\/[^\s)>\]"']+/gi;

/** Decodes `\uXXXX` escapes inside JSON-serialized evidence strings. */
export function decodeJsonUnicodeEscapes(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

function normalizeNumberToken(raw: string): number | null {
  const cleaned = raw.replace(/[$€£₹¥%,\s]/g, "");
  if (!cleaned) return null;
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : null;
}

function stripNoiseForNumbers(text: string): string {
  return text
    .replace(URL_RE, " ")
    .replace(DATE_TIME_RE, " ");
}

function extractNumbers(text: string, minBareInteger: number): Array<{ raw: string; value: number }> {
  const stripped = stripNoiseForNumbers(text);
  const out: Array<{ raw: string; value: number }> = [];
  const seenSpans = new Set<string>();

  NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_RE.exec(stripped)) !== null) {
    const raw = m[0].trim();
    const val = normalizeNumberToken(raw);
    if (val === null) continue;
    // Skip bare currency symbols / 4-digit calendar years handled elsewhere
    out.push({ raw, value: val });
    seenSpans.add(`${m.index}:${m.index + raw.length}`);
  }

  // Mask matched formatted numbers before scanning bare integers
  const masked = stripped.replace(NUMBER_RE, (s) => " ".repeat(s.length));
  BARE_INT_RE.lastIndex = 0;
  while ((m = BARE_INT_RE.exec(masked)) !== null) {
    const raw = m[0];
    // Avoid pulling digits out of alphanumeric identifiers like SKU-1234 or v2026
    const prev = m.index > 0 ? masked[m.index - 1]! : " ";
    const next = m.index + raw.length < masked.length ? masked[m.index + raw.length]! : " ";
    if (/[A-Za-z_-]/.test(prev) || /[A-Za-z_-]/.test(next)) continue;
    const val = Number(raw);
    if (!Number.isFinite(val) || val < minBareInteger) continue;
    // Skip plausible standalone years (1900..2100) only when not decimal/currency
    if (raw.length === 4 && val >= 1900 && val <= 2100) continue;
    out.push({ raw, value: val });
  }
  return out;
}

function extractIdentifiers(text: string, idPattern?: RegExp): string[] {
  const flags = idPattern
    ? idPattern.flags.includes("g")
      ? idPattern.flags
      : `${idPattern.flags}g`
    : DEFAULT_ID_PATTERN.flags;
  const re = new RegExp(idPattern ? idPattern.source : DEFAULT_ID_PATTERN.source, flags);
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    // Ignore pure-letter matches that look like English words (e.g., "PROCESS", "REQUEST")
    if (!/\d/.test(raw)) continue;
    out.push(raw);
  }
  return out;
}

function numbersEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * Verifies every extracted number and structured identifier in `answer` against
 * the supplied `evidence` list (all tool outputs + the user's message).
 */
const MAX_GROUNDING_TEXT_LEN = 64_000;

export function verifyGrounding(
  answer: string,
  evidence: readonly string[],
  options: GroundingOptions = {},
): GroundingReport {
  const minBareInteger = options.minBareInteger ?? 10;
  const boundedAnswer =
    answer.length > MAX_GROUNDING_TEXT_LEN ? answer.slice(0, MAX_GROUNDING_TEXT_LEN) : answer;
  const decodedEvidence = evidence.map((e) =>
    decodeJsonUnicodeEscapes(
      e.length > MAX_GROUNDING_TEXT_LEN ? e.slice(0, MAX_GROUNDING_TEXT_LEN) : e,
    ),
  );
  const combinedEvidence = decodedEvidence.join("\n").slice(0, MAX_GROUNDING_TEXT_LEN * 2);
  const evidenceLower = combinedEvidence.toLowerCase();

  // Build evidence numeric pool (includes unformatted & comma-stripped numbers)
  const evidenceNums = extractNumbers(combinedEvidence, 0).map((n) => n.value);
  // Also catch standalone small integers present in JSON fields like `"count": 3`
  const smallMatches = stripNoiseForNumbers(combinedEvidence).match(/\b\d+\b/g) ?? [];
  for (const s of smallMatches) {
    const v = Number(s);
    if (Number.isFinite(v)) evidenceNums.push(v);
  }

  // Deduplicate items by (kind, normalized) so repeated figures count once.
  const items: GroundingItem[] = [];
  const seen = new Set<string>();

  for (const num of extractNumbers(boundedAnswer, minBareInteger)) {
    const norm = String(num.value);
    const key = `number:${norm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const grounded = evidenceNums.some((ev) => numbersEqual(ev, num.value));
    items.push({ kind: "number", raw: num.raw, normalized: norm, grounded });
  }

  for (const id of extractIdentifiers(boundedAnswer, options.idPattern)) {
    const norm = id.toLowerCase();
    const key = `identifier:${norm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Match exact identifier (or stripped punctuation form) in decoded evidence.
    const compactNorm = norm.replace(/[-_#]/g, "");
    const grounded =
      evidenceLower.includes(norm) ||
      evidenceLower.replace(/[-_#]/g, "").includes(compactNorm);
    items.push({ kind: "identifier", raw: id, normalized: norm, grounded });
  }

  const total = items.length;
  const verified = items.filter((i) => i.grounded).length;
  const ungrounded = items.filter((i) => !i.grounded);
  const groundedPct = total === 0 ? 100 : Math.round((verified / total) * 1000) / 10;

  return { total, verified, ungrounded, groundedPct, items };
}

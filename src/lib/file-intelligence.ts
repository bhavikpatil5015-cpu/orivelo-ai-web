/**
 * Orivelo AI — File & Document Intelligence Shared Utilities
 *
 * Pure, dependency-free helpers for supported extensions, MIME mapping,
 * multi-file comparison, CSV analysis, and formula-safe report generation.
 */

export const SUPPORTED_TEXT_EXTS = [
  "txt", "md", "csv", "tsv", "json", "yaml", "yml", "toml", "xml",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "sql",
  "css", "html", "sh", "java", "c", "cpp", "h",
] as const;

export const SUPPORTED_BINARY_DOC_EXTS = ["pdf", "docx", "xlsx"] as const;
export const SUPPORTED_IMAGE_EXTS = ["png", "jpg", "jpeg", "webp"] as const;

export const ALL_SUPPORTED_EXTS = [
  ...SUPPORTED_TEXT_EXTS,
  ...SUPPORTED_BINARY_DOC_EXTS,
  ...SUPPORTED_IMAGE_EXTS,
] as const;

export type FileKind = "text" | "csv" | "json" | "code" | "pdf" | "docx" | "xlsx" | "image";

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024; // 2 MiB hard upload cap
export const MAX_TEXT_FILE_BYTES = 256 * 1024; // 256 KiB text/code cap
export const MAX_IMAGE_BYTES = 1 * 1024 * 1024; // 1 MiB image cap

export function getFileExtension(name: string): string {
  const m = name.trim().toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m?.[1] ?? "";
}

export function isSafeAttachmentFilename(name: string): boolean {
  const clean = name.trim();
  if (!clean || clean.length > 120) return false;
  if (/[\\/\x00-\x1f\x7f]|\.\./.test(clean)) return false;
  if (/\.(?:exe|bat|cmd|ps1|dll|so|dylib|msi|dmg|app|apk|jar|php|phtml|scr|vbs|wsf)(?:\.|$)/i.test(clean)) {
    return false;
  }
  const ext = getFileExtension(clean);
  return (ALL_SUPPORTED_EXTS as readonly string[]).includes(ext);
}

export function classifyFileKind(name: string): FileKind {
  const ext = getFileExtension(name);
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "xlsx") return "xlsx";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp") return "image";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "json") return "json";
  if (ext === "txt" || ext === "md") return "text";
  return "code";
}

export function mimeForFilename(name: string): string {
  const ext = getFileExtension(name);
  const map: Record<string, string> = {
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    tsv: "text/tab-separated-values; charset=utf-8",
    json: "application/json; charset=utf-8",
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };
  return map[ext] ?? "text/plain; charset=utf-8";
}

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) when generating CSV downloads.
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const guarded = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(guarded)) {
    return `"${guarded.replaceAll('"', '""')}"`;
  }
  return guarded;
}

export function generateSafeCsv(
  headers: string[],
  rows: Array<Array<string | number | boolean | null | undefined>>,
): string {
  const lines = [headers.map(sanitizeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(sanitizeCsvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

export function parseCsvRows(text: string, maxRows = 500): {
  headers: string[];
  rows: string[][];
  truncated: boolean;
} {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [], truncated: false };
  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]!);
  const dataLines = lines.slice(1);
  const rows = dataLines.slice(0, maxRows).map(parseLine);
  return { headers, rows, truncated: dataLines.length > maxRows };
}

export function summarizeCsvData(text: string): {
  rowCount: number;
  columnCount: number;
  columns: Array<{
    name: string;
    nonEmpty: number;
    numericCount: number;
    min?: number;
    max?: number;
    sum?: number;
  }>;
  markdownPreview: string;
} {
  const parsed = parseCsvRows(text, 500);
  const columns = parsed.headers.map((name, idx) => {
    let nonEmpty = 0;
    let numericCount = 0;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const r of parsed.rows) {
      const raw = (r[idx] ?? "").trim();
      if (!raw) continue;
      nonEmpty += 1;
      const num = Number(raw);
      if (Number.isFinite(num)) {
        numericCount += 1;
        if (num < min) min = num;
        if (num > max) max = num;
        sum += num;
      }
    }
    return {
      name: name || `col_${idx + 1}`,
      nonEmpty,
      numericCount,
      ...(numericCount > 0
        ? {
            min: Math.round(min * 1000) / 1000,
            max: Math.round(max * 1000) / 1000,
            sum: Math.round(sum * 1000) / 1000,
          }
        : {}),
    };
  });
  const headerRow = `| ${parsed.headers.map((h) => h.replace(/\|/g, "\\|")).join(" | ")} |`;
  const sepRow = `| ${parsed.headers.map(() => "---").join(" | ")} |`;
  const previewRows = parsed.rows
    .slice(0, 8)
    .map((r) => `| ${parsed.headers.map((_, i) => (r[i] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`);
  return {
    rowCount: parsed.rows.length,
    columnCount: parsed.headers.length,
    columns,
    markdownPreview: parsed.headers.length ? [headerRow, sepRow, ...previewRows].join("\n") : "",
  };
}

/**
 * Compares two extracted documents deterministically (lines added/removed + similarity).
 */
export function compareDocuments(
  docA: { name: string; text: string },
  docB: { name: string; text: string },
): {
  similarityRatio: number;
  addedCount: number;
  removedCount: number;
  commonCount: number;
  addedSample: string[];
  removedSample: string[];
} {
  const norm = (s: string) =>
    s
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  const setA = new Set(norm(docA.text));
  const setB = new Set(norm(docB.text));
  const added: string[] = [];
  const removed: string[] = [];
  let commonCount = 0;
  for (const line of setB) {
    if (setA.has(line)) commonCount += 1;
    else added.push(line);
  }
  for (const line of setA) {
    if (!setB.has(line)) removed.push(line);
  }
  const union = setA.size + setB.size - commonCount;
  return {
    similarityRatio: union > 0 ? Math.round((commonCount / union) * 1000) / 1000 : 1,
    addedCount: added.length,
    removedCount: removed.length,
    commonCount,
    addedSample: added.slice(0, 12),
    removedSample: removed.slice(0, 12),
  };
}

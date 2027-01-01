/**
 * Orivelo AI — Zero-Dependency Binary & Structured File Parser
 *
 * Works natively in both Node.js 20+ and Cloudflare Workers using Web Streams
 * (`DecompressionStream`) with strict magic-byte validation, zip-bomb caps,
 * path traversal guards, and honest fallbacks for encrypted/scanned files.
 */

import {
  classifyFileKind,
  getFileExtension,
  isSafeAttachmentFilename,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
  mimeForFilename,
  summarizeCsvData,
  type FileKind,
} from "../lib/file-intelligence.ts";
import { Problem } from "./security.ts";

const MAX_ZIP_ENTRIES = 128;
const MAX_ZIP_ENTRY_UNCOMPRESSED = 2 * 1024 * 1024;
const MAX_ZIP_TOTAL_UNCOMPRESSED = 6 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 32_000;

export interface ParsedAttachment {
  name: string;
  kind: FileKind;
  mimeType: string;
  bytes: number;
  text: string;
  truncated: boolean;
  metadata: Record<string, unknown>;
  /** Present only for verified PNG/JPEG/WebP images within size cap. */
  imageDataUrl?: string;
}

function asciiAt(data: Uint8Array, offset: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && offset + i < data.length; i++) {
    out += String.fromCharCode(data[offset + i]!);
  }
  return out;
}

function readU16LE(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}

function readU32LE(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24)) >>>
    0
  );
}

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&amp;/g, "&");
}

async function inflateStream(
  compressed: Uint8Array,
  format: "deflate" | "deflate-raw",
  maxBytes: number,
): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Problem(413, "Compressed document exceeds safe extraction limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Minimal, hardened ZIP reader supporting stored (0) and deflate (8) entries
 * with strict entry-count, path-traversal, and zip-bomb size protections.
 */
async function readZipEntries(data: Uint8Array): Promise<Map<string, Uint8Array>> {
  const entries = new Map<string, Uint8Array>();
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  let eocdOffset = -1;
  const searchStart = Math.max(0, data.length - 65558);
  for (let i = data.length - 22; i >= searchStart; i--) {
    if (readU32LE(data, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Problem(400, "Invalid Office document archive (missing ZIP directory).");
  }
  const totalEntries = readU16LE(data, eocdOffset + 10);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Problem(413, "Archive contains too many entries.");
  }
  const cdOffset = readU32LE(data, eocdOffset + 16);
  let ptr = cdOffset;
  let totalOut = 0;

  for (let n = 0; n < totalEntries; n++) {
    if (ptr + 46 > data.length || readU32LE(data, ptr) !== 0x02014b50) {
      throw new Problem(400, "Corrupted ZIP central directory.");
    }
    const method = readU16LE(data, ptr + 10);
    const compSize = readU32LE(data, ptr + 20);
    const uncompSize = readU32LE(data, ptr + 24);
    const nameLen = readU16LE(data, ptr + 28);
    const extraLen = readU16LE(data, ptr + 30);
    const commentLen = readU16LE(data, ptr + 32);
    const localOff = readU32LE(data, ptr + 42);
    const entryName = new TextDecoder("utf-8", { fatal: false }).decode(
      data.subarray(ptr + 46, ptr + 46 + nameLen),
    );
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName.includes("..") || entryName.startsWith("/") || entryName.includes("\\")) {
      throw new Problem(400, "Archive contains unsafe file path.");
    }
    if (entryName.endsWith("/")) continue;
    if (uncompSize > MAX_ZIP_ENTRY_UNCOMPRESSED || totalOut + uncompSize > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Problem(413, "Archive exceeds safe uncompressed size limits.");
    }
    if (method === 8 && compSize > 0 && uncompSize / compSize > 200) {
      throw new Problem(413, "Archive compression ratio exceeds safe decompression limit.");
    }

    // Read only OOXML content entries we need to minimize CPU & memory
    const needed =
      entryName === "word/document.xml" ||
      entryName === "xl/sharedStrings.xml" ||
      entryName === "xl/workbook.xml" ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(entryName);
    if (!needed) continue;

    if (localOff + 30 > data.length || readU32LE(data, localOff) !== 0x04034b50) {
      throw new Problem(400, "Corrupted ZIP entry header.");
    }
    const localNameLen = readU16LE(data, localOff + 26);
    const localExtraLen = readU16LE(data, localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > data.length) {
      throw new Problem(400, "Truncated ZIP entry payload.");
    }
    const rawSlice = data.subarray(dataStart, dataStart + compSize);
    let content: Uint8Array;
    if (method === 0) {
      if (uncompSize !== compSize) {
        throw new Problem(400, "Corrupted stored ZIP entry size.");
      }
      content = rawSlice;
    } else if (method === 8) {
      content = await inflateStream(rawSlice, "deflate-raw", MAX_ZIP_ENTRY_UNCOMPRESSED);
    } else {
      throw new Problem(400, `Unsupported ZIP compression method (${method}).`);
    }
    totalOut += content.byteLength;
    if (totalOut > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Problem(413, "Archive exceeds total extraction budget.");
    }
    entries.set(entryName, content);
  }
  return entries;
}

function unescapePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\")
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16) || 0;
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      s += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return s;
  }
  return new TextDecoder("latin1").decode(bytes);
}

function extractTextFromPdfStream(streamText: string): string[] {
  const parts: string[] = [];
  for (const btMatch of streamText.matchAll(/BT\b([\s\S]*?)ET\b/g)) {
    const block = btMatch[1] ?? "";
    // Literal string Tj, ' (next line & show), " (spacing + next line & show)
    for (const m of block.matchAll(/\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")/g)) {
      const lit = m[0].slice(1, m[0].lastIndexOf(")"));
      parts.push(unescapePdfLiteral(lit));
    }
    // Hex string Tj
    for (const m of block.matchAll(/<([0-9A-Fa-f\s]+)>\s*Tj/g)) {
      parts.push(decodePdfHex(m[1]!));
    }
    // TJ array
    for (const m of block.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      const arr = m[1] ?? "";
      const row: string[] = [];
      for (const tok of arr.matchAll(/\((?:\\.|[^\\)])*\)|<([0-9A-Fa-f\s]+)>/g)) {
        if (tok[1] !== undefined) row.push(decodePdfHex(tok[1]));
        else row.push(unescapePdfLiteral(tok[0].slice(1, -1)));
      }
      if (row.length) parts.push(row.join(""));
    }
  }
  return parts.map((p) => p.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim()).filter(Boolean);
}

async function parsePdf(data: Uint8Array): Promise<{ text: string; metadata: Record<string, unknown> }> {
  if (asciiAt(data, 0, 5) !== "%PDF-") {
    throw new Problem(400, "Invalid PDF file signature.");
  }
  const latin = new TextDecoder("latin1").decode(data);
  const encrypted = /\/Encrypt\b/.test(latin);
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 1;
  if (encrypted) {
    return {
      text: "[PDF notice: This PDF appears to be encrypted/password-protected. Text could not be extracted.]",
      metadata: { pageCount, encrypted: true, extractedChars: 0 },
    };
  }

  const extracted: string[] = [];
  const streamRe = /stream(?:\r\n|\r|\n)/g;
  let match: RegExpExecArray | null;
  let streamsParsed = 0;
  let totalPdfInflated = 0;
  const MAX_PDF_TOTAL_UNCOMPRESSED = 6 * 1024 * 1024;

  while ((match = streamRe.exec(latin)) !== null && streamsParsed < 64) {
    const start = match.index + match[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    streamsParsed += 1;
    let bodyEnd = end;
    while (bodyEnd > start && (data[bodyEnd - 1] === 0x0a || data[bodyEnd - 1] === 0x0d)) {
      bodyEnd -= 1;
    }
    const dictWindow = latin.slice(Math.max(0, match.index - 240), match.index);
    const isFlate = /\/FlateDecode\b/.test(dictWindow);
    const rawSlice = data.subarray(start, bodyEnd);
    let contentText = "";
    if (isFlate) {
      const remainingBudget = MAX_PDF_TOTAL_UNCOMPRESSED - totalPdfInflated;
      if (remainingBudget <= 0) break;
      try {
        const inflated = await inflateStream(rawSlice, "deflate", Math.min(1024 * 1024, remainingBudget));
        totalPdfInflated += inflated.byteLength;
        contentText = new TextDecoder("latin1").decode(inflated);
      } catch {
        continue;
      }
    } else {
      contentText = latin.slice(start, bodyEnd);
    }
    extracted.push(...extractTextFromPdfStream(contentText));
    if (extracted.join(" ").length > MAX_EXTRACTED_CHARS) break;
  }

  const combined = extracted.join("\n").trim();
  if (!combined) {
    return {
      text: "[PDF notice: No embedded text streams found. The PDF may be scanned/image-only or use unsupported font encoding (OCR is not available).]",
      metadata: { pageCount, encrypted: false, scannedOrUnsupported: true, extractedChars: 0 },
    };
  }
  return {
    text: combined,
    metadata: { pageCount, encrypted: false, streamsParsed, extractedChars: combined.length },
  };
}

async function parseDocx(data: Uint8Array): Promise<{ text: string; metadata: Record<string, unknown> }> {
  if (data.length < 4 || readU32LE(data, 0) !== 0x04034b50) {
    throw new Problem(400, "Invalid DOCX archive signature.");
  }
  const entries = await readZipEntries(data);
  const docBytes = entries.get("word/document.xml");
  if (!docBytes) {
    throw new Problem(400, "Invalid DOCX file (missing word/document.xml).");
  }
  const xml = new TextDecoder("utf-8", { fatal: false }).decode(docBytes);
  const withBreaks = xml
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:tc>/g, " | ")
    .replace(/<\/w:tr>/g, "\n");
  const stripped = decodeXmlEntities(withBreaks.replace(/<[^>]+>/g, ""))
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  if (!stripped) {
    throw new Problem(400, "DOCX document contains no readable text.");
  }
  return {
    text: stripped,
    metadata: { paragraphCount: stripped.split("\n").length, extractedChars: stripped.length },
  };
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const texts: string[] = [];
    for (const t of (si[1] ?? "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      texts.push(decodeXmlEntities(t[1] ?? ""));
    }
    strings.push(texts.join(""));
  }
  return strings;
}

function colLettersToIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/i)?.[0]?.toUpperCase();
  if (!letters) return -1;
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

async function parseXlsx(data: Uint8Array): Promise<{ text: string; metadata: Record<string, unknown> }> {
  if (data.length < 4 || readU32LE(data, 0) !== 0x04034b50) {
    throw new Problem(400, "Invalid XLSX archive signature.");
  }
  const entries = await readZipEntries(data);
  const sharedBytes = entries.get("xl/sharedStrings.xml");
  const shared = sharedBytes
    ? parseSharedStrings(new TextDecoder("utf-8", { fatal: false }).decode(sharedBytes))
    : [];
  const sheetNames: string[] = [];
  const wbBytes = entries.get("xl/workbook.xml");
  if (wbBytes) {
    const wbXml = new TextDecoder("utf-8", { fatal: false }).decode(wbBytes);
    for (const m of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(m[1]!));
    }
  }
  const sheetKeys = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (sheetKeys.length === 0) {
    throw new Problem(400, "Invalid XLSX file (no worksheets found).");
  }
  const sections: string[] = [];
  let totalRows = 0;

  for (const [idx, key] of sheetKeys.slice(0, 8).entries()) {
    const xml = new TextDecoder("utf-8", { fatal: false }).decode(entries.get(key)!);
    const rows: string[][] = [];
    for (const rMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      let nextCol = 0;
      for (const cMatch of (rMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cMatch[1] ?? "";
        const body = cMatch[2] ?? "";
        const refMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
        const targetCol = refMatch ? colLettersToIndex(refMatch[1]!) : nextCol;
        const colIdx = targetCol >= 0 && targetCol < 128 ? targetCol : nextCol;
        while (cells.length < colIdx) cells.push("");
        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const t = typeMatch?.[1];
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        const isMatch = body.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/);
        let value = "";
        if (t === "s" && vMatch) {
          value = shared[Number(vMatch[1])] ?? "";
        } else if (t === "inlineStr" && isMatch) {
          value = decodeXmlEntities(isMatch[1] ?? "");
        } else if (t === "b" && vMatch) {
          value = vMatch[1] === "1" ? "TRUE" : "FALSE";
        } else if (vMatch) {
          value = decodeXmlEntities(vMatch[1] ?? "");
        }
        cells[colIdx] = value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
        nextCol = colIdx + 1;
      }
      if (cells.some(Boolean)) rows.push(cells);
      if (rows.length >= 200) break;
    }
    totalRows += rows.length;
    const title = sheetNames[idx] ?? `Sheet ${idx + 1}`;
    const lines = [`### Sheet: ${title}`];
    if (rows.length > 0) {
      const width = Math.max(...rows.map((r) => r.length));
      const pad = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? "");
      lines.push(`| ${pad(rows[0]!).join(" | ")} |`);
      lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
      for (const row of rows.slice(1, 51)) {
        lines.push(`| ${pad(row).join(" | ")} |`);
      }
      if (rows.length > 51) lines.push(`*(${rows.length - 51} additional rows omitted from preview)*`);
    } else {
      lines.push("*(Empty worksheet)*");
    }
    sections.push(lines.join("\n"));
  }

  return {
    text: sections.join("\n\n"),
    metadata: { sheetCount: sheetKeys.length, sheetNames, totalRows },
  };
}

function verifyImageMagic(data: Uint8Array, ext: string): { mime: string } {
  if (ext === "png") {
    if (
      data.length < 8 ||
      data[0] !== 0x89 || data[1] !== 0x50 || data[2] !== 0x4e || data[3] !== 0x47
    ) {
      throw new Problem(400, "Invalid PNG file signature.");
    }
    return { mime: "image/png" };
  }
  if (ext === "jpg" || ext === "jpeg") {
    if (data.length < 3 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
      throw new Problem(400, "Invalid JPEG file signature.");
    }
    return { mime: "image/jpeg" };
  }
  if (ext === "webp") {
    if (data.length < 12 || asciiAt(data, 0, 4) !== "RIFF" || asciiAt(data, 8, 4) !== "WEBP") {
      throw new Problem(400, "Invalid WebP file signature.");
    }
    return { mime: "image/webp" };
  }
  throw new Problem(400, "Unsupported image format.");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Validates and extracts structured intelligence from PDF, DOCX, XLSX, CSV, JSON,
 * Markdown, source-code files, and verified PNG/JPEG/WebP images.
 */
export async function parseAttachment(
  name: string,
  data: Uint8Array,
): Promise<ParsedAttachment> {
  if (!isSafeAttachmentFilename(name)) {
    throw new Problem(400, "Unsupported or unsafe filename.");
  }
  if (!data.length) {
    throw new Problem(400, "Uploaded file is empty.");
  }
  const kind = classifyFileKind(name);
  const ext = getFileExtension(name);
  const maxBytes =
    kind === "image"
      ? MAX_IMAGE_BYTES
      : kind === "pdf" || kind === "docx" || kind === "xlsx"
        ? MAX_DOCUMENT_BYTES
        : MAX_TEXT_FILE_BYTES;
  if (data.length > maxBytes) {
    throw new Problem(
      413,
      `File "${name}" exceeds the ${Math.round(maxBytes / 1024)} KiB limit for ${kind} files.`,
    );
  }

  let rawText = "";
  let metadata: Record<string, unknown> = {};
  let imageDataUrl: string | undefined;

  if (kind === "pdf") {
    const out = await parsePdf(data);
    rawText = out.text;
    metadata = out.metadata;
  } else if (kind === "docx") {
    const out = await parseDocx(data);
    rawText = out.text;
    metadata = out.metadata;
  } else if (kind === "xlsx") {
    const out = await parseXlsx(data);
    rawText = out.text;
    metadata = out.metadata;
  } else if (kind === "image") {
    const { mime } = verifyImageMagic(data, ext);
    metadata = { bytes: data.length, mime, visualAnalysisPerformed: false };
    rawText = `[Image attachment format-validated: ${name} (${mime}, ${data.length} bytes). Note: format validation is not visual understanding; image pixels are only analyzed when multimodal vision inference runs.]`;
    imageDataUrl = `data:${mime};base64,${toBase64(data)}`;
  } else {
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Problem(400, "Only valid UTF-8 text files are supported.");
    }
    if (decoded.charCodeAt(0) === 0xfeff) {
      decoded = decoded.slice(1);
    }
    if (/^(?:MZ|%PDF|PK\x03\x04)/.test(decoded) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoded)) {
      throw new Problem(400, "Binary or malformed control characters detected in text file.");
    }
    rawText = decoded;
    if (kind === "csv") {
      const summary = summarizeCsvData(decoded);
      metadata = {
        rowCount: summary.rowCount,
        columnCount: summary.columnCount,
        columns: summary.columns,
      };
    } else if (kind === "json") {
      try {
        const parsed = JSON.parse(decoded);
        metadata = {
          validJson: true,
          topLevelType: Array.isArray(parsed) ? "array" : typeof parsed,
          ...(Array.isArray(parsed) ? { length: parsed.length } : {}),
        };
      } catch (err) {
        metadata = {
          validJson: false,
          error: err instanceof Error ? err.message : "Invalid JSON",
        };
      }
    } else {
      metadata = { lineCount: decoded.split(/\r?\n/).length };
    }
  }

  const truncated = rawText.length > MAX_EXTRACTED_CHARS;
  return {
    name,
    kind,
    mimeType: mimeForFilename(name),
    bytes: data.length,
    text: truncated ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText,
    truncated,
    metadata,
    ...(imageDataUrl ? { imageDataUrl } : {}),
  };
}

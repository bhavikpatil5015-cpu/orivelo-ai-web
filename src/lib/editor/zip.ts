/**
 * Orivelo AI — Zero-Dependency Safe ZIP Import/Export Engine
 *
 * Uses standard Web `CompressionStream('deflate-raw')` /
 * `DecompressionStream('deflate-raw')` (with STORE fallback) and pure-TS CRC32.
 *
 * Security invariants enforced on import:
 * - Archive byte cap (10 MiB)
 * - Entry count cap (500)
 * - Single uncompressed file cap (512 KiB)
 * - Total uncompressed byte cap (20 MiB)
 * - Compression ratio cap (50x) to defeat zip bombs
 * - Rejects encrypted entries, symlinks, unsupported methods, traversal paths,
 *   and case-insensitive collisions
 * - Safely skips binary files and reports them in the summary
 */

import {
  EDITOR_LIMITS,
  detectLanguageFromPath,
  utf8ByteLength,
  validateEditorPath,
} from "./paths.ts";

export interface ZipInputFile {
  path: string;
  content: string;
}

export interface ZipImportResult {
  files: Array<{ path: string; content: string; byteSize: number; language: ReturnType<typeof detectLanguageFromPath> }>;
  skipped: Array<{ path: string; reason: string }>;
  totalBytes: number;
}

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isProbablyBinary(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.length, 4096);
  if (sample === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sample; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious++;
  }
  return suspicious / sample > 0.1;
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    await writer.write(new Uint8Array(input));
    await writer.close();
    const out = new Response(cs.readable);
    return new Uint8Array(await out.arrayBuffer());
  } catch {
    return null;
  }
}

async function inflateRawBounded(
  input: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser does not support compressed ZIP decompression.");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(new Uint8Array(input))
    .then(() => writer.close())
    .catch(() => {
      /* Error surfaced by reader */
    });
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`ZIP entry exceeds maximum allowed size (${Math.round(maxBytes / 1024)} KiB).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
    await writePromise;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.byteLength;
  }
  return result;
}

/**
 * Strips a shared top-level wrapper folder (common in GitHub/editor ZIP exports).
 */
function stripCommonRoot(paths: string[]): string[] {
  if (paths.length === 0) return paths;
  const firstSlash = paths[0].indexOf("/");
  if (firstSlash === -1) return paths;
  const prefix = paths[0].slice(0, firstSlash + 1);
  if (paths.every((p) => p.startsWith(prefix))) {
    return paths.map((p) => p.slice(prefix.length));
  }
  return paths;
}

/**
 * Exports project files into a valid ZIP archive blob (DEFLATE when available, STORE fallback).
 */
export async function exportProjectToZip(
  files: ReadonlyArray<ZipInputFile>,
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  let validCount = 0;

  for (const file of files) {
    const check = validateEditorPath(file.path);
    if (!check.ok) continue;
    const nameBytes = encoder.encode(check.path);
    const rawBytes = encoder.encode(file.content);
    if (rawBytes.byteLength > EDITOR_LIMITS.MAX_FILE_BYTES) continue;
    const checksum = crc32(rawBytes);

    let method = 0;
    let payload: Uint8Array = rawBytes;
    if (rawBytes.byteLength >= 64) {
      const compressed = await deflateRaw(rawBytes);
      if (compressed && compressed.byteLength < rawBytes.byteLength) {
        method = 8;
        payload = compressed;
      }
    }

    // Local file header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.byteLength);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true); // signature
    lhv.setUint16(4, 20, true); // version needed
    lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lhv.setUint16(8, method, true);
    lhv.setUint16(10, 0, true);
    lhv.setUint16(12, 0x5421, true);
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, payload.byteLength, true);
    lhv.setUint32(22, rawBytes.byteLength, true);
    lhv.setUint16(26, nameBytes.byteLength, true);
    lhv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, payload);

    // Central directory header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.byteLength);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true);
    chv.setUint16(4, 20, true);
    chv.setUint16(6, 20, true);
    chv.setUint16(8, 0x0800, true);
    chv.setUint16(10, method, true);
    chv.setUint16(12, 0, true);
    chv.setUint16(14, 0x5421, true);
    chv.setUint32(16, checksum, true);
    chv.setUint32(20, payload.byteLength, true);
    chv.setUint32(24, rawBytes.byteLength, true);
    chv.setUint16(28, nameBytes.byteLength, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.byteLength + payload.byteLength;
    validCount += 1;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, validCount, true);
  ev.setUint16(10, validCount, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.byteLength;
  const archive = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    archive.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of centralParts) {
    archive.set(part, cursor);
    cursor += part.byteLength;
  }
  archive.set(eocd, cursor);
  return archive;
}

/**
 * Safely parses and validates a ZIP archive buffer into text project files.
 */
export async function importProjectFromZip(
  archiveBytes: Uint8Array,
): Promise<ZipImportResult> {
  if (archiveBytes.byteLength === 0) {
    throw new Error("The selected ZIP file is empty.");
  }
  if (archiveBytes.byteLength > EDITOR_LIMITS.MAX_ZIP_BYTES) {
    throw new Error("ZIP archive exceeds the 10 MiB safety limit.");
  }

  const view = new DataView(
    archiveBytes.buffer,
    archiveBytes.byteOffset,
    archiveBytes.byteLength,
  );

  // Locate End of Central Directory (last 64 KiB + 22 bytes)
  const minPos = Math.max(0, archiveBytes.byteLength - 65557);
  let eocdPos = -1;
  for (let i = archiveBytes.byteLength - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error("Invalid or unsupported ZIP archive.");
  }

  const entryCount = view.getUint16(eocdPos + 10, true);
  const centralSize = view.getUint32(eocdPos + 12, true);
  const centralOffset = view.getUint32(eocdPos + 16, true);

  if (entryCount > EDITOR_LIMITS.MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive has too many entries (max ${EDITOR_LIMITS.MAX_ZIP_ENTRIES}).`);
  }
  if (centralOffset + centralSize > eocdPos) {
    throw new Error("ZIP central directory is corrupted.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  interface RawEntry {
    rawName: string;
    method: number;
    flags: number;
    compSize: number;
    uncompSize: number;
    expectedCrc: number;
    localHeaderOffset: number;
    externalAttrs: number;
  }

  const rawEntries: RawEntry[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > archiveBytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("ZIP central directory entry is corrupted.");
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > archiveBytes.byteLength) {
      throw new Error("ZIP entry name is truncated.");
    }
    const rawName = decoder.decode(archiveBytes.subarray(cursor + 46, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (!rawName.endsWith("/")) {
      rawEntries.push({
        rawName,
        method,
        flags,
        compSize,
        uncompSize,
        expectedCrc,
        localHeaderOffset,
        externalAttrs,
      });
    }
  }

  const strippedNames = stripCommonRoot(
    rawEntries.map((e) => e.rawName.replace(/\\/g, "/")),
  );

  const files: ZipImportResult["files"] = [];
  const skipped: ZipImportResult["skipped"] = [];
  const seenLower = new Set<string>();
  let totalBytes = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const normalizedCandidate = strippedNames[i];

    // Skip OS metadata and node_modules safely
    if (
      normalizedCandidate.startsWith("__MACOSX/") ||
      normalizedCandidate.includes("/node_modules/") ||
      normalizedCandidate.startsWith("node_modules/") ||
      normalizedCandidate.includes("/.git/") ||
      normalizedCandidate.startsWith(".git/")
    ) {
      skipped.push({ path: normalizedCandidate, reason: "Ignored metadata/dependency directory" });
      continue;
    }

    // Reject POSIX symlinks (mode 0120000)
    const unixMode = (entry.externalAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      skipped.push({ path: normalizedCandidate, reason: "Symlinks are blocked for security" });
      continue;
    }

    // Reject encrypted entries
    if (entry.flags & 0x1) {
      skipped.push({ path: normalizedCandidate, reason: "Encrypted entries are unsupported" });
      continue;
    }

    const pathCheck = validateEditorPath(normalizedCandidate);
    if (!pathCheck.ok) {
      skipped.push({ path: normalizedCandidate.slice(0, 80), reason: pathCheck.reason });
      continue;
    }

    const lower = pathCheck.path.toLowerCase();
    if (seenLower.has(lower)) {
      skipped.push({ path: pathCheck.path, reason: "Duplicate path (case-insensitive)" });
      continue;
    }

    if (entry.uncompSize > EDITOR_LIMITS.MAX_FILE_BYTES) {
      skipped.push({ path: pathCheck.path, reason: "Exceeds 512 KiB per-file limit" });
      continue;
    }
    if (entry.compSize > 0 && entry.uncompSize / entry.compSize > EDITOR_LIMITS.MAX_ZIP_RATIO) {
      throw new Error(`Unsafe compression ratio detected in "${pathCheck.path}".`);
    }
    if (totalBytes + entry.uncompSize > EDITOR_LIMITS.MAX_PROJECT_BYTES) {
      throw new Error("ZIP archive exceeds the 20 MiB uncompressed project limit.");
    }

    const lOff = entry.localHeaderOffset;
    if (lOff + 30 > archiveBytes.byteLength || view.getUint32(lOff, true) !== 0x04034b50) {
      throw new Error(`Corrupted local header for "${pathCheck.path}".`);
    }
    const localNameLen = view.getUint16(lOff + 26, true);
    const localExtraLen = view.getUint16(lOff + 28, true);
    const dataStart = lOff + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > archiveBytes.byteLength) {
      throw new Error(`Truncated archive data for "${pathCheck.path}".`);
    }

    const compBytes = archiveBytes.subarray(dataStart, dataEnd);
    let rawBytes: Uint8Array;
    if (entry.method === 0) {
      rawBytes = compBytes;
    } else if (entry.method === 8) {
      rawBytes = await inflateRawBounded(compBytes, EDITOR_LIMITS.MAX_FILE_BYTES);
    } else {
      skipped.push({ path: pathCheck.path, reason: `Unsupported compression method (${entry.method})` });
      continue;
    }

    if (crc32(rawBytes) !== entry.expectedCrc) {
      throw new Error(`Integrity check failed for "${pathCheck.path}".`);
    }

    if (isProbablyBinary(rawBytes)) {
      skipped.push({ path: pathCheck.path, reason: "Binary file skipped (text editor only)" });
      continue;
    }

    const content = decoder.decode(rawBytes);
    const byteSize = utf8ByteLength(content);
    if (byteSize > EDITOR_LIMITS.MAX_FILE_BYTES) {
      skipped.push({ path: pathCheck.path, reason: "Exceeds 512 KiB UTF-8 limit" });
      continue;
    }
    if (totalBytes + byteSize > EDITOR_LIMITS.MAX_PROJECT_BYTES) {
      throw new Error("ZIP archive exceeds the 20 MiB uncompressed project limit.");
    }

    seenLower.add(lower);
    totalBytes += byteSize;
    files.push({
      path: pathCheck.path,
      content,
      byteSize,
      language: detectLanguageFromPath(pathCheck.path),
    });
  }

  return { files, skipped, totalBytes };
}

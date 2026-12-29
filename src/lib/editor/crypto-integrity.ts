/**
 * Orivelo AI — Cryptographic Integrity Verification (Web Crypto SHA-256)
 *
 * Used for ALL security-sensitive durable task checkpoints, recovery journals,
 * and rollback snapshots. Non-cryptographic FNV-1a is reserved strictly for
 * non-security deduplication and cache fingerprinting.
 */

const TEXT_ENCODER = new TextEncoder();

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(",")}}`;
}

/**
 * Computes a lowercase 64-char SHA-256 hex digest using Web Crypto.
 * Compatible with Cloudflare Workers, Node.js 20+, and modern browsers.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const raw = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Constant-time SHA-256 hex comparison to avoid timing leaks on verification.
 */
export function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== 64 || b.length !== 64) return false;
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  let diff = 0;
  for (let i = 0; i < 64; i++) {
    diff |= al.charCodeAt(i) ^ bl.charCodeAt(i);
  }
  return diff === 0;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export async function computeCheckpointSha256(
  stepIndex: number,
  completedStepIds: ReadonlyArray<string>,
  hasMutations: boolean,
  payload: Record<string, unknown>,
): Promise<string> {
  const canonical = `${stepIndex}|${completedStepIds.join(",")}|${hasMutations ? 1 : 0}|${canonicalJsonStringify(payload)}`;
  return sha256Hex(canonical);
}

export async function verifyCheckpointSha256(
  expectedSha256: string,
  stepIndex: number,
  completedStepIds: ReadonlyArray<string>,
  hasMutations: boolean,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (!isValidSha256Hex(expectedSha256)) return false;
  const actual = await computeCheckpointSha256(
    stepIndex,
    completedStepIds,
    hasMutations,
    payload,
  );
  return constantTimeHexEqual(expectedSha256, actual);
}

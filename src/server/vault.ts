/**
 * Orivelo AI — Encrypted Credential Vault (AES-256-GCM, Web Crypto)
 *
 * Encrypts per-user MCP tokens, OAuth tokens/verifiers, and custom plugin API
 * keys using AES-256-GCM with Additional Authenticated Data (AAD) bound to
 * `userId:purpose:recordId` so ciphertexts cannot be transplanted across users
 * or records.
 *
 * Supports key-versioned `v2:<keyId>:<iv>:<ct>` envelopes while transparently
 * decrypting legacy `v1:<iv>:<ct>` envelopes and rotating via
 * `ORIVELO_VAULT_PREVIOUS_KEY` / `ORIVELO_VAULT_PREVIOUS_KEYS`.
 */

import { Problem } from "./security.ts";

const LEGACY_PREFIX = "v1";
const ENVELOPE_PREFIX = "v2";
const IV_BYTES = 12;

let cachedTestKeyMaterial: string | null = null;
let cachedPreviousTestKeyMaterials: string[] = [];
let cachedTestKeyId: string | null = null;

export function setVaultKeyForTests(
  secret: string | null,
  previousSecret: string | string[] | null = null,
  keyId: string | null = null,
): void {
  cachedTestKeyMaterial = secret;
  cachedTestKeyId = keyId;
  if (!previousSecret) {
    cachedPreviousTestKeyMaterials = [];
  } else if (Array.isArray(previousSecret)) {
    cachedPreviousTestKeyMaterials = previousSecret.filter((s) => s.length >= 16);
  } else {
    cachedPreviousTestKeyMaterials = previousSecret.length >= 16 ? [previousSecret] : [];
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.APP_ORIGIN?.startsWith("https://"))
  );
}

/**
 * Resolves the primary encryption key for new vault envelopes.
 * In production, a dedicated `ORIVELO_VAULT_KEY` (>= 16 chars; >= 32 recommended)
 * is required so credential encryption is decoupled from `SUPABASE_SECRET_KEY`.
 */
function resolveMasterSecret(): string {
  const explicit = process.env.ORIVELO_VAULT_KEY?.trim();
  if (explicit && explicit.length >= 16) return explicit;
  if (cachedTestKeyMaterial && cachedTestKeyMaterial.length >= 16) {
    return cachedTestKeyMaterial;
  }
  const allowSharedFallback =
    !isProductionRuntime() || process.env.ORIVELO_VAULT_ALLOW_SHARED_KEY === "1";
  const supabaseSecret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (allowSharedFallback && supabaseSecret && supabaseSecret.length >= 16) {
    return supabaseSecret;
  }
  throw new Problem(
    503,
    "Dedicated encrypted credential vault key is not configured (set ORIVELO_VAULT_KEY).",
    { code: "vault_unconfigured" },
  );
}

export function isDedicatedVaultKeyConfigured(): boolean {
  const explicit = process.env.ORIVELO_VAULT_KEY?.trim();
  return Boolean(explicit && explicit.length >= 32);
}

function resolvePreviousMasterSecrets(): string[] {
  const out: string[] = [];
  const multi = process.env.ORIVELO_VAULT_PREVIOUS_KEYS?.trim();
  if (multi) {
    for (const part of multi.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length >= 16) out.push(trimmed);
    }
  }
  const single = process.env.ORIVELO_VAULT_PREVIOUS_KEY?.trim();
  if (single && single.length >= 16 && !out.includes(single)) {
    out.push(single);
  }
  // Decrypt-only backward-compatible fallback for credentials originally encrypted
  // under SUPABASE_SECRET_KEY prior to configuring a dedicated ORIVELO_VAULT_KEY.
  if (process.env.ORIVELO_VAULT_ALLOW_LEGACY_SECRET_FALLBACK !== "0") {
    const legacyShared = process.env.SUPABASE_SECRET_KEY?.trim();
    if (legacyShared && legacyShared.length >= 16 && !out.includes(legacyShared)) {
      out.push(legacyShared);
    }
  }
  for (const t of cachedPreviousTestKeyMaterials) {
    if (t.length >= 16 && !out.includes(t)) out.push(t);
  }
  return out;
}

async function computeKeyId(secret: string): Promise<string> {
  const explicit = process.env.ORIVELO_VAULT_KEY_ID?.trim();
  if (explicit && /^[a-zA-Z0-9_-]{1,24}$/.test(explicit) && !cachedTestKeyMaterial) {
    return explicit;
  }
  if (cachedTestKeyId && /^[a-zA-Z0-9_-]{1,24}$/.test(cachedTestKeyId) && secret === cachedTestKeyMaterial) {
    return cachedTestKeyId;
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`orivelo-kid:${secret}`),
  );
  return [...new Uint8Array(digest).subarray(0, 4)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function isVaultConfigured(): boolean {
  try {
    resolveMasterSecret();
    return true;
  } catch {
    return false;
  }
}

export function getEnvelopeKeyId(envelope: string | null | undefined): string | null {
  if (!envelope || typeof envelope !== "string") return null;
  const parts = envelope.split(":");
  if (parts.length === 4 && parts[0] === ENVELOPE_PREFIX) return parts[1] || null;
  if (parts.length === 3 && parts[0] === LEGACY_PREFIX) return "v1-legacy";
  return null;
}

async function deriveAesKey(purpose: string, secretOverride?: string): Promise<CryptoKey> {
  const rawSecret = new TextEncoder().encode(secretOverride ?? resolveMasterSecret());
  const baseKey = await crypto.subtle.importKey(
    "raw",
    rawSecret,
    { name: "HKDF" },
    false,
    ["deriveKey"],
  );
  const salt = new TextEncoder().encode("orivelo-ai-vault-v1");
  const info = new TextEncoder().encode(`purpose:${purpose}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function buildAad(userId: string, purpose: string, recordId: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`u=${userId}\np=${purpose}\nr=${recordId}`);
  const buf = new ArrayBuffer(encoded.byteLength);
  const view = new Uint8Array(buf);
  view.set(encoded);
  return view;
}

export interface VaultContext {
  userId: string;
  purpose: "mcp_auth" | "plugin_auth" | "oauth_token";
  recordId: string;
}

/**
 * Encrypts a UTF-8 secret string bound cryptographically to the user, purpose, and record ID.
 * Writes versioned `v2:<keyId>:<iv>:<ct>` envelopes for safe key rotation tracking.
 */
export async function encryptSecret(plaintext: string, ctx: VaultContext): Promise<string> {
  if (!ctx.userId || !ctx.recordId) {
    throw new Problem(400, "Vault context requires userId and recordId.");
  }
  const secret = resolveMasterSecret();
  const [key, kid] = await Promise.all([
    deriveAesKey(ctx.purpose, secret),
    computeKeyId(secret),
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new TextEncoder().encode(plaintext);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: buildAad(ctx.userId, ctx.purpose, ctx.recordId) },
    key,
    data,
  );
  return `${ENVELOPE_PREFIX}:${kid}:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

/**
 * Decrypts a `v2` or legacy `v1` vault envelope strictly verifying user/purpose/record AAD binding.
 */
export async function decryptSecret(envelope: string, ctx: VaultContext): Promise<string> {
  if (!envelope || typeof envelope !== "string") {
    throw new Problem(400, "Invalid encrypted credential envelope.");
  }
  const parts = envelope.split(":");
  let ivB64: string;
  let ctB64: string;
  if (parts.length === 4 && parts[0] === ENVELOPE_PREFIX) {
    ivB64 = parts[2]!;
    ctB64 = parts[3]!;
  } else if (parts.length === 3 && parts[0] === LEGACY_PREFIX) {
    ivB64 = parts[1]!;
    ctB64 = parts[2]!;
  } else {
    throw new Problem(400, "Unsupported credential envelope version.");
  }

  let iv: Uint8Array;
  let ct: Uint8Array;
  try {
    iv = base64ToBytes(ivB64);
    ct = base64ToBytes(ctB64);
  } catch {
    throw new Problem(400, "Corrupted credential envelope encoding.");
  }
  if (iv.byteLength !== IV_BYTES || ct.byteLength < 16) {
    throw new Problem(400, "Corrupted credential envelope.");
  }

  const tryDecryptWith = async (secret: string) => {
    const key = await deriveAesKey(ctx.purpose, secret);
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv as Uint8Array<ArrayBuffer>,
        additionalData: buildAad(ctx.userId, ctx.purpose, ctx.recordId),
      },
      key,
      ct as Uint8Array<ArrayBuffer>,
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  };

  const candidates = [resolveMasterSecret(), ...resolvePreviousMasterSecrets()];
  for (const secret of candidates) {
    try {
      return await tryDecryptWith(secret);
    } catch {
      /* continue checking previous rotation keys */
    }
  }
  throw new Problem(
    403,
    "Credential decryption failed or ownership context mismatch.",
    { code: "vault_decrypt_failed" },
  );
}

/**
 * Re-encrypts a secret envelope under the current primary vault key during rotation.
 */
export async function rotateEncryptedSecret(
  envelope: string,
  ctx: VaultContext,
): Promise<string> {
  const plaintext = await decryptSecret(envelope, ctx);
  return encryptSecret(plaintext, ctx);
}

/**
 * Checks whether an envelope was encrypted under an older key or legacy v1 format.
 */
export async function needsKeyRotation(envelope: string): Promise<boolean> {
  if (!envelope.startsWith(`${ENVELOPE_PREFIX}:`)) return true;
  const currentKid = await computeKeyId(resolveMasterSecret());
  return getEnvelopeKeyId(envelope) !== currentKid;
}

/**
 * Returns a non-reversible masked preview of a secret for UI display only.
 */
export function maskSecret(value: string | undefined | null): string | null {
  if (!value || !value.trim()) return null;
  const clean = value.trim();
  if (clean.length <= 6) return "••••••";
  return `••••${clean.slice(-4)}`;
}

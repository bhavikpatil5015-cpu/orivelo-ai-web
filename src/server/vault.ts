/**
 * Orivelo AI — Encrypted Credential Vault (AES-256-GCM, Web Crypto)
 *
 * Encrypts per-user MCP tokens, OAuth tokens, and custom plugin API keys using
 * AES-256-GCM with Additional Authenticated Data (AAD) bound to
 * `userId:purpose:recordId` so ciphertexts cannot be transplanted across users
 * or records. Zero external dependencies; compatible with Node.js and Cloudflare Workers.
 */

import { Problem } from "./security.ts";

const ENVELOPE_PREFIX = "v1";
const IV_BYTES = 12;

let cachedTestKeyMaterial: string | null = null;
let cachedPreviousTestKeyMaterial: string | null = null;

export function setVaultKeyForTests(secret: string | null, previousSecret: string | null = null): void {
  cachedTestKeyMaterial = secret;
  cachedPreviousTestKeyMaterial = previousSecret;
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

function resolveMasterSecret(): string {
  const explicit = process.env.ORIVELO_VAULT_KEY?.trim();
  if (explicit && explicit.length >= 16) return explicit;
  const supabaseSecret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (supabaseSecret && supabaseSecret.length >= 16) return supabaseSecret;
  if (cachedTestKeyMaterial && cachedTestKeyMaterial.length >= 16) {
    return cachedTestKeyMaterial;
  }
  throw new Problem(
    503,
    "Encrypted credential storage is not configured (set ORIVELO_VAULT_KEY or SUPABASE_SECRET_KEY).",
    { code: "vault_unconfigured" },
  );
}

function resolvePreviousMasterSecret(): string | null {
  const prev = process.env.ORIVELO_VAULT_PREVIOUS_KEY?.trim();
  if (prev && prev.length >= 16) return prev;
  if (cachedPreviousTestKeyMaterial && cachedPreviousTestKeyMaterial.length >= 16) {
    return cachedPreviousTestKeyMaterial;
  }
  return null;
}

export function isVaultConfigured(): boolean {
  try {
    resolveMasterSecret();
    return true;
  } catch {
    return false;
  }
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
 */
export async function encryptSecret(plaintext: string, ctx: VaultContext): Promise<string> {
  if (!ctx.userId || !ctx.recordId) {
    throw new Problem(400, "Vault context requires userId and recordId.");
  }
  const key = await deriveAesKey(ctx.purpose);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new TextEncoder().encode(plaintext);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: buildAad(ctx.userId, ctx.purpose, ctx.recordId) },
    key,
    data,
  );
  return `${ENVELOPE_PREFIX}:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

/**
 * Decrypts a vault envelope strictly verifying user/purpose/record AAD binding.
 */
export async function decryptSecret(envelope: string, ctx: VaultContext): Promise<string> {
  if (!envelope || typeof envelope !== "string") {
    throw new Problem(400, "Invalid encrypted credential envelope.");
  }
  const parts = envelope.split(":");
  if (parts.length !== 3 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Problem(400, "Unsupported credential envelope version.");
  }
  const iv = base64ToBytes(parts[1]!);
  const ct = base64ToBytes(parts[2]!);
  if (iv.byteLength !== IV_BYTES || ct.byteLength < 16) {
    throw new Problem(400, "Corrupted credential envelope.");
  }
  const tryDecryptWith = async (secret?: string) => {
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
  try {
    return await tryDecryptWith();
  } catch {
    const prevSecret = resolvePreviousMasterSecret();
    if (prevSecret) {
      try {
        return await tryDecryptWith(prevSecret);
      } catch {
        /* fall through to uniform error */
      }
    }
    throw new Problem(
      403,
      "Credential decryption failed or ownership context mismatch.",
      { code: "vault_decrypt_failed" },
    );
  }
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
 * Returns a non-reversible masked preview of a secret for UI display only.
 */
export function maskSecret(value: string | undefined | null): string | null {
  if (!value || !value.trim()) return null;
  const clean = value.trim();
  if (clean.length <= 6) return "••••••";
  return `••••${clean.slice(-4)}`;
}

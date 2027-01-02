/**
 * Orivelo AI — Collision-Safe, Reversible, Provider-Compatible Tool Aliases
 *
 * Ensures tool names passed to any LLM provider satisfy strict function-name
 * constraints (`^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$`, no dots, max 64 chars) while
 * guaranteeing deterministic collision resolution and fail-closed reverse lookup.
 */

export const MAX_PROVIDER_TOOL_NAME_LEN = 64;
export const PROVIDER_TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

/**
 * Deterministic 64-bit FNV-1a-style hex digest (two independent 32-bit lanes)
 * so alias generation is synchronous, portable across Workers/Node/browsers,
 * and zero-dependency.
 */
function deterministicHexHash(input: string, len = 8): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const combined =
    ((h1 >>> 0).toString(16).padStart(8, "0")) +
    ((h2 >>> 0).toString(16).padStart(8, "0"));
  return combined.slice(0, Math.max(8, Math.min(16, len)));
}

/**
 * Converts a canonical tool name into a base provider-safe identifier.
 * Leading digits/hyphens are prefixed with `t_`; dots and punctuation become `_`.
 */
export function sanitizeProviderToolBase(canonicalName: string): string {
  let cleaned = canonicalName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[-]+|[-_]+$/g, "");
  if (!cleaned) cleaned = "tool";
  if (!/^[a-z_]/.test(cleaned)) {
    cleaned = `t_${cleaned}`;
  }
  return cleaned;
}

function buildHashedAlias(base: string, canonicalName: string, hashLen: number): string {
  const suffix = `_${deterministicHexHash(canonicalName, hashLen)}`;
  const maxBaseLen = MAX_PROVIDER_TOOL_NAME_LEN - suffix.length;
  const trimmedBase = base.slice(0, Math.max(1, maxBaseLen)).replace(/_+$/g, "") || "t";
  return `${trimmedBase}${suffix}`;
}

export interface ToolAliasTable {
  /** Maps canonical internal tool name -> provider-safe <=64-char alias. */
  toAlias(canonicalName: string): string | null;
  /** Maps provider-safe alias -> exact canonical internal tool name (fail-closed: null if unknown). */
  fromAlias(alias: string): string | null;
  /** Immutable forward lookup entries. */
  entries(): ReadonlyArray<readonly [string, string]>;
  readonly size: number;
}

/**
 * Builds a collision-safe, bijective (reversible) alias table for a batch of
 * canonical tool names. Names that collide after sanitization OR exceed 64 chars
 * receive deterministic hashed suffixes guaranteed to stay within 64 characters.
 */
export function createToolAliasTable(canonicalNames: readonly string[]): ToolAliasTable {
  const uniqueCanonical = [...new Set(canonicalNames.map((n) => n.trim()).filter(Boolean))].sort();
  const baseCounts = new Map<string, number>();
  const bases = new Map<string, string>();

  for (const name of uniqueCanonical) {
    const base = sanitizeProviderToolBase(name);
    bases.set(name, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();

  for (const name of uniqueCanonical) {
    const base = bases.get(name)!;
    const collidesOrTooLong =
      base.length > MAX_PROVIDER_TOOL_NAME_LEN || (baseCounts.get(base) ?? 0) > 1;
    let alias = collidesOrTooLong ? buildHashedAlias(base, name, 8) : base;

    // Guarantee strict bijection even under adversarial hash prefix collisions.
    let attempt = 0;
    while (reverse.has(alias)) {
      attempt += 1;
      const salt = `${name}#${attempt}`;
      alias = buildHashedAlias(base, salt, Math.min(16, 8 + Math.floor(attempt / 2) * 2));
    }
    if (!PROVIDER_TOOL_NAME_RE.test(alias)) {
      throw new Error(`Generated invalid provider tool alias "${alias}" for "${name}".`);
    }
    forward.set(name, alias);
    reverse.set(alias, name);
  }

  return {
    toAlias: (canonicalName: string) => forward.get(canonicalName) ?? null,
    fromAlias: (alias: string) => reverse.get(alias) ?? null,
    entries: () => [...forward.entries()],
    get size() {
      return forward.size;
    },
  };
}

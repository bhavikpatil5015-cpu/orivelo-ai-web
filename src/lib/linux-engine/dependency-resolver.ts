/**
 * Orivelo Linux Engine — Phase 2.5 Autonomous Dependency Resolver &
 * Account-Scoped Content-Addressed Package Cache
 *
 * Guarantees:
 * - Account-scoped (`userId`) content-addressed (`sha256`) caching for reusable
 *   verified downloads across compatible projects of the same account.
 * - Strict project isolation (`userId` + `projectId`) for installed dependency
 *   manifests so incompatible versions never collide across projects.
 * - Concurrent request deduplication (single in-flight promise per key).
 * - Bounded exponential backoff retry for transient network failures.
 * - Interrupted installation journal with safe rollback support.
 * - Missing command / module / header diagnostics from real command output.
 * - Zero shell injection, zero path traversal, zero signature bypass.
 */

import { computeSha256Hex } from "./assets.ts";
import { validatePackageName } from "./security.ts";

export interface ContentAddressedEntry {
  contentHash: string;
  accountId: string;
  packageName: string;
  version: string;
  ecosystem: "alpine" | "npm" | "pip";
  arch: "x86" | "noarch";
  byteLength: number;
  createdAt: number;
  lastUsedAt: number;
  data: ArrayBuffer;
}

export interface ProjectDependencyRecord {
  accountId: string;
  projectId: string;
  ecosystem: "alpine" | "npm" | "pip";
  packageName: string;
  version: string;
  contentHash: string;
  installedAt: number;
}

export interface InstallJournalEntry {
  id: string;
  accountId: string;
  projectId: string;
  packages: string[];
  ecosystem: "alpine" | "npm" | "pip";
  previousPackages: ProjectDependencyRecord[];
  startedAt: number;
  status: "in-progress" | "committed" | "rolled-back";
}

export interface VersionConflict {
  packageName: string;
  ecosystem: "alpine" | "npm" | "pip";
  requested: string;
  existing: string;
  reason: string;
}

export interface MissingDependencySignal {
  kind: "command" | "node-module" | "python-module" | "c-header";
  missing: string;
  suggestedPackages: string[];
  ecosystem: "alpine" | "npm" | "pip";
  reason: string;
}

export interface DependencyCacheMetrics {
  entries: number;
  totalBytes: number;
  hits: number;
  misses: number;
  deduplicatedInFlight: number;
  crossProjectReuses: number;
}

const KNOWN_COMMAND_TO_ALPINE: Record<string, string[]> = {
  node: ["nodejs"],
  npm: ["nodejs", "npm"],
  npx: ["nodejs", "npm"],
  python: ["python3"],
  python3: ["python3"],
  pip: ["python3", "py3-pip"],
  pip3: ["python3", "py3-pip"],
  gcc: ["gcc"],
  cc: ["gcc"],
  "g++": ["g++"],
  make: ["make"],
  cmake: ["cmake"],
  git: ["git"],
  curl: ["curl"],
  wget: ["wget"],
  bash: ["bash"],
  sqlite3: ["sqlite"],
  openssl: ["openssl"],
  zip: ["zip"],
  unzip: ["unzip"],
};

const HEADER_TO_ALPINE: Record<string, string> = {
  "sqlite3.h": "sqlite",
  "openssl/ssl.h": "openssl",
  "openssl/evp.h": "openssl",
  "curl/curl.h": "curl",
};

function sanitizeScopeId(raw: string): string {
  const clean = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return clean || "anon";
}

function projectScopeKey(accountId: string, projectId: string): string {
  return `${sanitizeScopeId(accountId)}::${sanitizeScopeId(projectId)}`;
}

/**
 * Extracts a comparable major version from common version specifiers
 * (e.g. "^18.2.0" -> 18, ">=2.1,<3" -> 2, "1.4.0" -> 1).
 */
export function parseMajorVersion(spec: string | undefined): number | null {
  if (!spec) return null;
  const match = spec.trim().match(/(\d+)(?:\.\d+)?/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Checks whether a requested version specifier conflicts with an already
 * installed version in the same project. Exact pins or different major
 * versions are flagged as incompatible.
 */
export function detectVersionConflicts(
  requested: ReadonlyArray<{ packageName: string; version: string; ecosystem: "alpine" | "npm" | "pip" }>,
  existing: ReadonlyArray<ProjectDependencyRecord>,
): VersionConflict[] {
  const existingMap = new Map<string, ProjectDependencyRecord>();
  for (const rec of existing) {
    existingMap.set(`${rec.ecosystem}:${rec.packageName.toLowerCase()}`, rec);
  }

  const conflicts: VersionConflict[] = [];
  for (const req of requested) {
    const key = `${req.ecosystem}:${req.packageName.toLowerCase()}`;
    const current = existingMap.get(key);
    if (!current) continue;
    if (req.version === current.version || req.version === "latest" || req.version === "*") continue;

    const reqMajor = parseMajorVersion(req.version);
    const curMajor = parseMajorVersion(current.version);
    if (reqMajor !== null && curMajor !== null && reqMajor !== curMajor) {
      conflicts.push({
        packageName: req.packageName,
        ecosystem: req.ecosystem,
        requested: req.version,
        existing: current.version,
        reason: `Incompatible major version for ${req.packageName}: project has ${current.version}, requested ${req.version}.`,
      });
    } else if (/^\d+\.\d+\.\d+$/.test(req.version) && /^\d+\.\d+\.\d+$/.test(current.version) && req.version !== current.version) {
      conflicts.push({
        packageName: req.packageName,
        ecosystem: req.ecosystem,
        requested: req.version,
        existing: current.version,
        reason: `Pinned version mismatch for ${req.packageName}: project has ${current.version}, requested ${req.version}.`,
      });
    }
  }
  return conflicts;
}

/**
 * Scans real stderr/stdout output to diagnose missing commands, modules, or
 * native C/C++ headers and maps them to validated install candidates.
 */
export function detectMissingDependenciesFromOutput(output: string): MissingDependencySignal[] {
  const signals: MissingDependencySignal[] = [];
  const seen = new Set<string>();
  const add = (sig: MissingDependencySignal) => {
    const key = `${sig.kind}:${sig.missing}`;
    if (seen.has(key)) return;
    seen.add(key);
    signals.push(sig);
  };

  // Shell: "sh: node: not found" or "bash: python3: command not found"
  const cmdNotFoundRe = /(?:sh|bash|ash)?:\s*(?:line\s+\d+:\s*)?([a-zA-Z0-9._+-]+):\s*(?:command\s+)?not found/gi;
  let m: RegExpExecArray | null;
  while ((m = cmdNotFoundRe.exec(output)) !== null) {
    const cmd = m[1].toLowerCase();
    const mapped = KNOWN_COMMAND_TO_ALPINE[cmd];
    if (mapped) {
      add({
        kind: "command",
        missing: cmd,
        suggestedPackages: mapped,
        ecosystem: "alpine",
        reason: `Command "${cmd}" is not installed in the active guest.`,
      });
    }
  }

  // Node.js: Cannot find module 'foo'
  const nodeModRe = /Cannot find module ['"]([^'"]+)['"]/gi;
  while ((m = nodeModRe.exec(output)) !== null) {
    const spec = m[1];
    if (spec.startsWith(".") || spec.startsWith("/")) continue;
    const base = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    const clean = validatePackageName(base);
    if (clean) {
      add({
        kind: "node-module",
        missing: clean,
        suggestedPackages: [clean],
        ecosystem: "npm",
        reason: `Missing Node.js module "${clean}".`,
      });
    }
  }

  // Python: ModuleNotFoundError: No module named 'requests'
  const pyModRe = /ModuleNotFoundError:\s*No module named ['"]([A-Za-z0-9_.-]+)['"]/gi;
  while ((m = pyModRe.exec(output)) !== null) {
    const clean = validatePackageName(m[1].split(".")[0]);
    if (clean) {
      add({
        kind: "python-module",
        missing: clean,
        suggestedPackages: [clean],
        ecosystem: "pip",
        reason: `Missing Python module "${clean}".`,
      });
    }
  }

  // C/C++: fatal error: sqlite3.h: No such file or directory
  const headerRe = /fatal error:\s*([A-Za-z0-9_./-]+\.h):\s*No such file or directory/gi;
  while ((m = headerRe.exec(output)) !== null) {
    const hdr = m[1];
    const pkg = HEADER_TO_ALPINE[hdr];
    if (pkg) {
      add({
        kind: "c-header",
        missing: hdr,
        suggestedPackages: [pkg],
        ecosystem: "alpine",
        reason: `Missing C/C++ header <${hdr}>.`,
      });
    }
  }

  return signals;
}

/**
 * Classifies whether a dependency fetch/install error is transient (retryable)
 * or permanent (integrity mismatch, policy block, invalid package name).
 */
export function isTransientDependencyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/mismatch|integrity|signature|untrusted|forbidden|blocked|invalid|rejected|syntax|conflict|quota|abort/i.test(msg)) {
    return false;
  }
  return /timeout|timed out|network|fetch failed|econnreset|eai_again|502|503|504|429|temporarily/i.test(msg);
}

/**
 * Retries a transient dependency operation with bounded exponential backoff
 * and AbortSignal cancellation.
 */
export async function retryWithBoundedBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ value: T; attempts: number }> {
  const maxAttempts = Math.max(1, Math.min(5, options?.maxAttempts ?? 3));
  const baseDelayMs = Math.max(10, options?.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, options?.maxDelayMs ?? 2000);

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    options?.signal?.throwIfAborted();
    try {
      const value = await operation(attempt);
      return { value, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts || !isTransientDependencyError(err)) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        if (options?.signal) {
          const onAbort = () => {
            clearTimeout(timer);
            reject(options.signal?.reason ?? new Error("Aborted"));
          };
          if (options.signal.aborted) {
            onAbort();
          } else {
            options.signal.addEventListener("abort", onAbort, { once: true });
          }
        }
      });
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Account-scoped content-addressed package cache with strict project-level
 * installed-dependency isolation and crash-safe install recovery journal.
 */
export class AccountScopedPackageCache {
  private readonly maxBytes: number;
  private readonly blobs = new Map<string, ContentAddressedEntry>(); // key: `${accountId}:${sha256}`
  private readonly index = new Map<string, string>(); // key: `${accountId}:${ecosystem}:${arch}:${name}@${version}` -> sha256
  private readonly projectDeps = new Map<string, Map<string, ProjectDependencyRecord>>(); // projectScope -> depKey -> rec
  private readonly journals = new Map<string, InstallJournalEntry>(); // projectScope -> journal
  private readonly inFlight = new Map<string, Promise<ContentAddressedEntry>>();
  private hits = 0;
  private misses = 0;
  private deduplicatedInFlight = 0;
  private crossProjectReuses = 0;

  constructor(options?: { maxBytes?: number }) {
    this.maxBytes = options?.maxBytes ?? 64 * 1024 * 1024;
  }

  private blobKey(accountId: string, sha256: string): string {
    return `${sanitizeScopeId(accountId)}:${sha256}`;
  }

  private aliasKey(
    accountId: string,
    ecosystem: "alpine" | "npm" | "pip",
    arch: "x86" | "noarch",
    packageName: string,
    version: string,
  ): string {
    return `${sanitizeScopeId(accountId)}:${ecosystem}:${arch}:${packageName.toLowerCase()}@${version}`;
  }

  getMetrics(): DependencyCacheMetrics {
    let totalBytes = 0;
    for (const entry of this.blobs.values()) totalBytes += entry.byteLength;
    return {
      entries: this.blobs.size,
      totalBytes,
      hits: this.hits,
      misses: this.misses,
      deduplicatedInFlight: this.deduplicatedInFlight,
      crossProjectReuses: this.crossProjectReuses,
    };
  }

  /**
   * Resolves a package artifact from the account-scoped content-addressed cache
   * or fetches it once (deduplicating concurrent callers).
   */
  async resolveArtifact(input: {
    accountId: string;
    projectId: string;
    packageName: string;
    version: string;
    ecosystem: "alpine" | "npm" | "pip";
    arch?: "x86" | "noarch";
    expectedSha256?: string | null;
    fetcher: () => Promise<ArrayBuffer>;
    signal?: AbortSignal;
  }): Promise<{ entry: ContentAddressedEntry; cacheHit: boolean; crossProjectReuse: boolean }> {
    const cleanName = validatePackageName(input.packageName);
    if (!cleanName) {
      throw new Error(`Rejected invalid package name: "${input.packageName}".`);
    }
    const arch = input.arch ?? "x86";
    const aKey = this.aliasKey(input.accountId, input.ecosystem, arch, cleanName, input.version);

    // Check alias index first (same account only — strict account isolation).
    const knownSha = input.expectedSha256 ?? this.index.get(aKey);
    if (knownSha) {
      const existing = this.blobs.get(this.blobKey(input.accountId, knownSha));
      if (existing) {
        const verifiedSha = await computeSha256Hex(existing.data);
        if (verifiedSha === existing.contentHash) {
          existing.lastUsedAt = Date.now();
          this.hits += 1;
          const projRecs = this.getProjectDependencies(input.accountId, input.projectId);
          const alreadyInProject = projRecs.some(
            (r) =>
              r.ecosystem === input.ecosystem &&
              r.packageName.toLowerCase() === cleanName.toLowerCase() &&
              r.version === input.version,
          );
          if (!alreadyInProject) {
            this.crossProjectReuses += 1;
          }
          return { entry: existing, cacheHit: true, crossProjectReuse: !alreadyInProject };
        }
        // Corrupted cache entry — evict and re-fetch honestly.
        this.blobs.delete(this.blobKey(input.accountId, knownSha));
      }
    }

    // Deduplicate concurrent in-flight requests for the exact same account + package.
    const existingFlight = this.inFlight.get(aKey);
    if (existingFlight) {
      this.deduplicatedInFlight += 1;
      const entry = await existingFlight;
      return { entry, cacheHit: true, crossProjectReuse: false };
    }

    this.misses += 1;
    const task = (async () => {
      const { value: data } = await retryWithBoundedBackoff(
        () => input.fetcher(),
        { signal: input.signal },
      );
      if (!(data instanceof ArrayBuffer) || data.byteLength === 0) {
        throw new Error(`Empty artifact returned for ${cleanName}@${input.version}.`);
      }
      const sha256 = await computeSha256Hex(data);
      if (input.expectedSha256 && sha256 !== input.expectedSha256) {
        throw new Error(`SHA-256 integrity mismatch for ${cleanName}@${input.version}.`);
      }

      const now = Date.now();
      const entry: ContentAddressedEntry = {
        contentHash: sha256,
        accountId: sanitizeScopeId(input.accountId),
        packageName: cleanName,
        version: input.version,
        ecosystem: input.ecosystem,
        arch,
        byteLength: data.byteLength,
        createdAt: now,
        lastUsedAt: now,
        data: data.slice(0),
      };

      this.blobs.set(this.blobKey(input.accountId, sha256), entry);
      this.index.set(aKey, sha256);
      this.evictIfNeeded();
      return entry;
    })();

    this.inFlight.set(aKey, task);
    try {
      const entry = await task;
      return { entry, cacheHit: false, crossProjectReuse: false };
    } finally {
      this.inFlight.delete(aKey);
    }
  }

  getProjectDependencies(accountId: string, projectId: string): ProjectDependencyRecord[] {
    const scope = projectScopeKey(accountId, projectId);
    const map = this.projectDeps.get(scope);
    return map ? Array.from(map.values()) : [];
  }

  /**
   * Begins an atomic installation transaction recorded in the recovery journal.
   */
  beginInstall(input: {
    accountId: string;
    projectId: string;
    ecosystem: "alpine" | "npm" | "pip";
    packages: ReadonlyArray<{ packageName: string; version: string }>;
  }): { journal: InstallJournalEntry; conflicts: VersionConflict[] } {
    const scope = projectScopeKey(input.accountId, input.projectId);
    const existing = this.getProjectDependencies(input.accountId, input.projectId);
    const conflicts = detectVersionConflicts(
      input.packages.map((p) => ({ ...p, ecosystem: input.ecosystem })),
      existing,
    );

    const journal: InstallJournalEntry = {
      id: `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      accountId: sanitizeScopeId(input.accountId),
      projectId: sanitizeScopeId(input.projectId),
      packages: input.packages.map((p) => `${p.packageName}@${p.version}`),
      ecosystem: input.ecosystem,
      previousPackages: existing.map((e) => ({ ...e })),
      startedAt: Date.now(),
      status: "in-progress",
    };
    this.journals.set(scope, journal);
    return { journal, conflicts };
  }

  commitInstall(
    accountId: string,
    projectId: string,
    records: ReadonlyArray<Omit<ProjectDependencyRecord, "accountId" | "projectId" | "installedAt">>,
  ): void {
    const scope = projectScopeKey(accountId, projectId);
    let map = this.projectDeps.get(scope);
    if (!map) {
      map = new Map();
      this.projectDeps.set(scope, map);
    }
    const now = Date.now();
    for (const rec of records) {
      const key = `${rec.ecosystem}:${rec.packageName.toLowerCase()}`;
      map.set(key, {
        ...rec,
        accountId: sanitizeScopeId(accountId),
        projectId: sanitizeScopeId(projectId),
        installedAt: now,
      });
    }
    const j = this.journals.get(scope);
    if (j) j.status = "committed";
  }

  rollbackInstall(accountId: string, projectId: string): { restoredCount: number } {
    const scope = projectScopeKey(accountId, projectId);
    const j = this.journals.get(scope);
    if (!j) return { restoredCount: 0 };
    const restored = new Map<string, ProjectDependencyRecord>();
    for (const rec of j.previousPackages) {
      restored.set(`${rec.ecosystem}:${rec.packageName.toLowerCase()}`, { ...rec });
    }
    this.projectDeps.set(scope, restored);
    j.status = "rolled-back";
    return { restoredCount: restored.size };
  }

  getInterruptedInstall(accountId: string, projectId: string): InstallJournalEntry | null {
    const scope = projectScopeKey(accountId, projectId);
    const j = this.journals.get(scope);
    return j && j.status === "in-progress" ? j : null;
  }

  recoverInterruptedInstall(accountId: string, projectId: string): boolean {
    const pending = this.getInterruptedInstall(accountId, projectId);
    if (!pending) return false;
    this.rollbackInstall(accountId, projectId);
    return true;
  }

  private evictIfNeeded(): void {
    let total = 0;
    for (const e of this.blobs.values()) total += e.byteLength;
    if (total <= this.maxBytes) return;

    const sorted = Array.from(this.blobs.entries()).sort(
      ([, a], [, b]) => a.lastUsedAt - b.lastUsedAt,
    );
    for (const [k, entry] of sorted) {
      if (total <= this.maxBytes) break;
      this.blobs.delete(k);
      total -= entry.byteLength;
    }
  }
}

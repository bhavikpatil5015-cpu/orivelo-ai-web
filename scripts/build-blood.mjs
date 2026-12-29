#!/usr/bin/env node
/**
 * Orivelo AI — Reproducible Blood Core WASM Build & Integrity Verification Script
 *
 * Modes:
 *   node scripts/build-blood.mjs --verify-only   (default if `blood` CLI absent)
 *   node scripts/build-blood.mjs --build         (compiles blood/orivelo_core using pinned Blood v0.0.26)
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const LOCK_PATH = path.join(ROOT, "blood", "TOOLCHAIN.lock.json");
const PKG_DIR = path.join(ROOT, "blood", "orivelo_core");
const OUT_WASM = path.join(ROOT, "src", "lib", "blood", "orivelo-core.wasm");
const OUT_META = path.join(ROOT, "src", "lib", "blood", "orivelo-core.meta.json");

const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
const wantBuild = process.argv.includes("--build");

function verifyWasmArtifact(wasmPath, metaPath) {
  assert.ok(fs.existsSync(wasmPath), `Missing WASM artifact: ${wasmPath}`);
  assert.ok(fs.existsSync(metaPath), `Missing metadata file: ${metaPath}`);
  const bytes = fs.readFileSync(wasmPath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));

  assert.equal(meta.bloodVersion, lock.blood.version, "bloodVersion mismatch vs TOOLCHAIN.lock.json");
  assert.equal(meta.bloodCommit, lock.blood.git_commit, "bloodCommit mismatch vs TOOLCHAIN.lock.json");
  assert.equal(meta.abiVersion, lock.abi.core_version, "abiVersion mismatch vs TOOLCHAIN.lock.json");
  assert.equal(meta.wasmBytes, bytes.length, "wasmBytes mismatch");
  assert.equal(meta.wasmSha256, sha256, "wasmSha256 integrity check failed!");

  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  const exports = WebAssembly.Module.exports(mod).map((e) => e.name);
  assert.equal(imports.length, 0, `Expected 0 WASM host imports, got ${imports.length}`);
  for (const req of lock.abi.required_exports) {
    assert.ok(exports.includes(req), `Missing required export "${req}"`);
  }
  const inst = new WebAssembly.Instance(mod, {});
  const e = inst.exports;
  e.__wasm_call_ctors?.();
  assert.equal(e.orivelo_core_version() >>> 0, lock.abi.core_version, "ABI version mismatch");
  assert.equal(e.orivelo_pages(0) >>> 0, 0);
  assert.equal(e.orivelo_pages(26) >>> 0, 2);

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "verify",
        bloodVersion: meta.bloodVersion,
        abiVersion: meta.abiVersion,
        wasmBytes: bytes.length,
        wasmSha256: sha256,
        imports: 0,
        exports: exports.length,
      },
      null,
      2,
    ),
  );
}

if (wantBuild) {
  const bloodBin = process.env.BLOOD_BIN || "blood";
  const verOut = execFileSync(bloodBin, ["--version"], { encoding: "utf8" }).trim();
  if (!verOut.includes(`blood ${lock.blood.version}`)) {
    throw new Error(`Expected blood ${lock.blood.version}, got "${verOut}"`);
  }
  execFileSync(bloodBin, ["test"], { cwd: PKG_DIR, stdio: "inherit" });
  execFileSync(bloodBin, ["check"], { cwd: PKG_DIR, stdio: "inherit" });
  execFileSync(
    bloodBin,
    ["build", "orivelo_core.root", "--target", lock.blood.target, "--emit", lock.blood.emit, "-o", OUT_WASM],
    {
      cwd: PKG_DIR,
      stdio: "inherit",
      env: { ...process.env, BLOOD_CPU: lock.blood.cpu },
    },
  );
  const bytes = fs.readFileSync(OUT_WASM);
  const mod = new WebAssembly.Module(bytes);
  const meta = {
    schema: 1,
    bloodVersion: lock.blood.version,
    bloodCommit: lock.blood.git_commit,
    abiVersion: lock.abi.core_version,
    wasmBytes: bytes.length,
    wasmSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    imports: WebAssembly.Module.imports(mod).map((x) => `${x.module}.${x.name}`),
    exports: WebAssembly.Module.exports(mod).map((x) => x.name),
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT_META, JSON.stringify(meta, null, 2) + "\n");
}

verifyWasmArtifact(OUT_WASM, OUT_META);

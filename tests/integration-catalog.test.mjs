import test from "node:test";
import assert from "node:assert/strict";
import { INTEGRATION_CATALOG, catalogConnectionMatches, getCatalogEntry } from "../src/lib/integration-catalog.ts";

test("catalog has three unique, approval-gated, private read-only recipes", () => {
  assert.equal(INTEGRATION_CATALOG.length, 3);
  assert.equal(new Set(INTEGRATION_CATALOG.map(e => e.id)).size, 3);
  for (const entry of INTEGRATION_CATALOG) {
    const { manifest } = entry;
    assert.equal(manifest.visibility, "private");
    assert.equal(manifest.auth.type, "bearer");
    assert.equal(new URL(manifest.baseUrl).protocol, "https:");
    assert.ok(manifest.actions.some(a => a.id === entry.testActionId));
    for (const action of manifest.actions) {
      assert.equal(action.method, "GET");
      assert.equal(action.defaultPermission, "ask");
      assert.equal(action.bodyMode, "none");
      assert.equal(action.idempotent, true);
    }
    assert.equal(getCatalogEntry(entry.id), entry);
    assert.ok(catalogConnectionMatches(manifest, entry));
    assert.equal(catalogConnectionMatches({...manifest, baseUrl:"https://example.com"}, entry), false);
    assert.equal(catalogConnectionMatches({...manifest, auth:{type:"none"}}, entry), false);
  }
  assert.equal(getCatalogEntry("missing"), undefined);
});

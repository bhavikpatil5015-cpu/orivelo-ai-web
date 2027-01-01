import test from "node:test";
import assert from "node:assert/strict";
import { ownedTotpFactors } from "../src/server/admin/mfa-factors.ts";

test("first enrollment recognizes the caller's unverified TOTP factor from all", () => {
  const pending = { id: "pending", factor_type: "totp", status: "unverified" };
  assert.deepEqual(ownedTotpFactors([pending]), [pending]);
  assert.equal(ownedTotpFactors([pending]).some((f) => f.id === "other-account"), false);
});

test("verified factors remain usable while non-TOTP and invalid statuses are rejected", () => {
  const verified = { id: "verified", factor_type: "totp", status: "verified" };
  const pending = { id: "pending", factor_type: "totp", status: "unverified" };
  const factors = ownedTotpFactors([verified, pending, { id: "phone", factor_type: "phone", status: "verified" }, { id: "invalid", factor_type: "totp", status: "invalid" }]);
  assert.deepEqual(factors, [verified, pending]);
  assert.deepEqual(factors.filter((f) => f.status === "unverified"), [pending]);
});

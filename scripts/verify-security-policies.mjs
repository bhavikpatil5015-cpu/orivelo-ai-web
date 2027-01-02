#!/usr/bin/env node
/**
 * Fast CI check validating that every enforced policy in the centralized
 * security policy register has a unique ID and cites existing test files.
 */
import { existsSync } from "node:fs";
import {
  SECURITY_POLICIES,
  validatePolicyRegister,
} from "../src/lib/security-policies.ts";

const result = validatePolicyRegister(SECURITY_POLICIES, (p) => existsSync(p));
if (!result.ok) {
  console.error("[verify-security-policies] FAILED:");
  for (const err of result.errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}
console.log(
  `[verify-security-policies] OK — ${result.enforcedCount} enforced, ${result.proposedCount} proposed.`,
);

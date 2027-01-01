/** Supabase listFactors().totp contains verified factors only; all includes pending factors. */
export function ownedTotpFactors<T extends { factor_type: string; status: string }>(all: readonly T[]): T[] {
  return all.filter((factor) => factor.factor_type === "totp" && (factor.status === "verified" || factor.status === "unverified"));
}

/** Do not let an AAL1 session use a pending factor to replace existing MFA. */
export function canVerifyOwnedTotp<T extends { id: string; status: string }>(owned: readonly T[], factorId: string, level: "aal1" | "aal2" | null): boolean {
  const factor = owned.find((f) => f.id === factorId);
  if (!factor) return false;
  if (factor.status === "verified") return true;
  if (factor.status !== "unverified") return false;
  return level === "aal2" || (level === "aal1" && !owned.some((f) => f.status === "verified"));
}

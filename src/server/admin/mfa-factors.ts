/** Supabase listFactors().totp contains verified factors only; all includes pending factors. */
export function ownedTotpFactors<T extends { factor_type: string; status: string }>(all: readonly T[]): T[] {
  return all.filter((factor) => factor.factor_type === "totp" && (factor.status === "verified" || factor.status === "unverified"));
}

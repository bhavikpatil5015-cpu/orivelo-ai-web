import { VelonaAdapter, velonaConfig, ProviderUnavailable, VELONA_AUTO, VELONA_PREFIX, type PaidModel } from "./velona-adapter.ts";
import { Problem } from "./security.ts";
import { rankEligibleModels, type PromptClassification } from "../lib/route-engine.ts";
let cached: { until: number; models: PaidModel[] } | null = null;
let inflight: Promise<PaidModel[]> | null = null;

export function isVelonaSelection(model: string | undefined): boolean { return Boolean(model?.startsWith(VELONA_PREFIX)); }
function adapter() {
  const config = velonaConfig();
  if (!config) throw new ProviderUnavailable("Velona paid inference disabled or not fully configured.");
  return new VelonaAdapter(config, async (paise, cap) => {
    try {
      const { database } = await import("./database.ts");
      const { data, error } = await database().rpc("reserve_velona_paise", {p_paise:paise,p_cap:cap});
      return !error && data === true;
    } catch { return false; }
  });
}
export async function velonaModels(signal: AbortSignal): Promise<PaidModel[]> {
  if (!velonaConfig()) return [];
  signal.throwIfAborted();
  if (cached && cached.until > Date.now()) return cached.models;
  if (!inflight) {
    inflight = adapter().discover(AbortSignal.timeout(12000)).then(models => {
      cached = {models,until:Date.now()+60000}; return models;
    }).finally(()=>{inflight=null;});
  }
  return inflight;
}
export async function selectVelonaModel(requested: string, classification: PromptClassification, signal: AbortSignal, requireTools: boolean): Promise<PaidModel> {
  if (!velonaConfig()) throw new Problem(403,"Velona paid inference is disabled.");
  let models: PaidModel[];
  try { models = await velonaModels(signal); } catch { throw new Problem(503,"Velona catalog unavailable."); }
  const candidates = models.filter(m => (!requireTools || m.capabilities.tools) && (requested === VELONA_AUTO || m.id === requested));
  const { ranked } = rankEligibleModels(candidates, classification, {freeOnly:false});
  const selected = candidates.find(m=>m.id===ranked[0]?.model.id);
  if (!selected) throw new Problem(400,"No compatible Velona model for this request.");
  return selected;
}
export async function completeVelona(modelId: string, ...args: Parameters<VelonaAdapter["complete"]> extends [PaidModel,...infer Rest] ? Rest : never) {
  const signal = args[1];
  let models: PaidModel[];
  try { models = await velonaModels(signal); } catch { throw new ProviderUnavailable("Velona catalog unavailable."); }
  const model = models.find(m=>m.id===modelId);
  if (!model) throw new ProviderUnavailable("Velona model unavailable.");
  return adapter().complete(model,...args);
}

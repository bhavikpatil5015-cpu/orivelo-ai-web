import type { OriveloPluginAction, OriveloPluginManifest } from "./plugins.ts";

export interface IntegrationCatalogEntry {
  id: string;
  category: string;
  credentialHelp: string;
  documentationUrl: string;
  testActionId: string;
  manifest: OriveloPluginManifest;
}

const stringParam = { type: "string", minLength: 1, maxLength: 100 };
function read(id: string, title: string, description: string, path: string,
  properties: Record<string, Record<string, unknown>> = {}, responsePath?: string): OriveloPluginAction {
  return { id, title, description, method: "GET", path, bodyMode: "none", riskLevel: "low",
    defaultPermission: "ask", idempotent: true, timeoutMs: 12000,
    inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    ...(responsePath ? { responsePath } : {}) };
}
function entry(id: string, name: string, category: string, description: string, baseUrl: string,
  credentialHelp: string, documentationUrl: string, actions: OriveloPluginAction[]): IntegrationCatalogEntry {
  return {id, category, credentialHelp, documentationUrl, testActionId: actions[0]!.id,
    manifest:{sdkVersion:"1.0.0",id,name,version:"1.0.0",description,visibility:"private",
      baseUrl,auth:{type:"bearer",label:"Restricted access token"},tags:[category],actions}};
}
/** Official API endpoints only. Catalog entries never contain credentials. */
export const INTEGRATION_CATALOG: readonly IntegrationCatalogEntry[] = [
  entry("github-read","GitHub","Development","Read repositories and issues accessible to your token.",
    "https://api.github.com","Fine-grained token: selected repositories, Metadata read and Issues read if needed.",
    "https://docs.github.com/en/rest/repos/repos",[
      read("list_repositories","List repositories","List repositories accessible to the connected user.","/user/repos?per_page=10"),
      read("get_repository","Repository details","Read repository metadata for an owner and repository.","/repos/{owner}/{repo}",{owner:stringParam,repo:stringParam}),
      read("list_issues","List issues","Read up to ten repository issues.","/repos/{owner}/{repo}/issues?per_page=10",{owner:stringParam,repo:stringParam}),
    ]),
  entry("supabase-read","Supabase","Database","Read project inventory using a scoped Management API token.",
    "https://api.supabase.com","Scoped Management API token with projects:read. Do not use database service-role keys.",
    "https://supabase.com/docs/reference/api/v1-list-all-projects",[
      read("list_projects","List projects","List projects accessible to the connected token.","/v1/projects"),
      read("get_project","Project details","Read project metadata for a project reference.","/v1/projects/{ref}",{ref:stringParam}),
    ]),
  entry("cloudflare-read","Cloudflare","Deployment","Read accessible accounts and Worker metadata.",
    "https://api.cloudflare.com","Restricted API token for selected accounts, Account Settings Read and Workers Scripts Read if needed.",
    "https://developers.cloudflare.com/api/accounts/methods/list/",[
      read("list_accounts","List accounts","List accounts accessible to the connected token.","/client/v4/accounts?per_page=10",{},"result"),
      read("list_workers","List Workers","Read Worker scripts metadata for the supplied account ID.","/client/v4/accounts/{account_id}/workers/scripts",{account_id:stringParam},"result"),
    ]),
];
export function getCatalogEntry(id: string): IntegrationCatalogEntry | undefined {
  return INTEGRATION_CATALOG.find(entry => entry.id === id);
}
export function catalogConnectionMatches(manifest: OriveloPluginManifest, entry: IntegrationCatalogEntry): boolean {
  return manifest.id === entry.id && manifest.baseUrl === entry.manifest.baseUrl && manifest.auth.type === "bearer";
}

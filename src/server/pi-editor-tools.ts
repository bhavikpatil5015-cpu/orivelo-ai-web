// Experimental server-side adapter. Call only with a server-authenticated
// RLS client and a project/run identity chosen by the authenticated controller.
// No tokens, inference, arbitrary execution or destructive tools are stored here.
import { validateEditorPath, detectLanguageFromPath, utf8ByteLength, EDITOR_LIMITS } from "../lib/editor/paths.ts";

type QueryResult = { data: unknown; error: unknown };
type Query = PromiseLike<QueryResult> & {
  select(columns: string): Query;
  eq(column: string, value: string): Query;
  maybeSingle(): PromiseLike<QueryResult>;
};
type EditorClient = {
  from(table: string): Query;
  rpc(name: string, args: Record<string, unknown>): PromiseLike<QueryResult>;
};
function safePath(raw: string) {
  const result = validateEditorPath(raw);
  if (!result.ok || /(?:^|\/)(?:\.env(?:\.|$)|secrets?(?:[./]|$)|[^/]*credentials[^/]*\.json$)|\.(?:pem|key|p12|pfx)$/i.test(raw)) {
    throw new Error("unsafe or sensitive file path");
  }
  return result.path;
}
export function createPiEditorTools(client: EditorClient, scope: Readonly<{userId: string; projectId: string; runId: string}>) {
  const {userId, projectId, runId} = scope;
  if (!userId || !projectId || !runId || runId.length > 128) throw new Error("invalid scope");
  async function read(path: string) {
    const safe = safePath(path);
    const r = await client.from("editor_files").select("path,content,revision")
      .eq("user_id",userId).eq("project_id",projectId).eq("path",safe).eq("kind","file").maybeSingle();
    if (r.error || !r.data) throw new Error("file unavailable");
    return r.data;
  }
  async function edit(args: {path: string; content: string; revision: number; operationId: string}) {
    const path = safePath(args.path);
    if (typeof args.content !== "string" || utf8ByteLength(args.content)>EDITOR_LIMITS.MAX_FILE_BYTES ||
        !Number.isSafeInteger(args.revision) || args.revision<0 ||
        !/^[a-zA-Z0-9._:-]{1,128}$/.test(args.operationId)) throw new Error("invalid edit");
    const r = await client.rpc("editor_save_file_once", {
      p_project_id: projectId, p_run_id: runId, p_operation_id: args.operationId,
      p_path: path, p_content: args.content, p_language: detectLanguageFromPath(path),
      p_expected_revision: args.revision,
    });
    if (r.error || !r.data) throw new Error("save rejected or revision conflict");
    return r.data;
  }
  return {read,edit};
}

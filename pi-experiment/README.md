# Orivelo — isolated Pi Harness compatibility benchmark

Base: 9490b6b5259cebdfcb6e8de8af8c77acb2df17dc. This folder is a local-only
experiment, **not a production integration**. Do not deploy it. It has no AI
binding, service credentials, production database, or user data, and uses
a scripted Pi faux provider (not live inference). The existing model catalog
and editor path validator are imported unchanged from the repository.

## Reproduce

Node 22.19+ (tested on Node 24.24.0). From this folder:

```sh
npm ci --no-audit --no-fund
WRANGLER_SEND_METRICS=false npm test
```

The npm lock pins the actual SDK, Pi packages and local workerd tooling.
The test script performs a Wrangler **dry run only** then starts Miniflare
locally. The fixture worker has fixed routes and file operations; its
synthetic path/identity checks are not production authentication.

## Test scope

- Actual Cloudflare Agents SDK/PiHarness in local workerd, SQLite storage,
  scripted model responses, tool calls, duplicate submission ID, duplicate
  mutation receipt, file revision and distinct object namespaces.
- Real independent Node import of the known synthetic repaired module and
  three arithmetic assertions; the worker's fixture test is intentionally
  not an arbitrary JavaScript sandbox.
- Completed-operation persistence and restart after submit, with bounded
  retry. Turn-limit stops are unanswered, never successful completion.
- A distinct PGlite **synthetic schema** checks transactional write/receipt,
  conflict rejection, revision stability, tenant scoping and client denial
  of trusted evidence writes. It is not a production database migration or
  authenticated cross-user RLS integration test.
- The adapter constructs the existing configured model descriptor with a
  disabled inference binding; this does not establish actual model output
  or usage accounting compatibility.

## Integration gates (not passed yet)

1. Keep all real inference calls behind Orivelo's existing free-only,
   account-wide usage accounting. Pi's raw Workers AI adapter must not bypass
   this accounting. Verify actual tool call format under confirmed quota.
2. Use the real Supabase editor transaction paths, server-authorized
   operation receipts and server-issued identity/lease fencing. Never treat
   browser-reported test flags as server-executed evidence.
3. Verify true new-project creation, multi-file patches, manual-edit conflict,
   runtime support, cross-user RLS, cancellation and recovery with actual
   authenticated application flows.
4. Scope session identity to authenticated user/project/conversation; verify
   deletion/retention and data export before storing real chat transcripts.
   Pi Durable is experimental and version downgrades may not read new state.
5. Measure actual production-equivalent free-tier CPU, SQLite usage,
   requests and inference quota, and confirm existing build/tests remain green.
6. Only then replace the current coding orchestration path (no parallel
   production engines). Do not alter unrelated functionality.

No production API, worker configuration, inference, authentication, editor,
landing page, Supabase migration or data has been changed.

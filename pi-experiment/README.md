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

No live production API, worker configuration, inference, authentication, editor,
landing page, Supabase migration or data has been changed.

## Follow-up: real editor schema integration (branch only)

The harness now registers the shared `src/server/pi-editor-tools.ts` adapter
for read/save, with a synthetic Supabase-shaped transport in local workerd.
A separate PGlite test applies the **actual editor foundation migration** and
the proposed additive `20261231001000_pi_editor_receipts.sql`, exercises
the exact same adapter and RPC, and independently imports the repaired
synthetic module in Node. Receipt ownership, expected revisions, duplicate
operation replay, direct receipt write denial, protected paths and cross-user
denial are tested. The receipt budget is bounded at 10,000 per project;
retention and safe namespace lifecycle still need production design.

The branch's execution verifier now queries a separate service-write-only
trusted execution table, not the browser-writable journal. No trusted
execution issuer is implemented: runtime claims fail closed. Browser reports
remain available in the journal, but cannot unlock server verification.
A hash of browser-provided fields is not proof of execution.

Local result: three suites passed (real-schema PGlite, local workerd Pi,
and legacy synthetic SQL fixture). Dry-run bundle 4319.79 KiB / gzip
749.47 KiB. Synthetic workerd repair loop 1862 ms, restart recovery 1197 ms.
These are machine-local wall-clock measurements, not production CPU or AI
latency. The full application suite and authenticated live flows have not run.

**Do not deploy or apply the new migration yet.** No live inference bridge,
authenticated application route, Blood execution adapter, trusted runtime
issuer or end-to-end durable project creation is connected. The current
production orchestration remains in place; this is an incremental branch
integration, not a replacement. Next gate: connect the existing metered
native-tool inference API and authenticated run controller, then evaluate
trusted execution and durability under real free quotas.

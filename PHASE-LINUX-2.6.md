# Phase 2.6 — Unified autonomous development stabilization

Based on main f93f15a (merged Phase 2.5). Daytona remains removed. No new model provider, paid runtime, database migration or production environment change.

## Implementation
- Preserve the interrupted work: accept valid provider stop/tool_calls finish reasons without a trailing DONE sentinel, reject truncated responses; render real static previews in chat using the existing isolated SitePreview.
- Respect adaptive runtime selection: cold lightweight workspaces write/read/list IDE files without starting Linux; compile HTML preview and check referenced local assets. Promote to the existing project-scoped Linux runtime when a real shell/dependency/test request occurs and synchronize current files. Browser JavaScript execution is NOT verified by HTML compilation. Existing warm guest and Linux toolchain workflows are retained.
- Save failed agent timelines and terminal logs with the failure message; preserve original responses on failed regeneration and keep failure/cancellation progress visible. Record client task failure in the existing runtime controller.
- Dedicated IDE removes chat navigation, preserves the originating conversation and retains the mounted IDE on return. Follow-up explicit project/file opens preserve same-project drafts and refuse a project switch with unsaved edits.
- Terminal starts Linux on explicit command intent; no unconditional VM boot on navigation. Existing persistence/restore paths remain authoritative.
- Admin Settings Diagnostics shows actual API reachability/latency, network state, workspace sync, local Linux state/boot/command metrics, saved recent execution stages and allow-listed export. It does not expose credentials or raw logs in exports.
- Shared IDE sync honors unsaved-path protections and reports failed local-storage writes.

## Verification and limitations
The targeted Linux runtime tests include cold static work without any guest operation, promotion on real shell action, and the existing warm Linux write/patch/exec flow. Provider SSE tests cover finish reasons. Existing full regressions and real v86 integration were run during development; CI must verify the final commit. Browser fixtures do not prove live provider availability, physical Android performance, full background continuity, or hosted Cloudflare/Supabase behavior. No claim of uninterrupted execution with the browser closed. No automatic merge/deployment before final verification.

-- Orivelo AI — Step 1 Stabilization: Durable Project Idempotency Index
-- Additive, non-destructive, strictly per-user isolated.
-- Uses the existing `public.editor_projects.metadata` JSONB column so deployments
-- remain backward-compatible even before this index migration runs.

begin;

create unique index if not exists editor_projects_user_idempotency_key_idx
  on public.editor_projects (user_id, (metadata->>'idempotencyKey'))
  where metadata ? 'idempotencyKey' and char_length(metadata->>'idempotencyKey') between 1 and 128;

-- Index task_journal lookups by (user_id, project_id, kind, status) for fast
-- zero-trust execution evidence verification.
create index if not exists idx_task_journal_user_project_kind
  on public.task_journal (user_id, project_id, kind, status, updated_at desc);

commit;

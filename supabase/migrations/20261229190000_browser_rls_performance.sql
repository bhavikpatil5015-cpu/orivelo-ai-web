-- Equivalent authenticated SELECT policies: evaluate auth.uid() once per statement.
-- No grants, data or schema columns are changed.
alter policy browser_sessions_select_own on public.browser_sessions
  using ((select auth.uid()) = user_id);
alter policy browser_tasks_select_own on public.browser_tasks
  using ((select auth.uid()) = user_id);

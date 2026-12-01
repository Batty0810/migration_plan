-- requires: neon_auth
-- Diagnostic: what the database sees for the current Data API request. Shown on the "No access" screen.
-- Returns only the caller's own details.
create or replace function whoami() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'db_role', current_setting('role', true),
    'user_id', auth.user_id(),
    'email', app_email(),
    'role', app_role()
  )
$$;
grant execute on function whoami() to authenticated, anonymous;
grant usage on schema public to anonymous;

notify pgrst, 'reload schema';

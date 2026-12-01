-- requires: neon_auth
-- Access control for the Data API (browser). Needs Neon Auth + Data API enabled on the branch:
-- they create the `authenticated` / `anonymous` roles, the `neon_auth` schema and pg_session_jwt (auth.user_id()).
--
--   admin  = view + edit + manage users, attendees and export
--   editor = view + book / update meetings and change requests   (account managers)
--   viewer = view only
-- Anyone who signs in but is not in app_users sees nothing.

create extension if not exists pg_session_jwt;

-- Email of the signed-in user: from the token if present, otherwise looked up from Neon Auth's user table.
create or replace function app_email() returns text
language sql stable security definer set search_path = public as $$
  select lower(coalesce(
    nullif(auth.session() ->> 'email', ''),
    (select u.email from neon_auth."user" u where u.id::text = auth.user_id())
  ))
$$;

create or replace function app_role() returns text
language sql stable security definer set search_path = public as $$
  select role from app_users where email = app_email()
$$;
create or replace function can_view() returns boolean language sql stable as $$ select app_role() is not null $$;
create or replace function can_edit() returns boolean language sql stable as $$ select app_role() in ('admin', 'editor') $$;
create or replace function is_admin() returns boolean language sql stable as $$ select app_role() = 'admin' $$;

revoke execute on function app_email(), app_role(), can_view(), can_edit(), is_admin() from public;
grant execute on function app_email(), app_role(), can_view(), can_edit(), is_admin() to authenticated;

-- Who changed a meeting / change request is recorded by the database, not trusted from the browser.
create or replace function stamp_user() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.created_by = coalesce(app_email(), current_user);
  else
    new.created_by = old.created_by;
  end if;
  if tg_table_name = 'meetings' then
    new.updated_by = coalesce(app_email(), current_user);
  end if;
  return new;
end $$;
create trigger meetings_stamp before insert or update on meetings
  for each row execute function stamp_user();
create trigger change_requests_stamp before insert or update on change_requests
  for each row execute function stamp_user();

-- ---------- grants ----------
grant usage on schema public to authenticated;
grant select on plan_imports, customers, migrations, vms, migration_steps, test_signoffs,
               app_users, nymbis_attendees, meetings, change_requests, customer_overview to authenticated;
grant insert, update, delete on meetings, change_requests, app_users, nymbis_attendees to authenticated;
grant usage on all sequences in schema public to authenticated;

-- ---------- row level security ----------
alter table plan_imports     enable row level security;
alter table customers        enable row level security;
alter table migrations       enable row level security;
alter table vms              enable row level security;
alter table migration_steps  enable row level security;
alter table test_signoffs    enable row level security;
alter table app_users        enable row level security;
alter table nymbis_attendees enable row level security;
alter table meetings         enable row level security;
alter table change_requests  enable row level security;

-- Plan data: read-only for approved users (written only by the import script as the owner).
create policy "approved read" on plan_imports    for select to authenticated using (can_view());
create policy "approved read" on customers       for select to authenticated using (can_view());
create policy "approved read" on migrations      for select to authenticated using (can_view());
create policy "approved read" on vms             for select to authenticated using (can_view());
create policy "approved read" on migration_steps for select to authenticated using (can_view());
create policy "approved read" on test_signoffs   for select to authenticated using (can_view());

-- Meetings and change requests: approved users read, editors write.
create policy "approved read" on meetings for select to authenticated using (can_view());
create policy "editors insert" on meetings for insert to authenticated with check (can_edit());
create policy "editors update" on meetings for update to authenticated using (can_edit()) with check (can_edit());
create policy "editors delete" on meetings for delete to authenticated using (can_edit());

create policy "approved read" on change_requests for select to authenticated using (can_view());
create policy "editors insert" on change_requests for insert to authenticated with check (can_edit());
create policy "editors update" on change_requests for update to authenticated using (can_edit()) with check (can_edit());

-- Attendees: everyone approved can see the list; only the admin changes it.
create policy "approved read" on nymbis_attendees for select to authenticated using (can_view());
create policy "admin write" on nymbis_attendees for all to authenticated using (is_admin()) with check (is_admin());

-- Users: you can see your own entry; the admin sees and manages everyone.
create policy "read own or admin" on app_users for select to authenticated using (email = app_email() or is_admin());
create policy "admin write" on app_users for all to authenticated using (is_admin()) with check (is_admin());

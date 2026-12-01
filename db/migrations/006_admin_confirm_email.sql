-- requires: neon_auth
-- Lets the dashboard admin confirm a colleague's email when the emailed code doesn't get through.
-- Only for people already on the access list, so the admin is vouching for a known address.

drop function if exists admin_signins();
create function admin_signins()
returns table (email text, user_id text, created_at timestamptz, banned boolean, last_seen timestamptz, email_verified boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can see sign-ins' using errcode = '42501';
  end if;
  return query
    select lower(u.email), u.id::text, u."createdAt", coalesce(u.banned, false),
           (select max(s."updatedAt") from neon_auth.session s where s."userId" = u.id),
           u."emailVerified"
      from neon_auth."user" u;
end $$;

create or replace function admin_confirm_email(target text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can confirm emails' using errcode = '42501';
  end if;
  if not exists (select 1 from app_users where email = lower(target)) then
    raise exception 'That email is not on the access list';
  end if;
  update neon_auth."user" set "emailVerified" = true, "updatedAt" = now() where lower(email) = lower(target);
  return found;
end $$;

revoke execute on function admin_signins(), admin_confirm_email(text) from public;
grant execute on function admin_signins(), admin_confirm_email(text) to authenticated;

notify pgrst, 'reload schema';

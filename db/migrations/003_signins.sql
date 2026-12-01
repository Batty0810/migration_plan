-- requires: neon_auth
-- Lets the dashboard admin manage sign-ins (Neon Auth users) from the Admin page.
-- Neon Auth's admin endpoints (create user, set password, remove user) only work for users whose
-- Neon Auth role is 'admin', so that role follows app_users: admin in app_users = admin in Neon Auth.

-- Keep neon_auth.user.role in step with app_users.role.
create or replace function sync_auth_role() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    update neon_auth."user" set role = 'user' where lower(email) = old.email and role = 'admin';
    return old;
  end if;
  update neon_auth."user"
     set role = case when new.role = 'admin' then 'admin' else 'user' end
   where lower(email) = new.email;
  return new;
end $$;

create trigger app_users_sync_auth_role
  after insert or update of role or delete on app_users
  for each row execute function sync_auth_role();

-- Called by the dashboard after an admin signs in, in case their sign-in was created after their access entry.
create or replace function claim_auth_admin() returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if app_role() is distinct from 'admin' then
    return false;
  end if;
  update neon_auth."user" set role = 'admin' where id::text = auth.user_id() and role is distinct from 'admin';
  return found;
end $$;

-- Sign-in status for everyone on the access list (admin only).
create or replace function admin_signins()
returns table (email text, user_id text, created_at timestamptz, banned boolean, last_seen timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can see sign-ins' using errcode = '42501';
  end if;
  return query
    select lower(u.email), u.id::text, u."createdAt", coalesce(u.banned, false),
           (select max(s."updatedAt") from neon_auth.session s where s."userId" = u.id)
      from neon_auth."user" u;
end $$;

revoke execute on function sync_auth_role(), claim_auth_admin(), admin_signins() from public;
grant execute on function claim_auth_admin(), admin_signins() to authenticated;

-- Existing sign-ins pick up their role now.
update neon_auth."user" u set role = case when a.role = 'admin' then 'admin' else 'user' end
  from app_users a where lower(u.email) = a.email;

notify pgrst, 'reload schema';

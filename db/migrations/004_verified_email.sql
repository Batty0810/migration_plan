-- requires: neon_auth
-- Anyone can sign up to Neon Auth, so an email only counts once its owner has confirmed it
-- (6-digit code sent by Neon Auth). Without this, someone could sign up with a colleague's
-- address and inherit their access. The email always comes from Neon Auth's user table,
-- never from the token.
create or replace function app_email() returns text
language sql stable security definer set search_path = public as $$
  select lower(u.email)
    from neon_auth."user" u
   where u.id::text = auth.user_id()
     and u."emailVerified"
     and not coalesce(u.banned, false)
$$;

notify pgrst, 'reload schema';

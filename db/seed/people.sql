-- Nymbis attendees for customer meetings (same list as the OS Updates campaign; adjust on the Admin tab).
-- The first admin comes from ADMIN_EMAIL / ADMIN_NAME / ADMIN_PLAN_NAME in .env.local (see scripts/seed.mjs).
insert into nymbis_attendees (name) values
  ('Sean Rose'), ('Daniel Martins'), ('Jimmy Mokwena'), ('Jose van der Merwe'), ('Brendon Atwell')
on conflict (name) do nothing;

-- Phoenix POD migration dashboard: core schema.
-- Plan tables are loaded from "Migration Plan.xlsx" by scripts/import-plan.mjs and are re-importable:
-- rows are matched on natural keys, so ids (and everything that references them) stay stable.
-- Rows that disappear from a newer plan are kept with in_plan = false, never deleted.

-- ---------- plan data (imported) ----------

create table plan_imports (
  id           bigint generated always as identity primary key,
  source_file  text not null,
  plan_date    date,
  imported_at  timestamptz not null default now(),
  imported_by  text not null default current_user,
  counts       jsonb not null default '{}'
);

create table customers (
  id               bigint generated always as identity primary key,
  name             text not null unique,
  accounts         text[] not null default '{}',  -- a few customers have more than one account number
  customer_type    text,                          -- '3CX PBX' | 'Cloud (org VDC)'
  comms_contact    text,                          -- account manager or reseller who tells the customer
  reseller         text,
  account_manager  text,                          -- Vox account manager
  account_type     text,
  billing_hq       text,
  in_plan          boolean not null default true,
  updated_at       timestamptz not null default now()
);
create index customers_am_idx on customers (account_manager);
create index customers_contact_idx on customers (comms_contact);

-- One row per customer and destination.
create table migrations (
  id                 bigint generated always as identity primary key,
  customer_id        bigint not null references customers (id) on delete cascade,
  moves_to           text not null,
  moves_from         text,
  migration_path     text,
  what_happens       text,
  vm_count           integer,
  data_tb            numeric(10, 2),
  notify_by          date,
  preparation_from   date,
  cutover_from       date,
  cutover_until      date,
  cutover_window     text,
  hypercare_until    date,
  dr_reprotected_by  date,
  things_to_know     text,
  plan_status        text,
  in_plan            boolean not null default true,
  updated_at         timestamptz not null default now(),
  unique (customer_id, moves_to)
);

create table vms (
  id               bigint generated always as identity primary key,
  customer_id      bigint not null references customers (id) on delete cascade,
  vm_name          text not null,
  moves_from       text,
  moves_to         text not null,
  wave             text,
  planned_cutover  date,
  cutover_window   text,
  vcpu             numeric(8, 2),
  ram_gb           numeric(10, 2),
  disk_gb          numeric(12, 2),
  os               text,
  in_plan          boolean not null default true,
  updated_at       timestamptz not null default now(),
  unique (customer_id, vm_name, moves_to)
);
create index vms_cutover_idx on vms (planned_cutover);

create table migration_steps (
  id             bigint generated always as identity primary key,
  migration_id   bigint not null references migrations (id) on delete cascade,
  step_no        text not null,
  step           text not null,
  what_happens   text,
  customer_part  text,
  who            text,
  date_from      date,
  date_until     date,
  in_plan        boolean not null default true,
  unique (migration_id, step_no)
);

-- Test sign-off plan. Plan columns are imported; result columns are never overwritten by an import.
create table test_signoffs (
  id               bigint generated always as identity primary key,
  migration_id     bigint not null references migrations (id) on delete cascade,
  test_code        text not null,
  step             text,
  what_is_tested   text,
  pass_criteria    text,
  tested_by        text,
  signs_off        text,
  gate             text,
  due              date,
  plan_status      text,
  in_plan          boolean not null default true,
  -- results (recorded in the dashboard)
  result           text check (result in ('pass', 'fail', 'not_needed')),
  signed_by        text,
  signed_on        date,
  note             text,
  unique (migration_id, test_code)
);

-- ---------- dashboard data (entered by people, never touched by an import) ----------

-- People and roles. Accounts are created by the admin; public sign-up gives no access.
create table app_users (
  email         text primary key check (email = lower(email)),
  display_name  text,
  role          text not null check (role in ('admin', 'editor', 'viewer')),
  -- name as it appears in the plan ("Vox account manager" / "Comms contact"), used for "My customers"
  plan_name     text
);

-- Nymbis attendees an account manager may bring to a customer meeting. Maintained by the admin.
create table nymbis_attendees (
  name    text primary key,
  email   text,
  active  boolean not null default true
);

-- Customer meetings: the account manager meets the customer with an authorised Nymbis attendee
-- to go through the migration plan. A customer can have more than one (follow-ups).
create table meetings (
  id            bigint generated always as identity primary key,
  customer_id   bigint not null references customers (id) on delete cascade,
  attendee      text not null references nymbis_attendees (name) on update cascade,
  meeting_at    timestamptz not null,
  status        text not null default 'scheduled' check (status in ('scheduled', 'held', 'cancelled')),
  notes         text,
  created_by    text,
  updated_by    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint notes_required_when_held
    check (status <> 'held' or length(trim(coalesce(notes, ''))) > 0)
);
create index meetings_customer_idx on meetings (customer_id);
create index meetings_at_idx on meetings (meeting_at);

-- Requests from customers to move their cutover. Mirrors the "Cutover change requests" sheet.
create table change_requests (
  id                 bigint generated always as identity primary key,
  migration_id       bigint not null references migrations (id) on delete cascade,
  received           date not null default current_date,
  requested_by       text,
  channel            text,
  reference          text,
  reason             text,
  planned_before     date,
  window_before      text,
  requested_date     date,
  requested_window   text,
  is_exception       boolean not null default false,
  exception_reason   text,
  status             text not null default 'open' check (status in ('open', 'approved', 'declined', 'withdrawn')),
  decided_by         text,
  decided_on         date,
  planned_now        date,
  outcome            text,
  note               text,
  created_by         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create or replace function set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger meetings_updated_at before update on meetings
  for each row execute function set_updated_at();
create trigger change_requests_updated_at before update on change_requests
  for each row execute function set_updated_at();

-- ---------- views for the dashboard ----------

-- One row per customer with the dates that matter for contacting them.
create view customer_overview with (security_invoker = true) as
select
  c.id, c.name, c.accounts, c.customer_type, c.comms_contact, c.reseller, c.account_manager,
  c.account_type, c.billing_hq,
  count(m.id)                         as destinations,
  string_agg(m.moves_to, ' + ' order by m.moves_to) as moves_to,
  sum(m.vm_count)                     as vm_count,
  sum(m.data_tb)                      as data_tb,
  min(m.notify_by)                    as notify_by,
  min(m.cutover_from)                 as first_cutover,
  max(m.cutover_until)                as last_cutover
from customers c
join migrations m on m.customer_id = c.id and m.in_plan
where c.in_plan
group by c.id;

-- requires: neon_auth
-- Lets the admin load a new "Migration Plan.xlsx" from the dashboard (Admin > Plan imports > Import plan).
-- The browser reads the workbook, uploads its rows in chunks to a staging table, then asks the database
-- to apply them. The apply runs in one transaction: either the whole plan lands or nothing changes.
-- The command-line import (scripts/import-plan.mjs) uses the same staging table and apply function.

create table plan_import_staging (
  batch      uuid not null,
  kind       text not null check (kind in ('customers', 'migrations', 'vms', 'migration_steps', 'test_signoffs')),
  seq        int  not null,
  rows       jsonb not null check (jsonb_typeof(rows) = 'array'),
  created_at timestamptz not null default now(),
  primary key (batch, kind, seq)
);
-- Only reachable through the functions below.
alter table plan_import_staging enable row level security;
revoke all on plan_import_staging from public, authenticated, anonymous;

-- ---------- upload one chunk (admin only) ----------
create or replace function import_plan_stage(p_batch uuid, p_kind text, p_seq int, p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can import the plan' using errcode = '42501';
  end if;
  delete from plan_import_staging where created_at < now() - interval '1 day';  -- abandoned uploads
  insert into plan_import_staging (batch, kind, seq, rows) values (p_batch, p_kind, p_seq, p_rows)
    on conflict (batch, kind, seq) do update set rows = excluded.rows;
  return jsonb_array_length(p_rows);
end $$;

-- ---------- apply a staged batch (not callable from the browser directly) ----------
create or replace function import_plan_apply(p_batch uuid, p_source_file text, p_plan_date date, p_by text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  counts   jsonb := '{}';
  expected jsonb;
  n        bigint;
  k        text;
begin
  select coalesce(jsonb_object_agg(kind, total), '{}') into expected
    from (select kind, sum(jsonb_array_length(rows)) as total from plan_import_staging
           where batch = p_batch group by kind) t;
  foreach k in array array['customers', 'migrations', 'vms', 'migration_steps', 'test_signoffs'] loop
    if coalesce((expected ->> k)::bigint, 0) = 0 then
      raise exception 'The upload has no % rows. Nothing was changed.', replace(k, '_', ' ');
    end if;
  end loop;

  update customers       set in_plan = false where in_plan;
  update migrations      set in_plan = false where in_plan;
  update vms             set in_plan = false where in_plan;
  update migration_steps set in_plan = false where in_plan;
  update test_signoffs   set in_plan = false where in_plan;

  insert into customers (name, accounts, customer_type, comms_contact, reseller, account_manager, account_type, billing_hq)
  select x.name, coalesce(x.accounts, '{}'), x.customer_type, x.comms_contact, x.reseller, x.account_manager, x.account_type, x.billing_hq
    from plan_import_staging s,
         jsonb_to_recordset(s.rows) as x(name text, accounts text[], customer_type text, comms_contact text,
           reseller text, account_manager text, account_type text, billing_hq text)
   where s.batch = p_batch and s.kind = 'customers'
  on conflict (name) do update set
    accounts = excluded.accounts, customer_type = excluded.customer_type, comms_contact = excluded.comms_contact,
    reseller = excluded.reseller, account_manager = excluded.account_manager, account_type = excluded.account_type,
    billing_hq = excluded.billing_hq, in_plan = true, updated_at = now();
  get diagnostics n = row_count;
  counts := counts || jsonb_build_object('customers', n);

  insert into migrations (customer_id, moves_to, moves_from, migration_path, what_happens, vm_count, data_tb,
    notify_by, preparation_from, cutover_from, cutover_until, cutover_window, hypercare_until,
    dr_reprotected_by, things_to_know, plan_status)
  select c.id, x.moves_to, x.moves_from, x.migration_path, x.what_happens, x.vm_count, x.data_tb,
    x.notify_by, x.preparation_from, x.cutover_from, x.cutover_until, x.cutover_window, x.hypercare_until,
    x.dr_reprotected_by, x.things_to_know, x.plan_status
    from plan_import_staging s,
         jsonb_to_recordset(s.rows) as x(customer text, moves_to text, moves_from text, migration_path text,
           what_happens text, vm_count int, data_tb numeric, notify_by date, preparation_from date, cutover_from date,
           cutover_until date, cutover_window text, hypercare_until date, dr_reprotected_by date, things_to_know text,
           plan_status text)
    join customers c on c.name = x.customer
   where s.batch = p_batch and s.kind = 'migrations'
  on conflict (customer_id, moves_to) do update set
    moves_from = excluded.moves_from, migration_path = excluded.migration_path, what_happens = excluded.what_happens,
    vm_count = excluded.vm_count, data_tb = excluded.data_tb, notify_by = excluded.notify_by,
    preparation_from = excluded.preparation_from, cutover_from = excluded.cutover_from,
    cutover_until = excluded.cutover_until, cutover_window = excluded.cutover_window,
    hypercare_until = excluded.hypercare_until, dr_reprotected_by = excluded.dr_reprotected_by,
    things_to_know = excluded.things_to_know, plan_status = excluded.plan_status, in_plan = true, updated_at = now();
  get diagnostics n = row_count;
  counts := counts || jsonb_build_object('migrations', n);

  insert into vms (customer_id, vm_name, moves_from, moves_to, wave, planned_cutover, cutover_window, vcpu, ram_gb, disk_gb, os)
  select c.id, x.vm_name, x.moves_from, x.moves_to, x.wave, x.planned_cutover, x.cutover_window, x.vcpu, x.ram_gb, x.disk_gb, x.os
    from plan_import_staging s,
         jsonb_to_recordset(s.rows) as x(customer text, vm_name text, moves_from text, moves_to text, wave text,
           planned_cutover date, cutover_window text, vcpu numeric, ram_gb numeric, disk_gb numeric, os text)
    join customers c on c.name = x.customer
   where s.batch = p_batch and s.kind = 'vms'
  on conflict (customer_id, vm_name, moves_to) do update set
    moves_from = excluded.moves_from, wave = excluded.wave, planned_cutover = excluded.planned_cutover,
    cutover_window = excluded.cutover_window, vcpu = excluded.vcpu, ram_gb = excluded.ram_gb,
    disk_gb = excluded.disk_gb, os = excluded.os, in_plan = true, updated_at = now();
  get diagnostics n = row_count;
  counts := counts || jsonb_build_object('vms', n);

  insert into migration_steps (migration_id, step_no, step, what_happens, customer_part, who, date_from, date_until)
  select m.id, x.step_no, x.step, x.what_happens, x.customer_part, x.who, x.date_from, x.date_until
    from plan_import_staging s,
         jsonb_to_recordset(s.rows) as x(customer text, moves_to text, step_no text, step text, what_happens text,
           customer_part text, who text, date_from date, date_until date)
    join customers c on c.name = x.customer
    join migrations m on m.customer_id = c.id and m.moves_to = x.moves_to
   where s.batch = p_batch and s.kind = 'migration_steps'
  on conflict (migration_id, step_no) do update set
    step = excluded.step, what_happens = excluded.what_happens, customer_part = excluded.customer_part,
    who = excluded.who, date_from = excluded.date_from, date_until = excluded.date_until, in_plan = true;
  get diagnostics n = row_count;
  counts := counts || jsonb_build_object('migration_steps', n);

  -- Result columns (result, signed_by, signed_on, note) are deliberately not in the update list.
  insert into test_signoffs (migration_id, test_code, step, what_is_tested, pass_criteria, tested_by, signs_off, gate, due, plan_status)
  select m.id, x.test_code, x.step, x.what_is_tested, x.pass_criteria, x.tested_by, x.signs_off, x.gate, x.due, x.plan_status
    from plan_import_staging s,
         jsonb_to_recordset(s.rows) as x(customer text, moves_to text, test_code text, step text, what_is_tested text,
           pass_criteria text, tested_by text, signs_off text, gate text, due date, plan_status text)
    join customers c on c.name = x.customer
    join migrations m on m.customer_id = c.id and m.moves_to = x.moves_to
   where s.batch = p_batch and s.kind = 'test_signoffs'
  on conflict (migration_id, test_code) do update set
    step = excluded.step, what_is_tested = excluded.what_is_tested, pass_criteria = excluded.pass_criteria,
    tested_by = excluded.tested_by, signs_off = excluded.signs_off, gate = excluded.gate, due = excluded.due,
    plan_status = excluded.plan_status, in_plan = true;
  get diagnostics n = row_count;
  counts := counts || jsonb_build_object('test_signoffs', n);

  -- Every staged row must have landed; anything less means a customer / destination did not match.
  foreach k in array array['customers', 'migrations', 'vms', 'migration_steps', 'test_signoffs'] loop
    if (counts ->> k)::bigint <> (expected ->> k)::bigint then
      raise exception 'Only % of % % rows matched a customer and destination. Nothing was changed.',
        counts ->> k, expected ->> k, replace(k, '_', ' ');
    end if;
  end loop;

  counts := counts || jsonb_build_object(
    'customers_no_longer_in_plan',       (select count(*) from customers       where not in_plan),
    'migrations_no_longer_in_plan',      (select count(*) from migrations      where not in_plan),
    'vms_no_longer_in_plan',             (select count(*) from vms             where not in_plan),
    'migration_steps_no_longer_in_plan', (select count(*) from migration_steps where not in_plan),
    'test_signoffs_no_longer_in_plan',   (select count(*) from test_signoffs   where not in_plan));

  insert into plan_imports (source_file, plan_date, counts, imported_by)
    values (p_source_file, p_plan_date, counts, coalesce(p_by, current_user));
  delete from plan_import_staging where batch = p_batch;
  return counts;
end $$;
revoke execute on function import_plan_apply(uuid, text, date, text) from public;

-- ---------- apply from the dashboard (admin only) ----------
create or replace function import_plan_finish(p_batch uuid, p_source_file text, p_plan_date date) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can import the plan' using errcode = '42501';
  end if;
  return import_plan_apply(p_batch, p_source_file, p_plan_date, app_email());
end $$;

-- ---------- discard an upload that was cancelled or failed ----------
create or replace function import_plan_discard(p_batch uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then
    raise exception 'Only the dashboard admin can import the plan' using errcode = '42501';
  end if;
  delete from plan_import_staging where batch = p_batch;
end $$;

revoke execute on function import_plan_stage(uuid, text, int, jsonb), import_plan_finish(uuid, text, date),
  import_plan_discard(uuid) from public;
grant execute on function import_plan_stage(uuid, text, int, jsonb), import_plan_finish(uuid, text, date),
  import_plan_discard(uuid) to authenticated;

notify pgrst, 'reload schema';

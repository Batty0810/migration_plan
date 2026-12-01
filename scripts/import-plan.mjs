// Loads "Migration Plan.xlsx" into Neon. Safe to re-run whenever the plan is updated:
//  - rows are matched on natural keys (customer name; customer + destination; customer + VM + destination; ...)
//  - meetings, change requests and test results entered in the dashboard are never touched
//  - rows missing from the new plan are kept but flagged in_plan = false
//
// Usage: npm run import -- "C:\path\to\Migration Plan.xlsx"
import ExcelJS from "exceljs";
import { connect } from "./db.mjs";

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run import -- "<path to Migration Plan.xlsx>"');
  process.exit(1);
}

// ---------- read the workbook ----------
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(file);

function text(v) {
  if (v == null) return null;
  if (typeof v === "object") {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if ("result" in v) return text(v.result); // formula
    if ("richText" in v) return v.richText.map((t) => t.text).join("");
    if ("text" in v) return String(v.text); // hyperlink
  }
  const s = String(v).trim();
  return s === "" ? null : s;
}
const num = (v) => {
  const s = text(v);
  return s == null || isNaN(Number(s)) ? null : Number(s);
};
const date = (v) => {
  const s = text(v);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

/** Returns the sheet as objects keyed by header. */
function sheet(name) {
  const ws = wb.getWorksheet(name);
  if (!ws) throw new Error(`Sheet "${name}" not found in ${file}`);
  const rows = [];
  let header = null;
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals = row.values.slice(1); // exceljs is 1-based
    if (!header) return (header = vals.map((h) => text(h)));
    if (vals.every((v) => text(v) == null)) return;
    rows.push(Object.fromEntries(header.map((h, i) => [h, vals[i]])));
  });
  for (const col of header) if (!col) throw new Error(`Empty header in sheet "${name}"`);
  return { header, rows };
}

function requireCols(sheetData, cols, name) {
  const missing = cols.filter((c) => !sheetData.header.includes(c));
  if (missing.length) throw new Error(`Sheet "${name}" is missing columns: ${missing.join(", ")}`);
}

const paths = sheet("Customer migration paths");
requireCols(paths, ["Customer", "Account", "Moves to", "Notify customer by", "Cutover from", "Status"], "Customer migration paths");
const vmSheet = sheet("Customer VMs");
requireCols(vmSheet, ["Customer", "VM", "To", "Wave", "Planned cutover"], "Customer VMs");
const steps = sheet("Migration steps");
requireCols(steps, ["Customer", "Moves to", "No.", "Step", "From", "Until"], "Migration steps");
const tests = sheet("Test sign-off plan");
requireCols(tests, ["Customer", "Moves to", "Test", "Due", "Gate"], "Test sign-off plan");

let planDate = null;
try {
  for (const r of sheet("Read me").rows) {
    const m = /as of (\d{4}-\d{2}-\d{2})/.exec(text(r.Detail) || "");
    if (m) planDate = m[1];
  }
} catch { /* optional sheet */ }

// ---------- shape the rows ----------
const customers = new Map();
for (const r of paths.rows) {
  const name = text(r.Customer);
  if (!customers.has(name)) {
    customers.set(name, {
      name,
      accounts: [],
      customer_type: text(r["Customer type"]),
      comms_contact: text(r["Comms contact (account manager / reseller)"]),
      reseller: text(r["Reseller / agent"]),
      account_manager: text(r["Vox account manager"]),
      account_type: text(r["Account type"]),
      billing_hq: text(r["Billing HQ"]),
    });
  }
  const acct = text(r.Account);
  const c = customers.get(name);
  if (acct && !c.accounts.includes(acct)) c.accounts.push(acct);
}

const migrations = paths.rows.map((r) => ({
  customer: text(r.Customer),
  moves_to: text(r["Moves to"]),
  moves_from: text(r["Moves from"]),
  migration_path: text(r["Migration path"]),
  what_happens: text(r["What happens"]),
  vm_count: num(r.VMs),
  data_tb: num(r["Data (TB)"]),
  notify_by: date(r["Notify customer by"]),
  preparation_from: date(r["Preparation from"]),
  cutover_from: date(r["Cutover from"]),
  cutover_until: date(r["Cutover until"]),
  cutover_window: text(r["Cutover window"]),
  hypercare_until: date(r["Hypercare until"]),
  dr_reprotected_by: date(r["DR re-protected by"]),
  things_to_know: text(r["Things to know"]),
  plan_status: text(r.Status),
}));

// The VM sheet has a handful of exact repeats; keep the last one per key.
const vmMap = new Map();
for (const r of vmSheet.rows) {
  const v = {
    customer: text(r.Customer),
    vm_name: text(r.VM),
    moves_from: text(r.From),
    moves_to: text(r.To),
    wave: text(r.Wave),
    planned_cutover: date(r["Planned cutover"]),
    cutover_window: text(r["Cutover window"]),
    vcpu: num(r.vCPU),
    ram_gb: num(r["RAM (GB)"]),
    disk_gb: num(r["Disk (GB)"]),
    os: text(r.OS),
  };
  vmMap.set(`${v.customer}|${v.vm_name}|${v.moves_to}`, v);
}
const vms = [...vmMap.values()];

const stepRows = steps.rows.map((r) => ({
  customer: text(r.Customer),
  moves_to: text(r["Moves to"]),
  step_no: text(r["No."]),
  step: text(r.Step),
  what_happens: text(r["What happens"]),
  customer_part: text(r["Customer's part"]),
  who: text(r.Who),
  date_from: date(r.From),
  date_until: date(r.Until),
}));

const testRows = tests.rows.map((r) => ({
  customer: text(r.Customer),
  moves_to: text(r["Moves to"]),
  test_code: text(r.Test),
  step: text(r.Step),
  what_is_tested: text(r["What is tested"]),
  pass_criteria: text(r["Pass criteria / evidence"]),
  tested_by: text(r["Tested by"]),
  signs_off: text(r["Signs off"]),
  gate: text(r.Gate),
  due: date(r.Due),
  plan_status: text(r.Status),
}));

// ---------- write ----------
// Rows go in as one JSON parameter per chunk and are expanded with jsonb_to_recordset.
async function upsert(db, rows, sql, chunk = 4000) {
  let n = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const res = await db.query(sql, [JSON.stringify(rows.slice(i, i + chunk))]);
    n += res.rowCount;
  }
  return n;
}

const db = await connect();
const counts = {};
try {
  await db.query("begin");
  for (const t of ["customers", "migrations", "vms", "migration_steps", "test_signoffs"]) {
    await db.query(`update ${t} set in_plan = false where in_plan`);
  }

  counts.customers = await upsert(db, [...customers.values()], `
    insert into customers (name, accounts, customer_type, comms_contact, reseller, account_manager, account_type, billing_hq)
    select name, accounts, customer_type, comms_contact, reseller, account_manager, account_type, billing_hq
    from jsonb_to_recordset($1::jsonb) as x(name text, accounts text[], customer_type text, comms_contact text,
      reseller text, account_manager text, account_type text, billing_hq text)
    on conflict (name) do update set
      accounts = excluded.accounts, customer_type = excluded.customer_type, comms_contact = excluded.comms_contact,
      reseller = excluded.reseller, account_manager = excluded.account_manager, account_type = excluded.account_type,
      billing_hq = excluded.billing_hq, in_plan = true, updated_at = now()`);

  counts.migrations = await upsert(db, migrations, `
    insert into migrations (customer_id, moves_to, moves_from, migration_path, what_happens, vm_count, data_tb,
      notify_by, preparation_from, cutover_from, cutover_until, cutover_window, hypercare_until,
      dr_reprotected_by, things_to_know, plan_status)
    select c.id, x.moves_to, x.moves_from, x.migration_path, x.what_happens, x.vm_count, x.data_tb,
      x.notify_by, x.preparation_from, x.cutover_from, x.cutover_until, x.cutover_window, x.hypercare_until,
      x.dr_reprotected_by, x.things_to_know, x.plan_status
    from jsonb_to_recordset($1::jsonb) as x(customer text, moves_to text, moves_from text, migration_path text,
      what_happens text, vm_count int, data_tb numeric, notify_by date, preparation_from date, cutover_from date,
      cutover_until date, cutover_window text, hypercare_until date, dr_reprotected_by date, things_to_know text,
      plan_status text)
    join customers c on c.name = x.customer
    on conflict (customer_id, moves_to) do update set
      moves_from = excluded.moves_from, migration_path = excluded.migration_path, what_happens = excluded.what_happens,
      vm_count = excluded.vm_count, data_tb = excluded.data_tb, notify_by = excluded.notify_by,
      preparation_from = excluded.preparation_from, cutover_from = excluded.cutover_from,
      cutover_until = excluded.cutover_until, cutover_window = excluded.cutover_window,
      hypercare_until = excluded.hypercare_until, dr_reprotected_by = excluded.dr_reprotected_by,
      things_to_know = excluded.things_to_know, plan_status = excluded.plan_status, in_plan = true, updated_at = now()`);

  counts.vms = await upsert(db, vms, `
    insert into vms (customer_id, vm_name, moves_from, moves_to, wave, planned_cutover, cutover_window, vcpu, ram_gb, disk_gb, os)
    select c.id, x.vm_name, x.moves_from, x.moves_to, x.wave, x.planned_cutover, x.cutover_window, x.vcpu, x.ram_gb, x.disk_gb, x.os
    from jsonb_to_recordset($1::jsonb) as x(customer text, vm_name text, moves_from text, moves_to text, wave text,
      planned_cutover date, cutover_window text, vcpu numeric, ram_gb numeric, disk_gb numeric, os text)
    join customers c on c.name = x.customer
    on conflict (customer_id, vm_name, moves_to) do update set
      moves_from = excluded.moves_from, wave = excluded.wave, planned_cutover = excluded.planned_cutover,
      cutover_window = excluded.cutover_window, vcpu = excluded.vcpu, ram_gb = excluded.ram_gb,
      disk_gb = excluded.disk_gb, os = excluded.os, in_plan = true, updated_at = now()`);

  const migJoin = `join customers c on c.name = x.customer join migrations m on m.customer_id = c.id and m.moves_to = x.moves_to`;

  counts.migration_steps = await upsert(db, stepRows, `
    insert into migration_steps (migration_id, step_no, step, what_happens, customer_part, who, date_from, date_until)
    select m.id, x.step_no, x.step, x.what_happens, x.customer_part, x.who, x.date_from, x.date_until
    from jsonb_to_recordset($1::jsonb) as x(customer text, moves_to text, step_no text, step text, what_happens text,
      customer_part text, who text, date_from date, date_until date)
    ${migJoin}
    on conflict (migration_id, step_no) do update set
      step = excluded.step, what_happens = excluded.what_happens, customer_part = excluded.customer_part,
      who = excluded.who, date_from = excluded.date_from, date_until = excluded.date_until, in_plan = true`);

  // Result columns (result, signed_by, signed_on, note) are deliberately not in the update list.
  counts.test_signoffs = await upsert(db, testRows, `
    insert into test_signoffs (migration_id, test_code, step, what_is_tested, pass_criteria, tested_by, signs_off, gate, due, plan_status)
    select m.id, x.test_code, x.step, x.what_is_tested, x.pass_criteria, x.tested_by, x.signs_off, x.gate, x.due, x.plan_status
    from jsonb_to_recordset($1::jsonb) as x(customer text, moves_to text, test_code text, step text, what_is_tested text,
      pass_criteria text, tested_by text, signs_off text, gate text, due date, plan_status text)
    ${migJoin}
    on conflict (migration_id, test_code) do update set
      step = excluded.step, what_is_tested = excluded.what_is_tested, pass_criteria = excluded.pass_criteria,
      tested_by = excluded.tested_by, signs_off = excluded.signs_off, gate = excluded.gate, due = excluded.due,
      plan_status = excluded.plan_status, in_plan = true`);

  // Every sheet row must have landed; anything less means a customer / destination did not match.
  const expected = {
    customers: customers.size, migrations: migrations.length, vms: vms.length,
    migration_steps: stepRows.length, test_signoffs: testRows.length,
  };
  const short = Object.keys(expected).filter((k) => counts[k] !== expected[k]);
  if (short.length) {
    throw new Error("Rows did not match: " + short.map((k) => `${k} ${counts[k]}/${expected[k]}`).join(", "));
  }

  for (const t of Object.keys(expected)) {
    counts[`${t}_no_longer_in_plan`] = Number((await db.query(`select count(*) from ${t} where not in_plan`)).rows[0].count);
  }
  await db.query("insert into plan_imports (source_file, plan_date, counts) values ($1, $2, $3)",
    [file.split(/[\\/]/).pop(), planDate, counts]);
  await db.query("commit");
} catch (e) {
  await db.query("rollback");
  console.error("Import failed, nothing was changed:", e.message);
  process.exitCode = 1;
} finally {
  await db.end();
}
if (!process.exitCode) {
  console.log(`Imported plan${planDate ? ` dated ${planDate}` : ""}:`);
  console.table(counts);
}

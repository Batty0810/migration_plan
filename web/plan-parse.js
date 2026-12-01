// Turns the "Migration Plan.xlsx" workbook into the rows the database import expects.
// Shared by the dashboard's Import button (web/app.js) and the command-line import (scripts/import-plan.mjs),
// so both apply exactly the same rules.
//
// getSheet(name) must return the sheet as an array of rows (arrays of cell values, header row first),
// or null when the sheet is missing. Cell values must already be plain: string, number, boolean, null,
// or a "YYYY-MM-DD..." string for dates.

const AM_COLUMNS = ["Nymbis account manager", "Vox account manager", "Account manager"];

export const KINDS = ["customers", "migrations", "vms", "migration_steps", "test_signoffs"];

function text(v) {
  if (v == null) return null;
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

function readSheet(getSheet, name, required) {
  const grid = getSheet(name);
  if (!grid) throw new Error(`The workbook has no sheet called "${name}".`);
  let header = null;
  const rows = [];
  for (const vals of grid) {
    if (!header) {
      if (!vals || vals.every((v) => text(v) == null)) continue;
      header = vals.map((h) => text(h));
      continue;
    }
    if (!vals || vals.every((v) => text(v) == null)) continue;
    rows.push(Object.fromEntries(header.map((h, i) => [h, vals[i] ?? null])));
  }
  if (!header) throw new Error(`Sheet "${name}" is empty.`);
  const missing = (required || []).filter((c) => !header.includes(c));
  if (missing.length) throw new Error(`Sheet "${name}" is missing columns: ${missing.join(", ")}`);
  return rows;
}

// Some sheets repeat a row exactly; keep the last one per natural key.
function dedupe(rows, keyOf) {
  const m = new Map();
  for (const r of rows) m.set(keyOf(r), r);
  return [...m.values()];
}

export function parsePlan(getSheet) {
  const paths = readSheet(getSheet, "Customer migration paths",
    ["Customer", "Account", "Moves to", "Notify customer by", "Cutover from", "Status"]);
  // The account manager column was called "Vox account manager" in older plans, "Nymbis account manager" since Dec 2026.
  const amCol = AM_COLUMNS.find((c) => c in (paths[0] || {}));
  if (!amCol) throw new Error(`Sheet "Customer migration paths" has no account manager column (expected one of: ${AM_COLUMNS.join(", ")}).`);
  const vmRows = readSheet(getSheet, "Customer VMs", ["Customer", "VM", "To", "Wave", "Planned cutover"]);
  const stepSheet = readSheet(getSheet, "Migration steps", ["Customer", "Moves to", "No.", "Step", "From", "Until"]);
  const testSheet = readSheet(getSheet, "Test sign-off plan", ["Customer", "Moves to", "Test", "Due", "Gate"]);

  let planDate = null;
  if (getSheet("Read me")) {
    for (const r of readSheet(getSheet, "Read me")) {
      const m = /as of (\d{4}-\d{2}-\d{2})/.exec(text(r.Detail) || "");
      if (m) planDate = m[1];
    }
  }

  const customers = new Map();
  for (const r of paths) {
    const name = text(r.Customer);
    if (!name) continue;
    if (!customers.has(name)) {
      customers.set(name, {
        name,
        accounts: [],
        customer_type: text(r["Customer type"]),
        comms_contact: text(r["Comms contact (account manager / reseller)"]),
        reseller: text(r["Reseller / agent"]),
        account_manager: text(r[amCol]),
        account_type: text(r["Account type"]),
        billing_hq: text(r["Billing HQ"]),
      });
    }
    const acct = text(r.Account);
    const c = customers.get(name);
    if (acct && !c.accounts.includes(acct)) c.accounts.push(acct);
  }

  const migrations = dedupe(paths.filter((r) => text(r.Customer)).map((r) => ({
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
  })), (m) => `${m.customer}|${m.moves_to}`);

  const vms = dedupe(vmRows.map((r) => ({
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
  })), (v) => `${v.customer}|${v.vm_name}|${v.moves_to}`);

  const migration_steps = dedupe(stepSheet.map((r) => ({
    customer: text(r.Customer),
    moves_to: text(r["Moves to"]),
    step_no: text(r["No."]),
    step: text(r.Step),
    what_happens: text(r["What happens"]),
    customer_part: text(r["Customer's part"]),
    who: text(r.Who),
    date_from: date(r.From),
    date_until: date(r.Until),
  })), (s) => `${s.customer}|${s.moves_to}|${s.step_no}`);

  const test_signoffs = dedupe(testSheet.map((r) => ({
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
  })), (t) => `${t.customer}|${t.moves_to}|${t.test_code}`);

  return {
    planDate,
    data: { customers: [...customers.values()], migrations, vms, migration_steps, test_signoffs },
  };
}

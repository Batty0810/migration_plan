// Loads "Migration Plan.xlsx" into Neon from the command line. The dashboard's Import plan button
// (Admin page) does the same thing; both use web/plan-parse.js and the database function import_plan_apply.
// Safe to re-run whenever the plan is updated:
//  - rows are matched on natural keys (customer name; customer + destination; customer + VM + destination; ...)
//  - meetings, change requests and test results entered in the dashboard are never touched
//  - rows missing from the new plan are kept but flagged in_plan = false
//
// Usage: npm run import -- "C:\path\to\Migration Plan.xlsx"
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { connect } from "./db.mjs";
import { parsePlan, KINDS } from "../web/plan-parse.js";

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run import -- "<path to Migration Plan.xlsx>"');
  process.exit(1);
}

const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(file);

// exceljs cell values -> plain values (dates as YYYY-MM-DD; exceljs dates are UTC midnight)
function plain(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if ("result" in v) return plain(v.result); // formula
    if ("richText" in v) return v.richText.map((t) => t.text).join("");
    if ("text" in v) return String(v.text); // hyperlink
    if ("error" in v) return null;
  }
  return v;
}
function getSheet(name) {
  const ws = wb.getWorksheet(name);
  if (!ws) return null;
  const grid = [];
  ws.eachRow({ includeEmpty: false }, (row) => grid.push(row.values.slice(1).map(plain))); // exceljs is 1-based
  return grid;
}

let plan;
try {
  plan = parsePlan(getSheet);
} catch (e) {
  console.error("Import failed, nothing was changed:", e.message);
  process.exit(1);
}

const db = await connect();
const batch = randomUUID();
try {
  await db.query("begin");
  for (const kind of KINDS) {
    const rows = plan.data[kind];
    for (let i = 0, seq = 0; i < rows.length; i += 4000, seq++) {
      await db.query("insert into plan_import_staging (batch, kind, seq, rows) values ($1, $2, $3, $4)",
        [batch, kind, seq, JSON.stringify(rows.slice(i, i + 4000))]);
    }
  }
  const by = process.env.ADMIN_EMAIL ? `${process.env.ADMIN_EMAIL.toLowerCase()} (command line)` : null;
  const { rows } = await db.query("select import_plan_apply($1, $2, $3, $4) as counts",
    [batch, file.split(/[\\/]/).pop(), plan.planDate, by]);
  await db.query("commit");
  console.log(`Imported plan${plan.planDate ? ` dated ${plan.planDate}` : ""}:`);
  console.table(rows[0].counts);
} catch (e) {
  await db.query("rollback");
  console.error("Import failed, nothing was changed:", e.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

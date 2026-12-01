// Applies db/migrations/*.sql in order, once each. Usage: npm run db:migrate
import fs from "node:fs";
import path from "node:path";
import { connect } from "./db.mjs";

const dir = path.resolve("db/migrations");
const db = await connect();
try {
  await db.query(`create table if not exists schema_migrations (
    name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await db.query("select name from schema_migrations")).rows.map((r) => r.name));
  let pending = false;
  let applied = 0;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    const needs = /^-- requires: (\w+)/m.exec(sql)?.[1];
    if (needs) {
      const ok = (await db.query("select 1 from information_schema.schemata where schema_name = $1", [needs])).rowCount;
      if (!ok) {
        console.log(`Skipping ${f}: enable Neon Auth and the Data API on this branch first, then run again.`);
        pending = true;
        break;
      }
    }
    process.stdout.write(`Applying ${f} ... `);
    await db.query("begin");
    try {
      await db.query(sql);
      await db.query("insert into schema_migrations (name) values ($1)", [f]);
      await db.query("commit");
      console.log("done");
      applied++;
    } catch (e) {
      await db.query("rollback");
      console.log("FAILED");
      throw e;
    }
  }
  console.log(pending ? "Some migrations are still pending (see above)." : "Database is up to date.");
  if (applied) {
    console.log("\nNow refresh the Data API schema cache so the dashboard sees the changes:");
    console.log("  Neon console > your branch > Data API > Refresh schema cache");
  }
} finally {
  await db.end();
}

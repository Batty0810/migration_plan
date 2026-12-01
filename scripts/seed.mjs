// Loads db/seed/*.sql and the first admin. Safe to re-run. Usage: npm run db:seed
// The admin is read from .env.local so no personal email is committed:
//   ADMIN_EMAIL=name@nymbis.cloud
//   ADMIN_NAME=Full Name                 (optional)
//   ADMIN_PLAN_NAME=Mr Full Name         (optional: name as it appears in the plan)
import fs from "node:fs";
import path from "node:path";
import { connect } from "./db.mjs";

const dir = path.resolve("db/seed");
const db = await connect();
try {
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await db.query(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(`Seeded ${f}`);
  }
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (email) {
    await db.query(
      `insert into app_users (email, display_name, role, plan_name) values ($1, $2, 'admin', $3)
       on conflict (email) do update set role = 'admin'`,
      [email, process.env.ADMIN_NAME || null, process.env.ADMIN_PLAN_NAME || null]);
    console.log(`Admin: ${email}`);
  } else {
    console.log("No ADMIN_EMAIL in .env.local, so no admin was added.");
  }
} finally {
  await db.end();
}

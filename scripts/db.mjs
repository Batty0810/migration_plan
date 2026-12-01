import dotenv from "dotenv";
import pg from "pg";

dotenv.config({ path: ".env.local", quiet: true });

export async function connect() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put it in .env.local (see README).");
  // Neon requires TLS; verify-full is what pg does today for sslmode=require.
  const client = new pg.Client({ connectionString: url.replace(/sslmode=require/, "sslmode=verify-full") });
  await client.connect();
  return client;
}

// Applies the pending files of supabase/migrations to the production database.
// Runs as the first step of `npm run build` (package.json), so on Vercel every
// production deploy brings the database up to the code it ships. A migration
// that fails fails the build, and the deploy before it stays live.
//
// It only runs when VERCEL_ENV is "production". Preview builds, CI and local
// builds skip it (they have no production database, or must not touch it).
// MIGRATE=0 skips it in production too; MIGRATE=1 forces it elsewhere.
//
// Bookkeeping is the Supabase CLI's own table, supabase_migrations.schema_migrations
// (version = the file name's leading timestamp), so `supabase db push` and this
// script agree on what has been applied.
//
// Each file runs in its own transaction, under a transaction-level advisory
// lock (works through the transaction pooler), and is skipped when its version
// is already recorded, so two builds at once apply each file only once.

import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(here, "../../../supabase/migrations");
const CA_FILE = path.resolve(here, "../lib/db/supabase-ca.ts");
const LOCK_KEY = 4_206_202_612; // any constant; shared by every build of this app

const log = (message) => console.log(`[migrate] ${message}`);

function shouldRun(env) {
  if (env.MIGRATE === "0") return false;
  if (env.MIGRATE === "1") return true;
  return env.VERCEL_ENV === "production";
}

function connectionString(env) {
  return (env.DATABASE_URL ?? "").trim() || (env.POSTGRES_URL ?? "").trim();
}

// Supabase's root CA lives in lib/db/supabase-ca.ts as a template literal.
// Read it from there rather than keep a second copy. Match the PEM block
// itself, so whitespace or newlines around it inside the literal do not matter.
export function extractCa(source) {
  const match = source.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  return match ? match[0] : null;
}

async function supabaseCa() {
  const ca = extractCa(await readFile(CA_FILE, "utf8"));
  if (!ca) throw new Error(`no certificate found in ${CA_FILE}`);
  return ca;
}

// TLS as lib/db/postgres.ts sslFor has it.
async function sslFor(url, env) {
  const host = url.hostname.toLowerCase();
  if (url.searchParams.get("sslmode") === "disable" || ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    return false;
  }
  if (env.DATABASE_SSL_INSECURE === "1") return { rejectUnauthorized: false };
  if (host.endsWith(".supabase.com") || host.endsWith(".supabase.co")) {
    return { ca: await supabaseCa(), rejectUnauthorized: true };
  }
  return { rejectUnauthorized: true };
}

async function migrationFiles() {
  const names = (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith(".sql")).sort();
  return names.map((name) => {
    const match = name.match(/^(\d+)_(.+)\.sql$/);
    if (!match) throw new Error(`migration file name not <version>_<name>.sql: ${name}`);
    return { file: name, version: match[1], name: match[2] };
  });
}

async function main(env = process.env) {
  if (!shouldRun(env)) {
    log(`skipped (VERCEL_ENV=${env.VERCEL_ENV ?? "unset"})`);
    return;
  }
  const raw = connectionString(env);
  if (!raw) throw new Error("DATABASE_URL (or POSTGRES_URL) is not set; cannot migrate the production database");

  const url = new URL(raw);
  const ssl = await sslFor(url, env);
  url.search = "";
  const client = new pg.Client({
    connectionString: url.toString(),
    ssl,
    connectionTimeoutMillis: 15_000,
    application_name: "ventisol-migrate",
  });

  const files = await migrationFiles();
  await client.connect();
  try {
    await client.query("create schema if not exists supabase_migrations");
    await client.query(
      "create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text)"
    );
    const { rows } = await client.query("select version from supabase_migrations.schema_migrations");
    const applied = new Set(rows.map((r) => r.version));
    const pending = files.filter((f) => !applied.has(f.version));
    if (pending.length === 0) {
      log(`up to date (${files.length} migrations)`);
      return;
    }
    log(`${pending.length} pending: ${pending.map((f) => f.file).join(", ")}`);

    for (const f of pending) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, f.file), "utf8");
      await client.query("begin");
      try {
        await client.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
        const done = await client.query("select 1 from supabase_migrations.schema_migrations where version = $1", [
          f.version,
        ]);
        if (done.rowCount > 0) {
          await client.query("rollback");
          log(`${f.file}: applied by another build, skipped`);
          continue;
        }
        await client.query(sql); // simple query protocol: the whole file, many statements
        await client.query("insert into supabase_migrations.schema_migrations (version, name) values ($1, $2)", [
          f.version,
          f.name,
        ]);
        await client.query("commit");
        log(`${f.file}: applied`);
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw new Error(`${f.file} failed, nothing of it was applied: ${error.message}`, { cause: error });
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}

// Only as a script (`node scripts/migrate.mjs`): importing extractCa must not
// migrate. Node names the main module by its real path, so compare that.
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((error) => {
    console.error(`[migrate] ${error.message}`);
    process.exit(1);
  });
}

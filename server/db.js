// Database connection, tables and first-run data.
// With DATABASE_URL set it uses Postgres. Without it (on your own computer) it
// uses a small built-in Postgres that keeps its files in ./data.
import { hashPassword } from "./auth.js";
import { randomUUID } from "node:crypto";

export const MAIN = process.env.MAIN_BRANCH || "Al Quoz";
export const PERMS = ["stock", "request", "custody", "moves", "setup"];
export const newId = () => randomUUID().replace(/-/g, "").slice(0, 16);

export async function connect({ url = process.env.DATABASE_URL, dir = "./data" } = {}) {
  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    pool.on("error", (e) => console.error("Database connection lost:", e.message));
    return {
      query: (text, params) => pool.query(text, params),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await fn(client);
          await client.query("COMMIT");
          return result;
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = await PGlite.create(dir);
  return {
    query: (text, params) => lite.query(text, params),
    tx: (fn) => lite.transaction(fn),
    close: () => lite.close(),
  };
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, password text NOT NULL,
    perms text[] NOT NULL DEFAULT '{}', bell_seen timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS warehouses (id text PRIMARY KEY, name text NOT NULL, branch text NOT NULL, pos serial)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS warehouses_name ON warehouses (lower(name))`,
  `CREATE TABLE IF NOT EXISTS items (
    id text PRIMARY KEY, name text NOT NULL, type text NOT NULL CHECK (type IN ('consumable','equipment','asset')),
    unit text NOT NULL, min integer, serial boolean NOT NULL DEFAULT false, sizes text[] NOT NULL DEFAULT '{}',
    kit integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true, pos serial)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS items_name ON items (lower(name))`,
  // Phone is digits only with the country code, the way WhatsApp sends it.
  `CREATE TABLE IF NOT EXISTS employees (
    id text PRIMARY KEY, name text NOT NULL, phone text UNIQUE, active boolean NOT NULL DEFAULT true, pos serial)`,
  `CREATE TABLE IF NOT EXISTS stock (
    item_id text NOT NULL REFERENCES items(id), size text NOT NULL DEFAULT '',
    warehouse_id text NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    qty integer NOT NULL CHECK (qty >= 0), PRIMARY KEY (item_id, size, warehouse_id))`,
  `CREATE TABLE IF NOT EXISTS pieces (
    sn text PRIMARY KEY, item_id text NOT NULL REFERENCES items(id),
    warehouse_id text NOT NULL REFERENCES warehouses(id), cond text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS requests (
    id text PRIMARY KEY, type text NOT NULL, title text NOT NULL, reason text NOT NULL DEFAULT '',
    dest_id text, employee_id text, lines jsonb NOT NULL, source text NOT NULL,
    by_user text REFERENCES users(id) ON DELETE SET NULL, by_employee text REFERENCES employees(id), by_name text NOT NULL,
    message_key text UNIQUE, message_id text, undone boolean NOT NULL DEFAULT false, at timestamptz NOT NULL DEFAULT now(), seq bigserial)`,
  `CREATE TABLE IF NOT EXISTS custody (
    id text PRIMARY KEY, employee_id text NOT NULL REFERENCES employees(id), item_id text NOT NULL REFERENCES items(id),
    size text NOT NULL DEFAULT '', sn text NOT NULL DEFAULT '', qty integer NOT NULL CHECK (qty > 0),
    cond text NOT NULL, since timestamptz NOT NULL DEFAULT now(), request_id text)`,
  `CREATE TABLE IF NOT EXISTS movements (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), item_id text NOT NULL REFERENCES items(id),
    size text NOT NULL DEFAULT '', sn text NOT NULL DEFAULT '', warehouse_id text, change integer NOT NULL,
    what text NOT NULL, by_name text NOT NULL, source text NOT NULL, request_id text)`,
  `CREATE INDEX IF NOT EXISTS movements_item ON movements (item_id)`,
  // Databases made before equipment existed get the new rule here.
  `ALTER TABLE items DROP CONSTRAINT IF EXISTS items_type_check`,
  `ALTER TABLE items ADD CONSTRAINT items_type_check CHECK (type IN ('consumable','equipment','asset'))`,
  `CREATE TABLE IF NOT EXISTS vehicles (id text PRIMARY KEY, name text NOT NULL, plate text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, pos serial)`,
  `CREATE TABLE IF NOT EXISTS vehicle_keys (
    id text PRIMARY KEY, vehicle_id text NOT NULL REFERENCES vehicles(id), label text NOT NULL, employee_id text REFERENCES employees(id),
    warehouse_id text REFERENCES warehouses(id), lost boolean NOT NULL DEFAULT false, since timestamptz NOT NULL DEFAULT now(), pos serial)`,
  `CREATE TABLE IF NOT EXISTS homes (
    id text PRIMARY KEY, name text NOT NULL, address text NOT NULL DEFAULT '', beds integer, active boolean NOT NULL DEFAULT true, pos serial)`,
  `CREATE TABLE IF NOT EXISTS stays (
    employee_id text PRIMARY KEY REFERENCES employees(id), home_id text NOT NULL REFERENCES homes(id), since timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS alerts (id bigserial PRIMARY KEY, text text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
];

export async function prepare(db, env = process.env) {
  await db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(7001)");
    for (const sql of TABLES) await q.query(sql);
    await q.query("DELETE FROM sessions WHERE expires < now()");
    await firstAdmin(q, env);
    const { rows } = await q.query("SELECT 1 FROM warehouses LIMIT 1");
    if (!rows.length && env.SAMPLE_DATA !== "false") await sampleData(q);
  });
}

async function firstAdmin(q, env) {
  const email = (env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = env.ADMIN_PASSWORD || "";
  const { rows } = await q.query("SELECT 1 FROM users LIMIT 1");
  if (rows.length) {
    if (env.ADMIN_PASSWORD_RESET === "true" && email && password.length >= 8) {
      await q.query("UPDATE users SET password=$2 WHERE email=$1", [email, await hashPassword(password)]);
      console.log(`Password for ${email} was reset. Remove ADMIN_PASSWORD_RESET now.`);
    }
    return;
  }
  if (!email || password.length < 8)
    throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD (8 characters or more) to create the first user.");
  await q.query("INSERT INTO users (id,name,email,password,perms) VALUES ($1,$2,$3,$4,$5)", [
    newId(), env.ADMIN_NAME || "Admin", email, await hashPassword(password), PERMS,
  ]);
}

// The same sample data as the prototype, so there is something to test with.
async function sampleData(q) {
  const wh = [["wh84", "WH84", MAIN], ["wh90", "WH90", MAIN], ["wh23", "WH23", MAIN], ["wh85", "WH85", MAIN], ["wh88", "WH88", MAIN],
    ["dip9", "DIP9", "DIP 1"], ["dip2a", "DIP2-A", "DIP 2"], ["dip2b", "DIP2-B", "DIP 2"], ["g11", "G11", "Jebel Ali 1"], ["j12", "J12", "Jebel Ali 2"]];
  for (const w of wh) await q.query("INSERT INTO warehouses (id,name,branch) VALUES ($1,$2,$3)", w);
  const items = [
    ["mbox", "Medium box", "consumable", "piece", 100, false, 0, []], ["lbox", "Large box", "consumable", "piece", 100, false, 0, []],
    ["flat", "Flat board", "consumable", "piece", 80, false, 0, []], ["tape", "Packing tape", "consumable", "roll", 50, false, 0, []],
    ["deterg", "Floor detergent, 5 litre", "consumable", "bottle", 6, false, 0, []],
    ["marker", "Marker", "consumable", "piece", 20, false, 0, []], ["cutter", "Cutter", "consumable", "piece", 10, false, 0, []],
    ["trolley", "Trolley", "equipment", "piece", null, false, 0, []], ["jack", "Pallet jack", "equipment", "piece", null, false, 0, []],
    ["scaff", "Scaffolding set", "equipment", "set", null, false, 0, []], ["light", "Work light", "equipment", "piece", null, false, 0, []],
    ["tablet", "Tablet, Samsung A9", "asset", "piece", 2, true, 1, []], ["sim", "SIM card", "asset", "piece", 3, true, 1, []],
    ["shirt", "T-shirt", "asset", "piece", 20, false, 3, ["S", "M", "L", "XL"]], ["trous", "Trousers", "asset", "piece", 15, false, 2, ["30", "32", "34", "36"]],
    ["shoes", "Safety shoes", "asset", "pair", 6, false, 1, ["41", "42", "43", "44"]]];
  for (const i of items) await q.query("INSERT INTO items (id,name,type,unit,min,serial,kit,sizes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", i);
  const qty = { "marker||wh84": 60, "cutter||wh84": 25, "trolley||wh84": 8, "trolley||wh90": 4, "trolley||g11": 3, "jack||wh84": 2, "jack||g11": 1,
    "scaff||wh90": 3, "light||wh84": 6, "light||j12": 4, "mbox||wh84": 240, "lbox||wh84": 110, "flat||wh84": 90, "tape||wh84": 145, "deterg||wh90": 14, "shirt|S|wh90": 8, "shirt|M|wh90": 14,
    "shirt|L|wh90": 12, "shirt|XL|wh90": 5, "trous|30|wh90": 5, "trous|32|wh90": 9, "trous|34|wh90": 7, "trous|36|wh90": 4,
    "shoes|41|wh90": 2, "shoes|42|wh90": 4, "shoes|43|wh90": 3, "shoes|44|wh90": 2 };
  for (const [k, n] of Object.entries(qty)) await q.query("INSERT INTO stock (item_id,size,warehouse_id,qty) VALUES ($1,$2,$3,$4)", [...k.split("|"), n]);
  const pieces = [["tablet", "SN 520190"], ["tablet", "SN 520191"], ["tablet", "SN 520192"], ["tablet", "SN 520193"],
    ["sim", "SIM 899710"], ["sim", "SIM 899711"], ["sim", "SIM 899712"], ["sim", "SIM 899713"], ["sim", "SIM 899714"]];
  for (const [item, sn] of pieces)
    await q.query("INSERT INTO pieces (sn,item_id,warehouse_id,cond) VALUES ($1,$2,$3,'New')", [sn, item, sn === "SN 520193" ? "dip9" : "wh90"]);
  const emps = [["e1", "Movers crew member 1", "971500000001"], ["e2", "Warehouse staff 4", "971500000002"], ["e3", "New employee", null]];
  for (const e of emps) await q.query("INSERT INTO employees (id,name,phone) VALUES ($1,$2,$3)", e);
  const held = [["c1", "e1", "shirt", "L", "", 3, "New", 50], ["c2", "e1", "shoes", "43", "", 1, "New", 50], ["c3", "e1", "sim", "", "SIM 899702", 1, "New", 50],
    ["c4", "e2", "tablet", "", "SN 520187", 1, "Used, good", 66], ["c5", "e2", "trous", "32", "", 2, "New", 66]];
  for (const c of held)
    await q.query("INSERT INTO custody (id,employee_id,item_id,size,sn,qty,cond,since) VALUES ($1,$2,$3,$4,$5,$6,$7, now() - $8::int * interval '1 day')", c);
  for (const [id, name, plate] of [["v1", "Truck 1", "Dubai A 11111"], ["v2", "Van 1", "Dubai B 22222"]]) {
    await q.query("INSERT INTO vehicles (id,name,plate) VALUES ($1,$2,$3)", [id, name, plate]);
    await q.query("INSERT INTO vehicle_keys (id,vehicle_id,label,employee_id) VALUES ($1,$2,'Main key',$3)", [id + "m", id, id === "v1" ? "e1" : "e2"]);
    await q.query("INSERT INTO vehicle_keys (id,vehicle_id,label,warehouse_id) VALUES ($1,$2,'Spare key','wh84')", [id + "s", id]);
  }
  await q.query("INSERT INTO homes (id,name,address,beds) VALUES ('h1','Al Quoz accommodation','Al Quoz 2',6), ('h2','DIP accommodation','DIP 1',4)");
  await q.query("INSERT INTO stays (employee_id,home_id) VALUES ('e1','h1'), ('e2','h1')");
}

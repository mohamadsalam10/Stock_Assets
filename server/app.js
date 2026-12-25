// Web server: security headers, the website's API, and the WhatsApp API.
import express from "express";
import { fileURLToPath } from "node:url";
import { MAIN, PERMS, newId } from "./db.js";
import { startSession, endSession, currentUser, checkPassword, hashPassword, loginLimit } from "./auth.js";
import { Bad, record, undo, lock } from "./stock.js";
import { moveKey, moveHome } from "./team.js";
import { movements } from "./movements.js";
import { phoneDigits } from "./phone.js";
import { botRoutes } from "./bot.js";

const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));
const text = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const bad = (m) => { throw new Bad(m); };

export function createApp(db, env = process.env) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.set({
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin",
    });
    next();
  });
  app.get("/healthz", async (req, res) => { await db.query("SELECT 1"); res.json({ ok: true }); });
  app.use(express.static(PUBLIC));
  app.use("/api", express.json({ limit: "200kb" }), (req, res, next) => { req.body ??= {}; res.set("Cache-Control", "no-store"); next(); });

  app.use("/api/bot", botRoutes(db, env.BOT_API_KEY));

  // Browsers cannot send this header from another website, which blocks forged requests.
  app.use("/api", (req, res, next) => (req.method === "GET" || req.get("x-app") === "1" ? next() : res.status(403).json({ error: "Not allowed." })));

  app.post("/api/login", async (req, res) => {
    const email = text(req.body.email).toLowerCase(), key = `${req.ip}|${email}`;
    if (loginLimit.blocked(key)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
    const { rows: [u] } = await db.query("SELECT * FROM users WHERE email=$1", [email]);
    if (!u || !(await checkPassword(String(req.body.password ?? ""), u.password))) {
      loginLimit.fail(key);
      return res.status(400).json({ error: "The email or password is wrong." });
    }
    loginLimit.clear(key);
    await startSession(db, req, res, u.id);
    res.json({ ok: true });
  });
  app.post("/api/logout", async (req, res) => { await endSession(db, req, res); res.json({ ok: true }); });

  app.use("/api", async (req, res, next) => {
    req.user = await currentUser(db, req);
    if (!req.user) return res.status(401).json({ error: "Please sign in." });
    next();
  });
  const need = (...perms) => (req, res, next) =>
    perms.some((p) => req.user.perms.includes(p)) ? next() : res.status(403).json({ error: "You do not have permission for this." });
  const actor = (req) => ({ userId: req.user.id, name: req.user.name, source: "web" });

  app.get("/api/state", async (req, res) => res.json(await state(db, req.user)));
  app.get("/api/movements", need("moves", "request"), async (req, res) => res.json(await movements(db, req.user, text(req.query.q), text(req.query.kind))));
  app.post("/api/password", async (req, res) => {
    if (!(await checkPassword(String(req.body.old ?? ""), req.user.password))) bad("The current password is wrong.");
    await db.query("UPDATE users SET password=$2 WHERE id=$1", [req.user.id, await newPassword(req.body.password)]);
    await db.query("DELETE FROM sessions WHERE user_id=$1", [req.user.id]);
    await startSession(db, req, res, req.user.id);
    res.json({ ok: true });
  });
  app.post("/api/bell", async (req, res) => { await db.query("UPDATE users SET bell_seen=now() WHERE id=$1", [req.user.id]); res.json({ ok: true }); });

  // Stock
  app.post("/api/requests", need("request"), async (req, res) => {
    const b = req.body;
    if (b.type === "ret") bad("Use the Return button on the employee profile.");
    res.json(await db.tx(async (q) => {
      let emp = b.emp;
      if (b.type === "give" && emp === "new") {
        const name = text(b.empName) || bad("Write the new employee's name.");
        await freeEmployeeName(q, name);
        emp = newId();
        await q.query("INSERT INTO employees (id,name) VALUES ($1,$2)", [emp, name]);
      }
      return record(q, { type: b.type, to: b.to, dest: b.dest, emp, reason: b.reason, out: b.out, lines: b.lines }, actor(req));
    }));
  });
  app.post("/api/returns", need("request"), async (req, res) => {
    if (!req.user.perms.includes("custody")) bad("You need the Employee list permission for this.");
    const { cust, qty, place, cond, out } = req.body;
    res.json(await db.tx((q) => record(q, { type: "ret", out, lines: [{ cust, qty, place, cond }] }, actor(req))));
  });
  app.post("/api/keys/:id", need("custody"), need("request"), async (req, res) =>
    res.json(await db.tx((q) => moveKey(q, req.params.id, { emp: req.body.emp, place: req.body.place }, actor(req)))));
  app.post("/api/stays", need("custody"), need("request"), async (req, res) =>
    res.json(await db.tx((q) => moveHome(q, req.body.emp, req.body.home, actor(req)))));
  app.post("/api/requests/:id/undo", need("request"), async (req, res) => {
    res.json(await db.tx(async (q) => {
      const { rows: [r] } = await q.query("SELECT by_user FROM requests WHERE id=$1", [req.params.id]);
      if (r && r.by_user !== req.user.id && !req.user.perms.includes("moves")) bad("You can undo only your own movements.");
      return undo(q, req.params.id, actor(req));
    }));
  });

  // Setup
  const setup = express.Router();
  app.use("/api/setup", need("setup"), setup);
  const saved = (res, id) => res.json({ ok: true, id });

  async function saveWarehouse(req, res) {
    const name = text(req.body.name) || bad("Write a name."), branch = text(req.body.branch) || bad("Write the branch.");
    const id = req.params.id || newId();
    await db.tx(async (q) => {
      await lock(q);
      await freeName(q, "warehouses", name, id);
      if (req.params.id) await q.query("UPDATE warehouses SET name=$2, branch=$3 WHERE id=$1", [id, name, branch]);
      else await q.query("INSERT INTO warehouses (id,name,branch) VALUES ($1,$2,$3)", [id, name, branch]);
    });
    saved(res, id);
  }
  setup.post("/warehouses", saveWarehouse);
  setup.put("/warehouses/:id", saveWarehouse);
  setup.delete("/warehouses/:id", async (req, res) => {
    const id = req.params.id;
    await db.tx(async (q) => {
      await lock(q);
      const { rows: [x] } = await q.query(`SELECT EXISTS(SELECT 1 FROM stock WHERE warehouse_id=$1 AND qty>0) OR EXISTS(SELECT 1 FROM pieces WHERE warehouse_id=$1)
        OR EXISTS(SELECT 1 FROM movements WHERE warehouse_id=$1) OR EXISTS(SELECT 1 FROM requests WHERE dest_id=$1) OR EXISTS(SELECT 1 FROM vehicle_keys WHERE warehouse_id=$1) AS used`, [id]);
      if (x.used) bad("This warehouse has stock or history, so it cannot be deleted.");
      await q.query("DELETE FROM warehouses WHERE id=$1", [id]);
    });
    saved(res, id);
  });

  async function saveItem(req, res) {
    const b = req.body, id = req.params.id || newId();
    const name = text(b.name) || bad("Write a name.");
    const num = (v, m) => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 1000000) bad(m); return n; };
    const min = b.min === "" || b.min == null ? null : num(b.min, "The minimum must be a whole number.");
    await db.tx(async (q) => {
      await lock(q);
      await freeName(q, "items", name, id);
      const { rows: [old] } = await q.query(`SELECT i.*, ${USED} AS used FROM items i WHERE id=$1`, [id]);
      if (req.params.id && !old) bad("This item was not found.");
      const fixed = old?.used; // How it is tracked cannot change once an item has history.
      const type = ["consumable", "equipment", "asset"].includes(b.type) ? b.type : bad("Select the type.");
      const track = fixed ? (old.serial ? "serial" : old.sizes.length ? "sizes" : "none") : type !== "consumable" ? b.track : "none";
      if (type === "consumable" && track !== "none") bad("An item with serial numbers or sizes cannot be a consumable.");
      if (type === "consumable" && old && (await q.query("SELECT 1 FROM custody WHERE item_id=$1", [id])).rows.length) bad("An employee still has this item, so it cannot become a consumable.");
      const sizes = track === "sizes" ? [...new Set(text(b.sizeText, 1000).split(",").map((s) => s.trim()).filter(Boolean))] : [];
      if (track === "sizes" && !sizes.length) bad("Write at least one size.");
      for (const s of (old?.sizes || []).filter((s) => !sizes.includes(s))) {
        const { rows } = await q.query("SELECT 1 FROM stock WHERE item_id=$1 AND size=$2 AND qty>0 UNION ALL SELECT 1 FROM custody WHERE item_id=$1 AND size=$2", [id, s]);
        if (rows.length) bad(`Size ${s} is still in use, so it cannot be removed.`);
      }
      const kit = type === "asset" ? num(b.kit || 0, "The kit quantity must be a whole number.") : 0;
      const v = [id, name, type, text(b.unit, 30) || "piece", min, track === "serial", sizes, kit];
      if (old) await q.query("UPDATE items SET name=$2,type=$3,unit=$4,min=$5,serial=$6,sizes=$7,kit=$8 WHERE id=$1", v);
      else await q.query("INSERT INTO items (id,name,type,unit,min,serial,sizes,kit) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", v);
    });
    saved(res, id);
  }
  setup.post("/items", saveItem);
  setup.put("/items/:id", saveItem);
  setup.put("/items/:id/active", async (req, res) => {
    const id = req.params.id, on = req.body.active === true;
    await db.tx(async (q) => {
      await lock(q);
      const { rows } = await q.query(`SELECT 1 FROM stock WHERE item_id=$1 AND qty>0 UNION ALL SELECT 1 FROM pieces WHERE item_id=$1 UNION ALL SELECT 1 FROM custody WHERE item_id=$1`, [id]);
      if (!on && rows.length) bad("This item is still in stock or with an employee.");
      await q.query("UPDATE items SET active=$2 WHERE id=$1", [id, on]);
    });
    saved(res, id);
  });

  async function saveEmployee(req, res) {
    const id = req.params.id || newId(), name = text(req.body.name) || bad("Write a name.");
    const phone = text(req.body.phone) ? phoneDigits(req.body.phone) : null;
    if (phone && !/^\d{8,15}$/.test(phone)) bad("Write the full WhatsApp number, for example +971 50 123 4567.");
    await db.tx(async (q) => {
      await lock(q);
      await freeEmployeeName(q, name, id);
      if (phone) {
        const { rows: [x] } = await q.query("SELECT name FROM employees WHERE phone=$1 AND id<>$2", [phone, id]);
        if (x) bad(`This number already belongs to ${x.name}.`);
      }
      if (req.params.id) await q.query("UPDATE employees SET name=$2, phone=$3 WHERE id=$1", [id, name, phone]);
      else await q.query("INSERT INTO employees (id,name,phone) VALUES ($1,$2,$3)", [id, name, phone]);
    });
    saved(res, id);
  }
  setup.post("/employees", saveEmployee);
  setup.put("/employees/:id", saveEmployee);
  setup.delete("/employees/:id", async (req, res) => {
    await db.tx(async (q) => {
      await lock(q);
      const { rows } = await q.query("SELECT 1 FROM custody WHERE employee_id=$1", [req.params.id]);
      if (rows.length) bad("This employee still has items. Return them first.");
      if ((await q.query("SELECT 1 FROM vehicle_keys WHERE employee_id=$1", [req.params.id])).rows.length) bad("This employee still has a vehicle key. Hand it over first.");
      if ((await q.query("SELECT 1 FROM stays WHERE employee_id=$1", [req.params.id])).rows.length) bad("This employee is still in an accommodation. Move them out first.");
      await q.query("UPDATE employees SET active=false, phone=NULL WHERE id=$1", [req.params.id]);
    });
    saved(res, req.params.id);
  });

  async function saveVehicle(req, res) {
    const id = req.params.id || newId(), name = text(req.body.name) || bad("Write a name."), plate = text(req.body.plate, 50);
    const spares = Number(req.body.spares ?? 1);
    if (!Number.isInteger(spares) || spares < 0 || spares > 10) bad("The number of spare keys must be between 0 and 10.");
    await db.tx(async (q) => {
      await lock(q);
      await freeActiveName(q, "vehicles", name, id);
      if (req.params.id) await q.query("UPDATE vehicles SET name=$2, plate=$3 WHERE id=$1", [id, name, plate]);
      else {
        await q.query("INSERT INTO vehicles (id,name,plate) VALUES ($1,$2,$3)", [id, name, plate]);
        await q.query("INSERT INTO vehicle_keys (id,vehicle_id,label) VALUES ($1,$2,'Main key')", [newId(), id]);
      }
      const { rows } = await q.query("SELECT * FROM vehicle_keys WHERE vehicle_id=$1 AND label<>'Main key' ORDER BY pos", [id]);
      for (let n = rows.length; n < spares; n++) await q.query("INSERT INTO vehicle_keys (id,vehicle_id,label) VALUES ($1,$2,$3)", [newId(), id, n ? `Spare key ${n + 1}` : "Spare key"]);
      for (const k of rows.slice(spares)) {
        if (k.employee_id || k.warehouse_id) bad(`${k.label} is still with somebody or in a warehouse. Mark it as lost first.`);
        await q.query("DELETE FROM vehicle_keys WHERE id=$1", [k.id]);
      }
    });
    saved(res, id);
  }
  setup.post("/vehicles", saveVehicle);
  setup.put("/vehicles/:id", saveVehicle);
  setup.delete("/vehicles/:id", async (req, res) => {
    await db.tx(async (q) => {
      await lock(q);
      await q.query("UPDATE vehicle_keys SET employee_id=NULL, warehouse_id=NULL WHERE vehicle_id=$1", [req.params.id]);
      await q.query("UPDATE vehicles SET active=false WHERE id=$1", [req.params.id]);
    });
    saved(res, req.params.id);
  });

  async function saveHome(req, res) {
    const id = req.params.id || newId(), name = text(req.body.name) || bad("Write a name."), address = text(req.body.address);
    const beds = req.body.beds === "" || req.body.beds == null ? null : Number(req.body.beds);
    if (beds !== null && (!Number.isInteger(beds) || beds < 1 || beds > 10000)) bad("The number of beds must be a whole number of 1 or more.");
    await db.tx(async (q) => {
      await lock(q);
      await freeActiveName(q, "homes", name, id);
      const { rows: [{ n }] } = await q.query("SELECT count(*)::int AS n FROM stays WHERE home_id=$1", [id]);
      if (beds !== null && beds < n) bad(`${n} people live here, so it needs at least ${n} beds.`);
      if (req.params.id) await q.query("UPDATE homes SET name=$2, address=$3, beds=$4 WHERE id=$1", [id, name, address, beds]);
      else await q.query("INSERT INTO homes (id,name,address,beds) VALUES ($1,$2,$3,$4)", [id, name, address, beds]);
    });
    saved(res, id);
  }
  setup.post("/homes", saveHome);
  setup.put("/homes/:id", saveHome);
  setup.delete("/homes/:id", async (req, res) => {
    await db.tx(async (q) => {
      await lock(q);
      if ((await q.query("SELECT 1 FROM stays WHERE home_id=$1", [req.params.id])).rows.length) bad("People still live here. Move them out first.");
      await q.query("UPDATE homes SET active=false WHERE id=$1", [req.params.id]);
    });
    saved(res, req.params.id);
  });

  setup.post("/users", async (req, res) => {
    const name = text(req.body.name) || bad("Write a name."), email = text(req.body.email).toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) bad("Write the email they sign in with.");
    const { rows } = await db.query("SELECT 1 FROM users WHERE email=$1", [email]);
    if (rows.length) bad("A user with this email already exists.");
    const id = newId();
    await db.query("INSERT INTO users (id,name,email,password,perms) VALUES ($1,$2,$3,$4,$5)", [id, name, email, await newPassword(req.body.password), ["request"]]);
    saved(res, id);
  });
  setup.put("/users/:id/perms", async (req, res) => {
    if (req.params.id === req.user.id) bad("You cannot change your own permissions.");
    const perms = PERMS.filter((p) => Array.isArray(req.body.perms) && req.body.perms.includes(p));
    await db.query("UPDATE users SET perms=$2 WHERE id=$1", [req.params.id, perms]);
    saved(res, req.params.id);
  });
  setup.put("/users/:id/password", async (req, res) => {
    await db.query("UPDATE users SET password=$2 WHERE id=$1", [req.params.id, await newPassword(req.body.password)]);
    if (req.params.id !== req.user.id) await db.query("DELETE FROM sessions WHERE user_id=$1", [req.params.id]);
    saved(res, req.params.id);
  });
  setup.delete("/users/:id", async (req, res) => {
    if (req.params.id === req.user.id) bad("You cannot remove yourself.");
    await db.query("DELETE FROM users WHERE id=$1", [req.params.id]);
    saved(res, req.params.id);
  });

  app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof Bad) return res.status(400).json({ error: err.message });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: "The request could not be read." });
    console.error(err);
    res.status(500).json({ error: "Something went wrong. Nothing was changed. Try again." });
  });
  return app;
}

const USED = `(EXISTS(SELECT 1 FROM movements m WHERE m.item_id=i.id) OR EXISTS(SELECT 1 FROM stock s WHERE s.item_id=i.id AND s.qty>0)
  OR EXISTS(SELECT 1 FROM pieces p WHERE p.item_id=i.id) OR EXISTS(SELECT 1 FROM custody c WHERE c.item_id=i.id))`;

async function newPassword(p) {
  if (typeof p !== "string" || p.length < 8 || p.length > 200) bad("The password needs 8 characters or more.");
  return hashPassword(p);
}
async function freeName(q, table, name, id) {
  const { rows } = await q.query(`SELECT 1 FROM ${table} WHERE lower(name)=lower($1) AND id<>$2`, [name, id]);
  if (rows.length) bad(`${name} already exists.`);
}
async function freeActiveName(q, table, name, id) {
  const { rows } = await q.query(`SELECT 1 FROM ${table} WHERE lower(name)=lower($1) AND id<>$2 AND active`, [name, id]);
  if (rows.length) bad(`${name} already exists.`);
}
async function freeEmployeeName(q, name, id = "") {
  const { rows } = await q.query("SELECT 1 FROM employees WHERE lower(name)=lower($1) AND id<>$2 AND active", [name, id]);
  if (rows.length) bad(`${name} already exists.`);
}

// Everything this user is allowed to see, in one answer.
async function state(db, u) {
  const can = (p) => u.perms.includes(p), all = async (sql, p) => (await db.query(sql, p)).rows;
  const s = { main: MAIN, me: { id: u.id, name: u.name, email: u.email, p: u.perms }, locs: [], items: [], qty: {}, pieces: [], emps: [], custody: [], vehicles: [], keys: [], homes: [], stays: [], moves: [], bell: [], unseen: 0, users: [] };
  if (!u.perms.length) return s;
  s.locs = await all("SELECT id,name,branch FROM warehouses ORDER BY pos");
  s.items = await all(`SELECT id,name,type,unit,min,serial,sizes,kit,active,${USED} AS used FROM items i ORDER BY pos`);
  for (const r of await all("SELECT * FROM stock WHERE qty>0")) s.qty[`${r.item_id}|${r.size}|${r.warehouse_id}`] = r.qty;
  s.pieces = await all("SELECT item_id AS item, sn, warehouse_id AS place, cond FROM pieces ORDER BY sn");
  s.emps = await all(`SELECT id,name,active${can("setup") ? ",phone" : ""} FROM employees ORDER BY pos`);
  if (can("custody") || can("stock") || can("setup")) s.custody = await all("SELECT id, employee_id AS emp, item_id AS item, size, sn, qty, cond, since FROM custody ORDER BY since, id");
  if (can("custody") || can("setup")) {
    s.vehicles = await all("SELECT id,name,plate FROM vehicles WHERE active ORDER BY pos");
    s.keys = await all("SELECT k.id, k.vehicle_id AS vehicle, k.label, k.employee_id AS emp, k.warehouse_id AS place, k.lost, k.since FROM vehicle_keys k JOIN vehicles v ON v.id=k.vehicle_id WHERE v.active ORDER BY k.pos");
    s.homes = await all("SELECT id,name,address,beds FROM homes WHERE active ORDER BY pos");
    s.stays = await all("SELECT employee_id AS emp, home_id AS home, since FROM stays ORDER BY since");
  }
  if (can("moves") || can("request")) s.moves = await movements(db, u);
  if (can("stock")) {
    s.bell = await all("SELECT text AS t, at, at > $1 AS unseen FROM alerts ORDER BY id DESC LIMIT 30", [u.bell_seen]);
    s.unseen = s.bell.filter((b) => b.unseen).length;
  }
  if (can("setup")) s.users = await all("SELECT id,name,email,perms AS p FROM users ORDER BY name");
  return s;
}

// The API that n8n calls. Every call says which phone the message came from,
// and the phone must belong to an active employee.
import express from "express";
import { sameText, sha } from "./auth.js";
import { MAIN } from "./db.js";
import { moveKey, moveHome } from "./team.js";
import { movements } from "./movements.js";
import { Bad, record, undo, lock, label, OFF, countAt, CONDS } from "./stock.js";
import { phoneDigits } from "./phone.js";

const bad = (m) => { throw new Bad(m); };
const txt = (v) => { const s = String(v ?? "").trim().slice(0, 300); return /^(null|undefined|none|n\/a|unknown)$/i.test(s) ? "" : s; };

// Names people type are rarely exact, so compare by words and ignore plurals and punctuation.
const single = (w) => (/(x|ch|sh|ss)es$/.test(w) ? w.slice(0, -2) : /[a-z]{3,}s$/.test(w) && !w.endsWith("ss") ? w.slice(0, -1) : w);
const words = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean).map(single);
const tight = (s) => words(s).join("");

/** Find one entry by name. Asks when several fit, and lists the options when none do. */
export function pick(list, text, kind, extra = () => "") {
  const show = (l) => l.slice(0, 20).map((x) => x.name + (extra(x) ? ` (${extra(x)})` : "")).join("; ");
  if (!text) bad(`Which ${kind}? Options: ${show(list)}.`);
  const want = words(text), t = tight(text);
  const tests = [
    (x) => tight(x.name) === t,
    (x) => extra(x) && tight(extra(x)) === t,
    (x) => { const have = words(`${x.name} ${extra(x)}`); return want.every((w) => have.includes(w)); },
  ];
  if (kind !== "employee" && t.length >= 2) tests.push((x) => tight(x.name).includes(t));
  for (const test of tests) {
    const hit = want.length ? list.filter(test) : [];
    if (hit.length === 1) return hit[0];
    if (hit.length > 1) bad(`"${text}" could be more than one ${kind}: ${show(hit)}. Ask which one.`);
  }
  const near = list.filter((x) => words(x.name).some((w) => want.includes(w)));
  return bad(`No ${kind} called "${text}". ${near.length ? "Close matches" : "Options"}: ${show(near.length ? near : list)}.`);
}

export function botRoutes(db, apiKey) {
  const r = express.Router();
  r.use((req, res, next) => {
    if (!apiKey) return res.status(503).json({ ok: false, message: "BOT_API_KEY is not set on the server." });
    if (!sameText(req.get("x-api-key") || "", apiKey)) return res.status(401).json({ ok: false, message: "The API key is wrong." });
    next();
  });
  // Problems come back as ok:false with a normal status, so the assistant can read them and ask.
  const run = (fn) => async (req, res) => {
    try {
      const phone = phoneDigits(req.body.phone);
      const { rows: [who] } = await db.query("SELECT * FROM employees WHERE phone=$1 AND active", [phone]);
      if (!who) return res.json({ ok: false, known: false, message: `This number (+${phone}) is not registered in Stock and Assets. Ask the office to add it to your name on the Employee list page.` });
      res.json(await fn(who, req.body));
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
      res.json({ ok: false, message: e.message });
    }
  };
  r.post("/context", run((who) => context(db, who)));
  r.post("/lookup", run((who, b) => lookup(db, who, b)));
  r.post("/record", run((who, b) => db.tx((q) => act(q, who, b))));
  return r;
}

const load = async (q) => ({
  items: (await q.query("SELECT * FROM items WHERE active ORDER BY pos")).rows,
  places: (await q.query("SELECT * FROM warehouses ORDER BY pos")).rows,
  emps: (await q.query("SELECT id,name FROM employees WHERE active ORDER BY pos")).rows,
  vehicles: (await q.query("SELECT id,name,plate FROM vehicles WHERE active ORDER BY pos")).rows,
  homes: (await q.query("SELECT id,name,address,beds FROM homes WHERE active ORDER BY pos")).rows,
});
const TYPE = { consumable: "consumable", equipment: "equipment", asset: "staff item" };
async function whereIs(q, items) {
  const ids = items.map((i) => i.id);
  const { rows: qty } = await q.query("SELECT s.item_id, s.size, s.qty, w.name AS place FROM stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.qty>0 AND s.item_id = ANY($1::text[]) ORDER BY w.pos, s.size", [ids]);
  const { rows: pcs } = await q.query("SELECT p.item_id, p.sn, p.cond, w.name AS place FROM pieces p JOIN warehouses w ON w.id=p.warehouse_id WHERE p.item_id = ANY($1::text[]) ORDER BY p.sn", [ids]);
  return items.map((i) => ({
    item: i.name, type: TYPE[i.type], unit: i.unit, minimum: i.min,
    in_stock: i.serial
      ? pcs.filter((p) => p.item_id === i.id).map((p) => ({ serial: p.sn, warehouse: p.place, condition: p.cond }))
      : qty.filter((s) => s.item_id === i.id).map((s) => ({ ...(s.size ? { size: s.size } : {}), warehouse: s.place, quantity: s.qty })),
  }));
}
const holding = async (q, where, params) => (await q.query(`SELECT c.*, i.name, e.name AS emp_name FROM custody c JOIN items i ON i.id=c.item_id
  JOIN employees e ON e.id=c.employee_id WHERE ${where} ORDER BY c.since, c.id`, params)).rows;

// Everything employees have: items, vehicle keys and accommodation.
async function has(q) {
  const keys = (await q.query(`SELECT e.id, e.name AS employee, v.name || ', ' || lower(k.label) AS item, k.since FROM vehicle_keys k JOIN vehicles v ON v.id=k.vehicle_id JOIN employees e ON e.id=k.employee_id WHERE v.active ORDER BY k.pos`)).rows;
  const stays = (await q.query("SELECT e.id, e.name AS employee, h.name AS item, s.since FROM stays s JOIN homes h ON h.id=s.home_id JOIN employees e ON e.id=s.employee_id ORDER BY s.since")).rows;
  return [
    ...(await holding(q, "true", [])).map((c) => ({ id: c.employee_id, employee: c.emp_name, what: "item", item: label(c), quantity: c.qty, condition: c.cond, since: c.since, text: `${c.qty} x ${label(c)}` })),
    ...keys.map((k) => ({ ...k, what: "vehicle key", text: `key: ${k.item}` })), ...stays.map((s) => ({ ...s, what: "accommodation", text: `lives in ${s.item}` })),
  ];
}
async function context(db, who) {
  const { items, places, emps, vehicles, homes } = await load(db);
  return {
    ok: true, known: true, employee: who.name, main_store: MAIN,
    items: items.map((i) => ({ name: i.name, type: TYPE[i.type], ...(i.sizes.length ? { sizes: i.sizes } : {}), ...(i.serial ? { has_serial_numbers: true } : {}) })),
    warehouses: places.map((p) => `${p.name} (${p.branch})`), employees: emps.map((e) => e.name),
    vehicles: vehicles.map((v) => v.name + (v.plate ? ` (${v.plate})` : "")), accommodation: homes.map((h) => h.name),
    sender_is_holding: (await has(db)).filter((x) => x.id === who.id).map((x) => x.text),
  };
}

async function lookup(db, who, b) {
  const what = txt(b.what).toLowerCase(), search = txt(b.search), { items, homes } = await load(db);
  const want = words(search), fits = (s) => { const h = words(s); return want.every((w) => h.includes(w)) || tight(s).includes(tight(search)); };
  if (what === "custody") {
    const own = !search || /^(me|my|mine|i|myself)$/i.test(search);
    const rows = (await has(db)).filter((x) => (own ? x.id === who.id : fits(`${x.employee} ${x.item}`)));
    return { ok: true, results: rows.slice(0, 60).map(({ id, text, ...x }) => x) };
  }
  if (what === "vehicles") {
    const { rows } = await db.query(`SELECT v.name, v.plate, k.label, k.lost, k.since, e.name AS emp, w.name AS place FROM vehicle_keys k JOIN vehicles v ON v.id=k.vehicle_id
      LEFT JOIN employees e ON e.id=k.employee_id LEFT JOIN warehouses w ON w.id=k.warehouse_id WHERE v.active ORDER BY v.pos, k.pos`);
    return { ok: true, results: rows.filter((k) => !search || fits(`${k.name} ${k.plate} ${k.emp || ""} ${k.place || ""}`)).slice(0, 60)
      .map((k) => ({ vehicle: k.name, plate: k.plate, key: k.label, where: k.emp ? `with ${k.emp}` : k.place ? `in ${k.place}` : k.lost ? "lost" : "not recorded", since: k.since })) };
  }
  if (what === "accommodation") {
    const people = (await has(db)).filter((x) => x.what === "accommodation");
    return { ok: true, results: homes.map((h) => ({ accommodation: h.name, address: h.address, beds: h.beds, people: people.filter((p) => p.item === h.name).map((p) => p.employee) }))
      .filter((h) => !search || fits(`${h.accommodation} ${h.address}`) || h.people.some(fits)) };
  }
  if (what === "movements") {
    const rows = await movements(db, { id: "", perms: ["moves"] }, search, "", 15);
    return { ok: true, results: rows.map((m) => ({ when: m.at, type: m.title.split(":")[0], item: label(m), quantity: m.qty, from: m.from, to: m.to, reason: m.reason, by: m.by, undone: m.undone })) };
  }
  if (what !== "stock") bad("what must be stock, custody, vehicles, accommodation or movements.");
  let found = items.filter((i) => !search || fits(i.name));
  let rows = await whereIs(db, found.length ? found : items);
  if (search && !found.length) { // Perhaps a warehouse name.
    rows = rows.map((x) => ({ ...x, in_stock: x.in_stock.filter((s) => fits(s.warehouse)) })).filter((x) => x.in_stock.length);
  }
  return rows.length ? { ok: true, results: rows } : { ok: false, message: `Nothing found for "${search}". Items: ${items.map((i) => i.name).join("; ")}.` };
}

async function act(q, who, b) {
  const action = txt(b.action).toLowerCase().replace(/[^a-z]/g, "");
  const f = Object.fromEntries(["item", "quantity", "size", "serials", "from_warehouse", "to_warehouse", "destination", "employee", "reason", "condition", "outcome", "key"].map((k) => [k, txt(b[k])]));
  if (Number(f.quantity) === 0) f.quantity = ""; // The assistant sends 0 when no number was given.
  const actor = { employeeId: who.id, name: who.name, source: "whatsapp" };
  actor.messageId = txt(b.message_id);
  // The same action from the same message counts once, even if n8n or WhatsApp sends it twice.
  if (txt(b.message_id)) actor.key = sha([b.message_id, action, f.item, f.quantity, f.size, f.serials, f.from_warehouse, f.to_warehouse, f.employee, f.outcome, f.key].join("|").toLowerCase());

  if (action === "undo") { // Reverses everything the sender's last message recorded.
    await lock(q);
    if (actor.key && (await q.query("SELECT 1 FROM requests WHERE message_key=$1", [actor.key])).rows.length) return { ok: true, message: "Already undone." };
    const { rows } = await q.query(`SELECT id, message_id FROM requests WHERE by_employee=$1 AND type<>'undo' AND NOT undone AND at > now() - interval '24 hours' ORDER BY seq DESC`, [who.id]);
    if (!rows.length) bad("You have nothing from the last 24 hours to undo.");
    const group = rows[0].message_id ? rows.filter((r) => r.message_id === rows[0].message_id) : [rows[0]];
    const done = [], alerts = [];
    for (const [n, r] of group.entries()) {
      const u = await undo(q, r.id, { ...actor, key: actor.key && (n ? `${actor.key}:${n}` : actor.key) });
      done.push(u.lines[0].key || u.lines[0].stay ? u.title : `${u.title}, ${u.lines.map((l) => `${l.qty} x ${label(l)}`).join(", ")}`);
      alerts.push(...u.alerts);
    }
    return { ok: true, message: `Done. ${done.join("; ")}.`, ...(alerts.length ? { low_stock: alerts } : {}) };
  }
  if (!["take", "transfer", "give", "add", "return", "writeoff", "key", "movein", "moveout"].includes(action)) bad("action must be take, transfer, give, add, return, write_off, key, move_in, move_out or undo.");
  const { items, places, emps, vehicles, homes } = await load(q);
  const employee = () => (!f.employee || /^(me|myself|i|sender)$/i.test(f.employee) ? who : pick(emps, f.employee, "employee"));
  const place = (t) => pick(places, t, "warehouse", (p) => p.branch);
  const cond = CONDS.find((c) => c.toLowerCase() === f.condition.toLowerCase());
  const serials = f.serials.split(",").map((s) => s.trim()).filter(Boolean);

  if (action === "return") return giveBack();
  if (action === "movein" || action === "moveout") {
    const home = action === "movein" ? pick(homes, f.item || f.destination, "accommodation") : null;
    const done = await moveHome(q, employee().id, home?.id, actor);
    return { ok: true, message: `${done.duplicate ? "Already recorded" : "Recorded"}: ${done.title}.` };
  }
  if (action === "key") {
    const v = pick(vehicles, f.item, "vehicle", (x) => x.plate), lost = /lost|stolen|missing/i.test(f.outcome);
    if (!lost && !f.employee && !f.to_warehouse) bad(`Who has the key of ${v.name} now, or which warehouse is it in?`);
    const e = !lost && f.employee ? employee() : null, w = !lost && !e ? place(f.to_warehouse) : null;
    const { rows: keys } = await q.query("SELECT * FROM vehicle_keys WHERE vehicle_id=$1 ORDER BY pos", [v.id]);
    const own = keys.filter((k) => k.employee_id === who.id); // "I left the key in WH84" means the key the sender has.
    let k = keys.find((x) => x.label === "Main key");
    if (/spare/i.test(f.key)) {
      const spares = keys.filter((x) => x !== k), number = f.key.match(/\d+/)?.[0];
      if (!spares.length) bad(`${v.name} has no spare key recorded.`);
      k = spares.length === 1 ? spares[0] : spares.find((x) => number && x.label === (number === "1" ? "Spare key" : `Spare key ${number}`)) || bad(`Which spare key of ${v.name}? ${spares.map((x) => x.label).join(", ")}.`);
    } else if (!/main/i.test(f.key) && own.length === 1 && e?.id !== who.id) k = own[0];
    const done = await moveKey(q, k.id, { emp: e?.id, place: w?.id }, actor);
    return { ok: true, message: `${done.duplicate ? "Already recorded" : "Recorded"}: ${done.title}. Before: ${done.lines[0].from}.` };
  }

  const i = pick(items, f.item, "item");
  if (action === "take" && i.type !== "consumable") bad(`${i.name} is not used up. If an employee takes or keeps it, use action give. If it is going to another warehouse, use action transfer. If it is broken, lost or sold, use action write_off.`);
  const size = i.sizes.length ? i.sizes.find((s) => s.toLowerCase() === f.size.toLowerCase()) || bad(`Which size of ${i.name}? Sizes: ${i.sizes.join(", ")}.`) : "";
  const amount = () => Number(f.quantity || bad(`How many ${i.name}?`));
  let lines;
  if (action === "add") {
    let to = f.to_warehouse || f.from_warehouse ? place(f.to_warehouse || f.from_warehouse) : null;
    if (!to) {
      const kept = [];
      for (const p of places) if (p.branch === MAIN && (await hasItem(q, i, p))) kept.push(p);
      to = kept.length === 1 ? kept[0] : bad(`Which warehouse should ${i.name} go in? ${kept.length ? `It is kept in ${kept.map((p) => p.name).join(", ")}.` : "It is not in stock now."}`);
    }
    if (i.serial && !serials.length) bad(`${i.name} is tracked by serial number. What are the serial numbers?`);
    if (i.serial && f.quantity && Number(f.quantity) !== serials.length) bad(`You said ${f.quantity} but gave ${serials.length} serial number(s).`);
    lines = [{ item: i.id, size, place: to.id, qty: i.serial ? undefined : amount(), sns: serials, cond }];
  } else {
    if (action === "take" && i.type === "consumable" && !f.destination) bad(`Where is the ${i.name} going? For example a client move or a warehouse.`);
    const from = f.from_warehouse ? place(f.from_warehouse) : null;
    lines = i.serial ? await choosePieces(q, i, from, serials, f.quantity, places) : [{ item: i.id, size, cond, qty: amount(), place: (from || (await whereFrom(q, i, size, amount(), places))).id }];
    if (action === "give") for (const l of lines) l.cond = cond || l.cond;
  }
  const to = action === "transfer" ? pick(places, f.to_warehouse || f.destination, "warehouse", (p) => p.branch) : null;
  const e = action === "give" ? employee() : null;
  const out = OFF.find((x) => x.toLowerCase() === f.outcome.toLowerCase()) || (/damag|broken/i.test(f.outcome) ? "Broken" : /lost|stolen|missing/i.test(f.outcome) ? "Lost" : "");
  if (action === "writeoff" && !out) bad(`What happened to the ${i.name}? Broken, lost or sold.`);
  const done = await record(q, { type: action === "writeoff" ? "off" : action, out, to: action === "take" || action === "add" ? f.destination : "", dest: to?.id, emp: e?.id, reason: f.reason || (action === "give" ? f.destination : ""), lines }, actor);
  return reply(q, done, places);

  async function giveBack() {
    const e = employee();
    let held = await holding(q, "c.employee_id=$1", [e.id]);
    if (!held.length) bad(`${e.name} has nothing recorded.`);
    const list = held.map((c) => `${c.qty} x ${label(c)}`).join("; ");
    if (serials.length) {
      held = held.filter((c) => serials.some((s) => tight(s) === tight(c.sn)));
      if (held.length !== serials.length) bad(`${e.name} does not have ${serials.join(", ")}. ${e.name} has: ${list}.`);
    } else {
      const names = [...new Map(held.map((c) => [c.item_id, { id: c.item_id, name: c.name }])).values()];
      const it = pick(names, f.item, "item");
      held = held.filter((c) => c.item_id === it.id && (!f.size || c.size.toLowerCase() === f.size.toLowerCase()));
      if (!held.length) bad(`${e.name} does not have ${it.name} in size ${f.size}. ${e.name} has: ${list}.`);
      if (new Set(held.map((c) => c.size)).size > 1) bad(`Which size of ${it.name}? ${e.name} has: ${list}.`);
      if (held[0].sn && held.length > 1) bad(`Which serial number of ${it.name}? ${held.map((c) => c.sn).join(", ")}.`);
    }
    const total = held.reduce((a, c) => a + c.qty, 0);
    if (!f.quantity && !serials.length && total > 1) bad(`How many? ${e.name} has ${total} x ${label(held[0])}.`);
    let left = serials.length || !f.quantity ? total : Number(f.quantity);
    if (!Number.isInteger(left) || left < 1) bad("The quantity must be a whole number of 1 or more.");
    if (left > total) bad(`${e.name} has ${total} of ${label(held[0])}, not ${left}.`);
    const out = /damag|broken/i.test(f.outcome) ? "damaged" : /lost|stolen|missing/i.test(f.outcome) ? "lost" : "stock";
    let to;
    if (out === "stock") {
      const named = f.to_warehouse || f.from_warehouse;
      if (named) to = place(named);
      else {
        const kept = [];
        for (const p of places) if (p.branch === MAIN && (await hasItem(q, { id: held[0].item_id }, p))) kept.push(p);
        to = kept.length === 1 ? kept[0] : bad(`Which warehouse is it going back to? ${places.filter((p) => p.branch === MAIN).map((p) => p.name).join(", ")}.`);
      }
    }
    const back = [];
    for (const c of held) if (left > 0) { const n = Math.min(left, c.qty); back.push({ cust: c.id, qty: n, place: to?.id, cond }); left -= n; }
    return reply(q, await record(q, { type: "ret", out, reason: f.reason, lines: back }, actor), places);
  }
}

const hasItem = async (q, i, p) => (await q.query("SELECT 1 FROM stock WHERE item_id=$1 AND warehouse_id=$2 AND qty>0 UNION ALL SELECT 1 FROM pieces WHERE item_id=$1 AND warehouse_id=$2 LIMIT 1", [i.id, p.id])).rows.length > 0;

// No warehouse named: use it when there is only one choice, otherwise ask.
async function whereFrom(q, i, size, n, places) {
  const has = [];
  for (const p of places) { const c = await countAt(q, i.id, size, p.id); if (c) has.push({ ...p, c }); }
  const name = label({ name: i.name, size });
  if (!has.length) bad(`${name} is out of stock.`);
  if (has.length === 1) return has[0];
  return bad(`Which warehouse is the ${name} from? ${has.map((p) => `${p.name} has ${p.c}`).join(", ")}.`);
}
async function choosePieces(q, i, from, serials, quantity, places) {
  const nameOf = (id) => places.find((p) => p.id === id)?.name;
  const { rows } = await q.query("SELECT * FROM pieces WHERE item_id=$1 ORDER BY sn", [i.id]);
  const here = rows.filter((p) => !from || p.warehouse_id === from.id);
  if (!here.length) bad(`${i.name} is out of stock${from ? ` in ${from.name}` : ""}.`);
  const list = here.slice(0, 20).map((p) => `${p.sn} in ${nameOf(p.warehouse_id)}`).join("; ");
  if (!serials.length) return here.length === 1 && Number(quantity || 1) === 1 ? [{ item: i.id, sn: here[0].sn, cond: here[0].cond }] : bad(`Which serial number of ${i.name}? In stock: ${list}.`);
  if (quantity && Number(quantity) !== serials.length) bad(`You said ${quantity} but gave ${serials.length} serial number(s).`);
  return serials.map((s) => {
    const hit = here.filter((p) => tight(p.sn) === tight(s) || (tight(s).length >= 3 && tight(p.sn).endsWith(tight(s))));
    if (hit.length !== 1) bad(`${s} is not in stock${from ? ` in ${from.name}` : ""}. In stock: ${list}.`);
    return { item: i.id, sn: hit[0].sn, cond: hit[0].cond };
  });
}

async function reply(q, done, places) {
  const parts = [];
  for (const l of done.lines) {
    const p = places.find((x) => x.id === l.place);
    parts.push(`${l.qty} x ${label(l)}${p ? `. ${p.name} now has ${await countAt(q, l.item, l.size, l.place)}` : ""}`);
  }
  return { ok: true, message: `${done.duplicate ? "Already recorded" : "Recorded"}: ${done.title}. ${parts.join("; ")}.`, ...(done.alerts.length ? { low_stock: done.alerts } : {}) };
}

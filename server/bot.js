// The API that n8n calls. Every call says which phone the message came from,
// and the phone must belong to an active employee.
import express from "express";
import { sameText, sha } from "./auth.js";
import { MAIN } from "./db.js";
import { Bad, record, undo, lock, label, countAt, CONDS } from "./stock.js";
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
});
async function whereIs(q, items) {
  const ids = items.map((i) => i.id);
  const { rows: qty } = await q.query("SELECT s.item_id, s.size, s.qty, w.name AS place FROM stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.qty>0 AND s.item_id = ANY($1::text[]) ORDER BY w.pos, s.size", [ids]);
  const { rows: pcs } = await q.query("SELECT p.item_id, p.sn, p.cond, w.name AS place FROM pieces p JOIN warehouses w ON w.id=p.warehouse_id WHERE p.item_id = ANY($1::text[]) ORDER BY p.sn", [ids]);
  return items.map((i) => ({
    item: i.name, type: i.type, unit: i.unit, minimum: i.min,
    in_stock: i.serial
      ? pcs.filter((p) => p.item_id === i.id).map((p) => ({ serial: p.sn, warehouse: p.place, condition: p.cond }))
      : qty.filter((s) => s.item_id === i.id).map((s) => ({ ...(s.size ? { size: s.size } : {}), warehouse: s.place, quantity: s.qty })),
  }));
}
const holding = async (q, where, params) => (await q.query(`SELECT c.*, i.name, e.name AS emp_name FROM custody c JOIN items i ON i.id=c.item_id
  JOIN employees e ON e.id=c.employee_id WHERE ${where} ORDER BY c.since, c.id`, params)).rows;

async function context(db, who) {
  const { items, places, emps } = await load(db);
  return {
    ok: true, known: true, employee: who.name, main_store: MAIN,
    items: items.map((i) => ({ name: i.name, type: i.type, ...(i.sizes.length ? { sizes: i.sizes } : {}), ...(i.serial ? { has_serial_numbers: true } : {}) })),
    warehouses: places.map((p) => `${p.name} (${p.branch})`), employees: emps.map((e) => e.name),
    sender_is_holding: (await holding(db, "c.employee_id=$1", [who.id])).map((c) => `${c.qty} x ${label(c)}`),
  };
}

async function lookup(db, who, b) {
  const what = txt(b.what).toLowerCase(), search = txt(b.search), { items } = await load(db);
  const want = words(search), fits = (s) => { const h = words(s); return want.every((w) => h.includes(w)) || tight(s).includes(tight(search)); };
  if (what === "custody") {
    const own = !search || /^(me|my|mine|i|myself)$/i.test(search);
    const rows = (await holding(db, own ? "c.employee_id=$1" : "$1::text IS NOT NULL", [who.id])).filter((c) => own || fits(`${c.emp_name} ${c.name} ${c.sn}`));
    return { ok: true, results: rows.slice(0, 60).map((c) => ({ employee: c.emp_name, item: label(c), quantity: c.qty, condition: c.cond, since: c.since })) };
  }
  if (what === "movements") {
    const { rows } = await db.query(`SELECT m.at, i.name, m.size, m.sn, w.name AS warehouse, m.change, m.what, m.by_name FROM movements m JOIN items i ON i.id=m.item_id
      LEFT JOIN warehouses w ON w.id=m.warehouse_id ORDER BY m.id DESC LIMIT 500`);
    return { ok: true, results: rows.filter((m) => !search || fits(`${label(m)} ${m.what} ${m.by_name} ${m.warehouse || ""}`)).slice(0, 15)
      .map((m) => ({ when: m.at, item: label(m), change: m.change, warehouse: m.warehouse, what: m.what, by: m.by_name })) };
  }
  if (what !== "stock") bad("what must be stock, custody or movements.");
  let found = items.filter((i) => !search || fits(i.name));
  let rows = await whereIs(db, found.length ? found : items);
  if (search && !found.length) { // Perhaps a warehouse name.
    rows = rows.map((x) => ({ ...x, in_stock: x.in_stock.filter((s) => fits(s.warehouse)) })).filter((x) => x.in_stock.length);
  }
  return rows.length ? { ok: true, results: rows } : { ok: false, message: `Nothing found for "${search}". Items: ${items.map((i) => i.name).join("; ")}.` };
}

async function act(q, who, b) {
  const action = txt(b.action).toLowerCase().replace(/[^a-z]/g, "");
  const f = Object.fromEntries(["item", "quantity", "size", "serials", "from_warehouse", "to_warehouse", "destination", "employee", "reason", "condition", "outcome"].map((k) => [k, txt(b[k])]));
  if (Number(f.quantity) === 0) f.quantity = ""; // The assistant sends 0 when no number was given.
  const actor = { employeeId: who.id, name: who.name, source: "whatsapp" };
  actor.messageId = txt(b.message_id);
  // The same action from the same message counts once, even if n8n or WhatsApp sends it twice.
  if (txt(b.message_id)) actor.key = sha([b.message_id, action, f.item, f.quantity, f.size, f.serials, f.from_warehouse, f.to_warehouse, f.employee].join("|").toLowerCase());

  if (action === "undo") { // Reverses everything the sender's last message recorded.
    await lock(q);
    if (actor.key && (await q.query("SELECT 1 FROM requests WHERE message_key=$1", [actor.key])).rows.length) return { ok: true, message: "Already undone." };
    const { rows } = await q.query(`SELECT id, message_id FROM requests WHERE by_employee=$1 AND type<>'undo' AND NOT undone AND at > now() - interval '24 hours' ORDER BY seq DESC`, [who.id]);
    if (!rows.length) bad("You have nothing from the last 24 hours to undo.");
    const group = rows[0].message_id ? rows.filter((r) => r.message_id === rows[0].message_id) : [rows[0]];
    const done = [], alerts = [];
    for (const [n, r] of group.entries()) {
      const u = await undo(q, r.id, { ...actor, key: actor.key && (n ? `${actor.key}:${n}` : actor.key) });
      done.push(`${u.title}, ${u.lines.map((l) => `${l.qty} x ${label(l)}`).join(", ")}`);
      alerts.push(...u.alerts);
    }
    return { ok: true, message: `Done. ${done.join("; ")}.`, ...(alerts.length ? { low_stock: alerts } : {}) };
  }
  if (!["take", "transfer", "give", "add", "return"].includes(action)) bad("action must be take, transfer, give, add, return or undo.");
  const { items, places, emps } = await load(q);
  const employee = () => (!f.employee || /^(me|myself|i|sender)$/i.test(f.employee) ? who : pick(emps, f.employee, "employee"));
  const place = (t) => pick(places, t, "warehouse", (p) => p.branch);
  const cond = CONDS.find((c) => c.toLowerCase() === f.condition.toLowerCase());
  const serials = f.serials.split(",").map((s) => s.trim()).filter(Boolean);

  if (action === "return") return giveBack();

  const i = pick(items, f.item, "item");
  if (action === "take" && i.type === "asset") bad(`${i.name} is an asset. If an employee is keeping it, use action give. If it is going to another warehouse, use action transfer.`);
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
  const done = await record(q, { type: action, to: action === "take" || action === "add" ? f.destination : "", dest: to?.id, emp: e?.id, reason: f.reason, lines }, actor);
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

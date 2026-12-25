// All stock rules live here. The website and WhatsApp both go through record().
import { MAIN, newId } from "./db.js";
import { putBack } from "./team.js";

export class Bad extends Error {} // A problem to show to the person, in plain words.
const bad = (text) => { throw new Bad(text); };
export const CONDS = ["New", "Used, good", "Has a problem"];
export const OFF = ["Broken", "Lost", "Sold"];
const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);
export const label = (l) => `${l.name}${l.size ? `, size ${l.size}` : ""}${l.sn ? ` (${l.sn})` : l.sns?.length ? ` (${l.sns.join(", ")})` : ""}`;

export const lock = (q) => q.query("SELECT pg_advisory_xact_lock(7002)"); // One stock change at a time.
export const one = async (q, sql, params) => (await q.query(sql, params)).rows[0];

async function getItem(q, id) {
  return (await one(q, "SELECT * FROM items WHERE id=$1", [clean(id)])) || bad("Select an item.");
}
async function getPlace(q, id, what = "Select a warehouse.") {
  return (await one(q, "SELECT * FROM warehouses WHERE id=$1", [clean(id)])) || bad(what);
}
export async function mainTotal(q, itemId) {
  const r = await one(q, `SELECT
    (SELECT coalesce(sum(s.qty),0) FROM stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.item_id=$1 AND w.branch=$2)::int +
    (SELECT count(*) FROM pieces p JOIN warehouses w ON w.id=p.warehouse_id WHERE p.item_id=$1 AND w.branch=$2)::int AS n`, [itemId, MAIN]);
  return r.n;
}
export async function countAt(q, itemId, size, placeId) {
  const r = await one(q, `SELECT
    (SELECT coalesce(sum(qty),0) FROM stock WHERE item_id=$1 AND size=$2 AND warehouse_id=$3)::int +
    (SELECT count(*) FROM pieces WHERE item_id=$1 AND warehouse_id=$3)::int AS n`, [itemId, size || "", placeId]);
  return r.n;
}
const putQty = (q, l, place, n) =>
  q.query(`INSERT INTO stock (item_id,size,warehouse_id,qty) VALUES ($1,$2,$3,$4)
    ON CONFLICT (item_id,size,warehouse_id) DO UPDATE SET qty = stock.qty + excluded.qty`, [l.item, l.size, place, n]);
async function takeQty(q, l, place, n) {
  const { rows } = await q.query(
    "UPDATE stock SET qty=qty-$4 WHERE item_id=$1 AND size=$2 AND warehouse_id=$3 AND qty>=$4 RETURNING qty", [l.item, l.size, place, n]);
  if (!rows.length) {
    const p = await getPlace(q, place);
    bad(`${p.name} has ${await countAt(q, l.item, l.size, place)} of ${label({ ...l, sn: "" })}, and this needs ${n}.`);
  }
}
async function addPieces(q, itemId, sns, place, cond) {
  for (const sn of sns) {
    const used = (await one(q, "SELECT 1 FROM pieces WHERE lower(sn)=lower($1)", [sn])) || (await one(q, "SELECT 1 FROM custody WHERE lower(sn)=lower($1)", [sn]));
    if (used) bad(`${sn} is already recorded.`);
    await q.query("INSERT INTO pieces (sn,item_id,warehouse_id,cond) VALUES ($1,$2,$3,$4)", [sn, itemId, place, cond]);
  }
}
function whole(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1000000) bad(`Write a whole number of 1 or more for ${name}.`);
  return n;
}

/**
 * Record one request and update stock straight away.
 * input: { type: take|off|transfer|give|add|ret, to, dest, emp, reason, out, lines: [...] }
 * actor: { userId?, employeeId?, name, source: "web"|"whatsapp", key?, messageId? }
 * key makes a repeated call count once; messageId groups the changes from one WhatsApp message.
 */
export async function record(q, input, actor) {
  await lock(q);
  const again = await alreadyDone(q, actor);
  if (again) return again;
  const { type } = input;
  if (!["take", "off", "transfer", "give", "add", "ret"].includes(type)) bad("Choose what kind of movement this is.");
  const r = { id: newId(), type, reason: clean(input.reason, 500), dest: null, emp: null, lines: [] };
  if (!Array.isArray(input.lines) || !input.lines.length) bad("Add at least one item.");
  if (input.lines.length > 100) bad("One movement can have up to 100 items.");

  if (type === "take") {
    const to = clean(input.to) || bad("Write where it is going.");
    r.title = `Take out: ${to}`;
  } else if (type === "off") {
    r.title = `Written off: ${OFF.find((x) => x === input.out) || bad("Select what happened: broken, lost or sold.")}`;
  } else if (type === "transfer") {
    const dest = await getPlace(q, input.dest, "Select where to send it.");
    r.dest = dest.id; r.destMain = dest.branch === MAIN; r.title = `Transfer to ${dest.name}`;
  } else if (type === "give") {
    const e = (await one(q, "SELECT * FROM employees WHERE id=$1 AND active", [clean(input.emp)])) || bad("Select the employee.");
    r.emp = e.id; r.title = `Give to ${e.name}`;
  } else if (type === "add") {
    r.title = `Add stock${clean(input.to) ? ` from ${clean(input.to)}` : ""}`;
  } else {
    if (!["stock", "damaged", "lost"].includes(input.out)) bad("Select what happened.");
    r.out = input.out;
  }
  if (actor.source === "web" && ["take", "transfer", "give"].includes(type) && !r.reason) bad("Write the reason.");

  // Check every line and complete it from the database.
  const seen = new Set();
  for (const raw of input.lines) {
    if (type === "ret") {
      const c = (await one(q, "SELECT c.*, i.name, i.serial, e.name AS emp_name FROM custody c JOIN items i ON i.id=c.item_id JOIN employees e ON e.id=c.employee_id WHERE c.id=$1", [clean(raw.cust)])) || bad("This item was already returned.");
      if (r.emp && r.emp !== c.employee_id) bad("Return items from one employee at a time.");
      if (seen.has(c.id)) bad("The same item is listed twice.");
      seen.add(c.id);
      const qty = raw.qty === undefined ? c.qty : whole(raw.qty, c.name);
      if (qty > c.qty) bad(`${c.emp_name} has ${c.qty} of ${label(c)}, not ${qty}.`);
      r.emp = c.employee_id;
      r.title = `Return from ${c.emp_name}${r.out === "stock" ? "" : `: ${r.out}`}`;
      const l = { item: c.item_id, name: c.name, serial: c.serial, size: c.size, sn: c.sn, qty, cust: c.id, was: c.cond, since: c.since, giveReq: c.request_id };
      if (r.out === "stock") {
        l.place = (await getPlace(q, raw.place)).id;
        l.cond = CONDS.includes(raw.cond) ? raw.cond : "Used, good";
      }
      r.lines.push(l);
      continue;
    }
    const i = await getItem(q, raw.item);
    if (!i.active) bad(`${i.name} is not in use any more.`);
    if (type === "take" && i.type !== "consumable") bad(`${i.name} is not used up, so record who has it (give to employee) or which warehouse it goes to (transfer).`);
    if (type === "give" && i.type === "consumable") bad(`${i.name} is a consumable, so use Take out.`);
    const l = { item: i.id, name: i.name, serial: i.serial, size: clean(raw.size), sn: "", cond: CONDS.includes(raw.cond) ? raw.cond : "New" };
    if (i.sizes.length ? !i.sizes.includes(l.size) : l.size) bad(i.sizes.length ? `Select a size for ${i.name}: ${i.sizes.join(", ")}.` : `${i.name} has no sizes.`);
    if (i.serial && type !== "add") {
      const p = await one(q, "SELECT * FROM pieces WHERE item_id=$1 AND lower(sn)=lower($2)", [i.id, clean(raw.sn)]);
      if (!p) bad(raw.sn ? `${clean(raw.sn)} is not in stock.` : `Select a serial number for ${i.name}.`);
      if (seen.has(p.sn)) bad(`${p.sn} is listed twice.`);
      seen.add(p.sn);
      Object.assign(l, { sn: p.sn, place: p.warehouse_id, qty: 1, was: p.cond });
      if (type !== "give") l.cond = p.cond;
    } else {
      l.place = (await getPlace(q, raw.place, `Select a warehouse for ${i.name}.`)).id;
      if (i.serial) {
        l.sns = (Array.isArray(raw.sns) ? raw.sns : String(raw.sns || "").split(",")).map((s) => clean(s, 80)).filter(Boolean);
        if (!l.sns.length) bad(`Write the serial numbers for ${i.name}.`);
        const twice = l.sns.find((s) => { const k = s.toLowerCase(), d = seen.has(k); seen.add(k); return d; });
        if (twice) bad(`${twice} is listed twice.`);
        l.qty = l.sns.length;
      } else l.qty = whole(raw.qty, i.name);
    }
    if (type === "transfer") {
      if (l.place === r.dest) bad(`${i.name} is already in ${r.title.replace("Transfer to ", "")}.`);
      // As in the prototype: consumables sent to another branch count as used there.
      l.arrives = i.type !== "consumable" || r.destMain;
    }
    r.lines.push(l);
  }

  const before = await totals(q, r.lines);
  await saveRequest(q, r, actor);
  for (const l of r.lines) {
    if (["take", "off", "transfer", "give"].includes(type)) {
      if (l.serial) {
        if (type === "transfer") await q.query("UPDATE pieces SET warehouse_id=$2 WHERE sn=$1", [l.sn, r.dest]);
        else await q.query("DELETE FROM pieces WHERE sn=$1", [l.sn]);
      } else await takeQty(q, l, l.place, l.qty);
      await log(q, r, actor, l, l.place, -l.qty);
      if (type === "transfer" && l.arrives) {
        if (!l.serial) await putQty(q, l, r.dest, l.qty);
        await log(q, r, actor, l, r.dest, l.qty);
      }
      if (type === "give")
        await q.query("INSERT INTO custody (id,employee_id,item_id,size,sn,qty,cond,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [newId(), r.emp, l.item, l.size, l.sn, l.qty, l.cond, r.id]);
    } else if (type === "add") {
      if (l.serial) await addPieces(q, l.item, l.sns, l.place, l.cond);
      else await putQty(q, l, l.place, l.qty);
      await log(q, r, actor, l, l.place, l.qty);
    } else {
      const all = await q.query("DELETE FROM custody WHERE id=$1 AND qty=$2 RETURNING id", [l.cust, l.qty]);
      if (!all.rows.length) await q.query("UPDATE custody SET qty=qty-$2 WHERE id=$1", [l.cust, l.qty]);
      if (r.out === "stock") {
        if (l.serial) await addPieces(q, l.item, [l.sn], l.place, l.cond);
        else await putQty(q, l, l.place, l.qty);
        await log(q, r, actor, l, l.place, l.qty);
      } else await log(q, r, actor, l, null, 0);
    }
  }
  return { id: r.id, title: r.title, lines: r.lines, alerts: await lowAlerts(q, before) };
}

export async function alreadyDone(q, actor) {
  if (!actor.key) return null;
  const r = await one(q, "SELECT * FROM requests WHERE message_key=$1", [actor.key]);
  return r ? { id: r.id, title: r.title, lines: r.lines, alerts: [], duplicate: true } : null;
}
export const saveRequest = (q, r, a) =>
  q.query(`INSERT INTO requests (id,type,title,reason,dest_id,employee_id,lines,source,by_user,by_employee,by_name,message_key,message_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [r.id, r.type, r.title, r.reason, r.dest, r.emp, JSON.stringify(r.lines), a.source, a.userId || null, a.employeeId || null, a.name, a.key || null, a.messageId || null]);
const log = (q, r, a, l, place, change) =>
  q.query("INSERT INTO movements (item_id,size,sn,warehouse_id,change,what,by_name,source,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [l.item, l.size, l.sn || (l.sns || []).join(", "), place, change, r.title + (r.reason ? `, ${r.reason}` : ""), a.name, a.source, r.id]);
async function totals(q, lines) {
  const m = new Map();
  for (const l of lines) m.set(l.item, await mainTotal(q, l.item));
  return m;
}
async function lowAlerts(q, before) {
  const out = [];
  for (const [id, was] of before) {
    const i = await getItem(q, id), now = await mainTotal(q, id);
    if (i.min !== null && was > i.min && now <= i.min) {
      const text = `${i.name} is low: ${now} left in ${MAIN}, minimum ${i.min}.`;
      await q.query("INSERT INTO alerts (text) VALUES ($1)", [text]);
      out.push(text);
    }
  }
  return out;
}

/** Reverse a request. History keeps both the request and the undo. */
export async function undo(q, requestId, actor) {
  await lock(q);
  const again = await alreadyDone(q, actor);
  if (again) return again;
  const old = (await one(q, "SELECT * FROM requests WHERE id=$1", [clean(requestId)])) || bad("This movement was not found.");
  if (old.type === "undo") bad("An undo cannot be undone. Record a new movement instead.");
  if (old.undone) bad("This movement was already undone.");
  const r = { id: newId(), type: "undo", title: `Undo: ${old.title}`, reason: "", dest: old.dest_id, emp: old.employee_id, lines: old.lines };
  if (old.type === "key" || old.type === "stay") {
    await saveRequest(q, r, actor);
    await q.query("UPDATE requests SET undone=true WHERE id=$1", [old.id]);
    for (const l of r.lines) await putBack(q, old.type, l);
    return { id: r.id, title: r.title, lines: r.lines, alerts: [] };
  }
  const before = await totals(q, r.lines);
  await saveRequest(q, r, actor);
  await q.query("UPDATE requests SET undone=true WHERE id=$1", [old.id]);
  const removePieces = async (sns, place) => {
    for (const sn of sns) {
      const { rows } = await q.query("DELETE FROM pieces WHERE sn=$1 AND warehouse_id=$2 RETURNING sn", [sn, place]);
      if (!rows.length) bad(`${sn} has moved since then, so this cannot be undone.`);
    }
  };
  for (const l of r.lines) {
    if (old.type === "transfer") {
      if (l.serial) {
        const { rows } = await q.query("UPDATE pieces SET warehouse_id=$3 WHERE sn=$1 AND warehouse_id=$2 RETURNING sn", [l.sn, old.dest_id, l.place]);
        if (!rows.length) bad(`${l.sn} has moved since then, so this cannot be undone.`);
      } else {
        if (l.arrives) await takeQty(q, l, old.dest_id, l.qty);
        await putQty(q, l, l.place, l.qty);
      }
      if (l.arrives) await log(q, r, actor, l, old.dest_id, -l.qty);
      await log(q, r, actor, l, l.place, l.qty);
    } else if (old.type === "add") {
      if (l.serial) await removePieces(l.sns, l.place);
      else await takeQty(q, l, l.place, l.qty);
      await log(q, r, actor, l, l.place, -l.qty);
    } else if (old.type === "ret") {
      if (l.place) {
        if (l.serial) await removePieces([l.sn], l.place);
        else await takeQty(q, l, l.place, l.qty);
      }
      await q.query(`INSERT INTO custody (id,employee_id,item_id,size,sn,qty,cond,since,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (id) DO UPDATE SET qty = custody.qty + excluded.qty`,
      [l.cust, old.employee_id, l.item, l.size, l.sn, l.qty, l.was, l.since, l.giveReq]);
      await log(q, r, actor, l, l.place || null, l.place ? -l.qty : 0);
    } else {
      if (old.type === "give") {
        const { rows } = await q.query(
          `DELETE FROM custody WHERE id = (SELECT id FROM custody WHERE request_id=$1 AND item_id=$2 AND size=$3 AND sn=$4 AND qty=$5 LIMIT 1) RETURNING id`,
          [old.id, l.item, l.size, l.sn, l.qty]);
        if (!rows.length) bad(`${label(l)} was already returned, so this cannot be undone.`);
      }
      if (l.serial) await addPieces(q, l.item, [l.sn], l.place, l.was);
      else await putQty(q, l, l.place, l.qty);
      await log(q, r, actor, l, l.place, l.qty);
    }
  }
  return { id: r.id, title: r.title, lines: r.lines, alerts: await lowAlerts(q, before) };
}

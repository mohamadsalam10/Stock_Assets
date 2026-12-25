// Vehicles and accommodation. They are not stock: we only record who has each key and who lives where.
import { Bad, lock, one, alreadyDone, saveRequest } from "./stock.js";
import { newId } from "./db.js";
const bad = (m) => { throw new Bad(m); };

/** A key goes to an employee, to a warehouse, or is lost (neither). */
export async function moveKey(q, keyId, { emp, place }, actor) {
  await lock(q);
  const again = await alreadyDone(q, actor);
  if (again) return again;
  const k = (await one(q, `SELECT k.*, v.name AS vehicle, e.name AS emp_name, w.name AS place_name FROM vehicle_keys k JOIN vehicles v ON v.id=k.vehicle_id
    LEFT JOIN employees e ON e.id=k.employee_id LEFT JOIN warehouses w ON w.id=k.warehouse_id WHERE k.id=$1 AND v.active`, [String(keyId ?? "")])) || bad("Select a key.");
  const e = emp ? (await one(q, "SELECT * FROM employees WHERE id=$1 AND active", [String(emp)])) || bad("Select the employee.") : null;
  const w = place ? (await one(q, "SELECT * FROM warehouses WHERE id=$1", [String(place)])) || bad("Select the warehouse.") : null;
  if (e && w) bad("A key is with an employee or in a warehouse, not both.");
  const name = `${k.vehicle}, ${k.label.toLowerCase()}`, to = e?.name || w?.name || "Lost";
  if ((k.employee_id || null) === (e?.id || null) && (k.warehouse_id || null) === (w?.id || null) && (e || w || k.lost)) bad(`${name} is already recorded: ${to}.`);
  const line = { name, qty: 1, key: k.id, from: k.emp_name || k.place_name || (k.lost ? "Lost" : "Not recorded"), to,
    was: { emp: k.employee_id, place: k.warehouse_id, lost: k.lost, since: k.since }, now: { emp: e?.id || null, place: w?.id || null } };
  const r = { id: newId(), type: "key", title: `Key: ${name} to ${to}`, reason: "", dest: w?.id || null, emp: e?.id || null, lines: [line] };
  await saveRequest(q, r, actor);
  await q.query("UPDATE vehicle_keys SET employee_id=$2, warehouse_id=$3, lost=$4, since=now() WHERE id=$1", [k.id, line.now.emp, line.now.place, !e && !w]);
  return { id: r.id, title: r.title, lines: r.lines, alerts: [] };
}

/** An employee lives in one accommodation at a time. homeId empty means they move out. */
export async function moveHome(q, empId, homeId, actor) {
  await lock(q);
  const again = await alreadyDone(q, actor);
  if (again) return again;
  const e = (await one(q, "SELECT * FROM employees WHERE id=$1 AND active", [String(empId ?? "")])) || bad("Select the employee.");
  const old = await one(q, "SELECT s.*, h.name FROM stays s JOIN homes h ON h.id=s.home_id WHERE s.employee_id=$1", [e.id]);
  const h = homeId ? (await one(q, "SELECT * FROM homes WHERE id=$1 AND active", [String(homeId)])) || bad("Select the accommodation.") : null;
  if (!h && !old) bad(`${e.name} is not in any accommodation.`);
  if (h && old?.home_id === h.id) bad(`${e.name} is already in ${h.name}.`);
  if (h && h.beds !== null) {
    const { n } = await one(q, "SELECT count(*)::int AS n FROM stays WHERE home_id=$1", [h.id]);
    if (n >= h.beds) bad(`${h.name} is full: ${n} of ${h.beds} beds are taken.`);
  }
  const line = { name: e.name, qty: 1, stay: e.id, from: old?.name || "No accommodation", to: h?.name || "Moved out", was: old ? { home: old.home_id, since: old.since } : null, now: h?.id || null };
  const r = { id: newId(), type: "stay", title: `Accommodation: ${e.name} ${h ? `to ${h.name}` : `moved out of ${old.name}`}`, reason: "", dest: null, emp: e.id, lines: [line] };
  await saveRequest(q, r, actor);
  await setHome(q, e.id, h?.id, new Date());
  return { id: r.id, title: r.title, lines: r.lines, alerts: [] };
}
async function setHome(q, emp, home, since) {
  await q.query("DELETE FROM stays WHERE employee_id=$1", [emp]);
  if (home) await q.query("INSERT INTO stays (employee_id,home_id,since) VALUES ($1,$2,$3)", [emp, home, since]);
}

/** Puts a key or a resident back, if nothing changed since. Used by undo. */
export async function putBack(q, type, l) {
  if (type === "key") {
    const { rows } = await q.query(`UPDATE vehicle_keys SET employee_id=$2, warehouse_id=$3, lost=$4, since=$5
      WHERE id=$1 AND employee_id IS NOT DISTINCT FROM $6 AND warehouse_id IS NOT DISTINCT FROM $7 RETURNING id`, [l.key, l.was.emp, l.was.place, l.was.lost, l.was.since, l.now.emp, l.now.place]);
    if (!rows.length) bad(`${l.name} has changed since then, so this cannot be undone.`);
    return;
  }
  const s = await one(q, "SELECT home_id FROM stays WHERE employee_id=$1", [l.stay]);
  if ((s?.home_id || null) !== l.now) bad(`${l.name} has moved again since then, so this cannot be undone.`);
  await setHome(q, l.stay, l.was?.home, l.was?.since);
}

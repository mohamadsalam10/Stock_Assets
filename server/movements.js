// The movement list: one row for each item, key or person that moved, with where from and where to.
import { label } from "./stock.js";
const KINDS = { add: "Add stock", take: "Take out: ", off: "Written off: ", transfer: "Transfer to ", give: "Give to ", ret: "Return from ", key: "Key: ", stay: "Accommodation: " };
const FILTERS = { take: ["take", "off"] }; // "Removed" shows both.

/** user: { id, perms }. Without the "See all movements" permission people get only their own. */
export async function movements(db, user, search = "", kind = "", limit = 300) {
  const types = KINDS[kind] ? FILTERS[kind] || [kind] : [];
  const { rows } = await db.query(`SELECT r.id AS req, r.type, r.title, r.reason, r.undone, r.at, r.source, r.by_name AS by, r.by_user=$1 AS mine, r.lines AS all_lines,
      l.line, w.name AS place, d.name AS dest, e.name AS emp
    FROM requests r CROSS JOIN LATERAL jsonb_array_elements(r.lines) WITH ORDINALITY AS l(line, n)
    LEFT JOIN warehouses w ON w.id = l.line->>'place' LEFT JOIN warehouses d ON d.id = r.dest_id LEFT JOIN employees e ON e.id = r.employee_id
    WHERE ($2 OR r.by_user=$1) AND (cardinality($3::text[])=0 OR r.type = ANY($3::text[]) OR (r.type='undo' AND EXISTS (SELECT 1 FROM unnest($4::text[]) p WHERE strpos(r.title, 'Undo: ' || p) = 1)))
      AND ($5='' OR strpos(lower(concat_ws(' ', l.line->>'name', l.line->>'size', l.line->>'sn', l.line->>'sns', l.line->>'from', l.line->>'to', r.title, r.reason, r.by_name, w.name, d.name, e.name)), lower($5)) > 0)
    ORDER BY r.seq DESC, l.n LIMIT $6::int`, [user.id, user.perms.includes("moves"), types, types.map((t) => KINDS[t]), search, limit]);
  return rows.map(({ all_lines, line: l, place, dest, emp, title, ...m }) => {
    const first = title.replace(/^Undo: /, ""), was = Object.keys(KINDS).find((k) => first.startsWith(KINDS[k])), rest = first.slice(KINDS[was].length);
    const lost = rest.endsWith(": lost") ? "Lost" : "Damaged";
    let [from, to] = { add: [rest.replace(/^ from /, "") || "New stock", place], take: [place, rest], off: [place, rest], transfer: [place, dest], give: [place, emp], ret: [emp, place || lost], key: [l.from, l.to], stay: [l.from, l.to] }[was];
    if (m.type === "undo") [from, to] = [to, from];
    return { ...m, was, title, from, to, name: l.name, size: l.size, sn: l.sn, sns: l.sns, qty: l.qty, lines: all_lines.map((x) => (l.key || l.stay ? x.name : `${x.qty} × ${label(x)}`)).join(", ") };
  });
}

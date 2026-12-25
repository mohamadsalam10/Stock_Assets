// The website. The server keeps the data and checks every rule; this file shows it.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const PERMS = [["stock", "See stock"], ["request", "Record movements"], ["custody", "Employees, vehicles, accommodation"], ["moves", "See all movements"], ["setup", "Setup"]];
const TYPES = {
  add: ["Add stock", "New items that arrived"], take: ["Take out", "Consumables that get used up"], transfer: ["Move", "To another warehouse"],
  give: ["Give to employee", "They have it until they return it"], off: ["Broken, lost or sold", "Remove it from stock for good"],
};
const TYPE = { consumable: ["Consumable", "It gets used up, for example boxes, tape, markers or cleaning materials."], equipment: ["Equipment", "It stays in a warehouse and is used again and again, for example trolleys, pallet jacks, scaffolding or lights."], asset: ["Staff item", "It is kept in stock and given to employees, for example uniforms, shoes or tablets."] };
const CONDS = ["New", "Used, good", "Has a problem"];
const PAGES = [["stock", "Stock"], ["vehicles", "Vehicles"], ["homes", "Accommodation"], ["employees", "Employee list"], ["moves", "Movements"],
  ["locations", "Locations", "Setup"], ["items", "Items", "Setup"], ["users", "Users and permissions", "Setup"]];

let db = null, lastState = "", offline = false, busy = false;
const S = { page: "stock", menu: false, bell: false, note: null, form: null, dlg: null, d: null, q: "", kind: "", det: "", emp: "", moves: null, login: { email: "", password: "" } };

/* ---------- Talking to the server ---------- */
async function api(method, path, body) {
  let res;
  try {
    res = await fetch("/api" + path, { method, headers: { "x-app": "1", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  } catch { throw new Error("The server cannot be reached. Check your connection and try again."); }
  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  if (res.status === 401) { db = null; lastState = ""; }
  if (!res.ok) throw Object.assign(new Error(data.error || "The server is starting or not available. Try again in a minute."), { status: res.status });
  return { data, raw };
}
/** Loads the latest data. Returns true when something changed. */
async function load() {
  const { data, raw } = await api("GET", "/state");
  if (raw === lastState) return false;
  lastState = raw;
  db = data;
  for (const x of [...db.custody, ...db.keys, ...db.stays, ...db.moves, ...db.bell]) x.at = new Date(x.at ?? x.since);
  return true;
}
async function searchMoves() {
  const q = S.q, kind = S.kind;
  if (!q && !kind) { S.moves = null; return; }
  const { data } = await api("GET", "/movements?q=" + encodeURIComponent(q) + "&kind=" + kind);
  if (q === S.q && kind === S.kind) S.moves = data.map((m) => ({ ...m, at: new Date(m.at) }));
}

/* ---------- Reading the data ---------- */
const by = (t, id) => db[t].find((x) => x.id === id), nm = (t, id) => by(t, id)?.name ?? "";
const can = (p) => db.me.p.includes(p);
const canSee = (p) => (p === "moves" ? can("moves") || can("request") : ["employees", "vehicles", "homes"].includes(p) ? can("custody") || can("setup") : ["locations", "items", "users"].includes(p) ? can("setup") : can(p));
const locOf = (p) => by("locs", p), pn = (p) => nm("locs", p), isMain = (p) => locOf(p)?.branch === db.main, allP = () => db.locs.map((l) => l.id);
const have = (i, size, p) => by("items", i)?.serial
  ? db.pieces.filter((x) => x.item === i && x.place === p).length
  : Object.entries(db.qty).reduce((a, [k, n]) => { const [a1, a2, a3] = k.split("|"); return a + (a1 === i && (size === null || a2 === size) && a3 === p ? n : 0); }, 0);
const sum = (list, f) => list.reduce((a, x) => a + f(x), 0);
const inMain = (i) => sum(allP().filter(isMain), (p) => have(i, null, p)), inBr = (i) => sum(allP().filter((p) => !isMain(p)), (p) => have(i, null, p));
const held = (i) => sum(db.custody.filter((c) => c.item === i), (c) => c.qty);
const isLow = (i) => i.active && i.min !== null && inMain(i.id) <= i.min;
const keyAt = (k) => (k.emp ? nm("emps", k.emp) : k.place ? pn(k.place) : k.lost ? "Lost" : "Not recorded");
const homeOf = (e) => db.stays.find((s) => s.emp === e);
const free = (i) => db.pieces.filter((p) => p.item === i), staff = () => db.emps.filter((e) => e.active);
const day = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const when = (d) => {
  const y = new Date(); y.setDate(y.getDate() - 1);
  const h = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return (d.toDateString() === new Date().toDateString() ? "Today" : d.toDateString() === y.toDateString() ? "Yesterday" : day(d)) + ", " + h;
};
const itemText = (l) => `${l.name ?? nm("items", l.item)}${l.size ? `, size ${l.size}` : ""}${l.sn ? ` (${l.sn})` : l.sns?.length ? ` (${l.sns.join(", ")})` : ""}`;

/* ---------- Pieces of HTML ---------- */
const bdg = (t, c = "") => `<span class="bdg ${c}">${esc(t)}</span>`;
const btn = (t, a, g = "", c = "s k") => `<button type="button" class="btn ${c}" data-act="${a}" data-arg="${esc(g)}" ${busy ? "disabled" : ""}>${esc(t)}</button>`;
const sel = (m, list, v, first) => `<select class="in2" id="${m}" data-m="${m}">${first !== undefined ? `<option value="">${esc(first)}</option>` : ""}${list.map(([k, t]) => `<option value="${esc(k)}" ${k === v ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
const fld = (l, h, hint) => `<label class="f"><span>${esc(l)}</span>${h}${hint ? `<small class="mut">${esc(hint)}</small>` : ""}</label>`;
const inp = (m, v, x = "") => `<input class="in2" id="${m}" data-m="${m}" value="${esc(v)}" ${x}>`;
const seg = (a, list, v) => `<div class="seg">${list.map(([k, t]) => `<button type="button" class="${k === v ? "on" : ""}" aria-pressed="${k === v}" data-act="${a}" data-arg="${k}">${esc(t)}</button>`).join("")}</div>`;
const table = (hs, rows, empty) => rows.length
  ? `<div class="tw"><table><thead><tr>${hs.map((h) => `<th class="${h[0] === "#" ? "n" : h[0] === "*" ? "c" : ""}">${h.replace(/^[#*]/, "")}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`
  : `<div class="panel empty">${esc(empty)}</div>`;
const head = (t, l, b = "") => `<div class="head"><div><h1>${esc(t)}</h1><p class="lead">${esc(l)}</p></div>${b}</div>`;
const say = (t, x) => { S.note = { t, x }; };
const search = (ph) => inp("q", S.q, `data-live placeholder="${ph}" aria-label="${ph}"`);
const save = (t) => `<div class="bar">${btn(S.form.id ? "Save changes" : t, "save", "", "")}${btn("Cancel", "closeform", "", "s")}</div>`;
const via = (x) => (x.source === "whatsapp" ? " " + bdg("WhatsApp", "g") : "");

/* ---------- Pages ---------- */
const KIND = { add: ["Added", "g"], take: ["Removed", "d"], transfer: ["Moved", "b"], give: ["Given", "o"], ret: ["Returned", "g"], off: ["Written off", "d"], key: ["Key", "b"], stay: ["Accommodation", "b"] };
const V = {
  stock() {
    const q = S.q.toLowerCase(), rows = db.items.filter((i) => (i.active || inMain(i.id) + inBr(i.id)) && (!S.kind || (S.kind === "low" ? isLow(i) : i.type === S.kind)) && i.name.toLowerCase().includes(q));
    return head("Stock", "Everything we have in the warehouses, and where to find it.", can("request") ? btn("New movement", "newreq", "", "") : "") +
      `<div class="bar">${seg("kind", [["", "All"], ["consumable", "Consumables"], ["equipment", "Equipment"], ["asset", "Staff items"], ["low", `Low stock (${db.items.filter(isLow).length})`]], S.kind)}${search("Search an item")}</div>` +
      table(["Item", "Where", "#In stock", `#Minimum in ${esc(db.main)}`, "Status", ""], rows.map((i) => {
        const ps = allP().filter((p) => have(i.id, null, p)), o = S.det === i.id, more = i.type !== "consumable";
        return `<tr><td><b>${esc(i.name)}</b><br><span class="mut sm">${TYPE[i.type][0]}</span></td>
          <td><div class="places">${ps.map((p) => `<span>${esc(pn(p))}${ps.length > 1 ? `: <b>${have(i.id, null, p)}</b>` : ""}</span>`).join("") || '<span class="mut">None</span>'}</div></td>
          <td class="n"><b>${inMain(i.id) + inBr(i.id)}</b> ${esc(i.unit)}</td><td class="n mut">${i.min === null ? "Not set" : i.min}</td>
          <td>${isLow(i) ? bdg("Low stock", "o") : i.min === null ? "" : bdg("OK", "g")}</td><td><div class="acts">${more ? btn(o ? "Hide" : "Details", "det", i.id) : ""}</div></td></tr>
          ${o ? `<tr><td colspan="6">${detail(i)}</td></tr>` : ""}`;
      }), db.items.length ? "No items match." : "No items yet. Add them under Setup, Items.");
  },
  employees() {
    const e = S.emp && staff().find((x) => x.id === S.emp);
    if (e) return profile(e);
    const q = S.q.trim().toLowerCase(), f = S.form, setup = can("setup"), has = (x) => db.custody.filter((c) => c.emp === x.id);
    const keysOf = (x) => db.keys.filter((k) => k.emp === x.id).map((k) => nm("vehicles", k.vehicle) + (k.label === "Main key" ? "" : ` (${k.label.toLowerCase()})`)), home = (x) => nm("homes", homeOf(x.id)?.home), none = '<span class="mut">None</span>';
    const digits = q.replace(/\D/g, "").replace(/^0+/, "");
    const rows = staff().filter((x) => (x.name + " " + [...has(x).map((c) => c.sn + " " + nm("items", c.item)), ...keysOf(x), home(x)].join(" ")).toLowerCase().includes(q) || (digits.length > 2 && (x.phone || "").includes(digits)));
    return head("Employee list", "Open an employee to see everything they have from the company.", setup && !f ? btn("Add employee", "form", "employees|", "") : "") + (f ? employeeForm(f) : "") +
      `<div class="bar">${search("Search name, item, vehicle or home")}</div>` +
      table(["Employee", ...(setup ? ["WhatsApp number"] : []), "#Items", "Vehicle keys", "Accommodation", ""], rows.map((x) => `<tr class="link" data-act="emp" data-arg="${x.id}"><td><button type="button" class="name" data-act="emp" data-arg="${x.id}">${esc(x.name)}</button></td>
        ${setup ? `<td>${x.phone ? "+" + esc(x.phone) : '<span class="mut">No number, cannot use WhatsApp</span>'}</td>` : ""}<td class="n">${sum(has(x), (c) => c.qty) || none}</td><td>${esc(keysOf(x).join(", ")) || none}</td><td>${esc(home(x)) || none}</td><td class="n mut" aria-hidden="true">›</td></tr>`), S.q ? "Nobody matches." : "No employees yet.") +
      (setup ? `<p class="mut">An employee with a number can record any stock change by WhatsApp, with no approval. A number that is not in this list is refused.</p>` : "");
  },
  moves() {
    const rows = S.moves || db.moves, shown = new Set(), filtered = S.q || S.kind;
    return head("Movements", can("moves") ? "Everything added, removed, moved, given or returned, plus vehicle keys and accommodation. Newest first." : "Everything you added, removed, moved, or gave to an employee, newest first.", can("request") && !S.d ? btn("New movement", "newreq", "", "") : "") + (S.d ? form() : "") +
      `<div class="bar">${seg("kind", [["", "All"], ["add", "Added"], ["take", "Removed"], ["transfer", "Moved"], ["give", "Given"], ["ret", "Returned"], ["key", "Keys"], ["stay", "Accommodation"]], S.kind)}${search("Search item, person or place")}</div>` +
      `<div class="tight">${table(["When", "Type", "Item", "#Quantity", "From", "To", "Reason", "By", ""], rows.map((m) => {
        const first = !shown.has(m.req), undo = first && m.type !== "undo" && !m.undone && can("request") && (m.mine || can("moves"));
        shown.add(m.req);
        return `<tr class="${m.undone ? "undone" : ""}"><td class="when">${when(m.at)}</td><td>${m.type === "undo" ? bdg("Undo") : bdg(...KIND[m.was])}${m.undone ? `<br><span class="mut sm">Undone</span>` : ""}</td><td><b>${esc(itemText(m))}</b></td><td class="n">${["key", "stay"].includes(m.was) ? "" : `<b>${m.qty}</b>`}</td>
          <td>${esc(m.from)}</td><td>${esc(m.to)}</td><td>${esc(m.reason) || '<span class="mut">–</span>'}</td><td>${esc(m.by)}${via(m)}</td><td><div class="acts">${undo ? btn("Undo", "undo", m.req) : ""}</div></td></tr>`;
      }), filtered ? "No movements match." : "No movements yet.")}</div>` + (rows.length >= 300 ? `<p class="mut">Showing the newest 300. Search to find older ones.</p>` : "");
  },
  vehicles() {
    const f = S.form, setup = can("setup"), q = S.q.trim().toLowerCase();
    const rows = db.vehicles.map((v) => ({ v, keys: db.keys.filter((k) => k.vehicle === v.id) })).filter(({ v, keys }) => (v.name + " " + v.plate + " " + keys.map(keyAt).join(" ")).toLowerCase().includes(q));
    return head("Vehicles", "Who has the keys of each vehicle now.", setup && !f ? btn("Add vehicle", "form", "vehicles|", "") : "") +
      (f ? `<div class="panel"><h2>${f.id ? "Edit vehicle" : "New vehicle"}</h2><div class="grid">${fld("Name", inp("form.name", f.name), "For example Truck 3")}${fld("Plate number", inp("form.plate", f.plate))}${fld("Spare keys", inp("form.spares", f.spares, 'type="number" min="0" max="10"'), "How many, not counting the main key")}</div>${save("Add vehicle")}</div>` : "") +
      `<div class="bar">${search("Search vehicle, plate or person")}</div>` +
      table(["Vehicle", "Keys", ""], rows.map(({ v, keys }) => `<tr><td><b>${esc(v.name)}</b><br><span class="mut sm">${esc(v.plate)}</span></td>
        <td><div class="keys">${keys.map((k) => `<div><span class="mut">${esc(k.label)}</span><span>${k.emp ? `<b>${esc(keyAt(k))}</b>` : k.place ? esc(keyAt(k)) : k.lost ? bdg("Lost", "d") : bdg("Not recorded", "w")}${k.emp || k.place ? ` <span class="mut sm">since ${day(k.at)}</span>` : ""}</span>${canMove() ? btn("Hand over", "key", k.id) : ""}</div>`).join("")}</div></td>
        <td><div class="acts">${setup ? btn("Edit", "form", "vehicles|" + v.id) + btn("Remove", "del", "vehicles|" + v.id) : ""}</div></td></tr>`), db.vehicles.length ? "No vehicles match." : "No vehicles yet.");
  },
  homes() {
    const f = S.form, setup = can("setup"), q = S.q.trim().toLowerCase();
    const rows = db.homes.map((h) => ({ h, people: db.stays.filter((s) => s.home === h.id) })).filter(({ h, people }) => (h.name + " " + h.address + " " + people.map((s) => nm("emps", s.emp)).join(" ")).toLowerCase().includes(q));
    return head("Accommodation", "Who lives in each company accommodation now.", setup && !f ? btn("Add accommodation", "form", "homes|", "") : "") +
      (f ? `<div class="panel"><h2>${f.id ? "Edit accommodation" : "New accommodation"}</h2><div class="grid">${fld("Name", inp("form.name", f.name), "For example Al Quoz villa 2")}${fld("Address (optional)", inp("form.address", f.address))}${fld("Beds (optional)", inp("form.beds", f.beds ?? "", 'type="number" min="1"'), "Nobody can be added when it is full")}</div>${save("Add accommodation")}</div>` : "") +
      `<div class="bar">${search("Search accommodation or person")}</div>` +
      (rows.map(({ h, people }) => `<div class="panel"><div class="head"><div><h2>${esc(h.name)}</h2><p class="mut">${h.address ? esc(h.address) + " · " : ""}${people.length}${h.beds !== null ? ` of ${h.beds} beds taken` : people.length === 1 ? " person" : " people"}</p></div>
        <div class="acts">${canMove() ? btn("Add employee", "home", "h|" + h.id, "k") : ""}${setup ? btn("Edit", "form", "homes|" + h.id) + btn("Remove", "del", "homes|" + h.id) : ""}</div></div>
        ${people.map((s) => `<div class="item-row"><div><b>${esc(nm("emps", s.emp))}</b><br><span class="mut sm">since ${day(s.at)}</span></div>${canMove() ? `<div class="acts">${btn("Move", "home", "e|" + s.emp)}${btn("Move out", "moveout", s.emp)}</div>` : ""}</div>`).join("") || '<p class="mut">Nobody lives here now.</p>'}</div>`).join("") || `<div class="panel empty">${db.homes.length ? "No accommodation matches." : "No accommodation yet."}</div>`);
  },
  locations() {
    const f = S.form, bs = [...new Set(db.locs.map((l) => l.branch))];
    return head("Locations", "The warehouses where items are kept.", f ? "" : btn("Add warehouse", "form", "locs|", "")) +
      (f ? `<div class="panel"><h2>${f.id ? "Edit warehouse" : "New warehouse"}</h2><div class="grid">${fld("Warehouse name", inp("form.name", f.name), "For example WH84")}${fld("Branch", inp("form.branch", f.branch, 'list="brs"'), `${db.main} is the main store`)}<datalist id="brs">${bs.map((b) => `<option value="${esc(b)}">`).join("")}</datalist></div>${save("Add warehouse")}</div>` : "") +
      table(["Warehouse", "Branch", "Items kept here", ""], bs.flatMap((b) => db.locs.filter((l) => l.branch === b)).map((l) => `<tr><td><b>${esc(l.name)}</b></td><td>${esc(l.branch)} ${l.branch === db.main ? bdg("Main store", "o") : ""}</td>
        <td>${esc(db.items.filter((i) => have(i.id, null, l.id)).map((i) => i.name).join(", ")) || '<span class="mut">None</span>'}</td><td><div class="acts">${btn("Edit", "form", "locs|" + l.id)}${btn("Delete", "del", "locs|" + l.id)}</div></td></tr>`), "No warehouses yet.");
  },
  items() {
    const f = S.form;
    return head("Items", "The list of consumables, equipment and staff items. Quantities come in with an Add stock movement.", f ? "" : btn("Add item", "form", "items|", "")) +
      (f ? `<div class="panel"><h2>${f.id ? "Edit " + esc(by("items", f.id).name) : "New item"}</h2>
        <div class="f"><span style="font-weight:500">Type</span>${seg("ftype", Object.entries(TYPE).map(([k, [t]]) => [k, t]), f.type)}<small class="mut">${TYPE[f.type][1]}</small></div>
        <div class="grid">${fld("Name", inp("form.name", f.name), "Include the model, for example Tablet, Samsung A9")}${fld("Unit", sel("form.unit", [...new Set(["piece", "pair", "set", "box", "roll", "bottle", f.unit])].map((x) => [x, x]), f.unit))}${fld(`Minimum in ${db.main}`, inp("form.min", f.min ?? "", 'type="number" min="0"'), "You are alerted when the total drops to this number")}</div>
        ${f.type !== "consumable" ? `<div class="grid">${f.used ? "" : fld("How it is tracked", sel("form.track", [["none", "By quantity"], ["serial", "By serial number"], ["sizes", "By size"]], f.track))}${f.track === "sizes" ? fld("Sizes", inp("form.sizeText", f.sizeText), "Separated by commas, for example S, M, L") : ""}${f.type === "asset" ? fld("In the new employee kit", inp("form.kit", f.kit, 'type="number" min="0"'), "How many each new employee gets. 0 if not in the kit") : ""}</div>` : ""}${save("Add item")}</div>` : "") +
      table(["Item", "Type", "Tracked by", "#Minimum", "#In the kit", "Status", ""], db.items.map((i) => `<tr><td><b>${esc(i.name)}</b></td><td>${TYPE[i.type][0]}</td><td>${i.serial ? "Serial number" : i.sizes.length ? "Size: " + esc(i.sizes.join(", ")) : "Quantity"}</td><td class="n">${i.min === null ? "Not set" : i.min}</td><td class="n">${i.kit || ""}</td><td>${i.active ? bdg("Active", "g") : bdg("Not in use")}</td>
        <td><div class="acts">${i.active ? btn("Edit", "form", "items|" + i.id) + btn("Stop using", "stop", i.id) : btn("Use again", "start", i.id)}</div></td></tr>`), "No items yet.");
  },
  users() {
    const f = S.form;
    return head("Users and permissions", "Who can open this website. Tick what each person can do. A change works immediately.", f ? "" : btn("Add user", "form", "users|", "")) +
      (f ? `<div class="panel"><h2>New user</h2><div class="grid">${fld("Name", inp("form.name", f.name))}${fld("Email", inp("form.email", f.email, 'type="email"'), "They sign in with this")}${fld("First password", inp("form.password", f.password, 'autocomplete="new-password"'), "8 characters or more. They can change it after they sign in")}</div>${save("Add user")}</div>` : "") +
      table(["User", ...PERMS.map((p) => "*" + p[1]), ""], db.users.map((u) => { const own = u.id === db.me.id; return `<tr><td><b>${esc(u.name)}</b>${own ? ' <span class="mut sm">You</span>' : ""}<br><span class="mut sm">${esc(u.email)}</span></td>
        ${PERMS.map(([k, t]) => `<td class="c"><input class="tick" type="checkbox" data-perm="${u.id}|${k}" ${u.p.includes(k) ? "checked" : ""} ${own ? "disabled" : ""} aria-label="${esc(t + " for " + u.name)}"></td>`).join("")}
        <td><div class="acts">${own ? "" : btn("New password", "setpass", u.id) + btn("Remove", "del", "users|" + u.id)}</div></td></tr>`; })) +
      `<p class="mut">Record movements: stock updates when they save, and they see only their own movements. With See all movements ticked too, they see everyone's. Low stock alerts go to everyone who can see stock.</p>`;
  },
};
const employeeForm = (f) => `<div class="panel"><h2>${f.id ? "Edit employee" : "New employee"}</h2><div class="grid">${fld("Name", inp("form.name", f.name))}${fld("WhatsApp number", inp("form.phone", f.phone, 'type="tel"'), "With the country code, for example +971 50 123 4567")}</div>${save("Add employee")}</div>`;

// The same tabs as the ERP employee profile. Only Company Assets is part of this app.
const ICONS = {
  people: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-4 3-6.5 7-6.5s7 2.5 7 6.5"/>', calendar: '<rect x="4" y="5" width="16" height="15" rx="1"/><path d="M4 10h16M8 3v4M16 3v4"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="1"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', file: '<path d="M6 3h8l4 4v14H6zM14 3v4h4"/>', money: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v10M14.5 9.5c-1-1-5-1-5 .8s5 1.4 5 3.3-4 1.9-5 .8"/>',
  box: '<path d="M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8"/>',
};
const TABS = [["people", "Personal & Contact Details"], ["calendar", "Vacations"], ["lock", "ERP Access"], ["file", "Position Details"], ["money", "Salary Information"], ["file", "Documents"], ["calendar", "Employee Availability"], ["box", "Company Assets"]];
function profile(e) {
  const list = db.custody.filter((c) => c.emp === e.id), setup = can("setup"), back = can("request") && can("custody");
  return `<nav class="crumbs" aria-label="Breadcrumb"><button type="button" data-act="emp" data-arg="">Employee list</button><span aria-current="page">Company Assets</span></nav>
    ${S.form ? employeeForm(S.form) : ""}
    <div class="profile"><div class="tabs">${TABS.map(([i, t]) => `<button type="button" ${t === "Company Assets" ? 'class="on" aria-current="page"' : 'disabled title="Not part of Stock and Assets"'}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${ICONS[i]}</svg>${esc(t)}</button>`).join("")}</div>
    <div class="sheet"><h1 class="band">${esc(e.name)}</h1><h2 class="band">Company Assets</h2>
      <div class="bar">${can("request") ? btn("Give an item", "give", e.id, "k") : ""}${setup && !S.form ? btn("Edit employee", "form", "employees|" + e.id) + btn("Remove employee", "del", "employees|" + e.id) : ""}</div>
      ${table(["Item", "Serial number", "Size", "#Quantity", "Condition", "Since", ""], list.map((c) => `<tr><td><b>${esc(nm("items", c.item))}</b></td><td>${esc(c.sn) || '<span class="mut">–</span>'}</td><td>${esc(c.size) || '<span class="mut">–</span>'}</td><td class="n">${c.qty}</td><td>${esc(c.cond)}</td><td style="white-space:nowrap">${day(c.at)}</td><td><div class="acts">${back ? btn("Return", "ret", c.id) : ""}</div></td></tr>`), `${e.name} has no items.`)}
      ${teamSections(e)}
    </div></div>`;
}
const canMove = () => can("request") && can("custody");
function teamSections(e) {
  const keys = db.keys.filter((k) => k.emp === e.id), s = homeOf(e.id);
  return `<h2 class="band">Vehicle Keys</h2>${table(["Vehicle", "Plate", "Key", "Since", ""], keys.map((k) => `<tr><td><b>${esc(nm("vehicles", k.vehicle))}</b></td><td>${esc(by("vehicles", k.vehicle)?.plate)}</td><td>${esc(k.label)}</td><td style="white-space:nowrap">${day(k.at)}</td><td><div class="acts">${canMove() ? btn("Hand over", "key", k.id) : ""}</div></td></tr>`), `${e.name} has no vehicle keys.`)}
    <h2 class="band">Accommodation</h2>${table(["Accommodation", "Address", "Since", ""], s ? [`<tr><td><b>${esc(nm("homes", s.home))}</b></td><td>${esc(by("homes", s.home)?.address)}</td><td style="white-space:nowrap">${day(s.at)}</td><td><div class="acts">${canMove() ? btn("Move", "home", "e|" + e.id) + btn("Move out", "moveout", e.id) : ""}</div></td></tr>`] : [], `${e.name} is not in any accommodation.`)}
    ${!s && canMove() && db.homes.length ? `<div>${btn("Add to accommodation", "home", "e|" + e.id)}</div>` : ""}`;
}
function detail(i) {
  const br = allP().filter((p) => !isMain(p) && have(i.id, null, p)), sz = i.sizes.map((s) => bdg(s + ": " + sum(allP().filter(isMain), (p) => have(i.id, s, p)))).join(" ");
  return `<div class="grid"><div><h3>${i.serial ? "Serial numbers in " : i.sizes.length ? "Sizes in " : "In "}${esc(db.main)}</h3>${i.serial ? db.pieces.filter((p) => p.item === i.id && isMain(p.place)).map((p) => `<div>${esc(p.sn)} <span class="mut sm">${esc(p.cond)}, ${esc(pn(p.place))}</span></div>`).join("") || "None" : sz || inMain(i.id)}</div>
    <div><h3>At other branches: ${inBr(i.id)}</h3>${br.map((p) => `<div>${esc(pn(p))}: ${have(i.id, null, p)}</div>`).join("")}</div>
    <div><h3>With employees: ${held(i.id)}</h3>${db.custody.filter((c) => c.item === i.id).map((c) => `<div>${esc(nm("emps", c.emp))}: ${c.sn ? esc(c.sn) : c.qty}</div>`).join("")}</div></div>`;
}
function form() {
  const d = S.d, t = d.type, out = t !== "add";
  const list = db.items.filter((i) => i.active && (t !== "give" || i.type !== "consumable") && (t !== "take" || i.type === "consumable") && (!out || allP().some((p) => have(i.id, null, p) > 0)));
  return `<div class="panel" id="rf"><h2>New movement</h2><div class="types">${Object.entries(TYPES).map(([k, [a, b]]) => `<button type="button" class="${k === t ? "on" : ""}" aria-pressed="${k === t}" data-act="rtype" data-arg="${k}"><b>${a}</b><span class="mut sm">${b}</span></button>`).join("")}</div>
    <div class="grid">${t === "take" ? fld("Where is it going", inp("d.to", d.to), "For example JLT move")
      : t === "transfer" ? fld("Move to", sel("d.dest", [...allP().filter((p) => !isMain(p)), ...allP().filter(isMain)].map((p) => [p, `${pn(p)} (${locOf(p).branch})`]), d.dest, "Select a warehouse"))
      : t === "give" ? fld("Employee", sel("d.emp", [...staff().map((e) => [e.id, e.name]), ["new", "Add a new employee"]], d.emp, "Select an employee")) + (d.emp === "new" ? fld("New employee name", inp("d.empName", d.empName)) : "")
      : t === "off" ? fld("What happened", sel("d.out", ["Broken", "Lost", "Sold"].map((x) => [x, x]), d.out))
      : fld("Supplier (optional)", inp("d.to", d.to))}${fld(["add", "off"].includes(t) ? "Note (optional)" : "Reason", inp("d.reason", d.reason), t === "take" ? "For example packing for a client" : "")}</div>
    <div class="bar"><h3>Items</h3>${t === "give" ? btn("Fill the new employee kit", "kit") : ""}</div>${d.lines.map((l, n) => line(l, n, t, list)).join("")}<div>${btn("Add another item", "addline")}</div>
    <div class="bar">${btn("Save movement", "send", "", "")}${btn("Cancel", "closereq", "", "s")}</div></div>`;
}
function line(l, n, t, list) {
  const i = by("items", l.item), m = `d.lines.${n}.`, out = t !== "add";
  let h = fld("Item", sel(m + "item", list.map((x) => [x.id, x.name]), l.item, "Select an item"));
  if (i) {
    if (i.sizes.length) h += fld("Size", sel(m + "size", i.sizes.map((s) => [s, out ? `${s} (${sum(allP(), (p) => have(i.id, s, p))} left)` : s]), l.size, "Select a size"));
    if (i.serial && out) h += fld("Serial number", sel(m + "sn", free(i.id).map((p) => [p.sn, `${p.sn}, ${pn(p.place)}`]), l.sn, "Select a piece"));
    else {
      if (i.serial) h += fld("Serial numbers", inp(m + "sns", l.sns), "Separated by commas");
      h += out ? (!i.sizes.length || l.size ? fld("From", sel(m + "place", allP().filter((p) => have(i.id, l.size, p) > 0).map((p) => [p, `${pn(p)} (${have(i.id, l.size, p)} left)`]), l.place, "Select a warehouse")) : "")
        : fld("Put it in", sel(m + "place", allP().map((p) => [p, pn(p)]), l.place, "Select a warehouse"));
      if (!i.serial) h += fld("Quantity", inp(m + "qty", l.qty, 'type="number" min="1"'));
    }
    if (i.type !== "consumable" && (t === "give" || (t === "add" && i.serial))) h += fld("Condition", sel(m + "cond", CONDS.map((c) => [c, c]), l.cond));
  }
  return `<div class="line">${h}${btn("Remove", "delline", n)}</div>`;
}
const nl = (o = {}) => ({ item: "", size: "", place: "", qty: 1, sn: "", sns: "", cond: "New", ...o });
const blank = (type = "take") => ({ type, to: "", dest: "", out: "Broken", emp: "", empName: "", reason: "", lines: [nl()] });
function best(l) {
  if (S.d.type === "add") { l.place = allP().find((p) => have(l.item, null, p) && isMain(p)) || ""; return; }
  l.place = allP().filter((p) => have(l.item, l.size, p) > 0).sort((a, b) => isMain(b) - isMain(a) || have(l.item, l.size, b) - have(l.item, l.size, a))[0] || "";
}

/* ---------- What the buttons do ---------- */
const TABLE = { vehicles: "vehicles", homes: "homes", locs: "warehouses", items: "items", users: "users", employees: "employees" };
const go = (p) => Object.assign(S, { page: p, form: null, note: null, menu: false, bell: false, q: "", kind: "", det: "", emp: "", d: null, moves: null });
const saved = async (text) => { await load(); if (S.page === "moves") await searchMoves(); say("s", text); };
const withAlerts = (text, data) => [text, ...(data.alerts || [])].join(" ");
const A = {
  go,
  menu() { S.menu = !S.menu; },
  async bell() { S.bell = !S.bell; if (S.bell && db.unseen) { db.unseen = 0; await api("POST", "/bell"); } },
  async kind(k) { S.kind = k; if (S.page === "moves") await searchMoves(); }, det(i) { S.det = S.det === i ? "" : i; },
  newreq() { go("moves"); S.d = blank(); }, give(emp) { go("moves"); S.d = { ...blank("give"), emp: emp || "" }; }, emp(id) { go("employees"); S.emp = id; }, closereq() { S.d = null; },
  rtype(t) { if (S.d.type !== t) S.d = { ...blank(t), reason: S.d.reason }; },
  addline() { S.d.lines.push(nl()); }, delline(n) { S.d.lines.splice(+n, 1); if (!S.d.lines.length) A.addline(); },
  kit() {
    S.d.lines = db.items.filter((i) => i.active && i.kit).flatMap((i) => (i.serial ? Array.from({ length: i.kit }, () => nl({ item: i.id })) : [nl({ item: i.id, qty: i.kit })]));
    if (!S.d.lines.length) { A.addline(); return say("d", "No item is in the new employee kit yet. Set it under Setup, Items."); }
    S.d.lines.forEach((l) => { const i = by("items", l.item); if (!i.serial && !i.sizes.length) best(l); });
    if (!S.d.reason) S.d.reason = "New employee";
  },
  async send() {
    const d = S.d, { data } = await api("POST", "/requests", { ...d, lines: d.lines.filter((l) => l.item) });
    S.d = null;
    await saved(withAlerts("Movement saved. Stock was updated.", data));
  },
  undo(id) {
    const m = (S.moves || db.moves).find((x) => x.req === id);
    S.dlg = { title: "Undo this movement", text: `${m.title}: ${m.lines}. Stock goes back to how it was before.`, fields: [], v: {}, ok: "Undo movement",
      async run() { const { data } = await api("POST", `/requests/${id}/undo`); await saved(withAlerts("The movement was undone.", data)); } };
  },
  ret(id) {
    const c = by("custody", id), main = allP().filter(isMain);
    S.dlg = { title: "Return from " + nm("emps", c.emp), text: itemText(c) + (c.qty > 1 ? ` × ${c.qty}` : ""),
      fields: [["out", "What happened", [["stock", "Back to stock"], ["damaged", "Damaged, do not keep"], ["lost", "Lost"]]], ...(c.qty > 1 ? [["qty", `How many (${c.qty} at most)`]] : []), ["place", "Put it in", main.map((p) => [p, pn(p)])], ["cond", "Condition", CONDS.map((x) => [x, x])]],
      v: { out: "stock", qty: c.qty, place: main.find((p) => have(c.item, null, p)) || main[0] || "", cond: "Used, good" }, ok: "Return",
      async run(v) { const { data } = await api("POST", "/returns", { cust: id, ...v }); await saved(withAlerts("Return saved.", data)); } };
  },
  key(id) {
    const k = by("keys", id);
    S.dlg = { title: `${nm("vehicles", k.vehicle)}, ${k.label.toLowerCase()}`, text: `Now: ${keyAt(k)}.`,
      fields: [["to", "Who has it now", [["", "Select an employee or warehouse"], ...staff().filter((e) => e.id !== k.emp).map((e) => ["e:" + e.id, e.name]), ...db.locs.filter((l) => l.id !== k.place).map((l) => ["w:" + l.id, "Left in " + l.name]), ["lost", "The key is lost"]]]],
      v: { to: "" }, ok: "Save",
      async run({ to }) {
        if (!to) throw new Error("Select who has the key now.");
        await api("POST", "/keys/" + id, to === "lost" ? {} : to[0] === "e" ? { emp: to.slice(2) } : { place: to.slice(2) });
        await saved("The key was updated.");
      } };
  },
  home(a) {
    const [t, id] = a.split("|"), one = t === "e", now = (e) => nm("homes", homeOf(e)?.home);
    S.dlg = { title: one ? `Accommodation for ${nm("emps", id)}` : `Add to ${nm("homes", id)}`, text: one ? `Now: ${now(id) || "none"}.` : "If they live somewhere else now, they move from there.",
      fields: [one ? ["home", "Move to", [["", "Select an accommodation"], ...db.homes.filter((h) => h.id !== homeOf(id)?.home).map((h) => [h.id, h.name])]] : ["emp", "Employee", [["", "Select an employee"], ...staff().filter((e) => homeOf(e.id)?.home !== id).map((e) => [e.id, e.name + (now(e.id) ? ` (now in ${now(e.id)})` : "")])]]],
      v: one ? { emp: id, home: "" } : { emp: "", home: id }, ok: "Save",
      async run(v) { if (!v.emp || !v.home) throw new Error(one ? "Select an accommodation." : "Select an employee."); await api("POST", "/stays", v); await saved(`${nm("emps", v.emp)} is now in ${nm("homes", v.home)}.`); } };
  },
  moveout(id) {
    S.dlg = { title: `Move out ${nm("emps", id)}`, text: `They leave ${nm("homes", homeOf(id).home)}.`, fields: [], v: {}, ok: "Move out", async run() { await api("POST", "/stays", { emp: id }); await saved(`${nm("emps", id)} moved out.`); } };
  },
  form(a) {
    const [t, id] = a.split("|"), x = id ? by(t === "employees" ? "emps" : t, id) : null;
    S.form = { ...{ locs: { name: "", branch: db.main }, items: { name: "", type: "consumable", unit: "piece", min: "", kit: 0, track: "none", sizeText: "" }, users: { name: "", email: "", password: "" }, employees: { name: "", phone: "" }, vehicles: { name: "", plate: "", spares: 1 }, homes: { name: "", address: "", beds: "" } }[t], ...(x || {}), t, id: id || null };
    if (t === "items" && x) Object.assign(S.form, { track: x.serial ? "serial" : x.sizes.length ? "sizes" : "none", sizeText: x.sizes.join(", ") });
    if (t === "vehicles" && x) S.form.spares = db.keys.filter((k) => k.vehicle === id).length - 1;
    if (t === "employees" && x) S.form.phone = x.phone ? "+" + x.phone : "";
  },
  async save() {
    const { t, id, ...f } = S.form, name = f.name.trim();
    await api(id ? "PUT" : "POST", `/setup/${TABLE[t]}${id ? "/" + id : ""}`, f);
    S.form = null;
    await saved(id ? `${name} was updated.` : { users: `${name} was added and can record movements. Tick anything else they need.`, items: `${name} was added. Record an Add stock movement to put it in the store.` }[t] || `${name} was added.`);
  },
  closeform() { S.form = null; }, ftype(t) { S.form.type = t; },
  async stop(i) { await api("PUT", `/setup/items/${i}/active`, { active: false }); await saved(`${nm("items", i)} is no longer used. Its history stays.`); },
  async start(i) { await api("PUT", `/setup/items/${i}/active`, { active: true }); await saved(`${nm("items", i)} is in use again.`); },
  del(a) {
    const [t, id] = a.split("|"), x = by(t === "employees" ? "emps" : t, id);
    S.dlg = { title: `${t === "locs" ? "Delete" : "Remove"} ${x.name}`, fields: [], v: {}, ok: { locs: "Delete warehouse", users: "Remove user", employees: "Remove employee", vehicles: "Remove vehicle", homes: "Remove accommodation" }[t],
      text: { locs: "This works only for a warehouse with no stock and no history.", users: "They can no longer open Stock and Assets. Their past movements stay.", employees: "They can no longer send stock messages or receive items. Their history stays.", vehicles: "It leaves the list together with its keys. Its history stays.", homes: "This works only when nobody lives there. Its history stays." }[t],
      async run() { await api("DELETE", `/setup/${TABLE[t]}/${id}`); if (t === "employees") S.emp = ""; await saved(`${x.name} was removed.`); } };
  },
  setpass(id) {
    S.dlg = { title: `New password for ${nm("users", id)}`, text: "They are signed out everywhere and sign in with this password.", fields: [["password", "New password"]], v: { password: "" }, ok: "Save password",
      async run(v) { await api("PUT", `/setup/users/${id}/password`, v); say("s", "The password was changed."); } };
  },
  mypass() {
    S.menu = false;
    S.dlg = { title: "Change your password", text: "You stay signed in here and are signed out on other devices.", fields: [["old", "Current password"], ["password", "New password"]], v: { old: "", password: "" }, ok: "Save password",
      async run(v) { await api("POST", "/password", v); say("s", "Your password was changed."); } };
  },
  async logout() { await api("POST", "/logout"); db = null; lastState = ""; go("stock"); },
  async dlgok() { const d = S.dlg; d.err = ""; try { await d.run(d.v); S.dlg = null; } catch (e) { if (!db) S.dlg = null; else d.err = e.message; } },
  dlgx() { S.dlg = null; },
};

/* ---------- Drawing ---------- */
const LOGO = '<i><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8"/></svg></i>';
const BELL = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/></svg>';
const note = () => (S.note ? `<div class="note ${S.note.t === "s" ? "g" : "d"}" role="status">${esc(S.note.x)}</div>` : "");
const loginPage = () => `<div class="login"><form class="panel" id="login"><span class="logo">${LOGO}Stock and Assets</span><h1>Sign in</h1>${note()}
  ${fld("Email", inp("login.email", S.login.email, 'type="email" autocomplete="username" required'))}${fld("Password", inp("login.password", S.login.password, 'type="password" autocomplete="current-password" required'))}
  <button class="btn" ${busy ? "disabled" : ""}>${busy ? "Signing in…" : "Sign in"}</button></form></div>`;

function render() {
  const a = document.activeElement, fid = a?.id, pos = a?.selectionStart;
  $("#app").innerHTML = db ? shell() : loginPage();
  if (offline) $("#app").insertAdjacentHTML("beforeend", '<div class="offline" role="status">Connection lost. Trying again.</div>');
  const e = fid && document.getElementById(fid);
  if (e) { e.focus(); try { e.setSelectionRange(pos, pos); } catch { /* number and select fields */ } }
}
function shell() {
  if (!canSee(S.page)) S.page = PAGES.find((p) => canSee(p[0]))?.[0] || "none";
  const p = S.page;
  let last;
  return `<header class="top"><button class="icon menu-btn" data-act="menu" aria-label="Menu" aria-expanded="${S.menu}">☰</button><span class="logo">${LOGO}Stock and Assets</span><span class="sp"></span>
    ${can("stock") ? `<button class="icon" data-act="bell" aria-label="Low stock alerts" aria-expanded="${S.bell}">${BELL}${db.unseen ? `<b>${db.unseen}</b>` : ""}</button>` : ""}<span class="uname">${esc(db.me.name)}</span>
    ${S.bell ? `<div class="pop">${db.bell.map((b) => `<p class="${b.unseen ? "new" : ""}">${esc(b.t)}<br><span class="mut sm">${when(b.at)}</span></p>`).join("") || "<p>No alerts yet.</p>"}</div>` : ""}</header>
    <div class="shell"><nav class="${S.menu ? "open" : ""}" aria-label="Pages">${PAGES.filter((x) => canSee(x[0])).map(([k, t, g]) => { const h = g && g !== last ? `<p class="h">${g}</p>` : ""; last = g; return `${h}<button class="row ${k === p ? "on" : ""}" ${k === p ? 'aria-current="page"' : ""} data-act="go" data-arg="${k}">${t}</button>`; }).join("")}
    <div class="foot"><button class="row" data-act="mypass">Change password</button><button class="row" data-act="logout">Sign out</button></div></nav>
    <main><div class="in">${note()}${V[p] ? V[p]() : '<div class="panel empty">You have no permissions yet. Ask an admin.</div>'}</div></main></div>
    ${S.dlg ? `<div class="back"><div class="dlg" role="dialog" aria-modal="true" aria-label="${esc(S.dlg.title)}"><h2>${esc(S.dlg.title)}</h2><p>${esc(S.dlg.text)}</p>
      ${S.dlg.fields.filter((f) => ["out", "qty"].includes(f[0]) || !S.dlg.v.out || S.dlg.v.out === "stock").map(([k, l, o]) => fld(l, o ? sel("dlg.v." + k, o, S.dlg.v[k]) : inp("dlg.v." + k, S.dlg.v[k], k === "qty" ? 'type="number" min="1"' : 'type="password" autocomplete="new-password"'))).join("")}
      ${S.dlg.err ? `<div class="note d" role="alert">${esc(S.dlg.err)}</div>` : ""}<div class="bar">${btn(S.dlg.ok, "dlgok", "", "")}${btn("Go back", "dlgx", "", "s")}</div></div></div>` : ""}`;
}

/** Runs one action, blocks double clicks, and shows any problem in plain words. */
async function act(fn) {
  if (busy) return;
  S.note = null;
  const job = (async () => fn())();
  busy = true;
  const slow = setTimeout(render, 150);
  try { await job; } catch (e) { say("d", e.message); }
  clearTimeout(slow);
  busy = false;
  render();
  if (S.note) scrollTo(0, 0);
}
const set = (path, v) => { const k = path.split("."), l = k.pop(); let o = S; for (const x of k) o = o[x]; o[l] = v; };
let typing;
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const { act: a, arg } = b.dataset;
  act(() => A[a](arg)).then(() => { if (["go", "newreq", "give", "form", "emp"].includes(a)) scrollTo(0, 0); });
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  act(async () => { await api("POST", "/login", S.login); S.login.password = ""; await load(); });
});
document.addEventListener("input", (e) => {
  const t = e.target;
  if (!t.dataset.m || t.tagName === "SELECT") return;
  set(t.dataset.m, t.value);
  if (!("live" in t.dataset)) return;
  if (S.page !== "moves") return render();
  clearTimeout(typing);
  typing = setTimeout(() => searchMoves().then(render, (err) => { say("d", err.message); render(); }), 250);
});
document.addEventListener("change", (e) => {
  const t = e.target, d = t.dataset;
  if (d.perm) {
    const [u, k] = d.perm.split("|"), x = by("users", u), perms = t.checked ? [...x.p, k] : x.p.filter((y) => y !== k);
    act(async () => { await api("PUT", `/setup/users/${u}/perms`, { perms }); await saved(`${x.name}: permissions saved.`); });
  } else if (d.m && t.tagName === "SELECT") {
    set(d.m, t.value);
    const m = d.m.match(/^d\.lines\.(\d+)\.(item|size|sn)$/);
    if (m) {
      const l = S.d.lines[m[1]], i = by("items", l.item);
      if (m[2] === "item") Object.assign(l, { size: "", sn: "", place: "", sns: "" });
      if (m[2] === "sn") l.cond = db.pieces.find((p) => p.sn === l.sn)?.cond || "New";
      else if (i && (S.d.type === "add" || !i.serial) && (!i.sizes.length || l.size)) best(l);
    }
    render();
  }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && (S.dlg || S.bell) && !busy) { S.dlg = null; S.bell = false; render(); } });

// WhatsApp changes show up by themselves: look every 8 seconds while the page is open and nothing is being filled in.
async function refresh() {
  if (!db || busy || document.hidden || S.d || S.form || S.dlg) return;
  try {
    const changed = await load(), was = offline;
    offline = false;
    if (busy || S.d || S.form || S.dlg) return;
    if (changed && S.page === "moves") await searchMoves();
    if (changed || was) render();
  } catch (e) { if (e.status !== 401) offline = true; render(); }
}
setInterval(refresh, 8000);
document.addEventListener("visibilitychange", refresh);

try { await load(); } catch (e) { if (e.status !== 401) say("d", e.message); }
render();

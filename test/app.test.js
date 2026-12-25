// Runs the real server against a throwaway database. Use: npm test
// To test on a real, EMPTY Postgres database: TEST_DATABASE_URL=postgres://... npm test
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { connect, prepare } from "../server/db.js";
import { createApp } from "../server/app.js";

const env = { ADMIN_EMAIL: "boss@test.com", ADMIN_PASSWORD: "password1", BOT_API_KEY: "k" };
let db, server, base, cookie = "";
before(async () => {
  db = await connect({ url: process.env.TEST_DATABASE_URL || "", dir: "memory://" });
  await prepare(db, env);
  await prepare(db, env); // Starting twice must not break or duplicate anything.
  server = createApp(db, env).listen(0);
  base = `http://localhost:${server.address().port}`;
  await web("POST", "/login", { email: "BOSS@test.com", password: "password1" });
});
after(async () => { server.closeAllConnections(); server.close(); await db.close(); });

async function web(method, path, body, headers = {}) {
  const r = await fetch(base + "/api" + path, { method, headers: { "content-type": "application/json", "x-app": "1", cookie, ...headers }, body: body && JSON.stringify(body) });
  if (r.headers.get("set-cookie") && !headers.cookie) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, ...(await r.json()) };
}
async function bot(path, body, key = "k") {
  const r = await fetch(base + "/api/bot" + path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ phone: "0500000001", ...body }) });
  return { status: r.status, ...(await r.json()) };
}
const qty = async (k) => (await web("GET", "/state")).qty[k] || 0;
const say = (action, o) => bot("/record", { action, ...o });

test("sign-in, permissions and forged requests", async () => {
  assert.equal((await web("GET", "/state", null, { cookie: "x=1" })).status, 401);
  assert.equal((await web("POST", "/login", { email: "boss@test.com", password: "nope" }, { cookie: "x=1" })).status, 400);
  assert.equal((await web("POST", "/requests", {}, { "x-app": "" })).status, 403);
  const u = await web("POST", "/setup/users", { name: "Dennis", email: "d@test.com", password: "password2" });
  const r = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json", "x-app": "1" }, body: JSON.stringify({ email: "d@test.com", password: "password2" }) });
  const dennis = { cookie: r.headers.get("set-cookie").split(";")[0] };
  const s = await web("GET", "/state", null, dennis);
  assert.deepEqual([s.users.length, s.moves.length, s.custody.length, "phone" in s.emps[0]], [0, 0, 0, false]);
  assert.equal((await web("POST", "/setup/items", { name: "X" }, dennis)).status, 403);
  await say("take", { item: "tape", quantity: 1, destination: "Secret job" });
  await web("POST", "/requests", { type: "take", to: "My job", reason: "x", lines: [{ item: "tape", place: "wh84", qty: 1 }] }, dennis);
  const own = (await web("GET", "/state", null, dennis)).moves; // Only his own.
  assert.deepEqual(own.map((m) => [m.was, m.from, m.to, m.qty]), [["take", "WH84", "My job", 1]]);
  await web("POST", `/requests/${own[0].req}/undo`, {}, dennis);
  await say("undo");
  await web("DELETE", "/setup/users/" + u.id);
  assert.equal((await web("GET", "/state", null, dennis)).status, 401);
});

test("WhatsApp: take, ask when unclear, and count a repeated message once", async () => {
  assert.equal((await bot("/record", {}, "wrong")).status, 401);
  assert.equal((await say("take", { phone: "971599999999", item: "Medium box", quantity: 1 })).known, false);
  assert.match((await say("take", { item: "box", quantity: 1, destination: "JLT" })).message, /Medium box; Large box/);
  assert.match((await say("take", { item: "medium box", quantity: 1 })).message, /Where is/);
  assert.match((await say("take", { item: "medium box", quantity: 0, destination: "JLT" })).message, /How many/);
  assert.match((await say("take", { item: "tablet", quantity: 1, destination: "JLT" })).message, /not used up/);
  const start = await qty("mbox||wh84"), msg = { item: "medium boxes", quantity: 5, destination: "JLT move", message_id: "m1" };
  assert.equal((await say("take", msg)).ok, true);
  assert.match((await say("take", msg)).message, /^Already recorded/);
  assert.equal(await qty("mbox||wh84"), start - 5);
  assert.match((await say("take", { ...msg, quantity: 9999, message_id: "m2" })).message, /WH84 has/);
  assert.equal((await say("undo", { message_id: "m3" })).ok, true);
  await say("undo", { message_id: "m3" });
  assert.equal(await qty("mbox||wh84"), start);
  const tape = await qty("tape||wh84"); // Two items in one message are undone together.
  await say("take", { ...msg, quantity: 3, message_id: "m4" });
  await say("take", { ...msg, item: "tape", quantity: 2, message_id: "m4" });
  await say("undo", { message_id: "m5" });
  assert.deepEqual([await qty("mbox||wh84"), await qty("tape||wh84")], [start, tape]);
});

test("WhatsApp: add, transfer, low stock alert", async () => {
  assert.equal((await say("add", { item: "packing tape", quantity: 10 })).ok, true);
  assert.equal(await qty("tape||wh84"), 155);
  assert.match((await say("transfer", { item: "flat board", quantity: 15, to_warehouse: "jebel ali" })).message, /G11.*J12/);
  const t = await say("transfer", { item: "flat board", quantity: 15, to_warehouse: "jebel ali 1" });
  assert.match(t.low_stock[0], /Flat board is low: 75/);
  assert.equal(await qty("flat||g11"), 0); // Consumables sent to a branch count as used.
  await say("transfer", { item: "flat board", quantity: 5, to_warehouse: "wh 90" });
  assert.equal(await qty("flat||wh90"), 5);
  assert.match((await say("take", { item: "flat board", quantity: 1, destination: "JLT" })).message, /WH84 has 70, WH90 has 5/);
  await say("undo");
  assert.equal(await qty("flat||wh84"), 75);
});

test("WhatsApp: serial numbers, employees and returns", async () => {
  assert.match((await say("give", { item: "tablet", quantity: 1 })).message, /Which serial number/);
  assert.equal((await say("give", { item: "tablet", serials: "520190", employee: "warehouse staff 4" })).ok, true);
  assert.equal((await say("give", { item: "tablet", serials: "520190" })).ok, false);
  assert.match((await say("return", { item: "tablet", employee: "staff 4" })).message, /Which serial/);
  assert.equal((await say("return", { item: "tablet", serials: "SN 520190", employee: "staff 4", outcome: "damaged" })).ok, true);
  await say("undo");
  assert.equal((await say("undo")).ok, true); // The give itself.
  assert.ok((await web("GET", "/state")).pieces.some((p) => p.sn === "SN 520190" && p.place === "wh90"));
  assert.match((await say("return", { item: "t-shirts" })).message, /How many/);
  assert.equal((await say("return", { item: "t-shirts", quantity: 2 })).ok, true);
  assert.equal((await bot("/lookup", { what: "custody", search: "me" })).results.find((c) => /T-shirt/.test(c.item)).quantity, 1);
  assert.equal((await say("transfer", { item: "sim card", serials: "899710,899711", to_warehouse: "DIP9" })).ok, true);
  assert.equal((await bot("/lookup", { what: "stock", search: "dip9" })).results.length, 2);
  assert.equal((await say("add", { item: "tablet", serials: "sn 520187", to_warehouse: "WH90" })).ok, false); // Already with an employee.
});

test("website requests roll back completely when one line fails", async () => {
  const before = await qty("lbox||wh84");
  const r = await web("POST", "/requests", { type: "take", to: "JLT", reason: "x", lines: [{ item: "lbox", place: "wh84", qty: 10 }, { item: "deterg", place: "wh90", qty: 500 }] });
  assert.equal(r.status, 400);
  assert.equal(await qty("lbox||wh84"), before);
  for (const q of [-5, 0, 1.5, "abc"]) assert.equal((await web("POST", "/requests", { type: "take", to: "J", reason: "x", lines: [{ item: "lbox", place: "wh84", qty: q }] })).status, 400);
});

test("many people at the same moment never take more than there is", async () => {
  await web("POST", "/setup/items", { name: "Bubble wrap", type: "consumable", unit: "roll", min: "" });
  assert.equal((await say("add", { item: "bubble wrap", quantity: 10, to_warehouse: "WH23" })).ok, true);
  const all = await Promise.all(Array.from({ length: 25 }, (_, n) => say("take", { item: "bubble wrap", quantity: 1, destination: "JLT", message_id: "c" + n })));
  assert.equal(all.filter((r) => r.ok).length, 10);
  assert.match((await bot("/lookup", { what: "stock", search: "bubble" })).results[0].in_stock.length + "", /0/);
});

test("setup rules", async () => {
  assert.equal((await web("DELETE", "/setup/warehouses/wh84")).status, 400);
  assert.equal((await web("DELETE", "/setup/warehouses/wh88")).status, 200);
  assert.equal((await web("DELETE", "/setup/employees/e1")).status, 400);
  assert.match((await web("POST", "/setup/employees", { name: "Ali", phone: "+971 50 000 0001" })).error, /already belongs/);
  assert.equal((await web("POST", "/setup/employees", { name: "Ali", phone: "+971 50 000 0009" })).status, 200);
  assert.equal((await bot("/context", { phone: "971500000009" })).employee, "Ali");
  const shoes = (await web("GET", "/state")).items.find((i) => i.id === "shoes");
  assert.match((await web("PUT", "/setup/items/shoes", { ...shoes, sizeText: "41,42" })).error, /still in use/);
  assert.equal((await web("PUT", "/setup/items/shoes", { ...shoes, sizeText: "41,42,43,44,45" })).status, 200);
});

test("movements page shows every kind with from and to", async () => {
  await web("POST", "/requests", { type: "add", to: "Box Co", lines: [{ item: "lbox", place: "wh84", qty: 7 }] });
  await web("POST", "/requests", { type: "transfer", dest: "dip9", reason: "x", lines: [{ item: "shirt", size: "S", place: "wh90", qty: 1 }, { item: "lbox", place: "wh84", qty: 2 }] });
  await web("POST", "/requests", { type: "give", emp: "e2", reason: "x", lines: [{ item: "shirt", size: "M", place: "wh90", qty: 1 }] });
  await say("return", { item: "sim card", outcome: "lost" });
  const find = async (path) => { const r = await fetch(base + "/api/movements" + path, { headers: { cookie } }); return (await r.json()).map((m) => [m.type, m.was, m.name, m.from, m.to]); };
  const top = await find("");
  assert.deepEqual(top.slice(0, 5), [["ret", "ret", "SIM card", "Movers crew member 1", "Lost"], ["give", "give", "T-shirt", "WH90", "Warehouse staff 4"],
    ["transfer", "transfer", "T-shirt", "WH90", "DIP9"], ["transfer", "transfer", "Large box", "WH84", "DIP9"], ["add", "add", "Large box", "Box Co", "WH84"]]);
  await say("undo");
  assert.deepEqual((await find("?kind=ret"))[0], ["undo", "ret", "SIM card", "Lost", "Movers crew member 1"]);
  assert.ok((await find("?kind=add")).every((m) => m[1] === "add"));
  assert.equal((await find("?q=box co")).length, 1);
});

test("equipment stays per warehouse and is never used up", async () => {
  assert.match((await say("take", { item: "trolley", quantity: 1, destination: "JLT" })).message, /not used up/);
  assert.equal((await say("transfer", { item: "trolley", quantity: 2, from_warehouse: "WH84", to_warehouse: "G11" })).ok, true);
  assert.deepEqual([await qty("trolley||wh84"), await qty("trolley||g11")], [6, 5]);
  assert.equal((await say("give", { item: "trolley", quantity: 1, from_warehouse: "WH84", destination: "JLT move" })).ok, true);
  assert.equal((await say("return", { item: "trolley", quantity: 1, to_warehouse: "WH84" })).ok, true);
  assert.match((await say("write_off", { item: "pallet jack", quantity: 1, from_warehouse: "WH84" })).message, /What happened/);
  assert.equal((await say("write_off", { item: "pallet jack", quantity: 1, from_warehouse: "WH84", outcome: "broken" })).ok, true);
  assert.equal(await qty("jack||wh84"), 1);
  await say("undo");
  assert.equal(await qty("jack||wh84"), 2);
});

test("vehicle keys: hand over, spare at a warehouse, lost, undo", async () => {
  const where = async (id) => { const k = (await web("GET", "/state")).keys.find((x) => x.id === id); return k.emp || k.place || (k.lost ? "lost" : ""); };
  assert.match((await say("key", { item: "truck 1" })).message, /Who has the key/);
  assert.match((await say("key", { item: "truck 1", employee: "me" })).message, /already recorded/);
  assert.match((await say("key", { item: "truck 1", employee: "warehouse staff 4", message_id: "k1" })).message, /main key to Warehouse staff 4. Before: Movers crew member 1/);
  assert.match((await say("key", { item: "truck 1", employee: "warehouse staff 4", message_id: "k1" })).message, /^Already recorded/);
  assert.equal(await where("v1m"), "e2");
  await say("undo");
  assert.equal(await where("v1m"), "e1");
  await say("key", { item: "van", key: "spare", employee: "me" });
  assert.equal(await where("v2s"), "e1");
  await say("key", { item: "van 1", to_warehouse: "WH90" }); // The one the sender has.
  assert.equal(await where("v2s"), "wh90");
  await say("key", { item: "van 1", key: "spare", outcome: "lost" });
  assert.equal(await where("v2s"), "lost");
  assert.equal((await bot("/lookup", { what: "vehicles", search: "van" })).results[1].where, "lost");
  assert.equal((await web("POST", "/setup/vehicles", { name: "Van 1" })).status, 400);
  const id = (await web("POST", "/setup/vehicles", { name: "Van 2", plate: "X", spares: 2 })).id;
  assert.deepEqual((await web("GET", "/state")).keys.filter((k) => k.vehicle === id).map((k) => k.label), ["Main key", "Spare key", "Spare key 2"]);
  assert.equal((await web("PUT", "/setup/vehicles/" + id, { name: "Van 2", plate: "X", spares: 0 })).status, 200);
});

test("accommodation: one home each, full, move out, undo", async () => {
  const home = async (e) => (await web("GET", "/state")).stays.find((s) => s.emp === e)?.home;
  assert.match((await say("move_in", { item: "dip" })).message, /to DIP accommodation/);
  assert.equal(await home("e1"), "h2");
  await say("undo");
  assert.equal(await home("e1"), "h1");
  const id = (await web("POST", "/setup/homes", { name: "Villa 9", beds: "1" })).id;
  assert.equal((await web("POST", "/stays", { emp: "e3", home: id })).status, 200);
  assert.match((await say("move_in", { item: "villa 9" })).message, /full: 1 of 1/);
  assert.match((await web("DELETE", "/setup/homes/" + id)).error, /still live/);
  assert.match((await web("DELETE", "/setup/employees/e3")).error, /accommodation/);
  assert.deepEqual((await bot("/lookup", { what: "accommodation", search: "villa" })).results[0].people, ["New employee"]);
  assert.equal((await say("move_out", { employee: "new employee" })).ok, true);
  assert.equal(await home("e3"), undefined);
  const me = (await bot("/lookup", { what: "custody", search: "me" })).results.map((x) => x.what);
  assert.ok(me.includes("vehicle key") && me.includes("accommodation"));
  const r = await fetch(base + "/api/movements?kind=stay", { headers: { cookie } });
  assert.deepEqual((await r.json()).slice(0, 2).map((m) => [m.name, m.from, m.to]), [["New employee", "Villa 9", "Moved out"], ["New employee", "No accommodation", "Villa 9"]]);
});

// Passwords and sign-in sessions.
import { scrypt, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
const derive = promisify(scrypt);
const DAYS = 14;
const COOKIE = "sa_session";
export const sha = (s) => createHash("sha256").update(s).digest("hex");
export const sameText = (a, b) => timingSafeEqual(Buffer.from(sha(String(a))), Buffer.from(sha(String(b))));

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await derive(password, salt, 64)).toString("hex")}`;
}
export async function checkPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await derive(password, salt, 64), Buffer.from(hash, "hex"));
}

const readCookie = (req) =>
  (req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).find(([k]) => k === COOKIE)?.[1] || "";
const cookieOptions = (req) => ({ httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });

export async function startSession(db, req, res, userId) {
  const token = randomBytes(32).toString("hex");
  await db.query("INSERT INTO sessions (token,user_id,expires) VALUES ($1,$2, now() + $3::int * interval '1 day')", [sha(token), userId, DAYS]);
  res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: DAYS * 864e5 });
}
export async function endSession(db, req, res) {
  await db.query("DELETE FROM sessions WHERE token=$1", [sha(readCookie(req))]);
  res.clearCookie(COOKIE, cookieOptions(req));
}
export async function currentUser(db, req) {
  const token = readCookie(req);
  if (!token) return null;
  const { rows } = await db.query(
    "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires > now()", [sha(token)]);
  return rows[0] || null;
}

// Ten wrong passwords for one email from one address, then a 15 minute wait.
const fails = new Map();
export const loginLimit = {
  blocked: (key) => { const f = fails.get(key); return !!f && f.n >= 10 && f.until > Date.now(); },
  fail(key) {
    if (fails.size > 5000) fails.clear();
    const f = fails.get(key);
    fails.set(key, { n: f && f.until > Date.now() ? f.n + 1 : 1, until: Date.now() + 15 * 60e3 });
  },
  clear: (key) => fails.delete(key),
};

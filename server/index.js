import { connect, prepare } from "./db.js";
import { createApp } from "./app.js";

const production = process.env.NODE_ENV === "production";
if (production && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing. Set it to your Postgres connection string.");
  process.exit(1);
}
const env = { ...process.env };
if (!production) {
  // Defaults for your own computer only.
  env.ADMIN_EMAIL ||= "admin@example.com";
  env.ADMIN_PASSWORD ||= "admin12345";
  env.BOT_API_KEY ||= "local-test-key";
}
const db = await connect();
await prepare(db, env);
const port = process.env.PORT || 3000;
const server = createApp(db, env).listen(port, () => {
  console.log(`Stock and Assets is running on port ${port}`);
  if (!production) console.log(`Open http://localhost:${port}  (first run: ${env.ADMIN_EMAIL} / ${env.ADMIN_PASSWORD})`);
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => server.close(async () => { await db.close(); process.exit(0); }));

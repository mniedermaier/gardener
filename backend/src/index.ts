import { createApp, parseTrustProxy } from "./app.js";
import { closeDb } from "./db.js";

const PORT = Number(process.env.PORT) || 3001;

const app = createApp({
  token: process.env.GARDENER_TOKEN,
  allowedOrigins: process.env.ALLOWED_ORIGINS?.split(","),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
});

const server = app.listen(PORT, () => {
  console.log(`Gardener backend listening on port ${PORT}`);
});

// As PID 1 in the container Node has no default SIGTERM handler: without this,
// `docker stop` waits 10 s and kills it. Finish open requests, close the database.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    // Keep-alive connections must not hold the shutdown up.
    server.closeIdleConnections();
    setTimeout(() => { closeDb(); process.exit(0); }, 5000).unref();
  });
}

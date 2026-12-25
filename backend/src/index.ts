import { createApp, parseTrustProxy } from "./app.js";
import { closeDb, getDb } from "./db.js";
import { hasSource, parseIotConfig } from "./iot/config.js";
import { createIotService, type IotService } from "./iot/service.js";

const PORT = Number(process.env.PORT) || 3001;

// Sensors (docs/design/iot.md): nothing starts without HA_URL. A bad value stops
// the backend here with a message naming the variable (never a secret).
const iotConfig = parseIotConfig(process.env);
let iot: IotService | undefined;
if (hasSource(iotConfig)) {
  getDb();
  iot = createIotService({ config: iotConfig, getDb });
  iot.start();
  console.log("Gardener sensors: Home Assistant source configured");
}

const app = createApp({
  iot,
  token: process.env.GARDENER_TOKEN,
  allowedOrigins: process.env.ALLOWED_ORIGINS?.split(","),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
});

const server = app.listen(PORT, () => {
  console.log(`Gardener backend listening on port ${PORT}`);
});

// As PID 1 in the container Node has no default SIGTERM handler: without this,
// `docker stop` waits 10 s and kills it. Finish open requests, stop the sensor
// service (close the source, carry and flush the readings), close the database.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => {
      void (async () => {
        await iot?.stop();
        closeDb();
        process.exit(0);
      })();
    });
    // Keep-alive connections must not hold the shutdown up.
    server.closeIdleConnections();
    setTimeout(() => { closeDb(); process.exit(0); }, 5000).unref();
  });
}

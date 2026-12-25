import type { AddressInfo } from "node:net";
import { createApp, type AppOptions } from "../app.js";
import { closeDb, getDb } from "../db.js";

/** Every test gets a fresh in-memory database. */
process.env.DB_PATH = ":memory:";

export interface TestServer {
  url: string;
  close: () => Promise<void>;
}

/** Starts the app on a free port with a fresh database. */
export async function startServer(opts: AppOptions = {}): Promise<TestServer> {
  closeDb();
  getDb();
  const app = createApp(opts);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          closeDb();
          resolve();
        });
      }),
  };
}

/** A clock the test moves by hand. */
export function fakeClock(start = "2027-03-01T08:00:00.000Z") {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advanceDays: (days: number) => {
      t += days * 86_400_000;
    },
  };
}

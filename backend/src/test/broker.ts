import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { Aedes, type AuthenticateError, type Client } from "aedes";

/**
 * An in-process MQTT broker for the tests (aedes, devDependency only;
 * docs/design/iot.md §15). Records what clients subscribe to and refuses,
 * but records, any publish from a client: Gardener must never publish.
 */

export interface TestBroker {
  port: number;
  aedes: Aedes;
  /** Topics each client id subscribed to, in order (every SUBSCRIBE, so resubscribes show twice). */
  subscriptions: Map<string, string[]>;
  /** Publishes attempted by clients (client id, topic). */
  clientPublishes: Array<{ clientId: string; topic: string }>;
  /** Client ids that connected (CONNACK accepted), in order. */
  connects: string[];
  /** Server-side publish (a device or retained config). */
  publish(topic: string, payload: string | Uint8Array, retain?: boolean): Promise<void>;
  close(): Promise<void>;
}

export async function startBroker(opts: { port?: number; authenticate?: (username?: string, password?: string) => boolean } = {}): Promise<TestBroker> {
  const subscriptions = new Map<string, string[]>();
  const clientPublishes: TestBroker["clientPublishes"] = [];
  const connects: string[] = [];
  const aedes = await Aedes.createBroker({
    authenticate: (_client: Client, username, password, done) => {
      if (!opts.authenticate || opts.authenticate(username, password?.toString())) return done(null, true);
      const err = new Error("Bad username or password") as AuthenticateError;
      err.returnCode = 4;
      done(err, null);
    },
    authorizePublish: (client, packet, callback) => {
      if (client) {
        clientPublishes.push({ clientId: client.id, topic: packet.topic });
        return callback(new Error("tests: clients may not publish"));
      }
      callback(null);
    },
  });
  aedes.on("subscribe", (subs, client) => {
    const list = subscriptions.get(client.id) ?? [];
    list.push(...subs.map((s) => s.topic));
    subscriptions.set(client.id, list);
  });
  aedes.on("clientReady", (client) => connects.push(client.id));
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    aedes.handle(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    aedes,
    subscriptions,
    clientPublishes,
    connects,
    publish: (topic, payload, retain = false) =>
      new Promise<void>((resolve, reject) => {
        aedes.publish(
          { cmd: "publish", topic, payload: typeof payload === "string" ? Buffer.from(payload) : Buffer.from(payload), qos: 0, retain, dup: false },
          (err) => (err ? reject(err) : resolve()),
        );
      }),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => aedes.close(() => resolve()));
    },
  };
}

/** Polls `cond` every 10 ms until it holds (or fails after `ms`). */
export async function waitFor(cond: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

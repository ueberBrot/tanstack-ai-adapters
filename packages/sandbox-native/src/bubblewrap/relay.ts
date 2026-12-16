import { relayPort } from "../net/reservedPorts.ts";

export const socketInside = "/run/tanstack-sandbox-proxy";

const relay = String.raw`
const fs = require("node:fs");
const net = require("node:net");
const [socket, port, ...bridges] = process.argv.slice(1);
for (const name of ["SIGHUP", "SIGINT", "SIGTERM", "SIGUSR1", "SIGUSR2"]) process.on(name, () => {});
const options = { allowHalfOpen: true };
const join = (a, b) => {
  a.on("error", () => b.destroy()).on("close", () => b.destroy());
  b.on("error", () => a.destroy()).on("close", () => a.destroy());
  a.pipe(b);
  b.pipe(a);
};
const open = (connected) => net.connect({ path: socket, ...options }, connected);
const listen = (at, serve) =>
  new Promise((done, fail) => {
    net.createServer(options, serve).on("error", fail).listen(at, "127.0.0.1", done);
  });
const tunnel = (bridge) => (client) => {
  const to = "127.0.0.1:" + bridge;
  const proxy = open(() => proxy.write("CONNECT " + to + " HTTP/1.1\r\nHost: " + to + "\r\n\r\n"));
  let head = Buffer.alloc(0);
  client.on("error", () => proxy.destroy());
  proxy.on("error", () => client.destroy());
  proxy.on("readable", function answer() {
    for (let chunk; (chunk = proxy.read()) !== null; ) {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) continue;
      proxy.off("readable", answer);
      if (head.toString("latin1", 9, 10) !== "2") return client.destroy();
      if (head.length > end + 4) proxy.unshift(head.subarray(end + 4));
      return join(client, proxy);
    }
  });
};
Promise.all([
  listen(+port, (client) => join(client, open())),
  ...bridges.map((bridge) => listen(+bridge, tunnel(+bridge))),
]).then(
  () => {
    fs.writeSync(1, "ok");
    fs.closeSync(1);
    fs.openSync("/dev/null", "w");
  },
  (error) => {
    console.error(String(error));
    process.exit(1);
  }
);
`;

export const relayFailure = "bubblewrap: the relay to the proxy did not start";

const startRelay = [
  '[ "$(',
  '(runtime="$1"; relay="$2"; shift 3; cd / && exec /usr/bin/env -i BUN_BE_BUN=1 ELECTRON_RUN_AS_NODE=1 "$runtime" -e "$relay" "$@") </dev/null 5>&- 6<&- &',
  `)" = ok ] || { echo "${relayFailure}" >&2; exit 125; }`,
].join("\n");

export const throughRelay = (
  guard: string,
  started: string,
  command: string,
  bridgePorts: readonly number[]
) => [
  `${guard}\n${startRelay}\n${started}\nexec /bin/sh -c "$3"`,
  "sh",
  process.execPath,
  relay,
  command,
  socketInside,
  String(relayPort),
  ...bridgePorts.map(String),
];

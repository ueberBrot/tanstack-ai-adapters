import { Buffer } from "node:buffer";
import { closeSync, openSync, writeSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { exit } from "node:process";

import { constVoid } from "effect/Function";

const [socketPath, port, ...bridges] = process.argv.slice(1);

if (socketPath === undefined || port === undefined) {
  throw new Error("Missing relay socket or port");
}

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM", "SIGUSR1", "SIGUSR2"]) {
  process.on(signal, constVoid);
}

const options = { allowHalfOpen: true };

const destroy = (socket: Socket) => () => {
  socket.destroy();
};

const join = (client: Socket, proxy: Socket) => {
  client.on("error", destroy(proxy)).on("close", destroy(proxy));

  proxy.on("error", destroy(client)).on("close", destroy(client));

  client.pipe(proxy);

  proxy.pipe(client);
};

const open = (connected?: () => void) =>
  connect({ path: socketPath, ...options }, connected);

const accept = (client: Socket, proxy: Socket, head: Buffer, end: number) => {
  if (head.toString("latin1", 9, 10) !== "2") {
    client.destroy();

    return;
  }

  if (head.length > end + 4) {
    proxy.unshift(head.subarray(end + 4));
  }

  join(client, proxy);
};

const tunnel = (bridge: number) => (client: Socket) => {
  const to = `127.0.0.1:${bridge}`;

  const proxy = open(() => {
    proxy.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`);
  });

  let head = Buffer.alloc(0);

  client.on("error", destroy(proxy));

  proxy.on("error", destroy(client));

  proxy.on("readable", function answer() {
    for (
      let chunk: unknown = proxy.read();
      Buffer.isBuffer(chunk);
      chunk = proxy.read()
    ) {
      head = Buffer.concat([head, chunk]);

      const end = head.indexOf("\r\n\r\n");

      if (end !== -1) {
        proxy.off("readable", answer);

        accept(client, proxy, head, end);

        return;
      }
    }
  });
};

let pending = bridges.length + 1;

const ready = () => {
  pending -= 1;

  if (pending === 0) {
    writeSync(1, "ok");

    closeSync(1);

    openSync("/dev/null", "w");
  }
};

const listen = (at: number, serve: (client: Socket) => void) => {
  const server = createServer(options, serve);

  server.on("error", (error) => {
    if (!server.listening && pending > 0) {
      writeSync(2, `${String(error)}\n`);

      exit(1);
    }
  });

  server.listen(at, "127.0.0.1", ready);
};

listen(Number(port), (client) => {
  join(client, open());
});

for (const bridge of bridges.map(Number)) {
  listen(bridge, tunnel(bridge));
}

import { Buffer } from "node:buffer";
import { closeSync, openSync, writeSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { exit } from "node:process";

import { constVoid } from "effect/Function";

const [socketPath, port, portsPath, ...bridges] = process.argv.slice(1);

if (socketPath === undefined || port === undefined || portsPath === undefined) {
  throw new Error("Missing relay socket or port");
}

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM", "SIGUSR1", "SIGUSR2"]) {
  process.on(signal, constVoid);
}

const options = { allowHalfOpen: true };

const messageEnd = "\r\n\r\n";

const loopback = ["127.0.0.1", "::1"];

const destroy = (socket: Socket) => () => {
  socket.destroy();
};

const endWith = (socket: Socket, other: Socket) => {
  socket.on("error", destroy(other)).on("close", () => {
    if (!(other.readableEnded && other.writableEnded)) {
      other.destroy();
    }
  });
};

const join = (client: Socket, proxy: Socket) => {
  endWith(client, proxy);

  endWith(proxy, client);

  client.pipe(proxy);

  proxy.pipe(client);
};

const open = (connected?: () => void) =>
  connect({ path: socketPath, ...options }, connected);

const isAccepted = (head: Buffer) => head.toString("latin1", 9, 10) === "2";

const tunnel = (bridge: number) => (client: Socket) => {
  const to = `127.0.0.1:${bridge}`;

  const proxy = open(() => {
    proxy.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}${messageEnd}`);
  });

  let head = Buffer.alloc(0);

  const refuse = () => {
    client.destroy();

    proxy.destroy();
  };

  client.on("error", refuse);

  proxy.on("error", refuse).on("end", refuse);

  proxy.on("readable", function answer() {
    for (
      let chunk: unknown = proxy.read();
      Buffer.isBuffer(chunk);
      chunk = proxy.read()
    ) {
      head = Buffer.concat([head, chunk]);

      const end = head.indexOf(messageEnd);

      if (end !== -1) {
        proxy.off("readable", answer).off("end", refuse);

        if (isAccepted(head)) {
          proxy.unshift(head.subarray(end + messageEnd.length));

          join(client, proxy);
        } else {
          refuse();
        }

        return;
      }
    }
  });
};

let pending = bridges.length + (portsPath === "" ? 1 : 2);

const ready = () => {
  pending -= 1;

  if (pending === 0) {
    writeSync(1, "ok");

    closeSync(1);

    openSync("/dev/null", "w");
  }
};

const once = (run: () => void) => {
  let hasRun = false;

  return () => {
    if (!hasRun) {
      hasRun = true;

      run();
    }
  };
};

const failStart = (error: Error) => {
  if (pending > 0) {
    writeSync(2, `${String(error)}\n`);

    exit(1);
  }
};

const listen = (at: number, serve: (client: Socket) => void) => {
  const server = createServer(options, serve);

  server.on("error", (error) => {
    if (!server.listening) {
      failStart(error);
    }
  });

  server.listen(at, "127.0.0.1", ready);
};

listen(Number(port), (client) => {
  join(client, open());
});

const reach = (
  id: string,
  at: number,
  [host, ...others]: readonly string[],
  refuse: () => void
) => {
  if (host === undefined) {
    refuse();

    return;
  }

  const server = connect({ host, port: at, ...options });

  const tryNext = () => {
    reach(id, at, others, refuse);
  };

  server.once("error", tryNext).once("connect", () => {
    server.off("error", tryNext);

    const client = connect({ path: portsPath, ...options });

    client.write(`join ${id}${messageEnd}`);

    join(client, server);
  });
};

const answer = (control: Socket, message: string) => {
  const [word, id, at] = message.split(" ");

  if (word === "open" && id !== undefined) {
    reach(id, Number(at), loopback, () => {
      control.write(`refused ${id}${messageEnd}`);
    });
  }
};

const servePorts = () => {
  const control = connect({ path: portsPath });

  let received = "";

  const start = once(ready);

  control.write(`relay${messageEnd}`);

  control
    .setEncoding("latin1")
    .on("error", failStart)
    .once("data", start)
    .once("close", start)
    .on("data", (text) => {
      const messages = `${received}${String(text)}`.split(messageEnd);

      received = messages.pop() ?? "";

      for (const message of messages) {
        answer(control, message);
      }
    });
};

if (portsPath !== "") {
  servePorts();
}

for (const bridge of bridges.map(Number)) {
  listen(bridge, tunnel(bridge));
}

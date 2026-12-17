import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";

export const isOwnAddress = (address: NetAddress.IpAddress) => {
  const host = NetAddress.formatIp(address);

  return NodeSocketServer.make({ host, port: 0 }).pipe(
    Effect.flatMap(({ address: bound }) =>
      NodeSocket.makeNet({
        host,
        openTimeout: "1 second",
        port: bound._tag === "UnixPathAddress" ? 0 : bound.port,
      })
    ),
    Effect.flatMap(Socket.readerBytes),
    Effect.scoped,
    Effect.isSuccess
  );
};

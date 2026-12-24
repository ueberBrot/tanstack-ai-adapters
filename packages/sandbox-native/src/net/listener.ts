import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type * as SocketServer from "effect/socket/SocketServer";

import { publishedPorts, reservedPorts } from "./reservedPorts.ts";

export type Listener =
  | { readonly _tag: "Tcp" }
  | { readonly _tag: "Unix"; readonly path: string };

export const Listeners = Data.taggedEnum<Listener>();

export type Listen = (
  listener: Listener
) => Effect.Effect<
  SocketServer.SocketServer["Service"],
  SocketServer.SocketServerError,
  Scope.Scope
>;

export const listenOnLoopback: Listen = (listener) =>
  NodeSocketServer.make(
    Listeners.$is("Tcp")(listener)
      ? { allowHalfOpen: true, host: "127.0.0.1", port: 0 }
      : { allowHalfOpen: true, path: listener.path }
  );

export const holdPort = (port: number, socket: Scope.Scope) =>
  Effect.sync(() => {
    const isFree = !publishedPorts.has(port);

    if (isFree) {
      reservedPorts.add(port);
    }

    return isFree;
  }).pipe(
    Effect.tap((isHeld) =>
      isHeld
        ? Scope.addFinalizer(
            socket,
            Effect.sync(() => {
              reservedPorts.delete(port);
            })
          )
        : Effect.void
    )
  );

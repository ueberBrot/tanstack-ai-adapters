import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as UserDirectories from "effect/persistence/UserDirectories";

import { Authority } from "../net/authority.ts";
import { SharedProxy } from "../net/sharedProxy.ts";
import type { Platform } from "../platform/platform.ts";
import { Locks } from "./locks.ts";

const files = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const host = Layer.mergeAll(
  files,
  UserDirectories.layer,
  NodeChildProcessSpawner.layer.pipe(Layer.provide(files))
);

export type Host = Layer.Success<typeof host>;

export type PlatformLayer = Layer.Layer<Platform, never, Host>;

export type Services = Authority | Host | Locks | Platform | SharedProxy;

export type Runtime = ManagedRuntime.ManagedRuntime<Services, never>;

export const runWith =
  (runtime: Runtime) =>
  async <A, E>(effect: Effect.Effect<A, E, Services>, signal?: AbortSignal) => {
    signal?.throwIfAborted();

    try {
      return await runtime.runPromise(
        effect,
        signal === undefined ? undefined : { signal }
      );
    } catch (error) {
      throw signal?.aborted === true ? signal.reason : error;
    }
  };

export const startRuntime = (platform: PlatformLayer) => {
  const runtime: Runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Authority.layer,
      SharedProxy.layer,
      Locks.layer,
      platform
    ).pipe(Layer.provideMerge(host))
  );

  return { run: runWith(runtime), runtime };
};

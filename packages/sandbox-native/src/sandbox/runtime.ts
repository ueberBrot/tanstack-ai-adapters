import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as UserDirectories from "effect/persistence/UserDirectories";

import { makeSharedProxy } from "../net/sharedProxy.ts";
import type { SharedProxy } from "../net/sharedProxy.ts";
import { locksLayer } from "./locks.ts";

export class ProxyService extends Context.Service<ProxyService, SharedProxy>()(
  "@ueberbrot/tanstack-ai-sandbox-native/ProxyService"
) {}

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const services = Layer.mergeAll(
  platform,
  UserDirectories.layer,
  NodeChildProcessSpawner.layer.pipe(Layer.provide(platform)),
  Layer.effect(ProxyService, makeSharedProxy()),
  locksLayer
);

export type Services = Layer.Success<typeof services>;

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

export const startRuntime = () => {
  const runtime: Runtime = ManagedRuntime.make(services);

  return { run: runWith(runtime), runtime };
};

import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import type * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Inspectable from "effect/Inspectable";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Predicate from "effect/Predicate";

import { SharedProxy } from "../net/sharedProxy.ts";
import type { SandboxConfig } from "../platform/options.ts";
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

export type Services = Host | Locks | Platform | SharedProxy;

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

const ownMessageOf = (error: Error) => {
  if (error.message !== "") {
    return error.message;
  }

  return Predicate.hasProperty(error, "code") ? String(error.code) : error.name;
};

const messageOf = (error: Error): string =>
  Predicate.isError(error.cause)
    ? `${ownMessageOf(error)}: ${messageOf(error.cause)}`
    : ownMessageOf(error);

const textOf = (message: Logger.Options<unknown>["message"]) =>
  Arr.ensure(message)
    .map((part) => Inspectable.toStringUnknown(part))
    .join(" ");

const warnThrough = (logger: NonNullable<SandboxConfig["logger"]>) =>
  Logger.make(({ cause, message }) => {
    const warn = async () => {
      const errors = Cause.prettyErrors(cause);

      await logger.warn(
        textOf(message),
        errors.length === 0
          ? undefined
          : { error: errors.map(messageOf).join("\n") }
      );
    };

    warn().catch(Fn.constVoid);
  });

export const startRuntime = (
  platform: PlatformLayer,
  logger?: SandboxConfig["logger"]
) => {
  const loggers =
    logger === undefined ? Layer.empty : Logger.layer([warnThrough(logger)]);

  const runtime: Runtime = ManagedRuntime.make(
    Layer.mergeAll(SharedProxy.layer, Locks.layer, platform).pipe(
      Layer.provideMerge(Layer.merge(host, loggers))
    )
  );

  return { run: runWith(runtime), runtime };
};

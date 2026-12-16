import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Platform } from "../platform/platform.ts";
import type { WorkspacePaths } from "./files.ts";

const watchRecursively = (root: string) =>
  Effect.gen(function* startWatching() {
    const platform = yield* Platform;
    const events = yield* PubSub.unbounded<FileSystem.WatchEvent>();
    const ready = yield* Deferred.make<boolean>();

    const watching = yield* platform
      .watch(root, () => {
        Deferred.doneUnsafe(ready, Effect.succeed(true));
      })
      .pipe(
        Stream.runForEach((event) => PubSub.publish(events, event)),
        Effect.forkScoped
      );

    yield* Deferred.await(ready).pipe(Effect.raceFirst(Fiber.join(watching)));

    return events;
  });

export type OnChange = (event: FileSystem.WatchEvent) => void;

const reportIn =
  ({ watchedPath }: WorkspacePaths, folder: string, onChange: OnChange) =>
  (event: FileSystem.WatchEvent) =>
    Effect.sync(() => {
      const path = watchedPath(folder, event.path);

      if (Option.isSome(path)) {
        onChange({ ...event, path: path.value });
      }
    });

type Roots = RcMap.RcMap<
  string,
  PubSub.PubSub<FileSystem.WatchEvent>,
  Effect.Error<ReturnType<typeof watchRecursively>>
>;

const listen = (
  roots: Roots,
  watchRoot: string,
  report: (event: FileSystem.WatchEvent) => Effect.Effect<void>
) =>
  Effect.gen(function* listenToRoot() {
    const events = yield* RcMap.get(roots, watchRoot);
    const subscription = yield* PubSub.subscribe(events);

    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach(report),
      Effect.forkScoped
    );
  });

const watchFolder = (
  commands: Scope.Scope,
  roots: Roots,
  paths: WorkspacePaths,
  folder: string,
  onChange: OnChange
) =>
  Effect.gen(function* watch() {
    const watchRoot = paths.watchRootOf(folder);
    const watchScope = yield* Scope.fork(commands, "sequential");

    const closeOnFailure = Effect.onError((cause: Cause.Cause<unknown>) =>
      Scope.close(watchScope, Exit.failCause(cause))
    );

    yield* listen(roots, watchRoot, reportIn(paths, folder, onChange)).pipe(
      Scope.provide(watchScope),
      closeOnFailure
    );

    return { stop: Scope.close(watchScope, Exit.void) };
  });

export const makeFolderWatch = (commands: Scope.Scope, paths: WorkspacePaths) =>
  Effect.gen(function* folderWatch() {
    const roots = yield* RcMap.make({ lookup: watchRecursively });

    return (folder: string, onChange: OnChange) =>
      watchFolder(commands, roots, paths, folder, onChange);
  });

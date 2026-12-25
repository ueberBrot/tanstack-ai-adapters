import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Platform } from "../platform/platform.ts";
import type { RulesRefused } from "../platform/rules.ts";
import type { WorkspacePaths } from "./workspacePaths.ts";

class WatcherEnded extends Data.TaggedError("WatcherEnded")<{
  readonly root: string;
}> {
  override get message() {
    return `fs.watch of ${JSON.stringify(this.root)}: its watcher ended`;
  }
}

type WatchError = PlatformError | RulesRefused | WatcherEnded;

const watchRecursively = Effect.fnUntraced(function* startWatching(
  root: string,
  forget: Effect.Effect<void>
) {
  const platform = yield* Platform;
  const events = yield* PubSub.unbounded<FileSystem.WatchEvent>();
  const ready = yield* Deferred.make<boolean, WatchError>();
  const forgetOnce = yield* Effect.cached(forget);

  const ended = (cause: Cause.Cause<WatchError>) =>
    Deferred.failCause(ready, cause).pipe(
      Effect.flatMap((isEarly) =>
        isEarly
          ? Effect.void
          : forgetOnce.pipe(
              Effect.andThen(
                Effect.logWarning(
                  `fs.watch of ${JSON.stringify(root)} gets no more events, because its watcher ended. Call fs.watch again to get new ones`,
                  cause
                )
              )
            )
      )
    );

  yield* platform
    .watch(root, {
      onEnd: Effect.asVoid(Effect.when(forgetOnce, Deferred.isDone(ready))),
      onReady: () => {
        Deferred.doneUnsafe(ready, Exit.succeed(true));
      },
    })
    .pipe(
      Stream.runIntoPubSub(events),
      Effect.andThen(Effect.fail(new WatcherEnded({ root }))),
      Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), ended),
      Effect.forkScoped
    );

  yield* Deferred.await(ready);

  return events;
});

export type OnChange = (event: FileSystem.WatchEvent) => Promise<void> | void;

const reportIn =
  ({ watchedPath }: WorkspacePaths, folder: string, onChange: OnChange) =>
  (event: FileSystem.WatchEvent) =>
    Effect.tryPromise(async () => {
      const path = watchedPath(folder, event.path);

      if (Option.isSome(path)) {
        await onChange({ ...event, path: path.value });
      }
    }).pipe(
      Effect.catch(({ cause }) =>
        Effect.logWarning("fs.watch callback failed", Cause.fail(cause))
      )
    );

type Roots = RcMap.RcMap<
  string,
  PubSub.PubSub<FileSystem.WatchEvent>,
  Effect.Error<ReturnType<typeof watchRecursively>>
>;

const listen = Effect.fnUntraced(function* listenToRoot(
  roots: Roots,
  watchRoot: string,
  report: (event: FileSystem.WatchEvent) => Effect.Effect<void>
) {
  const events = yield* RcMap.get(roots, watchRoot);
  const subscription = yield* PubSub.subscribe(events);

  yield* Stream.fromSubscription(subscription).pipe(
    Stream.runForEach((event) =>
      Effect.forkScoped(report(event), { startImmediately: true })
    ),
    Effect.forkScoped
  );
});

const watchFolder = Effect.fnUntraced(function* watch(
  commands: Scope.Scope,
  roots: Roots,
  paths: WorkspacePaths,
  folder: string,
  onChange: OnChange
) {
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

export const createFolderWatch = Effect.fnUntraced(function* folderWatch(
  commands: Scope.Scope,
  paths: WorkspacePaths
) {
  const roots: Roots = yield* RcMap.make({
    lookup: (root: string) =>
      watchRecursively(root, RcMap.invalidate(roots, root)),
  });

  return (folder: string, onChange: OnChange) =>
    watchFolder(commands, roots, paths, folder, onChange);
});

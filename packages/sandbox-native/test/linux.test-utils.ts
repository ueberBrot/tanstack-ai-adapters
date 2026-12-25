import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { bubblewrapSandbox, withBubblewrapBridge } from "../src/Bubblewrap.ts";
import { launch } from "../src/bubblewrap/launch.ts";
import { decodeOptions } from "../src/bubblewrap/options.ts";
import { layer, name } from "../src/bubblewrap/platform.ts";
import { quote, state } from "./native.test-utils.ts";
import type { NativePlatform } from "./native.test-utils.ts";

const host = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
);

const recordFile = (word: string) =>
  `${quote(state)}/"$(basename ${word})".json`;

export const onLinux: NativePlatform = {
  decodeOptions,
  layer,
  name,
  bare: [
    "/usr/bin/bwrap",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--unshare-all",
    process.execPath,
    "-e",
    "0",
  ],
  bridge: withBubblewrapBridge,
  copyRecord: (fromWord, toWord) =>
    `cp ${recordFile(fromWord)} ${recordFile(toWord)}`,
  linkMode: 0o12_0777,
  lock: (word) => `sudo -n chattr +i ${word}`,
  lockFully: (word) => `chmod 000 ${word}`,
  readRecord: (word) => `cat ${recordFile(word)}`,
  removeRecord: (word) => `rm ${recordFile(word)}`,
  sandbox: bubblewrapSandbox,
  protect: (word) => `chmod 444 ${word}`,
  refused: {
    outside: /Read-only file system|Directory nonexistent/u,
    read: /Permission denied|No such file or directory/gu,
    write: /Read-only file system|Permission denied/u,
  },
  underRules: (writable, writeDenied) => (command, surroundings) =>
    launch({
      plan: {
        allowWrite: [],
        everything: false,
        hostPath: "",
        waypoints: [],
        otherSandboxes: [],
        readable: [],
        sockets: [],
        unreadable: [],
        writable,
        writeDenied,
      },
      script: (guard, started) => [
        `${guard}\n${started}\nexec "$@"`,
        "sh",
        ...command,
      ],
      surroundings,
    }).pipe(Effect.provide(host)),
  stick: (word) => `sudo -n chattr +i ${word}`,
  unlock: (word) => `sudo -n chattr -R -i ${word}`,
  unprotect: (word) => `chmod 644 ${word}`,
  writeRecord: (word, record) =>
    `printf %s ${quote(record)} > ${recordFile(word)}`,
};

import { Networks } from "../src/platform/network.ts";
import { seatbeltSandbox, withSeatbeltBridge } from "../src/Seatbelt.ts";
import { decodeOptions } from "../src/seatbelt/options.ts";
import { layer, name, underProfile } from "../src/seatbelt/platform.ts";
import { seatbeltProfile } from "../src/seatbelt/profile.ts";
import { recordAttribute } from "../src/seatbelt/record.ts";
import { quote } from "./native.test-utils.ts";
import type { NativePlatform } from "./native.test-utils.ts";

const xattr = "/usr/bin/xattr";

export const onMacos: NativePlatform = {
  decodeOptions,
  layer,
  name,
  bare: [
    "/usr/bin/sandbox-exec",
    "-p",
    "(version 1)(allow default)",
    "/bin/sh",
    "-c",
    "true",
  ],
  bridge: withSeatbeltBridge,
  copyRecord: (fromWord, toWord) =>
    `${xattr} -w -s ${recordAttribute} "$(${xattr} -p -s ${recordAttribute} ${fromWord})" ${toWord}`,
  linkMode: 0o12_0755,
  lock: (word) => `chflags uchg ${word}`,
  lockFully: (word) =>
    `chmod +a "everyone deny delete" ${word} && chflags uchg ${word}`,
  readRecord: (word) => `${xattr} -p -s ${recordAttribute} ${word}`,
  removeRecord: (word) => `${xattr} -c ${word}`,
  sandbox: seatbeltSandbox,
  protect: (word) => `chflags uchg ${word}`,
  refused: {
    outside: /Operation not permitted/u,
    read: /Operation not permitted/gu,
    write: /Operation not permitted/u,
  },
  underRules: (writable, writeDenied) =>
    underProfile(
      seatbeltProfile({
        allowWrite: [],
        keychain: false,
        waypoints: [],
        network: Networks.Offline(),
        pinned: [],
        sockets: [],
        trustd: false,
        unreadable: [],
        writable,
        writeDenied,
      })
    ),
  stick: (word) => `ln ${word} ${word}.twin && chflags uchg ${word}`,
  unlock: (word) =>
    `chflags -R nouchg ${word} && find ${word} -exec chmod -hN {} +`,
  unprotect: (word) => `chflags nouchg ${word}`,
  writeRecord: (word, record) =>
    `${xattr} -w -s ${recordAttribute} ${quote(record)} ${word}`,
};

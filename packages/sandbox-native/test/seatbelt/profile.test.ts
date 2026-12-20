import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { fileCommandRunner, shell } from "../../src/platform/fileCommand.ts";
import { Networks } from "../../src/platform/network.ts";
import type { ProfileInput } from "../../src/platform/rules.ts";
import { underProfile } from "../../src/seatbelt/platform.ts";
import { seatbeltProfile } from "../../src/seatbelt/profile.ts";
import { hostWithPlatform } from "../sandbox.test-utils.ts";

const emptyProfile = {
  allowWrite: [],
  keychain: false,
  waypoints: [],
  network: Networks.Offline(),
  pinned: [],
  sockets: [],
  trustd: false,
  unreadable: [],
  writable: [],
  writeDenied: { except: [], paths: [], patterns: [], roots: [] },
} satisfies ProfileInput;

const TrickyName = Schema.Array(
  Schema.Literals([
    "a",
    " ",
    '"',
    "\\",
    "(",
    ")",
    ";",
    "#|",
    "|#",
    "\n",
    "\t",
    "é",
    "😀",
    "\\x41",
    '")(allow default)(literal "',
  ])
).check(Schema.isMinLength(1), Schema.isMaxLength(8));

const usesOfFolders = ([
  writable,
  secret,
  denied,
]: readonly (readonly string[])[]) =>
  Effect.scoped(
    Effect.gen(function* useFolders() {
      const fs = yield* FileSystem.FileSystem;

      const outside = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-paths-" })
      );

      const folder = `${outside}/w${writable?.join("")}`;
      const unreadable = `${folder}/up/s${secret?.join("")}`;
      const kept = `${folder}/held/d${denied?.join("")}`;

      yield* Effect.forEach(
        [unreadable, kept],
        (path) => fs.makeDirectory(path, { recursive: true }),
        { discard: true }
      );

      yield* fs.writeFileString(`${unreadable}/file`, "secret");

      const profile = seatbeltProfile({
        ...emptyProfile,
        allowWrite: [folder],
        pinned: [folder],
        sockets: [folder],
        unreadable: [unreadable],
        writable: [folder],
        writeDenied: {
          except: [unreadable],
          paths: [kept],
          patterns: ["kept"],
          roots: [folder],
        },
      });

      const { stdout } = yield* fileCommandRunner(
        underProfile(profile),
        "/"
      )(
        shell(
          'mv "$1/up" "$1/moved" && echo moved; mv "$1/held" "$1/free" && echo moved; cat "$2/file"; for at in "$@"; do echo x > "$at/new" && echo "wrote $#"; shift; done; :',
          [folder, unreadable, kept, outside]
        )
      );

      return new TextDecoder().decode(stdout) === "wrote 4\n";
    })
  );

describe("the Seatbelt profile", () => {
  it("names the securityd service only with the keychain option", () => {
    const service = '"com.apple.securityd.xpc"';

    expect(seatbeltProfile(emptyProfile)).not.toContain(service);

    expect(seatbeltProfile({ ...emptyProfile, keychain: true })).toContain(
      service
    );
  });
});

const lookUpDataProtectionKeychain = `
  ObjC.bindFunction("mach_task_self", ["int", []]);
  ObjC.bindFunction("task_get_special_port", ["int", ["int", "int", "int *"]]);
  ObjC.bindFunction("bootstrap_look_up", ["int", ["int", "char *", "int *"]]);
  const bootstrapPort = 4;
  const launchd = Ref("int");
  $.task_get_special_port($.mach_task_self(), bootstrapPort, launchd);
  $.bootstrap_look_up(launchd[0], "com.apple.securityd.xpc", Ref("int"));
`;

const lookUps = { denied: "1100\n", found: "0\n" };

const lookUpWith = Effect.fnUntraced(function* lookUpWith(keychain: boolean) {
  const { stdout } = yield* fileCommandRunner(
    underProfile(seatbeltProfile({ ...emptyProfile, keychain })),
    "/"
  )(["osascript", "-l", "JavaScript", "-e", lookUpDataProtectionKeychain]);

  return new TextDecoder().decode(stdout);
});

const FolderName = Schema.Literals([
  "work",
  "tanstack-sandbox-Ab12Cd",
  "TANSTACK-SANDBOX-ab12cd",
  "tanstack-sandbox-Ab12C",
  "tanstack-sandbox-Ab12Cd7",
]);

const isSandboxFolderName = (name: string) =>
  /^tanstack-sandbox-[\da-z]{6}$/iu.test(name);

const NamesCase = Schema.Tuple([
  Schema.Array(FolderName).check(Schema.isMaxLength(2)),
  Schema.Array(FolderName).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
]);

const casesPerRun = 8;

const writesBelowEntry = ([entryNames, belowNames]: typeof NamesCase.Type) =>
  Effect.scoped(
    Effect.gen(function* writeBelowEntry() {
      const fs = yield* FileSystem.FileSystem;

      const run = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "seatbelt-names-" })
      );

      const entry = [run, ...entryNames].join("/");

      yield* fs.makeDirectory(entry, { recursive: true });

      const profile = seatbeltProfile({ ...emptyProfile, allowWrite: [entry] });

      const { exitCode } = yield* fileCommandRunner(
        underProfile(profile),
        "/"
      )(
        shell('mkdir -p -- "$1" && echo x > "$1/written"', [
          [entry, ...belowNames].join("/"),
        ])
      );

      const denied = belowNames.findIndex(isSandboxFolderName);

      const made =
        denied === -1
          ? [...belowNames, "written"]
          : belowNames.slice(0, denied);

      const left = yield* fs.readDirectory(entry, { recursive: true });

      return (
        (exitCode === 0) === (denied === -1) &&
        left.join("\n") ===
          made.map((_name, at) => made.slice(0, at + 1).join("/")).join("\n")
      );
    })
  );

describe.skipIf(process.platform !== "darwin")(
  "the Seatbelt profile under sandbox-exec",
  () => {
    it.effect(
      "lets commands reach the data protection Keychain only with the keychain option",
      Effect.fnUntraced(function* reachesTheKeychain() {
        const seen = yield* Effect.all({
          with: lookUpWith(true),
          without: lookUpWith(false),
        }).pipe(Effect.provide(hostWithPlatform));

        expect(seen).toStrictEqual({
          with: lookUps.found,
          without: lookUps.denied,
        });
      })
    );

    it.effect.prop(
      "keeps every folder under its own rules, whatever its name contains",
      [
        Schema.Array(Schema.Tuple([TrickyName, TrickyName, TrickyName])).check(
          Schema.isMinLength(casesPerRun),
          Schema.isMaxLength(casesPerRun)
        ),
      ],
      ([cases]) =>
        Effect.forEach(cases, usesOfFolders, {
          concurrency: casesPerRun,
        }).pipe(
          Effect.map((held) => held.every(Boolean)),
          Effect.provide(hostWithPlatform)
        ),
      { arbitrary: { runs: 5 } }
    );

    it.effect.prop(
      "denies writes to every folder named like a sandbox folder below a filesystem.allowWrite entry, but not to the entry or the folders above it",
      [
        Schema.Array(NamesCase).check(
          Schema.isMinLength(casesPerRun),
          Schema.isMaxLength(casesPerRun)
        ),
      ],
      ([cases]) =>
        Effect.forEach(cases, writesBelowEntry, {
          concurrency: casesPerRun,
        }).pipe(
          Effect.map((held) => held.every(Boolean)),
          Effect.provide(hostWithPlatform)
        ),
      { arbitrary: { runs: 5 } }
    );
  }
);

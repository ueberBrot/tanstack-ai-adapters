import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { sbplString, seatbeltProfile } from "../../src/profile.ts";
import { fileCommandRunner, shell } from "../../src/sandbox/file-command.ts";
import { hostWithCommands } from "./seatbelt.test-utils.ts";

type Expression =
  | { readonly _tag: "List"; readonly items: readonly Expression[] }
  | { readonly _tag: "String"; readonly value: string }
  | { readonly _tag: "Symbol"; readonly value: string };

const readString = (text: string, start: number) => {
  let value = "";
  let index = start + 1;

  while (text[index] !== '"') {
    if (index >= text.length) {
      throw new SyntaxError("unterminated string");
    }

    if (text[index] === "\\") {
      index += 1;
    }

    value += text[index];

    index += 1;
  }

  return { end: index + 1, value };
};

const readSymbol = (text: string, start: number) => {
  let end = start;

  while (end < text.length && !/[\s()"]/u.test(text.charAt(end))) {
    end += 1;
  }

  return { end, value: text.slice(start, end) };
};

const parseSbpl = (text: string) => {
  const stack: Expression[][] = [[]];
  let index = 0;

  const top = () => stack.at(-1) ?? [];

  while (index < text.length) {
    const character = text.charAt(index);

    if (/\s/u.test(character)) {
      index += 1;
    } else if (character === "(") {
      stack.push([]);

      index += 1;
    } else if (character === ")") {
      const items = stack.pop() ?? [];

      top().push({ _tag: "List", items });

      index += 1;
    } else if (character === '"') {
      const { end, value } = readString(text, index);

      top().push({ _tag: "String", value });

      index = end;
    } else {
      const { end, value } = readSymbol(text, index);

      top().push({ _tag: "Symbol", value });

      index = end;
    }
  }

  if (stack.length !== 1) {
    throw new SyntaxError("unbalanced parentheses");
  }

  return top();
};

const symbolsOf = (expression: Expression) =>
  expression._tag === "List"
    ? expression.items.flatMap((item) =>
        item._tag === "Symbol" ? [item.value] : []
      )
    : [];

const stringsIn = (expression: Expression): string[] => {
  if (expression._tag === "String") {
    return [expression.value];
  }

  return expression._tag === "List" ? expression.items.flatMap(stringsIn) : [];
};

const symbolsIn = (expression: Expression): string[] => {
  if (expression._tag === "Symbol") {
    return [expression.value];
  }

  return expression._tag === "List" ? expression.items.flatMap(symbolsIn) : [];
};

const formWith = (forms: readonly Expression[], head: string) =>
  forms.find((form) => symbolsOf(form).join(" ") === head);

const Tricky = Schema.Literals([
  "a",
  "/",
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
]);

const PathText = Schema.Array(Tricky).check(Schema.isMinLength(1));

const Paths = Schema.Array(PathText).check(Schema.isMaxLength(4));

const Port = Schema.Int.check(
  Schema.isBetween({ maximum: 65_535, minimum: 1 })
);

const toPath = (parts: readonly string[]) => `/${parts.join("")}`;

const lookups = (keychain: boolean) =>
  parseSbpl(
    seatbeltProfile({
      allowWrite: [],
      network: { _tag: "Offline" },
      linkFree: [],
      pinned: [],
      sockets: [],
      unreadable: [],
      writable: [],
      writeDenied: { except: [], paths: [], patterns: [], roots: [] },
      keychain,
    })
  )
    .filter((form) => symbolsOf(form).join(" ") === "allow mach-lookup")
    .flatMap(stringsIn);

describe("SBPL strings", () => {
  it.prop(
    "reading the literal back gives the text and ends at its closing quote",
    [PathText],
    ([parts]) => {
      const text = parts.join("");
      const literal = sbplString(text);

      return (
        readString(`${literal})`, 0).value === text &&
        readString(`${literal})`, 0).end === literal.length
      );
    }
  );
});

describe("the Seatbelt profile", () => {
  it.prop(
    "keeps every path inside its own rule, whatever the path contains",
    [Paths, Paths, Paths, Paths, Port],
    ([writableParts, socketParts, unreadableParts, deniedParts, proxyPort]) => {
      const writable = writableParts.map(toPath);
      const sockets = socketParts.map(toPath);
      const unreadable = unreadableParts.map(toPath);
      const denied = deniedParts.map(toPath);

      const forms = parseSbpl(
        seatbeltProfile({
          allowWrite: [],
          keychain: false,
          linkFree: [],
          pinned: [],
          network: { _tag: "Proxy", localBinding: false, port: proxyPort },
          writeDenied: { except: [], paths: denied, patterns: [], roots: [] },
          sockets,
          unreadable,
          writable,
        })
      );

      const heads = forms.map((form) => symbolsOf(form).join(" "));

      const stringsOf = (head: string) => {
        const form = formWith(forms, head);

        return form === undefined ? [] : stringsIn(form);
      };

      const networkStrings = forms
        .filter((_form, at) => heads[at]?.startsWith("allow network") === true)
        .flatMap(stringsIn);

      const pathsStayInTheirRules =
        stringsOf("allow file-write*").join("\0") === writable.join("\0") &&
        stringsOf("deny file-read* file-write*").join("\0") ===
          unreadable.join("\0") &&
        stringsOf("deny file-write*").join("\0") === denied.join("\0");

      return (
        !heads.includes("allow default") &&
        networkStrings.join("\0") ===
          [...sockets, ...sockets, `localhost:${proxyPort}`].join("\0") &&
        pathsStayInTheirRules
      );
    }
  );

  it.prop(
    "allows no network connection but unix sockets in its socket folders when the sandbox has no network",
    [Paths, Paths],
    ([socketParts, writableParts]) => {
      const forms = parseSbpl(
        seatbeltProfile({
          allowWrite: [],
          keychain: false,
          linkFree: [],
          pinned: [],
          network: { _tag: "Offline" },
          sockets: socketParts.map(toPath),
          unreadable: [],
          writable: writableParts.map(toPath),
          writeDenied: { except: [], paths: [], patterns: [], roots: [] },
        })
      );

      const sockets = new Set(socketParts.map(toPath));

      return forms
        .filter((form) => symbolsOf(form).join(" ").includes("network"))
        .every(
          (form) =>
            !symbolsIn(form).some((symbol) => symbol.startsWith("ip")) &&
            stringsIn(form).every((path) => sockets.has(path))
        );
    }
  );

  it.prop(
    "allows connections only to the proxy port",
    [Port],
    ([proxyPort]) => {
      const forms = parseSbpl(
        seatbeltProfile({
          allowWrite: [],
          keychain: false,
          linkFree: [],
          pinned: [],
          sockets: [],
          network: { _tag: "Proxy", localBinding: false, port: proxyPort },
          unreadable: [],
          writable: [],
          writeDenied: { except: [], paths: [], patterns: [], roots: [] },
        })
      );

      const endpoints = forms
        .filter((form) => symbolsOf(form).join(" ").startsWith("allow network"))
        .flatMap(stringsIn);

      return endpoints.join(",") === `localhost:${proxyPort}`;
    }
  );

  it("lets commands reach the data protection Keychain only with the keychain option", () => {
    expect(lookups(false)).not.toContain("com.apple.securityd.xpc");
    expect(lookups(true)).toContain("com.apple.securityd.xpc");
    expect(lookups(false)).toContain("com.apple.trustd.agent");
  });

  it("denies by default and allows reads before it denies the secrets", () => {
    const forms = parseSbpl(
      seatbeltProfile({
        allowWrite: [],
        keychain: false,
        linkFree: [],
        pinned: [],
        sockets: [],
        network: { _tag: "Proxy", localBinding: false, port: 4000 },
        unreadable: ["/Users/me/.ssh"],
        writable: ["/work"],
        writeDenied: { except: [], paths: [], patterns: [], roots: [] },
      })
    ).map((form) => symbolsOf(form).join(" "));

    expect(forms.slice(0, 2)).toStrictEqual(["version 1", "deny default"]);

    expect(forms.indexOf("allow file-read*")).toBeLessThan(
      forms.indexOf("deny file-read* file-write*")
    );

    expect(forms).toContain("deny file-write-unlink");
  });
});

const FolderName = Schema.Literals([
  "work",
  "tanstack-seatbelt-Ab12Cd",
  "TANSTACK-SEATBELT-ab12cd",
  "tanstack-seatbelt-Ab12C",
  "tanstack-seatbelt-Ab12Cd7",
]);

const isSandboxFolderName = (name: string) =>
  /^tanstack-seatbelt-[\da-z]{6}$/iu.test(name);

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

      const profile = seatbeltProfile({
        allowWrite: [entry],
        keychain: false,
        linkFree: [],
        network: { _tag: "Offline" },
        pinned: [],
        sockets: [],
        unreadable: [],
        writable: [],
        writeDenied: { except: [], paths: [], patterns: [], roots: [] },
      });

      const { exitCode } = yield* fileCommandRunner(
        profile,
        "/"
      )(
        shell('mkdir -p -- "$1" && echo x > "$1/written"', [
          [entry, ...belowNames].join("/"),
        ])
      );

      return (exitCode === 0) === !belowNames.some(isSandboxFolderName);
    })
  );

describe.skipIf(process.platform !== "darwin")(
  "the Seatbelt profile under sandbox-exec",
  () => {
    it.effect.prop(
      "denies writes to every folder named like a sandbox folder below a filesystem.allowWrite entry, but not to the entry or the folders above it",
      [
        Schema.Array(NamesCase).check(
          Schema.isMinLength(casesPerRun),
          Schema.isMaxLength(casesPerRun)
        ),
      ],
      ([cases]) =>
        Effect.all(cases.map(writesBelowEntry), {
          concurrency: casesPerRun,
        }).pipe(
          Effect.map((held) => held.every(Boolean)),
          Effect.provide(hostWithCommands)
        ),
      { arbitrary: { runs: 5 } }
    );
  }
);

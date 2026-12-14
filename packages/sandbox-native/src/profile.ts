import {
  recordAttribute,
  sandboxFolderNameLength,
  sandboxFolderPrefix,
} from "./sandbox-folder-name.ts";
import { patternRegex, prefixesOf, tailOf } from "./write-deny.ts";

export type Network =
  | { readonly _tag: "Offline" }
  | {
      readonly _tag: "Proxy";
      readonly localBinding: boolean;
      readonly port: number;
    };

export interface ProfileInput {
  readonly allowWrite: readonly string[];
  readonly keychain: boolean;
  readonly linkFree: readonly string[];
  readonly network: Network;
  readonly pinned: readonly string[];
  readonly writable: readonly string[];
  readonly unreadable: readonly string[];
  readonly writeDenied: {
    readonly except: readonly string[];
    readonly paths: readonly string[];
    readonly patterns: readonly string[];
    readonly roots: readonly string[];
  };
}

const backslash = "\\";
const quote = '"';

export const sbplString = (text: string) =>
  quote +
  text
    .replaceAll(backslash, backslash + backslash)
    .replaceAll(quote, backslash + quote) +
  quote;

const foldersAbove = (path: string) => {
  const parts = path.split("/").filter((part) => part.length > 0);

  return parts.map((_part, index) => `/${parts.slice(0, index).join("/")}`);
};

const rule = (head: string, filters: readonly string[]) =>
  filters.length === 0
    ? []
    : [`(${head}`, ...filters.map((filter) => `  ${filter}`), ")"];

const subpaths = (paths: readonly string[]) =>
  paths.map((path) => `(subpath ${sbplString(path)})`);

const literals = (paths: readonly string[]) =>
  paths.map((path) => `(literal ${sbplString(path)})`);

const systemRulesFromAnthropicSandboxRuntime = [
  "(allow process-exec)",
  "(allow process-fork)",
  "(allow process-info* (target same-sandbox))",
  "(allow signal (target same-sandbox))",
  "(allow mach-priv-task-port (target same-sandbox))",
  "(allow user-preference-read)",
  "(allow ipc-posix-shm)",
  "(allow ipc-posix-sem)",
  "(allow iokit-open",
  '  (iokit-registry-entry-class "IOSurfaceRootUserClient")',
  '  (iokit-user-client-class "IOSurfaceSendRight"))',
  "(allow iokit-get-properties)",
  "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
  "(allow sysctl-read)",
  '(allow sysctl-write (sysctl-name "kern.tcsm_enable"))',
  "(allow distributed-notification-post)",
];

const machServices = [
  "com.apple.audio.systemsoundserver",
  "com.apple.distributed_notifications@Uv3",
  "com.apple.FontObjectsServer",
  "com.apple.fonts",
  "com.apple.logd",
  "com.apple.lsd.mapdb",
  "com.apple.system.logger",
  "com.apple.system.notification_center",
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.system.opendirectoryd.membership",
  "com.apple.bsd.dirhelper",
  "com.apple.coreservices.launchservicesd",
  "com.apple.SecurityServer",
  "com.apple.trustd.agent",
];

const keychainServices = ["com.apple.securityd.xpc"];

const globalNames = (names: readonly string[]) =>
  names.map((name) => `(global-name ${sbplString(name)})`);

const keepInPlace = (pinned: readonly string[], linkFree: readonly string[]) =>
  rule(
    "deny file-write-unlink file-write-create",
    literals([
      ...new Set([
        ...pinned,
        ...[...pinned, ...linkFree].flatMap(foldersAbove),
      ]),
    ])
  );

const requireAll = "  (require-all";

const denyWrites = "deny file-write*";

const denyUnlink = "deny file-write-unlink";

const noLinksAt = (paths: readonly string[]) =>
  paths.length === 0
    ? []
    : [
        "(deny file-write-create",
        requireAll,
        "    (vnode-type SYMLINK)",
        "    (require-any",
        ...literals([...new Set(paths)]).map((filter) => `      ${filter}`),
        "    )))",
      ];

const nameCharacter = "[0-9A-Za-z]";

const folderCount = (path: string) =>
  path.split("/").filter((part) => part.length > 0).length;

const sandboxFolderBelow = (folder: string) =>
  `(regex #"^${"/[^/]+".repeat(folderCount(folder))}(/[^/]+)*/${sandboxFolderPrefix}${nameCharacter.repeat(sandboxFolderNameLength)}(/|$)")`;

const isBelow = (folder: string, path: string) =>
  foldersAbove(path).includes(folder);

const sandboxFoldersBelow = (
  allowWrite: readonly string[],
  writable: readonly string[]
) =>
  allowWrite.flatMap((entry) => [
    "(deny file-write*",
    requireAll,
    `    (subpath ${sbplString(entry)})`,
    `    ${sandboxFolderBelow(entry)}`,
    ...subpaths(
      [...allowWrite, ...writable].filter((path) => isBelow(entry, path))
    ).map((filter) => `    (require-not ${filter})`),
    "  ))",
  ]);

const scopedRule = (
  head: string,
  scope: readonly string[],
  filters: readonly string[]
) => [
  `(${head}`,
  requireAll,
  ...scope.map((filter) => `    ${filter}`),
  ...filters.map((filter) => `    ${filter}`),
  "  ))",
];

const regexFilter = (pattern: string) => `(regex #"${pattern}")`;

const patternRules = (
  root: string,
  pattern: string,
  outside: readonly string[]
) => {
  const depth = "/[^/]+".repeat(folderCount(root));
  const inRoot = [`(subpath ${sbplString(root)})`, ...outside];

  return [
    ...scopedRule(denyWrites, inRoot, [
      regexFilter(`^${depth}/${patternRegex(pattern)}(/|$)`),
    ]),
    ...prefixesOf(pattern).flatMap((prefix) =>
      scopedRule(denyUnlink, inRoot, [
        regexFilter(`^${depth}/${patternRegex(prefix)}$`),
      ])
    ),
  ];
};

const writeDeniedRules = (
  { except, paths, patterns, roots }: ProfileInput["writeDenied"],
  everyRoot: readonly string[]
) => {
  const outside = subpaths(except).map((filter) => `(require-not ${filter})`);
  const tails = [...new Set(patterns.flatMap(tailOf))];

  return [
    ...roots.flatMap((root) =>
      patterns
        .filter((pattern) => !tails.includes(pattern))
        .flatMap((pattern) => patternRules(root, pattern, outside))
    ),
    ...[...new Set([...everyRoot, ...roots])].flatMap((root) =>
      tails.flatMap((tail) => patternRules(root, tail, []))
    ),
    ...rule(denyUnlink, literals(patterns.length === 0 ? [] : roots)),
    ...rule(denyWrites, subpaths(paths)),
    ...rule(denyUnlink, literals([...new Set(paths.flatMap(foldersAbove))])),
  ];
};

const devices = [
  '(literal "/dev/null")',
  '(literal "/dev/zero")',
  '(literal "/dev/tty")',
  '(literal "/dev/stdout")',
  '(literal "/dev/stderr")',
  '(literal "/dev/dtracehelper")',
  '(subpath "/dev/fd")',
];

const outboundTo = (port: number) => {
  const endpoint = sbplString(["localhost", port].join(":"));

  return `(allow network-outbound (remote ip4 ${endpoint}))`;
};

const unixSockets = (folders: readonly string[]) => [
  "(allow system-socket (socket-domain AF_UNIX))",
  ...rule(
    "allow network-bind",
    folders.map(
      (folder) => `(local unix-socket (subpath ${sbplString(folder)}))`
    )
  ),
  ...rule(
    "allow network-outbound",
    folders.map(
      (folder) => `(remote unix-socket (subpath ${sbplString(folder)}))`
    )
  ),
];

const networkRules = (network: Network) => {
  if (network._tag === "Offline") {
    return [];
  }

  return network.localBinding
    ? [
        '(allow network-bind (local ip "localhost:*"))',
        '(allow network-inbound (local ip "localhost:*"))',
        '(allow network-outbound (remote ip "localhost:*"))',
      ]
    : [outboundTo(network.port)];
};

export const seatbeltProfile = ({
  allowWrite,
  keychain,
  linkFree,
  network,
  pinned,
  unreadable,
  writable,
  writeDenied,
}: ProfileInput) =>
  [
    "(version 1)",
    "(deny default)",
    ...systemRulesFromAnthropicSandboxRuntime,
    ...rule(
      "allow mach-lookup",
      globalNames([...machServices, ...(keychain ? keychainServices : [])])
    ),
    "(allow file-read*)",
    ...rule("allow file-write*", subpaths([...writable, ...allowWrite])),
    ...sandboxFoldersBelow(allowWrite, writable),
    ...writeDeniedRules(writeDenied, [...writable, ...allowWrite]),
    `(deny file-write-xattr (xattr ${sbplString(recordAttribute)}))`,
    ...keepInPlace(pinned, linkFree),
    ...noLinksAt(linkFree),
    ...rule("allow file-read* file-write-data file-ioctl", devices),
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(
      denyUnlink,
      literals([...new Set(unreadable.flatMap(foldersAbove))])
    ),
    ...unixSockets(writable),
    ...networkRules(network),
    "",
  ].join("\n");

export interface FileProfileInput {
  readonly folders: readonly string[];
  readonly kept?:
    | {
        readonly patterns: readonly string[];
        readonly root: string;
      }
    | undefined;
  readonly linkFree: readonly string[];
  readonly pinned: readonly string[];
  readonly unreadable: readonly string[];
}

const keptMatches = ({
  patterns,
  root,
}: NonNullable<FileProfileInput["kept"]>) =>
  [...new Set(patterns.flatMap(tailOf))].flatMap((tail) =>
    patternRules(root, tail, [])
  );

const systemFiles = [
  '(literal "/")',
  '(subpath "/bin")',
  '(subpath "/usr")',
  '(subpath "/System")',
  '(subpath "/private/var/db/dyld")',
];

export const fileProfile = ({
  folders,
  kept,
  linkFree,
  pinned,
  unreadable,
}: FileProfileInput) =>
  [
    "(version 1)",
    "(deny default)",
    '(allow process-exec (subpath "/bin") (subpath "/usr/bin"))',
    "(allow process-fork)",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    ...rule("allow file-read*", systemFiles),
    ...rule("allow file-read* file-write-data file-ioctl", devices),
    ...rule("allow file-read* file-write*", subpaths(folders)),
    ...(kept === undefined ? [] : keptMatches(kept)),
    ...keepInPlace(pinned, linkFree),
    ...noLinksAt(linkFree),
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(
      denyUnlink,
      literals([...new Set(unreadable.flatMap(foldersAbove))])
    ),
    "",
  ].join("\n");

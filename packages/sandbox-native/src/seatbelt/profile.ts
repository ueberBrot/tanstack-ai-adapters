import * as Arr from "effect/Array";

import { Networks } from "../platform/network.ts";
import type { Network } from "../platform/network.ts";
import { ignoringCase, patternRegex, prefixesOf } from "../platform/rules.ts";
import type { FileProfileInput, ProfileInput } from "../platform/rules.ts";
import { sandboxFolderName } from "../workspace/folders.ts";
import { recordAttribute } from "./record.ts";

const backslash = "\\";
const quote = '"';

const sbplString = (text: string) =>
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
];

const keychainServices = ["com.apple.securityd.xpc"];

const certificateServices = ["com.apple.trustd.agent"];

const globalNames = (names: readonly string[]) =>
  names.map((name) => `(global-name ${sbplString(name)})`);

const keepInPlace = (
  pinned: readonly string[],
  replaceable: readonly string[] = []
) =>
  rule(
    "deny file-write-unlink file-write-create",
    literals(
      Arr.dedupe([
        ...pinned,
        ...[...pinned, ...replaceable].flatMap(foldersAbove),
      ])
    )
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
        ...literals(Arr.dedupe(paths)).map((filter) => `      ${filter}`),
        "    )))",
      ];

const keepWaypoints = (waypoints: ProfileInput["waypoints"]) => {
  const passed = waypoints.map(({ at }) => at);

  return [
    ...rule(
      denyUnlink,
      literals(Arr.dedupe([...passed, ...passed.flatMap(foldersAbove)]))
    ),
    ...noLinksAt(passed),
  ];
};

const nameCharacter = "[0-9A-Za-z]";

const folderCount = (path: string) =>
  path.split("/").filter((part) => part.length > 0).length;

const sandboxFolderBelow = (folder: string) =>
  `(regex #"^${"/[^/]+".repeat(folderCount(folder))}(/[^/]+)*/(\\._)?${sandboxFolderName.prefix}${nameCharacter.repeat(sandboxFolderName.randomLength)}(/|$)")`;

const isBelow = (folder: string, path: string) =>
  foldersAbove(ignoringCase(path)).includes(ignoringCase(folder));

const sandboxFoldersBelow = (
  roots: readonly string[],
  writable: readonly string[]
) =>
  roots.flatMap((entry) => [
    "(deny file-write*",
    requireAll,
    `    (subpath ${sbplString(entry)})`,
    `    ${sandboxFolderBelow(entry)}`,
    ...subpaths(writable.filter((path) => isBelow(entry, path))).map(
      (filter) => `    (require-not ${filter})`
    ),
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

const readOnlyRules = ({
  pinned,
  writable,
}: Pick<ProfileInput, "pinned" | "writable">) =>
  pinned
    .filter((folder) => !writable.includes(folder))
    .flatMap((folder) =>
      scopedRule(
        denyWrites,
        subpaths([folder]),
        subpaths(writable).map((filter) => `(require-not ${filter})`)
      )
    );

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

const writeDeniedRules = ({
  except,
  paths,
  patterns,
  roots,
}: ProfileInput["writeDenied"]) => {
  const outside = subpaths(except).map((filter) => `(require-not ${filter})`);

  return [
    ...roots.flatMap((root) =>
      patterns.flatMap((pattern) => patternRules(root, pattern, outside))
    ),
    ...rule(
      denyUnlink,
      literals(
        patterns.length === 0
          ? []
          : Arr.dedupe(roots.flatMap((root) => [root, ...foldersAbove(root)]))
      )
    ),
    ...paths.flatMap((path) =>
      scopedRule(
        denyWrites,
        subpaths([path]),
        subpaths(
          except.filter((own) => own === path || isBelow(path, own))
        ).map((filter) => `(require-not ${filter})`)
      )
    ),
    ...rule(denyUnlink, literals(Arr.dedupe(paths.flatMap(foldersAbove)))),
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

const publishedPort = (port: number) => {
  const endpoint = sbplString(["localhost", port].join(":"));

  return [
    `(allow network-bind (local tcp ${endpoint}))`,
    `(allow network-inbound (local tcp ${endpoint}))`,
    `(allow network-outbound (remote tcp ${endpoint}))`,
  ];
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
  if (Networks.$is("Offline")(network)) {
    return [];
  }

  return network.localBinding
    ? [
        '(allow network-bind (local ip "localhost:*"))',
        '(allow network-inbound (local ip "localhost:*"))',
        '(allow network-outbound (remote ip "localhost:*"))',
      ]
    : [
        outboundTo(network.port),
        ...network.publishedPorts.flatMap(publishedPort),
      ];
};

const reachesTrustd = ({
  network,
  trustd,
}: Pick<ProfileInput, "network" | "trustd">) =>
  trustd && Networks.$is("Proxy")(network);

export const certificateVariables = (rules: ProfileInput) =>
  reachesTrustd(rules) ? {} : { SSL_CERT_FILE: "/etc/ssl/cert.pem" };

export const seatbeltProfile = ({
  allowWrite,
  keychain,
  network,
  pinned,
  sockets,
  trustd,
  unreadable,
  waypoints,
  writable,
  writeDenied,
}: ProfileInput) =>
  [
    "(version 1)",
    "(deny default)",
    ...systemRulesFromAnthropicSandboxRuntime,
    ...rule(
      "allow mach-lookup",
      globalNames([
        ...machServices,
        ...(keychain ? keychainServices : []),
        ...(reachesTrustd({ network, trustd }) ? certificateServices : []),
      ])
    ),
    "(allow file-read*)",
    '(deny file-read-data (regex #"^/dev/(cu.|tty.|pty)"))',
    ...rule("allow file-write*", subpaths([...writable, ...allowWrite])),
    ...sandboxFoldersBelow(writeDenied.roots, writable),
    ...readOnlyRules({ pinned, writable }),
    ...writeDeniedRules(writeDenied),
    `(deny file-write-xattr (xattr ${sbplString(recordAttribute)}))`,
    ...keepInPlace(pinned, allowWrite),
    ...noLinksAt(allowWrite),
    ...keepWaypoints(waypoints),
    ...rule("allow file-read* file-write-data file-ioctl", devices),
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(denyUnlink, literals(Arr.dedupe(unreadable.flatMap(foldersAbove)))),
    ...unixSockets(sockets),
    ...networkRules(network),
    "",
  ].join("\n");

const systemFiles = [
  '(literal "/")',
  '(subpath "/bin")',
  '(subpath "/usr")',
  '(subpath "/System")',
  '(subpath "/private/var/db/dyld")',
];

export const fileProfile = ({
  folders,
  pinned,
  readable = [],
  unreadable,
  waypoints,
  writeDenied,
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
    ...rule("allow file-read*", subpaths(readable)),
    ...rule("allow file-read* file-write*", subpaths(folders)),
    ...(readable.length === 0
      ? []
      : rule("allow file-write-setugid", subpaths(folders))),
    ...(writeDenied === undefined ? [] : writeDeniedRules(writeDenied)),
    ...keepInPlace(pinned),
    ...keepWaypoints(waypoints),
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(denyUnlink, literals(Arr.dedupe(unreadable.flatMap(foldersAbove)))),
    "",
  ].join("\n");

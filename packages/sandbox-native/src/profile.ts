export type Network =
  | { readonly _tag: "Offline" }
  | { readonly _tag: "Proxy"; readonly port: number };

export interface ProfileInput {
  readonly network: Network;
  readonly writable: readonly string[];
  readonly unreadable: readonly string[];
}

const backslash = "\\";
const quote = '"';

export const sbplString = (text: string) =>
  quote +
  text
    .replaceAll(backslash, backslash + backslash)
    .replaceAll(quote, backslash + quote) +
  quote;

const ancestorsThatMustNotBeRenamed = (path: string) => {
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
  "(allow mach-lookup",
  '  (global-name "com.apple.audio.systemsoundserver")',
  '  (global-name "com.apple.distributed_notifications@Uv3")',
  '  (global-name "com.apple.FontObjectsServer")',
  '  (global-name "com.apple.fonts")',
  '  (global-name "com.apple.logd")',
  '  (global-name "com.apple.lsd.mapdb")',
  '  (global-name "com.apple.PowerManagement.control")',
  '  (global-name "com.apple.system.logger")',
  '  (global-name "com.apple.system.notification_center")',
  '  (global-name "com.apple.system.opendirectoryd.libinfo")',
  '  (global-name "com.apple.system.opendirectoryd.membership")',
  '  (global-name "com.apple.bsd.dirhelper")',
  '  (global-name "com.apple.securityd.xpc")',
  '  (global-name "com.apple.coreservices.launchservicesd")',
  '  (global-name "com.apple.SecurityServer")',
  '  (global-name "com.apple.trustd.agent"))',
  "(allow ipc-posix-shm)",
  "(allow ipc-posix-sem)",
  "(allow iokit-open",
  '  (iokit-registry-entry-class "IOSurfaceRootUserClient")',
  '  (iokit-registry-entry-class "RootDomainUserClient")',
  '  (iokit-user-client-class "IOSurfaceSendRight"))',
  "(allow iokit-get-properties)",
  "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
  "(allow sysctl-read)",
  '(allow sysctl-write (sysctl-name "kern.tcsm_enable"))',
  "(allow distributed-notification-post)",
];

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

  return `(allow network-outbound (remote ip ${endpoint}))`;
};

export const seatbeltProfile = ({
  network,
  unreadable,
  writable,
}: ProfileInput) =>
  [
    "(version 1)",
    "(deny default)",
    ...systemRulesFromAnthropicSandboxRuntime,
    "(allow file-read*)",
    ...rule("allow file-write*", subpaths(writable)),
    ...rule("allow file-read* file-write-data file-ioctl", devices),
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(
      "deny file-write-unlink",
      literals([...new Set(unreadable.flatMap(ancestorsThatMustNotBeRenamed))])
    ),
    ...(network._tag === "Offline" ? [] : [outboundTo(network.port)]),
    "",
  ].join("\n");

export interface FileProfileInput {
  readonly folders: readonly string[];
  readonly unreadable: readonly string[];
}

const systemFiles = [
  '(literal "/")',
  '(subpath "/bin")',
  '(subpath "/usr")',
  '(subpath "/System")',
  '(subpath "/private/var/db/dyld")',
];

export const fileProfile = ({ folders, unreadable }: FileProfileInput) =>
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
    ...rule("deny file-read* file-write*", subpaths(unreadable)),
    ...rule(
      "deny file-write-unlink",
      literals([...new Set(unreadable.flatMap(ancestorsThatMustNotBeRenamed))])
    ),
    "",
  ].join("\n");

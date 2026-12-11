/** How a sandbox reaches the network: through its proxy channel, or not at all. */
export type Network =
  | { readonly _tag: "Offline" }
  | { readonly _tag: "Proxy"; readonly port: number };

/** The network, the bridges and the paths that a profile allows and denies. */
export interface ProfileInput {
  readonly bridgePorts: readonly number[];
  readonly network: Network;
  readonly writable: readonly string[];
  readonly unreadable: readonly string[];
}

const backslash = "\\";
const quote = '"';

/**
 * Writes text as an SBPL string literal. Only the backslash and the double
 * quote have a meaning inside the quotes, so escaping those two keeps every
 * other character inside the string.
 *
 * @param text - Any text, such as a path.
 * @returns The quoted literal.
 */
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

const networkRules = (network: Network, bridgePorts: readonly number[]) => [
  ...(network._tag === "Offline" ? [] : [outboundTo(network.port)]),
  ...bridgePorts.map(outboundTo),
];

/**
 * Builds the Seatbelt profile of one sandbox, which denies what it does not
 * allow.
 *
 * @param input - The network, the bridge ports and the paths.
 * @returns The profile text for `sandbox-exec -p`.
 */
export const seatbeltProfile = ({
  bridgePorts,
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
    ...networkRules(network, bridgePorts),
    "",
  ].join("\n");

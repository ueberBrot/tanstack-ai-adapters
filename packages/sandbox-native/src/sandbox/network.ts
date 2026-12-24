import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";

import { withModelHosts } from "../net/policy/modelHosts.ts";
import type { Policy } from "../net/policy/policy.ts";
import { relayPort } from "../net/reservedPorts.ts";
import { SharedProxy } from "../net/sharedProxy.ts";
import { Networks } from "../platform/network.ts";
import type { SandboxConfig } from "../platform/options.ts";
import { Platform } from "../platform/platform.ts";
import type { SandboxAccess } from "../workspace/folders.ts";

class PortNotOpen extends Data.TaggedError("PortNotOpen")<{
  readonly message: string;
}> {}

export const openNetwork = Effect.fnUntraced(function* openNetworkOf(
  { localBinding, policy, publishPorts }: SandboxConfig,
  access: Pick<SandboxAccess, "adapter" | "network">,
  hooks: Required<Pick<Policy, "bridgePorts" | "emitBlocked" | "onBlocked">>
) {
  const { listener, name, publish } = yield* Platform;
  const proxy = yield* SharedProxy;

  const ports =
    access.network && publishPorts.length > 0
      ? Option.some(yield* publish(publishPorts))
      : Option.none();

  const hostPortOf = Effect.fnUntraced(function* openPort(port: number) {
    if (!publishPorts.includes(port)) {
      return yield* new PortNotOpen({
        message: `${name}: port ${port} is not published. Pass publishPorts: [${port}] to ${name}Sandbox() to reach it from the host.`,
      });
    }

    if (Option.isNone(ports)) {
      return yield* new PortNotOpen({
        message: `${name}: port ${port} is not open, because the policy of this sandbox denies network`,
      });
    }

    return yield* ports.value.hostPortOf(port);
  });

  if (!access.network) {
    return { hostPortOf, network: Networks.Offline() };
  }

  const { address } = yield* proxy.attach(
    { ...hooks, allow: withModelHosts(policy.allow, access.adapter) },
    yield* listener
  );

  return {
    hostPortOf,
    network: NetAddress.isUnixPathAddress(address)
      ? Networks.Proxy({
          localBinding,
          port: relayPort,
          publishedPorts: publishPorts,
          relay: {
            bridgePorts: hooks.bridgePorts,
            portsSocket: ports.pipe(Option.flatMap(({ socket }) => socket)),
            socket: address.path,
          },
        })
      : Networks.Proxy({
          localBinding,
          port: address.port,
          publishedPorts: publishPorts,
        }),
  };
});

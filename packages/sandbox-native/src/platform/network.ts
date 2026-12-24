import * as Data from "effect/Data";
import type * as Option from "effect/Option";

export type Network =
  | { readonly _tag: "Offline" }
  | {
      readonly _tag: "Proxy";
      readonly localBinding: boolean;
      readonly port: number;
      readonly publishedPorts: readonly number[];
      readonly relay?: {
        readonly bridgePorts: () => readonly number[];
        readonly portsSocket: Option.Option<string>;
        readonly socket: string;
      };
    };

export const Networks = Data.taggedEnum<Network>();

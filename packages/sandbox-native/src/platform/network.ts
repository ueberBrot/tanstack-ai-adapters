import * as Data from "effect/Data";

export type Network =
  | { readonly _tag: "Offline" }
  | {
      readonly _tag: "Proxy";
      readonly localBinding: boolean;
      readonly port: number;
      readonly relay?: {
        readonly bridgePorts: () => readonly number[];
        readonly socket: string;
      };
    };

export const Networks = Data.taggedEnum<Network>();

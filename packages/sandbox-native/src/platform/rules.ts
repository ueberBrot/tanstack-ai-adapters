import * as Data from "effect/Data";
import { escape as escapeRegExp } from "effect/RegExp";

export class RulesRefused extends Data.TaggedError("RulesRefused")<{
  readonly message: string;
}> {}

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

interface Waypoint {
  readonly at: string;
  readonly written: string;
}

export interface ProfileInput {
  readonly allowWrite: readonly string[];
  readonly keychain: boolean;
  readonly network: Network;
  readonly pinned: readonly string[];
  readonly sockets: readonly string[];
  readonly trustd: boolean;
  readonly writable: readonly string[];
  readonly unreadable: readonly string[];
  readonly waypoints: readonly Waypoint[];
  readonly writeDenied: {
    readonly except: readonly string[];
    readonly paths: readonly string[];
    readonly patterns: readonly string[];
    readonly roots: readonly string[];
  };
}

export interface FileProfileInput {
  readonly folders: readonly string[];
  readonly writeDenied?: ProfileInput["writeDenied"] | undefined;
  readonly pinned: readonly string[];
  readonly readOnly?: boolean;
  readonly unreadable: readonly string[];
  readonly waypoints: readonly Waypoint[];
}

export const patternRegex = (pattern: string) =>
  pattern.split("*").map(escapeRegExp).join("[^/]*");

export const prefixesOf = (pattern: string) => {
  const parts = pattern.split("/");

  return parts
    .slice(1)
    .map((_part, index) => parts.slice(0, index + 1).join("/"));
};

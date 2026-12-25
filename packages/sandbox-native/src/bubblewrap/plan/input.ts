import type { FileProfileInput } from "../../platform/rules.ts";

export interface RecordedRoot {
  readonly record: string;
  readonly root: string;
}

export interface PlanInput {
  readonly allowWrite: readonly string[];
  readonly everything: boolean;
  readonly hostPath: string;
  readonly otherSandboxes: readonly RecordedRoot[];
  readonly readOnly?: boolean;
  readonly readable: readonly string[];
  readonly sockets: readonly string[];
  readonly unreadable: readonly string[];
  readonly waypoints: FileProfileInput["waypoints"];
  readonly writable: readonly string[];
  readonly writeDenied: NonNullable<FileProfileInput["writeDenied"]>;
}

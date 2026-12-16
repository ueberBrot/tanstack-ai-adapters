import type { SeatbeltSandboxOptions } from "../src/Seatbelt.ts";
import { onLinux } from "./linux.test-utils.ts";
import { onMacos } from "./macos.test-utils.ts";

export type NativeSandboxOptions = SeatbeltSandboxOptions;

export const isLinux = process.platform === "linux";

export const isSupported = isLinux || process.platform === "darwin";

export const native = isLinux ? onLinux : onMacos;

export const nativeSandbox = native.sandbox;

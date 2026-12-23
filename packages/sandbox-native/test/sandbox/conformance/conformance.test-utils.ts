import {
  isSupported,
  native,
  nativeSandbox,
} from "../../platform.test-utils.ts";
import type { NativeSandboxOptions } from "../../platform.test-utils.ts";

const writesToTmpLikeTheSuites: NativeSandboxOptions = {
  filesystem: { allowWrite: ["/tmp"] },
};

export const conformanceProvider = () =>
  nativeSandbox(writesToTmpLikeTheSuites);

export const conformanceOptions = {
  createHandle: async () => {
    const handle = await conformanceProvider().create({});

    return { dispose: handle.destroy, handle };
  },
  name: native.name,
  ...(!isSupported && {
    unsupported: { reason: "no native sandbox on this system" },
  }),
};

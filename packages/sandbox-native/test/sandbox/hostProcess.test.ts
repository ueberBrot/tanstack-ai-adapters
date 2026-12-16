import { beforeAll, describe, expect, it } from "vite-plus/test";

import { outputOf, runtimes } from "../hostProcess.test-utils.ts";
import { isLinux, isSupported } from "../platform.test-utils.ts";

describe.each(runtimes)("proxy in a $name host process", ({ command }) => {
  let output = "";

  beforeAll(async () => {
    output = await outputOf(command, "hostProcess.ts", "9 seconds");
  });

  it("tunnels over TCP and a Unix socket and refuses a loopback name", () => {
    expect(output).toBe("tcp ping\nunix ping\nloopback name 403\n");
  });
});

describe.skipIf(!isSupported).each(runtimes)(
  "the native sandbox in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "sandboxHost.ts", "20 seconds");
    });

    it("runs a sandboxed command, reads its file and exits on its own", () => {
      expect(output).toBe("42 42\n");
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "a tool bridge with network.allowLocalBinding in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "bridgeHost.ts", "20 seconds");
    });

    it("answers a command through the proxy and on its own loopback port", () => {
      expect(output).toBe("echo-ok\necho-ok\n");
    });
  }
);

describe.skipIf(!isSupported).each(runtimes)(
  "fs.watch on the volume of the system in a $name host process",
  ({ command }) => {
    let output = "";

    beforeAll(async () => {
      output = await outputOf(command, "watchCase.ts", "20 seconds");
    });

    it("reports no name under a denied folder written in another case, and events of a folder named in another case, or the opposite on Linux, where case tells paths apart", () => {
      expect(JSON.parse(output)).toStrictEqual({
        deniedName: isLinux,
        otherCase: !isLinux,
      });
    });
  }
);

export const guestProgram = String.raw`(async () => {
  const { execFile } = require("node:child_process");
  const { randomUUID } = require("node:crypto");
  const { rmSync, writeFileSync } = require("node:fs");
  const { inspect, promisify } = require("node:util");
  const runCommand = promisify(execFile);
  const write = process.stdout.write.bind(process.stdout);

  const keepBigInt = (key, value) =>
    typeof value === "bigint" ? String(value) : value;

  const format = (value) => {
    if (typeof value !== "object") return String(value);
    if (value instanceof Error) return String(value.stack);
    try {
      return JSON.stringify(value, keepBigInt) ?? String(value);
    } catch {
      return inspect(value);
    }
  };

  const logger = (prefix) => (...values) => {
    write("\n" + JSON.stringify(prefix + values.map(format).join(" ")) + "\n");
  };

  Object.assign(console, {
    debug: logger(""),
    error: logger("ERROR: "),
    info: logger("INFO: "),
    log: logger(""),
    warn: logger("WARN: "),
  });

  process.on("unhandledRejection", (reason) => {
    logger("ERROR: ")("Unhandled rejection:", reason);
  });

  const waiting = [];
  let freeSlots = 128;

  const callTool = async (request) => {
    if (freeSlots > 0) freeSlots -= 1;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await sendRequest(request);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else freeSlots += 1;
    }
  };

  const callHost = async (args) => {
    const { stdout } = await runCommand("agentos-tanstack", ["call", ...args], {
      maxBuffer: Infinity,
    });
    return JSON.parse(JSON.parse(stdout).result);
  };

  const sendRequest = async (request) => {
    const json = JSON.stringify(request);
    if (Buffer.byteLength(json) <= 65_536) return await callHost(["--json", json]);
    const file = "/tmp/tanstack-" + randomUUID() + ".json";
    writeFileSync(file, json);
    try {
      return await callHost(["--json-file", file]);
    } finally {
      rmSync(file, { force: true });
    }
  };

  for (const name of inputs.names) {
    globalThis[name] = async (args) => {
      const { error, value } = await callTool({
        name,
        args: JSON.stringify(args) ?? "{}",
      });
      if (error !== undefined) throw new Error(error);
      return value;
    };
  }

  const respond = (outcome) => {
    const response = JSON.stringify(outcome);
    if (Buffer.byteLength(JSON.stringify(response)) <= 8_300_000) {
      return response;
    }
    throw new RangeError("Program result is too large (limit: 8 MB)");
  };

  const AsyncFunction = (async () => {}).constructor;

  try {
    const value = await new AsyncFunction(inputs.code)();
    return respond({ success: true, value });
  } catch (thrown) {
    const error =
      thrown instanceof Error
        ? {
            name: format(thrown.name),
            message: format(thrown.message),
            stack: format(thrown.stack),
          }
        : { name: "Error", message: format(thrown) };
    return JSON.stringify({ success: false, error });
  }
})()`;

export const watcher = `
const fs = require("node:fs");
const say = (line) => fs.writeSync(1, JSON.stringify(line) + "\\n");
fs.watch(process.argv[1], { recursive: true }, (type, name) => {
  if (name !== null) say([type, name]);
});
say([]);
process.on("uncaughtException", (error) => {
  if (!["EACCES", "ELOOP", "ENOTDIR"].includes(error.code)) throw error;
});
`;

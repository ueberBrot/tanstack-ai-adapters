export const isRelativePattern = (entry: string) =>
  !entry.startsWith("/") && !entry.startsWith("~/");

const literal = (text: string) =>
  text.replaceAll(/[$()+.^{|}]/gu, (character) => `\\${character}`);

const componentRegex = (component: string) =>
  component === "**"
    ? "([^/]+/)*"
    : `${component
        .split("*")
        .map((part) => part.split("?").map(literal).join("[^/]"))
        .join("[^/]*")}/`;

export const patternRegex = (pattern: string) =>
  pattern
    .split("/")
    .map(componentRegex)
    .join("")
    .replace(/\/$/u, "")
    .replace(/\(\[\^\/\]\+\/\)\*$/u, "[^/]+(/[^/]+)*");

export const prefixesOf = (pattern: string) => {
  const parts = pattern.split("/");

  return parts
    .slice(1)
    .map((_part, index) => parts.slice(0, index + 1).join("/"))
    .filter((prefix) => !prefix.endsWith("**"));
};

export const tailOf = (pattern: string) => {
  const parts = pattern.split("/");
  const below = parts.slice(parts.indexOf("**") + 1);

  return parts.includes("**") && below.length > 0
    ? [["**", ...below].join("/")]
    : [];
};

export const isRelativePattern = (entry: string) =>
  !entry.startsWith("/") && !entry.startsWith("~/");

const literal = (text: string) =>
  text.replaceAll(/[$()+.^{|}]/gu, (character) => `\\${character}`);

export const patternRegex = (pattern: string) =>
  pattern
    .split("*")
    .map((part) => part.split("?").map(literal).join("[^/]"))
    .join("[^/]*");

export const prefixesOf = (pattern: string) => {
  const parts = pattern.split("/");

  return parts
    .slice(1)
    .map((_part, index) => parts.slice(0, index + 1).join("/"));
};

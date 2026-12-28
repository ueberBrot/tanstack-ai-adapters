interface Palette {
  background: string;
  comment: string;
  keyword: string;
  name: "dark" | "light";
  string: string;
  text: string;
}

const codeTheme = ({
  background,
  comment,
  keyword,
  name,
  string,
  text,
}: Palette) => ({
  bg: background,
  colors: { "editor.background": background, "editor.foreground": text },
  fg: text,
  name: `warm-${name}`,
  settings: [
    { settings: { background, foreground: text } },
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: comment },
    },
    {
      scope: ["string", "punctuation.definition.string"],
      settings: { foreground: string },
    },
    {
      scope: [
        "constant.language",
        "keyword.control",
        "storage.modifier",
        "storage.type",
      ],
      settings: { foreground: keyword },
    },
  ],
  type: name,
});

export const codeThemes = [
  codeTheme({
    background: "#191918",
    comment: "#aba7a0",
    keyword: "#f98a58",
    name: "dark",
    string: "#a8d3ae",
    text: "#f5f3ef",
  }),
  codeTheme({
    background: "#f5f4f3",
    comment: "#5c5853",
    keyword: "#b23d0c",
    name: "light",
    string: "#1f6d38",
    text: "#171615",
  }),
];

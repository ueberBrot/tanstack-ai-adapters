interface Palette {
  background: string;
  comment: string;
  name: "dark" | "light";
  string: string;
  text: string;
}

const codeTheme = ({ background, comment, name, string, text }: Palette) => ({
  bg: background,
  colors: { "editor.background": background, "editor.foreground": text },
  fg: text,
  name: `quiet-${name}`,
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
      scope: ["keyword.control", "storage.type", "storage.modifier"],
      settings: { fontStyle: "bold", foreground: text },
    },
  ],
  type: name,
});

export const codeThemes = [
  codeTheme({
    background: "#1f1f1d",
    comment: "#a19f96",
    name: "dark",
    string: "#dcc08a",
    text: "#e9e8e4",
  }),
  codeTheme({
    background: "#f5f4f1",
    comment: "#65635b",
    name: "light",
    string: "#7a5410",
    text: "#1c1c1a",
  }),
];

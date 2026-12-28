export interface Setup {
  hideFile: boolean;
  linux: boolean;
  npm: boolean;
  port: boolean;
  realFolder: boolean;
  reportBlocked: boolean;
}

export const initialSetup: Setup = {
  hideFile: false,
  linux: false,
  npm: true,
  port: false,
  realFolder: true,
  reportBlocked: false,
};

interface Line {
  shown: boolean;
  text: string;
}

const allowedHosts = ({ npm, realFolder }: Setup) => {
  if (realFolder) {
    return npm ? "hosts.npm" : undefined;
  }

  return npm ? "[...hosts.github, ...hosts.npm]" : "hosts.github";
};

const always = (text: string) => ({ shown: true, text }) satisfies Line;

const networkOptions = (setup: Setup) => {
  const allow = allowedHosts(setup);

  return [
    ...(allow === undefined ? [] : [`allow: ${allow}`]),
    ...(setup.reportBlocked ? ["reportBlocked: true"] : []),
  ];
};

export const setupLines = (setup: Setup) => {
  const system = setup.linux ? "bubblewrap" : "seatbelt";
  const bridge = setup.linux ? "withBubblewrapBridge" : "withSeatbeltBridge";
  const network = networkOptions(setup);

  return [
    always('import { chat } from "@tanstack/ai";'),
    always('import { claudeCodeText } from "@tanstack/ai-claude-code";'),
    always(
      'import { defineSandbox, withSandbox } from "@tanstack/ai-sandbox";'
    ),
    always("import {"),
    { shown: setup.linux, text: "  bubblewrapSandbox," },
    { shown: allowedHosts(setup) !== undefined, text: "  hosts," },
    { shown: !setup.linux, text: "  seatbeltSandbox," },
    always(`  ${bridge},`),
    always(`} from "@ueberbrot/tanstack-ai-sandbox-native/${system}";`),
    always(""),
    always("const sandbox = defineSandbox({"),
    always('  id: "my-project",'),
    always(`  provider: ${system}Sandbox({`),
    { shown: setup.realFolder, text: '    dir: "~/code/my-project",' },
    {
      shown: network.length > 0,
      text: `    network: { ${network.join(", ")} },`,
    },
    always('    passEnv: ["USER", "CLAUDE_CODE_OAUTH_TOKEN"],'),
    { shown: setup.port, text: "    publishPorts: [5173]," },
    {
      shown: setup.hideFile,
      text: '    secrets: { deny: { files: ["~/code/other/.env"] } },',
    },
    always("  }),"),
    {
      shown: setup.realFolder,
      text: '  workspace: { source: { type: "none" } },',
    },
    { shown: !setup.realFolder, text: "  workspace: {" },
    {
      shown: !setup.realFolder,
      text: '    source: { type: "git", url: "https://github.com/you/my-project.git" },',
    },
    { shown: !setup.realFolder, text: "  }," },
    always("});"),
    always(""),
    always("const result = await chat({"),
    always(
      '  adapter: claudeCodeText("claude-sonnet-5-5", { authMode: "host" }),'
    ),
    always(
      '  messages: [{ role: "user", content: "Fix the failing tests." }],'
    ),
    always(`  middleware: [withSandbox(sandbox), ${bridge}],`),
    always("  stream: false,"),
    always('  threadId: "my-project",'),
    always("});"),
  ] satisfies Line[];
};

const token = /(?<token>"[^"]*"|\b(?:import|from|const|await|true|false)\b)/u;

const kindOf = (text: string, index: number) => {
  if (index % 2 === 0) {
    return "plain";
  }

  return text.startsWith('"') ? "string" : "keyword";
};

export const partsOf = (text: string) =>
  text
    .split(token)
    .map((part, index) => ({ kind: kindOf(part, index), text: part }))
    .filter((part) => part.text !== "");

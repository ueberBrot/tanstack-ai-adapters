import starlight from "@astrojs/starlight";
import { defineConfig, fontProviders } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";

import { codeThemes } from "./code-themes.ts";

const base = "/tanstack-ai-adapters";
const repository = "https://github.com/ueberBrot/tanstack-ai-adapters";
const origin = "https://ueberbrot.github.io";

export default defineConfig({
  base,
  devToolbar: { enabled: false },
  fonts: [
    {
      cssVariable: "--font-title",
      fallbacks: ["sans-serif"],
      name: "Bricolage Grotesque Variable",
      options: { package: "@fontsource-variable/bricolage-grotesque" },
      provider: fontProviders.npm({ remote: false }),
      styles: ["normal"],
      subsets: ["latin"],
      weights: ["200 800"],
    },
    {
      cssVariable: "--font-text",
      fallbacks: ["sans-serif"],
      name: "Hanken Grotesk Variable",
      options: { package: "@fontsource-variable/hanken-grotesk" },
      provider: fontProviders.npm({ remote: false }),
      styles: ["normal"],
      subsets: ["latin"],
      weights: ["400 700"],
    },
    {
      cssVariable: "--font-code",
      fallbacks: ["monospace"],
      name: "JetBrains Mono Variable",
      options: { package: "@fontsource-variable/jetbrains-mono" },
      provider: fontProviders.npm({ remote: false }),
      styles: ["normal"],
      subsets: ["latin"],
      weights: ["400 700"],
    },
  ],
  integrations: [
    starlight({
      components: {
        Head: "./src/components/head.astro",
        Hero: "./src/components/hero.astro",
      },
      customCss: ["./src/styles/site.css"],
      description:
        "Run the commands of coding agents in a sandbox on your own computer. Community adapters for TanStack AI, on macOS and Linux.",
      editLink: { baseUrl: `${repository}/edit/main/apps/site/` },
      expressiveCode: {
        defaultProps: { frame: "none", hangingIndent: 2, wrap: true },
        styleOverrides: {
          borderRadius: "10px",
          borderWidth: "0",
          codeFontFamily: "var(--sl-font-mono)",
          codeFontSize: "0.84375rem",
          codeLineHeight: "1.7",
          codePaddingBlock: "1rem",
          codePaddingInline: "1.25rem",
          frames: { frameBoxShadowCssValue: "none" },
        },
        themes: codeThemes,
      },
      head: [
        {
          attrs: {
            content: `${origin}${base}/preview.png`,
            property: "og:image",
          },
          tag: "meta",
        },
        {
          attrs: {
            content:
              "TanStack AI Adapters. Run coding agents in a sandbox on your computer.",
            property: "og:image:alt",
          },
          tag: "meta",
        },
      ],
      lastUpdated: true,
      logo: { alt: "", src: "./src/assets/mark.svg" },
      plugins: [
        starlightLlmsTxt({
          promote: ["sandbox-native/install", "sandbox-native/first-run"],
        }),
        starlightLinksValidator(),
      ],
      sidebar: [
        {
          items: [
            "sandbox-native/install",
            "sandbox-native/first-run",
            {
              items: [
                "sandbox-native/your-code",
                "sandbox-native/network",
                "sandbox-native/secrets",
                "sandbox-native/ports",
                "sandbox-native/copies",
              ],
              label: "Guides",
            },
            {
              items: [
                "sandbox-native/options",
                "sandbox-native/protection",
                "sandbox-native/limits",
                "sandbox-native/linux",
              ],
              label: "Reference",
            },
            {
              collapsed: true,
              items: [
                "sandbox-native/details/options",
                "sandbox-native/details/network",
                "sandbox-native/details/protection",
                "sandbox-native/details/linux",
                "sandbox-native/details/lifecycle",
                "sandbox-native/details/files-and-processes",
                "sandbox-native/details/copies",
              ],
              label: "In detail",
            },
          ],
          label: "sandbox-native",
        },
      ],
      social: [{ href: repository, icon: "github", label: "GitHub" }],
      title: "TanStack AI Adapters",
    }),
  ],
  site: origin,
  trailingSlash: "always",
});

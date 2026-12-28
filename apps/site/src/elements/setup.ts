import { copyOnClick } from "./copy.ts";
import { partsOf, setupLines } from "./setup-code.ts";
import type { Setup } from "./setup-code.ts";

const readSetup = (form: HTMLFormElement) => {
  const data = new FormData(form);

  return {
    hideFile: data.has("hideFile"),
    linux: data.get("system") === "linux",
    npm: data.has("npm"),
    port: data.has("port"),
    realFolder: data.has("realFolder"),
    logBlocked: data.has("logBlocked"),
  } satisfies Setup;
};

const colored = (text: string) =>
  partsOf(text).map((part) => {
    const span = document.createElement("span");

    span.className = part.kind;
    span.textContent = part.text;

    return span;
  });

const emptyLine = () => {
  const line = document.createElement("span");

  line.className = "line";

  return line;
};

class SiteSetup extends HTMLElement {
  connectedCallback() {
    const form = this.querySelector("form");

    if (form === null) {
      return;
    }

    form.addEventListener("change", () => {
      this.render(form);
    });

    copyOnClick(this.querySelector(".copy"), this.querySelector("code"), () =>
      setupLines(readSetup(form))
        .filter(({ shown }) => shown)
        .map(({ text }) => `${text}\n`)
        .join("")
    );

    this.querySelector("code")?.replaceChildren(
      ...setupLines(readSetup(form)).map(emptyLine)
    );

    this.render(form);
  }

  render(form: HTMLFormElement) {
    const elements = this.querySelectorAll(".line");
    const lines = setupLines(readSetup(form));

    for (const [index, { shown, text }] of lines.entries()) {
      const element = elements.item(index);

      element.toggleAttribute("data-off", !shown);

      if (shown && element.textContent !== `${text}\n`) {
        element.replaceChildren(...colored(text), "\n");
      }
    }
  }
}

customElements.define("site-setup", SiteSetup);

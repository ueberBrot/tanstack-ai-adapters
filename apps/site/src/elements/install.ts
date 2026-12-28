import { copyOnClick } from "./copy.ts";

class InstallCommand extends HTMLElement {
  connectedCallback() {
    const code = this.querySelector("code");

    copyOnClick(
      this.querySelector("button"),
      code,
      () => code?.textContent ?? ""
    );
  }
}

customElements.define("install-command", InstallCommand);

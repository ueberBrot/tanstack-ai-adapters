import { copyOnClick } from "./copy.ts";

class InstallCommand extends HTMLElement {
  connectedCallback() {
    copyOnClick(
      this.querySelector("button"),
      () => this.querySelector("code")?.textContent ?? ""
    );
  }
}

customElements.define("install-command", InstallCommand);

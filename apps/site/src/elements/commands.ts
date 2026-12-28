class SiteCommands extends HTMLElement {
  connectedCallback() {
    const tabs = [...this.querySelectorAll<HTMLButtonElement>("[role=tab]")];

    for (const [index, tab] of tabs.entries()) {
      tab.addEventListener("click", () => {
        this.show(tabs, index);
      });

      tab.addEventListener("keydown", (event) => {
        const next = {
          ArrowDown: index + 1,
          ArrowUp: index - 1,
          End: tabs.length - 1,
          Home: 0,
        }[event.key];

        if (next === undefined) {
          return;
        }

        event.preventDefault();

        const target = (next + tabs.length) % tabs.length;

        this.show(tabs, target);

        tabs[target]?.focus();
      });
    }
  }

  show(tabs: HTMLButtonElement[], active: number) {
    this.style.setProperty("--active", String(active));

    for (const [index, tab] of tabs.entries()) {
      tab.setAttribute("aria-selected", String(index === active));

      tab.tabIndex = index === active ? 0 : -1;

      this.querySelector(`#result-${index}`)?.toggleAttribute(
        "data-active",
        index === active
      );
    }
  }
}

customElements.define("site-commands", SiteCommands);

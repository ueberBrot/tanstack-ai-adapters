const write = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);

    return true;
  } catch {
    return false;
  }
};

const copy = async (button: Element, code: Element, text: string) => {
  const copied = await write(text);

  if (!copied) {
    getSelection()?.selectAllChildren(code);
  }

  button.textContent = copied ? "Copied" : "Not copied";

  setTimeout(() => {
    button.textContent = "Copy";
  }, 1500);
};

export const copyOnClick = (
  button: Element | null,
  code: Element | null,
  read: () => string
) => {
  if (code === null) {
    return;
  }

  button?.addEventListener("click", () => {
    void copy(button, code, read());
  });
};

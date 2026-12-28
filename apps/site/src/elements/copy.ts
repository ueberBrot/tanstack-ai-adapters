const copy = async (button: Element, text: string) => {
  await navigator.clipboard.writeText(text);

  button.textContent = "Copied";

  setTimeout(() => {
    button.textContent = "Copy";
  }, 1500);
};

export const copyOnClick = (button: Element | null, read: () => string) => {
  button?.addEventListener("click", () => {
    void copy(button, read());
  });
};

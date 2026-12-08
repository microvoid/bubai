import { mount } from "@cloudflare/nimbus-docs/client";

function initPageActions(root: HTMLElement): () => void {
  const copyBtn = root.querySelector<HTMLButtonElement>("[data-nb-page-actions-copy]");
  const copyIcon = root.querySelector<SVGElement>("[data-nb-page-actions-copy-icon]");
  const checkIcon = root.querySelector<SVGElement>("[data-nb-page-actions-check-icon]");
  const label = root.querySelector<HTMLSpanElement>("[data-nb-page-actions-label]");
  const mdUrl = root.dataset.mdUrl;
  const copyLabel = root.dataset.copyLabel || "Copy page";
  const copiedLabel = root.dataset.copiedLabel || "Copied";
  const copyErrorLabel = root.dataset.copyErrorLabel || "Couldn't copy";

  if (!copyBtn || !mdUrl) return () => {};

  let resetTimer: number | undefined;

  function showState(state: "copied" | "error") {
    if (!copyIcon || !checkIcon || !label) return;
    if (state === "copied") {
      copyIcon.classList.add("hidden");
      checkIcon.classList.remove("hidden");
      label.textContent = copiedLabel;
    } else {
      // An error after a recent success shows the copy icon again, not the check.
      copyIcon.classList.remove("hidden");
      checkIcon.classList.add("hidden");
      label.textContent = copyErrorLabel;
    }
    if (resetTimer) window.clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => {
      copyIcon.classList.remove("hidden");
      checkIcon.classList.add("hidden");
      label.textContent = copyLabel;
    }, 1500);
  }

  async function handleCopyPage() {
    const markdown = fetch(mdUrl!).then(async (res) => {
      if (!res.ok) throw new Error(`${res.status}`);
      return new Blob([await res.text()], { type: "text/plain" });
    });
    markdown.catch(() => {});
    try {
      // Hand the clipboard a pending item inside the click: Safari refuses a
      // write that starts after the fetch resolves.
      if (typeof ClipboardItem === "function") {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": markdown })]);
      } else {
        await navigator.clipboard.writeText(await (await markdown).text());
      }
      showState("copied");
    } catch {
      showState("error");
    }
  }

  copyBtn.addEventListener("click", handleCopyPage);

  return () => {
    if (resetTimer) window.clearTimeout(resetTimer);
    copyBtn.removeEventListener("click", handleCopyPage);
  };
}

mount("[data-nb-page-actions]", initPageActions);

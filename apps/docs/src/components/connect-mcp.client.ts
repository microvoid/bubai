import { mount } from "@cloudflare/nimbus-docs/client";

const RESET_MS = 1500;

function initConnectMcp(root: HTMLElement): () => void {
  const button = root.querySelector<HTMLButtonElement>("[data-nb-connect-mcp-copy]");
  const label = root.querySelector<HTMLElement>("[data-nb-connect-mcp-label]");
  const status = root.querySelector<HTMLElement>("[data-nb-connect-mcp-status]");
  const url = button?.dataset.copy;
  if (!button || !label || !url) return () => {};

  const idle = label.textContent;
  const copiedLabel = root.dataset.copiedLabel || "Copied";
  const copyErrorLabel = root.dataset.copyErrorLabel || "Couldn't copy";
  const copiedStatus = root.dataset.copiedStatus || "MCP server URL copied";
  const copyErrorStatus = root.dataset.copyErrorStatus || "Couldn't copy the MCP server URL";
  let timer: number | undefined;
  const onCopy = async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      copied = false;
    }
    if (!root.isConnected) return;
    label.textContent = copied ? copiedLabel : copyErrorLabel;
    if (status) status.textContent = copied ? copiedStatus : copyErrorStatus;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      label.textContent = idle;
      if (status) status.textContent = "";
    }, RESET_MS);
  };
  button.addEventListener("click", onCopy);

  return () => {
    button.removeEventListener("click", onCopy);
    if (timer !== undefined) window.clearTimeout(timer);
  };
}

mount("[data-nb-connect-mcp]", initConnectMcp);

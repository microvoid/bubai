import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { focusWithKeyboard } from "../useKeyboardFocusVisibility";

const ACTION_BUTTON_SELECTOR =
  'button:not([disabled]):not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])';

const INTERACTIVE_NON_ACTION_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="menu"], [role="listbox"], [role="combobox"], [role="slider"]';

function isVisibleActionButton(el: HTMLElement): boolean {
  if (el.tabIndex < 0) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  if (el.closest('[role="menu"], [role="listbox"]')) return false;
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

export function getDialogActionButtons(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(ACTION_BUTTON_SELECTOR),
  ).filter(isVisibleActionButton);
}

export function computeNextDialogActionIndex(
  currentIndex: number,
  total: number,
  key: "ArrowRight" | "ArrowLeft" | "Home" | "End",
  isRtl = false,
): number {
  if (total <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return total - 1;
  const step = (key === "ArrowRight" ? 1 : -1) * (isRtl ? -1 : 1);
  return (currentIndex + step + total) % total;
}

function isHorizontalNavKey(
  key: string,
): key is "ArrowRight" | "ArrowLeft" | "Home" | "End" {
  return (
    key === "ArrowRight" ||
    key === "ArrowLeft" ||
    key === "Home" ||
    key === "End"
  );
}

function hasIgnoredModifiers(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  );
}

/**
 * Enables horizontal keyboard arrow navigation (ArrowLeft / ArrowRight / Home / End)
 * across action buttons inside AlertDialog / Dialog footers while keeping native
 * Tab / Shift+Tab order intact.
 */
export function handleDialogActionsKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
): void {
  if (hasIgnoredModifiers(event) || !isHorizontalNavKey(event.key)) return;

  const container = event.currentTarget;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest(INTERACTIVE_NON_ACTION_SELECTOR)) return;

  const currentButton = target.closest<HTMLElement>(ACTION_BUTTON_SELECTOR);
  if (!currentButton || !container.contains(currentButton)) return;
  if (currentButton.getAttribute("aria-expanded") === "true") return;

  const buttons = getDialogActionButtons(container);
  if (buttons.length <= 1) return;

  const currentIndex = buttons.indexOf(currentButton);
  if (currentIndex === -1) return;

  const isRtl = getComputedStyle(container).direction === "rtl";
  const nextIndex = computeNextDialogActionIndex(
    currentIndex,
    buttons.length,
    event.key,
    isRtl,
  );
  const nextButton = buttons[nextIndex];
  if (!nextButton || nextButton === currentButton) return;

  event.preventDefault();
  focusWithKeyboard(nextButton);
  nextButton.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * Fallback for AlertDialog popups when focus sits directly on the popup container
 * (e.g., after clicking dialog text) and the user presses ArrowLeft/ArrowRight/Home/End.
 */
export function handleAlertDialogPopupKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
): void {
  if (hasIgnoredModifiers(event) || !isHorizontalNavKey(event.key)) return;
  if (event.target !== event.currentTarget) return;

  const actionsContainer = event.currentTarget.querySelector<HTMLElement>(
    ".buzz-dialog-actions",
  );
  if (!actionsContainer) return;

  const buttons = getDialogActionButtons(actionsContainer);
  if (buttons.length === 0) return;

  const isRtl = getComputedStyle(actionsContainer).direction === "rtl";
  const pickLast =
    event.key === "End" ||
    (event.key === "ArrowLeft" && !isRtl) ||
    (event.key === "ArrowRight" && isRtl);
  const targetButton = buttons[pickLast ? buttons.length - 1 : 0];
  if (!targetButton) return;

  event.preventDefault();
  focusWithKeyboard(targetButton);
  targetButton.scrollIntoView({ block: "nearest", inline: "nearest" });
}

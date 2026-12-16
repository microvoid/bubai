/**
 * MagicCard pointer-tracking spotlight controller.
 *
 * Updates `--card-mx` / `--card-my` CSS custom properties on `[data-nb-magic-card]`
 * elements via Nimbus `mount()` so spotlight tracking survives Astro view transitions
 * and automatically respects `prefers-reduced-motion: reduce`.
 */
import { mount } from "@cloudflare/nimbus-docs/client";

function mountMagicCard(card: HTMLElement): () => void {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const controller = new AbortController();
  const { signal } = controller;

  const onPointerMove = (event: PointerEvent) => {
    if (reducedMotion.matches || event.pointerType === "touch") return;
    const rect = card.getBoundingClientRect();
    card.style.setProperty("--card-mx", `${event.clientX - rect.left}px`);
    card.style.setProperty("--card-my", `${event.clientY - rect.top}px`);
  };

  const onPointerLeave = () => {
    card.style.removeProperty("--card-mx");
    card.style.removeProperty("--card-my");
  };

  card.addEventListener("pointermove", onPointerMove, { passive: true, signal });
  card.addEventListener("pointerleave", onPointerLeave, { passive: true, signal });

  return () => {
    controller.abort();
  };
}

mount("[data-nb-magic-card]", mountMagicCard);

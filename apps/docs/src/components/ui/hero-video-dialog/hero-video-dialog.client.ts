/**
 * HeroVideoDialog client controller.
 *
 * Manages native `<dialog>` open/close, scroll lock, focus restoration,
 * lazy `<video>`/`<iframe>` mount & teardown on close, interactive 3-step
 * Studio Storyboard navigation (pills, Prev/Next, ArrowLeft/ArrowRight),
 * and copy-to-clipboard for the one-line install CTA.
 */
import { lockScroll, mount, unlockScroll } from "@cloudflare/nimbus-docs/client";

const VIDEO_FILE_RE = /\.(mp4|webm|ogg|m4v)(?:[?#].*)?$/i;

function mountHeroVideoDialog(root: HTMLElement): () => void {
  const trigger = root.querySelector<HTMLButtonElement>("[data-nb-hero-video-trigger]");
  const dialog = root.querySelector<HTMLDialogElement>("[data-nb-hero-video-dialog]");
  if (!trigger || !dialog) return () => {};

  const closeBtn = dialog.querySelector<HTMLButtonElement>("[data-nb-hero-video-close]");
  const mediaMount = dialog.querySelector<HTMLElement>("[data-nb-hero-video-mount]");
  const stepBtns = Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-nb-hv-step-btn]"));
  const stepPanels = Array.from(dialog.querySelectorAll<HTMLElement>("[data-nb-hv-step-panel]"));
  const counterEl = dialog.querySelector<HTMLElement>("[data-nb-hv-counter]");
  const prevBtn = dialog.querySelector<HTMLButtonElement>("[data-nb-hv-prev]");
  const nextBtn = dialog.querySelector<HTMLButtonElement>("[data-nb-hv-next]");
  const copyBtn = dialog.querySelector<HTMLButtonElement>("[data-nb-hv-copy]");

  const videoSrc = (root.dataset.videoSrc ?? "").trim();
  const videoTitle = root.dataset.videoTitle || "Product walkthrough";
  const copiedLabel = root.dataset.copiedLabel || "Copied";
  const copyErrorLabel = root.dataset.copyErrorLabel || "Couldn't copy";

  const controller = new AbortController();
  const { signal } = controller;
  let activeStep = 0;
  let pressedOn: EventTarget | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const setStep = (nextIndex: number, moveTabFocus = false) => {
    if (stepBtns.length === 0) return;
    const clamped = Math.max(0, Math.min(stepBtns.length - 1, nextIndex));
    activeStep = clamped;

    stepBtns.forEach((btn, idx) => {
      const selected = idx === clamped;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      btn.classList.toggle("border-primary", selected);
      btn.classList.toggle("bg-primary", selected);
      btn.classList.toggle("text-primary-foreground", selected);
      btn.classList.toggle("border-border", !selected);
      btn.classList.toggle("bg-muted", !selected);
      btn.classList.toggle("text-muted-foreground", !selected);
    });

    stepPanels.forEach((panel, idx) => {
      panel.hidden = idx !== clamped;
    });

    if (counterEl) {
      counterEl.textContent = `${clamped + 1} / ${stepBtns.length}`;
    }
    if (prevBtn) prevBtn.disabled = clamped === 0;
    if (nextBtn) nextBtn.disabled = clamped === stepBtns.length - 1;

    if (moveTabFocus) {
      stepBtns[clamped]?.focus({ preventScroll: true });
    }
  };

  const mountVideo = () => {
    if (!mediaMount || !videoSrc) return;
    mediaMount.innerHTML = "";
    if (VIDEO_FILE_RE.test(videoSrc)) {
      const video = document.createElement("video");
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.src = videoSrc;
      video.className = "h-full w-full bg-black object-contain";
      mediaMount.append(video);
    } else {
      const iframe = document.createElement("iframe");
      iframe.src = videoSrc;
      iframe.title = videoTitle;
      iframe.allow =
        "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
      iframe.allowFullscreen = true;
      iframe.className = "h-full w-full border-0";
      mediaMount.append(iframe);
    }
  };

  const teardownVideo = () => {
    if (!mediaMount) return;
    const video = mediaMount.querySelector("video");
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    const iframe = mediaMount.querySelector("iframe");
    if (iframe) {
      iframe.removeAttribute("src");
    }
    mediaMount.innerHTML = "";
  };

  const openDialog = () => {
    if (dialog.open) return;
    if (videoSrc) {
      mountVideo();
    } else {
      setStep(activeStep);
    }
    dialog.showModal();
    lockScroll();
    closeBtn?.focus({ preventScroll: true });
  };

  const closeDialog = () => {
    if (dialog.open) dialog.close();
  };

  trigger.addEventListener("click", openDialog, { signal });
  closeBtn?.addEventListener("click", closeDialog, { signal });

  dialog.addEventListener(
    "pointerdown",
    (e) => {
      pressedOn = e.target;
    },
    { signal },
  );
  dialog.addEventListener(
    "click",
    (e) => {
      if (e.target === dialog && pressedOn === dialog) closeDialog();
      pressedOn = null;
    },
    { signal },
  );

  dialog.addEventListener(
    "close",
    () => {
      teardownVideo();
      unlockScroll();
      trigger.focus({ preventScroll: true });
    },
    { signal },
  );

  // Storyboard step switching via pills, Prev/Next, and ArrowLeft/ArrowRight
  stepBtns.forEach((btn, idx) => {
    btn.addEventListener("click", () => setStep(idx), { signal });
  });
  prevBtn?.addEventListener("click", () => setStep(activeStep - 1), { signal });
  nextBtn?.addEventListener("click", () => setStep(activeStep + 1), { signal });

  dialog.addEventListener(
    "keydown",
    (e) => {
      if (videoSrc || stepBtns.length === 0) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setStep(activeStep - 1, document.activeElement?.getAttribute("role") === "tab");
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setStep(activeStep + 1, document.activeElement?.getAttribute("role") === "tab");
      } else if (e.key === "Home" && document.activeElement?.getAttribute("role") === "tab") {
        e.preventDefault();
        setStep(0, true);
      } else if (e.key === "End" && document.activeElement?.getAttribute("role") === "tab") {
        e.preventDefault();
        setStep(stepBtns.length - 1, true);
      }
    },
    { signal },
  );

  // Copy one-line install CTA
  if (copyBtn) {
    const labelEl = copyBtn.querySelector<HTMLElement>("[data-nb-hv-copy-label]");
    const copyIcon = copyBtn.querySelector<HTMLElement>("[data-nb-hv-copy-icon]");
    const checkIcon = copyBtn.querySelector<HTMLElement>("[data-nb-hv-check-icon]");
    const defaultLabel = labelEl?.textContent ?? "";

    copyBtn.addEventListener(
      "click",
      async () => {
        const text = copyBtn.dataset.copyText ?? "";
        if (!text) return;
        clearTimeout(copyTimer);
        try {
          await navigator.clipboard.writeText(text);
          if (labelEl) labelEl.textContent = copiedLabel;
          copyIcon?.classList.add("hidden");
          checkIcon?.classList.remove("hidden");
        } catch {
          if (labelEl) labelEl.textContent = copyErrorLabel;
        }
        copyTimer = setTimeout(() => {
          if (labelEl) labelEl.textContent = defaultLabel;
          copyIcon?.classList.remove("hidden");
          checkIcon?.classList.add("hidden");
        }, 1800);
      },
      { signal },
    );
  }

  return () => {
    controller.abort();
    clearTimeout(copyTimer);
    teardownVideo();
    if (dialog.open) {
      dialog.close();
      unlockScroll();
    }
  };
}

mount("[data-nb-hero-video]", mountHeroVideoDialog);

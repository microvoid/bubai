import { useSyncExternalStore } from 'react';
import { Dimensions, type EmitterSubscription } from 'react-native';

let currentWidth = Dimensions.get('window').width;
const listeners = new Set<() => void>();
let subscription: EmitterSubscription | null = null;

const NOOP_SUBSCRIBE = () => () => {};

function subscribeViewportWidth(listener: () => void): () => void {
  listeners.add(listener);
  if (!subscription) {
    currentWidth = Dimensions.get('window').width;
    subscription = Dimensions.addEventListener('change', ({ window }) => {
      if (window.width !== currentWidth) {
        currentWidth = window.width;
        listeners.forEach((cb) => cb());
      }
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && subscription) {
      subscription.remove();
      subscription = null;
    }
  };
}

function getViewportWidth(): number {
  return currentWidth;
}

/**
 * Shared singleton subscription to viewport width changes.
 * Avoids registering one Dimensions listener per list row / message bubble.
 * When `overrideWidth` is supplied, skips subscribing entirely.
 */
export function useViewportWidth(overrideWidth?: number): number {
  const hasOverride = typeof overrideWidth === 'number' && Number.isFinite(overrideWidth);
  const width = useSyncExternalStore(
    hasOverride ? NOOP_SUBSCRIBE : subscribeViewportWidth,
    getViewportWidth,
    getViewportWidth,
  );
  return hasOverride ? overrideWidth : width;
}

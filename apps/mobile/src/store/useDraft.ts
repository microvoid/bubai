import Storage from 'expo-sqlite/kv-store';
import * as SecureStore from 'expo-secure-store';
import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { cached, saveSnapshot } from './localTimeline';

type Scope = (string | null)[];
type Target = { channel: string; thread?: string };
export type ComposerDraft = Target & { text: string };

const listeners = new Map<string, Set<() => void>>();
function draftKey(scope: Scope) {
  return 'bubai.draft.' + Array.from(JSON.stringify(scope), (c) => c.codePointAt(0)!.toString(16)).join('.');
}
function indexKey(account: Scope) {
  return JSON.stringify(['activity-drafts', ...account.slice(0, 3)]);
}
function track(scope: Scope, hasText: boolean) {
  const channel = scope[3];
  if (!channel) return;
  const thread = scope[4] || undefined;
  const key = indexKey(scope);
  const list = cached<Target[]>(key) ?? [];
  const index = list.findIndex((t) => t.channel === channel && t.thread === thread);
  if ((hasText && index === 0) || (!hasText && index < 0)) return;
  if (index >= 0) list.splice(index, 1);
  if (hasText) list.unshift({ channel, thread });
  saveSnapshot(key, list);
}
export function listDrafts(account: Scope, channels: string[]): ComposerDraft[] {
  const targets = cached<Target[]>(indexKey(account)) ?? [];
  const allowed = new Set(channels);
  const candidates = new Map(targets.map((t) => [JSON.stringify(t), t]));
  // SecureStore does not enumerate its keys. Before the index existed, every
  // previously loaded thread also left a scoped SQLite timeline key.
  const prefix = JSON.stringify(['timeline', account[0], account[2], account[1]]).slice(0, -1) + ',';
  const legacy: Target[] = channels.map((channel) => ({ channel }));
  for (const key of Storage.getAllKeysSync()) {
    if (!key.startsWith(prefix)) continue;
    try {
      const [, , , , channel, thread] = JSON.parse(key);
      if (typeof channel === 'string' && typeof thread === 'string') legacy.push({ channel, thread });
    } catch {
      continue;
    }
  }
  for (const target of legacy) candidates.set(JSON.stringify(target), target);
  return [...candidates.values()]
    .filter((t) => allowed.has(t.channel))
    .flatMap((t) => {
      const key = draftKey([...account, t.channel, ...(t.thread ? [t.thread] : [])]);
      const text = SecureStore.getItem(key);
      return text?.trim() ? [{ ...t, text }] : [];
    });
}
export function discardDraft(account: Scope, target: Target) {
  const scope = [...account, target.channel, ...(target.thread ? [target.thread] : [])];
  const key = draftKey(scope);
  SecureStore.setItem(key, '');
  track(scope, false);
  for (const notify of listeners.get(key) ?? []) notify();
}
export function useDraft(...scope: Scope) {
  const key = draftKey(scope);
  const state = useMemo(() => ({ value: SecureStore.getItem(key) ?? '', scope }), [key]);
  const [, render] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (state.value.trim()) track(state.scope, true);
    const notify = () => {
      state.value = SecureStore.getItem(key) ?? '';
      render();
    };
    const callbacks = listeners.get(key) ?? new Set<() => void>();
    callbacks.add(notify);
    listeners.set(key, callbacks);
    return () => {
      callbacks.delete(notify);
      if (!callbacks.size) listeners.delete(key);
    };
  }, [key, state]);
  const update = useCallback(
    (next: string | ((previous: string) => string)) => {
      const value = typeof next === 'function' ? next(state.value) : next;
      if (value === state.value) return;
      SecureStore.setItem(key, value);
      if (Boolean(state.value.trim()) !== Boolean(value.trim())) track(state.scope, Boolean(value.trim()));
      state.value = value;
      render();
    },
    [key, state],
  );
  return [state.value, update, key] as const;
}

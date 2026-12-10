import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { registerBuiltinSlashCommandModules } from './modules';
import { SlashCommandRegistry } from './registry';
import type { SlashCommandContext } from './types';

export type SlashCommandBaseContext = Omit<SlashCommandContext, 'composerLocation'>;

export interface SlashCommandProviderValue {
  registry: SlashCommandRegistry;
  baseContext: SlashCommandBaseContext;
  version: number;
}

const SlashCommandReactContext = createContext<SlashCommandProviderValue | null>(null);

export interface SlashCommandProviderProps {
  context: SlashCommandBaseContext;
  registry?: SlashCommandRegistry;
  children: ReactNode;
}

export function SlashCommandProvider({
  context,
  registry: providedRegistry,
  children,
}: SlashCommandProviderProps) {
  const [defaultRegistry] = useState(() => {
    const instance = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(instance);
    return instance;
  });

  const registry = providedRegistry ?? defaultRegistry;
  const version = useSyncExternalStore(
    registry.subscribe,
    registry.getVersion,
    registry.getVersion,
  );

  const value = useMemo<SlashCommandProviderValue>(
    () => ({
      registry,
      baseContext: context,
      version,
    }),
    [registry, context, version],
  );

  return (
    <SlashCommandReactContext.Provider value={value}>
      {children}
    </SlashCommandReactContext.Provider>
  );
}

export function useOptionalSlashCommandContext(): SlashCommandProviderValue | null {
  return useContext(SlashCommandReactContext);
}

export function useSlashCommandContext(): SlashCommandProviderValue {
  const value = useContext(SlashCommandReactContext);
  if (!value) {
    throw new Error('useSlashCommandContext must be used within a SlashCommandProvider');
  }
  return value;
}

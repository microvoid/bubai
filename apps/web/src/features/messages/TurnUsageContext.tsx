import { createContext, useContext } from 'react';
import type { WorkspaceTurnUsageState } from '@bubai/chat-client';

const TurnUsageContext = createContext<WorkspaceTurnUsageState | null>(null);

export const TurnUsageProvider = TurnUsageContext.Provider;

export function useTurnUsageState(): WorkspaceTurnUsageState | null {
  return useContext(TurnUsageContext);
}

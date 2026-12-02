/**
 * Reserved runtime module for Orca integration.
 * Implement Orca client and RuntimeProvider here when Orca support is added.
 */
export const ORCA_RUNTIME_ID = 'orca' as const;

export interface OrcaRuntimeOptions {
  endpoint?: string;
  token?: string;
}

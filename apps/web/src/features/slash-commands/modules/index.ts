import type { SlashCommandRegistry } from '../registry';
import type { SlashCommandModule } from '../types';
import { channelSlashCommandModule } from './channel.commands';
import { membersSlashCommandModule } from './members.commands';
import { navigationSlashCommandModule } from './navigation.commands';
import { workspaceSlashCommandModule } from './workspace.commands';

export { channelSlashCommandModule } from './channel.commands';
export { membersSlashCommandModule } from './members.commands';
export { navigationSlashCommandModule } from './navigation.commands';
export { workspaceSlashCommandModule } from './workspace.commands';

export const BUILTIN_SLASH_COMMAND_MODULES: readonly SlashCommandModule[] = [
  channelSlashCommandModule,
  membersSlashCommandModule,
  navigationSlashCommandModule,
  workspaceSlashCommandModule,
] as const;

export function registerBuiltinSlashCommandModules(
  registry: SlashCommandRegistry,
): () => void {
  const cleanups = BUILTIN_SLASH_COMMAND_MODULES.map((mod) =>
    registry.registerModule(mod),
  );
  return () => {
    for (const unregister of cleanups) {
      unregister();
    }
  };
}

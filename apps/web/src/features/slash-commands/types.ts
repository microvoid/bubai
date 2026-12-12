import type { LocalePreference, SupportedLocale } from '@bubai/i18n';
import type { ChannelAutoTitleStatus } from '../channel-navigation/channel-display';
import type { ColorMode, ColorModePreference } from '../../shared/theme/service';

export type SlashCommandVisibility = 'featured' | 'searchable';

export type SlashCommandCategory = 'channel' | 'members' | 'navigation' | 'workspace';

export type SlashCommandTone = 'default' | 'danger';

export type SlashCommandPage = 'messages' | 'agents' | 'workshop' | 'activity';

export type SlashCommandComposerLocation = 'channel' | 'thread';

export type SlashCommandNotifyTone = 'success' | 'error' | 'info';

export type SlashCommandIconName =
  | 'hash-plus'
  | 'pin'
  | 'clock'
  | 'bell'
  | 'bell-off'
  | 'archive'
  | 'archive-off'
  | 'trash'
  | 'leave'
  | 'settings'
  | 'topic'
  | 'rename'
  | 'star'
  | 'star-off'
  | 'unread'
  | 'link'
  | 'folder-plus'
  | 'archived-list'
  | 'user-plus'
  | 'dm'
  | 'users'
  | 'close-dm'
  | 'notes'
  | 'community-members'
  | 'search'
  | 'agents'
  | 'workshop'
  | 'find'
  | 'switch'
  | 'activity'
  | 'sidebar'
  | 'close-thread'
  | 'theme'
  | 'language'
  | 'preferences'
  | 'profile'
  | 'workspace-plus'
  | 'local-agent'
  | 'help';

export interface SlashCommandChannel {
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
  replyMode?: string;
  archived?: boolean;
  autoTitleStatus?: ChannelAutoTitleStatus;
  createdByUserId?: string;
  dmKey?: string;
  memberIds?: string[];
  muted?: boolean;
  markedUnread?: boolean;
  starred?: boolean;
  groupId?: string;
}

export interface SlashCommandParticipant {
  id: string;
  name: string;
  role: 'human' | 'agent';
  status?: string;
  archived?: boolean;
  cliId?: string;
  description?: string;
  avatarUrl?: string;
}

export interface SlashCommandMember {
  userId?: string | null;
  agentId?: string | null;
  role?: string;
}

export type SlashCommandTranslateFn = (
  key: string,
  defaultValue: string,
  options?: Record<string, unknown>,
) => string;

export interface SlashCommandActions {
  // Channel actions
  createChannel: (name?: string) => Promise<boolean>;
  togglePinsPanel: () => void;
  toggleSchedulesPanel: () => void;
  setChannelMuted: (channel: SlashCommandChannel, muted: boolean) => Promise<void>;
  requestChannelLifecycle: (
    action: 'archive' | 'delete' | 'leave',
    channel: SlashCommandChannel,
  ) => void;
  unarchiveChannel: (channel: SlashCommandChannel) => Promise<void>;
  openChannelSettings: (channel: SlashCommandChannel) => void;
  updateChannelTopic: (channel: SlashCommandChannel, topic: string) => Promise<boolean>;
  renameChannel: (channel: SlashCommandChannel, name: string) => Promise<boolean>;
  setChannelStarred: (channel: SlashCommandChannel, starred: boolean) => Promise<void>;
  markChannelUnread: (channel: SlashCommandChannel) => Promise<void>;
  copyChannelLink: (channel: SlashCommandChannel) => Promise<void>;
  createSidebarGroup: (name: string) => Promise<boolean>;
  openCreateSidebarGroupDialog: () => void;
  toggleShowArchivedChannels: () => void;

  // Members actions
  openMembersDialog: () => void;
  openAddDmMembersDialog: (channelId: string) => void;
  addChannelMember: (
    channelId: string,
    participant: SlashCommandParticipant,
  ) => Promise<boolean>;
  openNewDmDialog: () => void;
  openDm: (participant: SlashCommandParticipant) => Promise<boolean>;
  closeDm: (channel: SlashCommandChannel) => Promise<void>;
  openNotesToSelf: () => Promise<void>;
  openCommunityMembersDialog: () => void;

  // Navigation actions
  openGlobalSearch: (initialQuery?: string) => void;
  openChannelSearch: (channelId: string, initialQuery?: string) => void;
  openPage: (page: SlashCommandPage) => void;
  openChannel: (channelId: string) => void;
  toggleSidebar: () => void;
  closeThread: () => void;

  // Workspace actions
  setColorMode: (mode: ColorModePreference) => void;
  setLocale: (pref: LocalePreference) => Promise<SupportedLocale>;
  openSettingsDialog: () => void;
  openProfileDialog: () => void;
  openCreateWorkspaceDialog: () => void;
  openNewLocalAgentWizard: () => void;
}

export interface SlashCommandContext {
  page: SlashCommandPage;
  activeChannel: SlashCommandChannel | undefined;
  channels: readonly SlashCommandChannel[];
  participants: readonly SlashCommandParticipant[];
  channelMembers: readonly SlashCommandMember[];
  currentUserId: string;
  isDesktop: boolean;
  workshopEnabled?: boolean;
  isThreadOpen: boolean;
  composerLocation: SlashCommandComposerLocation;
  sidebarOpen: boolean;
  archivedChannelsCount: number;
  showArchivedChannels: boolean;
  colorMode: ColorMode;
  colorModePreference?: ColorModePreference;
  locale: string;
  /** The lowercased command name or alias actually typed by the user (e.g. 'dark'). */
  invokedName?: string;
  actions: SlashCommandActions;
  notify: (text: string, tone?: SlashCommandNotifyTone) => void;
  t: SlashCommandTranslateFn;
}

export interface SlashCommandExecutionResult {
  ok?: boolean;
  message?: string;
  keepMenuOpen?: 'all';
  clearComposer?: boolean;
}

export interface SlashCommandDefinition {
  name: string;
  moduleId: string;
  category: SlashCommandCategory;
  visibility: SlashCommandVisibility;
  priority?: number;
  tone?: SlashCommandTone;
  icon: SlashCommandIconName;
  aliases?: readonly string[];
  keywords?: readonly string[];
  titleKey: string;
  defaultTitle: string;
  descriptionKey: string;
  defaultDescription: string;
  argHintKey?: string;
  defaultArgHint?: string;
  acceptsArgs?: boolean;
  when?: (ctx: SlashCommandContext) => boolean;
  execute: (
    args: string,
    ctx: SlashCommandContext,
  ) => void | SlashCommandExecutionResult | Promise<void | SlashCommandExecutionResult>;
}

export interface SlashCommandModule {
  id: string;
  commands: readonly Omit<SlashCommandDefinition, 'moduleId'>[];
}

export type SlashQueryMatch =
  | {
      mode: 'command';
      query: string;
      fromOffset: number;
      toOffset: number;
    }
  | {
      mode: 'args';
      commandName: string;
      args: string;
      fromOffset: number;
      toOffset: number;
    };

export interface SlashInvocation {
  commandName: string;
  args: string;
}

export interface SlashCommandQueryOptions {
  includeAll?: boolean;
}

export interface SlashCommandQueryResult {
  items: SlashCommandDefinition[];
  totalAvailable: number;
  hiddenCount: number;
  showingAll: boolean;
  query: string;
}

export const SLASH_COMMAND_CATEGORY_ORDER: readonly SlashCommandCategory[] = [
  'channel',
  'members',
  'navigation',
  'workspace',
] as const;

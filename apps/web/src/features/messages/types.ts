import type { MessageMention } from '@bubai/chat-client';
import type { ReactionGroup } from './MessageReactions';
import type { UploadedAttachment } from './ProseMirrorComposer';

export interface Participant {
  id: string;
  name: string;
  role: 'human' | 'agent';
  avatarUrl?: string;
  description?: string;
  archived?: boolean;
  workingDir?: string;
  status: 'online' | 'offline';
  cliId?: string;
  createdAt?: number;
}

export type AgentProgressStepKind =
  | 'read'
  | 'shell'
  | 'task'
  | 'search'
  | 'edit'
  | 'web'
  | 'tool'
  | 'thought'
  | 'phase';

export type AgentProgressStepStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface AgentProgressStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  status: AgentProgressStepStatus;
  detail?: string;
}

export type AgentProgressNarrativeKind = 'thought' | 'phase' | 'action';

export interface AgentProgressNarrativeItem {
  id: string;
  kind: AgentProgressNarrativeKind;
  text: string;
  actor?: string;
  status: AgentProgressStepStatus;
}

export interface AgentProgressSnapshot {
  activeLabel?: string;
  toolCount: number;
  steps: AgentProgressStep[];
  narrative?: AgentProgressNarrativeItem[];
  updatedAt?: number;
}

export type MessageCardStatus =
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'timeout'
  | 'dispatch_failed';

export interface MessageCard {
  title: string;
  status: MessageCardStatus;
  phase?: 'connecting' | 'thinking';
  parallel?: boolean;
  triggerMessageId?: string;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  progress?: AgentProgressSnapshot;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  threadId?: string;
  replyToId?: string;
  senderId: string;
  senderRole: 'human' | 'agent';
  content: string;
  mentions?: MessageMention[];
  card?: MessageCard;
  attachments?: UploadedAttachment[];
  botmuxSessionId?: string;
  adapterMeta?: Record<string, unknown>;
  replyCount?: number;
  unreadReplyCount?: number;
  firstUnreadReplyId?: string;
  replyPreviews?: ChatMessage[];
  reactions?: ReactionGroup[];
  pinned?: boolean;
  justCompleted?: boolean;
  delivery?: 'queued' | 'sending' | 'unconfirmed' | 'failed';
  deliveryError?: string;
  createdAt: number;
  updatedAt?: number;
}

export interface MessageFocus {
  id: string;
  sequence: number;
}

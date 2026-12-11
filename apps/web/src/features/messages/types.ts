import type {
  AgentProgressNarrativeItem,
  AgentProgressNarrativeKind,
  AgentProgressSnapshot,
  AgentProgressStep,
  AgentProgressStepKind,
  AgentProgressStepStatus,
  AgentProgressSubStep,
  MessageCard,
  MessageCardStatus,
  MessageMention,
} from '@bubai/chat-client';
import type { ReactionGroup } from './MessageReactions';
import type { UploadedAttachment } from './ProseMirrorComposer';

export type {
  AgentProgressNarrativeItem,
  AgentProgressNarrativeKind,
  AgentProgressSnapshot,
  AgentProgressStep,
  AgentProgressStepKind,
  AgentProgressStepStatus,
  AgentProgressSubStep,
  MessageCard,
  MessageCardStatus,
};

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

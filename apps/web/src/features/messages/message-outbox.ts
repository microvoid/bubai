import type { MessageMention } from '@buzz-botmux/chat-client';
import type { UploadedAttachment } from './ProseMirrorComposer';

export type OutboxStatus = 'queued' | 'sending' | 'unconfirmed' | 'failed';

export interface OutboxMessage {
  messageId: string;
  channelId: string;
  threadId?: string;
  replyToId?: string;
  shareToChannel?: boolean;
  content: string;
  attachments: UploadedAttachment[];
  mentions?: MessageMention[];
  createdAt: number;
  status: OutboxStatus;
  error?: string;
}

type OutboxPayload = Omit<OutboxMessage, 'status' | 'error'>;
type OutboxDelivery = Pick<OutboxMessage, 'status' | 'error'>;

const queued: OutboxDelivery = { status: 'queued' };

function decode<T>(raw: string | null): T | undefined {
  if (raw === null) return;
  try { return JSON.parse(raw) as T; }
  catch { return undefined; }
}

function readPayload(storage: Storage, key: string, id: string): OutboxPayload | undefined {
  const row = decode<Partial<OutboxPayload>>(storage.getItem(key));
  if (!row || row.messageId !== id || typeof row.channelId !== 'string' ||
      typeof row.content !== 'string' || !Number.isFinite(row.createdAt) ||
      (row.threadId !== undefined && typeof row.threadId !== 'string') ||
      (row.replyToId !== undefined && typeof row.replyToId !== 'string') ||
      (row.shareToChannel !== undefined && typeof row.shareToChannel !== 'boolean') ||
      !Array.isArray(row.attachments) || !row.attachments.every(file =>
        file && typeof file.id === 'string' && typeof file.url === 'string' &&
        typeof file.name === 'string' && typeof file.mimeType === 'string' && Number.isFinite(file.size))) return;
  return row as OutboxPayload;
}

function readDelivery(storage: Storage, key: string): OutboxDelivery {
  const value = decode<Partial<OutboxDelivery>>(storage.getItem(key));
  const status = value?.status;
  if (status !== 'queued' && status !== 'sending' && status !== 'unconfirmed' && status !== 'failed') return queued;
  return typeof value?.error === 'string' ? { status, error: value.error } : { status };
}

export class MessageOutbox {
  private readonly payloadPrefix: string;
  private readonly deliveryPrefix: string;
  private readonly listeners = new Set<() => void>();
  private readonly localDelivery = new Map<string, OutboxDelivery | null>();
  private messages: readonly OutboxMessage[] = [];
  private serialized = '[]';

  constructor(scope: string) {
    const prefix = 'bubai-message-outbox.v1:' + encodeURIComponent(scope) + ':';
    this.payloadPrefix = prefix + 'message:';
    this.deliveryPrefix = prefix + 'delivery:';
    this.refresh();
  }

  snapshot = (): readonly OutboxMessage[] => this.messages;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1 && typeof window !== 'undefined') {
      window.addEventListener('storage', this.onStorage);
      this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage);
    };
  };

  get(id: string): OutboxMessage | undefined {
    try { return this.read(window.localStorage, id); }
    catch { return this.messages.find(message => message.messageId === id); }
  }

  enqueue(entry: OutboxPayload): void {
    try {
      const storage = window.localStorage;
      const key = this.payloadPrefix + entry.messageId;
      if (!readPayload(storage, key, entry.messageId)) {
        storage.removeItem(this.deliveryPrefix + entry.messageId);
        storage.setItem(key, JSON.stringify(entry));
        this.localDelivery.delete(entry.messageId);
      }
    } catch {
      throw new Error('Could not save the message on this device. Please try again.');
    }
    this.refresh();
  }

  update(id: string, status: OutboxStatus, error?: string): void {
    if (this.localDelivery.get(id) === null) return;
    const delivery: OutboxDelivery = error === undefined ? { status } : { status, error };
    try {
      const storage = window.localStorage;
      const key = this.payloadPrefix + id;
      // Status is separate so a racing write cannot restore a confirmed payload.
      if (readPayload(storage, key, id)) {
        storage.setItem(this.deliveryPrefix + id, JSON.stringify(delivery));
        if (storage.getItem(key) === null) storage.removeItem(this.deliveryPrefix + id);
      }
      this.localDelivery.delete(id);
      this.refresh();
    } catch {
      if (!this.messages.some(message => message.messageId === id)) return;
      this.localDelivery.set(id, delivery);
      this.publish(this.messages.map(message => message.messageId === id ? { ...message, ...delivery, error } : message));
    }
  }

  confirm(id: string): void {
    try {
      const storage = window.localStorage;
      storage.removeItem(this.payloadPrefix + id);
      storage.removeItem(this.deliveryPrefix + id);
      this.localDelivery.delete(id);
      this.refresh();
    } catch {
      if (!this.messages.some(message => message.messageId === id)) return;
      this.localDelivery.set(id, null);
      this.publish(this.messages.filter(message => message.messageId !== id));
    }
  }

  private readonly onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(this.payloadPrefix) || event.key.startsWith(this.deliveryPrefix)) {
      this.refresh();
    }
  };

  private read(storage: Storage, id: string): OutboxMessage | undefined {
    const payload = readPayload(storage, this.payloadPrefix + id, id);
    const current = this.localDelivery.get(id);
    if (!payload || current === null) return;
    return { ...payload, ...(current ?? readDelivery(storage, this.deliveryPrefix + id)) };
  }

  private refresh() {
    try {
      const storage = window.localStorage;
      const messages = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (!key?.startsWith(this.payloadPrefix)) continue;
        const message = this.read(storage, key.slice(this.payloadPrefix.length));
        if (message) messages.push(message);
      }
      this.publish(messages.sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId)));
    } catch { /* Keep the last usable view when storage is unavailable. */ }
  }

  private publish(messages: readonly OutboxMessage[]) {
    const serialized = JSON.stringify(messages);
    if (serialized === this.serialized) return;
    this.serialized = serialized;
    this.messages = messages;
    for (const listener of this.listeners) listener();
  }
}

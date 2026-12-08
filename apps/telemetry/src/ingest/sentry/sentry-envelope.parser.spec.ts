import { describe, expect, it } from 'vitest';
import { parseSentryEnvelope } from './sentry-envelope.parser.js';

describe('parseSentryEnvelope', () => {
  it('parses multi-byte UTF-8 length-framed event items and drops non-event noise items', () => {
    const eventPayload = Buffer.from(
      JSON.stringify({
        platform: 'javascript',
        level: 'error',
        message: '中文报错：连接断开 🚀',
      }),
      'utf8',
    );
    const txPayload = Buffer.from(
      JSON.stringify({ type: 'transaction', transaction: '/chat' }),
      'utf8',
    );
    const replayPayload = Buffer.from('{"segment_id":0,"data":"heavy"}', 'utf8');
    const sessionPayload = Buffer.from('{"sid":"abc","status":"ok"}', 'utf8');

    const envelope = Buffer.concat([
      Buffer.from(JSON.stringify({ event_id: '9ec79c33ec9942ab8353589fcb2e04dc' }) + '\n', 'utf8'),
      Buffer.from(JSON.stringify({ type: 'transaction', length: txPayload.byteLength }) + '\n', 'utf8'),
      txPayload,
      Buffer.from('\n', 'utf8'),
      Buffer.from(JSON.stringify({ type: 'event', length: eventPayload.byteLength }) + '\n', 'utf8'),
      eventPayload,
      Buffer.from('\n', 'utf8'),
      Buffer.from(JSON.stringify({ type: 'replay_event', length: replayPayload.byteLength }) + '\n', 'utf8'),
      replayPayload,
      Buffer.from('\n', 'utf8'),
      Buffer.from(JSON.stringify({ type: 'session' }) + '\n', 'utf8'),
      sessionPayload,
    ]);

    const parsed = parseSentryEnvelope(envelope);
    expect(parsed.eventId).toBe('9ec79c33ec9942ab8353589fcb2e04dc');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.event_id).toBe('9ec79c33ec9942ab8353589fcb2e04dc');
    expect(parsed.events[0]?.message).toBe('中文报错：连接断开 🚀');
    expect(parsed.droppedTypes).toEqual(['transaction', 'replay_event', 'session']);
  });

  it('handles newline-delimited items without length or trailing newline', () => {
    const raw = [
      JSON.stringify({ event_id: 'evt123' }),
      JSON.stringify({ type: 'client_report' }),
      JSON.stringify({ discarded_events: [] }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify({ message: 'no trailing newline' }),
    ].join('\n');

    const parsed = parseSentryEnvelope(raw);
    expect(parsed.eventId).toBe('evt123');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.message).toBe('no trailing newline');
    expect(parsed.droppedTypes).toEqual(['client_report']);
  });

  it('rejects truncated length-delimited items and malformed headers', () => {
    const truncated = Buffer.from(
      `${JSON.stringify({ event_id: '1' })}\n${JSON.stringify({ type: 'event', length: 999 })}\n{"a":1}`,
      'utf8',
    );
    expect(() => parseSentryEnvelope(truncated)).toThrow(/truncated/i);
    expect(() => parseSentryEnvelope('not-json\n')).toThrow(/Invalid Sentry envelope header/i);
  });
});

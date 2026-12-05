import { describe, expect, it } from 'bun:test';
import { DesktopBridgeSession } from '../../apps/web/src/features/auth/desktop-session';

describe('desktop bridge session lifecycle', () => {
  it('starts once across repeated renders and stops before an account change', async () => {
    const calls: string[] = [];
    const session = new DesktopBridgeSession(async () => { calls.push('stop'); });
    const start = async () => { calls.push('start-a'); };
    await Promise.all([session.setSession('a', start), session.setSession('a', start)]);
    await session.setSession('b', async () => { calls.push('start-b'); });
    await session.setSession(null);
    expect(calls).toEqual(['stop', 'start-a', 'stop', 'start-b', 'stop']);
  });
  it('waits for an in-flight startup before stopping on logout', async () => {
    const calls: string[] = [];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const session = new DesktopBridgeSession(async () => { calls.push('stop'); });
    const starting = session.setSession('a', async () => { calls.push('start'); await pending; });
    await new Promise(resolve => setTimeout(resolve, 0));
    const stopping = session.setSession(null);
    finish();
    await Promise.all([starting, stopping]);
    expect(calls).toEqual(['stop', 'start', 'stop']);
  });
  it('retries a failed stop without leaving the account transition stuck', async () => {
    let failStop = false;
    let stops = 0;
    const session = new DesktopBridgeSession(async () => {
      stops += 1;
      if (failStop) { failStop = false; throw new Error('stop failed'); }
    });
    await session.setSession('a', async () => {});
    failStop = true;
    await expect(session.setSession(null)).rejects.toThrow('stop failed');
    await session.setSession(null);
    expect(stops).toBe(3);
  });
  it('allows retry after native startup fails', async () => {
    const session = new DesktopBridgeSession(async () => {});
    await expect(session.setSession('a', async () => { throw new Error('Credential store unavailable'); })).rejects.toThrow('Credential store unavailable');
    let started = false;
    await session.setSession('a', async () => { started = true; });
    expect(started).toBe(true);
  });
});

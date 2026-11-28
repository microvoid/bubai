import { setTimeout as delay } from 'node:timers/promises';
import { activateOnDaemon, daemonRequest, startDaemon, stopDaemonAndWait, type Status } from './daemon';

function mergeStatus(main: Status | null, companion: Status | null): Status | null {
  if (!main) return companion;
  if (!companion || companion.legacyOwnerPid !== main.pid) return main;
  const directAgents = [...new Set([...main.directAgents, ...companion.directAgents])];
  const piAgents = [...new Set([...(main.piAgents ?? []), ...(companion.piAgents ?? [])])];
  let mode = main.mode;
  if (directAgents.length) mode = main.mode === 'botmux' || main.mode === 'hybrid' ? 'hybrid' : 'direct';
  return {
    ...main,
    state: main.state === 'online' && companion.state === 'online' ? 'online' : 'connecting',
    online: main.online + companion.online,
    mode,
    directAgents,
    piAgents,
  };
}

export async function combinedBridgeStatus(): Promise<Status | null> {
  const [main, companion] = await Promise.all([daemonRequest(), daemonRequest(false, 'companion')]);
  return mergeStatus(main, companion);
}

export async function stopBridges(): Promise<Status | null> {
  const companion = await stopDaemonAndWait('companion');
  const main = await stopDaemonAndWait('main');
  return mergeStatus(main, companion);
}

export async function activateLegacyAgents(
  main: Status, ids: string[], connectionArgs: string[],
  listAgents?: () => Promise<{ agents: { id: string; externalId?: string | null }[] }>,
): Promise<void> {
  // Old bridges report only online IDs. Wait for discovery before deciding which IDs need a second gateway.
  const deadline = Date.now() + 60_000;
  for (;;) {
    const current = await daemonRequest();
    if (!current || current.pid !== main.pid) throw new Error('The bridge changed during activation. Retry the add command.');
    if (current.state === 'online') {
      const hosted = new Set([...current.directAgents, ...(current.piAgents ?? [])]);
      if (hosted.size && ids.some(id => !hosted.has(id)) && listAgents) {
        const { agents } = await listAgents();
        for (const agent of agents) {
          if (agent.externalId && hosted.has(agent.id)) hosted.add(agent.externalId);
        }
      }
      ids = ids.filter(id => !hosted.has(id));
      break;
    }
    if (Date.now() >= deadline) throw new Error('The existing bridge is still connecting. Retry after it comes online.');
    await delay(150);
  }
  if (!ids.length) return;

  // A legacy-to-legacy restart can leave the previous companion alive until its owner check runs.
  let companion = await daemonRequest(false, 'companion');
  while (companion && companion.legacyOwnerPid !== main.pid) {
    if (Date.now() >= deadline) throw new Error('The previous bridge companion has not stopped.');
    await delay(150);
    companion = await daemonRequest(false, 'companion');
  }
  await startDaemon(async () => [
    ...connectionArgs, '--runtime', 'direct', '--companion-owner', String(main.pid),
  ], 'companion', true);

  const [owner, ready] = await Promise.all([daemonRequest(), daemonRequest(false, 'companion')]);
  if (owner?.pid !== main.pid || ready?.legacyOwnerPid !== main.pid) {
    throw new Error('The bridge changed during activation. Retry the add command.');
  }
  await activateOnDaemon(ids, 'companion');
}

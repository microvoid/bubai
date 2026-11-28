const screens = new Set([
  'activity', 'agent', 'agents', 'channel', 'connect', 'device', 'invite',
  'members', 'search', 'settings', 'terminal', 'thread',
]);

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  // In bubai://channel/123 the first screen is the URL authority. Expo Router's
  // synchronous iOS startup otherwise treats only /123 as the initial path.
  const link = /^bubai:\/\/([^/?#]+)(.*)$/i.exec(path);
  if (!link || !screens.has(link[1].toLowerCase())) return path;
  return '/' + link[1].toLowerCase() + link[2];
}

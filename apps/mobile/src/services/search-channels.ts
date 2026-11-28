import type { ChannelDirectoryEntry } from '@buzz-botmux/chat-client';

const wordCharacter = /[\p{L}\p{N}]/u;

// Buzz orders exact names, prefixes, word starts, substrings, word initials, then subsequences.
function nameRank(name: string, needle: string): number | undefined {
  const label = name.toLowerCase();
  if (label === needle) return 0;
  if (label.startsWith(needle)) return 1;
  let hasSubstring = false;
  for (let i = label.indexOf(needle); i >= 0; i = label.indexOf(needle, i + 1)) {
    if (!wordCharacter.test(label[i - 1])) return 2;
    hasSubstring = true;
  }
  if (hasSubstring) return 3;
  const query = Array.from(needle.replace(/\s+/g, ''));
  let matched = 0;
  // Track possible lengths of the typed prefix matched at the previous character
  // and anywhere earlier. Only a word boundary lets a new run start.
  let previous = new Set<number>();
  const earlier = new Set([0]);
  let wordStart = true;
  for (const char of label) {
    if (query[matched] === char) matched++;
    const next = new Set<number>();
    for (const length of wordStart ? earlier : previous) {
      if (query[length] === char) next.add(length + 1);
    }
    if (next.has(query.length)) return 4;
    for (const length of next) earlier.add(length);
    previous = next;
    wordStart = !wordCharacter.test(char);
  }
  return matched === query.length ? 5 : undefined;
}

export function searchDirectory(entries: ChannelDirectoryEntry[], query: string) {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  return entries.flatMap((entry, order) => {
    if ((!needle || entry.archived || entry.visibility === 'private') && !entry.joined) return [];
    const rank = nameRank(entry.name, needle);
    return rank == null ? [] : [{ entry, order, rank: rank + (entry.archived ? 0.5 : 0) }];
  }).sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.entry.joined !== b.entry.joined) return a.entry.joined ? -1 : 1;
    if (a.entry.joined) return a.order - b.order;
    return a.entry.name.localeCompare(b.entry.name) || a.entry.id.localeCompare(b.entry.id);
  }).slice(0, 8).map(({ entry }) => entry);
}

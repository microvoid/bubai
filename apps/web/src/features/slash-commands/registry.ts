import {
  SLASH_COMMAND_CATEGORY_ORDER,
  type SlashCommandCategory,
  type SlashCommandContext,
  type SlashCommandDefinition,
  type SlashCommandModule,
  type SlashCommandQueryOptions,
  type SlashCommandQueryResult,
} from './types';

const VALID_COMMAND_TOKEN_RE = /^[a-z0-9?][a-z0-9_-]*$/;

const CATEGORY_RANK: Readonly<Record<SlashCommandCategory, number>> = {
  channel: SLASH_COMMAND_CATEGORY_ORDER.indexOf('channel'),
  members: SLASH_COMMAND_CATEGORY_ORDER.indexOf('members'),
  navigation: SLASH_COMMAND_CATEGORY_ORDER.indexOf('navigation'),
  workspace: SLASH_COMMAND_CATEGORY_ORDER.indexOf('workspace'),
};

function normalizeToken(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let needleIndex = 0;
  for (let i = 0; i < haystack.length && needleIndex < needle.length; i += 1) {
    if (haystack[i] === needle[needleIndex]) {
      needleIndex += 1;
    }
  }
  return needleIndex === needle.length;
}

function compareByPriorityAndName(
  a: SlashCommandDefinition,
  b: SlashCommandDefinition,
): number {
  const pa = a.priority ?? 100;
  const pb = b.priority ?? 100;
  if (pa !== pb) return pa - pb;
  return a.name.localeCompare(b.name);
}

function scoreCommand(
  cmd: SlashCommandDefinition,
  rawQuery: string,
  ctx: SlashCommandContext,
): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 0;

  const hyphenQuery = q.replace(/\s+/g, '-');
  const name = cmd.name;
  const aliases = cmd.aliases ?? [];

  let best = 0;

  // 1. Primary command name exact match
  if (name === q || name === hyphenQuery) {
    best = Math.max(best, 1000);
  }

  // 2. Primary command name prefix match
  if (name.startsWith(q) || name.startsWith(hyphenQuery)) {
    // Give a small bonus if the query is also an exact alias (e.g. `archive` -> `/archive-channel` beats `/archived`)
    const exactAliasBonus = aliases.some((a) => a === q || a === hyphenQuery) ? 40 : 0;
    best = Math.max(best, 850 + exactAliasBonus);
  }

  // 3. Alias exact / prefix match
  for (const alias of aliases) {
    if (alias === q || alias === hyphenQuery) {
      best = Math.max(best, 800);
    } else if (alias.startsWith(q) || alias.startsWith(hyphenQuery)) {
      best = Math.max(best, 700);
    }
  }

  // 4. Primary command name substring / subsequence match
  if (name.includes(q) || name.includes(hyphenQuery)) {
    best = Math.max(best, 550);
  } else if (hyphenQuery.length >= 2 && isSubsequence(hyphenQuery, name)) {
    best = Math.max(best, 450);
  }

  // 5. Alias substring / subsequence match
  for (const alias of aliases) {
    if (alias.includes(q) || alias.includes(hyphenQuery)) {
      best = Math.max(best, 400);
    } else if (hyphenQuery.length >= 2 && isSubsequence(hyphenQuery, alias)) {
      best = Math.max(best, 360);
    }
  }

  // 6. Keywords match (English + multilingual keywords)
  if (cmd.keywords) {
    for (const rawKeyword of cmd.keywords) {
      const keyword = rawKeyword.toLowerCase();
      if (keyword === q) {
        best = Math.max(best, 320);
      } else if (keyword.startsWith(q)) {
        best = Math.max(best, 290);
      } else if (keyword.includes(q)) {
        best = Math.max(best, 250);
      }
    }
  }

  // 7. Localized title & default English title match
  const localizedTitle = ctx.t(cmd.titleKey, cmd.defaultTitle).toLowerCase();
  if (localizedTitle === q) {
    best = Math.max(best, 310);
  } else if (localizedTitle.startsWith(q)) {
    best = Math.max(best, 280);
  } else if (localizedTitle.includes(q)) {
    best = Math.max(best, 240);
  }

  const defaultTitle = cmd.defaultTitle.toLowerCase();
  if (defaultTitle !== localizedTitle) {
    if (defaultTitle.startsWith(q)) {
      best = Math.max(best, 220);
    } else if (defaultTitle.includes(q)) {
      best = Math.max(best, 200);
    }
  }

  // 8. Localized description & default English description match
  const localizedDescription = ctx
    .t(cmd.descriptionKey, cmd.defaultDescription)
    .toLowerCase();
  if (localizedDescription.includes(q)) {
    best = Math.max(best, 150);
  }

  const defaultDescription = cmd.defaultDescription.toLowerCase();
  if (defaultDescription !== localizedDescription && defaultDescription.includes(q)) {
    best = Math.max(best, 120);
  }

  return best;
}

export class SlashCommandRegistry {
  private readonly commandsByName = new Map<string, SlashCommandDefinition>();
  private readonly aliasToName = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private notifyChange(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  register(cmd: SlashCommandDefinition): () => void {
    const name = normalizeToken(cmd.name);
    if (!VALID_COMMAND_TOKEN_RE.test(name)) {
      throw new Error(`Invalid slash command name: "${cmd.name}"`);
    }

    if (this.commandsByName.has(name)) {
      throw new Error(`Slash command "/${name}" is already registered`);
    }
    const aliasConflict = this.aliasToName.get(name);
    if (aliasConflict) {
      throw new Error(
        `Slash command "/${name}" conflicts with alias of "/${aliasConflict}"`,
      );
    }

    const normalizedAliases: string[] = [];
    const seenAliases = new Set<string>();
    for (const rawAlias of cmd.aliases ?? []) {
      const alias = normalizeToken(rawAlias);
      if (!VALID_COMMAND_TOKEN_RE.test(alias)) {
        throw new Error(`Invalid slash command alias "${rawAlias}" for "/${name}"`);
      }
      if (alias === name || seenAliases.has(alias)) {
        throw new Error(`Duplicate alias "${alias}" on slash command "/${name}"`);
      }
      if (this.commandsByName.has(alias)) {
        throw new Error(
          `Slash command alias "/${alias}" for "/${name}" conflicts with command "/${alias}"`,
        );
      }
      const existingOwner = this.aliasToName.get(alias);
      if (existingOwner) {
        throw new Error(
          `Slash command alias "/${alias}" for "/${name}" conflicts with alias of "/${existingOwner}"`,
        );
      }
      seenAliases.add(alias);
      normalizedAliases.push(alias);
    }

    const normalized: SlashCommandDefinition = {
      ...cmd,
      name,
      aliases: normalizedAliases.length > 0 ? normalizedAliases : undefined,
    };

    this.commandsByName.set(name, normalized);
    for (const alias of normalizedAliases) {
      this.aliasToName.set(alias, name);
    }
    this.notifyChange();

    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      if (this.commandsByName.get(name) !== normalized) return;
      this.commandsByName.delete(name);
      for (const alias of normalizedAliases) {
        if (this.aliasToName.get(alias) === name) {
          this.aliasToName.delete(alias);
        }
      }
      this.notifyChange();
    };
  }

  registerModule(mod: SlashCommandModule): () => void {
    const cleanups: Array<() => void> = [];
    try {
      for (const entry of mod.commands) {
        const unregister = this.register({
          ...entry,
          moduleId: mod.id,
        });
        cleanups.push(unregister);
      }
    } catch (error) {
      for (const undo of cleanups) {
        undo();
      }
      throw error;
    }

    return () => {
      for (const undo of cleanups) {
        undo();
      }
    };
  }

  getAllCommands(): SlashCommandDefinition[] {
    return Array.from(this.commandsByName.values()).sort(compareByPriorityAndName);
  }

  getAvailableCommands(ctx: SlashCommandContext): SlashCommandDefinition[] {
    const result: SlashCommandDefinition[] = [];
    for (const cmd of this.commandsByName.values()) {
      if (!cmd.when || cmd.when(ctx)) {
        result.push(cmd);
      }
    }
    result.sort(compareByPriorityAndName);
    return result;
  }

  resolveExact(
    nameOrAlias: string,
    ctx: SlashCommandContext,
  ): SlashCommandDefinition | null {
    const key = normalizeToken(nameOrAlias);
    if (!key) return null;
    const direct = this.commandsByName.get(key);
    const targetName = direct ? key : this.aliasToName.get(key);
    if (!targetName) return null;
    const cmd = this.commandsByName.get(targetName);
    if (!cmd) return null;
    if (cmd.when && !cmd.when(ctx)) return null;
    return cmd;
  }

  query(
    rawQuery: string,
    ctx: SlashCommandContext,
    options?: SlashCommandQueryOptions,
  ): SlashCommandQueryResult {
    const available = this.getAvailableCommands(ctx);
    const totalAvailable = available.length;
    const trimmed = rawQuery.trim();

    if (trimmed === '') {
      if (options?.includeAll) {
        const items = [...available].sort((a, b) => {
          const ca = CATEGORY_RANK[a.category];
          const cb = CATEGORY_RANK[b.category];
          if (ca !== cb) return ca - cb;
          return compareByPriorityAndName(a, b);
        });
        return {
          items,
          totalAvailable,
          hiddenCount: 0,
          showingAll: true,
          query: '',
        };
      }

      const featured = available.filter((cmd) => cmd.visibility === 'featured');
      return {
        items: featured,
        totalAvailable,
        hiddenCount: Math.max(0, totalAvailable - featured.length),
        showingAll: false,
        query: '',
      };
    }

    const scored: Array<{ cmd: SlashCommandDefinition; score: number }> = [];
    for (const cmd of available) {
      const score = scoreCommand(cmd, trimmed, ctx);
      if (score > 0) {
        scored.push({ cmd, score });
      }
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return compareByPriorityAndName(a.cmd, b.cmd);
    });

    return {
      items: scored.map((entry) => entry.cmd),
      totalAvailable,
      hiddenCount: 0,
      showingAll: true,
      query: trimmed,
    };
  }
}

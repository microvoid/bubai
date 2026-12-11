import { Fragment, useEffect, useId, useRef, type ReactNode } from 'react';
import {
  ArchiveIcon,
  ArchiveOffIcon,
  ArrowsLeftRightIcon,
  BellIcon,
  BellSlashIcon,
  CaretDownIcon,
  CaretUpIcon,
  ChatCircleIcon,
  ChatUnreadIcon,
  ClockIcon,
  FileTextIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GearIcon,
  GlobeIcon,
  HashIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  NoteIcon,
  PaletteIcon,
  PencilSimpleIcon,
  PinIcon,
  PlusIcon,
  QuestionIcon,
  RobotIcon,
  SidebarIcon,
  SignOutIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  StarFilledIcon,
  TerminalWindowIcon,
  TrashIcon,
  UserCircleIcon,
  UsersIcon,
  UsersPlusIcon,
  XCircleIcon,
  XIcon,
} from '../../design-system/icons/index';
import {
  SLASH_COMMAND_CATEGORY_ORDER,
  type SlashCommandCategory,
  type SlashCommandDefinition,
  type SlashCommandIconName,
  type SlashCommandQueryResult,
  type SlashCommandTranslateFn,
} from './types';
import styles from './SlashCommandMenu.module.css';

export function SlashCommandIcon({
  name,
  size = 15,
}: {
  name: SlashCommandIconName;
  size?: number;
}) {
  switch (name) {
    case 'hash-plus':
      return <HashIcon size={size} aria-hidden="true" />;
    case 'pin':
      return <PinIcon size={size} aria-hidden="true" />;
    case 'clock':
      return <ClockIcon size={size} aria-hidden="true" />;
    case 'bell':
      return <BellIcon size={size} aria-hidden="true" />;
    case 'bell-off':
      return <BellSlashIcon size={size} aria-hidden="true" />;
    case 'archive':
      return <ArchiveIcon size={size} aria-hidden="true" />;
    case 'archive-off':
      return <ArchiveOffIcon size={size} aria-hidden="true" />;
    case 'trash':
      return <TrashIcon size={size} aria-hidden="true" />;
    case 'leave':
      return <SignOutIcon size={size} aria-hidden="true" />;
    case 'settings':
      return <GearIcon size={size} aria-hidden="true" />;
    case 'topic':
      return <FileTextIcon size={size} aria-hidden="true" />;
    case 'rename':
      return <PencilSimpleIcon size={size} aria-hidden="true" />;
    case 'star':
    case 'star-off':
      return <StarFilledIcon size={size} aria-hidden="true" />;
    case 'unread':
      return <ChatUnreadIcon size={size} aria-hidden="true" />;
    case 'link':
      return <LinkIcon size={size} aria-hidden="true" />;
    case 'folder-plus':
      return <FolderPlusIcon size={size} aria-hidden="true" />;
    case 'archived-list':
      return <FolderOpenIcon size={size} aria-hidden="true" />;
    case 'user-plus':
      return <UsersPlusIcon size={size} aria-hidden="true" />;
    case 'dm':
      return <ChatCircleIcon size={size} aria-hidden="true" />;
    case 'users':
    case 'community-members':
      return <UsersIcon size={size} aria-hidden="true" />;
    case 'close-dm':
      return <XCircleIcon size={size} aria-hidden="true" />;
    case 'notes':
      return <NoteIcon size={size} aria-hidden="true" />;
    case 'search':
    case 'find':
      return <MagnifyingGlassIcon size={size} aria-hidden="true" />;
    case 'agents':
      return <RobotIcon size={size} aria-hidden="true" />;
    case 'workshop':
      return <SparklesIcon size={size} aria-hidden="true" />;
    case 'switch':
      return <ArrowsLeftRightIcon size={size} aria-hidden="true" />;
    case 'activity':
      return <BellIcon size={size} aria-hidden="true" />;
    case 'sidebar':
      return <SidebarIcon size={size} aria-hidden="true" />;
    case 'close-thread':
      return <XIcon size={size} aria-hidden="true" />;
    case 'theme':
      return <PaletteIcon size={size} aria-hidden="true" />;
    case 'language':
      return <GlobeIcon size={size} aria-hidden="true" />;
    case 'preferences':
      return <SlidersHorizontalIcon size={size} aria-hidden="true" />;
    case 'profile':
      return <UserCircleIcon size={size} aria-hidden="true" />;
    case 'workspace-plus':
      return <PlusIcon size={size} aria-hidden="true" />;
    case 'local-agent':
      return <TerminalWindowIcon size={size} aria-hidden="true" />;
    case 'help':
      return <QuestionIcon size={size} aria-hidden="true" />;
  }
}

function getCategoryLabel(
  category: SlashCommandCategory,
  t: SlashCommandTranslateFn,
): string {
  switch (category) {
    case 'channel':
      return t('chat:slashCommands.categories.channel', 'Channel');
    case 'members':
      return t('chat:slashCommands.categories.members', 'Members');
    case 'navigation':
      return t('chat:slashCommands.categories.navigation', 'Navigation');
    case 'workspace':
      return t('chat:slashCommands.categories.workspace', 'Workspace');
  }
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

/**
 * Returns the matched alias to display alongside the primary command name when
 * the user's query matched via an alias (e.g. `/dark` -> `/theme`, `/nc` -> `/new-channel`)
 * rather than directly matching a substring of the primary command name.
 */
function findMatchedAlias(
  cmd: SlashCommandDefinition,
  rawQuery: string,
): string | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q || !cmd.aliases?.length) return null;
  const hyphenQuery = q.replace(/\s+/g, '-');

  if (cmd.name.includes(q) || cmd.name.includes(hyphenQuery)) {
    return null;
  }

  const exact = cmd.aliases.find((alias) => alias === q || alias === hyphenQuery);
  if (exact) return exact;

  const prefix = cmd.aliases.find(
    (alias) => alias.startsWith(q) || alias.startsWith(hyphenQuery),
  );
  if (prefix) return prefix;

  const substring = cmd.aliases.find(
    (alias) => alias.includes(q) || alias.includes(hyphenQuery),
  );
  if (substring) return substring;

  if (hyphenQuery.length >= 2) {
    const subseq = cmd.aliases.find((alias) => isSubsequence(hyphenQuery, alias));
    if (subseq) return subseq;
  }

  return null;
}

function renderHighlightedText(
  text: string,
  rawQuery: string,
  markClassName: string,
  allowSubsequence = true,
): ReactNode {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return text;

  const lower = text.toLowerCase();
  const hyphenQuery = q.replace(/\s+/g, '-');

  let matchNeedle = q;
  let startIndex = lower.indexOf(q);
  if (startIndex === -1 && hyphenQuery !== q) {
    matchNeedle = hyphenQuery;
    startIndex = lower.indexOf(hyphenQuery);
  }

  if (startIndex !== -1) {
    const endIndex = startIndex + matchNeedle.length;
    return (
      <>
        {startIndex > 0 ? text.slice(0, startIndex) : null}
        <mark className={markClassName}>{text.slice(startIndex, endIndex)}</mark>
        {endIndex < text.length ? text.slice(endIndex) : null}
      </>
    );
  }

  if (!allowSubsequence || hyphenQuery.length < 2) {
    return text;
  }

  const matchedPositions: number[] = [];
  let cursor = 0;
  for (let i = 0; i < lower.length && cursor < hyphenQuery.length; i += 1) {
    if (lower[i] === hyphenQuery[cursor]) {
      matchedPositions.push(i);
      cursor += 1;
    }
  }
  if (cursor !== hyphenQuery.length) {
    return text;
  }

  // Coalesce contiguous matched indices into ranges to keep DOM and visual marks clean.
  const ranges: Array<[number, number]> = [];
  for (const pos of matchedPositions) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === pos) {
      last[1] = pos + 1;
    } else {
      ranges.push([pos, pos + 1]);
    }
  }

  const parts: ReactNode[] = [];
  let prev = 0;
  for (const [start, end] of ranges) {
    if (start > prev) {
      parts.push(<Fragment key={`t-${prev}`}>{text.slice(prev, start)}</Fragment>);
    }
    parts.push(
      <mark key={`m-${start}`} className={markClassName}>
        {text.slice(start, end)}
      </mark>,
    );
    prev = end;
  }
  if (prev < text.length) {
    parts.push(<Fragment key={`t-${prev}`}>{text.slice(prev)}</Fragment>);
  }
  return parts;
}

export interface SlashCommandMenuProps {
  result: SlashCommandQueryResult;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (cmd: SlashCommandDefinition) => void;
  onShowAll: () => void;
  onShowSuggested?: () => void;
  t: SlashCommandTranslateFn;
  listId?: string;
  getOptionId?: (index: number, cmd: SlashCommandDefinition) => string;
}

export function SlashCommandMenu({
  result,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onShowAll,
  onShowSuggested,
  t,
  listId: externalListId,
  getOptionId,
}: SlashCommandMenuProps) {
  const generatedListId = useId();
  const listId = externalListId ?? generatedListId;
  const listRef = useRef<HTMLDivElement | null>(null);
  const { items, totalAvailable, hiddenCount, showingAll, query } = result;
  const clampedIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [clampedIndex, items.length]);

  const indexByName = new Map<string, number>();
  items.forEach((cmd, index) => {
    indexByName.set(cmd.name, index);
  });

  const shouldGroupByCategory = showingAll && query === '';
  const groupedSections = shouldGroupByCategory
    ? SLASH_COMMAND_CATEGORY_ORDER.map((category) => ({
        category,
        commands: items.filter((cmd) => cmd.category === category),
      })).filter((section) => section.commands.length > 0)
    : null;

  const normalizedQuery = query.trim().toLowerCase();
  const hyphenQuery = normalizedQuery.replace(/\s+/g, '-');

  const renderOption = (cmd: SlashCommandDefinition) => {
    const idx = indexByName.get(cmd.name) ?? 0;
    const selected = idx === clampedIndex;
    const description = t(cmd.descriptionKey, cmd.defaultDescription);
    const argHint =
      cmd.argHintKey && cmd.defaultArgHint
        ? t(cmd.argHintKey, cmd.defaultArgHint)
        : cmd.defaultArgHint;
    const matchedAlias = normalizedQuery ? findMatchedAlias(cmd, query) : null;
    const nameDirectMatch =
      normalizedQuery !== '' &&
      (cmd.name.includes(normalizedQuery) || cmd.name.includes(hyphenQuery));
    const highlightDescription =
      normalizedQuery !== '' && !matchedAlias && !nameDirectMatch;
    const categoryLabel = getCategoryLabel(cmd.category, t);

    return (
      <div
        key={cmd.name}
        id={getOptionId ? getOptionId(idx, cmd) : `${listId}-${cmd.name}`}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        data-testid={`composer-slash-option-${cmd.name}`}
        data-tone={cmd.tone ?? 'default'}
        data-visibility={cmd.visibility}
        className={styles.option}
        onPointerDown={(e) => {
          if (e.button === 0) e.preventDefault();
        }}
        onPointerMove={() => {
          if (idx !== clampedIndex) onActiveIndexChange(idx);
        }}
        onClick={() => onSelect(cmd)}
      >
        <span className={styles.iconSlot} aria-hidden="true">
          <SlashCommandIcon name={cmd.icon} size={15} />
        </span>

        <span className={styles.body}>
          <span className={styles.primaryRow}>
            <span className={styles.commandName}>
              /
              {normalizedQuery && !matchedAlias
                ? renderHighlightedText(cmd.name, query, styles.matchMark)
                : cmd.name}
            </span>
            {matchedAlias && (
              <span
                className={styles.aliasBadge}
                data-slash-alias={matchedAlias}
                aria-label={t('chat:slashCommands.matchedAliasAria', 'Matched alias /{alias}', {
                  alias: matchedAlias,
                })}
              >
                /{renderHighlightedText(matchedAlias, query, styles.matchMark)}
              </span>
            )}
            {argHint && <span className={styles.argHint}>{argHint}</span>}
          </span>
          <span className={styles.description}>
            {highlightDescription
              ? renderHighlightedText(description, query, styles.matchMarkSubtle, false)
              : description}
          </span>
        </span>

        <span className={styles.trailingSlot} aria-hidden="true">
          {selected ? (
            <span className={styles.selectedKeys}>
              {cmd.acceptsArgs && <kbd className={styles.kbd}>Tab</kbd>}
              <kbd className={styles.kbd}>↵</kbd>
            </span>
          ) : !shouldGroupByCategory ? (
            <span className={styles.categoryTag}>{categoryLabel}</span>
          ) : null}
        </span>
      </div>
    );
  };

  const headerTitle = query
    ? t('chat:slashCommands.headerMatching', 'Commands matching "/{query}"', { query })
    : showingAll
      ? t('chat:slashCommands.headerAll', 'All commands')
      : t('chat:slashCommands.headerSuggested', 'Quick commands');

  const showDiscoverFooter = !query && !showingAll && hiddenCount > 0;
  const showCollapseFooter = !query && showingAll && Boolean(onShowSuggested);

  return (
    <section
      className={styles.popup}
      data-testid="composer-slash-menu"
      data-slash-menu=""
      data-showing-all={showingAll ? 'true' : undefined}
      aria-label={t('chat:slashCommands.menuAria', 'Slash commands')}
    >
      <div className={styles.header}>
        <span className={styles.headerTitleGroup}>
          <span className={styles.headerTitle}>{headerTitle}</span>
          {items.length > 0 && (
            <span className={styles.headerCount} aria-hidden="true">
              {items.length}
            </span>
          )}
        </span>
        <span className={styles.headerKeys} aria-hidden="true">
          <span className={styles.keyPair}>
            <kbd className={styles.kbd}>↑↓</kbd>
            <span>{t('chat:slashCommands.keyNavigate', 'Navigate')}</span>
          </span>
          <span className={styles.keyPair}>
            <kbd className={styles.kbd}>Tab</kbd>
            <span>{t('chat:slashCommands.keyComplete', 'Complete')}</span>
          </span>
          <span className={styles.keyPair}>
            <kbd className={styles.kbd}>Esc</kbd>
            <span>{t('chat:slashCommands.keyCancel', 'Cancel')}</span>
          </span>
        </span>
      </div>

      {items.length === 0 ? (
        <div
          className={styles.list}
          data-testid="composer-slash-list"
        >
          <div
            className={styles.empty}
            data-testid="composer-slash-empty"
            role="status"
          >
            <p className={styles.emptyTitle}>
              {t('chat:slashCommands.empty', 'No matching commands for "/{query}"', {
                query,
              })}
            </p>
            <p className={styles.emptyHint}>
              {t(
                'chat:slashCommands.emptyHint',
                'Press Enter to send as a normal message',
              )}
            </p>
            <button
              type="button"
              className={styles.emptyAction}
              data-testid="composer-slash-show-all"
              onPointerDown={(e) => {
                if (e.button === 0) e.preventDefault();
              }}
              onClick={onShowAll}
            >
              {t('chat:slashCommands.browseAll', 'Browse all commands')}
            </button>
          </div>
        </div>
      ) : (
        <div
          id={listId}
          ref={listRef}
          role="listbox"
          data-testid="composer-slash-list"
          aria-label={t('chat:slashCommands.menuAria', 'Slash commands')}
          className={styles.list}
        >
          {groupedSections ? (
            groupedSections.map((section) => {
              const label = getCategoryLabel(section.category, t);
              return (
                <div
                  key={section.category}
                  role="group"
                  aria-label={label}
                  data-testid={`composer-slash-group-${section.category}`}
                  className={styles.group}
                >
                  <div className={styles.groupHeader} role="presentation">
                    <span className={styles.groupLabel}>{label}</span>
                    <span className={styles.groupCount} aria-hidden="true">
                      {section.commands.length}
                    </span>
                  </div>
                  {section.commands.map(renderOption)}
                </div>
              );
            })
          ) : (
            items.map(renderOption)
          )}
        </div>
      )}

      {showDiscoverFooter && (
        <div className={styles.footer}>
          <span className={styles.footerHint}>
            {t(
              'chat:slashCommands.discoverHint',
              'Type to search all (e.g. /archive, /theme)',
            )}
          </span>
          <button
            type="button"
            className={styles.footerToggle}
            data-testid="composer-slash-show-all"
            aria-label={t(
              'chat:slashCommands.showAllAria',
              'Show all {total} commands ({count} more)',
              { total: totalAvailable, count: hiddenCount },
            )}
            onPointerDown={(e) => {
              if (e.button === 0) e.preventDefault();
            }}
            onClick={onShowAll}
          >
            <span>
              {t('chat:slashCommands.showAll', 'Show all (+{count})', {
                count: hiddenCount,
              })}
            </span>
            <CaretDownIcon size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {showCollapseFooter && (
        <div className={styles.footer}>
          <span className={styles.footerHint}>
            {t(
              'chat:slashCommands.showingAllSummary',
              'Showing all {count} commands',
              { count: totalAvailable },
            )}
          </span>
          <button
            type="button"
            className={styles.footerToggle}
            data-testid="composer-slash-show-suggested"
            onPointerDown={(e) => {
              if (e.button === 0) e.preventDefault();
            }}
            onClick={onShowSuggested}
          >
            <span>{t('chat:slashCommands.showSuggested', 'Quick only')}</span>
            <CaretUpIcon size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
}

export interface SlashCommandArgHintProps {
  command: SlashCommandDefinition;
  t: SlashCommandTranslateFn;
}

export function SlashCommandArgHint({ command, t }: SlashCommandArgHintProps) {
  const argHint =
    command.argHintKey && command.defaultArgHint
      ? t(command.argHintKey, command.defaultArgHint)
      : command.defaultArgHint;
  const description = t(command.descriptionKey, command.defaultDescription);

  return (
    <div
      className={styles.argBar}
      data-testid="composer-slash-arg-hint"
      data-tone={command.tone ?? 'default'}
      role="status"
    >
      <span className={styles.iconSlot} aria-hidden="true">
        <SlashCommandIcon name={command.icon} size={15} />
      </span>
      <span className={styles.argBarMeta}>
        <span className={styles.primaryRow}>
          <span className={styles.commandName}>/{command.name}</span>
          {argHint && <span className={styles.argHint}>{argHint}</span>}
        </span>
        <span className={styles.description}>{description}</span>
      </span>
      <span className={styles.argBarKeys} aria-hidden="true">
        <span className={styles.keyPair}>
          <kbd className={styles.kbd}>↵</kbd>
          <span>{t('chat:slashCommands.keyRun', 'Run')}</span>
        </span>
        <span className={styles.keyPair}>
          <kbd className={styles.kbd}>Esc</kbd>
          <span>{t('chat:slashCommands.keyCancel', 'Cancel')}</span>
        </span>
      </span>
    </div>
  );
}

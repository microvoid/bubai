import type { CollectionEntry } from "astro:content";
import {
  getBreadcrumbs,
  getSidebar,
  getVisibleEntries,
  withBase,
} from "@cloudflare/nimbus-docs/runtime";
import type {
  Breadcrumb,
  HeadElement,
  SidebarGroupItem,
  SidebarItem,
  SidebarLinkItem,
} from "@cloudflare/nimbus-docs/types";
import { config } from "virtual:nimbus/config";
import {
  DOCS_COLLECTION_BY_LOCALE,
  extractEntryIdFromPathname,
  getDocsStrings,
  getEntryRoutePath,
  getLocaleHomePath,
  getOppositeLocale,
  type DocsCollectionName,
  type DocsLocale,
} from "./i18n";

type DocsLikeEntry = CollectionEntry<"docs"> | CollectionEntry<"docsZh">;

const zhCollator = new Intl.Collator("zh-CN");

function toRouteKey(path: string): string {
  const withoutHtml = path.replace(/(?:\/index)?\.html$/, "");
  const trimmed = withoutHtml.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function isAbsoluteUrl(href: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(href);
}

function formatSegmentLabel(segment: string): string {
  return segment
    .replace(/-/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getSidebarMeta(entry: DocsLikeEntry) {
  const raw = entry.data.sidebar;
  return typeof raw === "object" && raw !== null ? raw : undefined;
}

function sortSidebarItems(a: SidebarItem, b: SidebarItem): number {
  const orderDiff = a.order - b.order;
  if (orderDiff !== 0) return orderDiff;
  const labelDiff = zhCollator.compare(a.label, b.label);
  if (labelDiff !== 0) return labelDiff;
  return a.type.localeCompare(b.type);
}

function createEntrySidebarItem(
  entry: DocsLikeEntry,
  currentKey: string,
  locale: DocsLocale,
): SidebarItem {
  const meta = getSidebarMeta(entry);
  const label =
    meta?.label ??
    entry.data.title ??
    formatSegmentLabel(entry.id.split("/").pop() ?? entry.id);
  const order = meta?.order ?? Number.MAX_VALUE;
  const badge = entry.data.draft
    ? (meta?.badge ?? { text: getDocsStrings(locale).page.draft, variant: "warning" as const })
    : meta?.badge;
  const externalLink = entry.data.external_link;

  if (externalLink) {
    if (isAbsoluteUrl(externalLink)) {
      return {
        type: "external",
        label,
        href: externalLink,
        badge,
        order,
      };
    }
    return {
      type: "link",
      label,
      href: externalLink,
      isCurrent: false,
      _neverActive: true,
      badge,
      order,
    };
  }

  const href = getEntryRoutePath(entry.id, locale);
  const link: SidebarLinkItem = {
    type: "link",
    label,
    href,
    isCurrent: toRouteKey(href) === currentKey,
    badge,
    order,
  };
  return link;
}

function buildLocalizedSidebarTree(
  entries: DocsLikeEntry[],
  currentSlug: string,
  locale: DocsLocale,
): SidebarItem[] {
  const currentKey = toRouteKey(currentSlug);
  const visible = entries.filter((entry) => !getSidebarMeta(entry)?.hidden);
  const byId = new Map<string, DocsLikeEntry>();
  const hasChildren = new Set<string>();

  for (const entry of visible) {
    byId.set(entry.id, entry);
    const parts = entry.id.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      hasChildren.add(parts.slice(0, i).join("/"));
    }
  }

  function createGroup(dirPath: string): SidebarGroupItem {
    const indexEntry = byId.get(dirPath);
    const meta = indexEntry ? getSidebarMeta(indexEntry) : undefined;
    const groupConfig = meta?.group;
    const dirSegment = dirPath.split("/").pop() ?? dirPath;
    const label =
      groupConfig?.label ?? indexEntry?.data.title ?? formatSegmentLabel(dirSegment);
    const order = meta?.order ?? Number.MAX_VALUE;
    const hideIndex = groupConfig?.hideIndex === true;

    let indexHref: string | undefined;
    let indexIsCurrent: boolean | undefined;
    let indexIsExternal: boolean | undefined;
    let _indexNeverActive: boolean | undefined;

    if (indexEntry && !hideIndex) {
      if (indexEntry.data.external_link) {
        if (isAbsoluteUrl(indexEntry.data.external_link)) {
          indexHref = indexEntry.data.external_link;
          indexIsExternal = true;
        } else {
          indexHref = indexEntry.data.external_link;
          _indexNeverActive = true;
        }
      } else {
        indexHref = getEntryRoutePath(indexEntry.id, locale);
        indexIsCurrent = toRouteKey(indexHref) === currentKey || undefined;
      }
    }

    return {
      type: "group",
      label,
      order,
      badge: groupConfig?.badge ?? meta?.badge,
      icon: groupConfig?.icon,
      children: [],
      _indexId: indexEntry?.id,
      _indexLabel: meta?.label,
      indexHref,
      indexIsCurrent,
      indexIsExternal,
      _indexNeverActive,
      _routeKey: getEntryRoutePath(dirPath, locale),
    };
  }

  function buildLevel(parentPath: string): SidebarItem[] {
    const result: SidebarItem[] = [];
    const groupsAtLevel = new Map<string, SidebarGroupItem>();

    for (const entry of visible) {
      if (entry.id === "index") continue;

      if (parentPath === "") {
        const parts = entry.id.split("/");
        if (parts.length === 1) {
          if (hasChildren.has(entry.id)) {
            if (!groupsAtLevel.has(entry.id)) {
              const group = createGroup(entry.id);
              groupsAtLevel.set(entry.id, group);
              result.push(group);
            }
          } else {
            result.push(createEntrySidebarItem(entry, currentKey, locale));
          }
        } else {
          const topDir = parts[0];
          if (!groupsAtLevel.has(topDir)) {
            const group = createGroup(topDir);
            groupsAtLevel.set(topDir, group);
            result.push(group);
          }
        }
      } else {
        if (!entry.id.startsWith(`${parentPath}/`)) continue;
        const remainder = entry.id.slice(parentPath.length + 1).split("/");
        if (remainder.length === 1) {
          if (hasChildren.has(entry.id)) {
            if (!groupsAtLevel.has(entry.id)) {
              const group = createGroup(entry.id);
              groupsAtLevel.set(entry.id, group);
              result.push(group);
            }
          } else {
            result.push(createEntrySidebarItem(entry, currentKey, locale));
          }
        } else {
          const nextDir = `${parentPath}/${remainder[0]}`;
          if (!groupsAtLevel.has(nextDir)) {
            const group = createGroup(nextDir);
            groupsAtLevel.set(nextDir, group);
            result.push(group);
          }
        }
      }
    }

    for (const [groupPath, group] of groupsAtLevel) {
      group.children = buildLevel(groupPath);
      if (group.order === Number.MAX_VALUE && group.children.length > 0) {
        group.order = Math.min(...group.children.map((item) => item.order));
      }
    }

    return result.sort(sortSidebarItems);
  }

  const rootItems = buildLevel("");
  const indexEntry = byId.get("index");
  if (indexEntry) {
    const indexItem = createEntrySidebarItem(indexEntry, currentKey, locale);
    indexItem.order = -1;
    return [indexItem, ...rootItems];
  }
  return rootItems;
}

function findBreadcrumbTrail(
  items: SidebarItem[],
  currentKey: string,
): Breadcrumb[] | null {
  for (const item of items) {
    if (item.type === "link") {
      if (!item._neverActive && toRouteKey(item.href) === currentKey) {
        return [{ label: item.label, href: item.href }];
      }
      continue;
    }
    if (item.type === "group") {
      if (
        item.indexHref &&
        !item.indexIsExternal &&
        !item._indexNeverActive &&
        toRouteKey(item.indexHref) === currentKey
      ) {
        return [{ label: item.label, href: item.indexHref }];
      }
      const childTrail = findBreadcrumbTrail(item.children, currentKey);
      if (childTrail) {
        return [{ label: item.label, href: item.indexHref }, ...childTrail];
      }
    }
  }
  return null;
}

export async function getLocalizedSidebar(
  currentSlug: string,
  collection: DocsCollectionName,
): Promise<SidebarItem[]> {
  if (collection === "docs") {
    return getSidebar(currentSlug, { collection: "docs" });
  }
  const entries = await getVisibleEntries(["docsZh"]);
  return buildLocalizedSidebarTree(entries, currentSlug, "zh-CN");
}

export async function getLocalizedBreadcrumbs(
  currentSlug: string,
  collection: DocsCollectionName,
  sidebarTree?: SidebarItem[] | false,
): Promise<Breadcrumb[]> {
  if (collection === "docs") {
    return getBreadcrumbs(currentSlug, { collection: "docs" });
  }

  const homeHref = getLocaleHomePath("zh-CN");
  const rootCrumb: Breadcrumb = {
    label: getDocsStrings("zh-CN").breadcrumbs.home,
    href: homeHref,
  };
  const currentKey = toRouteKey(currentSlug);
  if (currentKey === toRouteKey(homeHref)) {
    return [rootCrumb];
  }

  const tree =
    sidebarTree && sidebarTree.length > 0
      ? sidebarTree
      : await getLocalizedSidebar(currentSlug, "docsZh");
  const trail = findBreadcrumbTrail(tree, currentKey);
  if (trail && trail.length > 0) {
    return [rootCrumb, ...trail];
  }

  return [rootCrumb];
}

async function getCollectionEntryIdSet(collection: DocsCollectionName): Promise<Set<string>> {
  const entries = await getVisibleEntries([collection]);
  return new Set(entries.map((entry) => entry.id));
}

export async function getLocaleSwitchTarget(
  currentLocale: DocsLocale,
  options: { entryId?: string; currentPathname?: string } = {},
): Promise<{ targetLocale: DocsLocale; href: string }> {
  const targetLocale = getOppositeLocale(currentLocale);
  const targetCollection = DOCS_COLLECTION_BY_LOCALE[targetLocale];
  const candidateId =
    options.entryId ??
    (options.currentPathname ? extractEntryIdFromPathname(options.currentPathname) : undefined);

  if (candidateId) {
    const targetIds = await getCollectionEntryIdSet(targetCollection);
    if (targetIds.has(candidateId)) {
      return {
        targetLocale,
        href: getEntryRoutePath(candidateId, targetLocale),
      };
    }
  }

  return {
    targetLocale,
    href: getLocaleHomePath(targetLocale),
  };
}

export async function getHreflangHeadElements(
  entryId: string,
  site: URL | undefined,
  baseUrl: string,
): Promise<HeadElement[]> {
  const [enIds, zhIds] = await Promise.all([
    getCollectionEntryIdSet("docs"),
    getCollectionEntryIdSet("docsZh"),
  ]);

  const origin = site ?? new URL(config.site);
  const toAbsoluteUrl = (path: string) =>
    new URL(withBase(path, baseUrl), origin).href;

  const hasEn = enIds.has(entryId);
  const hasZh = zhIds.has(entryId);

  const enHref = toAbsoluteUrl(
    hasEn ? getEntryRoutePath(entryId, "en") : getLocaleHomePath("en"),
  );
  const zhHref = toAbsoluteUrl(
    hasZh ? getEntryRoutePath(entryId, "zh-CN") : getLocaleHomePath("zh-CN"),
  );

  const links: HeadElement[] = [];
  if (hasEn) {
    links.push({
      tag: "link",
      attrs: { rel: "alternate", hreflang: "en", href: enHref },
    });
  }
  if (hasZh) {
    links.push({
      tag: "link",
      attrs: { rel: "alternate", hreflang: "zh-CN", href: zhHref },
    });
  }
  links.push({
    tag: "link",
    attrs: { rel: "alternate", hreflang: "x-default", href: enHref },
  });

  return links;
}

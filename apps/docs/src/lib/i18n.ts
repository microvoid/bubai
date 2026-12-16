export type DocsLocale = "en" | "zh-CN";

export const DEFAULT_LOCALE: DocsLocale = "en";
export const LOCALE_STORAGE_KEY = "bubai-docs-locale";

export const DOCS_COLLECTION_BY_LOCALE = {
  en: "docs",
  "zh-CN": "docsZh",
} as const;

export type DocsCollectionName =
  (typeof DOCS_COLLECTION_BY_LOCALE)[DocsLocale];

export interface DocsStrings {
  skipToContent: string;
  header: {
    sectionsLabel: string;
    openNav: string;
    docsTab: string;
    apiTab: string;
    openApp: string;
    localeSwitcherLabel: string;
    switchToTarget: string;
    githubLabel: string;
  };
  sidebar: {
    asideLabel: string;
    navLabel: string;
    mobileDialogLabel: string;
    closeSidebar: string;
    filterPlaceholder: string;
    filterAriaLabel: string;
  };
  search: {
    triggerLabel: string;
    triggerSrSuffix: string;
    dialogLabel: string;
    inputPlaceholder: string;
    closeEsc: string;
    closeLabel: string;
    typeToSearch: string;
    searching: string;
    noResults: string;
    devUnavailable: string;
    loadFailed: string;
    tempUnavailable: string;
    resultsLabel: string;
    untitled: string;
    hintNavigate: string;
    hintSelect: string;
    hintClose: string;
  };
  pagination: {
    navLabel: string;
    prev: string;
    next: string;
  };
  toc: {
    onThisPage: string;
    navLabel: string;
    jumpToSection: string;
    overview: string;
  };
  pageActions: {
    navLabel: string;
    updated: string;
    copyPage: string;
    copied: string;
    copyError: string;
    viewMarkdown: string;
    viewMarkdownShort: string;
  };
  breadcrumbs: {
    navLabel: string;
    home: string;
    showMore: (count: number) => string;
  };
  page: {
    draft: string;
    forHumans: string;
    editThisPage: string;
  };
  theme: {
    darkMode: string;
  };
  shortcuts: {
    singleKey: string;
  };
  notFound: {
    title: string;
    heading: string;
    description: string;
    body: string;
    backHome: string;
    guidesHeading: string;
    guides: Array<{ label: string; href: string; description: string }>;
  };
  aside: {
    note: string;
    tip: string;
    caution: string;
    danger: string;
  };
  banner: {
    dismiss: string;
  };
  imageZoom: {
    enlargeImage: string;
    enlargedImage: string;
    close: string;
  };
  tabs: {
    tablistLabel: string;
  };
  agentDirective: {
    label: string;
  };
  packageManagers: {
    tablistLabel: string;
    copyToClipboard: string;
    copied: string;
    copyError: string;
  };
  connectMcp: {
    buttonLabel: string;
    buttonTitle: string;
    copied: string;
    copyError: string;
    copiedStatus: string;
    copyErrorStatus: string;
  };
}

const EN_STRINGS: DocsStrings = {
  skipToContent: "Skip to content",
  header: {
    sectionsLabel: "Sections",
    openNav: "Open navigation",
    docsTab: "Docs",
    apiTab: "API reference",
    openApp: "Open App",
    localeSwitcherLabel: "Switch language",
    switchToTarget: "EN / 中文 — Switch to Chinese",
    githubLabel: "GitHub",
  },
  sidebar: {
    asideLabel: "Sidebar",
    navLabel: "Documentation",
    mobileDialogLabel: "Site navigation",
    closeSidebar: "Close sidebar",
    filterPlaceholder: "Filter…",
    filterAriaLabel: "Filter navigation",
  },
  search: {
    triggerLabel: "Search",
    triggerSrSuffix: " documentation",
    dialogLabel: "Search documentation",
    inputPlaceholder: "Search documentation…",
    closeEsc: "Esc",
    closeLabel: "Close — Esc",
    typeToSearch: "Type to search…",
    searching: "Searching…",
    noResults: "No results found.",
    devUnavailable: "Search is available after a production build.",
    loadFailed:
      "Search could not load. Check your connection and reload the page. If it persists, ask the site owner to rebuild and deploy the search index.",
    tempUnavailable: "Search is temporarily unavailable.",
    resultsLabel: "Results",
    untitled: "Untitled",
    hintNavigate: "↑↓ navigate",
    hintSelect: "↵ select",
    hintClose: "Esc close",
  },
  pagination: {
    navLabel: "Pagination",
    prev: "Previous",
    next: "Next",
  },
  toc: {
    onThisPage: "On this page",
    navLabel: "Table of contents",
    jumpToSection: "Jump to section",
    overview: "Overview",
  },
  pageActions: {
    navLabel: "Page actions",
    updated: "Updated",
    copyPage: "Copy page",
    copied: "Copied",
    copyError: "Couldn't copy",
    viewMarkdown: "View as Markdown",
    viewMarkdownShort: "Markdown",
  },
  breadcrumbs: {
    navLabel: "Breadcrumb",
    home: "Home",
    showMore: (count: number) => `Show ${count} more path segments`,
  },
  page: {
    draft: "Draft",
    forHumans: "For humans",
    editThisPage: "Edit this page",
  },
  theme: {
    darkMode: "Dark mode",
  },
  shortcuts: {
    singleKey: "Single-key shortcuts",
  },
  notFound: {
    title: "Page not found",
    heading: "404 — Page not found",
    description: "The page you're looking for doesn't exist.",
    body: "The page you're looking for doesn't exist or has moved. Jump back to the docs home or pick a core guide below.",
    backHome: "Back to docs home",
    guidesHeading: "Core guides",
    guides: [
      { label: "Quick Start", href: "/quickstart/", description: "Connect local CLIs in minutes" },
      { label: "Multi-Agent Orchestration", href: "/multi-agent/", description: "Delegate tasks & warm sessions" },
      { label: "Workshop & Integrations", href: "/workshop/", description: "Bot templates, webhooks & Feishu" },
      { label: "Self-Host Guide", href: "/self-host/", description: "Deploy privately with Docker" },
    ],
  },
  aside: {
    note: "Note",
    tip: "Tip",
    caution: "Caution",
    danger: "Danger",
  },
  banner: {
    dismiss: "Dismiss banner",
  },
  imageZoom: {
    enlargeImage: "Enlarge image",
    enlargedImage: "Enlarged image",
    close: "Close",
  },
  tabs: {
    tablistLabel: "Options",
  },
  agentDirective: {
    label: "For AI agents",
  },
  packageManagers: {
    tablistLabel: "Package manager",
    copyToClipboard: "Copy to clipboard",
    copied: "Copied",
    copyError: "Couldn't copy",
  },
  connectMcp: {
    buttonLabel: "Copy MCP URL",
    buttonTitle: "Copy MCP server URL",
    copied: "Copied",
    copyError: "Couldn't copy",
    copiedStatus: "MCP server URL copied",
    copyErrorStatus: "Couldn't copy the MCP server URL",
  },
};

const ZH_CN_STRINGS: DocsStrings = {
  skipToContent: "跳至正文",
  header: {
    sectionsLabel: "分区导航",
    openNav: "打开导航菜单",
    docsTab: "文档",
    apiTab: "API 参考",
    openApp: "进入工作区",
    localeSwitcherLabel: "切换语言",
    switchToTarget: "EN / 中文 — 切换到英文",
    githubLabel: "GitHub",
  },
  sidebar: {
    asideLabel: "侧边栏",
    navLabel: "文档导航",
    mobileDialogLabel: "站点导航",
    closeSidebar: "关闭侧边栏",
    filterPlaceholder: "筛选导航…",
    filterAriaLabel: "筛选导航",
  },
  search: {
    triggerLabel: "搜索",
    triggerSrSuffix: "文档",
    dialogLabel: "搜索文档",
    inputPlaceholder: "搜索文档…",
    closeEsc: "Esc",
    closeLabel: "关闭 — Esc",
    typeToSearch: "输入关键词开始搜索…",
    searching: "搜索中…",
    noResults: "未找到相关结果。",
    devUnavailable: "搜索功能需在生产构建后可用。",
    loadFailed: "无法加载搜索索引，请检查网络连接并刷新页面。",
    tempUnavailable: "搜索服务暂时不可用。",
    resultsLabel: "搜索结果",
    untitled: "无标题",
    hintNavigate: "↑↓ 切换",
    hintSelect: "↵ 打开",
    hintClose: "Esc 关闭",
  },
  pagination: {
    navLabel: "翻页导航",
    prev: "上一页",
    next: "下一页",
  },
  toc: {
    onThisPage: "本页目录",
    navLabel: "目录",
    jumpToSection: "跳转至章节",
    overview: "概览",
  },
  pageActions: {
    navLabel: "页面操作",
    updated: "更新于",
    copyPage: "复制页面",
    copied: "已复制",
    copyError: "复制失败",
    viewMarkdown: "查看 Markdown",
    viewMarkdownShort: "Markdown",
  },
  breadcrumbs: {
    navLabel: "面包屑导航",
    home: "首页",
    showMore: (count: number) => `展开其余 ${count} 级路径`,
  },
  page: {
    draft: "草稿",
    forHumans: "人类读者",
    editThisPage: "编辑此页",
  },
  theme: {
    darkMode: "切换深色模式",
  },
  shortcuts: {
    singleKey: "单键快捷键",
  },
  notFound: {
    title: "页面未找到",
    heading: "404 — 页面未找到",
    description: "你访问的页面不存在。",
    body: "你访问的页面不存在或已被移动。可以返回文档首页，或直接前往下方核心指南。",
    backHome: "返回文档首页",
    guidesHeading: "核心指南",
    guides: [
      { label: "快速开始", href: "/zh/quickstart/", description: "3 分钟接入本机编程 CLI" },
      { label: "多 Agent 编排", href: "/zh/multi-agent/", description: "同步委派、热会话与定时任务" },
      { label: "工坊与集成", href: "/zh/workshop/", description: "CLI 模板、Webhook 与飞书桥接" },
      { label: "自托管部署指南", href: "/zh/self-host/", description: "Docker Compose 私有化部署" },
    ],
  },
  aside: {
    note: "说明",
    tip: "提示",
    caution: "注意",
    danger: "危险",
  },
  banner: {
    dismiss: "关闭横幅",
  },
  imageZoom: {
    enlargeImage: "放大图片",
    enlargedImage: "放大后的图片",
    close: "关闭",
  },
  tabs: {
    tablistLabel: "选项",
  },
  agentDirective: {
    label: "面向 AI Agent",
  },
  packageManagers: {
    tablistLabel: "包管理器",
    copyToClipboard: "复制到剪贴板",
    copied: "已复制",
    copyError: "复制失败",
  },
  connectMcp: {
    buttonLabel: "复制 MCP URL",
    buttonTitle: "复制 MCP 服务器 URL",
    copied: "已复制",
    copyError: "复制失败",
    copiedStatus: "已复制 MCP 服务器 URL",
    copyErrorStatus: "复制 MCP 服务器 URL 失败",
  },
};

export const DOCS_STRINGS: Record<DocsLocale, DocsStrings> = {
  en: EN_STRINGS,
  "zh-CN": ZH_CN_STRINGS,
};

export function normalizeDocsLocale(locale?: string | null): DocsLocale {
  if (!locale) return DEFAULT_LOCALE;
  return locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function getLocaleFromCollection(collection?: string): DocsLocale {
  return collection === "docsZh" ? "zh-CN" : "en";
}

export function getLocaleFromPathname(pathname: string): DocsLocale {
  const normalized = pathname.replace(/(?:\/index)?\.html$/, "").replace(/\/+$/, "") || "/";
  return normalized === "/zh" || normalized.startsWith("/zh/") ? "zh-CN" : "en";
}

export function getOppositeLocale(locale: DocsLocale): DocsLocale {
  return locale === "zh-CN" ? "en" : "zh-CN";
}

export function getLocaleHomePath(locale: DocsLocale): string {
  return locale === "zh-CN" ? "/zh/" : "/";
}

export function getDocsStrings(locale?: string | null): DocsStrings {
  return DOCS_STRINGS[normalizeDocsLocale(locale)];
}

export function getEntryRoutePath(entryId: string, locale: DocsLocale): string {
  const cleanId = entryId === "index" ? "" : entryId.replace(/\/index$/, "");
  if (locale === "zh-CN") {
    return cleanId ? `/zh/${cleanId}/` : "/zh/";
  }
  return cleanId ? `/${cleanId}/` : "/";
}

export function extractEntryIdFromPathname(pathname: string): string {
  const clean = pathname.replace(/(?:\/index)?\.html$/, "").replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "/zh") return "index";
  if (clean.startsWith("/zh/")) return clean.slice("/zh/".length);
  return clean.replace(/^\/+/, "");
}

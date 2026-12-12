import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { writeClipboardText } from '../../shared/clipboard';
import { BUBAI_DESKTOP_DOWNLOAD_URL } from '../../shared/desktop-bridge';
import { LanguageSelect, useLocale } from '../../shared/i18n';
import { appearance, useAppearance } from '../../shared/theme/service';
import { CopyPromptDialog } from './CopyPromptDialog';
import { WaitlistDialog, type WaitlistSource } from './WaitlistDialog';
import {
  buildCliInstallCommand,
  detectDesktopPlatform,
  getBubaiDocsUrl,
  type DesktopPlatform,
} from './home-route';
import styles from './HomePage.module.css';

export interface HomePageProps {
  isAuthenticated: boolean;
  waitlistEnabled?: boolean;
  onEnterWorkspace: () => void;
  onSignIn: () => void;
}

type StageTabId = 'workspace' | 'orchestration' | 'anywhere' | 'multiplayer';
type RuntimeTabId = 'auto' | 'codex' | 'claude' | 'antigravity' | 'grok' | 'preset';

interface RuntimeSpec {
  id: RuntimeTabId;
  label: string;
  addCmd: string;
  addArgs: string;
  receipt: string;
}

const RUNTIME_SPECS: readonly RuntimeSpec[] = [
  {
    id: 'auto',
    label: 'Auto-detect',
    addCmd: 'bub setup',
    addArgs: '',
    receipt: 'bub setup · codex, claude-code, antigravity detected',
  },
  {
    id: 'codex',
    label: 'Codex',
    addCmd: 'bub agent add',
    addArgs: '--cli codex --cwd . --permission read-only',
    receipt: 'codex-reviewer · local · read-only',
  },
  {
    id: 'claude',
    label: 'Claude Code',
    addCmd: 'bub agent add',
    addArgs: '--cli claude-code --cwd .',
    receipt: 'claude-dev · local · workspace',
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    addCmd: 'bub agent add',
    addArgs: '--cli antigravity --cwd .',
    receipt: 'agy-studio · local · workspace',
  },
  {
    id: 'grok',
    label: 'Grok',
    addCmd: 'bub agent add',
    addArgs: '--cli grok --cwd .',
    receipt: 'grok-cli · local · workspace',
  },
  {
    id: 'preset',
    label: 'Custom Preset',
    addCmd: 'bub agent add',
    addArgs: '--preset ./review.botmux-preset.json --cwd .',
    receipt: 'team-preset · local · read-only',
  },
];

const STAGE_TAB_IDS: readonly StageTabId[] = [
  'workspace',
  'orchestration',
  'anywhere',
  'multiplayer',
];

function CopyIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function DesktopIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  );
}

function TerminalIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m7 9 3 3-3 3" />
      <path d="M13 15h4" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  );
}

function PromptSparkleIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
    </svg>
  );
}

function ArrowRightIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

function ServerIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="20" height="7" rx="2" />
      <rect x="2" y="14" width="20" height="7" rx="2" />
      <path d="M6 6.5h.01" />
      <path d="M6 17.5h.01" />
    </svg>
  );
}

function CloudIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </svg>
  );
}

const SELF_HOST_DOCKER_CMD =
  'docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai';

export function HomePage({
  isAuthenticated,
  waitlistEnabled = false,
  onEnterWorkspace,
}: HomePageProps) {
  const { t: tr } = useTranslation(['common', 'settings', 'chat']);
  const { locale } = useLocale();
  const docsUrl = getBubaiDocsUrl(locale);
  const selfHostDocsUrl = getBubaiDocsUrl(locale, 'self-host');
  const { mode } = useAppearance();
  const [stageTab, setStageTab] = useState<StageTabId>('workspace');
  const [runtimeTab, setRuntimeTab] = useState<RuntimeTabId>('auto');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [healthy, setHealthy] = useState<boolean>(true);
  const [copyPromptOpen, setCopyPromptOpen] = useState(false);
  const [waitlistOpen, setWaitlistOpen] = useState(false);
  const [waitlistSource, setWaitlistSource] = useState<WaitlistSource>('home_hero');
  const copyTimerRef = useRef<number | null>(null);
  const copyPromptTriggerRef = useRef<HTMLButtonElement | null>(null);
  const heroWaitlistTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeWaitlistTriggerRef = useRef<HTMLButtonElement | null>(null);

  const handleCloseCopyPrompt = useCallback(() => {
    setCopyPromptOpen(false);
  }, []);

  const handleOpenWaitlist = useCallback((source: WaitlistSource) => {
    setWaitlistSource(source);
    setWaitlistOpen(true);
  }, []);

  const handleCloseWaitlist = useCallback(() => {
    setWaitlistOpen(false);
  }, []);

  const desktopPlatform = useMemo<DesktopPlatform>(
    () =>
      typeof navigator !== 'undefined'
        ? detectDesktopPlatform(navigator.userAgent, navigator.platform)
        : 'unknown',
    [],
  );

  const pageOrigin = typeof window !== 'undefined' ? window.location.origin : undefined;

  const cliInstallCmd = useMemo(() => buildCliInstallCommand(pageOrigin), [pageOrigin]);

  const desktopDownloadLabels: Record<DesktopPlatform, string> = {
    macos: tr('common:home.onboarding.downloadMac', 'Download for macOS'),
    windows: tr('common:home.onboarding.downloadWindows', 'Download for Windows'),
    linux: tr('common:home.onboarding.downloadLinux', 'Download for Linux'),
    unknown: tr('common:home.onboarding.downloadGeneric', 'Download Desktop App'),
  };

  const t = {
    docs: tr('common:home.docs', 'Docs'),
    github: tr('common:home.github', 'GitHub'),
    enterWorkspace: tr('common:home.enterWorkspace', 'Open Workspace'),
    aria: {
      brandHome: tr('common:home.aria.brandHome', 'BubAI Home'),
      primaryNav: tr('common:home.aria.primaryNav', 'Primary navigation'),
      productViews: tr('common:home.aria.productViews', 'Product views'),
      workspaceSidebar: tr('common:home.aria.workspaceSidebar', 'Workspace sidebar preview'),
      localRuntimes: tr('common:home.aria.localRuntimes', 'Local CLI runtimes'),
    },
    heroTitle: tr('common:home.heroTitle', 'Bring local agents into your team workspace'),
    heroLead: tr(
      'common:home.heroLead',
      'Connect the coding agents on your machine to shared channels to delegate, review, and ship together.',
    ),
    onboarding: {
      ariaLabel: tr('common:home.onboarding.ariaLabel', 'Choose how to get started'),
      desktopTitle: tr('common:home.onboarding.desktopTitle', 'Desktop App'),
      desktopBadge: tr('common:home.onboarding.desktopBadge', 'Recommended'),
      desktopDesc: tr(
        'common:home.onboarding.desktopDesc',
        'Visual sign-in, automatic local agent discovery, menu bar presence, and auto-updates.',
      ),
      desktopDownload: desktopDownloadLabels[desktopPlatform],
      desktopPlatforms: tr('common:home.onboarding.desktopPlatforms', 'macOS · Windows · Linux'),
      cliTitle: tr('common:home.onboarding.cliTitle', 'CLI Quick Setup'),
      cliBadge: tr('common:home.onboarding.cliBadge', 'Prompt-first'),
      cliDesc: tr(
        'common:home.onboarding.cliDesc',
        'Copy a setup prompt for Claude Code, Codex, or Antigravity to install @bubx/cli, sign in, and bring local agents online.',
      ),
      cliCopyPromptCta: tr('common:home.onboarding.cliCopyPromptCta', 'Copy Prompt'),
      cliManualFallback: tr('common:home.onboarding.cliManualFallback', 'Or run in terminal'),
      cliCopyAria: tr('common:home.onboarding.cliCopyAria', 'Copy CLI install command'),
      cliRequirements: tr('common:home.onboarding.cliRequirements', 'Node.js ≥ 22 · macOS / Linux'),
      selfHostTitle: tr('common:home.onboarding.selfHostTitle', 'Self-Host'),
      selfHostBadge: tr('common:home.onboarding.selfHostBadge', 'Open Source · Free'),
      selfHostDesc: tr(
        'common:home.onboarding.selfHostDesc',
        'Deploy on your own server with Docker Compose and PostgreSQL — full data control, unlimited seats, and zero platform limits.',
      ),
      selfHostGuideCta: tr('common:home.onboarding.selfHostGuideCta', 'Self-Host Guide'),
      selfHostQuickCmdLabel: tr(
        'common:home.onboarding.selfHostQuickCmdLabel',
        'Or start with Docker Compose',
      ),
      selfHostCopyAria: tr(
        'common:home.onboarding.selfHostCopyAria',
        'Copy Docker Compose self-host command',
      ),
      selfHostFoot: tr(
        'common:home.onboarding.selfHostFoot',
        'Single container + PostgreSQL · Better Auth org isolation',
      ),
      waitlistTitle: tr('common:home.onboarding.waitlistTitle', 'Cloud · Team Plan'),
      waitlistBadge: tr('common:home.onboarding.waitlistBadge', 'Waitlist'),
      waitlistDesc: tr(
        'common:home.onboarding.waitlistDesc',
        'Managed cloud hosting for teams. Pro (15 seats · 10 GiB) and Ultra (50 seats · 100 GiB) with unlimited channels and Feishu bridge.',
      ),
      waitlistCta: tr('common:home.onboarding.waitlistCta', 'Join Team Plan Waitlist'),
      waitlistTiersLabel: tr('common:home.onboarding.waitlistTiersLabel', 'Available plans'),
      waitlistTierProName: tr('common:home.onboarding.waitlistTierProName', 'Pro'),
      waitlistTierProSpec: tr(
        'common:home.onboarding.waitlistTierProSpec',
        '15 seats · 20 schedules · 10 GiB',
      ),
      waitlistTierUltraName: tr('common:home.onboarding.waitlistTierUltraName', 'Ultra'),
      waitlistTierUltraSpec: tr(
        'common:home.onboarding.waitlistTierUltraSpec',
        '50 seats · 100 schedules · 100 GiB',
      ),
      waitlistMeta: tr(
        'common:home.onboarding.waitlistMeta',
        'Free personal workspaces remain open · Pro & Ultra rolling out in waves',
      ),
      workspaceCtaGuest: tr(
        'common:home.onboarding.workspaceCtaGuest',
        'Or open the Web Workspace directly',
      ),
      workspaceCtaAuthed: tr(
        'common:home.onboarding.workspaceCtaAuthed',
        'Already have an online bot? Open Web Workspace',
      ),
    },
    copied: tr('common:actions.copied'),
    copy: tr('common:actions.copy'),
    tabs: {
      workspace: tr('common:home.tabs.workspace', 'Workspace'),
      orchestration: tr('common:home.tabs.orchestration', 'Multi-Agent Loop'),
      anywhere: tr('common:home.tabs.anywhere', 'Run Anywhere'),
      multiplayer: tr('common:home.tabs.multiplayer', 'Multiplayer'),
    },
    stage: {
      channels: tr('chat:channel.channels'),
      onlineAgents: tr('common:home.stage.onlineAgents', 'Online Agents'),
      channelMeta: tr('common:home.stage.channelMeta', '3 humans · 3 local agents'),
      msg1: tr('common:home.stage.msg1', 'Fix the mobile drawer bounce and verify with a Preview screenshot before release.'),
      msg2: tr('common:home.stage.msg2', 'Delegated fix and Chrome E2E verification on Preview passed. Ready for your approval.'),
      threadTitle: tr('common:home.stage.threadTitle', 'Thread · Live progress & E2E screenshot'),
      passBadge: tr('common:home.stage.passBadge', 'PASS'),
      doneBadge: tr('common:home.stage.doneBadge', 'DONE'),
      readyBadge: tr('common:home.stage.readyBadge', 'READY'),
      composerPlaceholder: tr('common:home.stage.composerPlaceholder', 'Message #bubai-web or @mention a local agent…'),
      orchTitle: tr('common:home.stage.orchTitle', 'Thread · Multi-Agent Delegation Pipeline'),
      orchMeta: tr('common:home.stage.orchMeta', '1 prompt · zero channel noise'),
      orchStep1: tr('common:home.stage.orchStep1', 'Root-cause fix, typecheck, and unit tests'),
      orchStep2: tr('common:home.stage.orchStep2', 'Boot preview server and verify /healthz'),
      orchStep3: tr('common:home.stage.orchStep3', 'Real Chrome E2E pass with attached screenshot'),
      orchGateText: tr('common:home.stage.orchGateText', 'All checks passed, waiting for release approval'),
      orchGateBtn: tr('common:home.stage.orchGateBtn', 'Approve release'),
      anywhereTitle: tr('common:home.stage.anywhereTitle', 'Local schedules + approvals from anywhere'),
      anywhereSub: tr('common:home.stage.anywhereSub', 'Execution stays on your machine while macOS tray and mobile apps keep you in control away from the terminal.'),
      anywherePhoneLabel: tr('common:home.stage.anywherePhoneLabel', 'Mobile'),
      anywherePhoneMsg: tr('common:home.stage.anywherePhoneMsg', 'Preview E2E passed with screenshots attached. Deploy to production?'),
      anywherePhoneBtn: tr('common:home.stage.anywherePhoneBtn', 'Approve deploy'),
      mpRoleFrontend: tr('common:home.stage.mpRoleFrontend', 'Frontend'),
      mpRoleBackend: tr('common:home.stage.mpRoleBackend', 'Backend'),
      mpMsg1Before: tr('common:home.stage.mpMsg1Before', 'Checkout returned 422 — '),
      mpMsg1Mid: tr('common:home.stage.mpMsg1Mid', ' inspect payload, '),
      mpMsg1After: tr('common:home.stage.mpMsg1After', ' check API schema.'),
      mpMsg2: tr('common:home.stage.mpMsg2', 'Found empty couponCode: "" sent on submit.'),
      mpMsg3: tr('common:home.stage.mpMsg3', 'Normalized empty string and passed 12 unit tests. Ready to merge.'),
      mpMsg4: tr('common:home.stage.mpMsg4', 'Diff looks clean — ship it.'),
    },
    runtimeAuto: tr('common:home.runtimeAuto', 'Auto-detect'),
    runtimePreset: tr('common:home.runtimePreset', 'Custom Preset'),
    byoaAutoComment: tr(
      'common:home.byoaAutoComment',
      'Install @bubx/cli, sign in, and auto-configure local agents',
    ),
    byoaAutoRescanComment: tr(
      'common:home.byoaAutoRescanComment',
      'Re-scan newly installed local agents anytime: bub setup',
    ),
    byoaAutoReceipt: tr(
      'common:home.byoaAutoReceipt',
      'bub setup · codex, claude-code, antigravity detected',
    ),
    byoaTitle: tr('common:home.byoaTitle', 'Work with Your Own Agent'),
    byoaLead: tr('common:home.byoaLead', 'Plug in the CLI agents you already use. Your code, secrets, and runtime stay on your machine.'),
    byoaPoints: [
      tr('common:home.byoaPoint1', 'Keep your existing CLIs'),
      tr('common:home.byoaPoint2', 'Code & keys stay local'),
      tr('common:home.byoaPoint3', 'Explicit cwd & read-only scope'),
    ] as const,
    selfHostTitle: tr('common:home.selfHostTitle', 'Self Host'),
    selfHostLead: tr('common:home.selfHostLead', 'Start instantly on bubai.app, or self-host on your own infrastructure with Docker Compose.'),
    selfHostFoot: tr('common:home.selfHostFoot', 'Single container + PostgreSQL · Better Auth org isolation'),
    selfHostDocs: tr('common:home.selfHostDocs', 'Self-Host guide →'),
    closeTitle: tr('common:home.closeTitle', 'Start with Self-Host or join the Cloud Team Plan'),
    closeLead: tr(
      'common:home.closeLead',
      'Run BubAI on your own infrastructure today, or reserve a Team Plan spot on bubai.app.',
    ),
    operational: tr('common:home.operational', 'Operational'),
    degraded: tr('common:home.degraded', 'Checking…'),
  };
  const activeRuntime = RUNTIME_SPECS.find((item) => item.id === runtimeTab) ?? RUNTIME_SPECS[0]!;

  useEffect(() => {
    let active = true;
    fetch('/healthz', { method: 'GET' })
      .then((res) => {
        if (active) setHealthy(res.ok);
      })
      .catch(() => {
        if (active) setHealthy(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = (key: string, text: string) => {
    void writeClipboardText(text).catch(() => {});
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1800);
  };

  const byoaFullSnippet =
    activeRuntime.id === 'auto'
      ? cliInstallCmd
      : [
          'npm i -g @bubx/cli',
          'bub login',
          `${activeRuntime.addCmd} ${activeRuntime.addArgs}`,
        ].join('\n');

  const isHeroCliCopied = copiedKey === 'hero-cli';
  const isHeroSelfHostCopied = copiedKey === 'hero-selfhost';

  const selfHostSnippet = [
    SELF_HOST_DOCKER_CMD,
    'bub login --server https://bubai.your-company.com',
  ].join('\n');

  const toggleTheme = () => {
    appearance.setMode(mode === 'dark' ? 'light' : 'dark');
  };

  return (
    <div className={styles.homeRoot} data-testid="home-page" data-color-mode={mode}>
      <div className={styles.container}>
        {/* Minimal Header (4 items only) */}
        <header className={styles.header}>
          <a
            href="#main-content"
            data-skip-link=""
            className={styles.skipLink}
            onClick={() => {
              requestAnimationFrame(() => {
                document.getElementById('main-content')?.focus();
              });
            }}
          >
            {tr('common:a11y.skipToMain', 'Skip to main content')}
          </a>
          <a href="/" className={styles.brand} aria-label={t.aria.brandHome}>
            <span className={styles.brandMark} aria-hidden="true" />
            <span>BubAI</span>
          </a>
          <nav className={styles.navRight} aria-label={t.aria.primaryNav}>
            <a
              className={`${styles.navLink} ${styles.navHideMobile}`}
              href={docsUrl}
              data-testid="home-nav-docs"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t.docs}
            </a>
            <a
              className={`${styles.navLink} ${styles.navHideMobile}`}
              href="https://github.com/microvoid/bubai"
              target="_blank"
              rel="noreferrer"
            >
              {t.github}
            </a>
            <button
              type="button"
              className={styles.btnNav}
              data-testid="home-nav-workspace"
              onClick={onEnterWorkspace}
            >
              {t.enterWorkspace}
            </button>
          </nav>
        </header>

        <main id="main-content" tabIndex={-1}>
          <span className="sr-only" role="status" aria-live="polite">
            {copiedKey ? t.copied : ''}
          </span>
          {/* SECTION 1: Hero + 4-Tab Quiet Product Stage */}
          <section className={styles.hero} aria-labelledby="home-hero-title">
            <h1 id="home-hero-title" className={styles.heroTitle}>
              {t.heroTitle}
            </h1>
            <p className={styles.heroLead}>{t.heroLead}</p>

            <div
              className={styles.onboardingChoices}
              data-testid="home-onboarding-choices"
              role="group"
              aria-label={t.onboarding.ariaLabel}
            >
              {waitlistEnabled ? (
                <>
                  {/* Choice 1 (Waitlist mode): Self-Host */}
                  <article className={styles.choiceCard} data-testid="home-choice-selfhost">
                    <div className={styles.choiceHeader}>
                      <div className={styles.choiceTitleGroup}>
                        <span className={styles.choiceIcon} aria-hidden="true">
                          <ServerIcon />
                        </span>
                        <h2 className={styles.choiceTitle}>{t.onboarding.selfHostTitle}</h2>
                      </div>
                      <span className={styles.choiceBadge}>{t.onboarding.selfHostBadge}</span>
                    </div>

                    <p className={styles.choiceDesc}>{t.onboarding.selfHostDesc}</p>

                    <div className={styles.choiceAction}>
                      <a
                        href={selfHostDocsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.choicePrimaryBtn}
                        data-testid="home-selfhost-docs"
                      >
                        <span>{t.onboarding.selfHostGuideCta}</span>
                        <ArrowRightIcon />
                      </a>
                    </div>

                    <div className={`${styles.choiceMeta} ${styles.choiceMetaCli}`}>
                      <span className={styles.cliFallbackLabel}>
                        {t.onboarding.selfHostQuickCmdLabel}
                      </span>
                      <div className={styles.cliCommandBox}>
                        <div className={styles.cliCommandScroll}>
                          <span className={styles.cliPrompt} aria-hidden="true">
                            $
                          </span>
                          <code className={styles.cliCommandText}>{SELF_HOST_DOCKER_CMD}</code>
                        </div>
                        <button
                          type="button"
                          className={styles.cliCopyAction}
                          data-testid="home-selfhost-copy"
                          data-copied={isHeroSelfHostCopied ? 'true' : 'false'}
                          aria-label={
                            isHeroSelfHostCopied ? t.copied : t.onboarding.selfHostCopyAria
                          }
                          title={isHeroSelfHostCopied ? t.copied : t.onboarding.selfHostCopyAria}
                          onClick={() => handleCopy('hero-selfhost', SELF_HOST_DOCKER_CMD)}
                        >
                          {isHeroSelfHostCopied ? (
                            <>
                              <CheckIcon />
                              <span className={styles.copiedLabel}>{t.copied}</span>
                            </>
                          ) : (
                            <CopyIcon />
                          )}
                        </button>
                      </div>
                      <span className={styles.choiceMetaSub}>{t.onboarding.selfHostFoot}</span>
                    </div>
                  </article>

                  {/* Choice 2 (Waitlist mode): Cloud · Team Plan */}
                  <article className={styles.choiceCard} data-testid="home-choice-waitlist">
                    <div className={styles.choiceHeader}>
                      <div className={styles.choiceTitleGroup}>
                        <span className={styles.choiceIcon} aria-hidden="true">
                          <CloudIcon />
                        </span>
                        <h2 className={styles.choiceTitle}>{t.onboarding.waitlistTitle}</h2>
                      </div>
                      <span className={`${styles.choiceBadge} ${styles.choiceBadgeRecommended}`}>
                        {t.onboarding.waitlistBadge}
                      </span>
                    </div>

                    <p className={styles.choiceDesc}>{t.onboarding.waitlistDesc}</p>

                    <div className={styles.choiceAction}>
                      <button
                        ref={heroWaitlistTriggerRef}
                        type="button"
                        className={styles.choicePrimaryBtn}
                        data-testid="home-waitlist-trigger"
                        aria-haspopup="dialog"
                        aria-expanded={waitlistOpen && waitlistSource === 'home_hero'}
                        onClick={() => handleOpenWaitlist('home_hero')}
                      >
                        <span>{t.onboarding.waitlistCta}</span>
                        <ArrowRightIcon />
                      </button>
                    </div>

                    <div className={`${styles.choiceMeta} ${styles.choiceMetaCli}`}>
                      <span className={styles.cliFallbackLabel}>
                        {t.onboarding.waitlistTiersLabel}
                      </span>
                      <div
                        className={`${styles.waitlistTiersBox} ${styles.tabular}`}
                        data-testid="home-waitlist-tiers"
                      >
                        <div className={styles.waitlistTierRow}>
                          <span className={styles.waitlistTierName}>
                            {t.onboarding.waitlistTierProName}
                          </span>
                          <span className={styles.waitlistTierSpec}>
                            {t.onboarding.waitlistTierProSpec}
                          </span>
                        </div>
                        <div className={styles.waitlistTierRow}>
                          <span className={styles.waitlistTierName}>
                            {t.onboarding.waitlistTierUltraName}
                          </span>
                          <span className={styles.waitlistTierSpec}>
                            {t.onboarding.waitlistTierUltraSpec}
                          </span>
                        </div>
                      </div>
                      <span className={styles.choiceMetaSub}>{t.onboarding.waitlistMeta}</span>
                    </div>
                  </article>
                </>
              ) : (
                <>
                  {/* Choice 1 (Default self-host mode): Desktop App */}
                  <article className={styles.choiceCard} data-testid="home-choice-desktop">
                    <div className={styles.choiceHeader}>
                      <div className={styles.choiceTitleGroup}>
                        <span className={styles.choiceIcon} aria-hidden="true">
                          <DesktopIcon />
                        </span>
                        <h2 className={styles.choiceTitle}>{t.onboarding.desktopTitle}</h2>
                      </div>
                      <span className={`${styles.choiceBadge} ${styles.choiceBadgeRecommended}`}>
                        {t.onboarding.desktopBadge}
                      </span>
                    </div>

                    <p className={styles.choiceDesc}>{t.onboarding.desktopDesc}</p>

                    <div className={styles.choiceAction}>
                      <a
                        href={BUBAI_DESKTOP_DOWNLOAD_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.choicePrimaryBtn}
                        data-testid="home-desktop-download"
                      >
                        <DownloadIcon />
                        <span>{t.onboarding.desktopDownload}</span>
                      </a>
                    </div>

                    <div className={styles.choiceMeta}>
                      <span>{t.onboarding.desktopPlatforms}</span>
                    </div>
                  </article>

                  {/* Choice 2 (Default self-host mode): CLI Quick Setup */}
                  <article className={styles.choiceCard} data-testid="home-choice-cli">
                    <div className={styles.choiceHeader}>
                      <div className={styles.choiceTitleGroup}>
                        <span className={styles.choiceIcon} aria-hidden="true">
                          <TerminalIcon />
                        </span>
                        <h2 className={styles.choiceTitle}>{t.onboarding.cliTitle}</h2>
                      </div>
                      <span className={`${styles.choiceBadge} ${styles.choiceBadgeRecommended}`}>
                        {t.onboarding.cliBadge}
                      </span>
                    </div>

                    <p className={styles.choiceDesc}>{t.onboarding.cliDesc}</p>

                    <div className={styles.choiceAction}>
                      <button
                        ref={copyPromptTriggerRef}
                        type="button"
                        className={styles.choicePrimaryBtn}
                        data-testid="home-cli-copy-prompt-trigger"
                        data-copy-prompt=""
                        aria-haspopup="dialog"
                        aria-expanded={copyPromptOpen}
                        onClick={() => setCopyPromptOpen(true)}
                      >
                        <PromptSparkleIcon />
                        <span>{t.onboarding.cliCopyPromptCta}</span>
                      </button>
                    </div>

                    <div className={`${styles.choiceMeta} ${styles.choiceMetaCli}`}>
                      <span className={styles.cliFallbackLabel}>
                        {t.onboarding.cliManualFallback}
                      </span>
                      <div className={styles.cliCommandBox}>
                        <div className={styles.cliCommandScroll}>
                          <span className={styles.cliPrompt} aria-hidden="true">
                            $
                          </span>
                          <code
                            className={styles.cliCommandText}
                            data-testid="home-cli-install-cmd"
                          >
                            {cliInstallCmd}
                          </code>
                        </div>
                        <button
                          type="button"
                          className={styles.cliCopyAction}
                          data-testid="home-cli-install-copy"
                          data-copied={isHeroCliCopied ? 'true' : 'false'}
                          aria-label={isHeroCliCopied ? t.copied : t.onboarding.cliCopyAria}
                          title={isHeroCliCopied ? t.copied : t.onboarding.cliCopyAria}
                          onClick={() => handleCopy('hero-cli', cliInstallCmd)}
                        >
                          {isHeroCliCopied ? (
                            <>
                              <CheckIcon />
                              <span className={styles.copiedLabel}>{t.copied}</span>
                            </>
                          ) : (
                            <CopyIcon />
                          )}
                        </button>
                      </div>
                      <span className={`${styles.choiceMetaSub} ${styles.tabular}`}>
                        {t.onboarding.cliRequirements}
                      </span>
                    </div>
                  </article>
                </>
              )}
            </div>

            <div className={styles.heroAuxRow}>
              <button
                type="button"
                className={styles.heroWorkspaceLink}
                data-testid="home-hero-cta"
                onClick={onEnterWorkspace}
              >
                <span>
                  {isAuthenticated
                    ? t.onboarding.workspaceCtaAuthed
                    : t.onboarding.workspaceCtaGuest}
                </span>
                <span className={styles.heroWorkspaceArrow} aria-hidden="true">
                  <ArrowRightIcon />
                </span>
              </button>
            </div>

            {/* 4 Quiet Text-Only Tabs */}
            <div
              className={styles.tabsNav}
              role="tablist"
              aria-label={t.aria.productViews}
              onKeyDown={(e) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                e.preventDefault();
                const currentIdx = Math.max(0, STAGE_TAB_IDS.indexOf(stageTab));
                const next =
                  e.key === 'Home'
                    ? STAGE_TAB_IDS[0]
                    : e.key === 'End'
                      ? STAGE_TAB_IDS[STAGE_TAB_IDS.length - 1]
                      : STAGE_TAB_IDS[(currentIdx + (e.key === 'ArrowRight' ? 1 : -1) + STAGE_TAB_IDS.length) % STAGE_TAB_IDS.length];
                if (next) {
                  setStageTab(next);
                  document.getElementById(`home-stage-tab-${next}`)?.focus();
                }
              }}
            >
              {STAGE_TAB_IDS.map((tabId) => (
                <button
                  key={tabId}
                  id={`home-stage-tab-${tabId}`}
                  type="button"
                  role="tab"
                  aria-selected={stageTab === tabId}
                  aria-controls="home-stage-panel"
                  tabIndex={stageTab === tabId ? 0 : -1}
                  className={styles.tabBtn}
                  data-testid={`home-stage-tab-${tabId}`}
                  onClick={() => setStageTab(tabId)}
                >
                  {t.tabs[tabId]}
                </button>
              ))}
            </div>

            {/* Single-Focus Product Stage */}
            <div
              id="home-stage-panel"
              className={styles.stage}
              role="tabpanel"
              aria-labelledby={`home-stage-tab-${stageTab}`}
              data-testid="home-stage-panel"
              data-active-tab={stageTab}
            >
              {stageTab === 'workspace' && (
                <div className={styles.wsGrid}>
                  <div className={styles.wsRail} aria-label={t.aria.workspaceSidebar}>
                    <div>
                      <div className={styles.railTitle}>{t.stage.channels}</div>
                      <div className={`${styles.railItem} ${styles.railItemActive}`}>
                        # bubai-web
                      </div>
                      <div className={styles.railItem}># release-ops</div>
                      <div className={styles.railItem}># nightly</div>
                    </div>
                    <div>
                      <div className={styles.railTitle}>{t.stage.onlineAgents}</div>
                      <div className={styles.railItem}>
                        <i className={styles.dotLive} />
                        team-leader
                      </div>
                      <div className={styles.railItem}>
                        <i className={styles.dotLive} />
                        codex-dev
                      </div>
                      <div className={styles.railItem}>
                        <i className={styles.dotLive} />
                        chrome-e2e
                      </div>
                    </div>
                  </div>

                  <div className={styles.wsMain}>
                    <div className={styles.wsMainHead}>
                      <span># bubai-web</span>
                      <span className={`${styles.wsSubtle} ${styles.tabular}`}>
                        {t.stage.channelMeta}
                      </span>
                    </div>

                    <div className={styles.wsFlow}>
                      <div className={styles.msg}>
                        <div className={styles.avatar}>W</div>
                        <div>
                          <div className={styles.msgName}>
                            whistleryz
                            <span className={`${styles.msgTime} ${styles.tabular}`}>20:42</span>
                          </div>
                          <p className={styles.msgText}>
                            <span className={styles.mention}>@team-leader</span> {t.stage.msg1}
                          </p>
                        </div>
                      </div>

                      <div className={styles.msg}>
                        <div className={`${styles.avatar} ${styles.avatarBot}`}>L</div>
                        <div style={{ flex: 1 }}>
                          <div className={styles.msgName}>
                            team-leader
                            <span className={`${styles.msgTime} ${styles.tabular}`}>20:44</span>
                          </div>
                          <p className={styles.msgText}>{t.stage.msg2}</p>
                          <div className={styles.liveCard}>
                            <div>
                              <div className={styles.liveCardTitle}>{t.stage.threadTitle}</div>
                              <div className={styles.liveCardSub}>
                                codex-dev → preview :4173 → chrome-e2e
                              </div>
                            </div>
                            <span className={styles.liveStatus}>
                              <i className={styles.dotLive} />
                              {t.stage.passBadge}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className={styles.wsComposer}>
                      <span>{t.stage.composerPlaceholder}</span>
                      <span className={styles.mono} style={{ fontSize: '11.5px' }}>
                        ⌘ ↵
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {stageTab === 'orchestration' && (
                <div className={styles.orchWrap}>
                  <div className={styles.orchHead}>
                    <span className={styles.orchTitle}>{t.stage.orchTitle}</span>
                    <span className={`${styles.wsSubtle} ${styles.tabular}`}>
                      {t.stage.orchMeta}
                    </span>
                  </div>

                  <div className={styles.pipeList}>
                    <div className={styles.pipeRow}>
                      <div className={styles.pipeLeft}>
                        <span className={styles.pipeRole}>dev / ui</span>
                        <span className={styles.pipeDesc}>{t.stage.orchStep1}</span>
                      </div>
                      <span className={styles.liveStatus}>{t.stage.doneBadge}</span>
                    </div>
                    <div className={styles.pipeRow}>
                      <div className={styles.pipeLeft}>
                        <span className={styles.pipeRole}>ops · preview</span>
                        <span className={styles.pipeDesc}>{t.stage.orchStep2}</span>
                      </div>
                      <span className={styles.liveStatus}>{t.stage.readyBadge}</span>
                    </div>
                    <div className={styles.pipeRow}>
                      <div className={styles.pipeLeft}>
                        <span className={styles.pipeRole}>test · e2e</span>
                        <span className={styles.pipeDesc}>{t.stage.orchStep3}</span>
                      </div>
                      <span className={styles.liveStatus}>
                        <i className={styles.dotLive} />
                        {t.stage.passBadge}
                      </span>
                    </div>
                  </div>

                  <div className={styles.gateRow}>
                    <span>{t.stage.orchGateText}</span>
                    <span className={styles.gateBadge}>{t.stage.orchGateBtn}</span>
                  </div>
                </div>
              )}

              {stageTab === 'anywhere' && (
                <div className={styles.anywhereWrap}>
                  <div className={styles.anywhereLeft}>
                    <div className={styles.anywhereTitle}>{t.stage.anywhereTitle}</div>
                    <p className={styles.anywhereSub}>{t.stage.anywhereSub}</p>
                    <div className={styles.quietCmd}>
                      <div>$ bub schedule add \</div>
                      <div>&nbsp;&nbsp;--every 30m --silent \</div>
                      <div>&nbsp;&nbsp;--prompt &quot;verify /healthz&quot;</div>
                    </div>
                    <div className={styles.wsSubtle}>
                      Web · macOS (Tauri) · iOS &amp; Android · @bubx/cli
                    </div>
                  </div>

                  <div className={styles.phoneQuiet}>
                    <div className={`${styles.phoneTop} ${styles.tabular}`}>
                      <span>{t.stage.anywherePhoneLabel}</span>
                      <span>21:14</span>
                    </div>
                    <div className={styles.phoneMsg}>
                      <strong>team-leader</strong>
                      {t.stage.anywherePhoneMsg}
                    </div>
                    <div className={styles.phoneAction}>{t.stage.anywherePhoneBtn}</div>
                  </div>
                </div>
              )}

              {stageTab === 'multiplayer' && (
                <div className={styles.mpWrap}>
                  <div className={styles.mpRow}>
                    <div className={styles.mpWho}>
                      alice
                      <span className={styles.mpHost}>{t.stage.mpRoleFrontend}</span>
                    </div>
                    <div className={styles.mpText}>
                      {t.stage.mpMsg1Before}
                      <span className={styles.mention}>@alice-claude</span>
                      {t.stage.mpMsg1Mid}
                      <span className={styles.mention}>@bob-codex</span>
                      {t.stage.mpMsg1After}
                    </div>
                  </div>
                  <div className={styles.mpRow}>
                    <div className={styles.mpWho}>
                      alice-claude
                      <span className={styles.mpHost}>Alice&apos;s Mac</span>
                    </div>
                    <div className={styles.mpText}>{t.stage.mpMsg2}</div>
                  </div>
                  <div className={styles.mpRow}>
                    <div className={styles.mpWho}>
                      bob-codex
                      <span className={styles.mpHost}>Bob&apos;s Linux</span>
                    </div>
                    <div className={styles.mpText}>{t.stage.mpMsg3}</div>
                  </div>
                  <div className={`${styles.mpRow} ${styles.mpDivider}`}>
                    <div className={styles.mpWho}>
                      bob
                      <span className={styles.mpHost}>{t.stage.mpRoleBackend}</span>
                    </div>
                    <div className={styles.mpText}>{t.stage.mpMsg4}</div>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* SECTION 2: Work with Your Own Agent */}
          <section
            className={styles.sectionBlock}
            aria-labelledby="home-byoa-title"
            data-testid="home-byoa-section"
          >
            <h2 id="home-byoa-title" className={styles.sectionTitle}>
              {t.byoaTitle}
            </h2>
            <p className={styles.sectionLead}>{t.byoaLead}</p>

            <div className={styles.codeSurface}>
              <div className={styles.codeHead}>
                <div
                  className={styles.codeTabs}
                  role="tablist"
                  aria-label={t.aria.localRuntimes}
                  onKeyDown={(e) => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                    e.preventDefault();
                    const currentIdx = Math.max(
                      0,
                      RUNTIME_SPECS.findIndex((item) => item.id === runtimeTab),
                    );
                    const next =
                      e.key === 'Home'
                        ? RUNTIME_SPECS[0]
                        : e.key === 'End'
                          ? RUNTIME_SPECS[RUNTIME_SPECS.length - 1]
                          : RUNTIME_SPECS[(currentIdx + (e.key === 'ArrowRight' ? 1 : -1) + RUNTIME_SPECS.length) % RUNTIME_SPECS.length];
                    if (next) {
                      setRuntimeTab(next.id);
                      document.getElementById(`home-byoa-tab-${next.id}`)?.focus();
                    }
                  }}
                >
                  {RUNTIME_SPECS.map((spec) => (
                    <button
                      key={spec.id}
                      id={`home-byoa-tab-${spec.id}`}
                      type="button"
                      role="tab"
                      aria-selected={runtimeTab === spec.id}
                      aria-controls="home-byoa-panel"
                      tabIndex={runtimeTab === spec.id ? 0 : -1}
                      className={styles.codeTab}
                      data-testid={`home-byoa-tab-${spec.id}`}
                      onClick={() => setRuntimeTab(spec.id)}
                    >
                      {spec.id === 'auto'
                        ? t.runtimeAuto
                        : spec.id === 'preset'
                          ? t.runtimePreset
                          : spec.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={styles.copyQuietBtn}
                  data-testid="home-byoa-copy"
                  onClick={() => handleCopy('byoa', byoaFullSnippet)}
                >
                  {copiedKey === 'byoa' ? (
                    <span className={styles.copiedLabel}>{t.copied}</span>
                  ) : (
                    <>
                      <CopyIcon />
                      <span>{t.copy}</span>
                    </>
                  )}
                </button>
              </div>

              <div
                id="home-byoa-panel"
                role="tabpanel"
                aria-labelledby={`home-byoa-tab-${runtimeTab}`}
                className={styles.codeLinesWrap}
                data-testid="home-byoa-code"
              >
                {activeRuntime.id === 'auto' ? (
                  <>
                    <div className={`${styles.codeLine} ${styles.codeComment}`}>
                      # {t.byoaAutoComment}
                    </div>
                    <div className={styles.codeLine}>
                      <span className={styles.prompt}>$</span>
                      <span className={styles.codeLineText}>{cliInstallCmd}</span>
                    </div>
                    <div className={`${styles.codeLine} ${styles.codeComment}`}>
                      # {t.byoaAutoRescanComment}
                    </div>
                  </>
                ) : (
                  <>
                    <div className={styles.codeLine}>
                      <span className={styles.prompt}>$</span>
                      <span className={styles.codeLineText}>npm i -g @bubx/cli</span>
                    </div>
                    <div className={styles.codeLine}>
                      <span className={styles.prompt}>$</span>
                      <span className={styles.codeLineText}>bub login</span>
                    </div>
                    <div className={styles.codeLine}>
                      <span className={styles.prompt}>$</span>
                      <span className={styles.codeLineText}>
                        {activeRuntime.addCmd}{' '}
                        <span className={styles.arg}>{activeRuntime.addArgs}</span>
                      </span>
                    </div>
                  </>
                )}
              </div>

              <div className={styles.codeFoot}>
                <span className={styles.codeFootLeft}>
                  <i className={styles.dotLive} />
                  <span>
                    {activeRuntime.id === 'auto' ? t.byoaAutoReceipt : activeRuntime.receipt}
                  </span>
                </span>
                <span>{tr('common:status.connected')}</span>
              </div>
            </div>

            {waitlistEnabled && (
              <div className={styles.byoaActions}>
                <a
                  href={BUBAI_DESKTOP_DOWNLOAD_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.btnSecondary}
                  data-testid="home-desktop-download"
                >
                  <DownloadIcon />
                  <span>{t.onboarding.desktopDownload}</span>
                </a>
                <button
                  ref={copyPromptTriggerRef}
                  type="button"
                  className={styles.btnSecondary}
                  data-testid="home-cli-copy-prompt-trigger"
                  data-copy-prompt=""
                  aria-haspopup="dialog"
                  aria-expanded={copyPromptOpen}
                  onClick={() => setCopyPromptOpen(true)}
                >
                  <PromptSparkleIcon />
                  <span>{t.onboarding.cliCopyPromptCta}</span>
                </button>
              </div>
            )}

            <div className={styles.quietPoints}>
              <span>{t.byoaPoints[0]}</span>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <span>{t.byoaPoints[1]}</span>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <span>{t.byoaPoints[2]}</span>
            </div>
          </section>

          {/* SECTION 3: Minimal Close (waitlist mode) or Self Host (self-host mode) */}
          {waitlistEnabled ? (
            <section
              className={styles.sectionBlock}
              aria-labelledby="home-close-title"
              data-testid="home-close-section"
            >
              <h2 id="home-close-title" className={styles.sectionTitle}>
                {t.closeTitle}
              </h2>
              <p className={styles.sectionLead}>{t.closeLead}</p>

              <div className={styles.closeActions}>
                <button
                  ref={closeWaitlistTriggerRef}
                  type="button"
                  className={styles.btnPrimary}
                  data-testid="home-close-waitlist-trigger"
                  aria-haspopup="dialog"
                  aria-expanded={waitlistOpen && waitlistSource === 'home_footer'}
                  onClick={() => handleOpenWaitlist('home_footer')}
                >
                  {t.onboarding.waitlistCta}
                </button>
                <a
                  className={styles.linkQuiet}
                  href={selfHostDocsUrl}
                  data-testid="home-close-selfhost-docs"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t.selfHostDocs}
                </a>
              </div>

              <div className={styles.platformsNote}>Web · macOS · iOS · Android · CLI</div>
            </section>
          ) : (
            <section
              className={styles.sectionBlock}
              aria-labelledby="home-selfhost-title"
              data-testid="home-selfhost-section"
            >
              <h2 id="home-selfhost-title" className={styles.sectionTitle}>
                {t.selfHostTitle}
              </h2>
              <p className={styles.sectionLead}>{t.selfHostLead}</p>

              <div className={styles.codeSurface}>
                <div className={styles.codeLinesWrap}>
                  <div className={styles.codeLine}>
                    <span className={styles.prompt}>$</span>
                    <span className={styles.codeLineText}>
                      docker compose{' '}
                      <span className={styles.arg}>
                        -f apps/deploy-docker/bubai/docker-compose.yml
                      </span>{' '}
                      up -d --wait bubai
                    </span>
                  </div>
                  <div className={styles.codeLine}>
                    <span className={styles.prompt}>$</span>
                    <span className={styles.codeLineText}>
                      bub login{' '}
                      <span className={styles.arg}>--server https://bubai.your-company.com</span>
                    </span>
                  </div>
                </div>

                <div className={styles.codeFoot}>
                  <span>{t.selfHostFoot}</span>
                  <button
                    type="button"
                    className={styles.copyQuietBtn}
                    style={{ marginBottom: 0, padding: '2px 4px' }}
                    data-testid="home-selfhost-copy"
                    onClick={() => handleCopy('selfhost', selfHostSnippet)}
                  >
                    {copiedKey === 'selfhost' ? (
                      <span className={styles.copiedLabel}>{t.copied}</span>
                    ) : (
                      <>
                        <CopyIcon />
                        <span>{t.copy}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className={styles.closeActions}>
                <button
                  type="button"
                  className={styles.btnPrimary}
                  data-testid="home-close-cta"
                  onClick={onEnterWorkspace}
                >
                  {t.enterWorkspace}
                </button>
                <a
                  className={styles.linkQuiet}
                  href={selfHostDocsUrl}
                  data-testid="home-selfhost-docs"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t.selfHostDocs}
                </a>
              </div>

              <div className={styles.platformsNote}>Web · macOS · iOS · Android · CLI</div>
            </section>
          )}
        </main>

        {/* Quiet Footer */}
        <footer className={styles.footer}>
          <span>© 2026 BubAI</span>
          <div className={styles.footerRight}>
            <a
              className={styles.navLink}
              href={docsUrl}
              data-testid="home-footer-docs"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t.docs}
            </a>
            <a
              className={styles.navLink}
              href="https://github.com/microvoid/bubai"
              target="_blank"
              rel="noreferrer"
            >
              {t.github}
            </a>
            <LanguageSelect
              testId="home-lang-toggle"
              variant="compact"
              size="sm"
              appearance="subtle"
              showDetectedSystem={false}
            />
            <button
              type="button"
              className={styles.footerBtn}
              data-testid="home-theme-toggle"
              onClick={toggleTheme}
            >
              {mode === 'dark' ? tr('settings:appearance.light') : tr('settings:appearance.dark')}
            </button>
            <span className={styles.statusQuiet} data-testid="home-healthz-status">
              <i className={styles.dotLive} />
              <span>{healthy ? t.operational : t.degraded}</span>
            </span>
          </div>
        </footer>
      </div>

      <CopyPromptDialog
        open={copyPromptOpen}
        onClose={handleCloseCopyPrompt}
        colorMode={mode}
        origin={pageOrigin}
        triggerRef={copyPromptTriggerRef}
      />

      {waitlistEnabled && (
        <WaitlistDialog
          open={waitlistOpen}
          onClose={handleCloseWaitlist}
          colorMode={mode}
          source={waitlistSource}
          triggerRef={
            waitlistSource === 'home_footer' ? closeWaitlistTriggerRef : heroWaitlistTriggerRef
          }
        />
      )}
    </div>
  );
}

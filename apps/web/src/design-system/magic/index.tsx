import { useId, type CSSProperties, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import styles from './magic.module.css';

/* ============================================================================
 * 1. DotPattern — Architectural radial-masked studio dot field
 * ========================================================================== */
export function DotPattern({
  size = 20,
  dotRadius = 1.1,
  radialFade = true,
  topWash = true,
  className = '',
}: {
  size?: number;
  dotRadius?: number;
  radialFade?: boolean;
  topWash?: boolean;
  className?: string;
}) {
  const patternId = useId();
  return (
    <div className={`${styles.dotPatternWrap} ${className}`} aria-hidden="true">
      {topWash && <div className={styles.dotPatternTopWash} />}
      <svg
        className={`${styles.dotPatternSvg} ${radialFade ? styles.dotPatternRadial : ''}`}
      >
        <defs>
          <pattern
            id={patternId}
            width={size}
            height={size}
            patternUnits="userSpaceOnUse"
            patternContentUnits="userSpaceOnUse"
          >
            <circle cx={size / 2} cy={size / 2} r={dotRadius} fill="currentColor" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${patternId})`} />
      </svg>
    </div>
  );
}

/* ============================================================================
 * 2. BorderBeam — Specular animated perimeter beam (prefers-reduced-motion safe)
 * ========================================================================== */
export function BorderBeam({
  durationSec = 9,
  sizePx = 1.5,
  tone = 'neutral',
  className = '',
}: {
  durationSec?: number;
  sizePx?: number;
  tone?: 'neutral' | 'accent';
  className?: string;
}) {
  const beamStyle = {
    '--beam-duration': `${durationSec}s`,
    '--beam-size': `${sizePx}px`,
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className={`${styles.borderBeam} ${tone === 'accent' ? styles.borderBeamSubtle : ''} ${className}`}
      style={beamStyle}
    />
  );
}

/* ============================================================================
 * 3. MagicCard — Pointer-tracking radial spotlight surface
 * ========================================================================== */
export function MagicCard({
  children,
  className = '',
  bodyClassName = '',
  radius = 260,
  beam = false,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  bodyClassName?: string;
  radius?: number;
  beam?: boolean;
}) {
  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--magic-x', `${event.clientX - rect.left}px`);
    event.currentTarget.style.setProperty('--magic-y', `${event.clientY - rect.top}px`);
    rest.onMouseMove?.(event);
  };

  return (
    <div
      {...rest}
      onMouseMove={handleMouseMove}
      className={`${styles.magicCard} ${className}`}
      style={{ '--magic-radius': `${radius}px`, ...rest.style } as CSSProperties}
    >
      {beam && <BorderBeam durationSec={11} />}
      <div className={`${styles.magicCardBody} ${bodyClassName}`}>{children}</div>
    </div>
  );
}

/* ============================================================================
 * 4. SafariFrame — Architectural macOS browser frame for product stages
 * ========================================================================== */
export function SafariFrame({
  url = 'bubai.app/channel/bubai-web',
  statusLabel,
  beam = true,
  className = '',
  children,
}: {
  url?: string;
  statusLabel?: string;
  beam?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`${styles.safariFrame} ${className}`}>
      {beam && <BorderBeam durationSec={12} />}
      <div className={styles.safariChrome} aria-hidden="true">
        <span className={styles.safariDots}>
          <span className={styles.safariDot} />
          <span className={styles.safariDot} />
          <span className={styles.safariDot} />
        </span>
        <span className={styles.safariAddress}>{url}</span>
        {statusLabel ? (
          <span className={styles.safariStatus}>
            <span className={styles.safariLiveDot} />
            <span>{statusLabel}</span>
          </span>
        ) : (
          <span />
        )}
      </div>
      <div className={styles.safariViewport}>{children}</div>
    </div>
  );
}

/* ============================================================================
 * 5. IphoneFrame — Sleek mobile preview bezel
 * ========================================================================== */
export function IphoneFrame({
  className = '',
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`${styles.iphoneFrame} ${className}`}>
      <div className={styles.iphoneScreen}>
        <div className={styles.iphoneIsland} aria-hidden="true" />
        {children}
      </div>
    </div>
  );
}

/* ============================================================================
 * 6. AnimatedBeamDiagram — M:N Local CLI -> BubAI Bridge -> Team Surfaces
 * ========================================================================== */
export interface BeamEndpoint {
  label: string;
  meta: string;
}

export function AnimatedBeamDiagram({
  leftTitle = 'Local Host (BYOA)',
  rightTitle = 'Team Surfaces',
  hubTitle = 'BubAI Hub',
  hubMeta = 'M:N channels · zero upload',
  leftNodes = [
    { label: 'Codex', meta: 'local' },
    { label: 'Claude Code', meta: 'local' },
    { label: 'Antigravity', meta: 'local' },
  ],
  rightNodes = [
    { label: 'Web & Desktop', meta: 'live' },
    { label: 'iOS & Android', meta: 'push' },
    { label: 'Feishu / Lark', meta: 'ws' },
  ],
  className = '',
}: {
  leftTitle?: string;
  rightTitle?: string;
  hubTitle?: string;
  hubMeta?: string;
  leftNodes?: readonly BeamEndpoint[];
  rightNodes?: readonly BeamEndpoint[];
  className?: string;
}) {
  return (
    <div className={`${styles.beamDiagram} ${className}`} data-testid="animated-beam-topology">
      <DotPattern size={22} dotRadius={0.9} topWash={false} />
      <svg
        className={styles.beamSvg}
        viewBox="0 0 800 220"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {/* Left to Hub paths */}
        <path className={styles.beamTrack} d="M 190 52 C 290 52, 300 110, 345 110" />
        <path className={styles.beamTrack} d="M 190 110 L 345 110" />
        <path className={styles.beamTrack} d="M 190 168 C 290 168, 300 110, 345 110" />
        <path className={styles.beamPulse} d="M 190 52 C 290 52, 300 110, 345 110" />
        <path className={`${styles.beamPulse} ${styles.beamPulseDelay1}`} d="M 190 110 L 345 110" />
        <path className={`${styles.beamPulse} ${styles.beamPulseDelay2}`} d="M 190 168 C 290 168, 300 110, 345 110" />

        {/* Hub to Right paths */}
        <path className={styles.beamTrack} d="M 455 110 C 500 110, 510 52, 610 52" />
        <path className={styles.beamTrack} d="M 455 110 L 610 110" />
        <path className={styles.beamTrack} d="M 455 110 C 500 110, 510 168, 610 168" />
        <path className={`${styles.beamPulse} ${styles.beamPulseDelay1}`} d="M 455 110 C 500 110, 510 52, 610 52" />
        <path className={`${styles.beamPulse} ${styles.beamPulseDelay2}`} d="M 455 110 L 610 110" />
        <path className={styles.beamPulse} d="M 455 110 C 500 110, 510 168, 610 168" />
      </svg>

      <div className={styles.beamGrid}>
        <div className={styles.beamCol}>
          <span className={styles.beamColLabel}>{leftTitle}</span>
          {leftNodes.map((node) => (
            <div key={node.label} className={styles.beamNode}>
              <span className={styles.safariLiveDot} aria-hidden="true" />
              <span>{node.label}</span>
              <span className={styles.beamNodeSub}>{node.meta}</span>
            </div>
          ))}
        </div>

        <div className={styles.beamHub}>
          <BorderBeam durationSec={10} />
          <span className={styles.beamHubMark} aria-hidden="true">b</span>
          <span className={styles.beamHubTitle}>{hubTitle}</span>
          <span className={styles.beamHubMeta}>{hubMeta}</span>
        </div>

        <div className={`${styles.beamCol} ${styles.beamColRight}`}>
          <span className={styles.beamColLabel}>{rightTitle}</span>
          {rightNodes.map((node) => (
            <div key={node.label} className={styles.beamNode}>
              <span>{node.label}</span>
              <span className={styles.beamNodeSub}>{node.meta}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 7. TerminalChrome — Reusable macOS studio terminal header bar
 * ========================================================================== */
export function TerminalHeader({
  title = 'zsh — @bubx/cli',
  rightSlot,
}: {
  title?: string;
  rightSlot?: ReactNode;
}) {
  return (
    <div className={styles.terminalTopbar}>
      <span className={styles.terminalTitle}>
        <span className={styles.safariDots} aria-hidden="true">
          <span className={styles.safariDot} />
          <span className={styles.safariDot} />
          <span className={styles.safariDot} />
        </span>
        <span>{title}</span>
      </span>
      {rightSlot}
    </div>
  );
}

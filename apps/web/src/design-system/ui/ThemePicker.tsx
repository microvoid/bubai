import { Radio, RadioGroup } from "./RadioGroup";
import { Field } from "./Field";

export type ThemeMode = "system" | "light" | "dark";

// Crisp miniature BubAI studio workspace wireframe preview.
// The `.light`/`.dark` class rebinds accent roles, while explicit obsidian
// neutral fills ensure each mode reads unmistakably in both Light and Dark UI.
function Preview({ tone }: { tone: "light" | "dark" }) {
  const isDark = tone === "dark";
  const frameBg = isDark ? "#0d0d10" : "#f4f4f6";
  const chromeBg = isDark ? "#141418" : "#ededf1";
  const panelBg = isDark ? "#16161b" : "#ffffff";
  const railBg = isDark ? "#111115" : "#f8f8fa";
  const divider = isDark ? "#26262e" : "#e4e4ea";
  const dotFill = isDark ? "#33333e" : "#d0d0da";
  const mutedLine = isDark ? "#4a4a58" : "#c4c4d0";
  const strongLine = isDark ? "#e4e4e7" : "#18181b";
  const cardBg = isDark ? "#1f1f26" : "#f4f4f6";
  const composerBg = isDark ? "#111115" : "#f8f8fa";
  const liveDot = isDark ? "#22c55e" : "#16a34a";

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 124 84"
      className={`buzz-theme-preview ${tone}`}
      data-tone={tone}
    >
      {/* Window canvas */}
      <rect width="124" height="84" rx="8" fill={frameBg} />

      {/* Mini macOS topbar */}
      <path
        d="M0 8a8 8 0 0 1 8-8h108a8 8 0 0 1 8 8v7H0V8Z"
        fill={chromeBg}
      />
      <circle cx="9.5" cy="7.5" r="2" fill={dotFill} />
      <circle cx="15.5" cy="7.5" r="2" fill={dotFill} />
      <circle cx="21.5" cy="7.5" r="2" fill={dotFill} />
      <rect x="44" y="4.75" width="36" height="5.5" rx="2.75" fill={panelBg} stroke={divider} strokeWidth="0.75" />
      <line x1="0" y1="15" x2="124" y2="15" stroke={divider} strokeWidth="0.9" />

      {/* Mini left sidebar rail */}
      <rect x="0" y="15.5" width="35" height="68.5" fill={railBg} />
      <line x1="35" y1="15.5" x2="35" y2="84" stroke={divider} strokeWidth="0.9" />

      {/* Active channel pill in sidebar */}
      <rect x="5" y="21" width="25" height="8" rx="3" fill={cardBg} />
      <line x1="9" y1="25" x2="22" y2="25" className="buzz-theme-preview-selected" />

      {/* Quiet channels & online agent dots */}
      <line x1="9" y1="35" x2="24" y2="35" stroke={mutedLine} strokeWidth="2" strokeLinecap="round" />
      <line x1="9" y1="42" x2="21" y2="42" stroke={mutedLine} strokeWidth="2" strokeLinecap="round" />
      <circle cx="9" cy="54" r="1.8" fill={liveDot} />
      <line x1="14" y1="54" x2="26" y2="54" stroke={mutedLine} strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="9" cy="61" r="1.8" fill={liveDot} />
      <line x1="14" y1="61" x2="23" y2="61" stroke={mutedLine} strokeWidth="1.8" strokeLinecap="round" />

      {/* Main chat surface */}
      <rect x="35.5" y="15.5" width="88.5" height="68.5" fill={panelBg} />

      {/* Message 1: human */}
      <rect x="42" y="22" width="8" height="8" rx="2.5" fill={cardBg} />
      <line x1="54" y1="24.5" x2="76" y2="24.5" stroke={strongLine} strokeWidth="2.1" strokeLinecap="round" />
      <line x1="54" y1="29.5" x2="96" y2="29.5" stroke={mutedLine} strokeWidth="1.9" strokeLinecap="round" />

      {/* Message 2: agent + artifact card */}
      <rect x="42" y="37" width="8" height="8" rx="2.5" fill={strongLine} />
      <line x1="54" y1="39.5" x2="82" y2="39.5" stroke={strongLine} strokeWidth="2.1" strokeLinecap="round" />
      <rect x="54" y="44" width="60" height="15" rx="4" fill={cardBg} stroke={divider} strokeWidth="0.75" />
      <line x1="59" y1="49.5" x2="91" y2="49.5" stroke={strongLine} strokeWidth="1.8" strokeLinecap="round" />
      <line x1="59" y1="54" x2="83" y2="54" stroke={mutedLine} strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="107" cy="51.5" r="2.2" fill={liveDot} />

      {/* Mini composer */}
      <rect x="42" y="66" width="74" height="11" rx="4.5" fill={composerBg} stroke={divider} strokeWidth="0.9" />
      <line x1="48" y1="71.5" x2="78" y2="71.5" stroke={mutedLine} strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="110" cy="71.5" r="2.6" fill={strongLine} />
    </svg>
  );
}

/** Visual choices retain the shared radio group's keyboard and label behavior. */
export function ThemePicker({
  value,
  onValueChange,
  labels,
}: {
  value: ThemeMode;
  onValueChange: (value: ThemeMode) => void;
  labels?: {
    groupLabel?: string;
    system?: string;
    light?: string;
    dark?: string;
  };
}) {
  const groupLabel = labels?.groupLabel ?? "Color mode";
  const systemLabel = labels?.system ?? "Follow System";
  const lightLabel = labels?.light ?? "Light";
  const darkLabel = labels?.dark ?? "Dark";

  return (
    <div data-buzz-ui="" className="buzz-theme-picker">
      <Field label={groupLabel} labelVisibility="hidden" nativeLabel={false}>
        <RadioGroup
          aria-label={groupLabel}
          value={value}
          onValueChange={onValueChange}
        >
          {(["system", "light", "dark"] as const).map((mode) => {
            const selected = value === mode;
            const caption =
              mode === "system"
                ? systemLabel
                : mode === "light"
                  ? lightLabel
                  : darkLabel;
            return (
              <Radio
                key={mode}
                value={mode}
                label={
                  <span className="buzz-theme-choice">
                    <span
                      className="buzz-theme-thumbnail"
                      data-mode={mode}
                      aria-hidden="true"
                      style={{
                        overflow: "hidden",
                        borderRadius: 10,
                      }}
                    >
                      {mode !== "dark" && <Preview tone="light" />}
                      {mode !== "light" && <Preview tone="dark" />}
                      {mode === "system" && (
                        <span
                          style={{
                            position: "absolute",
                            top: 0,
                            bottom: 0,
                            left: "50%",
                            width: 1,
                            background: "rgba(128, 128, 140, 0.35)",
                            pointerEvents: "none",
                          }}
                        />
                      )}
                    </span>
                    <span
                      className={
                        selected
                          ? "buzz-theme-label text-caption text-standard"
                          : "buzz-theme-label text-caption text-subtle"
                      }
                      style={{
                        marginTop: 8,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 5,
                        fontWeight: selected ? 600 : 450,
                        textAlign: "center",
                      }}
                    >
                      {selected && (
                        <span
                          aria-hidden="true"
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            background: "currentColor",
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <span>{caption}</span>
                    </span>
                  </span>
                }
              />
            );
          })}
        </RadioGroup>
      </Field>
    </div>
  );
}

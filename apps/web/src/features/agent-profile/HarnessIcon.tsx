import {
  ClaudeLogoIcon,
  CodexLogoIcon,
  DeepSeekLogoIcon,
  GoogleLogoIcon,
  GooseLogoIcon,
  GrokLogoIcon,
  HermesLogoIcon,
  KimiLogoIcon,
  OpenAILogoIcon,
  PiLogoIcon,
  RobotIcon,
} from '../../design-system/icons';

export function HarnessIcon({
  cliId,
  size = 14,
}: {
  cliId?: string | null;
  size?: number;
}) {
  const id = (cliId || '').toLowerCase();
  if (id.includes('claude')) return <ClaudeLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('codex')) return <CodexLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('goose')) return <GooseLogoIcon size={size} aria-hidden="true" />;
  if (id === 'pi' || id.includes('pi-') || id.includes('-pi')) return <PiLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('hermes')) return <HermesLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('kimi')) return <KimiLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('deepseek')) return <DeepSeekLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('grok')) return <GrokLogoIcon size={size} aria-hidden="true" />;
  if (id.includes('openai') || id.includes('gpt')) return <OpenAILogoIcon size={size} aria-hidden="true" />;
  if (id.includes('gemini') || id.includes('antigravity') || id.includes('agy')) {
    return <GoogleLogoIcon size={size} aria-hidden="true" />;
  }
  return <RobotIcon size={size} aria-hidden="true" />;
}

import {
  extractThoughtHeadline,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
  type AgentProgressStepKind,
} from '../../../core/progress/index.js';
import type { CliAdapter, StreamEvent } from '../types.js';

function stepKindFor(stepType: string, toolName?: string): AgentProgressStepKind {
  const key = (toolName || stepType).toLowerCase();
  if (/read|view|list_dir|list_resources/.test(key)) return 'read';
  if (/grep|find|search/.test(key)) return 'search';
  if (/command|shell|terminal|bash/.test(key)) return 'shell';
  if (/write|edit|replace|notebook_edit/.test(key)) return 'edit';
  if (/web|url|browser/.test(key)) return 'web';
  return 'tool';
}

const args: CliAdapter['args'] = (permission, session, prompt = '', runtime) => {
  const perms =
    permission === 'read-only'
      ? ['--mode', 'plan', '--sandbox']
      : permission === 'workspace-write'
        ? ['--mode', 'accept-edits', '--sandbox']
        : ['--dangerously-skip-permissions'];
  return [
    '--output-format', 'stream-json',
    ...perms,
    ...(runtime?.model ? ['--model', runtime.model] : []),
    ...(runtime?.reasoningEffort ? ['--effort', runtime.reasoningEffort] : []),
    ...(session ? ['--resume', session] : []),
    `-p=${prompt}`,
  ];
};

function extractSession(record: Record<string, any>): string | undefined {
  return (
    record.conversation_id ||
    record.result?.conversation_id ||
    record.step_update?.conversation_id
  );
}

function buildToolStep(update: Record<string, any>, stepType: string): Partial<AgentProgressStep> {
  const state = String(update.state || '').toUpperCase();
  const status =
    state === 'ERROR' || state === 'FAILED'
      ? 'failed'
      : state === 'DONE' || state === 'COMPLETED'
        ? 'done'
        : 'running';
  const label =
    (typeof update.title === 'string' && update.title.trim()) ||
    (typeof update.summary === 'string' && update.summary.trim()) ||
    (typeof update.description === 'string' && update.description.trim()) ||
    (typeof update.tool_name === 'string' && update.tool_name.trim()) ||
    stepType;
  const toolName =
    typeof update.tool_name === 'string' && update.tool_name.trim()
      ? update.tool_name.trim()
      : undefined;
  const detail = toolName && toolName !== label ? toolName : undefined;
  return {
    id: String(update.step_index ?? label),
    kind: stepKindFor(stepType, update.tool_name),
    label,
    ...(detail ? { detail } : {}),
    status,
  };
}

function parsePlannerResponse(update: Record<string, any>, session?: string): StreamEvent {
  const narrative: Partial<AgentProgressNarrativeItem>[] = [];
  const stepId = String(update.step_index ?? 'planner');
  const state = String(update.state || '').toUpperCase();
  const status =
    state === 'ERROR' || state === 'FAILED'
      ? 'failed'
      : state === 'DONE' || state === 'COMPLETED'
        ? 'done'
        : 'running';

  const rawThinking = typeof update.thinking === 'string' ? update.thinking : '';
  const thoughtHeadline = extractThoughtHeadline(rawThinking);
  if (thoughtHeadline) {
    narrative.push({
      id: `thought:${stepId}`,
      kind: 'thought',
      text: thoughtHeadline,
      status,
    });
  }

  const rawText = [update.modified_response, update.response, update.text, update.content].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const hasToolCalls =
    (Array.isArray(update.tool_calls) && update.tool_calls.length > 0) ||
    update.has_tool_calls === true;

  if (rawText) {
    if (hasToolCalls) {
      const commentaryHeadline = extractThoughtHeadline(rawText);
      if (commentaryHeadline) {
        narrative.push({
          id: `commentary:${stepId}`,
          kind: 'thought',
          text: commentaryHeadline,
          status: 'done',
        });
      }
      return {
        session,
        commentary: rawText,
        ...(narrative.length > 0 ? { narrative } : {}),
      };
    }
    return {
      session,
      segmentResult: rawText,
      ...(narrative.length > 0 ? { narrative } : {}),
    };
  }

  return narrative.length > 0 ? { session, narrative } : { session };
}

interface AgentResponseSegment {
  stepIndex: string;
  text: string;
  epoch: number;
  narrativeEmitted: boolean;
}

function appendSegmentText(segment: AgentResponseSegment, update: Record<string, any>): void {
  if (typeof update.text_delta === 'string') {
    segment.text += update.text_delta;
    return;
  }
  const fallback =
    typeof update.text === 'string'
      ? update.text
      : typeof update.response === 'string'
        ? update.response
        : typeof update.content === 'string'
          ? update.content
          : undefined;
  if (!fallback) return;
  if (!segment.text || fallback.startsWith(segment.text)) {
    segment.text = fallback;
  } else {
    segment.text += fallback;
  }
}

function joinSegments(segments: readonly AgentResponseSegment[]): string {
  let out = '';
  for (const segment of segments) {
    if (!segment.text.trim()) continue;
    if (out && !out.endsWith('\n') && !segment.text.startsWith('\n')) {
      out += '\n';
    }
    out += segment.text;
  }
  return out.trim();
}

export function createAntigravityAdapter(): CliAdapter {
  const segments: AgentResponseSegment[] = [];
  const segmentsByKey = new Map<string, AgentResponseSegment>();
  let boundaryEpoch = 0;
  let syntheticSeq = 0;
  let openSyntheticKey: string | undefined;

  const flushPendingCommentary = (): Partial<AgentProgressNarrativeItem>[] => {
    const narrative: Partial<AgentProgressNarrativeItem>[] = [];
    for (const segment of segments) {
      if (segment.narrativeEmitted) continue;
      if (!segment.text.trim()) continue;
      segment.narrativeEmitted = true;
      const headline = extractThoughtHeadline(segment.text);
      if (headline) {
        narrative.push({
          id: `commentary:${segment.stepIndex}`,
          kind: 'thought',
          text: headline,
          status: 'done',
        });
      }
    }
    return narrative;
  };

  return {
    promptMode: 'arg',
    args,
    parse(record): StreamEvent {
      const session = extractSession(record);

      if (record.event === 'init') {
        return { session };
      }

      if (record.event === 'result' && record.result) {
        const res = record.result;
        const status = String(res.status || '').toUpperCase();
        if (status === 'ERROR' || status === 'FAILED' || res.error) {
          return { session, error: res.error || res.response || 'Antigravity turn failed' };
        }
        const trailingSegments = segments.filter(
          (segment) => segment.epoch === boundaryEpoch && segment.text.trim().length > 0,
        );
        if (trailingSegments.length > 0) {
          return { session, result: joinSegments(trailingSegments) };
        }
        for (let i = segments.length - 1; i >= 0; i -= 1) {
          const segment = segments[i]!;
          if (segment.text.trim().length > 0) {
            return { session, result: segment.text.trim() };
          }
        }
        return { session, result: typeof res.response === 'string' ? res.response : '' };
      }

      if (record.event === 'step_update' && record.step_update) {
        const update = record.step_update;
        const stepType = String(update.step_type || '');
        const normalizedStepType = stepType.toLowerCase();

        if (!normalizedStepType) {
          return { session };
        }

        if (normalizedStepType === 'agent_response') {
          const rawStepIndex = update.step_index;
          const hasExplicitStepIndex =
            rawStepIndex !== undefined && rawStepIndex !== null && String(rawStepIndex).trim() !== '';
          let key: string;
          let stepIndex: string;

          if (hasExplicitStepIndex) {
            openSyntheticKey = undefined;
            stepIndex = String(rawStepIndex).trim();
            key = `explicit:${stepIndex}`;
            const numericIndex = Number(stepIndex);
            if (Number.isFinite(numericIndex) && numericIndex >= 0) {
              syntheticSeq = Math.max(syntheticSeq, Math.floor(numericIndex));
            }
          } else if (openSyntheticKey) {
            key = openSyntheticKey;
            stepIndex = segmentsByKey.get(key)!.stepIndex;
          } else {
            syntheticSeq += 1;
            stepIndex = String(syntheticSeq);
            key = `auto:${stepIndex}`;
            openSyntheticKey = key;
          }

          let segment = segmentsByKey.get(key);
          if (!segment) {
            segment = {
              stepIndex,
              text: '',
              epoch: boundaryEpoch,
              narrativeEmitted: false,
            };
            segmentsByKey.set(key, segment);
            segments.push(segment);
          }

          appendSegmentText(segment, update);

          const state = String(update.state || '').toUpperCase();
          if (!hasExplicitStepIndex && (state === 'DONE' || state === 'COMPLETED')) {
            openSyntheticKey = undefined;
          }

          return { session };
        }

        if (normalizedStepType === 'planner_response') {
          return parsePlannerResponse(update, session);
        }

        if (
          normalizedStepType === 'user_input' ||
          normalizedStepType === 'error_message'
        ) {
          return { session };
        }

        openSyntheticKey = undefined;
        const narrative = flushPendingCommentary();
        boundaryEpoch += 1;

        if (normalizedStepType === 'system_message') {
          return {
            session,
            ...(narrative.length > 0 ? { narrative } : {}),
          };
        }

        return {
          session,
          ...(narrative.length > 0 ? { narrative } : {}),
          steps: [buildToolStep(update, stepType)],
        };
      }

      return session ? { session } : {};
    },
  };
}

export const antigravity: CliAdapter = {
  promptMode: 'arg',
  args,
  parse(record): StreamEvent {
    const session = extractSession(record);

    if (record.event === 'init') {
      return { session };
    }

    if (record.event === 'result' && record.result) {
      const res = record.result;
      const status = String(res.status || '').toUpperCase();
      if (status === 'ERROR' || status === 'FAILED' || res.error) {
        return { session, error: res.error || res.response || 'Antigravity turn failed' };
      }
      return { session, result: typeof res.response === 'string' ? res.response : '' };
    }

    if (record.event === 'step_update' && record.step_update) {
      const update = record.step_update;
      const stepType = String(update.step_type || '');
      const normalizedStepType = stepType.toLowerCase();
      if (normalizedStepType === 'planner_response') {
        return parsePlannerResponse(update, session);
      }
      if (
        !normalizedStepType ||
        normalizedStepType === 'user_input' ||
        normalizedStepType === 'error_message' ||
        normalizedStepType === 'system_message' ||
        normalizedStepType === 'agent_response'
      ) {
        return { session };
      }
      return {
        session,
        steps: [buildToolStep(update, stepType)],
      };
    }

    return session ? { session } : {};
  },
};

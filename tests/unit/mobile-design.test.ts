import { expect, test } from 'bun:test';
import { buzzMessageLayout, buzzTypography, getBuzzAccent } from '../../packages/design-tokens/src';

test('an unknown saved accent falls back to the neutral palette and explicit colors still apply', () => {
  for (const mode of ['light', 'dark'] as const) {
    expect(getBuzzAccent('retired-accent', mode)).toEqual(getBuzzAccent('neutral', mode));
    expect(getBuzzAccent('Chartreuse', mode)).not.toEqual(getBuzzAccent('neutral', mode));
  }
  expect(getBuzzAccent('neutral', 'light').fill).toBe('#18181B');
});

test('message metrics match the Impeccable mobile typography and layout tokens', () => {
  expect(buzzTypography.message).toMatchObject({ fontSize: 16, lineHeight: 23, letterSpacing: 0 });
  expect(buzzTypography.timestamp).toEqual({ fontSize: 12.5, lineHeight: 16, fontVariant: ['tabular-nums'] });
  expect(buzzMessageLayout).toEqual({
    avatar: 22,
    avatarGap: 8,
    insetX: 14,
    insetY: 11,
    widthFraction: 0.92,
    ownWidthFraction: 0.82,
  });
});

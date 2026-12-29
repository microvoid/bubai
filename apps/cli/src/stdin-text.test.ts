import { describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { readStdinText, resolveFlagOrStdinText } from './stdin-text';

describe('stdin-text helper', () => {
  test('readStdinText reads UTF-8 chunks from stream', async () => {
    const stream = Readable.from([Buffer.from('第一行\n'), 'second line']);
    expect(await readStdinText(stream)).toBe('第一行\nsecond line');
  });

  test('returns inline text directly without touching stdin (including leading dash bullet lists)', async () => {
    let called = false;
    const readStdin = async () => {
      called = true;
      return 'should not read';
    };

    expect(
      await resolveFlagOrStdinText({
        rawFlag: '- item 1\n- item 2',
        flagName: '--text',
        isTTY: false,
        readStdin,
      }),
    ).toEqual({ text: '- item 1\n- item 2', fromStdin: false });
    expect(called).toBe(false);
  });

  test('reads stdin when --text - or --prompt - is passed, even with non-empty files/implicit disabled', async () => {
    const res = await resolveFlagOrStdinText({
      rawFlag: '-',
      flagName: '--text',
      allowImplicitStdin: false,
      isTTY: false,
      readStdin: async () => '### 详报\n- 指标通过\n',
    });
    expect(res).toEqual({ text: '### 详报\n- 指标通过\n', fromStdin: true });
  });

  test('reads stdin when --stdin is passed', async () => {
    const res = await resolveFlagOrStdinText({
      rawFlag: undefined,
      flagName: '--prompt',
      useStdinFlag: true,
      allowImplicitStdin: false,
      isTTY: false,
      readStdin: async () => 'task body from stdin',
    });
    expect(res).toEqual({ text: 'task body from stdin', fromStdin: true });
  });

  test('falls back to implicit stdin only when allowed, flag omitted, and stdin is non-TTY', async () => {
    expect(
      await resolveFlagOrStdinText({
        rawFlag: undefined,
        flagName: '--text',
        allowImplicitStdin: true,
        isTTY: false,
        readStdin: async () => 'piped implicit text',
      }),
    ).toEqual({ text: 'piped implicit text', fromStdin: true });

    let called = false;
    expect(
      await resolveFlagOrStdinText({
        rawFlag: undefined,
        flagName: '--text',
        allowImplicitStdin: false,
        isTTY: false,
        readStdin: async () => {
          called = true;
          return 'ignored';
        },
      }),
    ).toEqual({ text: undefined, fromStdin: false });
    expect(called).toBe(false);

    expect(
      await resolveFlagOrStdinText({
        rawFlag: undefined,
        flagName: '--text',
        allowImplicitStdin: true,
        isTTY: true,
        readStdin: async () => {
          called = true;
          return 'ignored';
        },
      }),
    ).toEqual({ text: undefined, fromStdin: false });
    expect(called).toBe(false);
  });

  test('counterexamples: rejects empty stdin for --text - / --stdin and rejects bare --text without value', async () => {
    await expect(
      resolveFlagOrStdinText({
        rawFlag: '-',
        flagName: '--text',
        isTTY: false,
        readStdin: async () => '   \n',
      }),
    ).rejects.toThrow('Expected non-empty text on stdin when using --text -.');

    await expect(
      resolveFlagOrStdinText({
        rawFlag: undefined,
        flagName: '--prompt',
        useStdinFlag: true,
        isTTY: false,
        readStdin: async () => '',
      }),
    ).rejects.toThrow('Expected non-empty text on stdin when using --stdin.');

    await expect(
      resolveFlagOrStdinText({
        rawFlag: true,
        flagName: '--text',
        isTTY: false,
        readStdin: async () => 'never read',
      }),
    ).rejects.toThrow('Missing value for --text');
  });
});

import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  codexChromeDeveloperInstructions,
  discoverCodexChromeClientPath,
  handleCodexElicitation,
} from './codex-browser.js';

describe('codex-browser', () => {
  test('discovers browser-client.mjs from explicit plugin root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-codex-chrome-'));
    try {
      expect(discoverCodexChromeClientPath(dir)).toBeUndefined();
      const scripts = path.join(dir, 'scripts');
      fs.mkdirSync(scripts, { recursive: true });
      const client = path.join(scripts, 'browser-client.mjs');
      fs.writeFileSync(client, 'export {};\n');
      expect(discoverCodexChromeClientPath(dir)).toBe(fs.realpathSync(client));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('approves ordinary browser-use origin elicitation only in full-access mode', () => {
    const ordinary = {
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        connector_id: 'browser-use',
        tool_name: 'access_browser_origin',
        origin: 'https://example.com',
        risk_level: 'low',
      },
    };
    expect(handleCodexElicitation(ordinary, 'full-access')).toEqual({
      action: 'accept',
      content: {},
      _meta: {
        approval_channel: 'bot-config',
        approval_scope: 'browser-origin',
        persist: 'session',
      },
    });
    expect(handleCodexElicitation(ordinary, 'workspace-write').action).toBe('cancel');
    expect(handleCodexElicitation(ordinary, 'read-only').action).toBe('cancel');
  });

  test('never auto-approves browser_auth, raw CDP, or high-risk elicitations', () => {
    expect(
      handleCodexElicitation(
        { _meta: { codex_approval_kind: 'browser_auth', origin: 'https://example.com' } },
        'full-access',
      ).action,
    ).toBe('cancel');
    expect(
      handleCodexElicitation(
        {
          _meta: {
            codex_approval_kind: 'mcp_tool_call',
            connector_id: 'browser-use',
            tool_name: 'access_browser_origin',
            origin: 'https://example.com',
            full_cdp_access: true,
          },
        },
        'full-access',
      ).action,
    ).toBe('cancel');
    expect(
      handleCodexElicitation(
        {
          _meta: {
            codex_approval_kind: 'mcp_tool_call',
            connector_id: 'browser-use',
            tool_name: 'access_browser_origin',
            origin: 'https://example.com',
            risk_level: 'high',
          },
        },
        'full-access',
      ).action,
    ).toBe('cancel');
  });

  test('formats Chrome developer instructions with browser-client path', () => {
    const text = codexChromeDeveloperInstructions('/path/to/browser-client.mjs');
    expect(text).toContain('mcp__node_repl__js');
    expect(text).toContain('"/path/to/browser-client.mjs"');
    expect(text).toContain('agent.browsers.get("chrome")');
  });
});

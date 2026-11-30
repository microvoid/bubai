import { expect, test } from 'bun:test';
import { directInstructions } from './provider.js';

test('token-only Direct applies reimported roles and explicit clears over stale server metadata', () => {
  const profile = { systemPrompt: 'new role', skills: ['code-review'] };
  const prompt = directInstructions(profile, 'old server role', true);
  expect(prompt).toContain('new role');
  expect(prompt).toContain('code-review');
  expect(prompt).not.toContain('old server role');
  expect(directInstructions({ systemPrompt: '' }, 'old server role', true)).toBe('');
  expect(directInstructions(undefined, 'server role', true)).toBe('server role');
});

test('provisioned Direct honors role edits and clears from the agent page', () => {
  expect(directInstructions({ systemPrompt: 'imported role' }, 'edited role', false)).toBe('edited role');
  expect(directInstructions({ systemPrompt: 'imported role' }, undefined, false)).toBe('');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./lint-ui-primitives.mjs', import.meta.url));

function lint(t, filename, source) {
  const dir = mkdtempSync(join(tmpdir(), 'ui-primitives-lint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, filename);
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [cli, file], { encoding: 'utf8' });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

function assertRejected(result, filename) {
  assert.equal(result.status, 1, result.output);
  const escaped = filename.replaceAll('.', '\\.');
  assert.match(result.output, new RegExp(escaped + ':[1-9]\\d*:\\d+ \\[ui-primitives\\]'), result.output);
}

test('rejects raw <select>, <textarea>, and raw checkbox/search/range <input>', (t) => {
  for (const snippet of [
    '<select><option value="a">A</option></select>',
    '<textarea value="x" />',
    '<input type="checkbox" />',
    '<input type="search" />',
    '<input type="range" min={0} max={10} />',
  ]) {
    const result = lint(t, 'Sample.tsx', `export function Sample() { return ${snippet}; }`);
    assertRejected(result, 'Sample.tsx');
  }
});

test('allows design-system components and browser-required file inputs', (t) => {
  const result = lint(t, 'Clean.tsx', `
    import { Select } from '../../design-system/ui/Select';
    import { Textarea } from '../../design-system/ui/Textarea';
    import { Checkbox } from '../../design-system/ui/Checkbox';
    import { SearchField } from '../../design-system/ui/SearchField';
    import { Slider } from '../../design-system/ui/Slider';
    export function Clean() {
      return <>
        <Select label="Role" value="member" groups={[]} onValueChange={() => {}} />
        <Textarea value="" />
        <Checkbox label="Share" checked={false} onCheckedChange={() => {}} />
        <SearchField value="" onValueChange={() => {}} />
        <Slider value={1} onValueChange={() => {}} />
        <input type="file" hidden />
      </>;
    }
  `);
  assert.equal(result.status, 0, result.output);
});

test('supports explicit ui-primitive-allow escape hatch comment', (t) => {
  const result = lint(t, 'Allowed.tsx', `
    export function Allowed() {
      return (
        <div>
          {/* ui-primitive-allow: native picker required by mobile host */}
          <select><option value="a">A</option></select>
        </div>
      );
    }
  `);
  assert.equal(result.status, 0, result.output);
});

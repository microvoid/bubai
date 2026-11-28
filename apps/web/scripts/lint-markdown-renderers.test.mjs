import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./lint-markdown-renderers.mjs', import.meta.url));

function lint(t, filename, source) {
  const dir = mkdtempSync(join(tmpdir(), 'markdown-renderer-lint-'));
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
  assert.match(result.output, new RegExp(escaped + ':[1-9]\\d*:\\d+ \\[markdown-stable-renderers\\]'), result.output);
}

test('reports the inline table renderer from the message scroll regression', (t) => {
  const result = lint(t, 'Message.tsx', `
    import Markdown from 'react-markdown';
    export function Message({ body }) {
      return <Markdown components={{
        table({ children, ...props }) { return <table {...props}>{children}</table>; }
      }}>{body}</Markdown>;
    }
  `);
  assertRejected(result, 'Message.tsx');
});

test('also reports a code renderer in another view using an import alias', (t) => {
  const result = lint(t, 'Notebook.tsx', `
    import Article from 'react-markdown';
    export function Notebook({ source }) {
      return <Article components={{ code: props => <code {...props} /> }}>{source}</Article>;
    }
  `);
  assertRejected(result, 'Notebook.tsx');
});

test('follows a components map declared inside the rendering function', (t) => {
  const result = lint(t, 'Preview.tsx', `
    import Markdown from 'react-markdown';
    export function Preview({ body }) {
      const renderers = { p: props => <p {...props} /> };
      return <Markdown components={renderers}>{body}</Markdown>;
    }
  `);
  assertRejected(result, 'Preview.tsx');
});

test('accepts stable renderer identities and callbacks on unrelated JSX components', (t) => {
  const result = lint(t, 'Reader.tsx', `
    import Markdown from 'react-markdown';
    import { OtherEditor } from './editor';
    function Code(props) { return <code {...props} />; }
    const renderers = { code: Code, table(props) { return <table {...props} />; } };
    export function Reader({ body }) {
      return <>
        <Markdown components={renderers}>{body}</Markdown>
        <Markdown components={{ code: Code }}>{body}</Markdown>
        <OtherEditor components={{ code: props => <code {...props} /> }} />
        <button onClick={() => console.log('open')}>Open</button>
      </>;
    }
  `);
  assert.equal(result.status, 0, result.output);
});

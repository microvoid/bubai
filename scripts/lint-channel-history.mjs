// Navigation must not discard history or mark a whole channel read as a side
// effect. Check callback bodies too: both regressions previously lived in an
// activeChannelId effect, including inside the promise returned by fetch().
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const src = fileURLToPath(new URL('../apps/web/src/', import.meta.url));
const selectedChannel = /^(?:activeChannelId|activeChannel\.id|activeChannel\?\.id|channelId)$/;

function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, child => visit(child, fn));
}

function lint(source, filename) {
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  visit(ast, node => {
    if (!ts.isCallExpression(node)) return;
    const name = node.expression.getText(ast);
    if (!['useEffect', 'useLayoutEffect', 'React.useEffect', 'React.useLayoutEffect'].includes(name)) return;
    const [callback, deps] = node.arguments;
    if (!callback || !deps || !ts.isArrayLiteralExpression(deps)) return;
    if (!deps.elements.some(dep => selectedChannel.test(dep.getText(ast)))) return;
    visit(callback, child => {
      if (!ts.isCallExpression(child)) return;
      const name = child.expression.getText(ast);
      const [data] = child.arguments;
      let reason;
      if (name === 'setMessages' && data && ts.isArrayLiteralExpression(data) && !data.elements.length) {
        reason = 'Select the channel’s cached history instead of clearing the messages during navigation.';
      }
      if (name === 'markChannelRead') {
        reason = 'Mark only observed visible messages, or let the user explicitly mark the whole channel read.';
      }
      if (reason) {
        const { line } = ast.getLineAndCharacterOfPosition(child.getStart(ast));
        console.error(filename + ':' + (line + 1) + ' ' + reason);
        process.exitCode = 1;
      }
    });
  });
}

function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) scan(path);
    else if (/\.tsx?$/.test(path)) lint(readFileSync(path, 'utf8'), path);
  }
}
const paths = process.argv.slice(2);
if (paths.length) {
  for (const file of paths) lint(readFileSync(file, 'utf8'), file);
} else {
  scan(src);
}

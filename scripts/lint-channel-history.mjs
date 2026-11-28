// Navigation must not discard history or mark a whole channel read as a side
// effect. Check callback bodies too: both regressions previously lived in an
// activeChannelId effect, including inside the promise returned by fetch().
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const src = fileURLToPath(new URL('../apps/web/src/', import.meta.url));
const selectedChannel = /^(?:activeChannelId|activeChannel\.id|activeChannel\?\.id|channelId)$/;

function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, child => visit(child, fn));
}

const storage = join(src, 'features/messages/channel-history-storage.ts');
const readReceipt = /^(?:markChannelRead|markThreadRead|markVisibleMessagesRead|acknowledgeVisibleMessages)$/;

function isRestoreFunction(node) {
  if (!ts.isFunctionLike(node)) return false;
  const name = node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined);
  return name && /(?:hydrate|restore|loadCached)/i.test(name.getText());
}

function lint(source, filename) {
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const inHistoryModule = ['channel-history-storage.ts', 'channel-history.ts'].includes(basename(filename));
  const report = (node, message) => {
    const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
    console.error(filename + ':' + (line + 1) + ' ' + message);
    process.exitCode = 1;
  };
  visit(ast, node => {
    if (resolve(filename) !== storage && ts.isIdentifier(node) && node.text === 'indexedDB') {
      const reference = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
      const member = reference.parent;
      const call = member.parent;
      // A statically named database for another feature does not contain channel history.
      const database = ts.isPropertyAccessExpression(member) && ts.isCallExpression(call) ? call.arguments[0] : undefined;
      if (!database || !ts.isStringLiteralLike(database) || database.text === 'bubai-channel-history') {
        report(node, 'Access persisted channel history through channel-history-storage.ts.');
      }
    }
    const isReadCall = ts.isCallExpression(node) && readReceipt.test(
      ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(ast));
    const isReadEndpoint = (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /\/read(?:-visible)?(?:$|[?#])/.test(node.text);
    if ((isReadCall || isReadEndpoint) && (inHistoryModule || ts.findAncestor(node, isRestoreFunction))) {
      report(node, 'Restoring history must not acknowledge messages. Acknowledge them from viewport observation.');
    }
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
      if (reason) report(child, reason);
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

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function* jsxFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* jsxFiles(path);
    else if (/\.[jt]sx$/.test(path)) yield path;
  }
}

const webSrc = fileURLToPath(new URL('../src/', import.meta.url));
const paths = process.argv.length > 2 ? process.argv.slice(2).map(path => resolve(path)) : [...jsxFiles(webSrc)];
// Bind local references and imports without loading the web application's dependency graph.
const program = ts.createProgram(paths, { allowJs: true, jsx: ts.JsxEmit.Preserve, noResolve: true, noLib: true, types: [] });
const checker = program.getTypeChecker();

function declaration(identifier) {
  const symbol = ts.isShorthandPropertyAssignment(identifier.parent)
    ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
    : checker.getSymbolAtLocation(identifier);
  return symbol?.declarations?.[0];
}

// Follow simple const aliases. Factories and hook return values have unknown lifetimes.
function definition(node, seen = new Set()) {
  while (node && !seen.has(node)) {
    seen.add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
        ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
      node = node.expression;
    } else if (ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const) {
        node = decl.initializer;
      } else {
        return decl;
      }
    } else {
      return node;
    }
  }
}

const markdownExports = new Set(['default', 'MarkdownAsync', 'MarkdownHooks']);

function isMarkdownTag(tag) {
  let decl = definition(tag);
  if (!decl) return false;
  if (ts.isPropertyAccessExpression(decl)) {
    if (!markdownExports.has(decl.name.text)) return false;
    decl = definition(decl.expression);
    if (!decl || !ts.isNamespaceImport(decl)) return false;
  } else if (!ts.isImportClause(decl) &&
      !(ts.isImportSpecifier(decl) && markdownExports.has((decl.propertyName ?? decl.name).text))) {
    return false;
  }
  const statement = ts.findAncestor(decl, ts.isImportDeclaration);
  return statement?.moduleSpecifier.text === 'react-markdown' && !statement.importClause?.isTypeOnly && !decl.isTypeOnly;
}

function executionScope(node) {
  return ts.findAncestor(node.parent, ts.isFunctionLike);
}

function checkTag(tag, source) {
  if (!isMarkdownTag(tag.tagName)) return;
  const scope = executionScope(tag);
  if (!scope) return;
  // A later JSX spread could supply a different components prop.
  const attr = [...tag.attributes.properties].reverse().find(prop =>
    ts.isJsxSpreadAttribute(prop) || prop.name.getText(source) === 'components');
  if (!attr || ts.isJsxSpreadAttribute(attr) || !attr.initializer || !ts.isJsxExpression(attr.initializer)) return;
  const map = definition(attr.initializer.expression);
  if (!map || !ts.isObjectLiteralExpression(map)) return;

  const keys = new Set();
  for (const prop of [...map.properties].reverse()) {
    // A spread or computed key could replace any earlier renderer.
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) break;
    const key = prop.name.text;
    if (keys.has(key)) continue;
    keys.add(key);
    let renderer;
    if (ts.isMethodDeclaration(prop)) renderer = prop;
    else if (ts.isPropertyAssignment(prop)) renderer = definition(prop.initializer);
    else if (ts.isShorthandPropertyAssignment(prop)) renderer = definition(prop.name);
    if (!renderer || !ts.isFunctionLike(renderer) || executionScope(renderer) !== scope) continue;

    const { line, character } = source.getLineAndCharacterOfPosition(prop.getStart(source));
    console.error(`${source.fileName}:${line + 1}:${character + 1} [markdown-stable-renderers] ` +
      `The "${key}" react-markdown renderer is recreated on render and can remount its content. ` +
      'Use a stable component reference, such as a module-level renderer.');
    process.exitCode = 1;
  }
}

for (const path of paths) {
  const source = program.getSourceFile(path);
  if (!source) throw new Error(`Unable to read JSX source: ${path}`);
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) checkTag(node, source);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

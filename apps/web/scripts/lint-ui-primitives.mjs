import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const webSrc = fileURLToPath(new URL('../src/', import.meta.url));
const designSystemDir = resolve(webSrc, 'design-system');

const DISALLOWED_INPUT_TYPES = new Map([
  ['checkbox', 'design-system/ui/Checkbox or design-system/ui/Switch'],
  ['search', 'design-system/ui/SearchField'],
  ['range', 'design-system/ui/Slider'],
]);

const DISALLOWED_TAGS = new Map([
  ['select', 'design-system/ui/Select'],
  ['textarea', 'design-system/ui/Textarea'],
]);

function* jsxFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (resolve(path) === designSystemDir) continue;
      yield* jsxFiles(path);
    } else if (/\.[jt]sx$/.test(path)) {
      yield path;
    }
  }
}

function defaultTargets() {
  const targets = [];
  const featuresDir = join(webSrc, 'features');
  if (existsSync(featuresDir)) targets.push(...jsxFiles(featuresDir));
  const appFile = join(webSrc, 'App.tsx');
  if (existsSync(appFile)) targets.push(appFile);
  return targets;
}

const paths =
  process.argv.length > 2
    ? process.argv.slice(2).map((path) => resolve(path))
    : defaultTargets();

const program = ts.createProgram(paths, {
  allowJs: true,
  jsx: ts.JsxEmit.Preserve,
  noResolve: true,
  noLib: true,
  types: [],
});

function hasAllowComment(source, node) {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  const lines = source.text.split('\n');
  const current = lines[line] ?? '';
  const previous = line > 0 ? (lines[line - 1] ?? '') : '';
  return /ui-primitive-allow:/i.test(current) || /ui-primitive-allow:/i.test(previous);
}

function readStaticStringAttr(node, name) {
  for (const prop of node.attributes.properties) {
    if (!ts.isJsxAttribute(prop)) continue;
    if (prop.name.text !== name) continue;
    if (!prop.initializer) return null;
    if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
    if (
      ts.isJsxExpression(prop.initializer) &&
      prop.initializer.expression &&
      (ts.isStringLiteral(prop.initializer.expression) ||
        ts.isNoSubstitutionTemplateLiteral(prop.initializer.expression))
    ) {
      return prop.initializer.expression.text;
    }
  }
  return null;
}

function report(source, node, tagLabel, replacement) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  console.error(
    `${source.fileName}:${line + 1}:${character + 1} [ui-primitives] ` +
      `Avoid raw <${tagLabel}> outside design-system/. Use ${replacement} instead ` +
      '(or add a "// ui-primitive-allow: <reason>" comment when strictly required).',
  );
  process.exitCode = 1;
}

function checkTag(node, source) {
  if (!ts.isIdentifier(node.tagName)) return;
  const tagName = node.tagName.text;
  if (DISALLOWED_TAGS.has(tagName)) {
    if (hasAllowComment(source, node)) return;
    report(source, node, tagName, DISALLOWED_TAGS.get(tagName));
    return;
  }
  if (tagName === 'input') {
    const inputType = readStaticStringAttr(node, 'type')?.toLowerCase();
    if (inputType && DISALLOWED_INPUT_TYPES.has(inputType)) {
      if (hasAllowComment(source, node)) return;
      report(source, node, `input type="${inputType}"`, DISALLOWED_INPUT_TYPES.get(inputType));
    }
  }
}

for (const path of paths) {
  const rel = relative(designSystemDir, path);
  if (rel && !rel.startsWith('..') && !rel.startsWith('/')) continue;
  const source = program.getSourceFile(path);
  if (!source) throw new Error(`Unable to read JSX source: ${path}`);
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      checkTag(node, source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

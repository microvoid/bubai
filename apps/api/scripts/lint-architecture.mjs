import fs from 'node:fs';
import path from 'node:path';

const SRC_ROOT = path.resolve(import.meta.dirname, '../src');

const ALLOWED_ROOT_FILES = new Set(['main.ts', 'app.module.ts']);

const ALLOWED_MODULE_SUFFIXES = [
  '.module.ts',
  '.controller.ts',
  '.service.ts',
  '.policy.ts',
  '.mapper.ts',
  '.guard.ts',
  '.interceptor.ts',
  '.filter.ts',
  '.pipe.ts',
  '.listener.ts',
  '.scheduler.ts',
  '.gateway.ts',
  '.adapter.ts',
  '.storage.ts',
  '.repository.ts',
  '.dto.ts',
  '.exception.ts',
  '.interface.ts',
  '.test.ts',
  '.spec.ts',
];

const INJECTABLE_REQUIRED_SUFFIXES = [
  '.service.ts',
  '.policy.ts',
  '.mapper.ts',
  '.guard.ts',
  '.listener.ts',
  '.scheduler.ts',
  '.adapter.ts',
  '.storage.ts',
  '.repository.ts',
];

const errors = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath);
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    const rel = path.relative(SRC_ROOT, fullPath);
    const parts = rel.split(path.sep);

    if (parts.length === 1 && !ALLOWED_ROOT_FILES.has(entry.name)) {
      errors.push(`src/ 根目录禁止放置业务文件: ${rel}（仅允许 main.ts、app.module.ts）`);
    }

    if (parts[0] === 'modules') {
      const ok = ALLOWED_MODULE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix));
      if (!ok) {
        errors.push(`modules/ 下文件命名不符合角色后缀白名单: ${rel}`);
      }
    }

    if (INJECTABLE_REQUIRED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
      const content = fs.readFileSync(fullPath, 'utf8');
      if (!content.includes('@Injectable(') && !content.includes('@Injectable()')) {
        errors.push(`Class-First 铁律: ${rel} 必须包含 @Injectable() 类声明`);
      }
    }
  }
}

if (fs.existsSync(SRC_ROOT)) {
  walk(SRC_ROOT);
}

if (errors.length > 0) {
  console.error('[lint-architecture] 架构规范校验失败:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log('[lint-architecture] OK');

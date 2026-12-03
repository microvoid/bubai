import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: [
      'src/**/*.test.ts',
      'src/**/*.spec.ts',
      'src/common/decorators/**',
      'src/openapi/export-openapi.ts',
    ],
    rules: {
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@nestjs/common',
              importNames: ['forwardRef'],
              message: '禁止使用 forwardRef，请通过 EventEmitter2 领域事件解耦模块依赖。',
            },
            {
              name: 'bun',
              message: '禁止引入 bun 运行时模块，请使用标准 Node.js 22 API。',
            },
            {
              name: 'bun:test',
              message: '禁止使用 bun:test，请使用 Vitest。',
            },
            {
              name: 'drizzle-orm',
              message: '已全面迁移至 Prisma 7，禁止引入 drizzle-orm。',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Program > ExportNamedDeclaration > FunctionDeclaration',
          message: 'Class-First 铁律：禁止导出顶层过程式业务函数，请封装为 @Injectable() Class。',
        },
        {
          selector:
            'Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator[init.type="ArrowFunctionExpression"]',
          message: 'Class-First 铁律：禁止导出顶层过程式箭头函数，请封装为 @Injectable() Class。',
        },
        {
          selector:
            'Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator[init.type="FunctionExpression"]',
          message: 'Class-First 铁律：禁止导出顶层过程式函数表达式，请封装为 @Injectable() Class。',
        },
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/config/**', 'src/**/*.test.ts', 'src/**/*.spec.ts', 'src/openapi/export-openapi.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message: '禁止在业务代码中直接读取 process.env，请注入 AppConfigService。',
        },
      ],
    },
  },
  {
    files: ['src/**/*.controller.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@buzz-botmux/db',
              message: 'Controller 必须保持薄层，禁止直接导入 @buzz-botmux/db 执行查询。',
            },
            {
              name: '@prisma/client',
              message: 'Controller 必须保持薄层，禁止直接导入 @prisma/client。',
            },
            {
              name: '@nestjs/common',
              importNames: ['forwardRef'],
              message: '禁止使用 forwardRef。',
            },
          ],
        },
      ],
    },
  },
);

import ts from 'typescript';
import { defineConfig } from 'vitest/config';

const tsDecoratorMetadataPlugin = {
  name: 'ts-emit-decorator-metadata',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    if (!id.endsWith('.ts') || id.includes('node_modules') || !code.includes('@')) {
      return null;
    }
    const result = ts.transpileModule(code, {
      fileName: id,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        sourceMap: true,
        inlineSources: true,
      },
    });
    return {
      code: result.outputText,
      map: result.sourceMapText ? JSON.parse(result.sourceMapText) : null,
    };
  },
};

export default defineConfig({
  plugins: [tsDecoratorMetadataPlugin],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    testTimeout: 30_000,
  },
});

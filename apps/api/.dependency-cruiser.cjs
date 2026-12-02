/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: '禁止模块或文件间出现循环依赖，请通过 EventEmitter2 领域事件解耦。',
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: 'common-no-feature-deps',
      severity: 'error',
      comment: 'src/common 不得反向依赖 src/modules 业务模块。',
      from: { path: '^src/common/' },
      to: { path: '^src/modules/' },
    },
    {
      name: 'no-bun-imports',
      severity: 'error',
      comment: '禁止引入任何 bun 或 bun:* 模块。',
      from: {},
      to: { path: '^bun($|:)' },
    },
  ],
  options: {
    tsPreCompilationDeps: false,
    doNotFollow: {
      path: 'node_modules',
    },
    tsConfig: {
      fileName: 'tsconfig.json',
    },
  },
};

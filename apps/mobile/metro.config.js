const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// Native modules and the React Native renderer must share the app's React instance,
// including when a workspace dependency has a different peer resolution.
const resolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, name, platform) => {
  const from = name === 'react' || name.startsWith('react/')
    ? { ...context, originModulePath: path.join(projectRoot, 'package.json') }
    : context;
  return (resolveRequest ?? context.resolveRequest)(from, name, platform);
};

module.exports = config;

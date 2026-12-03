// Expo configures Metro for pnpm workspaces (watch folders and node_modules lookups). On top of
// that, React and React Native always resolve from this app, so @hark/core's hooks share its React.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const SINGLETONS = new Set(["react", "react-native"]);
const upstream = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const root = moduleName.split("/")[0];
  const resolve = upstream ?? context.resolveRequest;
  if (SINGLETONS.has(root) && !context.originModulePath.startsWith(__dirname + path.sep)) {
    return resolve(
      { ...context, originModulePath: path.join(__dirname, "index.ts") },
      moduleName,
      platform,
    );
  }
  return resolve(context, moduleName, platform);
};

module.exports = config;

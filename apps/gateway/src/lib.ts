/** The gateway as a library: what the desktop app runs in its main process. */
export { type AppOptions, createApp, createStaticApp, type Env, mountWeb } from "./server.ts";
export {
  cliContext,
  type HarkContext,
  ListenFailure,
  type ListenStatus,
  parseListen,
  type RunningGateway,
  runDoctor,
  type StartOptions,
  startGateway,
} from "./service.ts";
export { Gateway, GatewayError, type GatewayErrorCode, type GatewayOptions } from "./gateway.ts";
export {
  type Config,
  ConfigSchema,
  CredentialStore,
  harkHome,
  loadConfig,
  VERSION,
  writeFileAtomic,
} from "./state.ts";
export { log, setSink } from "./log.ts";
export { createPairingCode, formatCode, redeemPairingCode, revokeDevice } from "./devices.ts";

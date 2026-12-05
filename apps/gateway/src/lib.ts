/** The gateway as a library: what the desktop app runs in its main process. */
export { type AppOptions, createApp, createStaticApp, type Env, mountWeb } from "./server.ts";
export {
  cliContext,
  type HarkContext,
  ListenFailure,
  type ListenStatus,
  locate,
  parseListen,
  type RunningGateway,
  runDoctor,
  signIn,
  type StartOptions,
  startGateway,
} from "./service.ts";
export {
  Gateway,
  GatewayError,
  type GatewayErrorCode,
  type GatewayOptions,
  LOCAL_DEVICE,
} from "./gateway.ts";
export {
  type Config,
  ConfigSchema,
  configPath,
  CredentialStore,
  GatewayBlockedError,
  harkHome,
  InvalidFileError,
  loadConfig,
  type LockInfo,
  pidAlive,
  readLock,
  type Sealer,
  VERSION,
  writeFileAtomic,
} from "./state.ts";
export { log, setSink } from "./log.ts";
export { createPairingCode, formatCode, redeemPairingCode, revokeDevice } from "./devices.ts";
export { defaultRun, type Run, selectTarget, type T3Cli, type T3Target } from "./t3-locate.ts";

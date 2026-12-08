export {
  connectToDaemon,
  type DaemonClient,
  type DaemonClientOptions,
} from "./client.js";
export {
  buildRandomEndpoint,
  computeClientMac,
  computeServerMac,
  DAEMON_DIR_NAME,
  DAEMON_ENDPOINT_FILE,
  DAEMON_LOCK_DB_NAME,
  daemonDirPath,
  endpointFilePath,
  isValidEndpointForStore,
  readHardenedEndpoint,
  storeHash16,
  timingSafeHexEqual,
  writeHardenedEndpoint,
  type DaemonEndpoint,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
} from "./protocol.js";
export {
  startDaemonServer,
  type DaemonServerOptions,
  type DaemonSessionInfo,
  type RunningDaemon,
} from "./server.js";
export { runStoreDaemon } from "./host.js";

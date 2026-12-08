export { deploymentCloud } from "./deployment-cloud.js";

export type { DeploymentTarget } from "./deployment-cloud.js";

export {
  bootstrapInstance,
  checkPlatformCompatibility,
  installInstance,
  serveDeploymentRequest,
} from "./deployment-http.js";

export { PlatformRelease } from "@scwrap/deploy/protocol";

export { DeploymentError, deploymentService } from "./deployment-service.js";

export type {
  DeploymentArtifacts,
  DeploymentCloud,
  DeploymentService,
  DeploymentStateStore,
  DeploymentStore,
} from "./deployment-service.js";

import { defineFunction } from "@aws-amplify/backend";

// POST /edge/v1/network/scan (auth: Bearer device_token): the devops edge's
// LAN scan of its home (darkfactory ADR 0032). IAM + env in backend.ts.
export const edgeNetwork = defineFunction({
  name: "edgeNetwork",
  entry: "./handler.ts",
  timeoutSeconds: 15,
  memoryMB: 256,
  resourceGroupName: "edge",
});

import { defineFunction } from "@aws-amplify/backend";

/**
 * The phone's side of recording a home's as-is (darkfactory ADR 0029), behind
 * a Function URL: a capture link's token is the only credential. It may read
 * the home's live rooms and devices, fill the link's draft and put its photos
 * in the home's vault; it changes no configuration. IAM + env in backend.ts.
 */
export const capture = defineFunction({
  name: "capture",
  entry: "./handler.ts",
  timeoutSeconds: 20,
  memoryMB: 512,
  resourceGroupName: "data",
});

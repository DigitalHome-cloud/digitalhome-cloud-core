import { defineFunction } from "@aws-amplify/backend";

// Proposals of new T-Box terms (AppSync resolver, darkfactory ADR 0026):
// checked and kept under ontology/proposals/ in the storage bucket, never
// written into the T-Box. IAM + env in backend.ts.
export const terms = defineFunction({
  name: "terms",
  entry: "./handler.ts",
  timeoutSeconds: 30,
  memoryMB: 512,
  resourceGroupName: "data",
});

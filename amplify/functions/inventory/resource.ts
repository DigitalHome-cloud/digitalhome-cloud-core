import { defineFunction } from "@aws-amplify/backend";

// A home's inventory for the Portal (AppSync): equipment, places down to the
// twin's rooms, labels, the scanner's steps (darkfactory ADR 0021). The rules
// and the store are @dlab5/inventory, shared with Maker-5. IAM + env in backend.ts.
export const inventory = defineFunction({
  name: "inventory",
  entry: "./handler.ts",
  timeoutSeconds: 30,
  memoryMB: 512,
  resourceGroupName: "data",
});

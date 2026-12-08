import { defineFunction } from "@aws-amplify/backend";

// A person's labels (darkfactory ADR 0024, copied from Maker-5's): the one
// print queue, label folders and designed labels. Table, IAM and env in backend.ts.
export const labels = defineFunction({
  name: "labels",
  entry: "./handler.ts",
  timeoutSeconds: 30,
  memoryMB: 512,
  resourceGroupName: "data",
});

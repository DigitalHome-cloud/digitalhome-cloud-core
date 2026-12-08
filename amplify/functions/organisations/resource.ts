import { defineFunction } from "@aws-amplify/backend";

// Organisations (darkfactory ADR 0021, amended): the rec:Organization that owns
// homes and keeps their one catalogue — its members, its homes. IAM + env in
// backend.ts; the tables live in the data stack beside the inventory's.
export const organisations = defineFunction({
  name: "organisations",
  entry: "./handler.ts",
  timeoutSeconds: 20,
  memoryMB: 256,
  resourceGroupName: "data",
});

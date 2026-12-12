import { defineFunction } from "@aws-amplify/backend";

/**
 * The MCP server claude.ai connects to (darkfactory ADR 0022), behind a
 * Function URL, built as Maker-5's and OntoVibeShift's are.
 *
 * In its own stack ("mcp"): it, its URL, the resource server named after the
 * URL and claude.ai's app client all sit there and reference the auth and
 * data stacks one way, so no CloudFormation cycle can close.
 */
export const mcp = defineFunction({
  name: "mcp",
  entry: "./handler.ts",
  // a tool reads a home's graph (a few MB at most) and parses it
  timeoutSeconds: 30,
  memoryMB: 1024,
  resourceGroupName: "mcp",
});

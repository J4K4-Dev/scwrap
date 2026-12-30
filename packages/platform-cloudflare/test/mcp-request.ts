import type { Schema } from "effect";

const version = "2026-07-28";

export const mcpRequest = (
  token: string,
  method: string,
  params: { readonly arguments?: Schema.Json; readonly name?: string }
) =>
  new Request("https://instance.test/mcp", {
    body: JSON.stringify({
      id: 42,
      jsonrpc: "2.0",
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/protocolVersion": version,
        },
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-name": params.name ?? "",
      "mcp-protocol-version": version,
    },
    method: "POST",
  });

export const mcpData = (text: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice(6) ?? text;

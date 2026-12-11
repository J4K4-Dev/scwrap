import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect } from "effect";
import { vi } from "vitest";

import { accessTokens } from "../src/bearer.js";
import { serveControllerMcp } from "../src/controller-mcp.js";
import type { McpRoute } from "../src/controller-mcp.js";

const call = Effect.fnUntraced(function* call(answer: Response) {
  const release = vi.fn<McpRoute["release"]>().mockResolvedValue(answer);
  const version = "2026-07-28";

  const request = new Request("https://instance.test/mcp", {
    body: JSON.stringify({
      id: 42,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/protocolVersion": version,
        },
        arguments: {},
        name: "list_scrapers",
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: "Bearer test",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": "list_scrapers",
      "mcp-protocol-version": version,
    },
    method: "POST",
  });

  const response = yield* serveControllerMcp(
    {
      builder: vi.fn(),
      builds: { list: vi.fn(), record: vi.fn() },
      controller: vi.fn(),
      deployers: accessTokens(yield* digest("test")),
      identify: vi.fn(),
      release,
      sources: { get: vi.fn(), put: vi.fn() },
      toolchain: "test",
    },
    request
  );

  const text = yield* Effect.tryPromise(response.text.bind(response));
  expect(release).toHaveBeenCalledTimes(1);

  return text;
}, Effect.provide(NodeCrypto.layer));

it.effect(
  "takes the matching multiline SSE answer after notifications and unrelated replies",
  () =>
    Effect.gen(function* matchingAnswer() {
      const response = new Response(
        [
          ": heartbeat",
          'data: {"jsonrpc":"2.0","method":"notifications/progress"}',
          "",
          'data: {"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"wrong"}}',
          "",
          "event: message",
          'data:{"jsonrpc":"2.0","id":1,',
          'data: "result":{"content":[{"type":"text","text":"matched"}]}}',
          "",
          "",
        ].join("\r\n"),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } }
      );

      expect(yield* call(response)).toContain("matched");
    })
);

it.effect(
  "preserves plain JSON invalid params errors and rejects unrelated results",
  () =>
    Effect.gen(function* jsonAnswers() {
      expect(
        yield* call(
          Response.json({
            error: { code: -32_602, message: "missing argument" },
            id: 1,
            jsonrpc: "2.0",
          })
        )
      ).toContain("missing argument");
      expect(
        yield* call(
          Response.json({ id: 2, jsonrpc: "2.0", result: { content: [] } })
        )
      ).toContain("The release Worker did not answer");
    })
);

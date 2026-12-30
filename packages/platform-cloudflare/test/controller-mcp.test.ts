import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect } from "effect";
import { vi } from "vitest";

import { accessTokens } from "../src/bearer.js";
import { serveControllerMcp } from "../src/controller-mcp.js";
import type { McpRoute } from "../src/controller-mcp.js";
import { mcpRequest } from "./mcp-request.js";

const call = Effect.fnUntraced(function* call(answer: Response) {
  const release = vi.fn<McpRoute["release"]>().mockResolvedValue(answer);

  const response = yield* serveControllerMcp(
    {
      controller: vi.fn(),
      deployers: accessTokens(yield* digest("test")),
      release,
    },
    mcpRequest("test", "tools/call", { arguments: {}, name: "list_scrapers" })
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

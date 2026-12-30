// @effect-diagnostics asyncFunction:off -- The relay is a dependency-free Node HTTP server inside the proxy Container; Node's Promise APIs are its boundary.
// @effect-diagnostics nodeBuiltinImport:off -- The relay runs in Node inside the proxy Container, never in a Worker.
import { once } from "node:events";
import {
  IncomingMessage,
  createServer,
  request as httpRequest,
} from "node:http";
import type {
  ClientRequest,
  OutgoingHttpHeaders,
  RequestOptions,
  ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { Socket } from "node:net";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { connect as tlsConnect } from "node:tls";
import type { ConnectionOptions } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { relayHeader } from "./relay-protocol.js";

const hopByHop = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const headersFetchClientsAdd: OutgoingHttpHeaders = {
  "accept-encoding": "gzip, deflate",
  "sec-fetch-mode": "cors",
};

const timeoutMillis = 120_000;

const headerOf = (incoming: IncomingMessage, name: string) =>
  incoming.headersDistinct[name]?.[0];

const forwardedHeaders = (incoming: IncomingMessage) => {
  const headers: OutgoingHttpHeaders = {};

  for (const [name, values] of Object.entries(incoming.headersDistinct)) {
    const forwarded = name.slice(relayHeader.forwarded.length);

    if (
      name.startsWith(relayHeader.forwarded) &&
      values !== undefined &&
      !hopByHop.has(forwarded)
    ) {
      headers[forwarded] = values;
    }
  }

  return headers;
};

const basic = (proxy: URL) =>
  `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;

const proxyReasons = [
  "Restricted target",
  "User authentication failed",
  "Traffic limit reached",
  "Unsupported parameters were used",
  "Session failed",
  "Exit node not found",
  "Request timed out",
  "Unable to reach the target",
  "Invalid HTTP response received",
  "Invalid response received",
  "Client disconnected",
];

class ProxyResponseError extends Error {
  readonly status: number;
  readonly reason: string | undefined;

  constructor(response: IncomingMessage) {
    const status = response.statusCode ?? 502;
    const description = headerOf(response, "x-error-description") ?? "";
    const reason = proxyReasons.find((label) => description.startsWith(label));

    super(
      `Proxy answered HTTP ${status}${reason === undefined ? "" : `: ${reason}`}`
    );
    this.name = "ProxyResponseError";
    this.status = status;
    this.reason = reason;
  }
}

const timingOut = (request: ClientRequest, what: string) => {
  request.once("timeout", () => {
    request.destroy(new Error(`${what} timed out`));
  });
  request.on("error", () => {
    request.destroy();
  });

  return request;
};

const proxyRequest = (proxy: URL, options: RequestOptions) =>
  proxy.protocol === "https:"
    ? httpsRequest({ ...options, servername: proxy.hostname })
    : httpRequest(options);

const tunnel = async (proxy: URL, host: string, port: string) => {
  const authority = `${host}:${port}`;

  const connecting = timingOut(
    proxyRequest(proxy, {
      headers: { host: authority, "proxy-authorization": basic(proxy) },
      host: proxy.hostname,
      method: "CONNECT",
      path: authority,
      port: proxy.port,
      timeout: timeoutMillis,
    }),
    `Proxy tunnel to ${authority}`
  );

  connecting.end();

  const opened: readonly unknown[] = await once(connecting, "connect");
  const [response, socket] = opened;

  if (!(response instanceof IncomingMessage && socket instanceof Socket)) {
    throw new TypeError(`Proxy tunnel to ${authority} did not open a socket`);
  }

  if (response.statusCode !== 200) {
    socket.destroy();

    throw new ProxyResponseError(response);
  }

  return socket;
};

const decoders = new Map([
  ["br", createBrotliDecompress],
  ["deflate", createInflate],
  ["gzip", createGunzip],
  ["x-gzip", createGunzip],
]);

const upstream = async (
  target: URL,
  proxy: URL,
  method: string,
  headers: OutgoingHttpHeaders,
  ca: string | undefined
) => {
  if (target.protocol === "http:") {
    return proxyRequest(proxy, {
      headers: { ...headers, "proxy-authorization": basic(proxy) },
      host: proxy.hostname,
      method,
      path: target.href,
      port: proxy.port,
      timeout: timeoutMillis,
    });
  }

  if (target.protocol !== "https:") {
    throw new TypeError("Only http: and https: URLs can be relayed");
  }

  const socket = await tunnel(proxy, target.hostname, target.port || "443");
  const tls: ConnectionOptions = { servername: target.hostname, socket };

  if (ca !== undefined) {
    tls.ca = ca;
  }

  return httpsRequest(target, {
    createConnection: () => tlsConnect(tls),
    headers,
    method,
    timeout: timeoutMillis,
  });
};

const relay = async (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  ca: string | undefined
) => {
  const target = new URL(headerOf(incoming, relayHeader.url) ?? "");
  const proxy = new URL(headerOf(incoming, relayHeader.proxy) ?? "");
  const method = headerOf(incoming, relayHeader.method) ?? "GET";
  const body = await buffer(incoming);

  const headers = {
    ...headersFetchClientsAdd,
    ...forwardedHeaders(incoming),
    host: target.host,
  };

  if (body.length > 0 || !["GET", "HEAD"].includes(method)) {
    headers["content-length"] = String(body.length);
  }

  const request = timingOut(
    await upstream(target, proxy, method, headers, ca),
    `Request to ${target.host}`
  );

  request.end(body);

  const answer: readonly unknown[] = await once(request, "response");
  const [response] = answer;

  if (!(response instanceof IncomingMessage)) {
    throw new TypeError(`Request to ${target.host} got no response`);
  }

  if (
    target.protocol === "http:" &&
    headerOf(incoming, relayHeader.provider) === "oxylabs-residential" &&
    (response.statusCode === 407 ||
      ((response.statusCode ?? 0) >= 400 &&
        headerOf(response, "x-error-description") !== undefined))
  ) {
    response.destroy();
    throw new ProxyResponseError(response);
  }

  const answered = Object.entries(response.headers).flatMap(([name, value]) =>
    hopByHop.has(name) || value === undefined
      ? []
      : [value].flat().map((one) => [name, one] as const)
  );

  outgoing.writeHead(200, {
    [relayHeader.headers]: JSON.stringify(answered),
    [relayHeader.status]: String(response.statusCode ?? 502),
  });

  const decoder = decoders.get(
    response.headers["content-encoding"]?.toLowerCase() ?? ""
  );

  await (decoder === undefined
    ? pipeline(response, outgoing)
    : pipeline(response, decoder(), outgoing));
};

const serve = async (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  ca: string | undefined
) => {
  if (incoming.url === "/health") {
    outgoing.end("ok");

    return;
  }

  try {
    await relay(incoming, outgoing, ca);
  } catch (error) {
    if (outgoing.headersSent) {
      outgoing.destroy();

      return;
    }

    if (error instanceof ProxyResponseError) {
      outgoing.setHeader(relayHeader.proxyStatus, error.status);

      if (error.reason !== undefined) {
        outgoing.setHeader(relayHeader.proxyReason, error.reason);
      }
    }

    outgoing.writeHead(502, {
      [relayHeader.error]: encodeURIComponent(
        error instanceof Error ? error.message : String(error)
      ),
    });
    outgoing.end();
  }
};

export const relayServer = (options: { readonly ca?: string } = {}) =>
  createServer((incoming, outgoing) => {
    void serve(incoming, outgoing, options.ca);
  });

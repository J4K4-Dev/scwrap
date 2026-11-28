// @effect-diagnostics asyncFunction:off -- This module is the byte-level HTTP/1.1 boundary over a TCP socket; Effect wraps it once in socketHttpClient.
import { Effect } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

export interface TcpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly close: () => Promise<void>;
  readonly startTls: (options: {
    readonly expectedServerHostname: string;
  }) => TcpSocket;
}

export type Connect = (address: {
  readonly hostname: string;
  readonly port: number;
}) => TcpSocket;

export interface ForwardProxy {
  readonly hostname: string;
  readonly port: number;
  readonly authorization: string;
}

const encoder = new TextEncoder();

const decoder = new TextDecoder();

const headEnd = encoder.encode("\r\n\r\n");

const indexOf = (bytes: Uint8Array, needle: Uint8Array, from = 0) => {
  for (let start = from; start <= bytes.length - needle.length; start += 1) {
    if (needle.every((byte, offset) => bytes[start + offset] === byte)) {
      return start;
    }
  }

  return -1;
};

const concat = (parts: readonly Uint8Array[]) => {
  const joined = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0)
  );

  let offset = 0;

  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }

  return joined;
};

const readHead = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  const parts: Uint8Array[] = [];

  for (;;) {
    const joined = concat(parts);
    const end = indexOf(joined, headEnd);

    if (end !== -1) {
      return {
        head: decoder.decode(joined.subarray(0, end)),
        rest: joined.subarray(end + headEnd.length),
      };
    }

    // oxlint-disable-next-line no-await-in-loop -- a socket yields its bytes in order; each read waits for the next chunk.
    const { done, value } = await reader.read();

    if (done) {
      throw new Error("Connection closed before the response head ended");
    }

    parts.push(value);
  }
};

const readAll = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: Uint8Array
) => {
  const parts = [first];

  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a socket yields its bytes in order; each read waits for the next chunk.
    const { done, value } = await reader.read();

    if (done) {
      return concat(parts);
    }

    parts.push(value);
  }
};

const parseHead = (head: string) => {
  const [statusLine = "", ...lines] = head.split("\r\n");

  const status = Number(
    /^HTTP\/1\.[01] (?<status>\d{3})/u.exec(statusLine)?.groups?.status
  );

  if (!Number.isInteger(status)) {
    throw new TypeError(`Malformed status line: ${statusLine.slice(0, 80)}`);
  }

  const headers = new Headers();

  for (const line of lines) {
    const colon = line.indexOf(":");

    if (colon > 0) {
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
  }

  return { headers, status };
};

const dechunk = (bytes: Uint8Array) => {
  const parts: Uint8Array[] = [];
  const lineEnd = encoder.encode("\r\n");
  let offset = 0;

  for (;;) {
    const end = indexOf(bytes, lineEnd, offset);

    if (end === -1) {
      throw new Error("Truncated chunked body");
    }

    const size = Number.parseInt(
      decoder.decode(bytes.subarray(offset, end)).split(";")[0] ?? "",
      16
    );

    if (!Number.isInteger(size)) {
      throw new TypeError("Malformed chunk size");
    }

    if (size === 0) {
      return concat(parts);
    }

    parts.push(bytes.subarray(end + 2, end + 2 + size));
    offset = end + 2 + size + 2;
  }
};

const decompress = async (bytes: Uint8Array, encoding: string | null) => {
  if (encoding !== "gzip" && encoding !== "deflate") {
    return bytes;
  }

  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream(encoding));

  return new Uint8Array(await new Response(stream).arrayBuffer());
};

const framedBody = (headers: Headers, bytes: Uint8Array) => {
  if (
    headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true
  ) {
    return dechunk(bytes);
  }

  const length = headers.get("content-length");

  return length === null ? bytes : bytes.subarray(0, Number(length));
};

const bodyOf = async (
  status: number,
  method: string,
  headers: Headers,
  bytes: Uint8Array
) => {
  if (method === "HEAD" || status === 204 || status === 304) {
    return null;
  }

  return await decompress(
    framedBody(headers, bytes),
    headers.get("content-encoding")
  );
};

const write = async (socket: TcpSocket, bytes: Uint8Array) => {
  const writer = socket.writable.getWriter();

  await writer.write(bytes);
  writer.releaseLock();
};

const requestBytes = (
  target: string,
  request: Request,
  extra: Readonly<Record<string, string>>,
  body: Uint8Array
) => {
  const url = new URL(request.url);
  const lines = [`${request.method} ${target} HTTP/1.1`, `Host: ${url.host}`];

  for (const [name, value] of request.headers) {
    if (
      !["connection", "content-length", "host", "transfer-encoding"].includes(
        name
      )
    ) {
      lines.push(`${name}: ${value}`);
    }
  }

  for (const [name, value] of Object.entries(extra)) {
    lines.push(`${name}: ${value}`);
  }

  if (body.length > 0 || !["GET", "HEAD"].includes(request.method)) {
    lines.push(`Content-Length: ${body.length}`);
  }

  lines.push("Connection: close", "", "");

  return concat([encoder.encode(lines.join("\r\n")), body]);
};

const tunnel = async (connect: Connect, proxy: ForwardProxy, url: URL) => {
  const raw = connect({ hostname: proxy.hostname, port: proxy.port });
  const port = url.port === "" ? "443" : url.port;
  const authority = `${url.hostname}:${port}`;

  await write(
    raw,
    encoder.encode(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${proxy.authorization}\r\n\r\n`
    )
  );

  const reader = raw.readable.getReader();
  const response = await readHead(reader);
  const { status } = parseHead(response.head);
  reader.releaseLock();

  if (status !== 200) {
    await raw.close();

    throw new Error(
      `Proxy refused the tunnel to ${authority} with HTTP ${status}`
    );
  }

  return raw.startTls({ expectedServerHostname: url.hostname });
};

const exchange = async (
  connect: Connect,
  proxy: ForwardProxy,
  request: Request
) => {
  const url = new URL(request.url);
  const buffer = await request.arrayBuffer();
  const body = new Uint8Array(buffer);

  const secure = url.protocol === "https:";

  const socket = secure
    ? await tunnel(connect, proxy, url)
    : connect({ hostname: proxy.hostname, port: proxy.port });

  try {
    await write(
      socket,
      secure
        ? requestBytes(`${url.pathname}${url.search}`, request, {}, body)
        : requestBytes(
            url.href,
            request,
            { "Proxy-Authorization": proxy.authorization },
            body
          )
    );

    const reader = socket.readable.getReader();
    const { head, rest } = await readHead(reader);
    const { headers, status } = parseHead(head);
    const bytes = await readAll(reader, rest);
    const decoded = await bodyOf(status, request.method, headers, bytes);

    for (const name of [
      "content-encoding",
      "content-length",
      "transfer-encoding",
    ]) {
      headers.delete(name);
    }

    return new Response(decoded, { headers, status });
  } finally {
    await socket.close().catch(() => null);
  }
};

export const socketHttpClient = (connect: Connect, proxy: ForwardProxy) =>
  HttpClient.make((request, url, signal) =>
    HttpClientRequest.toWeb(HttpClientRequest.setUrl(request, url), {
      signal,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.InvalidUrlError({ cause, request }),
          })
      ),
      Effect.flatMap((web) =>
        Effect.tryPromise({
          catch: (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                cause,
                description:
                  cause instanceof Error ? cause.message : String(cause),
                request,
              }),
            }),
          try: async () => await exchange(connect, proxy, web),
        })
      ),
      Effect.map((response) => HttpClientResponse.fromWeb(request, response))
    )
  );

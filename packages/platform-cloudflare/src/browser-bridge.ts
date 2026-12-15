// @effect-diagnostics asyncFunction:off -- WorkerEntrypoint.fetch hands the socket directly to the sandbox.
export const connectBrowser = async (
  cdpUrl: string,
  authorization?: string
): Promise<Response> => {
  if (!cdpUrl.startsWith("wss://") && !cdpUrl.startsWith("https://")) {
    return new Response("Invalid browser endpoint", { status: 502 });
  }

  const headers = new Headers({ Upgrade: "websocket" });

  if (authorization !== undefined) {
    headers.set("Authorization", authorization);
  }

  // @effect-diagnostics-next-line globalFetch:off -- HttpClient does not expose the Worker WebSocket upgrade.
  const response = await fetch(cdpUrl.replace(/^wss:/u, "https:"), {
    headers,
    redirect: "manual",
  }).catch(() => null);

  if (
    response === null ||
    response.status !== 101 ||
    !("webSocket" in response)
  ) {
    return new Response("Browser upgrade failed", {
      status:
        response !== null && response.status >= 400 ? response.status : 502,
    });
  }

  const upgrade = { status: 101, webSocket: response.webSocket };

  return new Response(null, upgrade);
};

export default { async fetch(request, env) {
  const key = new URL(request.url).pathname.slice(1);
  if (request.method === "PUT") { await env.ARTIFACTS.put(key, await request.arrayBuffer()); return new Response("ok"); }
  const o = await env.ARTIFACTS.get(key); return new Response(o === null ? "missing" : `bytes ${(await o.arrayBuffer()).byteLength}`);
} };

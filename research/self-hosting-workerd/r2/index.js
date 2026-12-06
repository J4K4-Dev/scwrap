export default {
  async fetch(request, env) {
    const key = new URL(request.url).pathname.slice(1) || "k";
    if (request.method === "PUT") { await env.RESULTS.put(key, request.body, { customMetadata: { a: "1" } }); return new Response("put"); }
    const list = await env.RESULTS.list({ prefix: "runs/" });
    const o = await env.RESULTS.get(key);
    return Response.json({ body: o && await o.text(), meta: o?.customMetadata, listed: list.objects.map(x => x.key) });
  },
};

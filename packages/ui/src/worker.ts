import { HttpRouter } from "effect/http";

import { route } from "./route.js";

const { handler } = HttpRouter.toWebHandler(route("/dashboard"));

export default {
  // oxlint-disable-next-line typescript/promise-function-async -- the Worker fetch handler is a Promise boundary.
  fetch: (request: Request) => handler(request),
};

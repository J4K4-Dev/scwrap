import { Redacted } from "effect";
import { Base64 } from "effect/encoding";

export const openOxylabsBrowser = (
  username: Redacted.Redacted,
  password: Redacted.Redacted,
  country: string | undefined
) => {
  const endpoint = new URL("wss://hb.oxylabs.io");

  if (country !== undefined) {
    endpoint.searchParams.set("cc", country);
  }

  const credentials = `${Redacted.value(username)}:${Redacted.value(password)}`;

  return {
    authorization: `Basic ${Base64.encode(credentials)}`,
    cdpUrl: endpoint.href,
    id: null,
  };
};

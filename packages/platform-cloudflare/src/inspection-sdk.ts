export const inspectionSdk = `
export * from "./original-sdk.mjs";
import { Connection as original } from "./original-sdk.mjs";

const required = new Map();
export const Connection = {
  ...original,
  requirements: () => [...required.values()],
  layer(provider, name = "default", make) {
    required.set(provider + "/" + name, { provider, name });
    return original.layer(provider, name, make);
  },
};
`;

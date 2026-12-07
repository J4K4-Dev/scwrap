import * as Cloudflare from "@alchemy.run/cloudflare";

export const Toolchains = Cloudflare.R2.Bucket("Toolchains");

export class BuildBox extends Cloudflare.Container<BuildBox>()("BuildBox", {
  schedulingPolicy: "durable_object",
}) {}

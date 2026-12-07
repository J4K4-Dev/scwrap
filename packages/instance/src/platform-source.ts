import {
  buildController,
  buildPlatform,
} from "@scwrap/platform-cloudflare/platform-build";
import { Effect } from "effect";

import type { PlatformSource } from "./platform.js";

export const platformFromSource: PlatformSource = {
  controller: Effect.orDie(buildController()),
  platform: Effect.orDie(buildPlatform()),
};

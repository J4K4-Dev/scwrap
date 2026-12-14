import { Collection } from "@scwrap/deploy";

import EarthquakesRelease from "../src/instance-earthquakes.ts";
import BrowserRunRelease from "./releases/browser-run.ts";
import BrowserUseRelease from "./releases/browser-use.ts";
import CaptchaRelease from "./releases/captcha.ts";
import EgressRelease from "./releases/egress.ts";
import ThroughputRelease from "./releases/throughput.ts";

export const fresh = Collection.make("fresh", [
  EarthquakesRelease,
  EgressRelease,
  ThroughputRelease,
  BrowserRunRelease,
  BrowserUseRelease,
  CaptchaRelease,
]);

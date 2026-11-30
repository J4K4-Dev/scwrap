import BrowserRunRelease from "./releases/browser-run.ts";
import BrowserUseRelease from "./releases/browser-use.ts";
import CaptchaRelease from "./releases/captcha.ts";
import EgressRelease from "./releases/egress.ts";
import ThroughputRelease from "./releases/throughput.ts";

const freshProbes = [
  EgressRelease,
  ThroughputRelease,
  BrowserRunRelease,
  BrowserUseRelease,
  CaptchaRelease,
];

export default freshProbes;

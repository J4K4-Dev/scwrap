import { Collection } from "@scwrap/deploy";

import earthquakes from "./src/instance-earthquakes.ts";
import kitchenSink from "./src/instance-kitchen-sink.ts";

export const scwrap = Collection.make("scwrap", [earthquakes, kitchenSink]);

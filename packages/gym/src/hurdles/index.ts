import type { Hurdle } from "../hurdle.js";
import { contentHurdles } from "./content.js";
import { dataHurdles } from "./data.js";
import { deliveryHurdles } from "./delivery.js";
import { edgeHurdles } from "./edge.js";

export const hurdles: readonly Hurdle[] = [
  ...deliveryHurdles,
  ...contentHurdles,
  ...dataHurdles,
  ...edgeHurdles,
];

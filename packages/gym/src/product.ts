import { Schema } from "effect";

export const Product = Schema.Struct({
  category: Schema.String,
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  id: Schema.String,
  name: Schema.String,
  price: Schema.NullOr(Schema.Finite),
});

export type ProductType = typeof Product.Type;

export const categories = {
  kaffee: "Kaffee",
  tee: "Tee",
  zubehoer: "Zubehör",
} as const;

export type CategoryKey = keyof typeof categories;

const catalogDate = "2026-12-01";

const rows: readonly (readonly [CategoryKey, string, number])[] = [
  ["tee", "Çay bardağı", 27.5],
  ["tee", "Schwarztee Assam", 6.9],
  ["tee", "Grüner Tee Sencha", 8.45],
  ["tee", "Kırmızı şal Früchtetee", 4.2],
  ["tee", "Pfefferminze lose", 3.75],
  ["tee", "Rooibos Vanille", 5.6],
  ["tee", "Ihlamur Lindenblüte", 7.15],
  ["tee", "Earl Grey Ölçek", 9.99],
  ["kaffee", "Türk kahvesi", 12.4],
  ["kaffee", "Espresso Bohnen", 14.9],
  ["kaffee", "Filterkaffee gemahlen", 7.8],
  ["kaffee", "Café Crème", 11.25],
  ["kaffee", "Entkoffeiniert Öko", 10.5],
  ["kaffee", "Cold Brew Konzentrat", 6.35],
  ["kaffee", "Mokka Çekirdek", 13.6],
  ["kaffee", "Instant Kaffee", 4.95],
  ["zubehoer", "Cezve Kupfer", 24],
  ["zubehoer", "Teesieb Edelstahl", 5.49],
  ["zubehoer", "Milchschäumer", 19.95],
  ["zubehoer", "Kaffeemühle Hand", 34.5],
  ["zubehoer", "Teekanne Glas", 22.8],
  ["zubehoer", "Messlöffel Größe M", 2.3],
  ["zubehoer", "Thermobecher", 16.4],
  ["zubehoer", "Filtertüten 100 Stück", 3.1],
];

export const products: readonly ProductType[] = rows.map(
  ([category, name, price], index) => ({
    category: categories[category],
    date: catalogDate,
    id: `P-${1001 + index}`,
    name,
    price,
  })
);

export const productsIn = (category: CategoryKey) =>
  products.filter((product) => product.category === categories[category]);

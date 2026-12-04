import { load } from "cheerio";

export const storyTitle = (html: string) => load(html).root().text();

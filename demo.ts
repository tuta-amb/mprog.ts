import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expand } from "./expand.ts";

const {source, js} = expand(readFileSync("main.ts", "utf8"));
mkdirSync("out", {recursive: true});
writeFileSync("out/main.ts", source);
writeFileSync("out/main.js", js);
console.log(source);

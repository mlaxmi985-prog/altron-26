// Bundles the TypeScript modules and CSS into self-contained index.html and altron.html
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";

const out = await build({
  entryPoints: ["web/src/main.ts"],
  bundle: true,
  format: "iife",
  target: "es2020",
  charset: "utf8",
  write: false,
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const read = (path) => readFileSync(path, "utf8");
const html = read("web/template.html")
  .replace("/*__CSS__*/", () => read("web/styles.css").trimEnd())
  .replace("/*__JS__*/", () => js.trimEnd());
writeFileSync("altron.html", html);
writeFileSync("index.html", html);
console.log(`Built index.html and altron.html (${Math.round(html.length / 1024)} KB)`);

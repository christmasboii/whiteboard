import { build } from "esbuild";
await build({
  entryPoints: ["src/client/app.ts"],
  bundle: true,
  minify: true,
  sourcemap: true,
  format: "esm",
  target: "es2022",
  outfile: "public/app.js",
});
console.log("built public/app.js");

#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { toUsda, toUsdc, toUsdz } from "./src/index.js";

const USAGE = `usage: glb2usd [options] <in.glb|in.gltf> <out.usdz|out.usda|out.usdc>

Converts glTF 2.0 (.glb, or .gltf with its external files next to it) to USDZ, or to
USDA text / binary USDC when the output name ends in .usda / .usdc. The textures of those
go to the folder <out>_textures next to the output. Warnings about dropped data go to stderr.

  --usdc                use a binary (USDC) root layer inside the .usdz
  --double-sided-faces  write back faces for double-sided materials (Quick Look ignores
                        USD doubleSided)`;
const allArgs = process.argv.slice(2);
const doubleSidedFaces = allArgs.includes("--double-sided-faces");
const usdcRoot = allArgs.includes("--usdc");
const args = allArgs.filter((a) => a !== "--double-sided-faces" && a !== "--usdc");
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  console.log(pkg.version);
  process.exit(0);
}
const [input, output] = args;
if (!input || !output) {
  console.error(USAGE);
  process.exit(1);
}

// External files of a .gltf are read relative to it, never outside its folder.
const baseDir = dirname(resolve(input));
const resources = (uri) => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || isAbsolute(uri)) return null; // URLs / absolute paths
  const path = resolve(baseDir, uri);
  const rel = relative(baseDir, path);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
};

// Textures of a .usda / .usdc: a folder named after the output, so that nothing else is overwritten.
const layerExtension = /\.usd[ac]$/i.exec(output)?.[0].toLowerCase();
const textureFolder = `${basename(output).replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_.-]/g, "_")}_textures/`;

const options = {
  resources,
  onWarning: (msg) => console.warn(`warning: ${msg}`),
  ...(doubleSidedFaces ? { doubleSided: "faces" } : {}),
  ...(usdcRoot ? { layerFormat: "usdc" } : {}),
  ...(layerExtension ? { texturePrefix: textureFolder } : {}),
};
const data = readFileSync(input);
let out;
let files = [];
try {
  if (layerExtension === ".usda") ({ usda: out, files } = toUsda(data, options));
  else if (layerExtension === ".usdc") ({ usdc: out, files } = toUsdc(data, options));
  else out = toUsdz(data, options);
} catch (e) {
  // Invalid input / limits: a one-line message; anything else is a bug, so keep the stack.
  if (e.name === "GltfValidationError" || e.name === "UsdzLimitError") {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
writeFileSync(output, out);
for (const file of files) {
  const path = join(dirname(output), file.name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, file.bytes);
}
console.log(`wrote ${output}${files.length ? ` and ${files.length} texture(s) in ${join(dirname(output), textureFolder)}` : ""}`);

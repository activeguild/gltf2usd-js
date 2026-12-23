// USDC (Crate) writer: LZ4, half floats, the file structure (read back with a small reader),
// the public API and the CLI. When Python with `pxr` (pip install usd-core) is available,
// OpenUSD also compares USDC and USDA of the sample models and of a layer with every type.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GltfAsset, Layer, Prim, gltfToStage, parseGLB, toUsda, toUsdc, toUsdcAsync, toUsdz, toUsdzAsync, writeUsda, writeUsdc,
} from "../src/index.js";
import { lz4Compress } from "../src/lz4.js";
import { toHalf } from "../src/usdc.js";
import { buildAnimatedGlb, buildCubeGlb, buildDoubleSidedGlb, buildFeatureGlb, buildSkinnedGlb } from "./cube-glb.js";

let failures = 0;
const assert = (c, m) => { if (!c) { console.error("FAIL:", m); failures++; } };
const throws = (fn, re, m) => {
  try { fn(); assert(false, `${m}: did not throw`); } catch (e) { assert(re.test(e.message), `${m}: ${e.message}`); }
};
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ---------- LZ4 ----------

function lz4Decompress(src, size) {
  const out = new Uint8Array(size);
  let i = 0;
  let o = 0;
  const length = (n) => {
    if (n === 15) { let b; do { b = src[i++]; n += b; } while (b === 255); }
    return n;
  };
  while (i < src.length) {
    const token = src[i++];
    for (let n = length(token >> 4); n > 0; n--) out[o++] = src[i++];
    if (i >= src.length) break;
    const distance = src[i++] | (src[i++] << 8);
    if (!distance || distance > o) throw new Error(`bad match distance ${distance} at ${o}`);
    for (let n = length(token & 15) + 4; n > 0; n--, o++) out[o] = out[o - distance];
  }
  if (o !== size) throw new Error(`${o} bytes instead of ${size}`);
  return out;
}

let seed = 1;
const random = (n) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};
for (const size of [0, 1, 4, 5, 12, 13, 14, 15, 16, 19, 20, 270, 271, 300, 5000, 200000]) {
  for (const alphabet of [1, 2, 5, 256]) {
    const src = Uint8Array.from({ length: size }, () => random(alphabet));
    // A repeat further away than a match can reach, and one just within reach.
    if (size > 140000) { src.copyWithin(70000, 0, 500); src.copyWithin(65535 + 1000, 1000, 1500); }
    const packed = lz4Compress(src);
    let back = null;
    try { back = lz4Decompress(packed, size); } catch (e) { assert(false, `LZ4 ${size}/${alphabet}: ${e.message}`); }
    if (back) assert(equal(back, src), `LZ4 round trip, ${size} bytes, ${alphabet} symbols`);
    if (alphabet === 1 && size >= 5000) assert(packed.length < size / 100, `LZ4 compresses a run (${packed.length} of ${size})`);
  }
}

// ---------- Half floats ----------

const fromHalf = (h) => {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  const a = e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24;
  return h & 0x8000 ? -a : a;
};
let halfErrors = 0;
for (let h = 0; h < 0x10000; h++) {
  const v = fromHalf(h);
  if (!Number.isNaN(v) && toHalf(v) !== h) halfErrors++;
}
assert(halfErrors === 0, `${halfErrors} half values do not survive toHalf`);
assert(toHalf(1 + 1 / 2048) === 0x3c00 && toHalf(1 + 3 / 2048) === 0x3c02, "toHalf rounds ties to even");
assert(toHalf(2047.9) === 0x6800 && toHalf(65519) === 0x7bff && toHalf(65520) === 0x7c00, "toHalf carries and overflows");

// ---------- File structure ----------

/** Sections, tokens and the path / spec tables of a USDC file. */
function readCrate(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (o) => Number(dv.getBigUint64(o, true));
  const ascii = (o, n) => new TextDecoder().decode(bytes.subarray(o, o + n)).replace(/\0+$/, "");
  if (ascii(0, 8) !== "PXR-USDC") throw new Error("bad magic");
  const sections = {};
  const toc = u64(16);
  for (let i = 0, o = toc + 8; i < u64(toc); i++, o += 32) sections[ascii(o, 16)] = { start: u64(o + 16), size: u64(o + 24) };

  let p = 0;
  const next = () => { p += 8; return u64(p - 8); };
  const lz4 = (size) => {
    const packed = next();
    if (bytes[p] !== 0) throw new Error("expected a single LZ4 block");
    const out = lz4Decompress(bytes.subarray(p + 1, p + packed), size);
    p += packed;
    return out;
  };
  const ints = (n) => {
    const packed = next();
    const block = bytes.subarray(p + 1, p + packed);
    p += packed;
    // The decoded size is only known to be at most this; decode without the size check.
    const buf = new Uint8Array(4 + Math.ceil(n / 4) + n * 4);
    try { buf.set(lz4DecompressLoose(block)); } catch (e) { throw new Error(`integers: ${e.message}`); }
    const d = new DataView(buf.buffer);
    const common = d.getInt32(0, true);
    let o = 4 + Math.ceil(n / 4);
    let v = 0;
    return Array.from({ length: n }, (_, i) => {
      const code = (buf[4 + (i >> 2)] >> (2 * (i & 3))) & 3;
      if (code === 0) v += common;
      else if (code === 1) { v += d.getInt8(o); o += 1; }
      else if (code === 2) { v += d.getInt16(o, true); o += 2; }
      else { v += d.getInt32(o, true); o += 4; }
      return (v |= 0);
    });
  };

  p = sections.TOKENS.start;
  const tokenCount = next();
  const tokens = new TextDecoder().decode(lz4(next())).split("\0").slice(0, -1);
  if (tokens.length !== tokenCount) throw new Error("token count");

  p = sections.PATHS.start;
  const pathCount = next();
  const encoded = next();
  const [indices, elements, jumps] = [ints(encoded), ints(encoded), ints(encoded)];
  const paths = new Array(pathCount);
  const visit = (i, parent) => {
    for (;;) {
      const name = tokens[Math.abs(elements[i])];
      const path = i === 0 ? "/"
        : elements[i] < 0 ? `${parent}.${name}`
        : /[/}]$/.test(parent) || name[0] === "{" ? parent + name : `${parent}/${name}`;
      paths[indices[i]] = path;
      const jump = jumps[i];
      if (jump > 0 || jump === -1) visit(i + 1, path);
      if (jump < 0) return;
      i += jump || 1;
    }
  };
  visit(0, "");

  p = sections.SPECS.start;
  const specCount = next();
  const [specPaths] = [ints(specCount), ints(specCount), ints(specCount)];
  return { version: [...bytes.subarray(8, 11)], sections: Object.keys(sections), tokens, paths, specs: specPaths.map((i) => paths[i]) };
}

function lz4DecompressLoose(src) {
  // Find the size by scanning the sequences, then decode.
  let i = 0;
  let size = 0;
  const length = (n) => {
    if (n === 15) { let b; do { b = src[i++]; n += b; } while (b === 255); }
    return n;
  };
  while (i < src.length) {
    const token = src[i++];
    const literals = length(token >> 4);
    i += literals;
    size += literals;
    if (i >= src.length) break;
    i += 2;
    size += length(token & 15) + 4;
  }
  return lz4Decompress(src, size);
}

/** Paths of every spec the writer should produce. */
function expectedSpecs(layer) {
  const out = ["/"];
  const contents = (path, { props, children }) => {
    for (const prop of props) out.push(`${path}.${prop.name}`);
    for (const child of children) visit(/[/}]$/.test(path) ? path + child.name : `${path}/${child.name}`, child);
  };
  const visit = (path, prim) => {
    out.push(path);
    contents(path, prim);
    for (const [set, variants] of prim.variantSets) {
      out.push(`${path}{${set}=}`);
      for (const [name, body] of variants) {
        out.push(`${path}{${set}=${name}}`);
        contents(`${path}{${set}=${name}}`, body);
      }
    }
  };
  for (const prim of layer.prims) visit(`/${prim.name}`, prim);
  return out;
}

/** Every attribute type, values that can and cannot be inlined, list edits, variants, time samples. */
function everyTypeLayer() {
  const layer = new Layer({ defaultPrim: "Root", metersPerUnit: 0.01, upAxis: "Y", doc: "é \"quoted\"", timeCodesPerSecond: 24 });
  const root = layer.add(new Prim("Xform", "Root", { metadata: { kind: "component", variants: { b: "two", a: "one" } } }));
  const types = root.child(new Prim("", "Types"));
  const sizes = {
    half: 1, float: 1, double: 1, int: 1, half2: 2, float2: 2, double2: 2, int2: 2, half3: 3, float3: 3, double3: 3, int3: 3,
    half4: 4, float4: 4, double4: 4, int4: 4, quath: 4, quatf: 4, quatd: 4, matrix4d: 16,
    texCoord2f: 2, point3f: 3, normal3f: 3, vector3f: 3, color3f: 3, color4f: 4,
  };
  for (const [type, n] of Object.entries(sizes)) {
    const int = type.startsWith("int");
    const small = Array.from({ length: n }, (_, i) => i - 1);
    const other = Array.from({ length: n }, (_, i) => (int ? 1000 * (i + 1) : 0.25 + i));
    types.attr(type, `small_${type}`, n === 1 ? small[0] : small);
    types.attr(type, `other_${type}`, n === 1 ? other[0] : other);
    types.attr(`${type}[]`, `few_${type}`, [...small, ...other]);
    types.attr(`${type}[]`, `none_${type}`, []);
    types.attr(type, `anim_${type}`, undefined, { timeSamples: [[0, n === 1 ? small[0] : small], [1.5, n === 1 ? other[0] : other]] });
  }
  types.attr("matrix4d", "identity", [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  types.attr("double", "third", 1 / 3).attr("bool", "yes", true).attr("bool", "no", false).attr("bool[]", "flags", [1, 0, 1]);
  types.attr("uchar", "byte", 200).attr("uint", "big", 4000000000).attr("uint[]", "bigs", Array.from({ length: 40 }, (_, i) => (i % 2 ? 4294967295 : i)));
  types.attr("int64", "wide", -5000000000).attr("int64[]", "wides", Array.from({ length: 20 }, (_, i) => i * 1e10));
  types.attr("string", "text", "a\\b\n\"c\"").attr("string[]", "texts", ["x", "", "x"]).attr("token", "tok", "").attr("token[]", "toks", ["p/q", "é"]);
  types.attr("asset", "file", "textures/a.png");
  // Compressed integers: every delta width, wrap-around; floats that are (not) whole numbers.
  types.attr("int[]", "ints", Array.from({ length: 999 }, (_, i) => [i, i * 100, -i * 40000, 2147483647, -2147483648][i % 5]));
  types.attr("float[]", "ones", new Float32Array(100).fill(1)).attr("float[]", "fractions", Array.from({ length: 100 }, (_, i) => i / 8));
  types.attr("float[]", "bigFloats", new Array(20).fill(1e12));
  types.attr("float", "declared").attr("float", "notANumber", NaN);
  types.rel("nothing").rel("one", "/Root/Types.yes").rel("two", ["/Root", "/Root/Not/Defined"]);
  types.attr("float", "in", 1, { connect: "/Root/Types.other_float", metadata: { interpolation: "vertex", elementSize: 3 } });
  root.child(new Prim("Mesh", "Copy", { specifier: "over", metadata: { instanceable: true, "prepend references": { path: "/Root/Types" }, "prepend apiSchemas": ["A", "B"] } }));
  for (const set of ["a", "b"]) {
    for (const name of ["one", "two"]) {
      const body = root.variant(set, name).attr("string", `chosen_${set}`, name);
      body.child(new Prim("", "Types", { specifier: "over" })).attr("token", "tok", `${set}-${name}`);
    }
  }
  layer.add(new Prim("Scope", "Second", { specifier: "class" }));
  return layer;
}

const samples = {
  cube: buildCubeGlb(), features: buildFeatureGlb(), animated: buildAnimatedGlb(), skinned: buildSkinnedGlb(), doubleSided: buildDoubleSidedGlb(),
};
const layers = { everyType: everyTypeLayer() };
for (const [name, glb] of Object.entries(samples)) {
  for (const animationMode of name === "animated" ? ["skeleton", "xform"] : ["skeleton"]) {
    const buffer = glb.buffer ? glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) : glb;
    layers[`${name}-${animationMode}`] = gltfToStage(new GltfAsset(parseGLB(buffer)), { animationMode }).layer;
  }
}
// A hierarchy as deep as the converter accepts.
const deep = (layers.deep = new Layer({ defaultPrim: "N" }));
let tip = deep.add(new Prim("Xform", "N"));
for (let i = 0; i < 1024; i++) tip = tip.child(new Prim("Xform", "N"));

for (const [name, layer] of Object.entries(layers)) {
  const bytes = writeUsdc(layer);
  try {
    const crate = readCrate(bytes);
    assert(crate.version.join(".") === "0.8.0", `${name}: version ${crate.version}`);
    assert(crate.sections.join() === "TOKENS,STRINGS,FIELDS,FIELDSETS,PATHS,SPECS", `${name}: sections ${crate.sections}`);
    assert(crate.paths.every(Boolean) && new Set(crate.paths).size === crate.paths.length, `${name}: paths are complete and unique`);
    assert(new Set(crate.tokens).size === crate.tokens.length, `${name}: tokens are unique`);
    assert(equal([...crate.specs].sort(), expectedSpecs(layer).sort()), `${name}: one spec per prim, property and variant`);
  } catch (e) {
    assert(false, `${name}: ${e.message}`);
  }
  assert(equal(writeUsdc(layer), bytes), `${name}: output is deterministic`);
}
throws(() => writeUsdc(unsupported("float5", 1)), /Unsupported attribute type.*float5/, "unknown attribute type");
function unsupported(type, value) {
  const layer = new Layer();
  layer.add(new Prim("", "P")).attr(type, "x", value);
  return layer;
}

// ---------- Public API ----------

const usdzRoot = (usdz) => {
  const dv = new DataView(usdz.buffer, usdz.byteOffset);
  const nameLength = dv.getUint16(26, true);
  const start = 30 + nameLength + dv.getUint16(28, true);
  return { name: new TextDecoder().decode(usdz.subarray(30, 30 + nameLength)), magic: new TextDecoder().decode(usdz.subarray(start, start + 8)) };
};
const cube = samples.cube;
const expectRoot = (options, name, magic) => {
  const r = usdzRoot(toUsdz(cube, options));
  assert(r.name === name && r.magic.startsWith(magic), `root layer for ${JSON.stringify(options)}: ${r.name}, ${r.magic}`);
};
expectRoot({}, "model.usda", "#usda");
expectRoot({ layerFormat: "usda" }, "model.usda", "#usda");
expectRoot({ layerFormat: "usdc" }, "model.usdc", "PXR-USDC");
expectRoot({ layerName: "scene.usdc" }, "scene.usdc", "PXR-USDC");
expectRoot({ layerName: "scene.usd" }, "scene.usd", "#usda");
expectRoot({ layerName: "scene.usd", layerFormat: "usdc" }, "scene.usd", "PXR-USDC");
throws(() => toUsdz(cube, { layerName: "scene.usda", layerFormat: "usdc" }), /does not match/, "contradicting layerName");
throws(() => toUsdz(cube, { layerFormat: "usd" }), /layerFormat must be/, "unknown layerFormat");
const direct = toUsdc(cube);
assert(equal(direct.files.map((f) => f.name), toUsda(cube).files.map((f) => f.name)), "toUsdc returns the same files as toUsda");
assert(equal((await toUsdcAsync(cube)).usdc, direct.usdc), "toUsdcAsync = toUsdc without images to convert");
assert(equal(await toUsdzAsync(cube, { layerFormat: "usdc" }), toUsdz(cube, { layerFormat: "usdc" })), "toUsdzAsync writes USDC too");

// ---------- CLI, OpenUSD ----------

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "gltf2usd-usdc-"));
try {
  writeFileSync(join(tmp, "in.glb"), new Uint8Array(cube));
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [join(root, "cli.js"), ...args], { encoding: "utf8", cwd: tmp });
    assert(r.status === 0, `cli ${args.join(" ")}: ${r.stderr}`);
  };
  cli("in.glb", "my model.usdc");
  cli("in.glb", "text.usda");
  cli("--usdc", "in.glb", "out.usdz");
  assert(readFileSync(join(tmp, "my model.usdc")).subarray(0, 8).toString() === "PXR-USDC", "cli writes .usdc");
  assert(usdzRoot(new Uint8Array(readFileSync(join(tmp, "out.usdz")))).name === "model.usdc", "cli --usdc");
  const refs = [...readFileSync(join(tmp, "text.usda"), "utf8").matchAll(/@([^@]+)@/g)].map((m) => m[1]);
  assert(refs.length > 0 && refs.every((r) => r.startsWith("text_textures/") && existsSync(join(tmp, r))), `cli writes the textures of a .usda: ${refs}`);
  assert(existsSync(join(tmp, "my_model_textures")), "cli writes the textures of a .usdc");

  const python = ["python3", "python"].find((p) => spawnSync(p, ["-c", "import pxr"], { stdio: "ignore" }).status === 0);
  if (python) {
    const files = Object.entries(layers).flatMap(([name, layer]) => {
      const pair = [join(tmp, `${name}.usda`), join(tmp, `${name}.usdc`)];
      writeFileSync(pair[0], writeUsda(layer));
      writeFileSync(pair[1], writeUsdc(layer));
      return pair;
    });
    const r = spawnSync(python, [join(root, "test", "usdc.py"), ...files], { encoding: "utf8" });
    assert(r.status === 0, `OpenUSD comparison:\n${r.stdout}${r.stderr}`);
  } else {
    console.log("  (OpenUSD comparison skipped: no Python with pxr)");
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures) process.exit(1);
console.log("USDC tests passed");

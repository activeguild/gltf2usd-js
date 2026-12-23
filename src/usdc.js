// USD IR (src/ir.js) → USDC ("Crate", binary USD), format version 0.8.0.
//
// File layout: an 88-byte bootstrap header, attribute / metadata values, six sections and a
// table of contents. The sections describe the layer as a table of specs:
//   TOKENS     every name and token value, NUL-terminated
//   STRINGS    string values, as indices into TOKENS
//   FIELDS     (name token, value) pairs; a value is a 64-bit "ValueRep"
//   FIELDSETS  lists of field indices, each ended by 0xffffffff
//   PATHS      the tree of prim / variant / property paths
//   SPECS      (path, field set, spec type)
// A ValueRep has the type and the flags array / inlined / compressed in its top 16 bits, and
// either the value itself (inlined) or a file offset in the lower 48.
//
// No OpenUSD code is used here. test/usdc.py compares the result with the USDA output field
// by field in OpenUSD.
import { crc32 } from "./usdz.js";
import { lz4Compress } from "./lz4.js";

const VERSION = [0, 8, 0];
const BOOTSTRAP_SIZE = 88;
const SECTION_NAME_SIZE = 16;
const MIN_COMPRESSED_ARRAY = 16; // shorter arrays are stored as they are
const END_OF_FIELD_SET = 0xffffffff;

// ValueRep flags, in its upper 32 bits.
const ARRAY = 0x80000000;
const INLINED = 0x40000000;
const COMPRESSED = 0x20000000;

// Value types that are not attribute types.
const T = {
  Token: 11, String: 10, Bool: 1, Int: 3, Double: 9,
  TokenListOp: 32, StringListOp: 33, PathListOp: 34, ReferenceListOp: 35,
  TokenVector: 41, Specifier: 42, Variability: 44, VariantSelectionMap: 45, TimeSamples: 46, DoubleVector: 48,
};
const SPECIFIERS = { def: 0, over: 1, class: 2 };
const SPEC = { Attribute: 1, Prim: 6, PseudoRoot: 7, Relationship: 8, Variant: 10, VariantSet: 11 };

// Attribute type → [crate type, component kind, components]. Role types (point3f, color3f, …)
// are stored as their plain vector type; the attribute's typeName field keeps the role.
const ATTR_TYPES = {
  bool: [1, "bool", 1], uchar: [2, "uchar", 1], int: [3, "int", 1], uint: [4, "uint", 1],
  int64: [5, "int64", 1], uint64: [6, "uint64", 1],
  half: [7, "half", 1], float: [8, "float", 1], double: [9, "double", 1],
  string: [10, "string", 1], token: [11, "token", 1], asset: [12, "token", 1],
  matrix2d: [13, "double", 4], matrix3d: [14, "double", 9], matrix4d: [15, "double", 16],
  quatd: [16, "double", 4], quatf: [17, "float", 4], quath: [18, "half", 4],
  double2: [19, "double", 2], float2: [20, "float", 2], half2: [21, "half", 2], int2: [22, "int", 2],
  double3: [23, "double", 3], float3: [24, "float", 3], half3: [25, "half", 3], int3: [26, "int", 3],
  double4: [27, "double", 4], float4: [28, "float", 4], half4: [29, "half", 4], int4: [30, "int", 4],
};
for (const [role, plain] of Object.entries({
  texCoord2f: "float2", texCoord2d: "double2", point3f: "float3", point3d: "double3", normal3f: "float3",
  vector3f: "float3", color3f: "float3", texCoord3f: "float3", color4f: "float4",
})) ATTR_TYPES[role] = ATTR_TYPES[plain];

const TYPED_ARRAYS = {
  bool: Uint8Array, uchar: Uint8Array, int: Int32Array, uint: Uint32Array, half: Uint16Array,
  float: Float32Array, double: Float64Array, int64: BigInt64Array, uint64: BigUint64Array,
  string: Uint32Array, token: Uint32Array,
};

// Metadata as USDA spells it → field name and type where they are not the obvious ones.
const FIELD_NAMES = { doc: "documentation", variantSets: "variantSetNames" };
const TOKEN_FIELDS = new Set(["defaultPrim", "upAxis", "kind", "interpolation", "colorSpace"]);
const INT_FIELDS = new Set(["elementSize"]);

/**
 * USD layer → USDC bytes. Numbers keep their full float / double precision (USDA text is
 * rounded to 7 digits).
 * @param {import("./ir.js").Layer} layer
 * @returns {Uint8Array}
 */
export function writeUsdc(layer) {
  const crate = new Crate();
  const root = crate.root;
  crate.spec(root, SPEC.PseudoRoot, [
    ...metadataFields(crate, layer.metadata),
    ...childFields(crate, { children: layer.prims, props: [] }),
  ]);
  for (const prim of layer.prims) addPrim(crate, root, prim);
  return crate.finish();
}

// ---------- IR → specs ----------

function addPrim(crate, parent, prim) {
  const node = crate.childPath(parent, prim.name);
  const fields = [["specifier", inlined(T.Specifier, SPECIFIERS[prim.specifier])]];
  if (prim.type) fields.push(["typeName", crate.token(prim.type)]);
  fields.push(...metadataFields(crate, prim.metadata), ...childFields(crate, prim));
  if (prim.variantSets?.size) fields.push(["variantSetChildren", crate.tokenVector([...prim.variantSets.keys()])]);
  crate.spec(node, SPEC.Prim, fields);
  addContents(crate, node, prim);

  for (const [setName, variants] of prim.variantSets ?? []) {
    const setNode = crate.childPath(node, `{${setName}=}`);
    crate.spec(setNode, SPEC.VariantSet, [["variantChildren", crate.tokenVector([...variants.keys()])]]);
    for (const [name, body] of variants) {
      const variantNode = crate.childPath(node, `{${setName}=${name}}`);
      crate.spec(variantNode, SPEC.Variant, childFields(crate, body));
      addContents(crate, variantNode, body);
    }
  }
}

/** Names of the child prims and properties, in order. */
function childFields(crate, { children, props }) {
  const fields = [];
  if (children.length) fields.push(["primChildren", crate.tokenVector(children.map((c) => c.name))]);
  if (props.length) fields.push(["properties", crate.tokenVector(props.map((p) => p.name))]);
  return fields;
}

function addContents(crate, node, { children, props }) {
  for (const prop of props) addProperty(crate, node, prop);
  for (const child of children) addPrim(crate, node, child);
}

function addProperty(crate, parent, prop) {
  const node = crate.childPath(parent, prop.name, true);
  if (prop.kind === "rel") {
    const fields = [["custom", inlined(T.Bool, 0)], ["variability", inlined(T.Variability, 1)]];
    if (prop.targets.length) fields.push(["targetPaths", crate.pathListOp("explicit", prop.targets)]);
    crate.spec(node, SPEC.Relationship, fields);
    return;
  }
  const fields = [
    ["typeName", crate.token(prop.typeName)],
    ["custom", inlined(T.Bool, 0)],
    ["variability", inlined(T.Variability, prop.uniform ? 1 : 0)],
    ...metadataFields(crate, prop.metadata),
  ];
  // As in the text writer, a connection replaces the default value.
  if (prop.connect !== undefined) fields.push(["connectionPaths", crate.pathListOp("explicit", [prop.connect])]);
  else if (prop.value !== undefined) fields.push(["default", crate.value(prop.typeName, prop.value)]);
  if (prop.timeSamples) fields.push(["timeSamples", crate.timeSamples(prop.typeName, prop.timeSamples)]);
  crate.spec(node, SPEC.Attribute, fields);
}

function metadataFields(crate, metadata) {
  return Object.entries(metadata).map(([key, value]) => {
    if (key === "variants") return ["variantSelection", crate.variantSelection(value)];
    const [, op = "explicit", name] = /^(?:(prepend|append|delete) )?(.+)$/.exec(key);
    return [FIELD_NAMES[name] ?? name, metadataValue(crate, name, op, value)];
  });
}

function metadataValue(crate, name, op, value) {
  if (typeof value === "boolean") return inlined(T.Bool, value ? 1 : 0);
  if (typeof value === "number") return crate.value(INT_FIELDS.has(name) ? "int" : "double", value);
  if (typeof value === "string") return crate.value(TOKEN_FIELDS.has(name) ? "token" : "string", value);
  if (Array.isArray(value)) return name === "variantSets" ? crate.stringListOp(op, value) : crate.tokenListOp(op, value);
  if (name === "references" && value && "path" in value) return crate.referenceListOp(op, value.path);
  throw new Error(`Unsupported metadata value: ${name} = ${JSON.stringify(value)}`);
}

// ---------- Crate tables ----------

/** A ValueRep: { hi, lo } halves of the 64-bit value. */
const inlined = (type, payload) => ({ hi: (INLINED | (type << 16)) >>> 0, lo: payload >>> 0 });

class Crate {
  constructor() {
    this.chunks = [new Uint8Array(BOOTSTRAP_SIZE)];
    this.size = BOOTSTRAP_SIZE;
    this.stored = new Map();    // content hash → stored values, to write equal values once
    this.tokens = new Map();
    this.strings = new Map();
    this.fields = new Map();
    this.fieldSets = new Map();
    this.fieldSetData = [];
    this.specs = [];
    this.pathCount = 0;
    // Properties are marked by a negated token index in PATHS, so index 0 must not be a name.
    this.root = this.newPath(this.tokenIndex("/"), false);
  }

  tokenIndex(s) { return internKey(this.tokens, String(s)); }
  stringIndex(s) {
    const token = this.tokenIndex(s);
    return internKey(this.strings, token);
  }

  // Paths are a tree of { index, token, isProperty, children }.
  newPath(token, isProperty) {
    return { index: this.pathCount++, token, isProperty, children: new Map() };
  }
  childPath(parent, name, isProperty = false) {
    const key = isProperty ? `.${name}` : name;
    let node = parent.children.get(key);
    if (!node) parent.children.set(key, (node = this.newPath(this.tokenIndex(name), isProperty)));
    return node;
  }
  /** Index of an absolute prim or property path ("/Root/Mesh", "/Root/Material.outputs:surface"). */
  pathIndex(path) {
    const [, primPath, property] = /^((?:\/[^/.{}[\]]+)+|\/)(?:\.([^/.{}[\]]+))?$/.exec(path) ?? [];
    if (!primPath) throw new Error(`Unsupported path in USDC output: ${path}`);
    let node = this.root;
    for (const name of primPath.split("/")) if (name) node = this.childPath(node, name);
    return (property ? this.childPath(node, property, true) : node).index;
  }

  /** @param {[string, {hi, lo}][]} fields */
  spec(node, type, fields) {
    const indices = fields.map(([name, rep]) => {
      const token = this.tokenIndex(name);
      return internKey(this.fields, `${token},${rep.hi},${rep.lo}`);
    });
    const key = indices.join();
    let start = this.fieldSets.get(key);
    if (start === undefined) {
      this.fieldSets.set(key, (start = this.fieldSetData.length));
      this.fieldSetData.push(...indices, END_OF_FIELD_SET);
    }
    this.specs.push({ path: node.index, fieldSet: start, type });
  }

  // ---------- Values ----------

  append(bytes) {
    const offset = this.size;
    this.chunks.push(bytes);
    this.size += bytes.length;
    return offset;
  }

  align8() {
    if (this.size % 8) this.append(new Uint8Array(8 - (this.size % 8)));
  }

  /** Store a value's bytes (or find an equal stored one) and return its ValueRep. */
  store(type, bytes, flags = 0) {
    const key = `${crc32(bytes)},${bytes.length}`;
    let candidates = this.stored.get(key);
    if (!candidates) this.stored.set(key, (candidates = []));
    let entry = candidates.find((c) => sameBytes(c.bytes, bytes));
    if (!entry) {
      this.align8();
      candidates.push((entry = { bytes, offset: this.append(bytes) }));
    }
    return { hi: (flags | (type << 16) | Math.floor(entry.offset / 2 ** 32)) >>> 0, lo: entry.offset >>> 0 };
  }

  token(s) { return inlined(T.Token, this.tokenIndex(s)); }

  /** An attribute value in the IR's conventions. */
  value(typeName, v) {
    const isArray = typeName.endsWith("[]");
    const base = isArray ? typeName.slice(0, -2) : typeName;
    const info = ATTR_TYPES[base];
    if (!info) throw new Error(`Unsupported attribute type in USDC output: ${typeName}`);
    const [type, kind, size] = info;
    const data = this.components(kind, isArray || size > 1 ? v : [v]);
    if (base.startsWith("quat")) realPartLast(data);
    if (isArray) return this.arrayValue(type, kind, size, data);
    return inlineValue(type, kind, size, data) ?? this.store(type, leBytes(data));
  }

  /** Flat IR values → a typed array of what the file stores. */
  components(kind, values) {
    const out = new TYPED_ARRAYS[kind](values.length);
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (kind === "string") out[i] = this.stringIndex(v);
      else if (kind === "token") out[i] = this.tokenIndex(v);
      else if (kind === "bool") out[i] = v ? 1 : 0;
      else if (kind === "half") out[i] = toHalf(finite(v));
      else if (kind === "int64" || kind === "uint64") out[i] = BigInt(Math.trunc(finite(v)));
      else out[i] = finite(v);
    }
    return out;
  }

  arrayValue(type, kind, size, data) {
    const count = data.length / size;
    if (!count) return { hi: (ARRAY | (type << 16)) >>> 0, lo: 0 };
    if (size === 1 && count >= MIN_COMPRESSED_ARRAY) {
      if (kind === "int" || kind === "uint") {
        return this.store(type, concat([u64(count), compressedInts(data)]), ARRAY | COMPRESSED);
      }
      // Whole-number floats (e.g. the weights of rigidly bound meshes) are stored as integers.
      if (kind === "float" && data.every((v) => (v | 0) === v)) {
        return this.store(type, concat([u64(count), new Uint8Array([0x69 /* i */]), compressedInts(data)]), ARRAY | COMPRESSED);
      }
    }
    return this.store(type, concat([u64(count), leBytes(data)]), ARRAY);
  }

  timeSamples(typeName, samples) {
    // Same time code precision as the text writer; the last of equal times wins, as in USDA.
    const byTime = new Map(samples.map(([time, v]) => [Number(time.toPrecision(10)), v]));
    const times = [...byTime.keys()].sort((a, b) => a - b);
    const timesRep = this.store(T.DoubleVector, concat([u64(times.length), leBytes(new Float64Array(times))]));
    const reps = times.map((t) => this.value(typeName, byTime.get(t)));
    // Each part starts with the distance to its data, which follows immediately.
    return this.store(T.TimeSamples, concat([u64(8), repBytes([timesRep]), u64(8), u64(reps.length), repBytes(reps)]));
  }

  tokenVector(names) {
    return this.store(T.TokenVector, indexVector(names.map((n) => this.tokenIndex(n))));
  }
  tokenListOp(op, items) {
    return this.listOp(T.TokenListOp, op, indexVector(items.map((s) => this.tokenIndex(s))));
  }
  stringListOp(op, items) {
    return this.listOp(T.StringListOp, op, indexVector(items.map((s) => this.stringIndex(s))));
  }
  pathListOp(op, paths) {
    return this.listOp(T.PathListOp, op, indexVector(paths.map((p) => this.pathIndex(p))));
  }
  /** One internal reference: no asset path, identity layer offset, no custom data. */
  referenceListOp(op, path) {
    const reference = [
      leBytes(new Uint32Array([this.stringIndex(""), this.pathIndex(path)])),
      leBytes(new Float64Array([0, 1])),
      u64(0),
    ];
    return this.listOp(T.ReferenceListOp, op, concat([u64(1), ...reference]));
  }
  listOp(type, op, items) {
    const header = { explicit: 0x01 | 0x02, delete: 0x08, prepend: 0x20, append: 0x40 }[op];
    return this.store(type, concat([new Uint8Array([header]), items]));
  }
  variantSelection(selection) {
    const pairs = Object.entries(selection).sort(([a], [b]) => (a < b ? -1 : 1));
    const indices = pairs.flat().map((s) => this.stringIndex(s));
    return this.store(T.VariantSelectionMap, concat([u64(pairs.length), leBytes(new Uint32Array(indices))]));
  }

  // ---------- Sections ----------

  finish() {
    const toc = [];
    const section = (name, parts) => {
      this.align8();
      const bytes = concat(parts);
      toc.push({ name, start: this.append(bytes), size: bytes.length });
    };

    const text = new TextEncoder().encode([...this.tokens.keys()].map((t) => `${t}\0`).join(""));
    section("TOKENS", [u64(this.tokens.size), u64(text.length), sized(compressed(text))]);
    section("STRINGS", [indexVector([...this.strings.keys()])]);

    const names = [];
    const reps = [];
    for (const key of this.fields.keys()) {
      const [token, hi, lo] = key.split(",").map(Number);
      names.push(token);
      reps.push({ hi, lo });
    }
    section("FIELDS", [u64(names.length), compressedInts(names), sized(compressed(repBytes(reps)))]);
    section("FIELDSETS", [u64(this.fieldSetData.length), compressedInts(this.fieldSetData)]);

    const paths = this.encodePaths();
    section("PATHS", [
      u64(this.pathCount), u64(this.pathCount),
      compressedInts(paths.indices), compressedInts(paths.tokens), compressedInts(paths.jumps),
    ]);
    section("SPECS", [
      u64(this.specs.length),
      compressedInts(this.specs.map((s) => s.path)),
      compressedInts(this.specs.map((s) => s.fieldSet)),
      compressedInts(this.specs.map((s) => s.type)),
    ]);

    this.align8();
    const tocOffset = this.append(concat([u64(toc.length), ...toc.map(({ name, start, size }) => {
      const nameBytes = new Uint8Array(SECTION_NAME_SIZE);
      nameBytes.set(new TextEncoder().encode(name));
      return concat([nameBytes, u64(start), u64(size)]);
    })]));

    const bootstrap = this.chunks[0];
    bootstrap.set(new TextEncoder().encode("PXR-USDC"));
    bootstrap.set(VERSION, 8);
    bootstrap.set(u64(tocOffset), 16);
    return concat(this.chunks);
  }

  /**
   * Depth-first list of the path tree. jump: -2 = no child and no next sibling, -1 = child only,
   * 0 = next sibling only, n > 0 = both, with the sibling n entries further (the child is next).
   */
  encodePaths() {
    const indices = [];
    const tokens = [];
    const jumps = [];
    // An explicit stack: glTF hierarchies may be deep.
    const stack = [{ node: this.root, hasSibling: false, siblingOf: -1 }];
    while (stack.length) {
      const { node, hasSibling, siblingOf } = stack.pop();
      const at = indices.length;
      if (siblingOf >= 0 && jumps[siblingOf] > 0) jumps[siblingOf] = at - siblingOf;
      indices.push(node.index);
      tokens.push(node.isProperty ? -node.token : node.token);
      const children = [...node.children.values()];
      jumps.push(children.length ? (hasSibling ? 1 : -1) : (hasSibling ? 0 : -2));
      // The next sibling is visited after this node's subtree; it completes our jump then.
      const next = stack.at(-1);
      if (hasSibling) next.siblingOf = at;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], hasSibling: i < children.length - 1, siblingOf: -1 });
      }
    }
    return { indices, tokens, jumps };
  }
}

// ---------- Encoding helpers ----------

/** Index of a key in insertion order, added on first use. */
function internKey(map, key) {
  let index = map.get(key);
  if (index === undefined) map.set(key, (index = map.size));
  return index;
}

/** The ValueRep of a scalar / tuple that fits in it, or null. */
function inlineValue(type, kind, size, data) {
  if (size === 1) {
    if (kind === "int64" || kind === "uint64") return null;
    if (kind === "double") {
      const f = new Float32Array(data);
      return f[0] === data[0] ? inlined(type, new Uint32Array(f.buffer)[0]) : null;
    }
    if (kind === "float") return inlined(type, new Uint32Array(data.buffer)[0]);
    return inlined(type, data[0]);
  }
  if (kind === "half") return size === 2 ? inlined(type, data[0] | (data[1] << 16)) : null;
  if (type >= ATTR_TYPES.quatd[0] && type <= ATTR_TYPES.quath[0]) return null;
  // Vectors of small integers, and diagonal matrices of them: one int8 per component.
  const isMatrix = type >= ATTR_TYPES.matrix2d[0] && type <= ATTR_TYPES.matrix4d[0];
  const rows = isMatrix ? Math.sqrt(size) : size;
  let payload = 0;
  for (let i = 0; i < size; i++) {
    const v = data[i];
    const row = isMatrix ? i / (rows + 1) : i;
    if (!Number.isInteger(row)) {
      if (v !== 0) return null;
    } else {
      if (!Number.isInteger(v) || v < -128 || v > 127) return null;
      payload |= (v & 0xff) << (8 * row);
    }
  }
  return inlined(type, payload);
}

/** Quaternions are (w, x, y, z) in the IR and (x, y, z, w) in the file. */
function realPartLast(q) {
  for (let i = 0; i < q.length; i += 4) {
    const w = q[i];
    q.copyWithin(i, i + 1, i + 4);
    q[i + 3] = w;
  }
}

/** As in the text writer, values USD cannot use become 0. */
const finite = (v) => (Number.isFinite(v) ? v : 0);

/** Number → IEEE half bits, rounding to nearest even; too large values become infinity. */
export function toHalf(v) {
  const sign = v < 0 || Object.is(v, -0) ? 0x8000 : 0;
  const a = Math.abs(v);
  if (a >= 65520) return sign | 0x7c00;
  // Steps of 2^(e-10) for normal numbers in [2^e, 2^(e+1)), of 2^-24 for subnormal ones.
  let e = -14;
  while (e < 15 && a >= 2 ** (e + 1)) e++;
  const scaled = a / 2 ** (e - 10);
  let m = Math.floor(scaled);
  const rest = scaled - m;
  if (rest > 0.5 || (rest === 0.5 && m & 1)) m++;
  // m includes the implicit bit (1024) for normal numbers; a carry moves into the exponent.
  return sign | (((e + 14) << 10) + m);
}

/** A 64-bit little-endian integer below 2^53. */
function u64(n) {
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, n >>> 0, true);
  dv.setUint32(4, Math.floor(n / 2 ** 32), true);
  return out;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** The bytes of a typed array, little-endian. */
function leBytes(typed) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  if (LITTLE_ENDIAN || typed.BYTES_PER_ELEMENT === 1) return bytes;
  const out = bytes.slice();
  for (let i = 0; i < out.length; i += typed.BYTES_PER_ELEMENT) out.subarray(i, i + typed.BYTES_PER_ELEMENT).reverse();
  return out;
}

const indexVector = (indices) => concat([u64(indices.length), leBytes(new Uint32Array(indices))]);

function repBytes(reps) {
  const words = new Uint32Array(reps.length * 2);
  reps.forEach(({ hi, lo }, i) => { words[2 * i] = lo; words[2 * i + 1] = hi; });
  return leBytes(words);
}

const sized = (bytes) => concat([u64(bytes.length), bytes]);

/** LZ4 data behind a chunk count; 0 = a single block. */
const compressed = (bytes) => concat([new Uint8Array(1), lz4Compress(bytes)]);

/**
 * 32-bit integers: differences to the previous value, with a 2-bit code each (0 = the most
 * common difference, 1 / 2 / 3 = 8 / 16 / 32 bits follow), then LZ4. Size first.
 */
function compressedInts(values) {
  const n = values.length;
  const deltas = new Int32Array(n);
  const counts = new Map();
  let previous = 0;
  let common = 0;
  let commonCount = 0;
  for (let i = 0; i < n; i++) {
    deltas[i] = values[i] - previous; // wraps to 32 bits
    previous = values[i];
    const c = (counts.get(deltas[i]) ?? 0) + 1;
    counts.set(deltas[i], c);
    if (c > commonCount) { commonCount = c; common = deltas[i]; }
  }
  const codesSize = Math.ceil(n / 4);
  const out = new Uint8Array(4 + codesSize + n * 4);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, common, true);
  let o = 4 + codesSize;
  for (let i = 0; i < n; i++) {
    const d = deltas[i];
    let code = 0;
    if (d === common) code = 0;
    else if (d >= -128 && d <= 127) { code = 1; dv.setInt8(o, d); o += 1; }
    else if (d >= -32768 && d <= 32767) { code = 2; dv.setInt16(o, d, true); o += 2; }
    else { code = 3; dv.setInt32(o, d, true); o += 4; }
    out[4 + (i >> 2)] |= code << (2 * (i & 3));
  }
  return sized(compressed(out.subarray(0, o)));
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

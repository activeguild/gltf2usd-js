// Public API: works in browsers and Node (ESM).
import { parseGLB, parseGltf, GltfAsset, resolveResource, DataUnavailableError } from "./glb.js";
import { GltfValidationError, DEFAULT_LIMITS, resolveLimits } from "./validate.js";
import { gltfToStage } from "./convert.js";
import { writeUsda } from "./usda.js";
import { writeUsdc } from "./usdc.js";
import { packUsdz, UsdzLimitError } from "./usdz.js";
import { Layer, Prim } from "./ir.js";
import { imagesToConvert, browserImageConverter, isUsdzImage } from "./images.js";

export {
  parseGLB, parseGltf, GltfAsset, resolveResource, gltfToStage, writeUsda, writeUsdc, packUsdz, Layer, Prim,
  GltfValidationError, DataUnavailableError, DEFAULT_LIMITS, UsdzLimitError, browserImageConverter,
};

// The original names, from when only GLB was accepted. They are the same functions as
// toUsda / toUsdz / toUsdaAsync / toUsdzAsync and stay supported (issue #3).
export { toUsda as glbToUsda, toUsdz as glbToUsdz, toUsdaAsync as glbToUsdaAsync, toUsdzAsync as glbToUsdzAsync };

/** GltfAsset → { usda, files }: gltfToStage (glTF → USD IR) followed by writeUsda (IR → text). */
export function gltfToUsda(asset, options = {}) {
  const { layer, files } = gltfToStage(asset, options);
  return { usda: writeUsda(layer), files };
}

/**
 * glTF → { usda: string, files: {name, bytes}[] }
 *
 * input: GLB or .gltf bytes (ArrayBuffer | Uint8Array), .gltf JSON text (string),
 *   or an already parsed glTF JSON object.
 * options.resources: files referenced by non-data: uris (external .bin / images),
 *   as a Map or object keyed by uri, or a function (uri) => bytes. Lookup tries the
 *   uri as written, percent-decoded, and its bare file name.
 * options.onWarning(msg): called once per kind of glTF data that was dropped
 *   (unsupported extensions, primitive modes, animations, unresolvable images, ...).
 * options.texturePrefix: folder for packaged textures (default "textures/").
 * options.instancing: meshes used by several nodes become instanceable references
 *   to a prototype under /Root/Meshes (default true; false duplicates them).
 * options.animation: index or name of the glTF animation to convert (default 0).
 *   USD has one timeline, so only one animation is written.
 * options.animationMode: "skeleton" (default) writes node animation as UsdSkel
 *   (animated subtrees become joints, meshes bound rigidly), which AR Quick Look-style
 *   viewers play; "xform" writes time-sampled translate / orient / scale xformOps.
 * options.doubleSided: "attribute" (default) writes double-sided materials as USD
 *   doubleSided, which Quick Look / AR Quick Look ignore; "faces" instead adds a reversed
 *   copy of each triangle (normals per face corner, negated on the back faces).
 * options.layerFormat: root layer of the USDZ, "usda" (default) or "usdc" (binary: smaller, full
 *   float precision, required by Reality Converter). Only toUsdz / toUsdzAsync use it.
 * options.limits: resource limits, e.g. { maxInputBytes, maxAccessorValues, maxNodeDepth }
 *   (defaults in DEFAULT_LIMITS; Infinity disables one). maxInputBytes applies to GLB / glTF
 *   bytes, to JSON text (its UTF-8 size) and to each external buffer from options.resources;
 *   an already parsed glTF object has no byte size, so only the other limits apply to it.
 *
 * Invalid input (not glTF 2.0, references or byte ranges out of bounds, limits exceeded)
 * throws GltfValidationError with the offending index in the message.
 */
export function toUsda(input, options = {}) {
  return gltfToUsda(openAsset(input, options), options);
}

/** Same input and options as toUsda → { usdc: Uint8Array, files }: binary USD (Crate). */
export function toUsdc(input, options = {}) {
  const { layer, files } = gltfToStage(openAsset(input, options), options);
  return { usdc: writeUsdc(layer), files };
}

/** Same input and options as toUsda → USDZ bytes (Uint8Array). */
export function toUsdz(input, options = {}) {
  const root = rootLayer(options);
  return packStage(gltfToStage(openAsset(input, options), options), root);
}

/**
 * Like toUsda, but first converts texture images that USDZ cannot hold (e.g. WebP from
 * EXT_texture_webp) to PNG / JPEG:
 * options.convertImage(bytes, mimeType) → Promise<{ bytes, mimeType: "image/png" | "image/jpeg" } | null>.
 * The default uses the browser (createImageBitmap + OffscreenCanvas; see images.js); in Node
 * pass your own (e.g. one built on an image library). Images it cannot convert are dropped
 * with a warning, as in toUsda.
 */
export async function toUsdaAsync(input, options = {}) {
  const { layer, files } = await toStageAsync(input, options);
  return { usda: writeUsda(layer), files };
}

/** Same input and options as toUsdaAsync → { usdc: Uint8Array, files }. */
export async function toUsdcAsync(input, options = {}) {
  const { layer, files } = await toStageAsync(input, options);
  return { usdc: writeUsdc(layer), files };
}

/** Same input and options as toUsdaAsync → USDZ bytes (Uint8Array). */
export async function toUsdzAsync(input, options = {}) {
  const root = rootLayer(options);
  return packStage(await toStageAsync(input, options), root);
}

/** gltfToStage after converting the images USDZ cannot hold. */
async function toStageAsync(input, options) {
  const asset = openAsset(input, options);
  const convert = options.convertImage ?? browserImageConverter;
  const imageOverrides = new Map();
  for (const index of imagesToConvert(asset)) {
    const img = asset.imageBytes(index);
    let result = null;
    try {
      result = await convert(img.bytes, img.mimeType);
    } catch (e) {
      options.onWarning?.(`Image ${index} (${img.mimeType}) could not be converted: ${e.message}`);
    }
    if (isUsdzImage(result)) imageOverrides.set(index, result);
  }
  return gltfToStage(asset, { ...options, imageOverrides });
}

/**
 * Format and file name of the USDZ root layer. A layerName ending in .usdc selects USDC by
 * itself; .usd fits both formats. USD picks its reader by extension, so a name that
 * contradicts the format would make an unreadable package.
 */
function rootLayer({ layerFormat, layerName }) {
  if (layerFormat !== undefined && layerFormat !== "usda" && layerFormat !== "usdc") {
    throw new Error(`options.layerFormat must be "usda" or "usdc", not ${JSON.stringify(layerFormat)}`);
  }
  const extension = /\.(usd[ac])$/i.exec(layerName ?? "")?.[1].toLowerCase();
  const format = layerFormat ?? extension ?? "usda";
  if (extension && extension !== format) {
    throw new Error(`options.layerName ${JSON.stringify(layerName)} does not match layerFormat "${format}"`);
  }
  return { format, name: layerName ?? `model.${format}` };
}

function packStage({ layer, files }, { format, name }) {
  const bytes = format === "usdc" ? writeUsdc(layer) : new TextEncoder().encode(writeUsda(layer));
  return packUsdz([{ name, bytes }, ...files]);
}

function openAsset(input, options) {
  return new GltfAsset(parseInput(input, options), { resources: options.resources, limits: options.limits });
}

function parseInput(input, { limits } = {}) {
  if (typeof input === "string") {
    // maxInputBytes counts UTF-8 bytes (what the text would be as a file). A JS string's
    // UTF-8 size is between its length and 3 × its length, so most strings skip encoding.
    const max = resolveLimits(limits).maxInputBytes;
    if (input.length * 3 > max) {
      const bytes = input.length > max ? input.length : new TextEncoder().encode(input).length;
      if (bytes > max) throw new GltfValidationError(`glTF JSON text is ${input.length > max ? "at least " : ""}${bytes} bytes (UTF-8), more than limits.maxInputBytes (${max})`);
    }
    try {
      return { json: JSON.parse(input), bin: null };
    } catch (e) {
      throw new GltfValidationError(`glTF JSON text is not valid JSON (${e.message})`);
    }
  }
  if (input instanceof ArrayBuffer) return parseGltf(input, { limits });
  if (ArrayBuffer.isView(input)) {
    return parseGltf(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength), { limits });
  }
  if (input && typeof input === "object" && input.asset) return { json: input, bin: null };
  throw new Error("Expected GLB / glTF bytes (ArrayBuffer or Uint8Array), glTF JSON text, or a glTF object");
}

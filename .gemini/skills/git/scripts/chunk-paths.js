import { Buffer } from "node:buffer";

/** Maximum number of paths passed to a single `git add` invocation. */
export const STAGE_CHUNK_SIZE = 100;

/**
 * Maximum argv bytes the paths of a single `git add` invocation may use. The OS limit
 * (ARG_MAX) covers argv plus the environment and is 1 MiB on macOS and usually 2 MiB on
 * Linux, so 64 KiB leaves ample headroom for the environment and the fixed git arguments.
 */
export const STAGE_CHUNK_MAX_BYTES = 64 * 1024;

/**
 * Splits paths into chunks bounded both by count and by argv byte size, so that deep or
 * unusually long paths cannot push a single `git add` past ARG_MAX (E2BIG). Each path
 * costs its UTF-8 length plus a NUL terminator and an argv pointer slot. A path that is
 * larger than the byte budget on its own still gets a chunk to itself.
 * @param {Array<string>} paths
 * @param {object} [options]
 * @param {number} [options.maxCount]
 * @param {number} [options.maxBytes]
 * @returns {Array<Array<string>>}
 */
export function chunkPaths(
  paths,
  { maxCount = STAGE_CHUNK_SIZE, maxBytes = STAGE_CHUNK_MAX_BYTES } = {},
) {
  const chunks = [];
  let current = [];
  let bytes = 0;
  for (const p of paths) {
    const size = Buffer.byteLength(p) + 1 + 8;
    if (
      current.length > 0 &&
      (current.length >= maxCount || bytes + size > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(p);
    bytes += size;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

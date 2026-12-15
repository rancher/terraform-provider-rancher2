#!/usr/bin/env node
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { isMainModule } from "./is-main-module.js";

const deflateRawAsync = promisify(zlib.deflateRaw);

export const USAGE = `
Usage: package-skill.js <skill-dir> [output-dir]

Packages a skill directory into <output-dir>/<skill-name>.skill (a ZIP archive).

Arguments:
  skill-dir                     Skill directory containing SKILL.md
  output-dir                    Directory for the archive (default: the parent of skill-dir)

Options:
  -h, --help                    Show this help message

Entries are sorted by name independent of the locale and keep their Unix permission bits. Symlinks,
.DS_Store, and editor backup files ending in "~" are skipped. Packaging fails if SKILL.md
still contains a TODO placeholder. Use "--" before a directory name that starts with "-".
`.trim();

/**
 * Parses command-line arguments for package-skill.
 * @param {Array<string>} args
 * @returns {{help: boolean, skillDir: string, outputDir: string, error?: string}}
 */
export function parsePackageArgs(args = []) {
  const options = { help: false, skillDir: "", outputDir: "" };
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }
    if (arg.startsWith("-")) {
      options.error = `Unknown option: ${arg}`;
      return options;
    }
    positionals.push(arg);
  }
  if (positionals.length === 0) {
    options.error = "A skill directory is required.";
    return options;
  }
  if (positionals.length > 2) {
    options.error = `Unexpected argument: '${positionals[2]}'`;
    return options;
  }
  [options.skillDir, options.outputDir = ""] = positionals;
  return options;
}

/**
 * Calculates DOS date and time for ZIP header from Date object.
 * @param {Date} date
 * @returns {{dosTime: number, dosDate: number}}
 */
function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Creates a ZIP buffer from a directory recursively using async I/O.
 * @param {string} sourceDir
 * @returns {Promise<Buffer>}
 */
export async function zipDirectory(sourceDir) {
  const entries = [];

  async function walk(dir, relPath = "") {
    const files = await fs.readdir(dir, { withFileTypes: true });
    // Sort by UTF-16 code unit order, which unlike localeCompare does not depend on the host locale
    files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const f of files) {
      if (f.name === ".DS_Store" || f.name.endsWith("~")) {
        continue;
      }
      const fullPath = path.join(dir, f.name);
      const entryRelPath = relPath ? `${relPath}/${f.name}` : f.name;

      if (f.isDirectory()) {
        await walk(fullPath, entryRelPath);
      } else if (f.isFile()) {
        const [data, stat] = await Promise.all([
          fs.readFile(fullPath),
          fs.stat(fullPath),
        ]);
        entries.push({
          name: entryRelPath.replace(/\\/g, "/"),
          data,
          mtime: stat.mtime,
          mode: stat.mode,
        });
      }
    }
  }

  await walk(sourceDir);

  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const entry of entries) {
    const fileNameBuf = Buffer.from(entry.name, "utf8");
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    const uncompressed = entry.data;
    const crc = zlib.crc32(uncompressed);

    // Compress with deflateRaw asynchronously
    const compressed = await deflateRawAsync(uncompressed);
    const useDeflate = compressed.length < uncompressed.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? compressed : uncompressed;
    const compSize = body.length;
    const uncompSize = uncompressed.length;

    // Local Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30 + fileNameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10); // last mod file time
    localHeader.writeUInt16LE(dosDate, 12); // last mod file date
    localHeader.writeUInt32LE(crc, 14); // crc-32
    localHeader.writeUInt32LE(compSize, 18); // compressed size
    localHeader.writeUInt32LE(uncompSize, 22); // uncompressed size
    localHeader.writeUInt16LE(fileNameBuf.length, 26); // file name length
    localHeader.writeUInt16LE(0, 28); // extra field length
    fileNameBuf.copy(localHeader, 30);

    const localChunk = Buffer.concat([localHeader, body]);
    localHeaders.push(localChunk);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46 + fileNameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (Unix host, 2.0) so unzip honors the mode bits
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // bit flag
    centralHeader.writeUInt16LE(method, 10); // compression method
    centralHeader.writeUInt16LE(dosTime, 12); // last mod file time
    centralHeader.writeUInt16LE(dosDate, 14); // last mod file date
    centralHeader.writeUInt32LE(crc, 16); // crc-32
    centralHeader.writeUInt32LE(compSize, 20); // compressed size
    centralHeader.writeUInt32LE(uncompSize, 24); // uncompressed size
    centralHeader.writeUInt16LE(fileNameBuf.length, 28); // file name length
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(
      ((0o100000 | (entry.mode & 0o777)) << 16) >>> 0,
      38,
    ); // external attrs (regular file + mode)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header
    fileNameBuf.copy(centralHeader, 46);

    centralHeaders.push(centralHeader);
    offset += localChunk.length;
  }

  const centralDirOffset = offset;
  const centralDirBuffer = Buffer.concat(centralHeaders);
  const centralDirSize = centralDirBuffer.length;

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // number of central dir records on this disk
  eocd.writeUInt16LE(entries.length, 10); // total number of central dir records
  eocd.writeUInt32LE(centralDirSize, 12); // size of central directory
  eocd.writeUInt32LE(centralDirOffset, 16); // offset of start of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localHeaders, centralDirBuffer, eocd]);
}

/**
 * Packages a skill directory into a .skill file asynchronously.
 * @param {string} skillDir
 * @param {string} outputDir
 * @returns {Promise<string>} Path to packaged .skill file
 */
export async function packageSkill(skillDir, outputDir) {
  const skillName = path.basename(skillDir);
  const skillMdPath = path.join(skillDir, "SKILL.md");

  try {
    await fs.access(skillMdPath);
  } catch {
    throw new Error(`SKILL.md not found in ${skillDir}`);
  }

  const content = await fs.readFile(skillMdPath, "utf8");
  if (content.includes("TODO")) {
    throw new Error(`Unresolved TODO found in ${skillMdPath}`);
  }

  const zipBuf = await zipDirectory(skillDir);
  const outputPath = path.join(outputDir, `${skillName}.skill`);
  await fs.writeFile(outputPath, zipBuf);
  return outputPath;
}

async function main() {
  const options = parsePackageArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.error) {
    console.error(`Error: ${options.error}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  const skillDir = path.resolve(options.skillDir);
  const outputDir = options.outputDir
    ? path.resolve(options.outputDir)
    : path.dirname(skillDir);

  try {
    const out = await packageSkill(skillDir, outputDir);
    console.log(`✅ Successfully packaged skill to: ${out}`);
  } catch (err) {
    console.error(`❌ Error packaging skill: ${err.message}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Reads an untrusted zip in memory; nothing is ever written to disk from it. Written here instead of using a
// library because the checks below need the central directory's raw fields (fflate, for one, does not expose the
// symlink bit), and node:zlib's maxOutputLength gives a hard stop on decompression bombs.
import { crc32, inflateRawSync } from "node:zlib";
import { PackError, wantedFile, type PackFiles, type ReadLimits, DEFAULT_LIMITS } from "./sources.js";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Reject a name that could leave the extraction root. One such entry means the whole archive is refused. */
export function assertSafeEntryName(name: string): void {
  if (name.includes("\0")) throw new PackError("Archive refused: an entry name contains a NUL byte.");
  if (name.includes("\\")) throw new PackError(`Archive refused: entry "${name}" uses a backslash path.`);
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new PackError(`Archive refused: entry "${name}" is an absolute path.`);
  if (name.split("/").includes("..")) throw new PackError(`Archive refused: entry "${name}" climbs out of the archive (path traversal).`);
}

export function readZip(zip: Buffer, limits: ReadLimits = DEFAULT_LIMITS): PackFiles {
  if (zip.length > limits.maxArchiveBytes) throw new PackError(`Archive refused: ${zip.length} bytes is over the ${limits.maxArchiveBytes}-byte limit.`);
  // End-of-central-directory record: last 22 bytes, plus up to 64 KiB of comment.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new PackError("Not a zip archive (no end-of-central-directory record).");
  const count = zip.readUInt16LE(eocd + 10);
  const dirOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new PackError("Archive refused: zip64 archives are not supported.");
  if (count > limits.maxFiles) throw new PackError(`Archive refused: ${count} entries is over the ${limits.maxFiles}-file limit.`);

  const out: PackFiles = { files: [], warnings: [], skipped: 0 };
  let total = 0;
  let at = dirOffset;
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL) throw new PackError("Archive refused: damaged central directory.");
    const madeBy = zip.readUInt16LE(at + 4) >> 8;
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const [nameLen, extraLen, commentLen] = [zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32)];
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const localAt = zip.readUInt32LE(at + 42);
    if (at + 46 + nameLen > zip.length) throw new PackError("Archive refused: damaged central directory.");
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;

    assertSafeEntryName(name);
    if (name.endsWith("/")) continue;
    if (madeBy === 3 && (mode & S_IFMT) === S_IFLNK) {
      out.warnings.push(`Skipped symlink "${name}" (links are never followed).`);
      continue;
    }
    if (!wantedFile(name)) {
      out.skipped++;
      continue;
    }
    if (size > limits.maxFileBytes) {
      out.warnings.push(`Skipped "${name}": ${size} bytes is over the ${limits.maxFileBytes}-byte file limit.`);
      continue;
    }
    total += size;
    if (total > limits.maxTotalBytes) throw new PackError(`Archive refused: over ${limits.maxTotalBytes} bytes once unpacked.`);
    if (flags & 1) throw new PackError(`Archive refused: "${name}" is encrypted.`);
    if (method !== 0 && method !== 8) throw new PackError(`Archive refused: "${name}" uses compression method ${method}.`);
    if (localAt + 30 > zip.length || zip.readUInt32LE(localAt) !== LOCAL) throw new PackError(`Archive refused: damaged entry "${name}".`);
    const start = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    if (start + packed > zip.length) throw new PackError(`Archive refused: damaged entry "${name}".`);
    const raw = zip.subarray(start, start + packed);
    let data: Buffer;
    try {
      // The header's size may lie; the output limit is what actually stops a bomb.
      data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: size + 1 });
    } catch {
      throw new PackError(`Archive refused: "${name}" does not unpack to its stated ${size} bytes.`);
    }
    if (data.length !== size || crc32(data) !== crc) throw new PackError(`Archive refused: "${name}" does not match its stated size or checksum.`);
    out.files.push({ path: name, data });
  }
  return out;
}

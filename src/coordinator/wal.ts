/**
 * Byte-level preflight for the WAL in a stable, private database snapshot.
 * SQLite recovers only a valid prefix and may otherwise expose the checkpointed
 * main file as healthy. This check prevents a subsequent source open from
 * silently dropping an unverified suffix.
 *
 * Format and recovery references:
 * https://www.sqlite.org/fileformat2.html#walformat
 * https://www.sqlite.org/walformat.html#recovery
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
const FORMAT_VERSION = 3007000;
const LITTLE_ENDIAN_MAGIC = 0x377f0682;
const BIG_ENDIAN_MAGIC = 0x377f0683;
const MAX_PAGE_NUMBER = 0xfffffffe;

export interface WalMainHeader {
  pageSize: number;
  walMode: boolean;
}

export class WalValidationError extends Error {
  constructor(readonly reason: "corrupt" | "wal-unverified") {
    super(reason);
    this.name = "WalValidationError";
  }
}

type Checksum = [first: number, second: number];

/** Append paired words, wrapping each addition to unsigned 32 bits. */
function updateChecksum(
  sum: Checksum,
  data: Buffer,
  start: number,
  end: number,
  littleEndian: boolean,
): void {
  const words = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let [first, second] = sum;
  for (let offset = start; offset < end; offset += 8) {
    first = (first + words.getUint32(offset, littleEndian) + second) >>> 0;
    second = (second + words.getUint32(offset + 4, littleEndian) + first) >>> 0;
  }
  sum[0] = first;
  sum[1] = second;
}

function hasChecksum(
  data: Buffer,
  offset: number,
  [first, second]: Checksum,
): boolean {
  // The stored checksum words are big-endian for both magic values.
  return (
    data.readUInt32BE(offset) === first &&
    data.readUInt32BE(offset + 4) === second
  );
}

/** Read a complete header or frame using bounded buffers, including short reads. */
function readExactly(file: number, buffer: Buffer, position: number): void {
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(
      file,
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (count === 0) throw new WalValidationError("wal-unverified");
    offset += count;
  }
}

/**
 * A zero-byte file and a valid header with no frames are possible WAL states.
 * Complete current-generation frames must match the rolling checksum even
 * after the last commit marker. SQLite then chooses the last valid commit.
 * After a reset, old frames may still occupy the tail. A different salt or
 * short tail cannot reliably distinguish leftovers from damage to this WAL,
 * so F0 stops without opening the original or attempting to trim its contents.
 */
export function verifyWal(path: string, main: WalMainHeader): void {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) {
      throw new WalValidationError("wal-unverified");
    }
    if (stat.size === 0) return;
    if (!main.walMode || stat.size < HEADER_BYTES) {
      throw new WalValidationError("corrupt");
    }

    const header = Buffer.alloc(HEADER_BYTES);
    readExactly(file, header, 0);
    const magic = header.readUInt32BE(0);
    if (magic !== LITTLE_ENDIAN_MAGIC && magic !== BIG_ENDIAN_MAGIC) {
      throw new WalValidationError("corrupt");
    }
    const littleEndian = magic === LITTLE_ENDIAN_MAGIC;
    const sum: Checksum = [0, 0];
    updateChecksum(sum, header, 0, 24, littleEndian);
    if (!hasChecksum(header, 24, sum)) {
      throw new WalValidationError("corrupt");
    }
    if (header.readUInt32BE(4) !== FORMAT_VERSION) {
      throw new WalValidationError("wal-unverified");
    }
    const pageSize = header.readUInt32BE(8);
    if (
      pageSize !== main.pageSize ||
      pageSize < 512 ||
      pageSize > 65536 ||
      (pageSize & (pageSize - 1)) !== 0
    ) {
      throw new WalValidationError("corrupt");
    }

    const salt = header.readBigUInt64BE(16);
    const frame = Buffer.alloc(FRAME_HEADER_BYTES + pageSize);
    let position = HEADER_BYTES;
    for (; position <= stat.size - frame.length; position += frame.length) {
      readExactly(file, frame, position);
      if (frame.readBigUInt64BE(8) !== salt)
        throw new WalValidationError("wal-unverified");
      const page = frame.readUInt32BE(0);
      const commitPages = frame.readUInt32BE(4); // Zero means no commit on this frame.
      if (
        page === 0 ||
        page > MAX_PAGE_NUMBER ||
        commitPages > MAX_PAGE_NUMBER
      ) {
        throw new WalValidationError("corrupt");
      }
      updateChecksum(sum, frame, 0, 8, littleEndian);
      updateChecksum(
        sum,
        frame,
        FRAME_HEADER_BYTES,
        frame.length,
        littleEndian,
      );
      if (!hasChecksum(frame, 16, sum)) throw new WalValidationError("corrupt");
    }
    if (position !== stat.size) throw new WalValidationError("wal-unverified");
  } finally {
    closeSync(file);
  }
}

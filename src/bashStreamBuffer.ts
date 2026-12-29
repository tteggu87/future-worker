import { decodeBashOutput } from "./bashEnv.js";

export const STREAM_HEAD_BYTES = 4 * 1024;
export const STREAM_TAIL_BYTES = 28 * 1024;
export const SEAM_SNAP_WINDOW = 512;

// Redact an unclosed secret assignment/field truncated right at the head seam.
const UNCLOSED_SEAM_SECRET = /(["']?[A-Za-z0-9_]{0,64}(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Za-z0-9_]{0,64}["']?\s*[:=]\s*)[^\r\n]*$/i;

function isUtf16Stream(head: Buffer): boolean {
  if (head.length >= 2) {
    if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) {
      return true;
    }
  }
  if (head.length >= 4 && head.length % 2 === 0) {
    let oddNuls = 0;
    let evenNuls = 0;
    const sampleLen = Math.min(head.length, 512) & ~1;
    for (let i = 0; i < sampleLen; i += 2) {
      if (head[i] === 0) evenNuls += 1;
      if (head[i + 1] === 0) oddNuls += 1;
    }
    const threshold = Math.max(2, Math.floor(sampleLen / 8));
    if ((oddNuls >= threshold && oddNuls > evenNuls * 2) || (evenNuls >= threshold && evenNuls > oddNuls * 2)) {
      return true;
    }
  }
  return false;
}

export function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (!buf.length) return buf;
  // Walk back at most 3 continuation bytes (10xxxxxx) to inspect the lead byte.
  let i = buf.length - 1;
  let continuations = 0;
  while (i >= 0 && continuations < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
    continuations += 1;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i]!;
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  const actual = buf.length - i;
  return actual < expected ? buf.subarray(0, i) : buf;
}

function skipLeadingUtf8Continuations(buf: Buffer): Buffer {
  let offset = 0;
  while (offset < buf.length && offset < 3 && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  return buf.subarray(offset);
}

function isSeamDelimiterByte(byte: number): boolean {
  // Whitespace (\t, \n, \r, space) or structural JSON/kv separators (',', ';', '}', ']').
  return byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x20 ||
    byte === 0x2c || byte === 0x3b || byte === 0x7d || byte === 0x5d;
}

function trimHeadSeamFragment(headBytes: Buffer, snapWindow: number): Buffer {
  const minIndex = Math.max(0, headBytes.length - snapWindow);
  for (let i = headBytes.length - 1; i >= minIndex; i -= 1) {
    if (isSeamDelimiterByte(headBytes[i]!)) {
      return headBytes.subarray(0, i + 1);
    }
  }
  // If a longer unbroken token/assignment spans past snapWindow, fall back to any earlier delimiter in head.
  for (let i = minIndex - 1; i >= 0; i -= 1) {
    if (isSeamDelimiterByte(headBytes[i]!)) {
      return headBytes.subarray(0, i + 1);
    }
  }
  return trimTrailingIncompleteUtf8(headBytes);
}

function trimTailSeamFragment(tailBytes: Buffer, snapWindow: number): Buffer {
  const maxIndex = Math.min(tailBytes.length, snapWindow);
  for (let i = 0; i < maxIndex; i += 1) {
    if (isSeamDelimiterByte(tailBytes[i]!)) {
      return tailBytes.subarray(i);
    }
  }
  // If a longer truncated secret/token spans past snapWindow, advance to the first delimiter anywhere in tail.
  for (let i = maxIndex; i < tailBytes.length; i += 1) {
    if (isSeamDelimiterByte(tailBytes[i]!)) {
      return tailBytes.subarray(i);
    }
  }
  return skipLeadingUtf8Continuations(tailBytes);
}

export class HeadTailStreamBuffer {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly snapWindow: number;
  private readonly maxContiguous: number;
  private contiguous: Buffer[] = [];
  private contiguousBytes = 0;
  private head?: Buffer;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  totalBytes = 0;

  constructor(options: { headBytes?: number; tailBytes?: number; seamSnapWindow?: number } = {}) {
    this.headLimit = options.headBytes ?? STREAM_HEAD_BYTES;
    this.tailLimit = options.tailBytes ?? STREAM_TAIL_BYTES;
    this.snapWindow = options.seamSnapWindow ?? SEAM_SNAP_WINDOW;
    this.maxContiguous = this.headLimit + this.tailLimit;
  }

  append(chunk: Buffer): void {
    if (!chunk.byteLength) return;
    this.totalBytes += chunk.byteLength;
    if (!this.head) {
      this.contiguous.push(chunk);
      this.contiguousBytes += chunk.byteLength;
      if (this.contiguousBytes <= this.maxContiguous) return;
      const combined = Buffer.concat(this.contiguous, this.contiguousBytes);
      this.contiguous = [];
      this.contiguousBytes = 0;
      this.head = Buffer.from(combined.subarray(0, this.headLimit));
      const rest = combined.subarray(this.headLimit);
      this.pushTail(rest);
      return;
    }
    this.pushTail(chunk);
  }

  private pushTail(chunk: Buffer): void {
    if (chunk.byteLength >= this.tailLimit) {
      this.tailChunks = [Buffer.from(chunk.subarray(chunk.byteLength - this.tailLimit))];
      this.tailBytes = this.tailLimit;
      return;
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.byteLength;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 1) {
      const overflow = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0]!;
      if (first.byteLength <= overflow) {
        this.tailChunks.shift();
        this.tailBytes -= first.byteLength;
      } else {
        this.tailChunks[0] = Buffer.from(first.subarray(overflow));
        this.tailBytes -= overflow;
        break;
      }
    }
    if (this.tailBytes > this.tailLimit && this.tailChunks.length === 1) {
      const only = this.tailChunks[0]!;
      this.tailChunks[0] = Buffer.from(only.subarray(only.byteLength - this.tailLimit));
      this.tailBytes = this.tailLimit;
    }
  }

  render(platform: NodeJS.Platform, allowTrailingIncompleteUtf8: boolean, sanitize: (value: string) => string): { text: string; truncated: boolean } {
    if (!this.head) {
      if (!this.contiguousBytes) return { text: "", truncated: false };
      const raw = Buffer.concat(this.contiguous, this.contiguousBytes);
      return { text: sanitize(decodeBashOutput(raw, platform, allowTrailingIncompleteUtf8)), truncated: false };
    }
    const tailBuf = this.tailBytes ? Buffer.concat(this.tailChunks, this.tailBytes) : Buffer.alloc(0);
    let headBytes: Buffer = this.head;
    let tailBytes: Buffer = tailBuf;
    let headSnappedToNewline = false;

    if (isUtf16Stream(headBytes)) {
      if (headBytes.length % 2 !== 0) headBytes = headBytes.subarray(0, headBytes.length - 1);
      if (tailBytes.length % 2 !== 0) tailBytes = tailBytes.subarray(1);
    } else {
      // Snap head and tail seams on both POSIX and Windows UTF-8 streams so multi-byte sequences
      // are never split mid-character (preventing UTF-8 decode failures/mojibake on Windows) and
      // cut tokens/secrets straddling long unbroken lines are dropped cleanly at the seam.
      const headLastNl = headBytes.lastIndexOf(0x0a);
      if (headLastNl >= 0 && headBytes.length - (headLastNl + 1) <= this.snapWindow) {
        headBytes = headBytes.subarray(0, headLastNl + 1);
        headSnappedToNewline = true;
      } else {
        headBytes = trimTrailingIncompleteUtf8(trimHeadSeamFragment(headBytes, this.snapWindow));
      }

      const tailFirstNl = tailBytes.indexOf(0x0a);
      if (tailFirstNl >= 0 && tailFirstNl < this.snapWindow) {
        tailBytes = tailBytes.subarray(tailFirstNl + 1);
      } else {
        tailBytes = skipLeadingUtf8Continuations(trimTailSeamFragment(tailBytes, this.snapWindow));
      }
    }

    const omittedBytes = Math.max(0, this.totalBytes - headBytes.length - tailBytes.length);
    let headText = decodeBashOutput(headBytes, platform, true);
    if (!headSnappedToNewline) {
      headText = headText.replace(UNCLOSED_SEAM_SECRET, "$1[REDACTED_SECRET]");
    }
    const tailText = decodeBashOutput(tailBytes, platform, allowTrailingIncompleteUtf8);
    const safeHead = sanitize(headText);
    const safeTail = sanitize(tailText);
    const marker = `\n...[omitted ${omittedBytes} bytes]...\n`;
    return { text: `${safeHead}${marker}${safeTail}`, truncated: true };
  }
}

import fsp from "node:fs/promises";
import { fileDigest, readFileImage } from "./fileImages.js";
import type { WorkspaceConfig } from "./config.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, PathGuard } from "./guard.js";

export interface WorkspaceImage {
  path: string;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width?: number;
  height?: number;
  bytes: number;
  sha256: string;
  data: string;
}

function jpegDimensions(buffer: Buffer): { width?: number; height?: number } {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  return {};
}

type Dimensions = { width: number; height: number };

function webpHeaderError(): WorkspaceError {
  return new WorkspaceError("Invalid or truncated WebP header.");
}

function webpFrameDimensions(buffer: Buffer, start: number, size: number, type: "VP8 " | "VP8L"): Dimensions {
  if (type === "VP8L") {
    if (size < 5 || buffer[start] !== 0x2f) throw webpHeaderError();
    const bits = buffer.readUInt32LE(start + 1);
    if (bits >>> 29) throw webpHeaderError(); // The lossless format version must be zero.
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (size < 10 || (buffer[start] & 1) !== 0 || buffer.readUIntBE(start + 3, 3) !== 0x9d012a) {
    throw webpHeaderError();
  }
  const width = buffer.readUInt16LE(start + 6) & 0x3fff;
  const height = buffer.readUInt16LE(start + 8) & 0x3fff;
  if (!width || !height) throw webpHeaderError();
  return { width, height };
}

function webpDimensions(buffer: Buffer): Dimensions {
  const riffEnd = 8 + buffer.readUInt32LE(4);
  if (riffEnd < 20 || riffEnd > buffer.length || riffEnd % 2 !== 0) throw webpHeaderError();

  let canvas: Dimensions | undefined;
  let frame: Dimensions | undefined;
  let hasAnimationFrame = false;

  // Scan only the declared RIFF extent. This validates chunk bounds, not pixel data.
  for (let offset = 12; offset < riffEnd;) {
    if (riffEnd - offset < 8) throw webpHeaderError();
    const type = buffer.toString("latin1", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    const paddedEnd = end + (size % 2);
    if (paddedEnd > riffEnd || (end !== paddedEnd && buffer[end] !== 0)) throw webpHeaderError();

    if (type === "VP8X") {
      if (canvas || frame || size !== 10) throw webpHeaderError();
      const width = buffer.readUIntLE(start + 4, 3) + 1;
      const height = buffer.readUIntLE(start + 7, 3) + 1;
      if (width * height > 0xffff_ffff) throw webpHeaderError();
      canvas = { width, height };
    } else if (type === "VP8 " || type === "VP8L") {
      if (frame || hasAnimationFrame) throw webpHeaderError();
      frame = webpFrameDimensions(buffer, start, size, type);
    } else if (type === "ANMF") {
      // There must be room for a subchunk header after the 16-byte frame header.
      if (!canvas || frame || size < 24) throw webpHeaderError();
      hasAnimationFrame = true;
    }
    offset = paddedEnd;
  }

  if (canvas && (frame || hasAnimationFrame)) return canvas;
  if (frame) return frame;
  throw webpHeaderError();
}

export function identifyImage(buffer: Buffer): Pick<WorkspaceImage, "mimeType" | "width" | "height"> {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { mimeType: "image/png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 10 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { mimeType: "image/gif", width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg", ...jpegDimensions(buffer) };
  }
  if (buffer.length >= 12 && buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", ...webpDimensions(buffer) };
  }
  throw new WorkspaceError("Unsupported image format. Use PNG, JPEG, GIF, or WebP.");
}

export async function viewWorkspaceImage(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  filePath: string,
  maxBytes?: number
): Promise<WorkspaceImage> {
  const resolved = guard.resolve(workspace, filePath);
  const limit = Math.min(2_000_000, maxBytes ?? Math.max(config.maxReadBytes, 1_000_000));
  const canonical = await fsp.realpath(resolved.absPath);
  guard.resolve(workspace, canonical);
  const image = await readFileImage(canonical, limit, resolved.relPath);
  if (!image || await fsp.realpath(resolved.absPath) !== canonical) {
    throw new WorkspaceError(`Image changed while reading: ${resolved.relPath}.`);
  }
  guard.resolve(workspace, canonical);
  const buffer = image.data;
  const identified = identifyImage(buffer);
  return {
    path: resolved.relPath,
    ...identified,
    bytes: buffer.byteLength,
    sha256: fileDigest(buffer),
    data: buffer.toString("base64")
  };
}

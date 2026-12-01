import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";

import type { MediaKind } from "./media.js";

export type StoredMediaFile = {
  filePath: string;
  filename: string;
  sizeBytes: number;
  mimeType?: string;
};

export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

export function resolveMediaMaxBytes(): number {
  const raw = Number.parseInt(process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MEDIA_MAX_BYTES;
}

export function mediaTooLargeError(sizeBytes: number | null, maxBytes: number): Error & { status: number } {
  const detail = sizeBytes === null ? `more than ${maxBytes}` : `${sizeBytes} > ${maxBytes}`;
  const error = new Error(`Media exceeds maximum allowed size (${detail} bytes)`) as Error & { status: number };
  error.status = 413;
  return error;
}

export function assertMediaWithinLimit(sizeBytes: number | undefined, maxBytes: number): void {
  if (typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes > maxBytes) {
    throw mediaTooLargeError(sizeBytes, maxBytes);
  }
}

function sanitizeSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe || "unknown";
}

function extensionFromMime(mimeType: string | undefined, kind: MediaKind): string {
  const value = (mimeType ?? "").toLowerCase();
  if (value === "image/jpeg") return ".jpg";
  if (value === "image/png") return ".png";
  if (value === "image/webp") return ".webp";
  if (value === "audio/ogg") return ".ogg";
  if (value === "audio/mpeg") return ".mp3";
  if (value === "audio/mp4") return ".m4a";
  if (value === "application/pdf") return ".pdf";
  if (kind === "image") return ".jpg";
  if (kind === "audio") return ".ogg";
  return ".bin";
}

function sanitizeFilename(filename: string, fallbackPrefix: string, fallbackExt: string): string {
  const trimmed = filename.trim();
  if (!trimmed) return `${fallbackPrefix}${fallbackExt}`;

  const base = basename(trimmed)
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!base) return `${fallbackPrefix}${fallbackExt}`;
  if (extname(base)) return base;
  return `${base}${fallbackExt}`;
}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw mediaTooLargeError(null, maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

export class MediaStore {
  constructor(private readonly rootDir: string) {}

  async ensureReady(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
  }

  private inboundDir(channel: string, identityId: string, peerId: string): string {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    return join(
      this.rootDir,
      "inbound",
      day,
      sanitizeSegment(channel),
      sanitizeSegment(identityId),
      sanitizeSegment(peerId),
    );
  }

  async saveInboundBuffer(input: {
    channel: string;
    identityId: string;
    peerId: string;
    kind: MediaKind;
    buffer: Uint8Array;
    filename?: string;
    mimeType?: string;
  }): Promise<StoredMediaFile> {
    const dir = this.inboundDir(input.channel, input.identityId, input.peerId);
    await mkdir(dir, { recursive: true });

    const defaultExt = extensionFromMime(input.mimeType, input.kind);
    const safeFilename = sanitizeFilename(
      input.filename ?? "",
      `${input.kind}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      defaultExt,
    );
    const filePath = join(dir, safeFilename);

    await writeFile(filePath, input.buffer);

    return {
      filePath,
      filename: safeFilename,
      sizeBytes: input.buffer.byteLength,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    };
  }

  async downloadInbound(input: {
    channel: string;
    identityId: string;
    peerId: string;
    kind: MediaKind;
    url: string;
    headers?: Record<string, string>;
    filename?: string;
    mimeType?: string;
    declaredSizeBytes?: number;
    maxBytes?: number;
  }): Promise<StoredMediaFile> {
    const maxBytes =
      typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? Math.floor(input.maxBytes)
        : resolveMediaMaxBytes();
    assertMediaWithinLimit(input.declaredSizeBytes, maxBytes);

    const controller = new AbortController();
    let buffer: Uint8Array;
    let mimeType: string | undefined;
    try {
      const response = await fetch(input.url, {
        headers: input.headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const error = new Error(`Failed to download media (${response.status})`) as Error & {
          status?: number;
        };
        error.status = response.status;
        throw error;
      }

      const contentLength = response.headers.get("content-length");
      if (contentLength !== null && contentLength.trim() !== "") {
        assertMediaWithinLimit(Number(contentLength), maxBytes);
      }

      mimeType = input.mimeType || response.headers.get("content-type") || undefined;
      buffer = await readBodyWithLimit(response, maxBytes);
    } catch (error) {
      controller.abort();
      throw error;
    }

    return this.saveInboundBuffer({
      channel: input.channel,
      identityId: input.identityId,
      peerId: input.peerId,
      kind: input.kind,
      buffer,
      ...(input.filename ? { filename: input.filename } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }

  async resolveOutboundFile(input: {
    filePath: string;
    baseDirectory: string;
    maxBytes?: number;
  }): Promise<StoredMediaFile> {
    const raw = input.filePath.trim();
    if (!raw) {
      const error = new Error("filePath is required") as Error & { status?: number };
      error.status = 400;
      throw error;
    }

    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(input.baseDirectory, raw);
    let info;
    try {
      info = await stat(resolved);
    } catch (error) {
      const wrapped = new Error(`File not found: ${resolved}`) as Error & { status?: number };
      wrapped.status = 404;
      (wrapped as any).cause = error;
      throw wrapped;
    }

    if (!info.isFile()) {
      const error = new Error(`Not a file: ${resolved}`) as Error & { status?: number };
      error.status = 400;
      throw error;
    }

    if (typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && info.size > input.maxBytes) {
      const error = new Error(
        `File exceeds maximum allowed size (${info.size} > ${Math.floor(input.maxBytes)} bytes): ${resolved}`,
      ) as Error & { status?: number };
      error.status = 413;
      throw error;
    }

    return {
      filePath: resolved,
      filename: basename(resolved),
      sizeBytes: info.size,
    };
  }
}

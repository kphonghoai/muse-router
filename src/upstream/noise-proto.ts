import { concatBytes } from './noise-crypto.ts';

/** Key-value HTTP-like header entry carried inside a Noise `ApplicationRequest`. */
export interface ProtoHeaderEntry {
  readonly key: string;
  readonly value: string;
}

/** Decoded protobuf field (wire type 0 = varint, wire type 2 = length-delimited bytes). */
export type DecodedProtoField =
  | {
      readonly fieldNum: number;
      readonly wireType: 0;
      readonly value: bigint;
    }
  | {
      readonly fieldNum: number;
      readonly wireType: 2;
      readonly value: Uint8Array;
    };

/** Encodes a non-negative integer or bigint as a protobuf base-128 varint. */
export function writeVarint(val: number | bigint): Uint8Array {
  const bytes: number[] = [];
  let n = BigInt(val);
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  while (n > 0x7fn) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n & 0x7fn));
  return new Uint8Array(bytes);
}

/** Encodes a protobuf field tag `(fieldNum << 3) | wireType`. */
export function writeTag(fieldNum: number, wireType: number): Uint8Array {
  return writeVarint((fieldNum << 3) | wireType);
}

/** Encodes a UTF-8 string field (wire type 2). */
export function writeStringField(fieldNum: number, str: string): Uint8Array {
  const encoded = new TextEncoder().encode(str);
  return concatBytes(writeTag(fieldNum, 2), writeVarint(encoded.length), encoded);
}

/** Encodes a length-delimited bytes field (wire type 2). */
export function writeBytesField(fieldNum: number, bytes: Uint8Array): Uint8Array {
  return concatBytes(writeTag(fieldNum, 2), writeVarint(bytes.length), bytes);
}

/** Encodes a varint field (wire type 0). */
export function writeVarintField(fieldNum: number, val: number | bigint): Uint8Array {
  return concatBytes(writeTag(fieldNum, 0), writeVarint(val));
}

/** Encodes a single `ApplicationRequest` header entry (field 3). */
export function encodeHeader(key: string, value: string): Uint8Array {
  return writeBytesField(
    3,
    concatBytes(writeStringField(1, key), writeStringField(2, value)),
  );
}

/**
 * Encodes a Hatch `ApplicationRequest` protobuf message:
 * - field 1: HTTP verb (`GET`, `POST`, ...)
 * - field 2: path (`/chat/subscribe`, `/chat/stream`, `/chat/history?...`, `/fs/read`, ...)
 * - field 3 (repeated): header `{ 1: key, 2: value }`
 * - field 4 (optional): raw body bytes
 * - field 5 (optional): `end_body = 1`
 */
export function encodeApplicationRequest(
  verb: string,
  path: string,
  headers: readonly ProtoHeaderEntry[] = [],
  body: Uint8Array = new Uint8Array(0),
  endBody = true,
): Uint8Array {
  const parts: Uint8Array[] = [writeStringField(1, verb), writeStringField(2, path)];
  for (const header of headers) {
    parts.push(encodeHeader(header.key, header.value));
  }
  if (body.length > 0) {
    parts.push(writeBytesField(4, body));
  }
  if (endBody) {
    parts.push(writeVarintField(5, 1));
  }
  return concatBytes(...parts);
}

/** Encodes a Hatch `ServiceFrame` request wrapper (`1: streamId, 2: request`). */
export function encodeServiceFrame(streamId: bigint | number, appRequest: Uint8Array): Uint8Array {
  return concatBytes(writeVarintField(1, streamId), writeBytesField(2, appRequest));
}

/** Encodes a Hatch `ServiceRequest` envelope (`1: serviceType, 2: serviceFrameBytes`). */
export function encodeServiceRequest(
  serviceType: number,
  serviceFrameBytes: Uint8Array,
): Uint8Array {
  return concatBytes(writeVarintField(1, serviceType), writeBytesField(2, serviceFrameBytes));
}

/**
 * Encodes a Hatch `NoiseTransportFrame` chunk (`1: chunkId, 2: chunkIndex, 3: totalChunks, 4: payload`).
 */
export function encodeNoiseTransportFrame(
  chunkId: bigint | number,
  chunkIndex: number,
  totalChunks: number,
  payload: Uint8Array,
): Uint8Array {
  return concatBytes(
    writeVarintField(1, chunkId),
    writeVarintField(2, chunkIndex),
    writeVarintField(3, totalChunks),
    writeBytesField(4, payload),
  );
}

/** Decodes top-level varint (wire type 0) and length-delimited (wire type 2) protobuf fields. */
export function decodeProtoFields(buf: Uint8Array): DecodedProtoField[] {
  let pos = 0;
  const fields: DecodedProtoField[] = [];
  while (pos < buf.length) {
    let tag = 0;
    let shift = 0;
    while (pos < buf.length) {
      const byteVal = buf[pos] ?? 0;
      pos += 1;
      tag |= (byteVal & 0x7f) << shift;
      shift += 7;
      if ((byteVal & 0x80) === 0) {
        break;
      }
    }
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      let val = 0n;
      let bitShift = 0n;
      while (pos < buf.length) {
        const byteVal = BigInt(buf[pos] ?? 0);
        pos += 1;
        val |= (byteVal & 0x7fn) << bitShift;
        bitShift += 7n;
        if ((byteVal & 0x80n) === 0n) {
          break;
        }
      }
      fields.push({ fieldNum, wireType: 0, value: val });
    } else if (wireType === 2) {
      let len = 0;
      let lenShift = 0;
      while (pos < buf.length) {
        const byteVal = buf[pos] ?? 0;
        pos += 1;
        len |= (byteVal & 0x7f) << lenShift;
        lenShift += 7;
        if ((byteVal & 0x80) === 0) {
          break;
        }
      }
      const data = buf.subarray(pos, pos + len);
      pos += len;
      fields.push({ fieldNum, wireType: 2, value: data });
    } else {
      break;
    }
  }
  return fields;
}

const PENDING_FRAME_TTL_MS = 60_000;
const MAX_PENDING_FRAMES = 256;

interface PendingChunkAssembly {
  readonly chunks: Map<number, Uint8Array>;
  readonly total: number;
  readonly createdAt: number;
}

/** Reassembles multi-chunk `NoiseTransportFrame` payloads with TTL and bounded memory eviction. */
export class NoiseFrameDecoder {
  private readonly pending = new Map<string, PendingChunkAssembly>();

  /** Clears all in-progress multi-chunk assemblies. */
  clear(): void {
    this.pending.clear();
  }

  /** Feeds a single chunk and returns the reassembled payload once all chunks arrive, or `null`. */
  decode(
    chunkId: bigint | number,
    chunkIndex: number,
    totalChunks: number,
    payload: Uint8Array,
  ): Uint8Array | null {
    if (totalChunks === 1) {
      return payload;
    }

    const idStr = chunkId.toString();
    if (!this.pending.has(idStr)) {
      const now = Date.now();
      if (this.pending.size > 0) {
        this.prune(now);
      }
      this.pending.set(idStr, {
        chunks: new Map<number, Uint8Array>(),
        total: totalChunks,
        createdAt: now,
      });
    }

    const assembly = this.pending.get(idStr);
    if (assembly === undefined) {
      return null;
    }
    assembly.chunks.set(chunkIndex, payload);

    if (assembly.chunks.size < assembly.total) {
      return null;
    }

    this.pending.delete(idStr);
    const ordered: Uint8Array[] = [];
    for (let i = 0; i < assembly.total; i += 1) {
      const chunk = assembly.chunks.get(i);
      if (chunk === undefined) {
        throw new Error(`Missing chunk index ${i} for chunkId ${chunkId.toString()}`);
      }
      ordered.push(chunk);
    }
    return concatBytes(...ordered);
  }

  private prune(now: number): void {
    for (const [key, entry] of this.pending) {
      if (now - entry.createdAt > PENDING_FRAME_TTL_MS) {
        this.pending.delete(key);
      }
    }
    while (this.pending.size >= MAX_PENDING_FRAMES) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.pending.delete(oldestKey);
    }
  }
}

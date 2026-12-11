import { unzlibSync } from 'fflate';
import { corruptError, type ArrayType, type FbxArray, type FbxDocument } from './types';

export type DecodedArray = Float32Array | Float64Array | Int32Array | BigInt64Array | Uint8Array;

const ELEMENT_SIZE: Record<ArrayType, number> = { f: 4, d: 8, i: 4, l: 8, b: 1 };

/** Compressed arrays at least this big are inflated by the browser's native DecompressionStream. */
const STREAM_ABOVE = 1 << 20;

function view(type: ArrayType, buffer: ArrayBuffer, length: number): DecodedArray {
  switch (type) {
    case 'f':
      return new Float32Array(buffer, 0, length);
    case 'd':
      return new Float64Array(buffer, 0, length);
    case 'i':
      return new Int32Array(buffer, 0, length);
    case 'l':
      return new BigInt64Array(buffer, 0, length);
    case 'b':
      return new Uint8Array(buffer, 0, length);
  }
}

const decodeFailed = () => corruptError('数组数据解压失败');

function stored(doc: FbxDocument, a: FbxArray): Uint8Array<ArrayBuffer> {
  return doc.bytes.subarray(a.byteOffset, a.byteOffset + a.byteLength);
}

/** Synchronous decode with fflate: for small arrays and tests. Large arrays should use `decodeArray`. */
export function decodeArraySync(doc: FbxDocument, a: FbxArray): DecodedArray {
  if (a.values) return a.values;
  const expected = a.length * ELEMENT_SIZE[a.type];
  const raw = stored(doc, a);
  let data: Uint8Array;
  if (a.encoding === 0) {
    if (raw.length < expected) throw decodeFailed();
    data = raw.slice(0, expected); // a copy: aligned, and independent of the file buffer
  } else {
    try {
      data = unzlibSync(raw, { out: new Uint8Array(expected) });
    } catch {
      throw decodeFailed();
    }
    if (data.length !== expected) throw decodeFailed();
  }
  return view(a.type, data.buffer as ArrayBuffer, a.length);
}

/**
 * Inflates zlib data into a buffer of the known decompressed size, with the native DecompressionStream
 * ('deflate' is zlib-wrapped deflate). Several times faster than JavaScript inflate on arrays of 100+ MB.
 */
async function inflate(src: Uint8Array<ArrayBuffer>, expected: number): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(expected);
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const writing = writer
    .write(src)
    .then(() => writer.close())
    .catch(() => undefined); // the error surfaces through the reader
  const reader = ds.readable.getReader();
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > expected) throw decodeFailed();
      out.set(value, at);
      at += value.length;
    }
  } catch {
    throw decodeFailed();
  } finally {
    await writing;
  }
  if (at !== expected) throw decodeFailed();
  return out;
}

/** Decodes an array property; big compressed arrays are inflated natively without blocking on JS inflate. */
export async function decodeArray(doc: FbxDocument, a: FbxArray): Promise<DecodedArray> {
  if (a.values || a.encoding === 0 || a.byteLength < STREAM_ABOVE || typeof DecompressionStream === 'undefined') {
    return decodeArraySync(doc, a);
  }
  const data = await inflate(stored(doc, a), a.length * ELEMENT_SIZE[a.type]);
  return view(a.type, data.buffer, a.length);
}

/** Bytes of a decoded array that is about to be inflated (for memory estimates and progress). */
export const decodedBytes = (a: FbxArray) => a.length * ELEMENT_SIZE[a.type];

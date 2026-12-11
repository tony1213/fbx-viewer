import { corruptError, type ArrayType, type FbxDocument, type FbxNode, type FbxValue } from './types';

const MAGIC = 'Kaydara FBX Binary  \0';
const utf8 = new TextDecoder('utf-8');

export function isBinaryFbx(bytes: Uint8Array): boolean {
  if (bytes.length < 27) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC.charCodeAt(i)) return false;
  return true;
}

export function binaryVersion(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(23, true);
}

const ARRAY_TYPES = new Set(['f', 'd', 'i', 'l', 'b']);

/**
 * Reads the node tree of a binary FBX file. Only node headers and scalar properties are read: array properties
 * just record where their (usually zlib-compressed) bytes are, so this is fast and allocates little even for
 * files of several hundred MB.
 *
 * Layout: 27-byte header (magic, 0x1A 0x00, uint32 version), then node records. From version 7500 on, a record
 * starts with three uint64 (end offset, property count, property bytes) instead of three uint32, so the null
 * record that closes every nested list is 25 bytes instead of 13. All offsets are from the start of the file.
 */
export function parseBinaryFbx(bytes: Uint8Array<ArrayBuffer>): FbxDocument {
  if (!isBinaryFbx(bytes)) throw corruptError('不是二进制 FBX');
  const size = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(23, true);
  const wide = version >= 7500;
  const word = wide ? 8 : 4;
  const headerLen = 3 * word + 1;
  const nullLen = headerLen;
  const readWord = wide ? (at: number) => Number(dv.getBigUint64(at, true)) : (at: number) => dv.getUint32(at, true);

  const readProps = (at: number, count: number, limit: number): FbxValue[] => {
    const out: FbxValue[] = new Array(count);
    let p = at;
    for (let i = 0; i < count; i++) {
      if (p >= limit) throw corruptError('属性越界');
      const t = bytes[p++];
      switch (t) {
        case 0x59: // Y int16
          out[i] = dv.getInt16(p, true);
          p += 2;
          break;
        case 0x43: // C bool
          out[i] = bytes[p] !== 0;
          p += 1;
          break;
        case 0x49: // I int32
          out[i] = dv.getInt32(p, true);
          p += 4;
          break;
        case 0x46: // F float32
          out[i] = dv.getFloat32(p, true);
          p += 4;
          break;
        case 0x44: // D float64
          out[i] = dv.getFloat64(p, true);
          p += 8;
          break;
        case 0x4c: // L int64
          out[i] = dv.getBigInt64(p, true);
          p += 8;
          break;
        case 0x53: {
          // S string
          const n = dv.getUint32(p, true);
          p += 4;
          if (p + n > limit) throw corruptError('字符串越界');
          out[i] = utf8.decode(bytes.subarray(p, p + n));
          p += n;
          break;
        }
        case 0x52: {
          // R raw bytes
          const n = dv.getUint32(p, true);
          p += 4;
          if (p + n > limit) throw corruptError('数据越界');
          out[i] = { kind: 'raw', bytes: bytes.subarray(p, p + n) };
          p += n;
          break;
        }
        default: {
          const type = String.fromCharCode(t);
          if (!ARRAY_TYPES.has(type)) throw corruptError(`未知的属性类型 0x${t.toString(16)}`);
          const length = dv.getUint32(p, true);
          const encoding = dv.getUint32(p + 4, true);
          const byteLength = dv.getUint32(p + 8, true);
          p += 12;
          if (p + byteLength > limit) throw corruptError('数组越界');
          if (encoding !== 0 && encoding !== 1) throw corruptError(`未知的数组编码 ${encoding}`);
          out[i] = { kind: 'array', type: type as ArrayType, length, encoding, byteOffset: p, byteLength };
          p += byteLength;
        }
      }
    }
    return out;
  };

  /** Reads the record at `at`; returns it with the offset where it ends. */
  const readNode = (at: number): [FbxNode, number] => {
    if (at + headerLen > size) throw corruptError('节点头越界');
    const end = readWord(at);
    const count = readWord(at + word);
    const propBytes = readWord(at + 2 * word);
    const nameLen = bytes[at + 3 * word];
    if (end <= at || end > size) throw corruptError('节点长度不对');
    let p = at + headerLen;
    let name = '';
    for (let i = 0; i < nameLen; i++) name += String.fromCharCode(bytes[p + i]);
    p += nameLen;
    const propsEnd = p + propBytes;
    if (propsEnd > end) throw corruptError('属性长度不对');
    const props = readProps(p, count, propsEnd);
    p = propsEnd;
    const children: FbxNode[] = [];
    // a nested list, closed by a null record
    const listEnd = end - nullLen;
    while (p < listEnd) {
      const [child, next] = readNode(p);
      children.push(child);
      p = next;
    }
    return [{ name, props, children }, end];
  };

  const nodes: FbxNode[] = [];
  let p = 27;
  while (p + headerLen <= size) {
    if (readWord(p) === 0) break; // the null record that ends the top-level list
    const [n, next] = readNode(p);
    nodes.push(n);
    p = next;
  }
  if (!nodes.some((n) => n.name === 'Objects')) throw corruptError('缺少 Objects 节点');
  return { version, binary: true, nodes, bytes };
}

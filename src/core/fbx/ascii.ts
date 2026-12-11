import { corruptError, type FbxArray, type FbxDocument, type FbxNode, type FbxValue } from './types';

const utf8 = new TextDecoder('utf-8');
const latin1Decoder = new TextDecoder('latin1');

const SP = 32;
const TAB = 9;
const CR = 13;
const LF = 10;
const COLON = 58;
const COMMA = 44;
const SEMI = 59;
const QUOTE = 34;
const STAR = 42;
const LBRACE = 123;
const RBRACE = 125;

export function isAsciiFbx(bytes: Uint8Array): boolean {
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && (bytes[i] === SP || bytes[i] === TAB || bytes[i] === CR || bytes[i] === LF)) i++;
  const head = latin1Decoder.decode(bytes.subarray(i, i + 64));
  return head.startsWith('; FBX') || head.startsWith('FBXHeaderExtension:');
}

const INT_RE = /^[-+]?\d+$/;
const NUM_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/**
 * Reads an ASCII FBX file into the same node tree as the binary reader.
 *
 * Works on the bytes directly: the file is never turned into one string (V8 strings end at about 537 million
 * characters). `Name: *N { a: v1,v2,… }` blocks become array properties with typed `values`.
 */
export function parseAsciiFbx(bytes: Uint8Array<ArrayBuffer>): FbxDocument {
  const n = bytes.length;
  let p = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  /** nodes written as `Name: *N {` → N */
  const counts = new WeakMap<FbxNode, number>();

  const text = (s: number, e: number) => (e - s < 64 ? String.fromCharCode(...bytes.subarray(s, e)) : latin1Decoder.decode(bytes.subarray(s, e)));
  const lineOf = (at: number) => {
    let line = 1;
    for (let i = 0; i < at && i < n; i++) if (bytes[i] === LF) line++;
    return line;
  };
  const syntaxError = (at: number) => corruptError(`ASCII FBX 第 ${lineOf(at)} 行格式不对`);

  /** spaces, line breaks and ; comments */
  const skipBlank = () => {
    while (p < n) {
      const c = bytes[p];
      if (c === SP || c === TAB || c === CR || c === LF) p++;
      else if (c === SEMI) while (p < n && bytes[p] !== LF) p++;
      else break;
    }
  };
  const skipInline = () => {
    while (p < n && (bytes[p] === SP || bytes[p] === TAB || bytes[p] === CR)) p++;
  };

  const parseValue = (node: FbxNode): void => {
    const c = bytes[p];
    if (c === QUOTE) {
      const s = ++p;
      while (p < n && bytes[p] !== QUOTE) p++;
      if (p >= n) throw syntaxError(s);
      node.props.push(utf8.decode(bytes.subarray(s, p)));
      p++;
      return;
    }
    const star = c === STAR;
    if (star) p++;
    const s = p;
    while (p < n) {
      const d = bytes[p];
      if (d === COMMA || d === LF || d === CR || d === SP || d === TAB || d === LBRACE || d === RBRACE || d === SEMI) break;
      p++;
    }
    const tok = text(s, p);
    if (star) {
      const count = Number(tok);
      if (!Number.isInteger(count) || count < 0) throw syntaxError(s);
      counts.set(node, count);
      return;
    }
    let v: FbxValue = tok; // bare words: T, Y, W, …
    if (NUM_RE.test(tok)) {
      if (INT_RE.test(tok)) {
        const i = Number(tok);
        v = Number.isSafeInteger(i) ? i : BigInt(tok);
      } else v = Number(tok);
    }
    node.props.push(v);
  };

  /** The `a: …` payload of an array block: exactly `count` numbers separated by commas and line breaks. */
  const parseNumbers = (count: number): FbxArray => {
    const start = p;
    const values = new Float64Array(count);
    let k = 0;
    let allInt = true;
    for (;;) {
      skipBlank();
      if (p >= n || bytes[p] === RBRACE) break;
      if (bytes[p] === COMMA) {
        p++;
        continue;
      }
      const s = p;
      let q = p;
      const neg = bytes[q] === 45;
      if (neg || bytes[q] === 43) q++;
      let int = 0;
      let digits = 0;
      while (q < n && bytes[q] >= 48 && bytes[q] <= 57) {
        int = int * 10 + (bytes[q] - 48);
        q++;
        digits++;
      }
      let v: number;
      const d = bytes[q];
      if (digits > 0 && digits < 16 && d !== 46 && d !== 101 && d !== 69) {
        v = neg ? -int : int;
      } else {
        while (q < n) {
          const e = bytes[q];
          if (e === COMMA || e === RBRACE || e === SP || e === TAB || e === CR || e === LF) break;
          q++;
        }
        v = Number(text(s, q));
        if (Number.isNaN(v)) throw syntaxError(s);
        allInt = false;
      }
      p = q;
      if (k < count) values[k] = v;
      k++;
    }
    if (k !== count) throw corruptError(`ASCII FBX 第 ${lineOf(start)} 行：数组应有 ${count} 个数，实际 ${k} 个`);
    if (allInt) {
      let fits = true;
      for (let i = 0; i < count && fits; i++) fits = values[i] >= -2147483648 && values[i] <= 2147483647;
      if (fits) return { kind: 'array', type: 'i', length: count, encoding: 0, byteOffset: 0, byteLength: 0, values: Int32Array.from(values) };
    }
    return { kind: 'array', type: 'd', length: count, encoding: 0, byteOffset: 0, byteLength: 0, values };
  };

  const parseList = (parent: FbxNode | null, out: FbxNode[]): void => {
    for (;;) {
      skipBlank();
      if (p >= n) {
        if (parent) throw corruptError('ASCII FBX 缺少右花括号');
        return;
      }
      if (bytes[p] === RBRACE) {
        if (!parent) throw syntaxError(p);
        p++;
        return;
      }
      out.push(parseNode(parent));
    }
  };

  const parseNode = (parent: FbxNode | null): FbxNode => {
    const start = p;
    while (p < n && bytes[p] !== COLON && bytes[p] !== LF && bytes[p] !== LBRACE && bytes[p] !== RBRACE) p++;
    if (bytes[p] !== COLON) throw syntaxError(start);
    const name = text(start, p).trim();
    p++;
    const node: FbxNode = { name, props: [], children: [] };
    const count = parent ? counts.get(parent) : undefined;
    if (name === 'a' && count !== undefined) {
      node.props.push(parseNumbers(count));
      return node;
    }
    for (;;) {
      skipInline();
      if (p >= n) break;
      const c = bytes[p];
      if (c === LF) {
        p++;
        break;
      }
      if (c === SEMI) {
        while (p < n && bytes[p] !== LF) p++;
        continue;
      }
      if (c === LBRACE) {
        p++;
        parseList(node, node.children);
        break;
      }
      if (c === RBRACE) break;
      if (c === COMMA) {
        // an empty value, as in "Content: ," before base64 data on the next lines
        node.props.push('');
        p++;
        skipBlank();
        continue;
      }
      parseValue(node);
      skipInline();
      if (bytes[p] === COMMA) {
        p++;
        skipBlank(); // a value list may continue on the next line
      }
    }
    if (counts.has(node)) {
      const a = node.children.find((ch) => ch.name === 'a');
      const arr = a?.props[0];
      node.props = arr ? [arr] : [{ kind: 'array', type: 'd', length: 0, encoding: 0, byteOffset: 0, byteLength: 0, values: new Float64Array(0) }];
      node.children = node.children.filter((ch) => ch !== a);
    }
    return node;
  };

  const nodes: FbxNode[] = [];
  parseList(null, nodes);
  if (!nodes.some((nd) => nd.name === 'Objects')) throw corruptError('缺少 Objects 节点');

  let version = 0;
  const header = nodes.find((nd) => nd.name === 'FBXHeaderExtension');
  const fbxVersion = header?.children.find((c) => c.name === 'FBXVersion')?.props[0];
  if (typeof fbxVersion === 'number') version = fbxVersion;
  if (!version) {
    const m = /; FBX (\d+)\.(\d+)\.(\d+)/.exec(latin1Decoder.decode(bytes.subarray(0, 200)));
    if (m) version = Number(m[1]) * 1000 + Number(m[2]) * 100 + Number(m[3]) * 10;
  }
  return { version, binary: false, nodes, bytes };
}

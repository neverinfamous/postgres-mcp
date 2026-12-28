/**
 * postgres-mcp - V8 Isolate Polyfill Templates
 *
 * [BOUNDARY]: Pure JS polyfills (`btoa`, `atob`, `TextEncoder`, `TextDecoder`, `Buffer`)
 * and bounded log formatting executed strictly inside `isolated-vm`. `pg.*` manifest
 * binding lives in `sandbox-ivm-manifest-binder.ts` and is re-exported below.
 * Zero Node.js built-ins or host references are reachable on `globalThis`.
 */

export const SANDBOX_POLYFILLS_JS = `
  const polyFromCharCode = String.fromCharCode;
  const polyApply = Reflect.apply;
  const POLY_CHUNK = 4096;
  const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const BASE64_CHAR_ARR = BASE64_CHARS.split("");
  const BASE64_LOOKUP = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
  }

  globalThis.btoa = function(input) {
    const str = String(input);
    const len = str.length;
    if (len === 0) return "";
    const out = new Array(Math.ceil(len / 3) * 4);
    let o = 0;
    for (let i = 0; i < len; i += 3) {
      const c1 = str.charCodeAt(i);
      const hasC2 = i + 1 < len;
      const c2 = hasC2 ? str.charCodeAt(i + 1) : 0;
      const hasC3 = i + 2 < len;
      const c3 = hasC3 ? str.charCodeAt(i + 2) : 0;
      if (c1 > 0xff || c2 > 0xff || c3 > 0xff) {
        throw new Error("'btoa' failed: The string to be encoded contains characters outside of the Latin1 range.");
      }
      const triplet = (c1 << 16) | (c2 << 8) | c3;
      out[o++] = BASE64_CHAR_ARR[(triplet >> 18) & 63];
      out[o++] = BASE64_CHAR_ARR[(triplet >> 12) & 63];
      out[o++] = hasC2 ? BASE64_CHAR_ARR[(triplet >> 6) & 63] : "=";
      out[o++] = hasC3 ? BASE64_CHAR_ARR[triplet & 63] : "=";
    }
    return out.join("");
  };

  globalThis.atob = function(input) {
    const clean = String(input).replace(/[\\t\\n\\f\\r ]+/g, "");
    if (clean.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(clean)) {
      throw new Error("'atob' failed: The string to be decoded is not correctly encoded.");
    }
    const padIdx = clean.indexOf("=");
    if (padIdx !== -1 && (clean.length % 4 !== 0 || padIdx < clean.length - 2 || (padIdx === clean.length - 2 && clean.charAt(clean.length - 1) !== "="))) {
      throw new Error("'atob' failed: Invalid base64 padding.");
    }
    const parts = [];
    const chunk = [];
    for (let i = 0; i < clean.length; i += 4) {
      const c1 = BASE64_LOOKUP[clean.charCodeAt(i)] ?? -1;
      const c2 = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1;
      const ch3 = clean.charCodeAt(i + 2);
      const ch4 = clean.charCodeAt(i + 3);
      const has3 = i + 2 < clean.length && ch3 !== 61;
      const has4 = i + 3 < clean.length && ch4 !== 61;
      const c3 = has3 ? (BASE64_LOOKUP[ch3] ?? -1) : 0;
      const c4 = has4 ? (BASE64_LOOKUP[ch4] ?? -1) : 0;
      const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
      chunk.push((triplet >> 16) & 0xff);
      if (has3) chunk.push((triplet >> 8) & 0xff);
      if (has4) chunk.push(triplet & 0xff);
      if (chunk.length >= POLY_CHUNK) {
        parts.push(polyApply(polyFromCharCode, null, chunk));
        chunk.length = 0;
      }
    }
    if (chunk.length > 0) {
      parts.push(polyApply(polyFromCharCode, null, chunk));
    }
    return parts.length === 1 ? parts[0] : parts.join("");
  };

  globalThis.TextEncoder = class TextEncoder {
    encode(str) {
      const len = str.length;
      const ascii = new Uint8Array(len);
      let i = 0;
      for (; i < len; i++) {
        const c = str.charCodeAt(i);
        if (c >= 128) break;
        ascii[i] = c;
      }
      if (i === len) return ascii;
      let byteLen = i;
      for (let j = i; j < len; j++) {
        const c = str.charCodeAt(j);
        if (c < 128) byteLen += 1;
        else if (c < 2048) byteLen += 2;
        else if (((c & 0xFC00) == 0xD800) && (j + 1) < len && ((str.charCodeAt(j + 1) & 0xFC00) == 0xDC00)) {
          byteLen += 4;
          j++;
        } else {
          byteLen += 3;
        }
      }
      const out = new Uint8Array(byteLen);
      if (i > 0) out.set(ascii.subarray(0, i));
      let p = i;
      for (; i < len; i++) {
        let c = str.charCodeAt(i);
        if (c < 128) out[p++] = c;
        else if (c < 2048) { out[p++] = (c >> 6) | 192; out[p++] = (c & 63) | 128; }
        else if (((c & 0xFC00) == 0xD800) && (i + 1) < len && ((str.charCodeAt(i + 1) & 0xFC00) == 0xDC00)) {
          c = 0x10000 + ((c & 0x03FF) << 10) + (str.charCodeAt(++i) & 0x03FF);
          out[p++] = (c >> 18) | 240; out[p++] = ((c >> 12) & 63) | 128; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        } else {
          out[p++] = (c >> 12) | 224; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        }
      }
      return out;
    }
  };

  globalThis.TextDecoder = class TextDecoder {
    decode(input) {
      const arr = input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(0);
      const parts = [];
      const chunk = [];
      for (let i = 0; i < arr.length; i++) {
        const c = arr[i];
        if (c < 0x80) chunk.push(c);
        else if (c >= 0xC2 && c <= 0xDF && i + 1 < arr.length && (arr[i + 1] & 0xC0) === 0x80) {
          chunk.push(((c & 31) << 6) | (arr[++i] & 63));
        } else if (c >= 0xE0 && c <= 0xEF && i + 2 < arr.length && (arr[i + 1] & 0xC0) === 0x80 && (arr[i + 2] & 0xC0) === 0x80) {
          chunk.push(((c & 15) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63));
        } else if (c >= 0xF0 && c <= 0xF4 && i + 3 < arr.length && (arr[i + 1] & 0xC0) === 0x80 && (arr[i + 2] & 0xC0) === 0x80 && (arr[i + 3] & 0xC0) === 0x80) {
          const cp = (((c & 7) << 18) | ((arr[++i] & 63) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63)) - 0x10000;
          if (cp >= 0 && cp <= 0xFFFFF) chunk.push(0xD800 | (cp >> 10), 0xDC00 | (cp & 0x3FF));
          else chunk.push(0xFFFD);
        } else chunk.push(0xFFFD);
        if (chunk.length >= POLY_CHUNK) {
          parts.push(polyApply(polyFromCharCode, null, chunk));
          chunk.length = 0;
        }
      }
      if (chunk.length > 0) parts.push(polyApply(polyFromCharCode, null, chunk));
      return parts.length === 1 ? parts[0] : parts.join("");
    }
  };

  const HEX_LUT = Array.from({ length: 256 }, (_, idx) => idx.toString(16).padStart(2, "0"));
  const HEX_NIBBLE_LUT = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i++) HEX_NIBBLE_LUT[48 + i] = i;
  for (let i = 0; i < 6; i++) { HEX_NIBBLE_LUT[65 + i] = 10 + i; HEX_NIBBLE_LUT[97 + i] = 10 + i; }

  const NativeTextEncoder = globalThis.TextEncoder;
  const NativeTextDecoder = globalThis.TextDecoder;
  let sharedTextEncoder;
  let sharedTextDecoder;

  globalThis.Buffer = class Buffer extends Uint8Array {
    static from(data, encoding) {
      if (typeof data === "string") {
        if (encoding === "hex") {
          const byteLen = Math.floor(data.length / 2);
          const buf = new Buffer(byteLen);
          for (let i = 0; i < byteLen; i++) {
            const hiCode = data.charCodeAt(i * 2);
            const loCode = data.charCodeAt(i * 2 + 1);
            const hi = hiCode < 128 ? HEX_NIBBLE_LUT[hiCode] : -1;
            const lo = loCode < 128 ? HEX_NIBBLE_LUT[loCode] : -1;
            if (hi < 0 || lo < 0) return buf.subarray(0, i);
            buf[i] = (hi << 4) | lo;
          }
          return buf;
        } else if (encoding === "base64") {
          const raw = globalThis.atob(data);
          const buf = new Buffer(raw.length);
          for (let i = 0; i < raw.length; i++) {
            buf[i] = raw.charCodeAt(i);
          }
          return buf;
        }
        sharedTextEncoder ??= new NativeTextEncoder();
        const encoded = sharedTextEncoder.encode(data);
        return new Buffer(encoded.buffer, encoded.byteOffset, encoded.byteLength);
      }
      if (Array.isArray(data) || data instanceof Uint8Array || data instanceof ArrayBuffer) {
        return new Buffer(data);
      }
      if (data && data.type === "Buffer" && Array.isArray(data.data)) {
        return new Buffer(data.data);
      }
      throw new TypeError("Unsupported Buffer.from arguments in sandbox");
    }
    static isBuffer(obj) {
      return obj instanceof Buffer || (obj !== null && typeof obj === "object" && obj.type === "Buffer" && Array.isArray(obj.data));
    }
    toString(encoding) {
      if (encoding === "hex") {
        const len = this.length;
        const parts = new Array(len);
        for (let i = 0; i < len; i++) {
          parts[i] = HEX_LUT[this[i]];
        }
        return parts.join("");
      }
      if (encoding === "base64") {
        const len = this.length;
        if (len === 0) return "";
        const out = new Array(Math.ceil(len / 3) * 4);
        let o = 0;
        for (let i = 0; i < len; i += 3) {
          const b1 = this[i];
          const hasB2 = i + 1 < len;
          const b2 = hasB2 ? this[i + 1] : 0;
          const hasB3 = i + 2 < len;
          const b3 = hasB3 ? this[i + 2] : 0;
          const triplet = (b1 << 16) | (b2 << 8) | b3;
          out[o++] = BASE64_CHAR_ARR[(triplet >> 18) & 63];
          out[o++] = BASE64_CHAR_ARR[(triplet >> 12) & 63];
          out[o++] = hasB2 ? BASE64_CHAR_ARR[(triplet >> 6) & 63] : "=";
          out[o++] = hasB3 ? BASE64_CHAR_ARR[triplet & 63] : "=";
        }
        return out.join("");
      }
      sharedTextDecoder ??= new NativeTextDecoder();
      return sharedTextDecoder.decode(this);
    }
  };
`;

export const SANDBOX_FORMAT_LOG_JS = `
  // [INVARIANT]: Uses cached native intrinsics/prototypes to avoid guest prototype-spoofing during log formatting.
  const formatBoundedLog = (value, maxLen) => {
    const ancestors = new NativeSet();
    let out = "";
    const pushStr = (s) => {
      if (out.length >= maxLen) return false;
      const rem = maxLen - out.length;
      out += s.length > rem ? strSlice(s, 0, rem) : s;
      return out.length < maxLen;
    };
    const visit = (v, depth) => {
      if (out.length >= maxLen) return;
      if (depth >= 32) { pushStr('"[MaxDepth]"'); return; }
      if (v === null) { pushStr("null"); return; }
      const t = typeof v;
      if (t === "boolean" || t === "number") { pushStr(nativeString(v)); return; }
      if (t === "bigint") { pushStr(nativeJsonStringify(nativeString(v))); return; }
      if (t === "string") {
        const cap = maxLen - out.length;
        const chunk = v.length > cap ? strSlice(v, 0, cap) : v;
        pushStr(nativeJsonStringify(chunk));
        return;
      }
      if (t !== "object") { pushStr(nativeString(v)); return; }
      if (callSetHas(ancestors, v)) { pushStr('"[Circular]"'); return; }
      callSetAdd(ancestors, v);
      try {
        if (nativeArrayIsArray(v)) {
          pushStr("[");
          for (let i = 0; i < v.length && out.length < maxLen; i++) {
            if (i > 0 && !pushStr(",")) break;
            visit(v[i] === undefined ? null : v[i], depth + 1);
          }
          pushStr("]");
          return;
        }
        const proto = nativeGetPrototypeOf(v);
        if (proto !== NativeObjectPrototype && proto !== null) {
          if (v instanceof NativeError) {
            const cap = maxLen - out.length;
            const eName = strSlice(nativeString(v.name), 0, cap);
            const eMsg = strSlice(nativeString(v.message), 0, cap);
            pushStr('{"name":' + nativeJsonStringify(eName) + ',"message":' + nativeJsonStringify(eMsg) + '}');
            return;
          }
          if (v instanceof NativeDate) {
            const ts = nativeApply(nativeDateGetTime, v, []);
            pushStr(nativeNumberIsNaN(ts) ? "null" : nativeJsonStringify(nativeApply(nativeDateToISOString, v, [])));
            return;
          }
          if (v instanceof NativeUint8Array) {
            pushStr('{"type":"Buffer","data":[');
            for (let i = 0; i < v.length && out.length < maxLen; i++) { if (i > 0 && !pushStr(",")) break; pushStr(nativeString(v[i])); }
            pushStr("]}");
            return;
          }
          if (v instanceof NativeMap) {
            pushStr('{"__type":"Map","entries":[');
            let firstM = true;
            for (const [mk, mv] of nativeApply(nativeMapEntries, v, [])) { if (out.length >= maxLen) break; if (!firstM && !pushStr(",")) break; firstM = false; pushStr("["); visit(mk, depth + 1); pushStr(","); visit(mv, depth + 1); pushStr("]"); }
            pushStr("]}");
            return;
          }
          if (v instanceof NativeSet) {
            pushStr('{"__type":"Set","values":[');
            let firstS = true;
            for (const sv of nativeApply(nativeSetValues, v, [])) { if (out.length >= maxLen) break; if (!firstS && !pushStr(",")) break; firstS = false; visit(sv, depth + 1); }
            pushStr("]}");
            return;
          }
        }
        pushStr("{");
        let first = true;
        for (const k in v) {
          if (out.length >= maxLen) break;
          if (!nativeObjectHasOwn(v, k)) continue;
          const propVal = v[k];
          if (propVal === undefined || typeof propVal === "function" || typeof propVal === "symbol") continue;
          if (!first && !pushStr(",")) break;
          first = false;
          if (!pushStr(nativeJsonStringify(k) + ":")) break;
          visit(propVal, depth + 1);
        }
        pushStr("}");
      } finally {
        callSetDelete(ancestors, v);
      }
    };
    visit(value, 0);
    return out;
  };
`;

export { SANDBOX_MANIFEST_BINDER_JS } from "./sandbox-ivm-manifest-binder.js";

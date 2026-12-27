/**
 * postgres-mcp - V8 Isolate Polyfill & Manifest Binder Templates
 *
 * [BOUNDARY]: Pure JS polyfills (`btoa`, `atob`, `TextEncoder`, `TextDecoder`, `Buffer`),
 * bounded log formatting, and `pg.*` manifest binding executed strictly inside `isolated-vm`.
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
    if (padIdx !== -1 && (padIdx < clean.length - 2 || (padIdx === clean.length - 2 && clean.charAt(clean.length - 1) !== "="))) {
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
        sharedTextEncoder ??= new globalThis.TextEncoder();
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
      sharedTextDecoder ??= new globalThis.TextDecoder();
      return sharedTextDecoder.decode(this);
    }
  };
`;

export const SANDBOX_FORMAT_LOG_JS = `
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

export const SANDBOX_MANIFEST_BINDER_JS = `
  globalThis.__bindPgManifest = function(dispatchRef, manifestJson, helpRef) {
    const manifest = nativeJsonParse(manifestJson);
    const NativeBuf = NativeBuffer;
    const fastRpcArgReplacer = function(k, v) {
      if (typeof v === "bigint") return nativeString(v);
      if (typeof v === "object" && v !== null) {
        if (v instanceof NativeError) return { name: v.name, message: v.message };
        if (this) {
          const rawVal = this[k];
          if (rawVal instanceof NativeUint8Array && !(NativeBuf && rawVal instanceof NativeBuf)) {
            return { type: "Buffer", data: nativeArrayFrom(rawVal) };
          }
        }
      }
      return v;
    };
    const hasSpecialArg = (val, depth, budget) => {
      if (budget.remaining <= 0) return true;
      budget.remaining--;
      if (val === null) return false;
      if (depth > 8) return true;
      const t = typeof val;
      if (t === "bigint") return true;
      if (t !== "object") return false;
      if (nativeArrayIsArray(val)) {
        for (let i = 0; i < val.length; i++) {
          if (hasSpecialArg(val[i], depth + 1, budget)) return true;
        }
        return false;
      }
      const proto = nativeGetPrototypeOf(val);
      if (
        proto !== NativeObjectPrototype &&
        proto !== null &&
        (val instanceof NativeError || (val instanceof NativeUint8Array && !(NativeBuf && val instanceof NativeBuf)))
      ) return true;
      for (const k in val) {
        if (nativeObjectHasOwn(val, k) && hasSpecialArg(val[k], depth + 1, budget)) return true;
      }
      return false;
    };
    const serializeRpcArgs = (args) => {
      let safeStr;
      try {
        safeStr = hasSpecialArg(args, 0, { remaining: 25_000 })
          ? nativeJsonStringify(args, fastRpcArgReplacer)
          : nativeJsonStringify(args);
      } catch {
        safeStr = globalThis.__safe_stringify(args);
      }
      return safeStr === undefined ? "[]" : safeStr;
    };
    // [INVARIANT]: Frozen null-prototype apply options prevent Object.prototype getter/setter tampering inside isolated-vm.
    const RPC_APPLY_OPTS = nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), {
      arguments: nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), { copy: true })),
      result: nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), { promise: true, copy: true })),
    }));
    const HELP_APPLY_OPTS = nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), {
      result: nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), { copy: true })),
    }));
    const makeMethod = (groupName, methodName) => (...args) => {
      if (typeof sandboxEnded !== "undefined" && sandboxEnded) {
        throw new NativeError("Sandbox execution has ended");
      }
      const argsJson = args.length === 0 ? "[]" : serializeRpcArgs(args);
      if (
        argsJson.length > 2097152 ||
        (argsJson.length * 3 > 2097152 && globalThis.__utf8_byte_length(argsJson, 2097152) > 2097152)
      ) {
        throw new NativeError("RPC arguments exceed maximum allowed size (2097152 bytes)");
      }
      if (typeof sandboxEnded !== "undefined" && sandboxEnded) {
        throw new NativeError("Sandbox execution has ended");
      }
      const promise = dispatchRef.apply(undefined, [groupName, methodName, argsJson], RPC_APPLY_OPTS).then((resJson) => {
        if (resJson === "") return undefined;
        const parsed = nativeJsonParse(resJson);
        if (parsed && typeof parsed === "object" && parsed.__isHostError === true && typeof parsed.message === "string") {
          throw new NativeError(parsed.message);
        }
        const revived = nativeApply(nativeStrIndexOf, resJson, ['"Buffer"']) !== -1 ? globalThis.__revive_sandbox_buffers(parsed) : parsed;
        return globalThis.wrapResult(revived);
      });
      return globalThis.wrapPromise(promise, methodName);
    };
    const makeHelpFn = (groupName) => {
      const asyncFallback = makeMethod(groupName, "help");
      return () => {
        if (typeof sandboxEnded !== "undefined" && sandboxEnded) {
          throw new NativeError("Sandbox execution has ended");
        }
        const helpPayloadJson = helpRef.applySync(undefined, [groupName], HELP_APPLY_OPTS);
        return helpPayloadJson !== undefined
          ? nativeJsonParse(helpPayloadJson)
          : asyncFallback();
      };
    };
    const makeLazyGroup = (groupName, methodNames) => {
      const group = {};
      const props = nativeObjectCreate(null);
      for (let i = 0; i < methodNames.length; i++) {
        const methodName = methodNames[i];
        let cached;
        const getFn = () => {
          if (cached === undefined) {
            cached = methodName === "help"
              ? makeHelpFn(groupName)
              : makeMethod(groupName, methodName);
          }
          return cached;
        };
        const desc = nativeObjectCreate(null);
        desc.enumerable = true;
        desc.configurable = false;
        desc.get = getFn;
        props[methodName] = desc;
      }
      nativeDefineProperties(group, props);
      return nativeObjectFreeze(group);
    };

    const groupSet = nativeObjectCreate(null);
    const groupNames = nativeObjectKeys(manifest.groups);
    for (let i = 0; i < groupNames.length; i++) groupSet[groupNames[i]] = true;
    const topSet = nativeObjectCreate(null);
    for (let i = 0; i < manifest.topLevel.length; i++) topSet[manifest.topLevel[i]] = true;
    const pgCache = nativeObjectCreate(null);
    // [INVARIANT]: Keep target extensible (not frozen) so ECMA-262 Proxy ownKeys/getOwnPropertyDescriptor invariants hold while write traps return false.
    const pgTarget = nativeObjectCreate(null);
    const resolvePgProp = (prop) => {
      if (typeof prop !== "string") return undefined;
      if (prop in pgCache) return pgCache[prop];
      if (groupSet[prop]) {
        const g = makeLazyGroup(prop, manifest.groups[prop]);
        pgCache[prop] = g;
        return g;
      }
      if (topSet[prop]) {
        const fn = prop === "help" ? makeHelpFn("") : makeMethod("", prop);
        pgCache[prop] = fn;
        return fn;
      }
      return undefined;
    };
    const frozenPg = new NativeProxy(pgTarget, {
      get: (_t, prop) => resolvePgProp(prop),
      has: (_t, prop) => typeof prop === "string" && (groupSet[prop] === true || topSet[prop] === true),
      ownKeys: () => [...groupNames, ...manifest.topLevel],
      getOwnPropertyDescriptor: (_t, prop) => {
        if (typeof prop !== "string" || (!groupSet[prop] && !topSet[prop])) return undefined;
        return { value: resolvePgProp(prop), writable: false, enumerable: true, configurable: true };
      },
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
      setPrototypeOf: () => false,
    });
    nativeDefineProperty(globalThis, "pg", {
      value: frozenPg,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    delete globalThis.__bindPgManifest;
    // [INVARIANT]: Run wipeIntrinsics after bootstrap captures NativeProxy and before user code executes to block Proxy/Wasm/timing/GC-observability escapes.
    const wipeIntrinsics = ["Proxy", "SharedArrayBuffer", "WebAssembly", "Atomics", "WeakRef", "FinalizationRegistry"];
    for (let i = 0; i < wipeIntrinsics.length; i++) {
      const k = wipeIntrinsics[i];
      try {
        nativeDefineProperty(globalThis, k, { value: undefined, writable: false, configurable: false });
      } catch {
        globalThis[k] = undefined;
      }
    }
  };
`;

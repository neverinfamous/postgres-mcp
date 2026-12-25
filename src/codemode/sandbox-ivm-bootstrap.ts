/**
 * postgres-mcp - V8 Isolate Bootstrap Script & Egress Finalizer Templates
 *
 * [BOUNDARY]: Pure JS bootstrap templates executed inside `isolated-vm` via async
 * `context.evalClosure` / `Isolate.createSnapshot`. Zero host `ivm.Reference` globals are exposed.
 */

import {
  SANDBOX_POLYFILLS_JS,
  SANDBOX_FORMAT_LOG_JS,
  SANDBOX_MANIFEST_BINDER_JS,
} from "./sandbox-ivm-polyfills.js";
import { SANDBOX_ESC_REDACT_JS } from "./sandbox-ivm-redact.js";

const SANDBOX_BOOTSTRAP_BODY = `
${SANDBOX_POLYFILLS_JS}

  // [INVARIANT]: Capture intrinsics and pin regexes before user code runs to prevent prototype-tampering bypasses on host egress redaction/caps.
  const nativeFnCall = Function.prototype.call;
  const nativeApply = Reflect.apply;
  const nativeStrSlice = String.prototype.slice;
  const nativeStrIndexOf = String.prototype.indexOf;
  const nativeStrCharCodeAt = String.prototype.charCodeAt;
  const nativeRegexExec = RegExp.prototype.exec;
  const nativeSymbolReplace = RegExp.prototype[Symbol.replace];
  const nativeArrayIsArray = Array.isArray;
  const nativeArrayFrom = Array.from;
  const nativeArraySlice = Array.prototype.slice;
  const nativeArrayPop = Array.prototype.pop;
  const nativeArrayPush = Array.prototype.push;
  const nativeJsonStringify = JSON.stringify;
  const nativeJsonParse = JSON.parse;
  const nativeObjectKeys = Object.keys;
  const nativeObjectHasOwn = Object.hasOwn;
  const nativeObjectFromEntries = Object.fromEntries;
  const nativeObjectFreeze = Object.freeze;
  const nativeObjectAssign = Object.assign;
  const nativeObjectCreate = Object.create;
  const nativeGetPrototypeOf = Object.getPrototypeOf;
  const NativeObjectPrototype = Object.prototype;
  const NativeSet = Set;
  const NativeMap = Map;
  const NativeWeakMap = WeakMap;
  const NativeError = Error;
  const NativeUint8Array = Uint8Array;
  const NativeBuffer = globalThis.Buffer;
  const nativeBufferFrom = NativeBuffer ? NativeBuffer.from.bind(NativeBuffer) : null;
  const nativeSetHas = Set.prototype.has;
  const nativeSetAdd = Set.prototype.add;
  const nativeSetDelete = Set.prototype.delete;
  const nativeSetValues = Set.prototype.values;
  const nativeWeakMapGet = WeakMap.prototype.get;
  const nativeWeakMapSet = WeakMap.prototype.set;
  const nativeReflectGet = Reflect.get;
  const nativeMapEntries = Map.prototype.entries;
  const nativeDefineProperty = Object.defineProperty;
  const nativeDefineProperties = Object.defineProperties;
  const nativeSetPrototypeOf = Object.setPrototypeOf;
  const nativeString = String;
  const nativeNumber = Number;
  const symReplace = Symbol.replace;
  const PIN_FLAG_PROPS = ["global", "unicode", "ignoreCase", "multiline", "dotAll", "sticky", "flags"];

  const pinRegex = (re) => {
    nativeDefineProperty(re, "exec", { value: nativeRegexExec, writable: false, configurable: false });
    nativeDefineProperty(re, symReplace, { value: nativeSymbolReplace, writable: false, configurable: false });
    for (let i = 0; i < PIN_FLAG_PROPS.length; i++) {
      const k = PIN_FLAG_PROPS[i];
      nativeDefineProperty(re, k, { value: re[k], writable: false, configurable: false });
    }
    return re;
  };
  const SAFE_TOKEN_KEYS_RE = pinRegex(/^(?:token_?estimate|tokens|tokenizer)$/i);
  const SENSITIVE_KEY_RE = pinRegex(
    /password|passwd|pwd|secret|token|authorization|apikey|api[_-]key|accesstoken|access[_-]?token|access[_-]?key|accesskey|refreshtoken|refresh[_-]?token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private[_-]key|privatekey|signing[_-]key|signingkey|master[_-]key|masterkey|dsn|connectionstring|connection_string|ssl[_-]key|sslkey|passphrase/i,
  );
  const CRED_URI_RE = pinRegex(
    /(\\b(?:postgresql|postgres|mysql|mysqlx|redis|rediss|mongodb|amqp|https?|ftp):\\/\\/[^:\\s/@"']{0,64}:)([^\\s/"']{1,256})(@[^\\s/"'@]{1,256}|\\.\\.\\.$|$)/gi,
  );
  const CRED_PORT_RE = pinRegex(/^\\d{1,5}$/);
  const AUTH_HDR_RE = pinRegex(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]+/gi);
  const KV_SECRET_RE = pinRegex(
    /\\b([a-z0-9_-]{0,32}(?:password|passwd|pwd|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token))\\s*([=:])\\s*(?:"(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$)|[^\\s,;)"']+)/gi,
  );
  const KV_ESC_PREFIX_RE = pinRegex(/\\b([a-z0-9_-]{0,32}(?:password|passwd|pwd|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token))\\s*([=:])\\s*\\\\"/gi);
  const JSON_KEY_RE = pinRegex(/"([a-zA-Z0-9_-]{1,64})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)/g);
  const JSON_ESC_PREFIX_RE = pinRegex(/\\\\"([a-zA-Z0-9_-]{1,64})\\\\"\\s*:\\s*\\\\"/g);

  const callStrSlice = nativeFnCall.bind(nativeStrSlice);
  const callStrIndexOf = nativeFnCall.bind(nativeStrIndexOf);
  const callSymbolReplace = nativeFnCall.bind(nativeSymbolReplace);
  const callRegexExec = nativeFnCall.bind(nativeRegexExec);
  const callSetHas = nativeFnCall.bind(nativeSetHas);
  const callSetAdd = nativeFnCall.bind(nativeSetAdd);
  const callSetDelete = nativeFnCall.bind(nativeSetDelete);
  const callWeakMapGet = nativeFnCall.bind(nativeWeakMapGet);
  const callWeakMapSet = nativeFnCall.bind(nativeWeakMapSet);
  const strSlice = (s, start, end) => callStrSlice(s, start, end);
  const strReplace = (s, pat, rep) => callSymbolReplace(pat, s, rep);
  const regexTest = (re, s) => callRegexExec(re, s) !== null;
  const callCharCodeAt = nativeFnCall.bind(nativeStrCharCodeAt);
  const callArrayPop = nativeFnCall.bind(nativeArrayPop);
  const callArrayPush = nativeFnCall.bind(nativeArrayPush);

  const credUriReplacer = (full, p, cred, suf) =>
    suf && suf[0] === "@" ? p + "[REDACTED]" + suf : (regexTest(CRED_PORT_RE, cred) ? full : p + "[REDACTED]" + suf);
  const jsonKeyReplacer = (full, key) => regexTest(SAFE_TOKEN_KEYS_RE, key) || !regexTest(SENSITIVE_KEY_RE, key) ? full : '"' + key + '":"[REDACTED]"';
  const skipSafeEscKey = (m) => regexTest(SAFE_TOKEN_KEYS_RE, m[1]) || !regexTest(SENSITIVE_KEY_RE, m[1]);
${SANDBOX_ESC_REDACT_JS}
  const redactPreviewStr = (s) => strReplace(redactEscapedByPrefix(redactEscapedByPrefix(strReplace(strReplace(strReplace(s, CRED_URI_RE, credUriReplacer), AUTH_HDR_RE, "$1 [REDACTED]"), JSON_KEY_RE, jsonKeyReplacer), JSON_ESC_PREFIX_RE, skipSafeEscKey), KV_ESC_PREFIX_RE, null), KV_SECRET_RE, "$1$2[REDACTED]");

  const safeStringify = function(value, redactSensitive) {
    const ancestors = [];
    const ancestorSet = new NativeSet();
    let convertedToOrig = null;
    return nativeJsonStringify(value, function(k, v) {
      if (redactSensitive && k && regexTest(SENSITIVE_KEY_RE, k) && !regexTest(SAFE_TOKEN_KEYS_RE, k) && v !== undefined && v !== null) {
        return "[REDACTED]";
      }
      if (typeof v !== "object" || v === null) {
        if (typeof v === "bigint") return nativeString(v);
        return typeof v === "string" && redactSensitive ? redactPreviewStr(v) : v;
      }
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        const popped = callArrayPop(ancestors);
        if (popped !== undefined) {
          callSetDelete(ancestorSet, popped);
          if (convertedToOrig !== null) {
            const origPopped = callWeakMapGet(convertedToOrig, popped);
            if (origPopped !== undefined) callSetDelete(ancestorSet, origPopped);
          }
        }
      }
      if (callSetHas(ancestorSet, v)) return "[Circular]";
      const proto = nativeGetPrototypeOf(v);
      if (proto !== NativeObjectPrototype && proto !== null && !nativeArrayIsArray(v)) {
        if (v instanceof NativeError) return { name: v.name, message: redactSensitive ? redactPreviewStr(nativeString(v.message)) : v.message };
        if (v instanceof NativeUint8Array && !(NativeBuffer && v instanceof NativeBuffer)) return { type: "Buffer", data: nativeArrayFrom(v) };
        if (v instanceof NativeMap) {
          const obj = nativeObjectFromEntries(nativeApply(nativeMapEntries, v, []));
          if (convertedToOrig === null) convertedToOrig = new NativeWeakMap();
          callArrayPush(ancestors, obj); callSetAdd(ancestorSet, obj); callSetAdd(ancestorSet, v); callWeakMapSet(convertedToOrig, obj, v);
          return obj;
        }
        if (v instanceof NativeSet) {
          const arr = nativeArrayFrom(nativeApply(nativeSetValues, v, []));
          if (convertedToOrig === null) convertedToOrig = new NativeWeakMap();
          callArrayPush(ancestors, arr); callSetAdd(ancestorSet, arr); callSetAdd(ancestorSet, v); callWeakMapSet(convertedToOrig, arr, v);
          return arr;
        }
      }
      if (this) {
        const rawVal = this[k];
        if (rawVal !== v && rawVal instanceof NativeUint8Array && !(NativeBuffer && rawVal instanceof NativeBuffer)) return { type: "Buffer", data: nativeArrayFrom(rawVal) };
      }
      callArrayPush(ancestors, v);
      callSetAdd(ancestorSet, v);
      return v;
    });
  };
  nativeDefineProperty(globalThis, "__safe_stringify", {
    value: safeStringify,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const utf8ByteLength = function(str, maxLimit) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = callCharCodeAt(str, i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = callCharCodeAt(str, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          if (maxLimit !== undefined && bytes > maxLimit) return bytes;
          continue;
        }
        bytes += 3;
      } else {
        bytes += 3;
      }
      if (maxLimit !== undefined && bytes > maxLimit) return bytes;
    }
    return bytes;
  };
  nativeDefineProperty(globalThis, "__utf8_byte_length", {
    value: utf8ByteLength,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  nativeDefineProperty(globalThis.Buffer.prototype, "toJSON", {
    value: function() {
      return { type: "Buffer", data: nativeArrayFrom(this) };
    },
    writable: false,
    configurable: false,
    enumerable: false,
  });

  // [INVARIANT]: Prevent sandbox String.prototype.toJSON tampering from corrupting buildTruncatedJson output.
  nativeDefineProperty(String.prototype, "toJSON", {
    value: undefined,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const buildTruncatedJson = (origSize, maxLen, preview) =>
    '{"truncated":true,"originalSize":' +
    nativeString(nativeNumber(origSize)) +
    ',"maxSize":' +
    nativeString(nativeNumber(maxLen)) +
    ',"preview":' +
    nativeJsonStringify(preview) +
    "}";
  const nullProto = (obj) => nativeSetPrototypeOf(obj, null);

  const hasSpecialResultValue = (val, depth, state) => {
    if (typeof val === "bigint") return true;
    if (typeof val !== "object" || val === null) return false;
    if (depth > 32 || ++state.nodes > 50_000) return true;
    if (nativeArrayIsArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (hasSpecialResultValue(val[i], depth + 1, state)) return true;
      }
      return false;
    }
    const proto = nativeGetPrototypeOf(val);
    if (
      proto !== NativeObjectPrototype &&
      proto !== null &&
      (val instanceof NativeError ||
        val instanceof NativeMap ||
        val instanceof NativeSet ||
        (val instanceof NativeUint8Array && !(NativeBuffer && val instanceof NativeBuffer)))
    ) {
      return true;
    }
    for (const k in val) {
      if (nativeObjectHasOwn(val, k) && hasSpecialResultValue(val[k], depth + 1, state)) {
        return true;
      }
    }
    return false;
  };

  let sandboxEnded = false;
  let activeLogRef = null;
  const finalizeResult = function(value, maxSize) {
    sandboxEnded = true;
    activeLogRef = null;
    const unwrapped = value;
    if (unwrapped === undefined) {
      return nullProto({ __isIsolateSuccess: true });
    }
    let rawStr;
    try {
      const isPlainPrimitive =
        unwrapped === null || (typeof unwrapped !== "object" && typeof unwrapped !== "bigint");
      if (isPlainPrimitive || !hasSpecialResultValue(unwrapped, 0, { nodes: 0 })) {
        rawStr = nativeJsonStringify(unwrapped);
      }
    } catch {
      // Fallback to safeStringify on BigInt/circular/proxy/getter errors
    }
    if (rawStr === undefined) {
      rawStr = safeStringify(unwrapped, false);
    }
    if (rawStr === undefined) {
      return nullProto({ __isIsolateSuccess: true });
    }
    if (rawStr.length > maxSize) {
      const previewSlice = strSlice(redactPreviewStr(strSlice(rawStr, 0, 1256)), 0, 1000) + "...";
      return nullProto({ __isIsolateSuccess: true, dataJson: buildTruncatedJson(rawStr.length, maxSize, previewSlice) });
    }
    if (rawStr.length * 3 > maxSize) {
      const byteSize = utf8ByteLength(rawStr, maxSize);
      if (byteSize > maxSize) {
        const previewSlice = strSlice(redactPreviewStr(strSlice(rawStr, 0, 1256)), 0, 1000) + "...";
        return nullProto({ __isIsolateSuccess: true, dataJson: buildTruncatedJson(byteSize, maxSize, previewSlice) });
      }
    }
    return nullProto({ __isIsolateSuccess: true, dataJson: rawStr });
  };

  const finalizeError = function(e) {
    sandboxEnded = true;
    activeLogRef = null;
    try {
      const rawErr = e && e.message ? nativeString(e.message) : nativeString(e);
      const message = rawErr.length > 16384 ? strSlice(rawErr, 0, 16384) + "...[TRUNCATED]" : rawErr;
      return nullProto({ __isIsolateSuccess: false, message });
    } catch {
      return nullProto({ __isIsolateSuccess: false, message: "Unhandled non-serializable error in sandbox" });
    }
  };

  nativeDefineProperty(globalThis, "__sandbox_finalize", {
    value: finalizeResult,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  nativeDefineProperty(globalThis, "__sandbox_finalize_error", {
    value: finalizeError,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const MAX_REVIVE_DEPTH = 32;
  const reviveSandboxBuffers = function(obj, depth = 0) {
    if (depth >= MAX_REVIVE_DEPTH || obj === null || typeof obj !== "object") return obj;
    if (nativeArrayIsArray(obj)) {
      let cloned = null;
      for (let i = 0; i < obj.length; i++) {
        const item = obj[i];
        const next = reviveSandboxBuffers(item, depth + 1);
        if (next !== item) {
          if (cloned === null) cloned = nativeApply(nativeArraySlice, obj, []);
          cloned[i] = next;
        }
      }
      return cloned === null ? obj : cloned;
    }
    if (obj.type === "Buffer" && nativeArrayIsArray(obj.data) && nativeBufferFrom) {
      let allNumbers = true;
      for (let i = 0; i < obj.data.length; i++) {
        if (typeof obj.data[i] !== "number") {
          allNumbers = false;
          break;
        }
      }
      if (allNumbers) return nativeBufferFrom(obj.data);
    }
    let revived = null;
    for (const k in obj) {
      if (!nativeObjectHasOwn(obj, k) || k === "__proto__") continue;
      const orig = obj[k];
      const next = reviveSandboxBuffers(orig, depth + 1);
      if (next !== orig) {
        if (revived === null) {
          revived = {};
          for (const copyKey in obj) {
            if (nativeObjectHasOwn(obj, copyKey) && copyKey !== "__proto__" && copyKey !== k) {
              revived[copyKey] = obj[copyKey];
            }
          }
        }
        revived[k] = next;
      }
    }
    return revived === null ? obj : revived;
  };
  nativeDefineProperty(globalThis, "__revive_sandbox_buffers", {
    value: reviveSandboxBuffers,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const MAX_LOG_ENTRIES = 1000;
  const MAX_LOG_LINE_LENGTH = 4096;
  let isolateLogCount = 0;
  const truncateLogStr = (str, maxLen) =>
    str.length > maxLen ? strSlice(str, 0, maxLen) + "...[TRUNCATED]" : str;

${SANDBOX_FORMAT_LOG_JS}

  const stringifyArg = (a) => {
    try {
      if (typeof a === "object" && a !== null) {
        const formatted = formatBoundedLog(a, MAX_LOG_LINE_LENGTH + 1);
        return truncateLogStr(formatted || nativeString(a), MAX_LOG_LINE_LENGTH);
      }
      return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
    } catch {
      try {
        return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
      } catch {
        return "[unserializable]";
      }
    }
  };

  // [INVARIANT]: Frozen null-prototype apply options prevent Object.prototype getter/setter tampering inside isolated-vm.
  const LOG_APPLY_OPTS = nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), {
    arguments: nativeObjectFreeze(nativeObjectAssign(nativeObjectCreate(null), { copy: true })),
  }));
  const emitLog = (level, args) => {
    if (sandboxEnded || activeLogRef === null) return;
    if (isolateLogCount >= MAX_LOG_ENTRIES) {
      if (isolateLogCount === MAX_LOG_ENTRIES) {
        isolateLogCount++;
        activeLogRef.applyIgnored(
          undefined,
          ["WARN", "Log output limit exceeded; remaining logs truncated"],
          LOG_APPLY_OPTS,
        );
      }
      return;
    }
    isolateLogCount++;
    let msg = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) msg += " ";
      msg += stringifyArg(args[i]);
      if (msg.length > MAX_LOG_LINE_LENGTH) {
        msg = strSlice(msg, 0, MAX_LOG_LINE_LENGTH) + "...[TRUNCATED]";
        break;
      }
    }
    if (sandboxEnded || activeLogRef === null) return;
    activeLogRef.applyIgnored(undefined, [level, msg], LOG_APPLY_OPTS);
  };

  nativeDefineProperty(globalThis, "console", {
    value: Object.freeze({
      log: (...args) => emitLog("LOG", args),
      error: (...args) => emitLog("ERROR", args),
      warn: (...args) => emitLog("WARN", args),
      info: (...args) => emitLog("INFO", args),
      debug: (...args) => emitLog("DEBUG", args),
    }),
    writable: false,
    configurable: false,
    enumerable: true,
  });

  globalThis.__installConsole = function(logRef) {
    sandboxEnded = false;
    activeLogRef = logRef;
  };

  const NativeProxy = globalThis.Proxy;
  const PROMISE_PASSTHROUGH = new Set(["constructor", "toString", "valueOf", "toJSON"]);

  const wrapResultFn = function(result) {
    return result;
  };
  nativeDefineProperty(globalThis, "wrapResult", { value: wrapResultFn, writable: false, configurable: false, enumerable: false });

  const promiseMethodNames = new WeakMap();
  const promiseBoundMethods = new WeakMap();
  const getBoundPromiseMethod = (target, prop) => {
    let entry = callWeakMapGet(promiseBoundMethods, target);
    if (!entry) {
      entry = nativeObjectCreate(null);
      callWeakMapSet(promiseBoundMethods, target, entry);
    }
    if (!entry[prop]) {
      entry[prop] = target[prop].bind(target);
    }
    return entry[prop];
  };
  const promiseProxyHandler = {
    get(target, prop) {
      if (prop === "then" || prop === "catch" || prop === "finally") {
        return getBoundPromiseMethod(target, prop);
      }
      if (typeof prop === "string" && !callSetHas(PROMISE_PASSTHROUGH, prop)) {
        const methodName = callWeakMapGet(promiseMethodNames, target) || "method";
        throw new NativeError("Attempted to access property '" + prop + "' on a Promise object. Did you forget to 'await' the tool call? (e.g. const result = await pg.group." + methodName + "(...))");
      }
      return nativeReflectGet(target, prop);
    }
  };
  const wrapPromiseFn = function(promise, methodName) {
    callWeakMapSet(promiseMethodNames, promise, methodName);
    return new NativeProxy(promise, promiseProxyHandler);
  };
  nativeDefineProperty(globalThis, "wrapPromise", { value: wrapPromiseFn, writable: false, configurable: false, enumerable: false });

${SANDBOX_MANIFEST_BINDER_JS}
`;

export const SANDBOX_SNAPSHOT_CODE = `"use strict";\n(() => {\n${SANDBOX_BOOTSTRAP_BODY}\n})();\n`;

export const SANDBOX_ATTACH_AND_BIND_CLOSURE = `
  "use strict";
  globalThis.__installConsole($0);
  delete globalThis.__installConsole;
  globalThis.__bindPgManifest($1, $2, $3);
`;

export const SANDBOX_SETUP_AND_BIND_CLOSURE = `
  "use strict";
${SANDBOX_BOOTSTRAP_BODY}
  globalThis.__installConsole($0);
  delete globalThis.__installConsole;
  globalThis.__bindPgManifest($1, $2, $3);
`;

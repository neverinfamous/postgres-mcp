/**
 * postgres-mcp - V8 Isolate `pg.*` Manifest Binder Template
 *
 * [BOUNDARY]: Pure JS manifest binding template executed strictly inside `isolated-vm`.
 * Zero Node.js built-ins or host references are reachable on `globalThis`.
 */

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
        // [INVARIANT]: Keep synced with MAX_RPC_ARGS_BYTES (2 MiB) in sandbox-ivm.ts.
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

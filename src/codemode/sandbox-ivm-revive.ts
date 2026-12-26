/**
 * postgres-mcp - V8 Isolate Buffer Reviver Template
 *
 * [BOUNDARY]: Pure JS fragment embedded into `sandbox-ivm-bootstrap.ts`.
 * Relies on bootstrap-captured isolate intrinsics (`nativeArrayIsArray`, `nativeApply`,
 * `nativeArraySlice`, `nativeBufferFrom`, `nativeObjectHasOwn`,
 * `nativeNumberIsInteger`, `nativeDefineProperty`) so user code cannot tamper
 * with prototype methods during buffer revival.
 */

export const SANDBOX_REVIVE_BUFFERS_JS = `
  // [INVARIANT]: Keep synced with MAX_REVIVE_DEPTH in sandbox-ivm-runner.ts.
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
      let allBytes = true;
      for (let i = 0; i < obj.data.length; i++) {
        const b = obj.data[i];
        if (typeof b !== "number" || !nativeNumberIsInteger(b) || b < 0 || b > 255) {
          allBytes = false;
          break;
        }
      }
      if (allBytes) return nativeBufferFrom(obj.data);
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
`;

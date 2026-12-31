/**
 * [INTENT]: Confined lazy Node `registerHooks` TypeScript loader and bounded atomic file I/O for `update-code-map.ts`.
 * [BOUNDARY]: Only resolves and transpiles canonical regular non-symlink `.ts` files inside `ROOT/src/`.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(DEFAULT_ROOT, "src");
const RESOLVED_SRC_ROOT = path.resolve(SRC_ROOT);
export const MAX_CODE_MAP_BYTES = 2 * 1024 * 1024;

let tsResolutionHooksInstalled = false;
let tsHookInitPromise: Promise<void> | null = null;
let realSrcRootCache: string | null | undefined;

function getCanonicalSrcRoot(): string | null {
  if (realSrcRootCache !== undefined) return realSrcRootCache;
  const stat = fs.lstatSync(SRC_ROOT, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    realSrcRootCache = null;
    return null;
  }
  realSrcRootCache = fs.realpathSync.native(SRC_ROOT);
  return realSrcRootCache;
}

function isContainedRelativePath(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function statCanonicalRegularSrcFile(candidatePath: string): fs.BigIntStats | null {
  const realSrc = getCanonicalSrcRoot();
  if (realSrc === null) return null;
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    !isContainedRelativePath(realSrc, resolvedCandidate) &&
    !isContainedRelativePath(RESOLVED_SRC_ROOT, resolvedCandidate)
  ) {
    return null;
  }
  const stat = fs.lstatSync(resolvedCandidate, { throwIfNoEntry: false, bigint: true });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return null;
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync.native(resolvedCandidate);
  } catch {
    return null;
  }
  return isContainedRelativePath(realSrc, realCandidate) ? stat : null;
}

function isCanonicalRegularSrcFile(candidatePath: string): boolean {
  return statCanonicalRegularSrcFile(candidatePath) !== null;
}

function tryParseLocalFileUrl(rawUrl: string): string | null {
  if (!rawUrl.startsWith("file:")) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "file:" ||
      parsed.hostname !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export function readRegularFileBounded(
  filePath: string,
  preStat?: fs.BigIntStats,
): { content: string; mode: number } {
  const pre = preStat ?? fs.lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
  if (pre === undefined) {
    throw new Error(`File not found: ${filePath}`);
  }
  if (pre.isSymbolicLink() || !pre.isFile()) {
    throw new Error(`Refusing symlink or non-regular file: ${filePath}`);
  }
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      (pre.ino !== 0n && (stat.dev !== pre.dev || stat.ino !== pre.ino))
    ) {
      throw new Error(`Refusing symlink or replaced file during open (TOCTOU): ${filePath}`);
    }
    if (stat.size > BigInt(MAX_CODE_MAP_BYTES)) {
      throw new Error(`File exceeds ${String(MAX_CODE_MAP_BYTES)}-byte safety cap: ${filePath}`);
    }
    const sizeNum = Number(stat.size);
    const buf = Buffer.allocUnsafe(sizeNum);
    let offset = 0;
    while (offset < sizeNum) {
      const read = fs.readSync(fd, buf, offset, sizeNum - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return { content: buf.subarray(0, offset).toString("utf-8"), mode: Number(stat.mode & 0o777n) };
  } finally {
    fs.closeSync(fd);
  }
}

export function writeCodeMapAtomically(
  codeMapPath: string,
  content: string,
  existingMode: number,
): void {
  const dir = path.dirname(codeMapPath);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory parent: ${dir}`);
  }
  const targetStat = fs.lstatSync(codeMapPath, { throwIfNoEntry: false });
  if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new Error(`Refusing symlinked or non-regular code-map: ${codeMapPath}`);
  }
  const tmpName = `.code-map.${String(process.pid)}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let wroteTemp = false;
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    wroteTemp = true;
    let primaryErr: unknown = null;
    let closeErr: unknown = null;
    try {
      fs.writeFileSync(fd, content, "utf-8");
      if (process.platform !== "win32") {
        fs.fchmodSync(fd, existingMode & 0o777);
      }
    } catch (writeErr) {
      primaryErr = writeErr;
      throw writeErr;
    } finally {
      try {
        fs.closeSync(fd);
      } catch (err) {
        closeErr = err;
      }
    }
    if (primaryErr === null && closeErr !== null) throw closeErr;
    const postTargetStat = fs.lstatSync(codeMapPath, { throwIfNoEntry: false });
    if (
      postTargetStat !== undefined &&
      (postTargetStat.isSymbolicLink() || !postTargetStat.isFile())
    ) {
      throw new Error(`Refusing symlinked or non-regular code-map before rename: ${codeMapPath}`);
    }
    fs.renameSync(tmpPath, codeMapPath);
  } catch (err) {
    if (wroteTemp) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr: unknown) {
        const code =
          typeof unlinkErr === "object" &&
          unlinkErr !== null &&
          "code" in unlinkErr &&
          typeof unlinkErr.code === "string"
            ? unlinkErr.code
            : "";
        if (code !== "ENOENT") {
          console.warn(
            `Failed to remove temporary code-map file ${tmpPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
          );
        }
      }
    }
    throw err;
  }
}

/**
 * [BOUNDARY]: Node native TypeScript type-stripping (`node scripts/update-code-map.ts`)
 * does not rewrite relative `./*.js` / `../*.js` value specifiers or strip parameter properties
 * inside `src/`. Lazy-load `esbuild` and install an idempotent synchronous resolver +
 * loader hook confined strictly to canonical regular non-symlink `.ts` files inside `ROOT/src/`.
 */
export async function ensureSrcTsResolutionHook(): Promise<void> {
  if (tsResolutionHooksInstalled) return;
  if (tsHookInitPromise !== null) return tsHookInitPromise;

  tsHookInitPromise = (async () => {
    const { transformSync } = await import("esbuild");
    const parentUrlDirCache = new Map<string, string | null>();
    const resolvedTsUrlCache = new Map<string, string | null>();

    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          specifier.endsWith(".js") &&
          typeof context.parentURL === "string"
        ) {
          let parentDir = parentUrlDirCache.get(context.parentURL);
          if (parentDir === undefined) {
            const parentPath = tryParseLocalFileUrl(context.parentURL);
            parentDir =
              parentPath !== null && isCanonicalRegularSrcFile(parentPath)
                ? path.dirname(parentPath)
                : null;
            parentUrlDirCache.set(context.parentURL, parentDir);
          }
          if (parentDir !== null) {
            const jsPath = path.resolve(parentDir, specifier);
            let resolvedTsUrl = resolvedTsUrlCache.get(jsPath);
            if (resolvedTsUrl === undefined) {
              const tsPath = `${jsPath.slice(0, -3)}.ts`;
              resolvedTsUrl =
                fs.lstatSync(jsPath, { throwIfNoEntry: false }) === undefined &&
                isCanonicalRegularSrcFile(tsPath)
                  ? pathToFileURL(tsPath).href
                  : null;
              resolvedTsUrlCache.set(jsPath, resolvedTsUrl);
            }
            if (resolvedTsUrl !== null) {
              return nextResolve(resolvedTsUrl, context);
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (!url.endsWith(".ts")) {
          return nextLoad(url, context);
        }
        const filePath = tryParseLocalFileUrl(url);
        if (filePath !== null) {
          const preStat = statCanonicalRegularSrcFile(filePath);
          if (preStat !== null) {
            const { content: raw } = readRegularFileBounded(filePath, preStat);
            const transformed = transformSync(raw, {
              loader: "ts",
              format: "esm",
              target: "es2022",
              sourcefile: filePath,
            });
            return { format: "module", shortCircuit: true, source: transformed.code };
          }
        }
        return nextLoad(url, context);
      },
    });

    tsResolutionHooksInstalled = true;
  })().catch((err: unknown) => {
    tsHookInitPromise = null;
    throw err;
  });

  return tsHookInitPromise;
}

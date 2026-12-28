/**
 * [INTENT]: Confined Node `registerHooks` TypeScript loader and bounded atomic file I/O for `update-code-map.ts`.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(DEFAULT_ROOT, "src");
export const MAX_CODE_MAP_BYTES = 2 * 1024 * 1024;

let tsResolutionHooksInstalled = false;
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

function isCanonicalRegularSrcFile(candidatePath: string): boolean {
  const realSrc = getCanonicalSrcRoot();
  if (realSrc === null) return false;
  const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return false;
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync.native(candidatePath);
  } catch {
    return false;
  }
  const rel = path.relative(realSrc, realCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
): { content: string; mode: number } {
    const preStat = fs.lstatSync(filePath, { bigint: true });
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      throw new Error(`Refusing symlink or non-regular file: ${filePath}`);
    }
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(filePath, openFlags);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile()) {
        throw new Error(`Refusing non-regular file: ${filePath}`);
      }
      if (!fs.constants.O_NOFOLLOW && (stat.dev !== preStat.dev || stat.ino !== preStat.ino)) {
        throw new Error(`Refusing file replaced during open (TOCTOU): ${filePath}`);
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
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    fs.chmodSync(tmpPath, existingMode);
    fs.renameSync(tmpPath, codeMapPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup before rethrowing original write/rename error
    }
    throw err;
  }
}

/**
 * [BOUNDARY]: Node native TypeScript type-stripping (`node scripts/update-code-map.ts`)
 * does not rewrite relative `./*.js` value specifiers or strip parameter properties
 * inside `src/`. Install an idempotent synchronous resolver + `esbuild` loader hook
 * confined strictly to canonical regular non-symlink `.ts` files inside `ROOT/src/`.
 */
export function ensureSrcTsResolutionHook(): void {
  if (tsResolutionHooksInstalled) return;
  tsResolutionHooksInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        specifier.endsWith(".js") &&
        typeof context.parentURL === "string"
      ) {
        const parentPath = tryParseLocalFileUrl(context.parentURL);
        if (parentPath !== null && isCanonicalRegularSrcFile(parentPath)) {
          const jsPath = path.resolve(path.dirname(parentPath), specifier);
          const tsPath = `${jsPath.slice(0, -3)}.ts`;
          if (
            fs.lstatSync(jsPath, { throwIfNoEntry: false }) === undefined &&
            isCanonicalRegularSrcFile(tsPath)
          ) {
            return nextResolve(pathToFileURL(tsPath).href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const filePath = tryParseLocalFileUrl(url);
      if (
        filePath !== null &&
        path.extname(filePath) === ".ts" &&
        isCanonicalRegularSrcFile(filePath)
      ) {
        const { content: raw } = readRegularFileBounded(filePath);
        const transformed = transformSync(raw, {
          loader: "ts",
          format: "esm",
          target: "es2022",
          sourcefile: filePath,
        });
        return { format: "module", shortCircuit: true, source: transformed.code };
      }
      return nextLoad(url, context);
    },
  });
}

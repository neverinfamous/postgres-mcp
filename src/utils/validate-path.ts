/**
 * postgres-mcp — Cross-Platform & Win32 Path Validation Helpers
 *
 * Rejects Win32 device namespaces (`\\.\`, `\\?\`), UNC paths (`\\server\share`),
 * NTFS Alternate Data Streams (`file:stream`), reserved Win32 device names
 * (`CON`, `PRN`, `AUX`, `NUL`, `COM0..9`, `LPT0..9`), trailing dots/spaces,
 * and percent-encoded separator/colon/null-byte smuggling.
 */

import { realpathSync } from "node:fs";

export function resolveRealpath(target: string): string {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(target)
    : realpathSync(target);
}

const WIN32_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

export function isWinReservedDeviceName(segment: string): boolean {
  let end = segment.length;
  while (end > 0) {
    const ch = segment.charCodeAt(end - 1);
    if (ch !== 46 && ch !== 32) break;
    end--;
  }
  return WIN32_RESERVED_DEVICE_RE.test(segment.slice(0, end));
}

function getUnsafeWin32SegmentReason(pathStr: string): string | undefined {
  const afterDrive = /^[A-Za-z]:/.test(pathStr) ? pathStr.slice(2) : pathStr;
  if (afterDrive.includes(":")) {
    return "Security: Alternate data streams and colons in path are not allowed.";
  }
  const segments = pathStr.split(/[/\\]/).filter(Boolean);
  if (
    segments.some((seg) => seg !== "." && seg !== ".." && /[. ]$/.test(seg))
  ) {
    return "Security: Path segments with trailing dots or spaces are not allowed.";
  }
  if (segments.some((seg) => isWinReservedDeviceName(seg))) {
    return "Security: Win32 reserved device names are not allowed.";
  }
  return undefined;
}

function checkWin32DeviceOrUnc(value: string): string | undefined {
  if (/^[\\/]{2}[.?][\\/]/.test(value)) {
    return "Security: Win32 device paths are not allowed.";
  }
  if (/^[\\/]{2}/.test(value)) {
    return "Security: Win32 UNC paths are not allowed.";
  }
  return undefined;
}

/**
 * Inspect raw and up to 2 URI-decoding passes of `targetPath` for Win32
 * device/UNC/ADS hazards or encoded traversal segments.
 */
export function getUnsafeWin32PathReason(
  targetPath: string,
): string | undefined {
  if (targetPath.includes("\x00")) {
    return "Security: Null bytes in path are not allowed.";
  }
  if (/%(?:25)*(?:00|2f|5c|3a)/i.test(targetPath)) {
    return "Security: Percent-encoded path separators, colons, or null bytes are not allowed.";
  }

  let decoded = targetPath;
  for (let pass = 0; pass < 2; pass++) {
    if (!/%[0-9A-Fa-f]{2}/.test(decoded)) {
      break;
    }
    let nextDecoded: string;
    try {
      nextDecoded = decodeURIComponent(decoded);
    } catch {
      return "Security: Malformed percent-encoded path is not allowed.";
    }
    if (nextDecoded.includes("\x00")) {
      return "Security: Encoded null bytes in path are not allowed.";
    }
    if (
      nextDecoded
        .replace(/\\/g, "/")
        .split("/")
        .some((s) => s === "..")
    ) {
      return "Security: Path traversal (..) detected.";
    }
    const unsafeDevOrUnc = checkWin32DeviceOrUnc(nextDecoded);
    if (unsafeDevOrUnc !== undefined) return unsafeDevOrUnc;
    const unsafeDecoded = getUnsafeWin32SegmentReason(nextDecoded);
    if (unsafeDecoded !== undefined) {
      return unsafeDecoded;
    }
    decoded = nextDecoded;
  }

  const unsafeRawDevOrUnc = checkWin32DeviceOrUnc(targetPath);
  if (unsafeRawDevOrUnc !== undefined) return unsafeRawDevOrUnc;
  return getUnsafeWin32SegmentReason(targetPath);
}

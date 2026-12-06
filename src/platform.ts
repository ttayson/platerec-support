// Platform helpers. Detection uses the webview user agent, so no extra Tauri plugin is needed.

export const isMac = /Mac/i.test(navigator.userAgent);
export const isWindows = /Windows/i.test(navigator.userAgent);

/** Modifier shown in hints: Cmd on macOS, Ctrl elsewhere. */
export const modKey = isMac ? "Cmd" : "Ctrl";

/** Must match DEFAULT_CAPTURE_HOTKEY in src-tauri/src/lib.rs. */
export const DEFAULT_HOTKEY = isMac ? "Cmd+Alt+S" : "Ctrl+Alt+S";

/** Name of the Meta key as understood by the global shortcut plugin. */
export const metaName = isMac ? "Cmd" : "Super";

/** Label shown to the user for a key of the hotkey string. */
export function formatKey(key: string): string {
  if (isMac && key === "Alt") return "Option";
  if (key === "Super" || key === "Cmd") return isMac ? "Cmd" : "Win";
  return key;
}

/** Path separator used by the OS, guessed from a path we already have. */
export function pathSeparator(samplePath?: string | null): string {
  if (samplePath?.includes("\\")) return "\\";
  if (samplePath?.includes("/")) return "/";
  return isWindows ? "\\" : "/";
}

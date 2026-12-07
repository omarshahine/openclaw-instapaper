/** Keep each array entry a single HTTP(S) URL record in the CLI's plain input. */
// A negative lookahead anchors the absolute end, unlike `$`, which permits a final newline.
export const importUrlPattern = "^https?://[^\\s]+(?![\\s\\S])";

export function isImportUrl(value: string): boolean {
  if (!new RegExp(importUrlPattern).test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** Keep each array entry a single HTTP(S) URL record in the CLI's plain input. */
// Keep the schema pattern portable across model providers. Runtime validation
// separately checks whitespace and parses the URL when schema validation is bypassed.
export const importUrlPattern = "^https?://[^\\s]+$";

export function isImportUrl(value: unknown): boolean {
  if (typeof value !== "string" || /\s/.test(value) || !new RegExp(importUrlPattern).test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

import { serverUrl } from "../server-config.ts";

export function attachmentSrc(
  attachment: { url?: string; r2_key?: string },
  origin?: string | null,
): string | undefined {
  const direct = attachment.url;
  if (direct) {
    // URL parsing can strip whitespace/control characters before identifying
    // a scheme. Reject them first so an untrusted attachment cannot smuggle
    // javascript: into a link, then validate the URL the browser would use.
    if (
      typeof direct !== "string" ||
      direct !== direct.trim() ||
      /[\u0000-\u001f\u007f]/u.test(direct)
    ) {
      return undefined;
    }
    try {
      const absolute = /^[a-z][a-z0-9+.-]*:/iu.test(direct);
      if (absolute && !/^https?:\/\/[^/\\]/iu.test(direct)) return undefined;
      const parsed = absolute
        ? new URL(direct)
        : new URL(direct, "https://attachment.invalid/");
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return undefined;
      }
      if (absolute) return parsed.href;
      if (!origin) return direct;
      const resolved = serverUrl(origin, direct);
      return /^https?:/iu.test(resolved) ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  const key =
    typeof attachment.r2_key === "string"
      ? attachment.r2_key.replace(/^uploads\//, "")
      : undefined;
  if (!key || !origin) return undefined;
  try {
    const resolved = serverUrl(origin, `/media/${key}`);
    return /^https?:/iu.test(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

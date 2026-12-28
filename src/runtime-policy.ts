const YURUMEET_PERMISSIONS_POLICY =
  "camera=(self), microphone=(), geolocation=()";

const HOSTED_APP_PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "display-capture=()",
].join(", ");

const HOSTED_APP_WORKER_CSP = [
  "sandbox allow-scripts allow-downloads",
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HOSTED_APP_FALLBACK_CSP = [
  "sandbox",
  "default-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HOSTED_SCRIPT_CONTENT_TYPES = new Set([
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
]);

function normalizedPathCandidates(request?: Request): string[] {
  if (!request) return [];
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return [];
  }
  const candidates = [pathname];
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded !== pathname) candidates.push(decoded);
  } catch {
    // A malformed escape must not hide valid ASCII escapes in another
    // segment: the router may still resolve an encoded /hosted prefix.
    const partiallyDecoded = pathname.replace(
      /%([0-7][0-9a-f])/giu,
      (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (partiallyDecoded !== pathname) candidates.push(partiallyDecoded);
  }
  return candidates.map((candidate) =>
    candidate.replace(/\/{2,}/gu, "/").toLowerCase(),
  );
}

function isHostedAppPath(request?: Request): boolean {
  return normalizedPathCandidates(request).some(
    (pathname) => pathname === "/hosted" || pathname.startsWith("/hosted/"),
  );
}

function isMediaPath(request?: Request): boolean {
  return normalizedPathCandidates(request).some(
    (pathname) =>
      pathname.startsWith("/media/") || pathname.startsWith("/api/media/"),
  );
}

function normalizeMimeType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export function hasOpaqueOriginSandboxCsp(csp: string | null): boolean {
  if (!csp) return false;
  for (const policy of csp.split(",")) {
    const directives = policy
      .split(";")
      .map((directive) => directive.trim())
      .filter(Boolean);
    const sandboxDirective = directives.find((directive) => {
      const name = directive.split(/\s+/u)[0]?.toLowerCase();
      return name === "sandbox";
    });
    if (!sandboxDirective) continue;
    const tokens = sandboxDirective
      .split(/\s+/u)
      .slice(1)
      .map((token) => token.toLowerCase());
    if (!tokens.includes("allow-same-origin")) {
      return true;
    }
  }
  return false;
}

function hasRequestCredentials(request: Request): boolean {
  return Boolean(
    request.headers.get("cookie")?.trim() ||
    request.headers.get("authorization")?.trim(),
  );
}

function isPrivateNoStoreCacheControl(cacheControl: string | null): boolean {
  if (!cacheControl) return false;
  const directives = new Set(
    cacheControl
      .split(",")
      .map((part) => part.trim().toLowerCase().split("=")[0]?.trim() ?? "")
      .filter(Boolean),
  );
  return (
    directives.has("private") &&
    directives.has("no-store") &&
    !directives.has("public")
  );
}

function appendVary(headers: Headers, tokens: readonly string[]): void {
  const existing = (headers.get("vary") ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  if (existing.includes("*")) return;
  const seen = new Set(existing.map((token) => token.toLowerCase()));
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      existing.push(token);
    }
  }
  headers.set("Vary", existing.join(", "));
}

function applyHeaders(
  response: Response,
  mutate: (headers: Headers) => void,
): Response {
  try {
    mutate(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    mutate(headers);
    const body =
      response.status === 204 || response.status === 304 ? null : response.body;
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function allowHttpsMedia(csp: string): string {
  const directives = csp
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean);
  const mediaIndex = directives.findIndex(
    (directive) =>
      directive === "media-src" || directive.startsWith("media-src "),
  );
  if (mediaIndex < 0) return csp;

  const tokens = directives[mediaIndex].split(/\s+/);
  if (!tokens.includes("https:")) tokens.push("https:");
  directives[mediaIndex] = tokens.join(" ");
  return directives.join("; ");
}

export function withYurumeetDocumentPolicy(
  response: Response,
  request?: Request,
): Response {
  if (response.status === 101) return response;

  if (isHostedAppPath(request)) {
    return applyHeaders(response, (headers) => {
      if (!hasOpaqueOriginSandboxCsp(headers.get("content-security-policy"))) {
        const mimeType = normalizeMimeType(headers.get("content-type"));
        headers.set(
          "Content-Security-Policy",
          HOSTED_SCRIPT_CONTENT_TYPES.has(mimeType)
            ? HOSTED_APP_WORKER_CSP
            : HOSTED_APP_FALLBACK_CSP,
        );
      }
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("X-Frame-Options", "DENY");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Permissions-Policy", HOSTED_APP_PERMISSIONS_POLICY);
    });
  }

  if (request && isMediaPath(request)) {
    const method = request.method.toUpperCase();
    if (
      (method === "GET" || method === "HEAD") &&
      (response.status === 200 ||
        response.status === 206 ||
        response.status === 304)
    ) {
      const credentialed = hasRequestCredentials(request);
      return applyHeaders(response, (headers) => {
        appendVary(headers, ["Cookie", "Authorization"]);
        if (
          credentialed &&
          !isPrivateNoStoreCacheControl(headers.get("cache-control"))
        ) {
          headers.set("Cache-Control", "private, no-store");
        }
      });
    }
    return response;
  }

  if (!(response.headers.get("content-type") ?? "").includes("text/html")) {
    return response;
  }

  return applyHeaders(response, (headers) => {
    headers.set("Permissions-Policy", YURUMEET_PERMISSIONS_POLICY);
    const csp = headers.get("Content-Security-Policy");
    if (csp) headers.set("Content-Security-Policy", allowHttpsMedia(csp));
  });
}

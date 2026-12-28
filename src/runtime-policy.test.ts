import { describe, expect, test } from "bun:test";

import {
  allowHttpsMedia,
  hasOpaqueOriginSandboxCsp,
  withYurumeetDocumentPolicy,
} from "./runtime-policy.ts";

describe("Yurumeet runtime document policy", () => {
  test("allows remote HTTPS video without broadening other directives", () => {
    expect(
      allowHttpsMedia(
        "default-src 'self'; media-src 'self' data: blob:; frame-ancestors 'none'",
      ),
    ).toBe(
      "default-src 'self'; media-src 'self' data: blob: https:; frame-ancestors 'none'",
    );
  });

  test("enables camera only for the same-origin QR scanner", () => {
    const response = withYurumeetDocumentPolicy(
      new Response("<!doctype html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'self'; media-src 'self' data: blob:",
        },
      }),
    );

    expect(response.headers.get("permissions-policy")).toBe(
      "camera=(self), microphone=(), geolocation=()",
    );
    expect(response.headers.get("content-security-policy")).toContain(
      "media-src 'self' data: blob: https:",
    );
  });

  test("does not rewrite API responses", () => {
    const response = new Response("{}", {
      headers: { "content-type": "application/json" },
    });
    expect(withYurumeetDocumentPolicy(response)).toBe(response);
  });

  test("detects opaque-origin CSP sandbox directives accurately", () => {
    expect(hasOpaqueOriginSandboxCsp(null)).toBe(false);
    expect(
      hasOpaqueOriginSandboxCsp("default-src 'self'; script-src 'self'"),
    ).toBe(false);
    expect(
      hasOpaqueOriginSandboxCsp(
        "sandbox allow-scripts allow-same-origin; default-src 'self'",
      ),
    ).toBe(false);
    expect(
      hasOpaqueOriginSandboxCsp(
        "sandbox allow-same-origin; sandbox allow-scripts",
      ),
    ).toBe(false);
    expect(
      hasOpaqueOriginSandboxCsp(
        "sandbox allow-scripts allow-downloads; default-src 'self'",
      ),
    ).toBe(true);
    expect(hasOpaqueOriginSandboxCsp("sandbox; default-src 'none'")).toBe(true);
    expect(
      hasOpaqueOriginSandboxCsp(
        "default-src 'self', sandbox allow-scripts; frame-ancestors 'none'",
      ),
    ).toBe(true);
  });

  test("enforces opaque-origin sandbox CSP on /hosted/* XML and unsandboxed responses", () => {
    const unsandboxedMainCsp =
      "default-src 'self'; script-src 'self' blob: https://static.cloudflareinsights.com; frame-ancestors 'none'";

    for (const [url, contentType] of [
      ["https://meet.example.test/hosted/sub/app/evil.xml", "application/xml"],
      [
        "https://meet.example.test/hosted/sub/app/evil.xml",
        "text/xml; charset=utf-8",
      ],
      [
        "https://meet.example.test/hosted/sub/app/feed.rss",
        "application/rss+xml",
      ],
      ["https://meet.example.test/%68osted/sub/app/evil.xml", "text/xml"],
      ["https://meet.example.test/%68osted/sub/app/evil.xml%ZZ", "text/xml"],
      [
        "https://meet.example.test/%68osted%2Fsub/app/evil.xml%ZZ",
        "application/xml",
      ],
      ["https://meet.example.test/hosted/sub/app/%ZZ", "text/xml"],
      ["https://meet.example.test//HOSTED/sub/app/evil.xml", "application/xml"],
      [
        "https://meet.example.test/hosted/sub/app/fallback.html",
        "text/html; charset=utf-8",
      ],
    ] as const) {
      const response = withYurumeetDocumentPolicy(
        new Response("<root/>", {
          headers: {
            "content-type": contentType,
            "content-security-policy": unsandboxedMainCsp,
          },
        }),
        new Request(url),
      );

      const csp = response.headers.get("content-security-policy") ?? "";
      expect(hasOpaqueOriginSandboxCsp(csp), `${url} (${contentType})`).toBe(
        true,
      );
      expect(csp).toContain("sandbox");
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).not.toContain("allow-scripts");
      expect(csp).toContain("default-src 'none'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("permissions-policy")).not.toContain(
        "camera=(self)",
      );
      expect(response.headers.get("permissions-policy")).toContain("camera=()");
    }
  });

  test("replaces allow-same-origin sandbox CSP on /hosted/* and preserves core sandboxed HTML/Worker policies", () => {
    const bypassAttempt = withYurumeetDocumentPolicy(
      new Response("<root/>", {
        headers: {
          "content-type": "application/xml",
          "content-security-policy":
            "sandbox allow-scripts allow-same-origin; default-src 'self'",
        },
      }),
      new Request("https://meet.example.test/hosted/sub/app/bypass.xml"),
    );
    const bypassCsp =
      bypassAttempt.headers.get("content-security-policy") ?? "";
    expect(hasOpaqueOriginSandboxCsp(bypassCsp)).toBe(true);
    expect(bypassCsp).not.toContain("allow-same-origin");

    const workerScript = withYurumeetDocumentPolicy(
      new Response("self.onmessage = () => {};", {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "content-security-policy": "default-src 'self'; script-src 'self'",
        },
      }),
      new Request("https://meet.example.test/hosted/sub/app/worker.js"),
    );
    const workerCsp = workerScript.headers.get("content-security-policy") ?? "";
    expect(hasOpaqueOriginSandboxCsp(workerCsp)).toBe(true);
    expect(workerCsp).toContain("sandbox allow-scripts allow-downloads");
    expect(workerCsp).not.toContain("allow-same-origin");

    const coreHostedHtmlCsp =
      "sandbox allow-scripts allow-downloads; default-src 'self' data: blob:; media-src 'self' data: blob:; frame-ancestors 'none'";
    const hostedHtml = withYurumeetDocumentPolicy(
      new Response("<!doctype html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": coreHostedHtmlCsp,
        },
      }),
      new Request("https://meet.example.test/hosted/sub/app/index.html"),
    );
    expect(hostedHtml.headers.get("content-security-policy")).toBe(
      coreHostedHtmlCsp,
    );
    expect(hostedHtml.headers.get("permissions-policy")).toContain("camera=()");
    expect(hostedHtml.headers.get("permissions-policy")).not.toContain(
      "camera=(self)",
    );

    const nonHostedHtml = withYurumeetDocumentPolicy(
      new Response("<!doctype html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'self'; media-src 'self' data: blob:",
        },
      }),
      new Request("https://meet.example.test/hosted-docs"),
    );
    expect(nonHostedHtml.headers.get("permissions-policy")).toBe(
      "camera=(self), microphone=(), geolocation=()",
    );
    expect(nonHostedHtml.headers.get("content-security-policy")).toContain(
      "media-src 'self' data: blob: https:",
    );
  });

  test("hardens credentialed /media/* and /api/media/* caching without breaking public or 403 responses", () => {
    for (const [url, authHeader] of [
      [
        "https://meet.example.test/media/abc.png",
        { cookie: "session=member-b" },
      ],
      [
        "https://meet.example.test/api/media/abc.mp4",
        { authorization: "Bearer token-b" },
      ],
    ] as const) {
      const response = withYurumeetDocumentPolicy(
        new Response("bytes", {
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control": "public, max-age=31536000",
          },
        }),
        new Request(url, { headers: authHeader }),
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("vary")).toBe("Cookie, Authorization");
    }

    const notModified = withYurumeetDocumentPolicy(
      new Response(null, {
        status: 304,
        headers: {
          "cache-control": "public, max-age=31536000",
          etag: '"abc"',
        },
      }),
      new Request("https://meet.example.test/media/abc.png", {
        headers: { cookie: "session=member-b" },
      }),
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("cache-control")).toBe("private, no-store");
    expect(notModified.headers.get("vary")).toBe("Cookie, Authorization");

    const publicAnonymous = withYurumeetDocumentPolicy(
      new Response("bytes", {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=31536000",
        },
      }),
      new Request("https://meet.example.test/media/public.png"),
    );
    expect(publicAnonymous.headers.get("cache-control")).toBe(
      "public, max-age=31536000",
    );
    expect(publicAnonymous.headers.get("vary")).toBe("Cookie, Authorization");

    const forbidden = withYurumeetDocumentPolicy(
      new Response(JSON.stringify({ error: "Authentication required" }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      }),
      new Request("https://meet.example.test/media/private.png"),
    );
    expect(forbidden.headers.get("cache-control")).toBe("no-store");

    // Immutable-headers fallback (e.g. workerd fetch() / ASSETS.fetch() responses).
    const immutableResponse = new Response("<root/>", {
      status: 200,
      headers: { "content-type": "application/xml" },
    });
    immutableResponse.headers.set = () => {
      throw new TypeError("Can't modify immutable headers");
    };
    const wrappedImmutable = withYurumeetDocumentPolicy(
      immutableResponse,
      new Request("https://meet.example.test/hosted/sub/app/start.xml"),
    );
    expect(wrappedImmutable).not.toBe(immutableResponse);
    expect(
      hasOpaqueOriginSandboxCsp(
        wrappedImmutable.headers.get("content-security-policy"),
      ),
    ).toBe(true);
  });
});

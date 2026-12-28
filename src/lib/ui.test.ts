import { describe, expect, test } from "bun:test";

import { attachmentSrc } from "./attachment-src.ts";

describe("attachmentSrc", () => {
  const origin = "https://meet.example.test";

  test("keeps valid HTTPS/HTTP media and relative paths", () => {
    expect(
      attachmentSrc({ url: "https://cdn.example.test/a.png" }, origin),
    ).toBe("https://cdn.example.test/a.png");
    expect(
      attachmentSrc({ url: "http://cdn.example.test/a.png" }, origin),
    ).toBe("http://cdn.example.test/a.png");
    expect(attachmentSrc({ url: "/media/a.png" }, origin)).toBe(
      `${origin}/media/a.png`,
    );
    expect(attachmentSrc({ url: "/media/a.png" })).toBe("/media/a.png");
    expect(attachmentSrc({ r2_key: "uploads/a.png" }, origin)).toBe(
      `${origin}/media/a.png`,
    );
  });

  test("rejects unsafe schemes even with URL-parser whitespace tricks", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "  javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "https://cdn.example.test/a\npng",
      "http://[",
      "https:relative",
      "https:",
      "https:///no-host",
    ]) {
      expect(attachmentSrc({ url }, origin), url).toBeUndefined();
      expect(attachmentSrc({ url }), url).toBeUndefined();
    }
  });

  test("malformed origins and media keys never throw during rendering", () => {
    expect(
      attachmentSrc({ url: "/media/a.png" }, "not an origin"),
    ).toBeUndefined();
    expect(
      attachmentSrc({ r2_key: "uploads/a.png" }, "not an origin"),
    ).toBeUndefined();
    expect(attachmentSrc({ r2_key: "uploads/a.png" })).toBeUndefined();
  });
});

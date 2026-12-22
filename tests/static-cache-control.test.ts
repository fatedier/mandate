import { describe, expect, test } from "bun:test";
import { staticCacheControl } from "../src/server/app/http-app.js";

describe("staticCacheControl", () => {
  test("unhashed entry points and brand assets revalidate", () => {
    expect(staticCacheControl("/")).toBe("no-cache");
    expect(staticCacheControl("/index.html")).toBe("no-cache");
    expect(staticCacheControl("/brand/logo.svg")).toBe("no-cache");
    expect(staticCacheControl("/projects")).toBe("no-cache"); // SPA route → index.html
  });
});

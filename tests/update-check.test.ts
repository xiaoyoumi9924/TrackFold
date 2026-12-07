import test from "node:test";
import assert from "node:assert/strict";
import {
  RELEASE_API_URL,
  RELEASE_PAGE_URL,
  checkForUpdate,
  compareSemver,
  parseReleaseResponse,
  sanitizeReleaseUrl,
} from "../server/update-check.ts";

test("compareSemver compares major, minor, patch and prerelease segments properly", () => {
  assert.equal(compareSemver("0.7.4", "0.7.5"), -1);
  assert.equal(compareSemver("v0.7.9", "v0.7.10"), -1);
  assert.equal(compareSemver("0.7.5", "0.7.5"), 0);
  assert.equal(compareSemver("0.8.0", "0.7.9"), 1);
  assert.equal(compareSemver("0.7.5-beta.1", "0.7.5"), -1);
  assert.equal(compareSemver("0.7.5", "0.7.5-beta.1"), 1);
  assert.equal(compareSemver("0.7.5-beta.1", "0.7.5-beta.2"), -1);
  assert.equal(compareSemver("invalid", "0.7.5"), 0);
  assert.equal(compareSemver("0.7.5", "invalid"), 0);
});

test("parseReleaseResponse parses valid release payloads and sanitizes untrusted URLs", () => {
  const fixedNow = new Date("2026-12-07T13:40:00.000Z");

  const newer = parseReleaseResponse(
    "0.7.4",
    {
      tag_name: "v0.7.5",
      html_url: "https://github.com/xiaoyoumi9924/TrackFold/releases/tag/v0.7.5",
      published_at: "2026-12-07T12:00:00Z",
    },
    fixedNow,
  );
  assert.deepEqual(newer, {
    currentVersion: "0.7.4",
    latestVersion: "0.7.5",
    hasUpdate: true,
    releaseUrl: "https://github.com/xiaoyoumi9924/TrackFold/releases/tag/v0.7.5",
    publishedAt: "2026-12-07T12:00:00Z",
    checkedAt: "2026-12-07T13:40:00.000Z",
  });

  const upToDate = parseReleaseResponse(
    "0.7.5",
    {
      tag_name: "v0.7.5",
      html_url: "javascript:alert(1)",
    },
    fixedNow,
  );
  assert.equal(upToDate.hasUpdate, false);
  assert.equal(upToDate.releaseUrl, RELEASE_PAGE_URL);

  assert.equal(sanitizeReleaseUrl("https://evil.example/releases/tag/v1.0.0"), RELEASE_PAGE_URL);
  assert.equal(sanitizeReleaseUrl("https://github.com/other/repo/releases/tag/v1.0.0"), RELEASE_PAGE_URL);

  assert.throws(
    () => parseReleaseResponse("0.7.5", { tag_name: "nightly" }, fixedNow),
    /未能识别最新版本信息/,
  );
});

test("checkForUpdate handles success, rate limiting and network errors", async () => {
  let capturedUrl = "";
  let capturedHeaders: HeadersInit | undefined;
  const okResult = await checkForUpdate("0.7.4", (async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = init?.headers;
    return new Response(
      JSON.stringify({
        tag_name: "v0.7.5",
        html_url: "https://github.com/xiaoyoumi9924/TrackFold/releases/tag/v0.7.5",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch);

  assert.equal(capturedUrl, RELEASE_API_URL);
  assert.deepEqual(capturedHeaders, {
    Accept: "application/vnd.github+json",
    "User-Agent": "Shiyin/0.7.4",
  });
  assert.equal(okResult.hasUpdate, true);
  assert.equal(okResult.latestVersion, "0.7.5");

  await assert.rejects(
    checkForUpdate("0.7.5", (async () => new Response("rate limited", { status: 429 })) as typeof fetch),
    /请求过于频繁/,
  );

  await assert.rejects(
    checkForUpdate("0.7.5", (async () => new Response("rate limited", { status: 403 })) as typeof fetch),
    /请求过于频繁/,
  );

  await assert.rejects(
    checkForUpdate("0.7.5", (async () => {
      throw new Error("ECONNRESET");
    }) as typeof fetch),
    /无法连接更新服务/,
  );

  await assert.rejects(
    checkForUpdate("0.7.5", (async () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }) as typeof fetch),
    /超时/,
  );
});

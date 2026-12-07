import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildDiagnosticReport, redactSensitiveText } from "../server/diagnostics.ts";
import type { Job, VideoTask } from "../shared/types.ts";

test("redactSensitiveText strips user home paths, headers, tokens, query secrets and hex keys", () => {
  const input = [
    "failed at /Users/alice/Music/Shiyin/secret-song.mp3 and /home/bob/audio",
    "win path C:\\Users\\carol\\AppData\\Local\\Shiyin",
    "Cookie: sessionid=abc123; sid_tt=secret",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "X-Shiyin-Token=my-secret-token SHIYIN_SESSION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "session_cookie=\"foo=bar\"",
    "https://example.com/path?token=secret123&msToken=xyz&ok=1&signature=sig456",
  ].join("\n");

  const redacted = redactSensitiveText(input, "/Users/alice");
  assert.equal(redacted.includes("alice"), false);
  assert.equal(redacted.includes("bob"), false);
  assert.equal(redacted.includes("carol"), false);
  assert.equal(redacted.includes("abc123"), false);
  assert.equal(redacted.includes("sid_tt=secret"), false);
  assert.equal(redacted.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(redacted.includes("my-secret-token"), false);
  assert.equal(redacted.includes("0123456789abcdef0123456789abcdef"), false);
  assert.equal(redacted.includes("foo=bar"), false);
  assert.equal(redacted.includes("secret123"), false);
  assert.equal(redacted.includes("xyz"), false);
  assert.equal(redacted.includes("sig456"), false);

  assert.match(redacted, /<HOME>/);
  assert.match(redacted, /Authorization=\[REDACTED\]/);
  assert.match(redacted, /session_cookie=\[REDACTED\]/);
  assert.match(redacted, /ok=1/);

  assert.match(redactSensitiveText("Bearer tok_12345"), /^Bearer \[REDACTED\]$/);
  assert.equal(
    redactSensitiveText("raw key 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
    "raw key [REDACTED_HEX64]",
  );
});

test("buildDiagnosticReport summarizes counts, omits personal titles/paths, and redacts desktop.log", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "shiyin-diag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    path.join(dir, "desktop.log"),
    [
      "2026-12-07T01:00:00Z started /Users/tester/Library/Application Support/拾音",
      "2026-12-07T01:01:00Z X-Shiyin-Token=secret-token-value error",
    ].join("\n"),
    "utf8",
  );

  const jobs: Job[] = [
    {
      id: "j1",
      title: "机密歌名不应该出现",
      artist: "私密歌手",
      platform: "qishui",
      status: "completed",
      completeness: "full",
      progress: 100,
      message: "音频已保存",
      format: "mp3",
      createdAt: "2026-12-07T10:00:00Z",
      filePath: "/Users/tester/Music/secret.mp3",
      outputDir: "/Users/tester/Music",
    },
    ...Array.from({ length: 16 }, (_, idx) => ({
      id: `f${idx}`,
      title: `不应出现标题-${idx}`,
      artist: "歌手",
      platform: "douyin" as const,
      status: "failed" as const,
      completeness: "unknown" as const,
      failureKind: "network" as const,
      progress: 0,
      message: `请求失败 /Users/tester/temp-${idx}?token=secret-${idx}`,
      format: "mp3",
      createdAt: new Date(Date.UTC(2026, 11, 7, 11, idx)).toISOString(),
    })),
  ];

  const videos: VideoTask[] = [
    {
      id: "v1",
      title: "私密视频标题",
      platform: "bilibili",
      status: "failed",
      message: "Cookie=bili-secret failed",
      createdAt: "2026-12-07T12:00:00Z",
    },
  ];

  const report = buildDiagnosticReport({
    version: "0.7.5",
    desktop: true,
    localDir: dir,
    ffmpeg: true,
    ffprobe: true,
    browserCount: 1,
    nativePicker: true,
    separation: { state: "available", available: true, installable: false },
    queue: { paused: false, active: 0, waiting: 0, limit: 10, lastSummary: null },
    jobs,
    videos,
    homeDir: "/Users/tester",
    now: new Date("2026-12-07T13:55:00Z"),
  });

  assert.equal(report.version, "0.7.5");
  assert.equal(report.summary.audioTotal, 17);
  assert.equal(report.summary.audioCompleted, 1);
  assert.equal(report.summary.audioFailed, 16);
  assert.equal(report.summary.videoFailed, 1);
  assert.equal(report.recentFailures.length, 15);
  assert.equal(report.recentFailures[0]?.kind, "video");
  assert.equal(report.recentDesktopLog.length, 2);

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("机密歌名不应该出现"), false);
  assert.equal(serialized.includes("私密视频标题"), false);
  assert.equal(serialized.includes("bili-secret"), false);
  assert.equal(serialized.includes("secret-token-value"), false);
  assert.equal(serialized.includes("/Users/tester"), false);
});

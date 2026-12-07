import { closeSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AudioQueueState, Job, VideoTask } from "../shared/types.ts";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSensitiveText(text: string, homeDir = os.homedir()): string {
  if (!text) return "";
  let output = text;

  if (homeDir && homeDir !== "/" && homeDir !== "\\") {
    const normalizedHome = homeDir.replace(/[\\/]+$/, "");
    const variants = new Set([
      normalizedHome,
      normalizedHome.replaceAll("/", "\\"),
      normalizedHome.replaceAll("\\", "/"),
    ]);
    for (const variant of variants) {
      if (!variant) continue;
      output = output.replace(new RegExp(escapeRegExp(variant), "gi"), "<HOME>");
    }
  }

  output = output
    .replace(/\/Users\/[^/\s"'`]+/g, "/Users/<USER>")
    .replace(/\/home\/[^/\s"'`]+/g, "/home/<USER>")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "C:\\Users\\<USER>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(Cookie|Set-Cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^\r\n\]}]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b(Authorization)\s*[:=]\s*("[^"]*"|'[^']*'|Bearer\s+\[REDACTED\]|[^\s;,\]}]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b(X-Shiyin-Token|session_cookie|SHIYIN_SESSION_KEY)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s;,\]}]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /([?&](?:token|signature|sig|auth|cookie|session|key|ticket|msToken|X-Bogus)=)[^&#\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED_HEX64]");

  return output;
}

export function readTailLines(filePath: string, maxBytes = 64 * 1024, maxLines = 80): string[] {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    if (!size) return [];
    const readSize = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readSize);
    fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, buffer, 0, readSize, offset);
    const content = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
    return lines.slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export interface DiagnosticReportInput {
  version: string;
  desktop: boolean;
  localDir: string;
  ffmpeg: boolean;
  ffprobe: boolean;
  browserCount: number;
  nativePicker: boolean;
  separation: {
    state: string;
    available: boolean;
    installable: boolean;
  };
  queue: AudioQueueState;
  jobs: Job[];
  videos: VideoTask[];
  homeDir?: string;
  now?: Date;
}

export function buildDiagnosticReport(input: DiagnosticReportInput) {
  const homeDir = input.homeDir ?? os.homedir();
  const now = input.now ?? new Date();

  const audioFailures = input.jobs
    .filter((job) => job.status === "failed")
    .map((job) => ({
      kind: "audio" as const,
      platform: job.platform,
      status: job.status,
      ...(job.failureKind ? { failureKind: job.failureKind } : {}),
      message: redactSensitiveText(job.message || "", homeDir),
      createdAt: job.createdAt,
    }));

  const videoFailures = input.videos
    .filter((task) => task.status === "failed")
    .map((task) => ({
      kind: "video" as const,
      platform: task.platform,
      status: task.status,
      message: redactSensitiveText(task.message || "", homeDir),
      createdAt: task.createdAt || "",
    }));

  const recentFailures = [...audioFailures, ...videoFailures]
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
    .slice(0, 15);

  const recentDesktopLog = readTailLines(path.join(input.localDir, "desktop.log")).map((line) =>
    redactSensitiveText(line, homeDir),
  );

  return {
    generatedAt: now.toISOString(),
    version: input.version,
    desktop: input.desktop,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    environment: {
      ffmpeg: input.ffmpeg,
      ffprobe: input.ffprobe,
      browserCount: input.browserCount,
      nativePicker: input.nativePicker,
      separation: {
        state: input.separation.state,
        available: input.separation.available,
        installable: input.separation.installable,
      },
    },
    queue: {
      paused: input.queue.paused,
      active: input.queue.active,
      waiting: input.queue.waiting,
      limit: input.queue.limit,
    },
    summary: {
      audioTotal: input.jobs.length,
      audioCompleted: input.jobs.filter((job) => job.status === "completed").length,
      audioFailed: audioFailures.length,
      audioInterrupted: input.jobs.filter((job) => job.interrupted).length,
      videoTotal: input.videos.length,
      videoCompleted: input.videos.filter((task) => task.status === "completed").length,
      videoFailed: videoFailures.length,
    },
    recentFailures,
    recentDesktopLog,
  };
}

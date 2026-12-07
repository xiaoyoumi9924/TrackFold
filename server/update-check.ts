export const RELEASE_API_URL = "https://api.github.com/repos/xiaoyoumi9924/TrackFold/releases/latest";
export const RELEASE_PAGE_URL = "https://github.com/xiaoyoumi9924/TrackFold/releases/latest";

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt?: string;
  checkedAt: string;
}

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const RELEASE_TAG_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

function parseSemver(version: string) {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || "",
  };
}

function comparePrerelease(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const partsA = a.split(".");
  const partsB = b.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const left = partsA[i];
    const right = partsB[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/.test(left) ? Number(left) : undefined;
    const rightNum = /^\d+$/.test(right) ? Number(right) : undefined;
    if (leftNum !== undefined && rightNum !== undefined) {
      if (leftNum !== rightNum) return leftNum < rightNum ? -1 : 1;
      continue;
    }
    if (leftNum !== undefined) return -1;
    if (rightNum !== undefined) return 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two semver strings (`-1` if current < latest, `0` if equal/unparseable, `1` if current > latest).
 */
export function compareSemver(current: string, latest: string): number {
  const left = parseSemver(current);
  const right = parseSemver(latest);
  if (!left || !right) return 0;
  for (const [a, b] of [
    [left.major, right.major],
    [left.minor, right.minor],
    [left.patch, right.patch],
  ] as const) {
    if (a !== b) return a < b ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Restrict release links to the repository's HTTPS release pages on github.com.
 */
export function sanitizeReleaseUrl(url: unknown): string {
  if (typeof url !== "string" || !url.trim()) return RELEASE_PAGE_URL;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname === "github.com" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      parsed.pathname.startsWith("/xiaoyoumi9924/TrackFold/releases/")
    ) {
      return parsed.toString();
    }
  } catch {
    // Fall back to the canonical releases page on malformed URLs.
  }
  return RELEASE_PAGE_URL;
}

export function parseReleaseResponse(currentVersion: string, payload: unknown, now = new Date()): UpdateCheckResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("未能识别最新版本信息。");
  }
  const record = payload as Record<string, unknown>;
  const rawTag = typeof record.tag_name === "string" ? record.tag_name.trim() : "";
  const tagMatch = RELEASE_TAG_PATTERN.exec(rawTag);
  if (!tagMatch) {
    throw new Error("未能识别最新版本信息。");
  }
  const normalizedCurrent = currentVersion.trim().replace(/^v/, "");
  const latestVersion = tagMatch[1];
  const publishedAt =
    typeof record.published_at === "string" && !Number.isNaN(Date.parse(record.published_at))
      ? record.published_at
      : undefined;

  return {
    currentVersion: normalizedCurrent,
    latestVersion,
    hasUpdate: compareSemver(normalizedCurrent, latestVersion) < 0,
    releaseUrl: sanitizeReleaseUrl(record.html_url),
    ...(publishedAt ? { publishedAt } : {}),
    checkedAt: now.toISOString(),
  };
}

export async function checkForUpdate(currentVersion: string, fetcher: typeof fetch = fetch): Promise<UpdateCheckResult> {
  let response: Response;
  try {
    response = await fetcher(RELEASE_API_URL, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `Shiyin/${currentVersion.trim() || "0.0.0"}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error("连接更新服务超时，请检查网络后重试。");
    }
    throw new Error("无法连接更新服务，请检查网络后重试。");
  }

  if (response.status === 403 || response.status === 429) {
    throw new Error("检查更新请求过于频繁，请稍后再试。");
  }
  if (!response.ok) {
    throw new Error(`检查更新失败（${response.status}），请稍后重试。`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error("未能识别最新版本信息。");
  }
  return parseReleaseResponse(currentVersion, data);
}

import type { Job, Resource } from "../../shared/types.ts";

export interface Plan {
  resource: Resource;
  streams: {
    id: string;
    url: string;
    backupUrls?: string[];
    format: string;
    auth?: string;
    headers?: Record<string, string>;
  }[];
  inputFile?: string;
  createdAt?: number;
  expiresAt?: number;
}

export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const sourceDomains = [
  "bilibili.com",
  "b23.tv",
  "bilivideo.com",
  "bilivideo.cn",
  "mountaintoys.cn",
  "hdslb.com",
  "douyin.com",
  "douyinstatic.com",
  "qishui.com",
  "iesdouyin.com",
  "amemv.com",
  "douyinvod.com",
  "bytecdn.cn",
  "bytecdn.com",
  "pstatp.com",
  "snssdk.com",
  "ibytedtos.com",
  "byteimg.com",
  "douyinpic.com",
  "bdxiguaimg.com",
  "zjcdn.com",
];

export function allowedUrl(value: string) {
  const u = new URL(value);
  if (
    !["https:", "http:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    (u.port &&
      !(
        ["4483", "8082"].includes(u.port) &&
        ["mountaintoys.cn", "bilivideo.cn", "bilivideo.com"].some((d) => u.hostname.endsWith("." + d))
      )) ||
    !sourceDomains.some((d) => u.hostname === d || u.hostname.endsWith("." + d))
  ) {
    throw new Error(`平台资源域名暂未支持（${u.host}）。`);
  }
  return u;
}

export function extractLink(text: string) {
  const match = text.match(/https?:\/\/[^\s<>"\]\[\u00a0]+/);
  if (!match) throw new Error("请粘贴汽水音乐、抖音或 B 站的分享链接。");
  const value = match[0].replace(/[，。；！）)]+$/, "");
  allowedUrl(value);
  return value;
}

export async function platformFetch(url: string, init: RequestInit = {}) {
  let current = url;
  let headers = new Headers(init.headers);
  if (!headers.has("User-Agent")) headers.set("User-Agent", UA);
  for (let i = 0; i < 7; i++) {
    const target = allowedUrl(current);
    if (target.protocol === "http:" && (headers.has("Cookie") || headers.has("Authorization"))) {
      throw new Error("登录信息只能通过 HTTPS 发送。");
    }
    const r = await fetch(current, {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(20000),
      headers,
    });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const next = new URL(r.headers.get("location") || "", current);
      if (next.origin !== new URL(current).origin) {
        headers = new Headers(headers);
        headers.delete("Cookie");
        headers.delete("Authorization");
      }
      current = next.href;
      continue;
    }
    if (!r.ok) {
      throw Object.assign(
        new Error(`平台暂时未返回资源（${r.status}），请稍后重试。`),
        { status: r.status },
      );
    }
    return r;
  }
  throw new Error("分享链接跳转次数过多。");
}

export function completeness(
  full: number,
  actual: number,
  previewDuration?: number,
): Resource["completeness"] {
  if (
    previewDuration &&
    Math.abs(actual - previewDuration) < 1.5 &&
    full > actual + 1
  ) {
    return "preview";
  }
  if (full && actual && actual < full - 1.5) return "preview";
  return "unknown";
}

export function modelOf(value: any) {
  if (!value) return null;
  try {
    return typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return null;
  }
}

export function coverOf(value: any) {
  if (typeof value === "string") return value;
  if (value?.uri && value?.urls?.[0]) {
    return `${value.urls[0]}${value.uri}~c5_375x375.jpg`;
  }
  return value?.url_list?.[0] || value?.urlList?.[0] || value?.urls?.[0];
}

export function planNeedsRefresh(plan: Plan, now = Date.now()) {
  return (
    !plan.inputFile &&
    ((plan.expiresAt !== undefined && plan.expiresAt < now + 30000) ||
      (plan.createdAt !== undefined && now - plan.createdAt > 10 * 60 * 1000))
  );
}

export function selectEquivalentChoice(
  plan: Plan,
  selection?: Job["selection"],
) {
  if (!selection) {
    return plan.resource.choices
      .slice()
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]?.id;
  }
  const matching = plan.resource.choices.filter(
    (c) =>
      (!selection.quality || c.quality === selection.quality) &&
      (!selection.format || c.format === selection.format),
  );
  const candidate = matching.sort(
    (a, b) =>
      Math.abs((a.bitrate || 0) - (selection.bitrate || 0)) -
      Math.abs((b.bitrate || 0) - (selection.bitrate || 0)),
  )[0];
  if (!candidate) throw new Error("原音质已不可用，请重新解析并选择音质。");
  return candidate.id;
}

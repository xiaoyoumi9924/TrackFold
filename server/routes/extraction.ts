import { Router } from "express";
import { randomUUID } from "node:crypto";
import path from "node:path";
import multer from "multer";
import type { Job, Resource } from "../../shared/types.ts";
import type { Plan } from "../providers.ts";
import { probe } from "../media.ts";
import { checksum } from "../storage.ts";
import { parentPort } from "../desktop-bridge.ts";
import { removeTemporary } from "../temporary-media.ts";

export interface ExtractionRouterDeps {
  temp: string;
  plans: Map<string, Plan>;
  claimedUploads: Map<string, Plan>;
  jobs: Map<string, Job>;
  isClosing: () => boolean;
  resolveInput: (input: string) => Promise<Resource>;
  register: (plan: Plan) => Resource;
  discardPlan: (plan: Plan) => Promise<void>;
  createJob: (options: {
    token: string;
    format: string;
    choice?: string;
    allowPreview?: boolean;
    forceCopy?: boolean;
    metadata?: unknown;
    outputDir?: string;
    organization?: unknown;
    reuseActive?: boolean;
  }) => Job;
  publicJob: (job: Job) => Job & { fileExists: boolean };
}

export function createExtractionRouter(deps: ExtractionRouterDeps) {
  const router = Router();
  const upload = multer({
    dest: deps.temp,
    limits: { fileSize: 500 * 1024 * 1024, files: 1 },
  });

  router.post("/api/resolve", async (req, res, next) => {
    try {
      const input = String(req.body.input || "").trim();
      if (!input) throw new Error("请先粘贴分享链接。");
      res.json(await deps.resolveInput(input));
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/upload", upload.single("file"), async (req, res, next) => {
    try {
      if (!req.file) throw new Error("请选择音频或视频文件。");
      const info = await probe(req.file.path);
      const name = Buffer.from(req.file.originalname, "latin1").toString("utf8");
      const lyricsTag =
        info.tags.lyrics ||
        info.tags["lyrics-chi"] ||
        info.tags["lyrics-eng"] ||
        info.tags["lyrics-xxx"] ||
        info.tags.unsyncedlyrics ||
        "";
      const plan: Plan = {
        resource: {
          token: randomUUID(),
          platform: "local",
          sourceId: await checksum(req.file.path),
          title: info.tags.title || path.parse(name).name,
          artist: info.tags.artist || "本地文件",
          album: info.tags.album || "",
          ...(info.tags.date || info.tags.year ? { year: info.tags.date || info.tags.year } : {}),
          ...(info.tags.genre ? { genre: info.tags.genre } : {}),
          ...(info.tags.comment ? { comment: info.tags.comment } : {}),
          ...(lyricsTag ? { lyrics: lyricsTag } : {}),
          duration: info.duration,
          completeness: "full",
          note: "从你选择的本地文件中提取音轨。",
          choices: [{ id: "original", label: "原始音轨", format: info.codec }],
        },
        streams: [],
        inputFile: req.file.path,
      };
      if (deps.isClosing() || res.destroyed) {
        await removeTemporary(req.file.path);
        return;
      }
      res.json(deps.register(plan));
    } catch (e) {
      if (req.file) await removeTemporary(req.file.path);
      next(e);
    }
  });

  // Discard only unsubmitted local uploads; active jobs retain their source until completion.
  router.delete("/api/uploads/:token", async (req, res, next) => {
    try {
      const token = String(req.params.token);
      const plan = deps.plans.get(token);
      if (deps.claimedUploads.has(token)) {
        return res.status(409).json({ error: "文件已加入任务，不能移除正在使用的来源。" });
      }
      if (plan?.inputFile) await deps.discardPlan(plan);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // Called only by the authenticated desktop process after a browser handoff.
  router.post("/api/extension/douyin", async (req, res, next) => {
    try {
      if (!parentPort) return res.status(403).json({ error: "请使用拾音桌面版。" });
      const id = String(req.body.id || "");
      if (!/^\d{15,22}$/.test(id)) throw new Error("视频编号无效。");
      const resource = await deps.resolveInput(`https://www.douyin.com/video/${id}`);
      const before = deps.jobs.size;
      const job = deps.createJob({ token: resource.token, format: "mp3" });
      res.json({ ...deps.publicJob(job), reused: before === deps.jobs.size });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/extension/bilibili", async (req, res, next) => {
    try {
      if (!parentPort) return res.status(403).json({ error: "请使用拾音桌面版。" });
      const id = String(req.body.id || "");
      const part = Number(req.body.part);
      if (!/^BV[0-9A-Za-z]{10}$/.test(id) || !Number.isSafeInteger(part) || part < 1 || part > 10000) {
        throw new Error("视频或分 P 编号无效。");
      }
      const resource = await deps.resolveInput(`https://www.bilibili.com/video/${id}?p=${part}`);
      const before = deps.jobs.size;
      const job = deps.createJob({ token: resource.token, format: "mp3" });
      res.json({ ...deps.publicJob(job), reused: before === deps.jobs.size });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

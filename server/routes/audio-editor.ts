import { Router } from "express";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Job, LibrarySettings } from "../../shared/types.ts";
import type { Plan } from "../providers.ts";
import { clipRange, metadataOf } from "../library.ts";
import { probe, run } from "../media.ts";
import { existingDirectory, jobFile, type OutputStorage } from "../storage.ts";
import { removeTemporary } from "../temporary-media.ts";

export interface AudioEditorRouterDeps {
  jobs: Map<string, Job>;
  deletingJobs: Set<string>;
  playlistRequests: Set<AbortController>;
  queue: { job: Job; plan: Plan; choice: string }[];
  temp: string;
  legacyOutput: string;
  storage: OutputStorage;
  getOrganization: () => LibrarySettings;
  save: (job: Job, changes?: Partial<Job>) => void;
  drain: () => void;
  publicJob: (job: Job) => Job & { fileExists: boolean };
}

export function createAudioEditorRouter(deps: AudioEditorRouterDeps) {
  const router = Router();

  router.get("/api/jobs/:id/audio-codec", async (req, res, next) => {
    try {
      const job = deps.jobs.get(String(req.params.id));
      const file = job && jobFile(job, deps.legacyOutput);
      if (job?.status !== "completed" || !file || !existsSync(file)) {
        return res.status(404).json({ error: "原音频文件不存在，请先重新定位或导入文件。" });
      }
      const info = await probe(file, AbortSignal.timeout(10000));
      res.json({ codec: info.codec });
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/jobs/:id/waveform", async (req, res, next) => {
    const job = deps.jobs.get(String(req.params.id));
    const file = job && jobFile(job, deps.legacyOutput);
    if (job?.status !== "completed" || !file || !existsSync(file)) {
      return res.sendStatus(404);
    }
    const controller = new AbortController();
    deps.playlistRequests.add(controller);
    const abort = () => {
      deps.playlistRequests.delete(controller);
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", abort);
    const output = path.join(deps.temp, `wave-${randomUUID()}.jpg`);
    try {
      await run(
        "ffmpeg",
        [
          "-nostdin",
          "-y",
          "-v",
          "error",
          "-protocol_whitelist",
          "file,pipe",
          "-i",
          file,
          "-filter_complex",
          "[0:a:0]aformat=channel_layouts=mono,showwavespic=s=1000x160:colors=0xff9077[wave];color=c=0x382c28:s=1000x160:d=1[bg];[bg][wave]overlay=shortest=1",
          "-frames:v",
          "1",
          output,
        ],
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      );
      res.type("jpeg").sendFile(output, async (err) => {
        await removeTemporary(output);
        if (err && !res.headersSent) next(err);
      });
    } catch (e) {
      await removeTemporary(output);
      if (!res.destroyed) next(e);
    }
  });

  router.post(["/api/jobs/:id/clip", "/api/jobs/:id/organize"], async (req, res, next) => {
    try {
      const parent = deps.jobs.get(String(req.params.id));
      const file = parent && jobFile(parent, deps.legacyOutput);
      if (parent && deps.deletingJobs.has(parent.id)) {
        throw new Error("音频正在移除，请稍后重试。");
      }
      if (parent?.status !== "completed" || !file || !existsSync(file)) {
        throw new Error("原音频文件不存在，请先重新定位或导入文件。");
      }
      const organizing = req.path.endsWith("/organize");
      const clip = organizing ? undefined : clipRange(req.body.clip, parent.duration || 0);
      const format = req.body.format;
      if (!(organizing ? ["original", "mp3", "m4a"] : ["mp3", "m4a", "wav"]).includes(format)) {
        throw new Error("请选择 MP3、M4A 或 WAV。");
      }
      const metadata = metadataOf(req.body.metadata, {
        title: organizing ? parent.title : `${parent.title}（片段）`,
        artist: parent.artist,
        album: parent.metadata?.album,
        year: parent.metadata?.year,
        genre: parent.metadata?.genre,
        comment: parent.metadata?.comment,
        lyrics: organizing ? parent.metadata?.lyrics : undefined,
      });
      const existing = [...deps.jobs.values()].find(
        (j) =>
          JSON.stringify(j.metadata) === JSON.stringify(metadata) &&
          j.parentJobId === parent.id &&
          j.format === format &&
          JSON.stringify(j.clip) === JSON.stringify(clip) &&
          !["completed", "failed", "cancelled"].includes(j.status),
      );
      if (existing) return res.status(200).json(deps.publicJob(existing));
      const organization = deps.getOrganization();
      const plan: Plan = {
        resource: {
          token: randomUUID(),
          platform: parent.platform,
          sourceId: parent.sourceId || parent.id,
          title: metadata.title,
          artist: metadata.artist,
          duration: clip ? clip.end - clip.start : parent.duration || 0,
          completeness: parent.completeness,
          note: "从已保存音频截取",
          choices: [],
        },
        streams: [],
        inputFile: file,
      };
      const job: Job = {
        id: randomUUID(),
        title: metadata.title,
        artist: metadata.artist,
        metadata,
        naming: organization.naming,
        embedCover: organization.embedCover,
        cover: parent.cover,
        platform: parent.platform,
        sourceId: parent.sourceId,
        completeness: parent.completeness,
        parentJobId: parent.id,
        clip,
        kind: organizing ? "organized" : "clip",
        format,
        status: "queued",
        progress: 0,
        message: organizing ? "等待另存整理版" : "等待截取片段",
        createdAt: new Date().toISOString(),
        outputDir: existingDirectory(deps.storage.outputDir),
      };
      deps.save(job);
      deps.queue.push({ job, plan, choice: "" });
      queueMicrotask(deps.drain);
      res.status(201).json(deps.publicJob(job));
    } catch (e) {
      next(e);
    }
  });

  return router;
}

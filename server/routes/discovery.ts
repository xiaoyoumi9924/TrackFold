import { Router } from "express";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import type { AccountPlatform, AccountState, Job, LibrarySettings, Resource } from "../../shared/types.ts";
import type { AccountStore } from "../accounts.ts";
import type { Batches } from "../batches.ts";
import { existingDirectory, type OutputStorage } from "../storage.ts";
import { planNeedsRefresh, type Plan } from "../providers.ts";
import { readPlaylist } from "../playlists.ts";
import { searchTracks, myPlaylists } from "../discovery.ts";
import { run } from "../media.ts";
import { removeTemporary } from "../temporary-media.ts";

export interface DiscoveryRouterDeps {
  temp: string;
  accounts: AccountStore;
  storage: OutputStorage;
  jobs: Map<string, Job>;
  plans: Map<string, Plan>;
  batches: Batches;
  previewRequests: Set<AbortController>;
  playlistRequests: Set<AbortController>;
  getClosing: () => boolean;
  getOrganization: () => LibrarySettings;
  checkAccount: (platform: AccountPlatform) => Promise<AccountState>;
  register: (plan: Plan) => Resource;
  readQishuiTrack: (id: string, options?: { signal?: AbortSignal; preview?: boolean }) => Promise<Plan>;
  downloadAudioStream: (stream: Plan["streams"][number], destination: string, signal: AbortSignal, progress: (n: number) => void, maxBytes?: number) => Promise<void>;
  prepareStreamFile: (stream: Plan["streams"][number], input: string, scratch: string, signal: AbortSignal) => Promise<string>;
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
  }, batchId?: string, discoveryItemId?: string) => Job;
  publicJob: (job: Job) => Job & { fileExists: boolean };
}

export function createDiscoveryRouter(deps: DiscoveryRouterDeps) {
  const router = Router();
  const {
    temp, accounts, storage, jobs, plans, batches,
    previewRequests, playlistRequests, getClosing, getOrganization,
    checkAccount, register, readQishuiTrack, downloadAudioStream,
    prepareStreamFile, createJob, publicJob,
  } = deps;

  router.post("/api/discovery/preview", async (req, res, next) => {
    if (getClosing()) return res.status(409).json({ error: "拾音正在退出。" });
    if (previewRequests.size >= 3) return res.status(429).json({ error: "试听请求较多，请稍后再试。" });
    if (typeof req.body?.id !== "string" || !/^[1-9]\d{5,24}$/.test(req.body.id))
      return res.status(400).json({ error: "歌曲编号无效。" });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]);
    previewRequests.add(controller);
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", disconnected);
    let scratch: string | undefined;
    try {
      const plan = await readQishuiTrack(req.body.id, { signal, preview: true });
      const choice = plan.resource.choices.find(item => item.format === "m4a" || item.format === "aac");
      const stream = plan.streams.find(item => item.id === (choice?.id ?? plan.resource.choices[0]?.id));
      if (!stream) throw new Error("这首歌暂时没有可用的试听资源。");
      scratch = await mkdtemp(path.join(temp, "试听-"));
      const downloaded = path.join(scratch, "source.bin");
      await downloadAudioStream(stream, downloaded, signal, () => {}, 48 * 1024 * 1024);
      const source = await prepareStreamFile(stream, downloaded, scratch, signal);
      const preview = path.join(scratch, "preview.mp3");
      await run("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", source,
        "-map", "0:a:0", "-vn", "-t", "60", "-c:a", "libmp3lame", "-b:a", "128k", preview], signal);
      res.type("mp3");
      await new Promise<void>((resolve, reject) => res.sendFile(preview, error => error ? reject(error) : resolve()));
    } catch (error) { if (!res.destroyed) next(error); }
    finally {
      res.off("close", disconnected);
      previewRequests.delete(controller);
      if (scratch) await removeTemporary(scratch, true);
    }
  });

  router.get("/api/discovery/batches", (_, res) => res.json(batches.discoveryHistory(id => {
    const job = jobs.get(id);
    return !!job && job.status !== "completed";
  })));

  router.post("/api/discovery/batches", (req, res, next) => {
    try {
      if (getClosing()) throw new Error("拾音正在退出。");
      const { tracks, title, format, allowPreview } = req.body ?? {};
      if (format !== undefined && format !== "mp3" && format !== "m4a" && format !== "original")
        throw new Error("请选择有效输出格式。");
      const autoSave = format === undefined ? undefined : {
        ...getOrganization(), format, outputDir: existingDirectory(storage.outputDir), allowPreview: allowPreview === true,
      };
      res.status(201).json(batches.createDiscovery(tracks, title, autoSave));
    } catch (error) { next(error); }
  });

  router.get("/api/discovery/batches/:id", (req, res, next) => {
    try { res.json(batches.discoveryBatch(req.params.id)); }
    catch (error) { next(error); }
  });

  router.post("/api/discovery/batches/:id/:action", async (req, res, next) => {
    try {
      if (getClosing()) throw new Error("拾音正在退出。");
      const batch = batches.discoveryBatch(req.params.id);
      if (req.params.action === "stop") res.json(batches.cancel(batch.id));
      else if (req.params.action === "retry") res.json(batches.resumeDiscovery(batch.id));
      else if (req.params.action === "resource") {
        const item = batch.items.find(item => item.id === req.body?.itemId);
        if (item?.status !== "ready" || !item.track) throw new Error("这首歌曲还未解析完成。");
        const plan = item.resource && plans.get(item.resource.token);
        res.json(plan && !planNeedsRefresh(plan) ? plan.resource
          : register(await readQishuiTrack(item.track.id)));
      } else res.sendStatus(404);
    } catch (error) { next(error); }
  });

  router.post("/api/discovery/search", async (req, res, next) => {
    try { res.json({ items: await searchTracks(req.body.keyword, accounts.cookie("qishui")) }); }
    catch (e) { next(e); }
  });

  router.get("/api/discovery/my-playlists", async (_, res, next) => {
    try {
      const account = await checkAccount("qishui");
      if (account.status !== "connected") throw new Error("请先在设置中连接并确认汽水账号，再读取歌单。");
      res.json(await myPlaylists(accounts.cookie("qishui")));
    }
    catch (e) { next(e); }
  });

  router.get("/api/batches", (_, res) => res.json(batches.list()));
  router.post("/api/playlists", async (req, res, next) => {
    const controller = new AbortController();
    playlistRequests.add(controller);
    const disconnected = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", disconnected);
    try {
      const playlist = await readPlaylist(
        req.body.input,
        accounts.cookie("qishui"),
        { signal: controller.signal },
      );
      controller.signal.throwIfAborted();
      if (req.body.browse === true) return res.json(playlist);
      res.status(201).json(batches.importPlaylist(playlist));
    } catch (e) {
      if (!res.destroyed) next(e);
    } finally {
      playlistRequests.delete(controller);
      res.off("close", disconnected);
    }
  });

  router.post("/api/batches/:id/check-playlist", async (req, res, next) => {
    const controller = new AbortController();
    playlistRequests.add(controller);
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", disconnected);
    try {
      const batch = batches.get(String(req.params.id));
      if (!batch.playlist?.comparisonReady) throw new Error("旧清单无法确认完整，请先重新展开歌单，再检查更新。");
      const playlist = await readPlaylist(batch.playlist.id, accounts.cookie("qishui"), { signal: controller.signal });
      controller.signal.throwIfAborted();
      res.status(201).json(batches.comparePlaylist(batch.id, playlist));
    } catch (e) { if (!res.destroyed) next(e); }
    finally { playlistRequests.delete(controller); res.off("close", disconnected); }
  });

  router.post("/api/batches/:id/resolve-selected", (req, res, next) => {
    try {
      res.json(batches.resolveSelected(String(req.params.id), req.body.itemIds));
    } catch (e) {
      next(e);
    }
  });
  router.post("/api/batches", (req, res, next) => {
    try {
      res.status(201).json(batches.create(req.body.input));
    } catch (e) {
      next(e);
    }
  });
  router.post("/api/batches/:id/cancel", (req, res, next) => {
    try {
      res.json(batches.cancel(String(req.params.id)));
    } catch (e) {
      next(e);
    }
  });
  router.post("/api/batches/:id/items/:itemId/retry", (req, res, next) => {
    try {
      res.json(batches.retry(String(req.params.id), String(req.params.itemId), id => jobs.has(id)));
    } catch (e) {
      next(e);
    }
  });
  router.post("/api/batches/:id/items/:itemId/submit", (req, res, next) => {
    try {
      const id = String(req.params.id);
      const discovery = batches.get(id).discovery;
      const result = batches.submit(id, String(req.params.itemId), (resource) => {
        const refreshed = discovery && req.body?.token ? plans.get(String(req.body.token))?.resource : undefined;
        if (discovery && req.body?.token && (refreshed?.platform !== resource.platform || refreshed.sourceId !== resource.sourceId))
          throw new Error("解析结果已失效，请重新查看此歌曲。");
        return createJob({ ...req.body, token: refreshed?.token ?? resource.token }, id);
      });
      const job = jobs.get(result.jobId);
      res
        .status(result.created ? 201 : 200)
        .json({ ...result, job: job ? publicJob(job) : undefined });
    } catch (e) {
      next(e);
    }
  });

  return router;
}

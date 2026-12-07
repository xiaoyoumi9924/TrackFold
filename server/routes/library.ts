import { Router } from "express";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExportPreset } from "../../shared/preferences.ts";
import type { Job, LibrarySettings, Resource } from "../../shared/types.ts";
import type { Plan } from "../providers.ts";
import type { OutputStorage } from "../storage.ts";
import type { Batches } from "../batches.ts";
import type { VideoQueue, VideoRecord } from "../video-queue.ts";
import { librarySettings, findSaved } from "../library.ts";
import { groupKey, organizeLibrary, validGroupName } from "../library-organize.ts";
import { exportLibrary } from "../library-export.ts";
import { associateBackupFiles, readBackup, type RecordsBackup } from "../backup.ts";

export interface LibraryRouterDeps {
  local: string;
  legacyOutput: string;
  db: DatabaseSync;
  storage: OutputStorage;
  jobs: Map<string, Job>;
  plans: Map<string, Plan>;
  claimedUploads: Map<string, Plan>;
  deletingJobs: Set<string>;
  exportingJobs: Map<string, number>;
  running: Set<Promise<void>>;
  batches: Batches;
  videoQueue: VideoQueue;
  getClosing: () => boolean;
  getOrganization: () => LibrarySettings;
  setOrganization: (next: LibrarySettings) => void;
  publicJob: (job: Job) => Job & { fileExists: boolean };
  savedFileExists: (job: Job) => boolean;
  audioSelection: (resource: Resource, choice: string) => { quality?: string; bitrate?: number; format?: string } | undefined;
  customPresets: () => ExportPreset[];
  savePreset: (preset: ExportPreset) => void;
  saveVideoRecord: (record: VideoRecord) => void;
}

export function createLibraryRouter(deps: LibraryRouterDeps) {
  const router = Router();
  const {
    local, legacyOutput, db, storage, jobs, plans, claimedUploads,
    deletingJobs, exportingJobs, running, batches, videoQueue,
    getClosing, getOrganization, setOrganization, publicJob,
    savedFileExists, audioSelection, customPresets, savePreset, saveVideoRecord,
  } = deps;

  function playlistNames(): string[] {
    const names = new Map<string, string>();
    for (const row of db.prepare("SELECT key, name FROM library_playlists ORDER BY rowid").all())
      names.set(String(row.key), String(row.name));
    for (const job of jobs.values()) {
      if (job.status !== "completed") continue;
      for (const name of job.groups || []) if (!names.has(groupKey(name))) names.set(groupKey(name), name);
    }
    return [...names.values()];
  }

  function updateLibraryRows(updates: Job[]) {
    const update = db.prepare("UPDATE jobs SET value = ? WHERE id = ?");
    for (const job of updates) {
      if (update.run(JSON.stringify(job), job.id).changes !== 1)
        throw new Error("部分音频记录已变化，请刷新后重试。");
    }
  }

  const backupLimit = 12 * 1024 ** 2;
  let pendingRestore: { id: string; backup: RecordsBackup; expires: number } | undefined;
  let restoring = false;
  function canRestoreRecords() {
    return !getClosing() && !jobs.size && !videoQueue.tasks.size && !batches.pending && !videoQueue.busy &&
      !playlistNames().length && !customPresets().length;
  }

  router.get("/api/library/settings", (_, res) => res.json(getOrganization()));
  router.post("/api/library/settings", (req, res, next) => {
    try {
      const nextSettings = librarySettings(req.body);
      writeFileSync(
        path.join(local, "library.json"),
        JSON.stringify(nextSettings),
        { mode: 0o600 },
      );
      setOrganization(nextSettings);
      res.json(nextSettings);
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/library/match", (req, res, next) => {
    try {
      const plan = plans.get(req.body.token) || claimedUploads.get(req.body.token);
      if (!plan) return res.json({ job: null });
      const saved = findSaved(jobs.values(), plan.resource, req.body.format, audioSelection(plan.resource, req.body.choice), savedFileExists);
      res.json({ job: saved ? publicJob(saved) : null });
    } catch (error) { next(error); }
  });

  router.get("/api/backup", (_, res, next) => {
    try {
      const backup = readBackup({
        schema: "shiyin-records", version: 1, createdAt: new Date().toISOString(), audio: [...jobs.values()],
        video: [...videoQueue.tasks.values()].map(task => ({ task, ...videoQueue.request(task.id) })),
        groups: playlistNames(), presets: customPresets(),
      });
      const json = JSON.stringify(backup);
      if (Buffer.byteLength(json) > backupLimit) throw new Error("记录备份超出 12 MB，无法生成。");
      res.set("Cache-Control", "no-store").attachment(`Shiyin-records-${backup.createdAt.slice(0, 10)}.json`).type("json").send(json);
    } catch (error) { next(error); }
  });

  router.post("/api/backup/preview", (req, res, next) => {
    try {
      const backup = readBackup(req.body);
      const id = randomUUID();
      pendingRestore = { id, backup, expires: Date.now() + 15 * 60_000 };
      res.json({
        id, createdAt: backup.createdAt, canRestore: !restoring && canRestoreRecords(),
        audio: backup.audio.length, video: backup.video.length, favorites: backup.audio.filter(job => job.favorite).length,
        groups: backup.groups.length, presets: backup.presets.length,
      });
    } catch (error) { next(error); }
  });

  router.post("/api/backup/restore", async (req, res, next) => {
    if (restoring || !canRestoreRecords()) return res.status(409).json({ error: "当前资料库已有记录、歌单或预设。请选择空资料库恢复。" });
    const pending = pendingRestore;
    if (!pending || pending.id !== req.body?.id || pending.expires <= Date.now()) return res.status(400).json({ error: "备份预览已过期，请重新打开。" });
    restoring = true;
    try {
      const { backup } = pending;
      await associateBackupFiles(backup, legacyOutput);
      if (pendingRestore !== pending) return res.status(409).json({ error: "已打开另一份备份，请重新预览确认。" });
      if (!canRestoreRecords()) return res.status(409).json({ error: "资料库在检查期间已有改动，恢复已停止。" });
      const writeJob = db.prepare("INSERT INTO jobs (id,value) VALUES (?,?)");
      const writeGroup = db.prepare("INSERT INTO library_playlists (key,name) VALUES (?,?)");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const job of backup.audio) writeJob.run(job.id, JSON.stringify(job));
        for (const record of backup.video) saveVideoRecord(record);
        for (const name of backup.groups) writeGroup.run(groupKey(name), name);
        for (const preset of backup.presets) savePreset(preset);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      for (const job of backup.audio) jobs.set(job.id, job);
      for (const record of backup.video) videoQueue.restoreRecord(record);
      if (pendingRestore === pending) pendingRestore = undefined;
      res.json({ ok: true });
    } catch (error) { next(error); }
    finally { restoring = false; }
  });

  router.get("/api/library/playlists", (_, res) => res.json({ playlists: playlistNames() }));
  router.post("/api/library/playlists", (req, res, next) => {
    try {
      const { action } = req.body || {};
      if (!["create", "rename", "remove"].includes(action)) throw new Error("歌单操作无效。");
      const name = validGroupName(req.body?.name);
      const key = groupKey(name);
      const names = new Map(playlistNames().map(existing => [groupKey(existing), existing]));
      const replacement = action === "rename" ? validGroupName(req.body?.newName) : name;
      const replacementKey = groupKey(replacement);
      if (action === "create") {
        if (names.has(key)) throw new Error("已存在同名歌单。");
        if (names.size >= 200) throw new Error("歌单数量已达上限，请先移除不需要的歌单。");
      } else {
        if (!names.has(key)) throw new Error("歌单已不存在，请刷新后重试。");
        if (action === "rename" && replacementKey !== key && names.has(replacementKey))
          throw new Error("已存在同名歌单。");
      }

      const updates: Job[] = [];
      if (action !== "create") {
        for (const job of jobs.values()) {
          if (job.status !== "completed" || !job.groups?.some(group => groupKey(group) === key)) continue;
          if (deletingJobs.has(job.id)) throw new Error("歌单中有歌曲正在移除，请稍后重试。");
          const groups = action === "remove"
            ? job.groups.filter(group => groupKey(group) !== key)
            : job.groups.map(group => groupKey(group) === key ? replacement : group);
          updates.push({ ...job, groups });
        }
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        if (action !== "create") db.prepare("DELETE FROM library_playlists WHERE key = ?").run(key);
        if (action !== "remove") db.prepare("INSERT INTO library_playlists (key, name) VALUES (?, ?)").run(replacementKey, replacement);
        updateLibraryRows(updates);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      for (const job of updates) jobs.set(job.id, job);
      res.json({ playlists: playlistNames(), jobs: updates.map(publicJob) });
    } catch (error) { next(error); }
  });

  router.post("/api/library/organize", (req, res, next) => {
    try {
      if (Array.isArray(req.body?.ids) && req.body.ids.some((id: unknown) => typeof id === "string" && deletingJobs.has(id)))
        throw new Error("所选音频正在移除，请稍后重试。");
      const updates = organizeLibrary(req.body?.ids, req.body?.action, req.body?.value, jobs, playlistNames());
      db.exec("BEGIN IMMEDIATE");
      try {
        updateLibraryRows(updates);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      for (const job of updates) jobs.set(job.id, job);
      res.json({ jobs: updates.map(publicJob), playlists: playlistNames() });
    } catch (error) { next(error); }
  });

  router.post("/api/library/export", async (req, res, next) => {
    if (Array.isArray(req.body.ids) && req.body.ids.some((id: unknown) => typeof id === "string" && deletingJobs.has(id)))
      return next(new Error("所选音频正在移除，请稍后重试。"));
    const ids = new Set<string>(Array.isArray(req.body.ids) ? req.body.ids.filter((id: unknown) => typeof id === "string") : []);
    for (const id of ids) exportingJobs.set(id, (exportingJobs.get(id) || 0) + 1);
    const task = exportLibrary(req.body.ids, req.body.format, jobs, storage.outputDir, legacyOutput);
    const tracking = task.then(() => {}, () => {});
    running.add(tracking);
    try { res.status(201).json(await task); }
    catch (error) { next(error); }
    finally {
      running.delete(tracking);
      for (const id of ids) {
        const count = exportingJobs.get(id)! - 1;
        if (count) exportingJobs.set(id, count);
        else exportingJobs.delete(id);
      }
    }
  });

  return router;
}

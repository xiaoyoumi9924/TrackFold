import { Router } from "express";
import { writeFileSync, renameSync } from "node:fs";
import type { StorageKind } from "../../shared/types.ts";
import type { OutputStorage } from "../storage.ts";
import { existingDirectory } from "../storage.ts";
import { chooseNative, nativePicker } from "../native-picker.ts";
import { douyinBrowsers } from "../douyin-browser.ts";
import { checkSeparationRuntime, startSeparationInstallation } from "../separation.ts";
import { checkForUpdate } from "../update-check.ts";
import type { EventBus } from "../events.ts";
import { run } from "../media.ts";
import { parentPort } from "../desktop-bridge.ts";
import type { CompletionTracker } from "../completion-notifications.ts";

export interface StorageRouterDeps {
  version: string;
  storage: OutputStorage;
  notificationFile: string;
  getNotificationsEnabled: () => boolean;
  setNotificationsEnabled: (enabled: boolean) => void;
  getCompletionTracker: () => CompletionTracker | undefined;
  buildDiagnostics: () => Promise<Record<string, unknown>>;
  events: EventBus;
}

export function storageKind(value: unknown): StorageKind {
  if (value === undefined || value === "audio") return "audio";
  if (value === "video") return "video";
  throw new Error("请选择音频或视频保存位置。");
}

export function createStorageRouter(deps: StorageRouterDeps) {
  const router = Router();

  function notificationSettings() {
    return {
      enabled: deps.getNotificationsEnabled(),
      supported: !!parentPort,
      last: deps.getCompletionTracker()?.last || null,
    };
  }

  router.get("/api/health", async (_, res) => {
    const tools = await Promise.all(
      ["ffmpeg", "ffprobe"].map(async (cmd) => {
        try {
          await run(cmd, ["-version"]);
          return true;
        } catch {
          return false;
        }
      }),
    );
    res.json({
      ok: true,
      ffmpeg: tools[0] && tools[1],
      outputDir: deps.storage.outputDir,
      version: deps.version,
      desktop: !!parentPort,
      browserReady: douyinBrowsers().length > 0,
      nativePicker,
    });
  });

  router.get("/api/events", (req, res) => deps.events.subscribe(req, res));

  router.get("/api/update-check", async (_, res, next) => {
    try {
      res.json(await checkForUpdate(deps.version));
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/diagnostics", async (_, res, next) => {
    try {
      const report = await deps.buildDiagnostics();
      const date = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="shiyin-diagnostics-${date}.json"`);
      res.send(JSON.stringify(report, null, 2));
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/notifications", (_, res) => res.json(notificationSettings()));
  router.post("/api/notifications", (req, res, next) => {
    try {
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") throw new Error("通知设置无效。");
      if (enabled && !parentPort) throw new Error("系统通知需要使用拾音桌面版。");
      const temporary = deps.notificationFile + ".pending";
      writeFileSync(temporary, JSON.stringify({ enabled }), { mode: 0o600 });
      renameSync(temporary, deps.notificationFile);
      deps.setNotificationsEnabled(enabled);
      res.json(notificationSettings());
    } catch (error) { next(error); }
  });

  router.get("/api/storage", (req, res) =>
    res.json(deps.storage.describe(storageKind(req.query.kind))),
  );
  router.post("/api/storage", async (req, res, next) => {
    try {
      res.json(await deps.storage.update(req.body?.outputDir, storageKind(req.body?.kind)));
    } catch (e) {
      next(e);
    }
  });
  router.post("/api/storage/check-folder", (req, res, next) => {
    try { res.json({ path: existingDirectory(req.body?.path) }); }
    catch (error) { next(error); }
  });
  router.post("/api/storage/choose-folder", async (req, res, next) => {
    try {
      res.json({
        path: await chooseNative(
          "folder",
          deps.storage.describe(storageKind(req.body?.kind)).outputDir,
        ),
      });
    } catch (e) {
      next(e);
    }
  });

  router.get("/api/separation/status", async (_, res) =>
    res.json(await checkSeparationRuntime()),
  );
  router.post("/api/separation/install", async (_, res, next) => {
    try {
      const result = await startSeparationInstallation();
      deps.events.emit("separation");
      res.status(202).json(result);
    }
    catch (error) { next(error); }
  });

  return router;
}

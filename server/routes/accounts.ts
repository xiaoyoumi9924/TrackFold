import { Router } from "express";
import type { AccountPlatform, AccountState } from "../../shared/types.ts";
import { normalizeCookie, type AccountStore } from "../accounts.ts";
import type { BilibiliLogin } from "../bilibili-login.ts";
import type { QishuiLogin } from "../qishui-login.ts";
import type { createVerificationServer } from "../verification-server.ts";
import { openLogin, forgetBrowser } from "../browser.ts";
import { readLocalQishuiCookie } from "../local-account.ts";
import { run } from "../media.ts";
import { parentPort, openVerificationWindow } from "../desktop-bridge.ts";

export interface AccountsRouterDeps {
  accounts: AccountStore;
  profile: string;
  bilibiliLogin: BilibiliLogin;
  qishuiLogin: QishuiLogin;
  verification: ReturnType<typeof createVerificationServer>;
  checkAccount: (platform: AccountPlatform) => Promise<AccountState>;
  accountSettings: () => Record<string, unknown>;
}

export function createAccountsRouter(deps: AccountsRouterDeps) {
  const router = Router();
  const { accounts, profile, bilibiliLogin, qishuiLogin, verification, checkAccount, accountSettings } = deps;

  router.get("/api/settings", (_, res) => res.json(accountSettings()));

  router.post("/api/settings", async (req, res, next) => {
    try {
      const updates: Partial<Record<AccountPlatform, string>> = {};
      for (const p of ["qishui", "douyin"] as const)
        if (typeof req.body?.[p] === "string")
          updates[p] = normalizeCookie(p, req.body[p]);
      if (updates.qishui !== undefined) await qishuiLogin.cancel();
      if (updates.douyin === "") await forgetBrowser(profile);
      accounts.update(updates);
      for (const p of ["qishui", "douyin"] as const)
        if (updates[p]) await checkAccount(p);
      res.json({ ...accountSettings(), ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/accounts/:platform/check", async (req, res, next) => {
    try {
      const p = String(req.params.platform);
      if (p !== "qishui" && p !== "douyin" && p !== "bilibili") throw new Error("请选择支持的平台。");
      const account = await checkAccount(p);
      res.json({ account, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/api/accounts/:platform", async (req, res, next) => {
    try {
      const p = String(req.params.platform);
      if (p !== "qishui" && p !== "douyin" && p !== "bilibili") throw new Error("请选择支持的平台。");
      if (p === "qishui") await qishuiLogin.cancel();
      if (p === "douyin") await forgetBrowser(profile);
      if (p === "bilibili") bilibiliLogin.cancel();
      accounts.update({ [p]: "" });
      res.json({ ok: true, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });

  router.get("/api/login/bilibili/qr", (_, res) => res.json({ qr: bilibiliLogin.current() }));
  router.post("/api/login/bilibili/qr", async (_, res, next) => {
    try { res.json({ qr: await bilibiliLogin.create() }); }
    catch (error) { next(error); }
  });
  router.get("/api/login/bilibili/qr/:id", async (req, res, next) => {
    try { res.json({ qr: await bilibiliLogin.poll(req.params.id) }); }
    catch (error) { next(error); }
  });
  router.delete("/api/login/bilibili/qr/:id", (req, res) => {
    bilibiliLogin.cancel(req.params.id);
    res.json({ ok: true });
  });

  router.post("/api/login/douyin", async (_, res, next) => {
    try {
      await openLogin(
        profile,
        () => {
          accounts.browserLoginClosed();
          void checkAccount("douyin").catch(() => {});
        },
        () => accounts.browserLoginOpened(),
      );
      res.json({ ok: true, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/login/qishui-local", async (_, res, next) => {
    try {
      const cookie = readLocalQishuiCookie();
      await qishuiLogin.cancel();
      accounts.update({ qishui: cookie }, "local");
      await checkAccount("qishui");
      res.json({ ok: true, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/login/qishui/qr/:id/verification/open", async (req, res, next) => {
    try {
      const url = await verification.open(String(req.params.id));
      if (parentPort) openVerificationWindow(url);
      else await run(process.platform === "darwin" ? "open" : "xdg-open", [url]);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/login/qishui/qr", async (_, res, next) => {
    try {
      const qr = await qishuiLogin.create();
      accounts.qishuiQrOpened();
      res.json({ qr, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });
  router.get("/api/login/qishui/qr", (_, res) => {
    res.json({ qr: qishuiLogin.current(), ...accountSettings() });
  });
  router.get("/api/login/qishui/qr/:id", async (req, res, next) => {
    try {
      const qr = await qishuiLogin.poll(String(req.params.id));
      accounts.qishuiQrProgress(qr.phase, qr.message);
      if (qr.phase === "expired")
        accounts.qishuiQrEnded("二维码已过期，请刷新后重新扫码。");
      res.json({ qr, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });
  router.delete("/api/login/qishui/qr/:id", async (req, res, next) => {
    try {
      await qishuiLogin.cancel(String(req.params.id));
      accounts.qishuiQrEnded("扫码已取消，账号状态可重新检查。");
      res.json({ ok: true, ...accountSettings() });
    } catch (e) {
      next(e);
    }
  });

  return router;
}

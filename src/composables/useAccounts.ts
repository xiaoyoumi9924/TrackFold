import { ref, computed, watch, type Ref } from "vue";
import type { AccountPlatform, AccountState, Resource } from "../../shared/types";
import type { SettingsSection } from "../settings-sections";

export interface QishuiQrState {
  id: string;
  image: string;
  expiresAt: number;
  phase: string;
  message: string;
  verificationRequired?: boolean;
}

export function useAccounts(options: {
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, body?: any) => Promise<any>;
  toast: (message: string, duration?: number) => void;
  resource: Ref<Resource | null>;
  input: Ref<string>;
  invalidateResource: () => void;
  openSettings: (section?: SettingsSection) => void;
  onFastPollNeeded?: () => void;
}) {
  const { api, post, toast, resource, input, invalidateResource, openSettings, onFastPollNeeded } = options;

  const settings = ref<any>({});
  const settingsBusy = ref(false);
  const settingsError = ref("");
  const qishuiQr = ref<QishuiQrState | null>(null);
  const qrBusy = ref(false);
  const verificationBusy = ref(false);
  const checkingAccount = ref<AccountPlatform | "">("");

  const accountSetupPromptKey = "shiyin-account-setup-prompt";
  const accountLoginNudge = ref(false);
  let qrPolling = false;

  const account = (platform: AccountPlatform): AccountState =>
    settings.value.accounts?.[platform] || {
      platform,
      status: "not_connected",
      source: "none",
      hasCredentials: false,
      message: "尚未连接。公开资源可以先直接解析。",
    };

  const anyAccountConnected = computed(() =>
    (["qishui", "douyin", "bilibili"] as const).some(platform => account(platform).status === "connected"),
  );

  watch(anyAccountConnected, connected => {
    if (!connected) return;
    accountLoginNudge.value = false;
    localStorage.setItem(accountSetupPromptKey, "complete");
  });

  const accountLabel = (platform: AccountPlatform) =>
    ({
      not_connected: "未连接",
      unverified: "等待检查",
      checking: "正在检查",
      connected: "已登录",
      expired: "登录已失效",
      error: "检查暂未成功",
      logging_in:
        platform === "qishui"
          ? qishuiQr.value?.verificationRequired
            ? "等待电脑验证"
            : ["scanned", "cooldown"].includes(qishuiQr.value?.phase || "")
              ? "连接确认中"
              : "等待扫码"
          : "等待窗口登录",
    })[account(platform).status];

  function openAccountSettings() {
    accountLoginNudge.value = false;
    localStorage.setItem(accountSetupPromptKey, "complete");
    openSettings("accounts");
  }

  function dismissAccountLoginNudge() {
    accountLoginNudge.value = false;
    localStorage.setItem(accountSetupPromptKey, "complete");
  }

  async function loadSettings() {
    settings.value = await api("/api/settings");
  }

  async function createQishuiQr() {
    if (qrBusy.value) return;
    qrBusy.value = true;
    settingsError.value = "";
    invalidateResource();
    try {
      const data = await post("/api/login/qishui/qr");
      qishuiQr.value = data.qr;
      settings.value = data;
      onFastPollNeeded?.();
      toast("请使用手机抖音 App 扫码，并在手机上确认。");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      qrBusy.value = false;
    }
  }

  async function pollQishuiQr(onClearQrNotice?: () => void) {
    if (
      !qishuiQr.value ||
      qrPolling ||
      ["confirmed", "expired"].includes(qishuiQr.value.phase)
    )
      return;
    qrPolling = true;
    const id = qishuiQr.value.id;
    try {
      const data = await api(`/api/login/qishui/qr/${id}`);
      if (qishuiQr.value?.id !== id) return;
      qishuiQr.value = data.qr;
      settings.value = data;
      if (data.qr.phase !== "new") onClearQrNotice?.();
      if (
        data.qr.phase === "confirmed" &&
        account("qishui").status === "connected"
      ) {
        if (
          resource.value?.platform === "qishui" ||
          /qishui|music\.douyin/.test(input.value)
        )
          invalidateResource();
        toast("汽水账号已登录，请重新解析歌曲。");
      }
    } catch (e) {
      if (qishuiQr.value?.id === id)
        qishuiQr.value = {
          ...qishuiQr.value,
          phase: "error",
          message: (e as Error).message,
        };
    } finally {
      qrPolling = false;
    }
  }

  async function cancelQishuiQr() {
    const current = qishuiQr.value;
    qishuiQr.value = null;
    if (!current) return;
    try {
      settings.value = await api(`/api/login/qishui/qr/${current.id}`, {
        method: "DELETE",
      });
    } catch (e) {
      toast((e as Error).message);
    }
  }

  async function openQishuiVerification() {
    if (!qishuiQr.value || verificationBusy.value) return;
    verificationBusy.value = true;
    try {
      await post(`/api/login/qishui/qr/${qishuiQr.value.id}/verification/open`);
      onFastPollNeeded?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      verificationBusy.value = false;
    }
  }

  async function clearAccount(platform: AccountPlatform) {
    settingsBusy.value = true;
    invalidateResource();
    try {
      settings.value = await api(`/api/accounts/${platform}`, {
        method: "DELETE",
      });
      if (platform === "qishui") qishuiQr.value = null;
      toast("已断开本工具中的账号连接。");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      settingsBusy.value = false;
    }
  }

  async function checkAccount(platform: AccountPlatform) {
    if (checkingAccount.value) return;
    checkingAccount.value = platform;
    invalidateResource();
    onFastPollNeeded?.();
    try {
      settings.value = await post(`/api/accounts/${platform}/check`);
      toast(accountLabel(platform));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      checkingAccount.value = "";
    }
  }

  async function connectDouyin() {
    settingsError.value = "";
    settingsBusy.value = true;
    invalidateResource();
    try {
      settings.value = await post("/api/login/douyin");
      onFastPollNeeded?.();
    } catch (e) {
      settingsError.value = (e as Error).message;
    } finally {
      settingsBusy.value = false;
    }
  }

  return {
    settings,
    settingsBusy,
    settingsError,
    qishuiQr,
    qrBusy,
    verificationBusy,
    checkingAccount,
    accountSetupPromptKey,
    accountLoginNudge,
    anyAccountConnected,
    account,
    accountLabel,
    openAccountSettings,
    dismissAccountLoginNudge,
    loadSettings,
    createQishuiQr,
    pollQishuiQr,
    cancelQishuiQr,
    openQishuiVerification,
    clearAccount,
    checkAccount,
    connectDouyin,
  };
}

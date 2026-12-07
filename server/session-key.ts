import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

export function loadSessionKey(directory: string, providedHex?: string): Buffer {
  if (providedHex !== undefined) {
    if (!/^[a-f0-9]{64}$/i.test(providedHex)) {
      throw new Error("本机登录密钥不可用。");
    }
    return Buffer.from(providedHex, "hex");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "session.key");
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error("本机登录密钥不可用。");
  return key;
}

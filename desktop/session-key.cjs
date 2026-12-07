const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

function writeEncryptedKey(safeFile, storage, hex) {
  const pending = `${safeFile}.pending`;
  fs.writeFileSync(pending, storage.encryptString(hex), { mode: 0o600 });
  fs.renameSync(pending, safeFile);
}

function resolveDesktopSessionKey(dataDir, storage) {
  if (!storage || typeof storage.isEncryptionAvailable !== 'function' || !storage.isEncryptionAvailable()) {
    return undefined;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const safeFile = path.join(dataDir, 'session.key.safe');
  const legacyFile = path.join(dataDir, 'session.key');

  if (fs.existsSync(safeFile)) {
    const hex = storage.decryptString(fs.readFileSync(safeFile));
    if (!/^[a-f0-9]{64}$/i.test(hex)) {
      throw new Error('桌面安全存储中的密钥格式无效。');
    }
    if (fs.existsSync(legacyFile)) {
      fs.rmSync(legacyFile, { force: true });
    }
    return hex.toLowerCase();
  }

  let hex;
  if (fs.existsSync(legacyFile)) {
    const legacy = fs.readFileSync(legacyFile);
    if (legacy.length === 32) {
      hex = legacy.toString('hex');
    }
  }
  if (!hex) {
    hex = randomBytes(32).toString('hex');
  }
  writeEncryptedKey(safeFile, storage, hex);
  if (fs.existsSync(legacyFile)) {
    fs.rmSync(legacyFile, { force: true });
  }
  return hex;
}

module.exports = { resolveDesktopSessionKey };

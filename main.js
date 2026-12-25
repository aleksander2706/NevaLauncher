'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, session, safeStorage, nativeImage } = require('electron');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const BMCLAPI_BASE = 'https://bmclapi2.bangbang93.com';
const MANIFEST_MIRROR_URL = `${BMCLAPI_BASE}/mc/game/version_manifest_v2.json`;
const APP_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; img-src 'self' * data: https:; connect-src 'self' https:; object-src 'none'; base-uri 'self';";
const FABRIC_META_URL = 'https://meta.fabricmc.net';
const MODRINTH_API_URL = 'https://api.modrinth.com/v2';
const QUILT_META_URL = 'https://meta.quiltmc.org/v3';
const QUILT_MAVEN_URL = 'https://maven.quiltmc.org/repository/release';
const NEOFORGE_MAVEN_URL = 'https://maven.neoforged.net/releases';
const SUPPORTED_LOADER_TYPES = new Set(['vanilla', 'fabric', 'forge', 'neoforge', 'quilt']);


let mainWindow = null;
let activeLauncher = null;
let activeGameProcess = null;
let launchInProgress = false;
let manifestMemoryCache = null;
let manifestFetchedAt = 0;
let recentLogEntries = [];
let gameStopRequested = false;
const operationLocks = new Set();

async function runExclusiveOperation(key, task) {
  const lockKey = String(key || '').trim();
  if (!lockKey) throw new Error('Не удалось определить ключ операции.');
  if (operationLocks.has(lockKey)) throw new Error('Такая операция уже выполняется. Дождись её завершения.');
  operationLocks.add(lockKey);
  try {
    return await task();
  } finally {
    operationLocks.delete(lockKey);
  }
}

async function runExclusiveMutation(key, task) {
  return runExclusiveOperation('workspace-mutation', () => runExclusiveOperation(key, task));
}

const appDataDir = () => path.join(app.getPath('userData'), 'data');
const gameRootDir = () => path.join(app.getPath('userData'), 'minecraft');
const preferencesPath = () => path.join(appDataDir(), 'preferences.json');
const manifestCachePath = () => path.join(appDataDir(), 'version_manifest_v2.json');

let preferences = {
  nickname: 'Player',
  ram: 4,
  javaPath: '',
  skinPath: '',
  skinFileName: '',
  skinModel: 'classic',
  skinLoaderEnabled: false,
  skinLoaderVersion: '',
  skinLoaderProfileId: '',
  skinLoaderModFile: '',
  skinInstalledPath: '',
  curseforgeApiKey: '',
  favoriteServers: [],
  minimizeOnLaunch: false,
  lastSelectedVersionId: '',
  lastSelectedInstanceId: '',
  accounts: [],
  selectedAccountId: ''
};

function ensureDirectories() {
  fs.mkdirSync(appDataDir(), { recursive: true });
  fs.mkdirSync(gameRootDir(), { recursive: true });
}

function ensureLauncherProfiles(rootDir = gameRootDir()) {
  const roots = [...new Set([path.resolve(gameRootDir()), path.resolve(rootDir)])];
  for (const directory of roots) {
    fs.mkdirSync(directory, { recursive: true });
    const profilesPath = path.join(directory, 'launcher_profiles.json');
    let data = null;
    let shouldWrite = false;
    if (fs.existsSync(profilesPath)) {
      try {
        data = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)) data = null;
      } catch {
        data = null;
      }
      if (!data) {
        const backupPath = `${profilesPath}.neva-backup`;
        if (!fs.existsSync(backupPath)) {
          try { fs.copyFileSync(profilesPath, backupPath); } catch { /* Continue with a fresh valid profile file. */ }
        }
        data = { profiles: {} };
        shouldWrite = true;
      }
    } else {
      data = { profiles: {} };
      shouldWrite = true;
    }
    if (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) {
      data.profiles = {};
      shouldWrite = true;
    }
    if (shouldWrite) {
      const temporaryPath = `${profilesPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.neva-tmp`;
      fs.writeFileSync(temporaryPath, JSON.stringify(data, null, 2), 'utf8');
      try {
        // Windows does not consistently replace an existing target with renameSync.
        if (fs.existsSync(profilesPath)) fs.rmSync(profilesPath, { force: true });
        fs.renameSync(temporaryPath, profilesPath);
      } catch (error) {
        try { fs.rmSync(temporaryPath, { force: true }); } catch { /* Leave the backup untouched. */ }
        throw new Error(`Не удалось создать ${profilesPath}: ${error.message}`);
      }
    }
  }
}

function isSupportedLoader(loaderType, includeVanilla = false) {
  const value = String(loaderType || '').toLowerCase();
  return includeVanilla ? SUPPORTED_LOADER_TYPES.has(value) : SUPPORTED_LOADER_TYPES.has(value) && value !== 'vanilla';
}

function loaderDisplayName(loaderType) {
  const labels = { vanilla: 'Vanilla', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };
  return labels[String(loaderType || '').toLowerCase()] || 'Unknown';
}

function normalizeInstanceName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru-RU');
}

function findInstanceByName(name) {
  const normalized = normalizeInstanceName(name);
  if (!normalized) return null;
  const item = readInstancesRegistry().find((candidate) => normalizeInstanceName(candidate.name) === normalized);
  return item ? getInstanceRecord(item.id) : null;
}

function parseServerEndpoint(value) {
  const input = String(value ?? '').trim();
  if (!input || input.length > 253 || /[\s/@?#]/.test(input)) {
    throw new Error('Укажи адрес сервера в формате play.example.net или play.example.net:25565.');
  }
  const match = input.match(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!match) throw new Error(`Некорректный адрес сервера: ${input}`);
  const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  if (!host || host.length > 253 || host.includes('..') || host.startsWith('.') || host.endsWith('.')) {
    throw new Error(`Некорректное имя сервера: ${input}`);
  }
  const port = match[2] ? Number(match[2]) : 25565;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Порт сервера должен быть от 1 до 65535.');
  return { ip: host, port, address: `${match[1]}${match[2] ? `:${port}` : ''}` };
}

// A server address is optional. Only validate it when a non-empty address
// was explicitly supplied (for example, from a Favourite Server quick-join).
function getOptionalServerLaunchArgs(serverValue) {
  let address = '';
  if (typeof serverValue === 'string') {
    address = serverValue.trim();
  } else if (serverValue && typeof serverValue === 'object' && !Array.isArray(serverValue)) {
    const candidate = serverValue.address ?? serverValue.ip ?? '';
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      address = String(candidate).trim();
    }
  }

  if (!address) return [];
  const endpoint = parseServerEndpoint(address);
  return ['--server', endpoint.ip, '--port', String(endpoint.port)];
}

function normalizeFavoriteServers(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  for (const entry of value.slice(0, 3)) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim().slice(0, 36);
    const address = String(entry.address || '').trim().slice(0, 253);
    if (!name && !address) continue;
    if (!name || !address) throw new Error('Для каждого избранного сервера укажи и название, и адрес.');
    parseServerEndpoint(address);
    if (result.some((item) => item.address.toLowerCase() === address.toLowerCase())) continue;
    result.push({ name, address });
  }
  return result;
}

function protectAccountToken(value) {
  const token = String(value || '');
  if (!token) return '';
  if (token.startsWith('safe:v1:') || token.startsWith('raw:v1:')) return token;
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      return `safe:v1:${safeStorage.encryptString(token).toString('base64')}`;
    }
  } catch { /* Fall back to an explicitly tagged token value on systems without a secure OS key store. */ }
  return `raw:v1:${token}`;
}

function revealAccountToken(value) {
  const stored = String(value || '');
  if (!stored) return '';
  if (stored.startsWith('safe:v1:')) {
    try {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error('Хранилище ключей ОС недоступно.');
      return safeStorage.decryptString(Buffer.from(stored.slice(8), 'base64'));
    } catch (error) {
      throw new Error(`Не удалось расшифровать токен аккаунта. ${error.message}`);
    }
  }
  if (stored.startsWith('raw:v1:')) return stored.slice(7);
  // Compatibility with account files written by an early development build.
  return stored;
}

function normalizeMinecraftUuid(value) {
  const hex = String(value || '').replace(/-/g, '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(hex)) return '';
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeStoredAccounts(value) {
  if (!Array.isArray(value)) return [];
  const output = [];
  const seen = new Set();
  for (const raw of value.slice(0, 30)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().slice(0, 80);
    const username = String(raw.username || raw.name || '').trim().slice(0, 16);
    const type = ['offline', 'elyby', 'microsoft'].includes(raw.type) ? raw.type : '';
    if (!id || seen.has(id) || !type || !/^[A-Za-z0-9_]{3,16}$/.test(username)) continue;
    seen.add(id);
    output.push({
      id,
      username,
      type,
      uuid: normalizeMinecraftUuid(raw.uuid) || (type === 'offline' ? getOfflineUuid(username) : ''),
      clientToken: String(raw.clientToken || '').slice(0, 160),
      accessToken: protectAccountToken(raw.accessToken || ''),
      refreshToken: protectAccountToken(raw.refreshToken || ''),
      avatarDataUrl: typeof raw.avatarDataUrl === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]{1,200000}$/.test(raw.avatarDataUrl) ? raw.avatarDataUrl : '',
      skinUrl: typeof raw.skinUrl === 'string' && /^https:\/\//i.test(raw.skinUrl) ? raw.skinUrl.slice(0, 2048) : ''
    });
  }
  return output;
}

function accountTypeLabel(type) {
  return type === 'elyby' ? 'Ely.by' : type === 'microsoft' ? 'Лицензия' : 'Офлайн';
}

function publicAccount(account) {
  if (!account) return null;
  return {
    id: account.id,
    username: account.username,
    type: account.type,
    uuid: account.uuid,
    avatarDataUrl: account.avatarDataUrl || '',
    skinUrl: account.skinUrl || ''
  };
}

function getPublicPreferences() {
  const copy = { ...preferences };
  copy.accounts = preferences.accounts.map(publicAccount);
  copy.selectedAccountId = preferences.selectedAccountId || '';
  return copy;
}

function getStoredAccount(accountId = preferences.selectedAccountId) {
  const id = String(accountId || '');
  return preferences.accounts.find((account) => account.id === id) || null;
}

function persistAccountSelection(account) {
  preferences.selectedAccountId = account ? account.id : '';
  preferences.nickname = account ? account.username : 'Player';
  savePreferences();
}

async function cacheAccountAvatar(account) {
  if (!account || !account.skinUrl || account.avatarDataUrl) return;
  let parsed;
  try { parsed = new URL(account.skinUrl); } catch { return; }
  const allowedHosts = new Set(['textures.minecraft.net', 'skinsystem.ely.by', 'ely.by']);
  if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname.toLowerCase())) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(parsed.toString(), { signal: controller.signal, headers: { 'User-Agent': 'NevaLauncher/1.0' } });
    if (!response.ok) return;
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('image/png')) return;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 24 || bytes.length > 2 * 1024 * 1024) return;
    const texture = nativeImage.createFromBuffer(bytes);
    const size = texture.getSize();
    if (size.width < 16 || size.height < 16) return;
    const head = texture.crop({ x: 8, y: 8, width: 8, height: 8 });
    const png = head.toPNG();
    if (!png || png.length < 24) return;
    account.avatarDataUrl = `data:image/png;base64,${png.toString('base64')}`;
    savePreferences();
  } catch { /* A missing or unreachable skin falls back to the bundled Steve head. */ }
  finally { clearTimeout(timeout); }
}

async function postElyAuth(endpoint, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`https://authserver.ely.by/auth/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    return { response, data };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('Сервер Ely.by не ответил за 20 секунд. Проверь интернет и повтори вход.');
    throw new Error(`Не удалось подключиться к Ely.by: ${error.message}`);
  } finally { clearTimeout(timeout); }
}

async function addElyAccount(payload = {}) {
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '');
  const totp = String(payload.totp || '').trim();
  if (!username || username.length > 160 || !password || password.length > 256) throw new Error('Введи логин и пароль от Ely.by.');
  if (totp && !/^\d{6,8}$/.test(totp)) throw new Error('Код 2FA должен содержать 6–8 цифр.');
  const clientToken = crypto.randomUUID().replace(/-/g, '');
  const authPassword = totp ? `${password}:${totp}` : password;
  const { response, data } = await postElyAuth('authenticate', {
    username, password: authPassword, clientToken, requestUser: true
  });
  if (!response.ok) {
    const errorText = String(data.errorMessage || data.error || '').toLowerCase();
    if (response.status === 401 && /two.factor|two factor|2fa/.test(errorText) && !totp) {
      throw new Error('ELY_2FA_REQUIRED:Аккаунт защищён двухфакторной аутентификацией. Введи одноразовый код из приложения 2FA и нажми вход ещё раз.');
    }
    if (response.status === 401 && totp && (/two.factor|two factor|2fa|invalid credentials|invalid email or password/.test(errorText))) {
      throw new Error('Неверный код 2FA или пароль. Проверь данные и попробуй ещё раз.');
    }
    if (response.status === 401) throw new Error('Неверный логин или пароль Ely.by. Проверь данные аккаунта.');
    throw new Error(`Ely.by отклонил вход (${response.status}): ${data.errorMessage || data.error || 'неизвестная ошибка'}`);
  }
  const profile = data.selectedProfile || (Array.isArray(data.availableProfiles) ? data.availableProfiles[0] : null);
  if (!data.accessToken || !profile || !profile.name || !profile.id) throw new Error('Ely.by не вернул игровой профиль. Проверь, создан ли Minecraft-профиль в аккаунте.');
  const account = {
    id: crypto.randomUUID(), username: validateNickname(profile.name), type: 'elyby',
    uuid: normalizeMinecraftUuid(profile.id), clientToken: String(data.clientToken || clientToken),
    accessToken: protectAccountToken(data.accessToken), refreshToken: '',
    avatarDataUrl: '', skinUrl: `https://skinsystem.ely.by/skins/${encodeURIComponent(profile.name)}.png`
  };
  preferences.accounts.push(account);
  persistAccountSelection(account);
  await cacheAccountAvatar(account);
  return { account: publicAccount(account), preferences: getPublicPreferences() };
}

function describeMicrosoftAuthError(error, fallback = 'Не удалось завершить вход Microsoft.') {
  const parts = [];
  if (typeof error === 'string') parts.push(error);
  else if (error && typeof error === 'object') {
    for (const value of [error.message, error.name, error.code, error.ts, error.ts && error.ts.name]) {
      if (typeof value === 'string' && value.trim()) parts.push(value.trim());
    }
    if (error.response && Number.isFinite(Number(error.response.status))) {
      parts.push(`HTTP ${Number(error.response.status)}`);
    }
  }
  const raw = parts.join(' ').toLowerCase();
  if (/error\.gui\.closed|gui\.closed|cancel|closed|dismiss|destroy/.test(raw)) {
    return 'Вход Microsoft отменён: окно авторизации закрыто.';
  }
  if (/error\.auth\.xsts\.usernotfound|user.?not.?found/.test(raw)) {
    return 'Не найден профиль Xbox. Сначала войди в аккаунт Microsoft на xbox.com и создай профиль Xbox, затем повтори вход.';
  }
  if (/error\.auth\.xsts\.child|child/.test(raw)) {
    return 'Для этой детской учётной записи требуется разрешение организатора семейной группы Microsoft.';
  }
  if (/error\.auth\.minecraft\.entitlements|entitlement/.test(raw)) {
    return 'У этого Microsoft-аккаунта не обнаружена лицензия Minecraft: Java Edition.';
  }
  if (/error\.auth\.minecraft\.profile|profile/.test(raw)) {
    return 'Microsoft не смог получить профиль Minecraft. Проверь лицензию и доступность профиля.';
  }
  if (/error\.auth\.xsts\.bannedcountry|banned.?country/.test(raw)) {
    return 'Сервис Xbox Live недоступен для региона этой учётной записи Microsoft.';
  }
  return parts.length ? `${fallback} ${parts.join(' · ')}` : fallback;
}

async function addMicrosoftAccount() {
  let Auth;
  try { ({ Auth } = require('msmc')); }
  catch { throw new Error('Библиотека msmc не установлена. В корне проекта выполни: npm install msmc@5.0.5'); }

  try {
    const authManager = new Auth('select_account');
    const xbox = await authManager.launch('electron', {
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      width: 520, height: 720, resizable: false, center: true,
      modal: Boolean(mainWindow && !mainWindow.isDestroyed()),
      autoHideMenuBar: true, title: 'Вход в Microsoft · NevaLauncher'
    });
    if (!xbox || typeof xbox.getMinecraft !== 'function') throw new Error('Вход Microsoft не был завершён.');
    const minecraft = await xbox.getMinecraft();
    if (!minecraft || typeof minecraft.mclc !== 'function') throw new Error('Microsoft не вернул данные игрового профиля Minecraft.');
    if (typeof minecraft.isDemo === 'function' && minecraft.isDemo()) throw new Error('У этого Microsoft-аккаунта нет лицензии Minecraft: Java Edition.');
    const authorization = minecraft.mclc();
    const profile = minecraft.profile || {};
    const refreshToken = xbox.msToken && xbox.msToken.refresh_token;
    const accessToken = authorization && authorization.access_token;
    const username = validateNickname((profile.name || authorization.name || '').trim());
    if (!refreshToken || !accessToken) throw new Error('Microsoft не выдал игровые токены. Попробуй войти повторно.');
    const skin = Array.isArray(profile.skins) ? profile.skins.find((entry) => entry && entry.url) : null;
    const account = {
      id: crypto.randomUUID(), username, type: 'microsoft',
      uuid: normalizeMinecraftUuid(profile.id || authorization.uuid),
      clientToken: String(authorization.client_token || crypto.randomUUID()),
      accessToken: protectAccountToken(accessToken),
      refreshToken: protectAccountToken(refreshToken),
      avatarDataUrl: '', skinUrl: skin ? String(skin.url) : ''
    };
    if (!account.uuid) throw new Error('Microsoft вернул некорректный UUID игрока.');
    preferences.accounts.push(account);
    persistAccountSelection(account);
    await cacheAccountAvatar(account);
    return { account: publicAccount(account), preferences: getPublicPreferences() };
  } catch (error) {
    throw new Error(describeMicrosoftAuthError(error, 'Не удалось выполнить вход Microsoft.'));
  }
}

async function selectStoredAccount(accountId) {
  const account = getStoredAccount(accountId);
  if (!account) throw new Error('Аккаунт не найден.');
  persistAccountSelection(account);
  return { account: publicAccount(account), preferences: getPublicPreferences() };
}

function removeStoredAccount(accountId) {
  const id = String(accountId || '');
  const index = preferences.accounts.findIndex((account) => account.id === id);
  if (index < 0) throw new Error('Аккаунт не найден.');
  preferences.accounts.splice(index, 1);
  if (preferences.selectedAccountId === id) {
    const next = preferences.accounts[0] || null;
    persistAccountSelection(next);
  } else savePreferences();
  return { accounts: preferences.accounts.map(publicAccount), preferences: getPublicPreferences() };
}

async function refreshElyAuthorization(account) {
  const accessToken = revealAccountToken(account.accessToken);
  if (!accessToken || !account.clientToken) throw new Error('У аккаунта Ely.by отсутствует токен. Удали аккаунт и войди заново.');
  const { response, data } = await postElyAuth('refresh', { accessToken, clientToken: account.clientToken, requestUser: true });
  if (!response.ok || !data.accessToken) {
    if (response.status === 400 || response.status === 401) throw new Error('Сессия Ely.by истекла. Удали этот аккаунт и добавь его заново.');
    throw new Error(`Не удалось обновить токен Ely.by: ${data.errorMessage || data.error || response.status}`);
  }
  account.accessToken = protectAccountToken(data.accessToken);
  const profile = data.selectedProfile || null;
  if (profile && profile.id) account.uuid = normalizeMinecraftUuid(profile.id) || account.uuid;
  if (profile && profile.name) account.username = validateNickname(profile.name);
  if (data.clientToken) account.clientToken = String(data.clientToken);
  savePreferences();
  return {
    access_token: data.accessToken,
    client_token: account.clientToken,
    uuid: account.uuid,
    name: account.username,
    user_properties: JSON.stringify((data.user && data.user.properties) || {}),
    meta: { type: 'mojang', demo: false }
  };
}

async function refreshMicrosoftAuthorization(account) {
  const refreshToken = revealAccountToken(account.refreshToken);
  if (!refreshToken) throw new Error('У Microsoft-аккаунта нет refresh-токена. Удали аккаунт и войди заново.');
  let Auth;
  try { ({ Auth } = require('msmc')); }
  catch { throw new Error('Библиотека msmc не установлена. Выполни: npm install msmc@5.0.5'); }
  try {
    const authManager = new Auth('select_account');
    const xbox = await authManager.refresh(refreshToken);
    const minecraft = await xbox.getMinecraft();
    if (typeof minecraft.isDemo === 'function' && minecraft.isDemo()) throw new Error('У аккаунта больше нет доступа к Minecraft: Java Edition.');
    const authorization = minecraft.mclc();
    if (!authorization || !authorization.access_token) throw new Error('Microsoft не вернул игровой access token.');
    account.accessToken = protectAccountToken(authorization.access_token);
    if (xbox.msToken && xbox.msToken.refresh_token) account.refreshToken = protectAccountToken(xbox.msToken.refresh_token);
    if (minecraft.profile && minecraft.profile.id) account.uuid = normalizeMinecraftUuid(minecraft.profile.id) || account.uuid;
    if (minecraft.profile && minecraft.profile.name) account.username = validateNickname(minecraft.profile.name);
    const skin = Array.isArray(minecraft.profile && minecraft.profile.skins) ? minecraft.profile.skins.find((entry) => entry && entry.url) : null;
    if (skin && skin.url) account.skinUrl = String(skin.url);
    savePreferences();
    if (account.skinUrl && !account.avatarDataUrl) await cacheAccountAvatar(account);
    return authorization;
  } catch (error) {
    const message = describeMicrosoftAuthError(error, 'Не удалось обновить Microsoft-аккаунт.');
    if (/отменён/.test(message)) throw new Error('Обновление Microsoft-аккаунта отменено.');
    throw new Error(message);
  }
}

async function getAccountAuthorization(account) {
  if (!account) throw new Error('Сначала добавь аккаунт в менеджере аккаунтов.');
  if (account.type === 'elyby') return refreshElyAuthorization(account);
  if (account.type === 'microsoft') return refreshMicrosoftAuthorization(account);
  return {
    access_token: '0',
    client_token: account.clientToken || '0',
    uuid: normalizeMinecraftUuid(account.uuid) || getOfflineUuid(account.username),
    name: account.username,
    user_properties: '{}',
    meta: { type: 'mojang', demo: false }
  };
}

async function ensureAuthlibInjector() {
  const targetDir = path.join(app.getPath('userData'), 'libraries', 'authlib-injector');
  const targetPath = path.join(targetDir, 'authlib-injector.jar');
  const metadataPath = path.join(targetDir, 'version.json');
  fs.mkdirSync(targetDir, { recursive: true });

  const hasValidCachedJar = () => {
    try {
      const descriptor = fs.openSync(targetPath, 'r');
      const signature = Buffer.alloc(2);
      fs.readSync(descriptor, signature, 0, 2, 0);
      fs.closeSync(descriptor);
      const size = fs.statSync(targetPath).size;
      return size >= 100 * 1024 && size <= 30 * 1024 * 1024 && signature[0] === 0x50 && signature[1] === 0x4b;
    } catch { return false; }
  };

  const cachedJarIsValid = hasValidCachedJar();
  let cachedVersion = '';
  try { cachedVersion = String(JSON.parse(fs.readFileSync(metadataPath, 'utf8')).version || ''); } catch { /* Missing metadata means the cached JAR needs a version check. */ }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const releaseResponse = await fetch('https://api.github.com/repos/yushijinhun/authlib-injector/releases/latest', {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'NevaLauncher/1.0' }, signal: controller.signal
    });
    if (!releaseResponse.ok) throw new Error(`GitHub API вернул ${releaseResponse.status}`);
    const release = await releaseResponse.json();
    const releaseVersion = String(release.tag_name || release.name || '').trim();
    if (!releaseVersion) throw new Error('GitHub не сообщил номер последнего релиза authlib-injector.');
    if (cachedJarIsValid && cachedVersion === releaseVersion) return targetPath;

    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((entry) => entry && typeof entry.name === 'string' && /\.jar$/i.test(entry.name) && !/(sources|javadoc)/i.test(entry.name));
    if (!asset || !asset.browser_download_url) throw new Error('В последнем релизе не найден authlib-injector.jar.');
    const jarResponse = await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'NevaLauncher/1.0' }, signal: controller.signal });
    if (!jarResponse.ok) throw new Error(`Не удалось скачать authlib-injector.jar (${jarResponse.status}).`);
    const bytes = Buffer.from(await jarResponse.arrayBuffer());
    if (bytes.length < 100 * 1024 || bytes.length > 30 * 1024 * 1024 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new Error('GitHub вернул некорректный файл authlib-injector.jar.');
    }
    const temporary = `${targetPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, bytes);
    fs.renameSync(temporary, targetPath);
    const metadataTemporary = `${metadataPath}.${process.pid}.tmp`;
    fs.writeFileSync(metadataTemporary, JSON.stringify({ version: releaseVersion, asset: asset.name, updatedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(metadataTemporary, metadataPath);
    return targetPath;
  } catch (error) {
    if (cachedJarIsValid) {
      sendLaunchLog('warn', `GitHub недоступен — используется сохранённый authlib-injector${cachedVersion ? ` (${cachedVersion})` : ''}.`);
      return targetPath;
    }
    throw new Error(`Не удалось подготовить авторизацию Ely.by: ${error.message}`);
  } finally { clearTimeout(timeout); }
}

function loadPreferences() {
  try {
    const raw = fs.readFileSync(preferencesPath(), 'utf8');
    const parsed = JSON.parse(raw);
    preferences = {
      nickname: typeof parsed.nickname === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(parsed.nickname) ? parsed.nickname : 'Player',
      ram: Number.isFinite(Number(parsed.ram)) ? Math.min(32, Math.max(2, Number(parsed.ram))) : 4,
      javaPath: typeof parsed.javaPath === 'string' ? parsed.javaPath : '',
      skinPath: typeof parsed.skinPath === 'string' && fs.existsSync(parsed.skinPath) ? parsed.skinPath : '',
      skinFileName: typeof parsed.skinFileName === 'string' ? parsed.skinFileName.slice(0, 120) : '',
      skinModel: parsed.skinModel === 'slim' ? 'slim' : 'classic',
      skinLoaderEnabled: Boolean(parsed.skinLoaderEnabled),
      skinLoaderVersion: typeof parsed.skinLoaderVersion === 'string' ? parsed.skinLoaderVersion : '',
      skinLoaderProfileId: typeof parsed.skinLoaderProfileId === 'string' ? parsed.skinLoaderProfileId : '',
      skinLoaderModFile: typeof parsed.skinLoaderModFile === 'string' ? parsed.skinLoaderModFile : '',
      skinInstalledPath: typeof parsed.skinInstalledPath === 'string' ? parsed.skinInstalledPath : '',
      curseforgeApiKey: typeof parsed.curseforgeApiKey === 'string' ? parsed.curseforgeApiKey.slice(0, 256) : '',
      favoriteServers: (() => { try { return normalizeFavoriteServers(parsed.favoriteServers || []); } catch { return []; } })(),
      minimizeOnLaunch: Boolean(parsed.minimizeOnLaunch),
      lastSelectedVersionId: typeof parsed.lastSelectedVersionId === 'string' ? parsed.lastSelectedVersionId.slice(0, 40) : '',
      lastSelectedInstanceId: typeof parsed.lastSelectedInstanceId === 'string' ? parsed.lastSelectedInstanceId.slice(0, 120) : '',
      accounts: normalizeStoredAccounts(parsed.accounts || []),
      selectedAccountId: typeof parsed.selectedAccountId === 'string' ? parsed.selectedAccountId.slice(0, 80) : ''
    };
    if (!preferences.accounts.some((account) => account.id === preferences.selectedAccountId)) {
      preferences.selectedAccountId = '';
    }
    const selectedAccount = getStoredAccount();
    if (selectedAccount) preferences.nickname = selectedAccount.username;
  } catch {
    savePreferences();
  }
}

function savePreferences() {
  ensureDirectories();
  fs.writeFileSync(preferencesPath(), JSON.stringify(preferences, null, 2), 'utf8');
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

let cspHeaderPolicyInstalled = false;

function installCspHeaderPolicy() {
  if (cspHeaderPolicyInstalled) return;
  cspHeaderPolicyInstalled = true;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    // Apply the launcher policy only to its own file:// document. Leave API and
    // image responses untouched so third-party services cannot override the UI CSP.
    if (details.resourceType !== 'mainFrame' || !String(details.url || '').startsWith('file://')) {
      callback({ responseHeaders: details.responseHeaders || {} });
      return;
    }
    const responseHeaders = { ...(details.responseHeaders || {}) };
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy' || key.toLowerCase() === 'content-security-policy-report-only') delete responseHeaders[key];
    }
    responseHeaders['Content-Security-Policy'] = [APP_CSP];
    callback({ responseHeaders });
  });
}

function makeWindow() {
  installCspHeaderPolicy();
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1050,
    minHeight: 700,
    backgroundColor: '#151616',
    frame: false,
    title: 'NevaLauncher',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow && mainWindow.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const expected = `file://${path.join(__dirname, 'index.html').replace(/\\/g, '/')}`;
    if (!url.startsWith(expected)) event.preventDefault();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function fetchJson(url, timeoutMs = 18000, extraHeaders = {}) {
  return fetch(url, {
    headers: {
      'User-Agent': 'NevaLauncher/Beta-1.0',
      'Accept': 'application/json',
      ...extraHeaders
    },
    signal: AbortSignal.timeout(timeoutMs)
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    return response.json();
  });
}

async function saveVersionManifestCache(manifest) {
  manifestMemoryCache = manifest;
  manifestFetchedAt = Date.now();
  try {
    ensureDirectories();
    fs.writeFileSync(manifestCachePath(), JSON.stringify(manifest), 'utf8');
  } catch (writeError) {
    console.warn('Не удалось сохранить кеш списка версий:', writeError.message);
  }
}

async function getVersionManifest(forceRefresh = false) {
  const cacheIsFresh = manifestMemoryCache && Date.now() - manifestFetchedAt < 10 * 60 * 1000;
  if (!forceRefresh && cacheIsFresh) {
    return { manifest: manifestMemoryCache, source: 'memory' };
  }

  let officialError = null;
  try {
    const manifest = await fetchJson(MANIFEST_URL, 10000);
    if (!manifest || !Array.isArray(manifest.versions)) {
      throw new Error('Сервер Mojang вернул неизвестный формат списка версий.');
    }
    await saveVersionManifestCache(manifest);
    return { manifest, source: 'online' };
  } catch (error) {
    officialError = error;
  }

  try {
    const manifest = await fetchJson(MANIFEST_MIRROR_URL, 18000);
    if (!manifest || !Array.isArray(manifest.versions)) {
      throw new Error('BMCLAPI вернул неизвестный формат списка версий.');
    }
    await saveVersionManifestCache(manifest);
    return { manifest, source: 'mirror', warning: `Официальный сервер Mojang недоступен: ${officialError.message}` };
  } catch (mirrorError) {
    const networkWarning = `Mojang: ${officialError ? officialError.message : 'недоступен'}; BMCLAPI: ${mirrorError.message}`;
    if (manifestMemoryCache && Array.isArray(manifestMemoryCache.versions)) {
      return { manifest: manifestMemoryCache, source: 'memory-fallback', warning: networkWarning };
    }

    try {
      const cached = JSON.parse(fs.readFileSync(manifestCachePath(), 'utf8'));
      if (cached && Array.isArray(cached.versions)) {
        manifestMemoryCache = cached;
        manifestFetchedAt = Date.now();
        return { manifest: cached, source: 'disk-cache', warning: networkWarning };
      }
    } catch {
      // No usable local cache is available.
    }

    throw new Error(`Не удалось загрузить список версий с Mojang и BMCLAPI. Проверьте подключение к интернету. ${networkWarning}`);
  }
}

function getMojangProxyRoute(pathname) {
  const routes = [
    { prefix: '/meta', origin: 'https://launchermeta.mojang.com', mirror: 'root', json: true },
    { prefix: '/mojang-launchermeta', origin: 'https://launchermeta.mojang.com', mirror: 'root', json: true },
    { prefix: '/mojang-meta', origin: 'https://piston-meta.mojang.com', mirror: 'root', json: true },
    { prefix: '/mojang-data', origin: 'https://piston-data.mojang.com', mirror: 'root', json: false },
    { prefix: '/mojang-launcher', origin: 'https://launcher.mojang.com', mirror: 'root', json: true },
    { prefix: '/assets', origin: 'https://resources.download.minecraft.net', mirror: 'assets', json: false },
    { prefix: '/maven', origin: 'https://libraries.minecraft.net', mirror: 'maven', json: false },
    { prefix: '/forge', origin: 'https://files.minecraftforge.net/maven', mirror: 'maven', json: false },
    { prefix: '/forge-maven', origin: 'https://maven.minecraftforge.net', mirror: 'maven', json: false },
    { prefix: '/neoforge', origin: 'https://maven.neoforged.net/releases', mirror: 'maven', json: false }
  ];
  return routes.find((route) => pathname === route.prefix || pathname.startsWith(`${route.prefix}/`)) || null;
}

function rewriteMinecraftDownloadUrl(value, proxyBase) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return value;
  let parsed;
  try { parsed = new URL(value); } catch { return value; }
  const host = parsed.hostname.toLowerCase();
  let route = '';
  let suffix = parsed.pathname;
  if (host === 'launchermeta.mojang.com') route = '/mojang-launchermeta';
  else if (host === 'piston-meta.mojang.com') route = '/mojang-meta';
  else if (host === 'piston-data.mojang.com') route = '/mojang-data';
  else if (host === 'launcher.mojang.com') route = '/mojang-launcher';
  else if (host === 'resources.download.minecraft.net') route = '/assets';
  else if (host === 'libraries.minecraft.net') route = '/maven';
  else if (host === 'files.minecraftforge.net' && parsed.pathname.startsWith('/maven/')) {
    route = '/forge';
    suffix = parsed.pathname.slice('/maven'.length);
  } else if (host === 'maven.minecraftforge.net') route = '/forge-maven';
  else if (host === 'maven.neoforged.net' && parsed.pathname.startsWith('/releases/')) {
    route = '/neoforge';
    suffix = parsed.pathname.slice('/releases'.length);
  } else if (host === 'bmclapi2.bangbang93.com') {
    if (parsed.pathname.startsWith('/assets/')) route = '/assets';
    else if (parsed.pathname.startsWith('/maven/')) route = '/maven';
    else if (parsed.pathname.startsWith('/v1/objects/')) route = '/mojang-data';
    else route = '/mojang-meta';
  }
  if (!route) return value;
  if (host === 'bmclapi2.bangbang93.com' && route === '/assets') suffix = parsed.pathname.slice('/assets'.length);
  else if (host === 'bmclapi2.bangbang93.com' && route === '/maven') suffix = parsed.pathname.slice('/maven'.length);
  return `${proxyBase}${route}${suffix}${parsed.search}`;
}

function rewriteMinecraftJsonUrls(value, proxyBase) {
  if (Array.isArray(value)) return value.map((item) => rewriteMinecraftJsonUrls(item, proxyBase));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    result[key] = typeof child === 'string' && /url/i.test(key)
      ? rewriteMinecraftDownloadUrl(child, proxyBase)
      : rewriteMinecraftJsonUrls(child, proxyBase);
  }
  return result;
}

async function fetchProxySource(url, timeoutMs) {
  const controller = new AbortController();
  let headerTimer = setTimeout(() => controller.abort(), timeoutMs);
  let firstChunkTimer = null;
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'NevaLauncher/Beta-1.0', 'Accept': '*/*' },
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(headerTimer);
    headerTimer = null;
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* The failed upstream body can be discarded. */ }
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body ? response.body.getReader() : null;
    let first = { done: true, value: undefined };
    if (reader) {
      first = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          firstChunkTimer = setTimeout(() => {
            controller.abort();
            reject(new Error('Источник слишком долго не начинает передачу'));
          }, timeoutMs);
        })
      ]);
    }
    return { response, reader, first, controller };
  } finally {
    if (headerTimer) clearTimeout(headerTimer);
    if (firstChunkTimer) clearTimeout(firstChunkTimer);
  }
}

async function readProxyChunk(reader, controller, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('Источник прервал передачу данных или слишком долго не присылает следующий блок'));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readProxyBody(reader, first, controller, timeoutMs, maxBytes = 24 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  if (first && first.value) { const chunk = Buffer.from(first.value); chunks.push(chunk); total += chunk.length; }
  while (reader) {
    const next = await readProxyChunk(reader, controller, timeoutMs);
    if (next.done) break;
    const chunk = Buffer.from(next.value);
    total += chunk.length;
    if (total > maxBytes) throw new Error('Ответ метаданных превышает допустимый размер.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function saveProxyDownloadToTemp(reader, first, controller, timeoutMs) {
  const tempDir = path.join(os.tmpdir(), 'neva-launcher-downloads');
  await fs.promises.mkdir(tempDir, { recursive: true });
  const tempPath = path.join(tempDir, `${crypto.randomUUID()}.download`);
  const output = fs.createWriteStream(tempPath, { flags: 'wx' });
  let total = 0;

  const writeChunk = (chunk) => new Promise((resolve, reject) => {
    const onError = (error) => { output.off('error', onError); reject(error); };
    output.once('error', onError);
    output.write(chunk, (error) => {
      output.off('error', onError);
      if (error) reject(error);
      else resolve();
    });
  });

  try {
    if (first && first.value) {
      const chunk = Buffer.from(first.value);
      total += chunk.length;
      await writeChunk(chunk);
    }
    while (reader) {
      const next = await readProxyChunk(reader, controller, timeoutMs);
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      total += chunk.length;
      await writeChunk(chunk);
    }
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.end(resolve);
    });
    return { tempPath, size: total };
  } catch (error) {
    controller.abort();
    try { await reader?.cancel(); } catch { /* Ignore cancellation errors. */ }
    output.destroy();
    try { await fs.promises.unlink(tempPath); } catch { /* A partial file may not exist. */ }
    throw error;
  }
}

function proxyResponseHeaders(response) {
  const headers = {};
  for (const key of ['content-type', 'cache-control', 'etag', 'last-modified']) {
    const value = response.headers.get(key);
    if (value) headers[key] = value;
  }
  return headers;
}

async function sendProxyTempFile(response, res, tempFile, method) {
  const headers = { ...proxyResponseHeaders(response), 'content-length': String(tempFile.size) };
  res.writeHead(response.status, headers);
  if (method === 'HEAD') {
    res.end();
    try { await fs.promises.unlink(tempFile.tempPath); } catch { /* Ignore cleanup errors. */ }
    return;
  }

  const stream = fs.createReadStream(tempFile.tempPath);
  await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      fs.promises.unlink(tempFile.tempPath).catch(() => {});
    };
    stream.once('error', (error) => { cleanup(); reject(error); });
    res.once('finish', () => { cleanup(); resolve(); });
    res.once('close', () => { cleanup(); resolve(); });
    stream.pipe(res);
  });
}

async function handleMinecraftProxyRequest(req, res, proxyBase) {
  if (!['GET', 'HEAD'].includes(req.method || 'GET')) {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }
  const localUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const route = getMojangProxyRoute(localUrl.pathname);
  if (!route) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unknown mirror route');
    return;
  }
  const suffix = localUrl.pathname.slice(route.prefix.length) || '/';
  const officialUrl = `${route.origin}${suffix}${localUrl.search}`;
  const mirrorPath = route.mirror === 'assets'
    ? `/assets${suffix}${localUrl.search}`
    : route.mirror === 'maven'
      ? `/maven${suffix}${localUrl.search}`
      : `${suffix}${localUrl.search}`;
  const mirrorUrl = `${BMCLAPI_BASE}${mirrorPath}`;
  const isJson = route.json || /\.json$/i.test(localUrl.pathname);

  const attempt = async (targetUrl, timeoutMs) => {
    const upstream = await fetchProxySource(targetUrl, timeoutMs);
    if (isJson) {
      const body = await readProxyBody(upstream.reader, upstream.first, upstream.controller, timeoutMs);
      let finalBody = body;
      try {
        const parsed = JSON.parse(body.toString('utf8'));
        finalBody = Buffer.from(JSON.stringify(rewriteMinecraftJsonUrls(parsed, proxyBase)), 'utf8');
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error(`Некорректный JSON метаданных: ${error.message}`);
      }
      res.writeHead(upstream.response.status, { ...proxyResponseHeaders(upstream.response), 'content-length': String(finalBody.length) });
      res.end(req.method === 'HEAD' ? undefined : finalBody);
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(upstream.response.status, proxyResponseHeaders(upstream.response));
      res.end();
      try { await upstream.reader?.cancel(); } catch { /* Ignore cancellation errors. */ }
      return;
    }
    // Buffer each binary file to a unique temporary file before responding.
    // This lets us retry against BMCLAPI if the official stream stalls midway.
    const tempFile = await saveProxyDownloadToTemp(upstream.reader, upstream.first, upstream.controller, timeoutMs);
    await sendProxyTempFile(upstream.response, res, tempFile, req.method);
  };

  try {
    await attempt(officialUrl, 10000);
  } catch (officialError) {
    if (res.headersSent || res.destroyed) return;
    sendLaunchLog('warn', `Официальный источник не ответил вовремя (${officialError.message}). Переключаем загрузку на BMCLAPI.`);
    // Redirect the game downloader straight to BMCLAPI. The mirror serves the
    // original file directly; the launcher does not repackage or proxy its body.
    res.writeHead(307, {
      location: mirrorUrl,
      'cache-control': 'no-store',
      'x-neva-download-source': 'BMCLAPI'
    });
    res.end();
  }
}

async function startMinecraftDownloadProxy() {
  const server = http.createServer((req, res) => {
    const address = req.socket.remoteAddress || '';
    if (!address.startsWith('127.') && address !== '::1' && address !== '::ffff:127.0.0.1') {
      res.writeHead(403); res.end(); return;
    }
    const port = server.address() && server.address().port;
    const proxyBase = `http://127.0.0.1:${port}`;
    handleMinecraftProxyRequest(req, res, proxyBase).catch((error) => {
      if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end(error.message); }
      else if (!res.destroyed) res.destroy(error);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

function normalizeVersion(version) {
  return {
    id: String(version.id || ''),
    type: String(version.type || 'release'),
    releaseTime: String(version.releaseTime || ''),
    time: String(version.time || ''),
    url: String(version.url || ''),
    complianceLevel: Number(version.complianceLevel || 0)
  };
}

async function listVersions(forceRefresh = false) {
  const result = await getVersionManifest(forceRefresh);
  const versions = result.manifest.versions
    .filter((version) => version && typeof version.id === 'string')
    .map(normalizeVersion);

  return {
    latest: result.manifest.latest || {},
    versions,
    source: result.source,
    warning: result.warning || null,
    fetchedAt: new Date().toISOString()
  };
}

function getOfflineUuid(username) {
  const digest = crypto.createHash('md5')
    .update(`OfflinePlayer:${username}`, 'utf8')
    .digest();

  digest[6] = (digest[6] & 0x0f) | 0x30;
  digest[8] = (digest[8] & 0x3f) | 0x80;

  const hex = digest.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function javaExecutableName() {
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

function addCandidate(candidates, value) {
  if (!value || typeof value !== 'string') return;
  const trimmed = value.trim().replace(/^"|"$/g, '');
  if (!trimmed) return;

  let candidate = trimmed;
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      candidate = path.join(candidate, 'bin', javaExecutableName());
    }
  } catch {
    return;
  }

  if (!path.isAbsolute(candidate) && !candidate.includes(path.sep)) return;
  if (!candidates.includes(candidate)) candidates.push(candidate);
}

function scanJavaDirectory(root, candidates, maxDepth = 2, depth = 0) {
  if (!root || depth > maxDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(root, entry.name);
    const javaPath = path.join(fullPath, 'bin', javaExecutableName());

    if (fs.existsSync(javaPath)) {
      addCandidate(candidates, javaPath);
    } else if (depth < maxDepth) {
      scanJavaDirectory(fullPath, candidates, maxDepth, depth + 1);
    }
  }
}

async function runJavaVersion(javaPath) {
  try {
    const result = await execFileAsync(javaPath, ['-version'], {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    const match = output.match(/version\s+"?(\d+)(?:\.(\d+))?/i)
      || output.match(/(?:openjdk|java)\s+(\d+)(?:\.(\d+))?/i);
    const major = match
      ? (Number(match[1]) === 1 && match[2] ? Number(match[2]) : Number(match[1]))
      : null;
    return {
      path: javaPath,
      version: major ? String(major) : 'не определена',
      major,
      label: major ? `Java ${major}` : 'Java (версия не определена)'
    };
  } catch {
    return null;
  }
}

function requiredJavaMajorForVersion(versionId) {
  const value = String(versionId || '').trim();
  if (/^26(?:\.|$)/.test(value)) return 25;
  const match = value.match(/^1\.(\d+)(?:\.(\d+))?/);
  if (!match) return 21;
  const minor = Number(match[1]);
  const patch = Number(match[2] || 0);
  if (minor <= 16) return 8;
  if (minor <= 20 && !(minor === 20 && patch >= 5)) return 17;
  return 21;
}

async function detectJava(preferredPath = '', minecraftVersion = '') {
  const candidates = [];
  addCandidate(candidates, preferredPath);

  if (process.env.JAVA_HOME) {
    addCandidate(candidates, process.env.JAVA_HOME);
    addCandidate(candidates, path.join(process.env.JAVA_HOME, 'bin', javaExecutableName()));
  }

  if (process.platform === 'win32') {
    try {
      const result = await execFileAsync('where.exe', ['java'], {
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      });
      for (const line of String(result.stdout || '').split(/\r?\n/)) addCandidate(candidates, line);
    } catch {
      // where.exe is not available or Java is not on PATH.
    }

    const roots = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\Amazon Corretto',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Eclipse Adoptium'),
      path.join(process.env.APPDATA || '', '.minecraft', 'runtime')
    ];
    for (const root of roots) scanJavaDirectory(root, candidates, 3);
    scanJavaDirectory(path.join(process.env.APPDATA || '', '.minecraft', 'runtime'), candidates, 5);
  } else if (process.platform === 'darwin') {
    try {
      const result = await execFileAsync('/usr/libexec/java_home', [], { timeout: 5000, maxBuffer: 1024 * 1024 });
      addCandidate(candidates, path.join(String(result.stdout).trim(), 'bin', 'java'));
    } catch {
      // macOS may not have a JDK installed.
    }
    try {
      const result = await execFileAsync('which', ['-a', 'java'], { timeout: 5000 });
      for (const line of String(result.stdout || '').split(/\r?\n/)) addCandidate(candidates, line);
    } catch {
      // Java is not on PATH.
    }
    scanJavaDirectory('/Library/Java/JavaVirtualMachines', candidates, 4);
  } else {
    try {
      const result = await execFileAsync('which', ['-a', 'java'], { timeout: 5000 });
      for (const line of String(result.stdout || '').split(/\r?\n/)) addCandidate(candidates, line);
    } catch {
      // Java is not on PATH.
    }
    scanJavaDirectory('/usr/lib/jvm', candidates, 4);
    scanJavaDirectory('/opt', candidates, 3);
  }

  const checked = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const info = await runJavaVersion(candidate);
    if (info && info.major) checked.push(info);
  }

  checked.sort((a, b) => a.major - b.major);
  if (!checked.length) return null;

  if (!minecraftVersion) {
    const preferred = checked.find((item) => path.resolve(item.path) === path.resolve(String(preferredPath || '')));
    return preferred || checked[checked.length - 1];
  }

  const requiredMajor = requiredJavaMajorForVersion(minecraftVersion);
  const exactMatches = checked.filter((item) => item.major === requiredMajor);
  if (!exactMatches.length) return null;
  const preferred = exactMatches.find((item) => path.resolve(item.path) === path.resolve(String(preferredPath || '')));
  return preferred || exactMatches[0];
}
function sanitizeLogValue(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function sendLaunchLog(level, message) {
  const entry = {
    level: String(level || 'info'),
    message: String(message).slice(0, 1800),
    time: new Date().toISOString()
  };
  recentLogEntries.push(entry);
  if (recentLogEntries.length > 120) recentLogEntries.splice(0, recentLogEntries.length - 120);
  sendToRenderer('launcher:log', entry);
}

function inferCrashReason(code, signal) {
  const text = recentLogEntries.map((entry) => entry.message).join('\n').toLowerCase();
  if (/outofmemoryerror|java heap space|could not reserve enough space/.test(text)) {
    return 'Похоже, игре не хватило оперативной памяти. Уменьши число тяжёлых модов или шейдеров и проверь выделенную RAM в настройках.';
  }
  if (/unsupportedclassversionerror|class file version|wrong java version|java version/.test(text)) {
    return 'Вероятно, выбрана неподходящая версия Java. Лаунчер подбирает Java по версии Minecraft; проверь, что нужная Java установлена и путь к ней доступен.';
  }
  if (/modresolutionexception|incompatible mod set|failed to load mod|could not find required mod|nosuchmethoderror|noclassdeffounderror|classnotfoundexception/.test(text)) {
    return 'Вероятна проблема совместимости модов или их библиотек. Отключи недавно добавленные моды и проверь, что каждый мод подходит к этой версии Minecraft и загрузчику.';
  }
  if (/glfw|opengl|pixel format|could not create window|failed to create.*context/.test(text)) {
    return 'Возможна проблема с OpenGL или драйвером видеокарты. Обнови драйвер видеокарты и отключи сторонние оверлеи.';
  }
  if (/failed to download|checksum|connection reset|unknownhostexception|timed out|connection refused/.test(text)) {
    return 'Похоже, Minecraft не смог загрузить файл или подключиться к серверу загрузки. Проверь интернет, VPN/прокси, свободное место и доступ антивируса.';
  }
  if (Number(code) === -1073741819 || String(code).toLowerCase() === '0xc0000005') {
    return 'Код завершения похож на сбой доступа к памяти Windows. Частые причины — драйвер видеокарты, оверлей, разгон или конфликт модов.';
  }
  if (signal) return `Процесс Minecraft был завершён сигналом ${signal}. Если ты не закрывал игру вручную, проверь системные ограничения и фоновые программы.`;
  return `Minecraft завершился с кодом ${code}. Последние строки лога ниже помогут определить причину. Проверь недавно установленные моды, версию загрузчика и выбранную Java.`;
}

function validateNickname(nickname) {
  const value = String(nickname || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(value)) {
    throw new Error('Ник должен содержать от 3 до 16 символов: латинские буквы, цифры или подчёркивание.');
  }
  return value;
}

function validateVersionId(versionId) {
  const value = String(versionId || '').trim();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(value)) {
    throw new Error('Выбрана некорректная версия Minecraft.');
  }
  return value;
}

function inspectSkinPng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) {
    throw new Error('Файл слишком маленький или не является PNG-текстурой.');
  }
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buffer.subarray(0, 8).equals(pngSignature) || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Поддерживаются только настоящие PNG-файлы скинов Minecraft.');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const validWidth = width >= 64 && width <= 512 && width % 64 === 0;
  const validHeight = height === width || height * 2 === width;
  if (!validWidth || !validHeight || height % 32 !== 0) {
    throw new Error('Неверный размер скина. Используй 64×64, старый формат 64×32 или HD-размеры с теми же пропорциями.');
  }
  return { width, height };
}

function getSkinPreviewData() {
  if (!preferences.skinPath || !fs.existsSync(preferences.skinPath)) return null;
  try {
    const buffer = fs.readFileSync(preferences.skinPath);
    const dimensions = inspectSkinPng(buffer);
    return {
      dataUrl: `data:image/png;base64,${buffer.toString('base64')}`,
      fileName: preferences.skinFileName || path.basename(preferences.skinPath),
      width: dimensions.width,
      height: dimensions.height,
      model: preferences.skinModel || 'classic'
    };
  } catch (error) {
    sendLaunchLog('warn', `Не удалось прочитать сохранённый скин: ${error.message}`);
    return null;
  }
}

function syncLocalSkinForNickname(nickname) {
  if (!preferences.skinPath || !fs.existsSync(preferences.skinPath)) return null;
  const safeNickname = validateNickname(nickname);
  const localSkinDir = path.join(gameRootDir(), 'CustomSkinLoader', 'LocalSkin', 'skins');
  fs.mkdirSync(localSkinDir, { recursive: true });
  const targetPath = path.join(localSkinDir, `${safeNickname}.png`);
  const allowedRoot = `${path.resolve(localSkinDir)}${path.sep}`;
  if (preferences.skinInstalledPath && path.resolve(preferences.skinInstalledPath) !== path.resolve(targetPath)) {
    const previousPath = path.resolve(preferences.skinInstalledPath);
    if (previousPath.startsWith(allowedRoot) && fs.existsSync(previousPath)) {
      try { fs.unlinkSync(previousPath); } catch { /* A previous skin file may be in use. */ }
    }
  }
  fs.copyFileSync(preferences.skinPath, targetPath);
  preferences.skinInstalledPath = targetPath;
  if (preferences.skinLoaderEnabled) configureCustomSkinLoaderProfile();
  return targetPath;
}

async function fetchText(url, timeoutMs = 30000) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('Сервер вернул некорректную ссылку.'); }
  if (parsed.protocol !== 'https:') throw new Error('Разрешены только HTTPS-запросы.');
  const response = await fetch(parsed.href, {
    headers: { 'User-Agent': 'NevaLauncher/Beta-1.0', 'Accept': 'application/xml,text/plain,*/*' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow'
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  const finalUrl = new URL(response.url || parsed.href);
  if (finalUrl.protocol !== 'https:') throw new Error('Сервер перенаправил запрос на небезопасный адрес.');
  return response.text();
}

async function downloadHttpsFile(url, destination, maximumBytes = 50 * 1024 * 1024, extraHeaders = {}) {
  let parsedUrl;
  try { parsedUrl = new URL(String(url)); } catch { throw new Error('Источник загрузки вернул некорректную ссылку.'); }
  if (parsedUrl.protocol !== 'https:') throw new Error('Источник загрузки вернул небезопасную ссылку.');
  const response = await fetch(parsedUrl.href, {
    headers: { 'User-Agent': 'NevaLauncher/Beta-1.0', 'Accept': '*/*', ...(extraHeaders || {}) },
    signal: AbortSignal.timeout(90000),
    redirect: 'follow'
  });
  if (!response.ok) {
    if (extraHeaders && extraHeaders['x-api-key'] && (response.status === 401 || response.status === 403)) {
      throw new Error('CurseForge отклонил API-ключ при скачивании файла. Проверь ключ в настройках.');
    }
    throw new Error(`Не удалось скачать файл (HTTP ${response.status}).`);
  }
  const finalUrl = new URL(response.url || parsedUrl.href);
  if (finalUrl.protocol !== 'https:') throw new Error('Сервер перенаправил загрузку на небезопасный адрес.');
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > maximumBytes) throw new Error('Файл загрузки превышает допустимый размер.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maximumBytes) throw new Error('Скачанный файл пустой или слишком большой.');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporaryPath = `${destination}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.neva-download`;
  fs.writeFileSync(temporaryPath, bytes);
  try {
    // Installer payloads are immutable per URL; a concurrent download of the same version is safe.
    if (fs.existsSync(destination)) fs.rmSync(destination, { force: true });
    fs.renameSync(temporaryPath, destination);
  } catch (error) {
    try { fs.rmSync(temporaryPath, { force: true }); } catch { /* Ignore temporary-file cleanup errors. */ }
    throw error;
  }
  return bytes.length;
}

function configureCustomSkinLoaderProfile() {
  const dataDirectory = path.join(gameRootDir(), 'CustomSkinLoader');
  const configPath = path.join(dataDirectory, 'CustomSkinLoader.json');
  fs.mkdirSync(dataDirectory, { recursive: true });

  let config = null;
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      const brokenPath = `${configPath}.neva-backup`;
      try { fs.copyFileSync(configPath, brokenPath); } catch { /* Preserve original config when possible. */ }
      config = null;
    }
  }

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    config = {
      loadlist: [
        { name: 'LocalSkin', type: 'Legacy', checkPNG: false, skin: 'LocalSkin/skins/{USERNAME}.png', model: 'auto', cape: 'LocalSkin/capes/{USERNAME}.png', elytra: 'LocalSkin/elytras/{USERNAME}.png' },
        { name: 'GameProfile', type: 'GameProfile' },
        { name: 'Mojang', type: 'MojangAPI', apiRoot: 'https://api.mojang.com/', sessionRoot: 'https://sessionserver.mojang.com/' },
        { name: 'ElyBy', type: 'ElyByAPI', root: 'https://skinsystem.ely.by/textures/' }
      ],
      enableTransparentSkin: true,
      forceLoadAllTextures: true,
      enableCape: true,
      threadPoolSize: 8,
      enableLogStdOut: false,
      cacheExpiry: 30,
      forceUpdateSkull: false,
      enableLocalProfileCache: false,
      enableCacheAutoClean: false,
      forceDisableCache: false
    };
  }

  if (!Array.isArray(config.loadlist)) config.loadlist = [];
  let localProfile = config.loadlist.find((item) => item && item.name === 'LocalSkin');
  if (!localProfile) {
    localProfile = { name: 'LocalSkin', type: 'Legacy' };
  }
  Object.assign(localProfile, {
    name: 'LocalSkin',
    type: 'Legacy',
    checkPNG: false,
    skin: 'LocalSkin/skins/{USERNAME}.png',
    model: preferences.skinModel === 'slim' ? 'slim' : 'auto',
    cape: 'LocalSkin/capes/{USERNAME}.png',
    elytra: 'LocalSkin/elytras/{USERNAME}.png'
  });
  config.loadlist = [localProfile, ...config.loadlist.filter((item) => item && item !== localProfile && item.name !== 'LocalSkin')];
  if (!Number.isFinite(Number(config.threadPoolSize)) || Number(config.threadPoolSize) < 2) config.threadPoolSize = 8;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  return configPath;
}

function getInstalledFabricProfileId(minecraftVersion, loaderVersion) {
  const versionsDir = path.join(gameRootDir(), 'versions');
  const expected = `fabric-loader-${loaderVersion}-${minecraftVersion}`;
  const expectedJson = path.join(versionsDir, expected, `${expected}.json`);
  if (fs.existsSync(expectedJson)) return expected;
  try {
    const matches = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('fabric-loader-') && entry.name.endsWith(`-${minecraftVersion}`))
      .map((entry) => entry.name)
      .sort();
    for (const candidate of matches.reverse()) {
      const jsonPath = path.join(versionsDir, candidate, `${candidate}.json`);
      if (fs.existsSync(jsonPath)) return candidate;
    }
  } catch {
    // The versions directory may not exist if the Fabric installer failed early.
  }
  return '';
}

async function installCustomSkinLoader(payload) {
  assertGameNotRunning();
  if (!preferences.skinPath || !fs.existsSync(preferences.skinPath)) {
    throw new Error('Сначала загрузи свой PNG-скин во вкладке «Профиль».');
  }

  const minecraftVersion = validateVersionId(payload && payload.versionId);
  const versionType = String(payload && payload.versionType || 'release');
  if (versionType !== 'release') {
    throw new Error('Автоматическая установка CustomSkinLoader сейчас доступна для стабильных релизов Minecraft. Выбери релиз в списке версий.');
  }

  let javaPath = String(preferences.javaPath || '').trim();
  const requiredMajor = requiredJavaMajorForVersion(minecraftVersion);
  {
    const detected = await detectJava(javaPath, minecraftVersion);
    if (!detected) throw new Error(`Для Minecraft ${minecraftVersion} нужна Java ${requiredMajor}. Установи её и повтори установку поддержки скинов.`);
    javaPath = detected.path;
    preferences.javaPath = javaPath;
  }
  const javaInfo = await runJavaVersion(javaPath);
  if (!javaInfo) throw new Error('Выбранный Java-файл не запускается.');
  if (javaInfo.major !== requiredMajor) {
    throw new Error(`Для Minecraft ${minecraftVersion} нужна Java ${requiredMajor}. Сейчас найдена Java ${javaInfo.major}.`);
  }

  ensureLauncherProfiles(gameRootDir());
  sendLaunchLog('info', `Установка Fabric и CustomSkinLoader для Minecraft ${minecraftVersion}.`);
  sendLaunchLog('info', 'Получаем совместимые версии Fabric и CustomSkinLoader…');

  const safeVersion = encodeURIComponent(minecraftVersion);
  const [fabricLoaders, fabricInstallers] = await Promise.all([
    fetchJson(`${FABRIC_META_URL}/v2/versions/loader/${safeVersion}`),
    fetchJson(`${FABRIC_META_URL}/v2/versions/installer`)
  ]);
  if (!Array.isArray(fabricLoaders) || !fabricLoaders.length) {
    throw new Error(`Fabric не предоставляет загрузчик для Minecraft ${minecraftVersion}.`);
  }
  const loaderEntry = fabricLoaders.find((entry) => entry && entry.loader && entry.loader.stable) || fabricLoaders.find((entry) => entry && entry.loader);
  if (!loaderEntry || !loaderEntry.loader || !loaderEntry.loader.version) {
    throw new Error('Не удалось определить совместимую версию Fabric Loader.');
  }
  const loaderVersion = String(loaderEntry.loader.version);
  const installerEntry = Array.isArray(fabricInstallers)
    ? (fabricInstallers.find((entry) => entry && entry.stable) || fabricInstallers[0])
    : null;
  if (!installerEntry || !installerEntry.url) throw new Error('Fabric Installer сейчас недоступен.');

  const installerFolder = path.join(appDataDir(), 'skin-loader');
  fs.mkdirSync(installerFolder, { recursive: true });
  const installerPath = path.join(installerFolder, `fabric-installer-${String(installerEntry.version || 'latest').replace(/[^A-Za-z0-9._-]/g, '_')}.jar`);
  sendLaunchLog('info', 'Скачиваем официальный установщик Fabric…');
  await downloadHttpsFile(installerEntry.url, installerPath, 30 * 1024 * 1024);

  sendLaunchLog('info', `Устанавливаем Fabric Loader ${loaderVersion}…`);
  try {
    const installResult = await execFileAsync(javaPath, [
      '-jar', installerPath,
      'client',
      '-dir', gameRootDir(),
      '-mcversion', minecraftVersion,
      '-loader', loaderVersion
    ], {
      timeout: 360000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    });
    const installerOutput = `${installResult.stdout || ''}\n${installResult.stderr || ''}`.trim();
    if (installerOutput) sendLaunchLog('debug', installerOutput.slice(-1500));
  } catch (error) {
    const detail = `${error.stderr || ''} ${error.stdout || ''}`.trim();
    throw new Error(`Не удалось установить Fabric. ${detail.slice(-900) || error.message}`);
  }

  const profileId = getInstalledFabricProfileId(minecraftVersion, loaderVersion);
  if (!profileId) {
    throw new Error('Fabric Installer завершился, но файл профиля не найден. Проверь папку игры и повтори установку.');
  }

  sendLaunchLog('info', 'Ищем официальный совместимый файл CustomSkinLoader на Modrinth…');
  const query = new URLSearchParams({
    game_versions: JSON.stringify([minecraftVersion]),
    loaders: JSON.stringify(['fabric'])
  });
  const modVersions = await fetchJson(`${MODRINTH_API_URL}/project/customskinloader/version?${query.toString()}`);
  if (!Array.isArray(modVersions) || !modVersions.length) {
    throw new Error(`Для Minecraft ${minecraftVersion} не найден релиз CustomSkinLoader под Fabric. Fabric установлен, но мод не был включён.`);
  }
  const compatibleMod = modVersions.find((entry) => entry && entry.version_type === 'release' && Array.isArray(entry.files) && entry.files.some((file) => file && file.filename && file.filename.toLowerCase().endsWith('.jar')))
    || modVersions.find((entry) => entry && Array.isArray(entry.files) && entry.files.some((file) => file && file.filename && file.filename.toLowerCase().endsWith('.jar')));
  const modFile = compatibleMod && compatibleMod.files
    ? (compatibleMod.files.find((file) => file && file.primary && file.filename && file.filename.toLowerCase().endsWith('.jar')) || compatibleMod.files.find((file) => file && file.filename && file.filename.toLowerCase().endsWith('.jar')))
    : null;
  if (!modFile || !modFile.url) throw new Error('Modrinth не вернул подходящий JAR CustomSkinLoader для этой версии.');

  const safeModName = path.basename(String(modFile.filename)).replace(/[^A-Za-z0-9._-]/g, '_');
  const modsDir = path.join(gameRootDir(), 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const modPath = path.join(modsDir, safeModName);
  sendLaunchLog('info', `Скачиваем CustomSkinLoader ${compatibleMod.version_number || ''}…`);
  const modBytes = await downloadHttpsFile(modFile.url, modPath, 40 * 1024 * 1024);
  if (modBytes < 4) {
    try { fs.unlinkSync(modPath); } catch { /* Remove an incomplete downloaded archive. */ }
    throw new Error('Скачанный файл CustomSkinLoader не похож на JAR-архив. Попробуй повторить установку.');
  }
  const modHeader = fs.readFileSync(modPath).subarray(0, 4);
  if (modHeader[0] !== 0x50 || modHeader[1] !== 0x4B) {
    try { fs.unlinkSync(modPath); } catch { /* Remove an invalid downloaded archive. */ }
    throw new Error('Modrinth вернул некорректный JAR-файл CustomSkinLoader.');
  }
  const previousModName = path.basename(preferences.skinLoaderModFile || '');
  if (previousModName && previousModName !== safeModName && /^customskinloader.*\.jar$/i.test(previousModName)) {
    const previousModPath = path.join(modsDir, previousModName);
    if (fs.existsSync(previousModPath)) {
      try { fs.unlinkSync(previousModPath); } catch { /* The previous JAR may be locked by another process. */ }
    }
  }

  const localSkinPath = syncLocalSkinForNickname(preferences.nickname);
  if (!localSkinPath) throw new Error('Не удалось скопировать локальный скин в папку CustomSkinLoader.');

  preferences.skinLoaderEnabled = true;
  preferences.skinLoaderVersion = minecraftVersion;
  preferences.skinLoaderProfileId = profileId;
  preferences.skinLoaderModFile = safeModName;
  configureCustomSkinLoaderProfile();
  savePreferences();

  sendLaunchLog('success', `CustomSkinLoader установлен. Fabric-профиль: ${profileId}.`);
  sendLaunchLog('success', `Локальный скин скопирован для ника ${preferences.nickname}.`);
  return {
    success: true,
    minecraftVersion,
    loaderVersion,
    profileId,
    modFileName: safeModName,
    skinPath: localSkinPath
  };
}

// Modding workspace: isolated instances, loader installers, catalogs and modpack import.
const CURSEFORGE_API_URL = 'https://api.curseforge.com/v1';
const FORGE_PROMOTIONS_URL = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
const instancesRegistryPath = () => path.join(appDataDir(), 'instances.json');
const instancesRootDir = () => path.join(gameRootDir(), 'instances');

function reportModProgress(message, level = 'info') {
  sendLaunchLog(level, message);
  sendToRenderer('launcher:progress', { kind: 'mods', value: { message } });
}

function readInstancesRegistry() {
  ensureDirectories();
  fs.mkdirSync(instancesRootDir(), { recursive: true });
  try {
    const parsed = JSON.parse(fs.readFileSync(instancesRegistryPath(), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.id === 'string' && /^[a-z0-9][a-z0-9_-]{2,79}$/.test(item.id)
      && typeof item.minecraftVersion === 'string' && typeof item.name === 'string'
      && SUPPORTED_LOADER_TYPES.has(item.loaderType));
  } catch {
    return [];
  }
}

function writeInstancesRegistry(instances) {
  fs.mkdirSync(appDataDir(), { recursive: true });
  fs.writeFileSync(instancesRegistryPath(), JSON.stringify(instances, null, 2), 'utf8');
}

function getInstanceRecord(instanceId) {
  const id = String(instanceId || '');
  if (!/^[a-z0-9][a-z0-9_-]{2,79}$/.test(id)) throw new Error('Некорректный идентификатор профиля игры.');
  const item = readInstancesRegistry().find((candidate) => candidate.id === id);
  if (!item) throw new Error('Профиль игры не найден. Обнови список профилей.');
  const rootDir = path.resolve(instancesRootDir(), item.id);
  const allowedRoot = `${path.resolve(instancesRootDir())}${path.sep}`;
  if (!rootDir.startsWith(allowedRoot)) throw new Error('Путь профиля выходит за пределы папки экземпляров.');
  return { ...item, rootDir };
}

function serializeInstance(item) {
  const rootDir = path.join(instancesRootDir(), item.id);
  const profileJson = item.profileId
    ? path.join(rootDir, 'versions', path.basename(item.profileId), `${path.basename(item.profileId)}.json`)
    : '';
  return {
    ...item,
    rootDir,
    installed: fs.existsSync(rootDir),
    launchable: item.loaderType === 'vanilla' || Boolean(profileJson && fs.existsSync(profileJson))
  };
}

function listInstances() {
  return readInstancesRegistry().map(serializeInstance).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function createInstanceRecord({ name, minecraftVersion, loaderType, loaderVersion = '', profileId = '', source = 'manual' }) {
  const cleanName = String(name || '').trim().replace(/[\/:*?"<>|\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').slice(0, 64) || `${minecraftVersion} ${loaderDisplayName(loaderType)}`;
  const safeLoader = String(loaderType || 'vanilla').toLowerCase();
  if (!isSupportedLoader(safeLoader, true)) throw new Error(`Неизвестный загрузчик профиля: ${safeLoader}.`);
  const normalizedVersion = validateVersionId(minecraftVersion);
  const registry = readInstancesRegistry();
  const duplicate = registry.find((item) => normalizeInstanceName(item.name) === normalizeInstanceName(cleanName));
  if (duplicate) throw new Error(`Профиль с названием «${cleanName}» уже существует. Выбери другое название или используй существующий профиль.`);
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42) || 'instance';
  let id;
  do { id = `${slug}-${crypto.randomBytes(4).toString('hex')}`; } while (fs.existsSync(path.join(instancesRootDir(), id)) || registry.some((item) => item.id === id));
  const instance = {
    id,
    name: cleanName,
    minecraftVersion: normalizedVersion,
    loaderType: safeLoader,
    loaderVersion: String(loaderVersion || '').slice(0, 80),
    profileId: String(profileId || '').slice(0, 120),
    source: String(source || 'manual').slice(0, 40),
    createdAt: new Date().toISOString()
  };
  const rootDir = path.join(instancesRootDir(), id);
  fs.mkdirSync(rootDir, { recursive: true });
  registry.push(instance);
  writeInstancesRegistry(registry);
  return serializeInstance(instance);
}

function removeInstanceRecord(instanceId) {
  const instance = getInstanceRecord(instanceId);
  const rootDir = instance.rootDir;
  const registry = readInstancesRegistry().filter((item) => item.id !== instance.id);
  writeInstancesRegistry(registry);
  if (fs.existsSync(rootDir)) fs.rmSync(rootDir, { recursive: true, force: true });
  return { success: true };
}

function assertGameNotRunning() {
  if (launchInProgress || activeGameProcess || operationLocks.has('game-launch')) {
    throw new Error('Сначала дождись завершения подготовки или закрой Minecraft, затем изменяй моды и загрузчики.');
  }
}

function assertNoInstallOperations() {
  const active = [...operationLocks].find((key) => key === 'workspace-mutation' || key.startsWith('instance-mods:')
    || key.startsWith('loader-install:') || key.startsWith('packs:') || key.startsWith('skin-support:'));
  if (active) throw new Error('Дождись завершения установки модов, сборки или загрузчика перед запуском Minecraft.');
}

async function getInstallerJavaPath(minecraftVersion) {
  let javaPath = String(preferences.javaPath || '').trim();
  {
    const detected = await detectJava(javaPath, minecraftVersion);
    if (!detected) throw new Error('Java не найдена. Установи Java и выбери java.exe в настройках.');
    javaPath = detected.path;
    preferences.javaPath = javaPath;
    savePreferences();
  }
  const javaInfo = await runJavaVersion(javaPath);
  if (!javaInfo) throw new Error('Выбранный java.exe не запускается.');
  const requiredMajor = requiredJavaMajorForVersion(minecraftVersion);
  if (javaInfo.major !== requiredMajor) throw new Error(`Для Minecraft ${minecraftVersion} нужна Java ${requiredMajor}. Автопоиск не нашёл установленную Java ${requiredMajor}.`);
  preferences.javaPath = javaPath;
  savePreferences();
  return javaPath;
}

function findInstalledLoaderProfile(rootDir, loaderType, minecraftVersion, requestedLoaderVersion = '') {
  const versionsDir = path.join(rootDir, 'versions');
  if (!fs.existsSync(versionsDir)) return '';
  const wanted = String(requestedLoaderVersion || '').trim();
  const candidates = [];
  let entries = [];
  try { entries = fs.readdirSync(versionsDir, { withFileTypes: true }); } catch { return ''; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const profileId = entry.name;
    const jsonPath = path.join(versionsDir, profileId, `${profileId}.json`);
    if (!fs.existsSync(jsonPath)) continue;
    let metadata;
    try { metadata = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { continue; }
    const id = String(metadata.id || profileId).toLowerCase();
    const libraries = Array.isArray(metadata.libraries) ? metadata.libraries.map((item) => String(item && item.name || '').toLowerCase()) : [];
    const signatures = [id, profileId.toLowerCase(), ...libraries].join(' ');
    let matchesLoader = false;
    if (loaderType === 'fabric') matchesLoader = /fabric-loader|net\.fabricmc:fabric-loader/.test(signatures);
    else if (loaderType === 'forge') matchesLoader = !/neoforge|net\.neoforged/.test(signatures) && (/forge|net\.minecraftforge:forge/.test(signatures));
    else if (loaderType === 'neoforge') matchesLoader = /neoforge|net\.neoforged/.test(signatures);
    else if (loaderType === 'quilt') matchesLoader = /quilt-loader|org\.quiltmc:quilt-loader/.test(signatures);
    if (!matchesLoader) continue;
    const parent = String(metadata.inheritsFrom || '');
    const versionMatches = parent === minecraftVersion || id.includes(minecraftVersion.toLowerCase()) || profileId.toLowerCase().includes(minecraftVersion.toLowerCase());
    if (!versionMatches) continue;
    const versionMatchesRequested = !wanted || signatures.includes(wanted.toLowerCase());
    let modifiedAt = 0;
    try { modifiedAt = fs.statSync(jsonPath).mtimeMs; } catch { /* Prefer any valid profile if stat fails. */ }
    candidates.push({ profileId, versionMatchesRequested, modifiedAt });
  }
  candidates.sort((a, b) => Number(b.versionMatchesRequested) - Number(a.versionMatchesRequested) || b.modifiedAt - a.modifiedAt);
  return candidates[0] ? candidates[0].profileId : '';
}

async function installLoaderProfileInRoot(minecraftVersion, rootDir, loaderType, requestedLoaderVersion = '') {
  fs.mkdirSync(rootDir, { recursive: true });
  ensureLauncherProfiles(rootDir);
  if (loaderType === 'fabric') return installFabricProfileInRoot(minecraftVersion, rootDir, requestedLoaderVersion);
  if (loaderType === 'forge') return installForgeProfileInRoot(minecraftVersion, rootDir, requestedLoaderVersion);
  if (loaderType === 'neoforge') return installNeoForgeProfileInRoot(minecraftVersion, rootDir, requestedLoaderVersion);
  if (loaderType === 'quilt') return installQuiltProfileInRoot(minecraftVersion, rootDir, requestedLoaderVersion);
  throw new Error(`Неизвестный загрузчик: ${loaderType}`);
}

async function installFabricProfileInRoot(minecraftVersion, rootDir, requestedLoaderVersion = '') {
  fs.mkdirSync(rootDir, { recursive: true });
  ensureLauncherProfiles(rootDir);
  const existingProfile = findInstalledLoaderProfile(rootDir, 'fabric', minecraftVersion, requestedLoaderVersion);
  if (existingProfile) return { profileId: existingProfile, loaderVersion: requestedLoaderVersion || existingProfile.split('-')[2] || '' };
  const javaPath = await getInstallerJavaPath(minecraftVersion);
  const safeVersion = encodeURIComponent(minecraftVersion);
  const [fabricLoaders, fabricInstallers] = await Promise.all([
    fetchJson(`${FABRIC_META_URL}/v2/versions/loader/${safeVersion}`),
    fetchJson(`${FABRIC_META_URL}/v2/versions/installer`)
  ]);
  if (!Array.isArray(fabricLoaders) || !fabricLoaders.length) throw new Error(`Fabric не поддерживает Minecraft ${minecraftVersion}.`);
  const loaderEntry = requestedLoaderVersion
    ? fabricLoaders.find((entry) => entry && entry.loader && entry.loader.version === requestedLoaderVersion)
    : (fabricLoaders.find((entry) => entry && entry.loader && entry.loader.stable) || fabricLoaders.find((entry) => entry && entry.loader));
  if (!loaderEntry || !loaderEntry.loader || !loaderEntry.loader.version) throw new Error('Не найдена совместимая версия Fabric Loader.');
  const loaderVersion = loaderEntry.loader.version;
  const installerEntry = Array.isArray(fabricInstallers)
    ? (fabricInstallers.find((entry) => entry && entry.stable) || fabricInstallers[0])
    : null;
  if (!installerEntry || !installerEntry.url) throw new Error('Официальный Fabric Installer сейчас недоступен.');
  const installerDir = path.join(appDataDir(), 'mod-loader-installers');
  fs.mkdirSync(installerDir, { recursive: true });
  const installerPath = path.join(installerDir, `fabric-installer-${String(installerEntry.version || 'latest').replace(/[^A-Za-z0-9._-]/g, '_')}.jar`);
  reportModProgress(`Скачиваем Fabric Installer ${installerEntry.version || ''}…`);
  await downloadHttpsFile(installerEntry.url, installerPath, 30 * 1024 * 1024);
  reportModProgress(`Устанавливаем Fabric Loader ${loaderVersion} для Minecraft ${minecraftVersion}…`);
  try {
    const result = await execFileAsync(javaPath, [
      '-jar', installerPath, 'client', '-dir', rootDir,
      '-mcversion', minecraftVersion, '-loader', loaderVersion
    ], { timeout: 420000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (output) reportModProgress(output.slice(-1000), 'debug');
  } catch (error) {
    const details = `${error.stderr || ''} ${error.stdout || ''}`.trim();
    throw new Error(`Не удалось установить Fabric. ${details.slice(-700) || error.message}`);
  }
  const versionsDir = path.join(rootDir, 'versions');
  const expectedPrefix = `fabric-loader-${loaderVersion}-${minecraftVersion}`;
  const expectedPath = path.join(versionsDir, expectedPrefix, `${expectedPrefix}.json`);
  if (fs.existsSync(expectedPath)) return { profileId: expectedPrefix, loaderVersion };
  let candidates = [];
  try {
    candidates = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('fabric-loader-') && entry.name.endsWith(`-${minecraftVersion}`))
      .map((entry) => entry.name).sort().reverse();
  } catch { /* The installer may have failed to create the versions directory. */ }
  const profileId = candidates.find((id) => fs.existsSync(path.join(versionsDir, id, `${id}.json`)));
  if (!profileId) throw new Error('Fabric Installer завершился, но профиль запуска не найден.');
  return { profileId, loaderVersion };
}

async function getForgeVersionForMinecraft(minecraftVersion, requestedForgeVersion = '') {
  if (requestedForgeVersion) return requestedForgeVersion;
  const promotions = await fetchJson(FORGE_PROMOTIONS_URL);
  const promos = promotions && promotions.promos ? promotions.promos : {};
  const selected = promos[`${minecraftVersion}-recommended`] || promos[`${minecraftVersion}-latest`];
  if (selected) return String(selected);
  throw new Error(`Forge не предоставляет рекомендованную сборку для Minecraft ${minecraftVersion}. Для этой версии попробуй Fabric или импортируй сборку с точным номером Forge.`);
}

async function installForgeProfileInRoot(minecraftVersion, rootDir, requestedForgeVersion = '') {
  fs.mkdirSync(rootDir, { recursive: true });
  ensureLauncherProfiles(rootDir);
  const existingProfile = findInstalledLoaderProfile(rootDir, 'forge', minecraftVersion, requestedForgeVersion);
  if (existingProfile) return { profileId: existingProfile, loaderVersion: requestedForgeVersion || existingProfile.split('-forge-').pop() || '' };
  const javaPath = await getInstallerJavaPath(minecraftVersion);
  const forgeVersion = await getForgeVersionForMinecraft(minecraftVersion, requestedForgeVersion);
  const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${encodeURIComponent(minecraftVersion)}-${encodeURIComponent(forgeVersion)}/forge-${encodeURIComponent(minecraftVersion)}-${encodeURIComponent(forgeVersion)}-installer.jar`;
  const installerDir = path.join(appDataDir(), 'mod-loader-installers');
  fs.mkdirSync(installerDir, { recursive: true });
  const installerPath = path.join(installerDir, `forge-${minecraftVersion}-${forgeVersion}-installer.jar`.replace(/[^A-Za-z0-9._-]/g, '_'));
  if (!fs.existsSync(installerPath) || fs.statSync(installerPath).size < 100000) {
    reportModProgress(`Скачиваем Forge ${forgeVersion}…`);
    await downloadHttpsFile(installerUrl, installerPath, 100 * 1024 * 1024);
  }
  reportModProgress(`Устанавливаем Forge ${forgeVersion} для Minecraft ${minecraftVersion}…`);
  try {
    const result = await execFileAsync(javaPath, [
      '-jar', installerPath, '--installClient', '--installDir', rootDir
    ], { timeout: 600000, windowsHide: true, maxBuffer: 12 * 1024 * 1024 });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (output) reportModProgress(output.slice(-1200), 'debug');
  } catch (error) {
    const details = `${error.stderr || ''} ${error.stdout || ''}`.trim();
    throw new Error(`Не удалось установить Forge. ${details.slice(-900) || error.message}`);
  }
  const versionsDir = path.join(rootDir, 'versions');
  let candidates = [];
  try {
    candidates = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${minecraftVersion}-forge-`))
      .map((entry) => entry.name).sort().reverse();
  } catch { /* The Forge installer may not have created a profile. */ }
  const wantedSuffix = `-forge-${forgeVersion}`;
  const profileId = candidates.find((id) => id.endsWith(wantedSuffix) && fs.existsSync(path.join(versionsDir, id, `${id}.json`)))
    || candidates.find((id) => fs.existsSync(path.join(versionsDir, id, `${id}.json`)));
  if (!profileId) throw new Error('Forge Installer завершился, но профиль запуска не найден. Проверь лог выше.');
  return { profileId, loaderVersion: forgeVersion };
}

function compareVersionStrings(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function neoForgeArtifactForMinecraft(minecraftVersion) {
  return minecraftVersion === '1.20.1' ? 'forge' : 'neoforge';
}

function neoForgeVersionPrefix(minecraftVersion) {
  if (/^1\.(\d+)\.(\d+)$/.test(minecraftVersion)) {
    const match = minecraftVersion.match(/^1\.(\d+)\.(\d+)$/);
    return `${match[1]}.${match[2]}.`;
  }
  return `${minecraftVersion}.`;
}

async function getNeoForgeVersionForMinecraft(minecraftVersion, requestedVersion = '') {
  const artifact = neoForgeArtifactForMinecraft(minecraftVersion);
  const metadataUrl = `${NEOFORGE_MAVEN_URL}/net/neoforged/${artifact}/maven-metadata.xml`;
  const xml = await fetchText(metadataUrl, 45000);
  const allVersions = [...xml.matchAll(/<version>\s*([^<]+?)\s*<\/version>/gi)].map((match) => match[1].trim()).filter(Boolean);
  if (!allVersions.length) throw new Error('NeoForge Maven не вернул список версий.');
  if (requestedVersion) {
    if (!allVersions.includes(requestedVersion)) throw new Error(`Версия NeoForge ${requestedVersion} не найдена в официальном Maven-репозитории.`);
    return { artifact, version: requestedVersion };
  }
  const prefix = minecraftVersion === '1.20.1' ? '1.20.1-' : neoForgeVersionPrefix(minecraftVersion);
  const compatible = allVersions.filter((version) => version.startsWith(prefix) && !/(?:alpha|beta|snapshot|rc)/i.test(version));
  compatible.sort(compareVersionStrings);
  if (!compatible.length) throw new Error(`NeoForge не предоставляет стабильный установщик для Minecraft ${minecraftVersion}.`);
  return { artifact, version: compatible[compatible.length - 1] };
}

async function installNeoForgeProfileInRoot(minecraftVersion, rootDir, requestedNeoForgeVersion = '') {
  fs.mkdirSync(rootDir, { recursive: true });
  ensureLauncherProfiles(rootDir);
  const existingProfile = findInstalledLoaderProfile(rootDir, 'neoforge', minecraftVersion, requestedNeoForgeVersion);
  if (existingProfile) return { profileId: existingProfile, loaderVersion: requestedNeoForgeVersion || existingProfile };
  const javaPath = await getInstallerJavaPath(minecraftVersion);
  const selected = await getNeoForgeVersionForMinecraft(minecraftVersion, requestedNeoForgeVersion);
  const installerDir = path.join(appDataDir(), 'mod-loader-installers');
  fs.mkdirSync(installerDir, { recursive: true });
  const installerName = `${selected.artifact}-${minecraftVersion}-${selected.version}-installer.jar`.replace(/[^A-Za-z0-9._-]/g, '_');
  const installerPath = path.join(installerDir, installerName);
  const installerUrl = `${NEOFORGE_MAVEN_URL}/net/neoforged/${selected.artifact}/${encodeURIComponent(selected.version)}/${selected.artifact}-${encodeURIComponent(selected.version)}-installer.jar`;
  if (!fs.existsSync(installerPath) || fs.statSync(installerPath).size < 100000) {
    reportModProgress(`Скачиваем NeoForge ${selected.version}…`);
    await downloadHttpsFile(installerUrl, installerPath, 120 * 1024 * 1024);
  }
  reportModProgress(`Устанавливаем NeoForge ${selected.version} для Minecraft ${minecraftVersion}…`);
  try {
    const result = await execFileAsync(javaPath, ['-jar', installerPath, '--installClient', '--installDir', rootDir], {
      timeout: 600000, windowsHide: true, maxBuffer: 12 * 1024 * 1024
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (output) reportModProgress(output.slice(-1200), 'debug');
  } catch (error) {
    const details = `${error.stderr || ''} ${error.stdout || ''}`.trim();
    throw new Error(`Не удалось установить NeoForge. ${details.slice(-900) || error.message}`);
  }
  const profileId = findInstalledLoaderProfile(rootDir, 'neoforge', minecraftVersion, selected.version);
  if (!profileId) throw new Error('NeoForge Installer завершился, но профиль запуска не найден. Проверь launcher_profiles.json и лог установки.');
  return { profileId, loaderVersion: selected.version };
}

async function installQuiltProfileInRoot(minecraftVersion, rootDir, requestedQuiltVersion = '') {
  fs.mkdirSync(rootDir, { recursive: true });
  ensureLauncherProfiles(rootDir);
  const existingProfile = findInstalledLoaderProfile(rootDir, 'quilt', minecraftVersion, requestedQuiltVersion);
  if (existingProfile) return { profileId: existingProfile, loaderVersion: requestedQuiltVersion || existingProfile };
  const javaPath = requiredJavaMajorForVersion(minecraftVersion) < 17
    ? await getInstallerJavaPath('1.17.1')
    : await getInstallerJavaPath(minecraftVersion);
  const safeVersion = encodeURIComponent(minecraftVersion);
  const [quiltLoaders, quiltInstallers] = await Promise.all([
    fetchJson(`${QUILT_META_URL}/versions/loader/${safeVersion}`),
    fetchJson(`${QUILT_META_URL}/versions/installer`)
  ]);
  if (!Array.isArray(quiltLoaders) || !quiltLoaders.length) throw new Error(`Quilt не поддерживает Minecraft ${minecraftVersion}.`);
  const loaderEntry = requestedQuiltVersion
    ? quiltLoaders.find((entry) => entry && entry.loader && entry.loader.version === requestedQuiltVersion)
    : (quiltLoaders.find((entry) => entry && entry.loader && entry.loader.stable) || quiltLoaders.find((entry) => entry && entry.loader));
  if (!loaderEntry || !loaderEntry.loader || !loaderEntry.loader.version) throw new Error('Не найдена совместимая версия Quilt Loader.');
  const loaderVersion = String(loaderEntry.loader.version);
  const installerEntry = Array.isArray(quiltInstallers)
    ? (quiltInstallers.find((entry) => entry && entry.stable) || quiltInstallers[0])
    : null;
  if (!installerEntry || !installerEntry.version) throw new Error('Официальный Quilt Installer сейчас недоступен.');
  const installerVersion = String(installerEntry.version);
  const installerDir = path.join(appDataDir(), 'mod-loader-installers');
  fs.mkdirSync(installerDir, { recursive: true });
  const installerPath = path.join(installerDir, `quilt-installer-${installerVersion}.jar`.replace(/[^A-Za-z0-9._-]/g, '_'));
  const installerUrl = `${QUILT_MAVEN_URL}/org/quiltmc/quilt-installer/${encodeURIComponent(installerVersion)}/quilt-installer-${encodeURIComponent(installerVersion)}.jar`;
  if (!fs.existsSync(installerPath) || fs.statSync(installerPath).size < 50000) {
    reportModProgress(`Скачиваем Quilt Installer ${installerVersion}…`);
    await downloadHttpsFile(installerUrl, installerPath, 50 * 1024 * 1024);
  }
  reportModProgress(`Устанавливаем Quilt Loader ${loaderVersion} для Minecraft ${minecraftVersion}…`);
  try {
    const result = await execFileAsync(javaPath, ['-jar', installerPath, 'install', 'client', minecraftVersion, loaderVersion, `--install-dir=${rootDir}`], {
      timeout: 600000, windowsHide: true, maxBuffer: 12 * 1024 * 1024
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (output) reportModProgress(output.slice(-1200), 'debug');
  } catch (error) {
    const details = `${error.stderr || ''} ${error.stdout || ''}`.trim();
    throw new Error(`Не удалось установить Quilt. ${details.slice(-900) || error.message}`);
  }
  const profileId = findInstalledLoaderProfile(rootDir, 'quilt', minecraftVersion, loaderVersion);
  if (!profileId) throw new Error('Quilt Installer завершился, но профиль запуска не найден. Проверь launcher_profiles.json и лог установки.');
  return { profileId, loaderVersion };
}

function safePackPath(rootDir, relativePath) {
  const raw = String(relativePath || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.includes('\0')) throw new Error('Сборка содержит небезопасный путь к файлу.');
  const segments = raw.split('/').filter((segment) => segment && segment !== '.');
  if (!segments.length || segments.some((segment) => segment === '..' || segment.includes(':'))) throw new Error('Сборка содержит путь за пределы папки экземпляра.');
  const destination = path.resolve(rootDir, ...segments);
  const allowedRoot = `${path.resolve(rootDir)}${path.sep}`;
  if (!destination.startsWith(allowedRoot)) throw new Error('Путь файла сборки выходит за пределы экземпляра.');
  return destination;
}

function archiveEntries(zip) {
  const entries = zip.getEntries();
  if (entries.length > 20000) throw new Error('В архиве слишком много файлов (лимит — 20 000).');
  let expandedTotal = 0;
  for (const entry of entries) {
    const size = Number(entry.header && entry.header.size || 0);
    if (size > 500 * 1024 * 1024) throw new Error('В архиве обнаружен файл размером более 500 МБ.');
    expandedTotal += size;
    if (expandedTotal > 2 * 1024 * 1024 * 1024) throw new Error('Распакованный размер сборки превышает 2 ГБ.');
  }
  return entries;
}

function readArchiveJson(zip, entryName) {
  const entry = zip.getEntry(entryName);
  if (!entry || entry.isDirectory) return null;
  try { return JSON.parse(entry.getData().toString('utf8')); }
  catch { throw new Error(`Не удалось прочитать ${entryName}: файл повреждён или содержит некорректный JSON.`); }
}

async function fetchDownloadBuffer(url, maximumBytes = 250 * 1024 * 1024, allowedHosts = null, extraHeaders = {}) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('Источник вернул некорректную ссылку на файл.'); }
  if (parsed.protocol !== 'https:') throw new Error('Загрузка разрешена только по HTTPS.');
  if (allowedHosts && !allowedHosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))) {
    throw new Error(`Ссылка сборки ведёт на неподдерживаемый домен: ${parsed.hostname}`);
  }
  const response = await fetch(parsed.href, {
    headers: { 'User-Agent': 'NevaLauncher/Beta-1.0', 'Accept': '*/*', ...(extraHeaders || {}) },
    signal: AbortSignal.timeout(180000),
    redirect: 'follow'
  });
  if (!response.ok) throw new Error(`Не удалось скачать файл (HTTP ${response.status}).`);
  const finalUrl = new URL(response.url || parsed.href);
  if (finalUrl.protocol !== 'https:') throw new Error('Сервер перенаправил загрузку на небезопасный адрес.');
  if (allowedHosts && !allowedHosts.some((host) => finalUrl.hostname === host || finalUrl.hostname.endsWith(`.${host}`))) {
    throw new Error(`Ссылка перенаправлена на неподдерживаемый домен: ${finalUrl.hostname}`);
  }
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maximumBytes) throw new Error('Файл превышает установленный лимит размера.');
  const data = Buffer.from(await response.arrayBuffer());
  if (!data.length || data.length > maximumBytes) throw new Error('Скачанный файл пустой или превышает лимит размера.');
  return data;
}

function verifyFileHashes(buffer, hashes = {}) {
  const expectedSha1 = hashes && typeof hashes.sha1 === 'string' ? hashes.sha1.toLowerCase() : '';
  const expectedSha512 = hashes && typeof hashes.sha512 === 'string' ? hashes.sha512.toLowerCase() : '';
  if (expectedSha1) {
    const actual = crypto.createHash('sha1').update(buffer).digest('hex');
    if (actual !== expectedSha1) throw new Error('Контрольная сумма SHA-1 скачанного файла не совпала.');
  }
  if (expectedSha512) {
    const actual = crypto.createHash('sha512').update(buffer).digest('hex');
    if (actual !== expectedSha512) throw new Error('Контрольная сумма SHA-512 скачанного файла не совпала.');
  }
}

function uniqueFilePath(directory, filename) {
  const safe = path.basename(String(filename).replace(/\\/g, '/')).replace(/[^A-Za-z0-9._() -]/g, '_').slice(0, 180) || 'download.jar';
  const extension = path.extname(safe) || '.jar';
  const stem = path.basename(safe, extension);
  let candidate = path.join(directory, safe);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${stem} (${index})${extension}`);
    index += 1;
  }
  return candidate;
}

function curseForgeHeaders() {
  const key = String(preferences.curseforgeApiKey || '').trim();
  if (!key) throw new Error('Для CurseForge сначала добавь API-ключ в разделе «Настройки». Modrinth работает без ключа.');
  return { 'x-api-key': key };
}

async function fetchCurseForgeJson(apiPath) {
  try {
    return await fetchJson(`${CURSEFORGE_API_URL}${apiPath}`, 30000, curseForgeHeaders());
  } catch (error) {
    if (/HTTP (401|403)/.test(error.message || '')) {
      throw new Error('CurseForge отклонил API-ключ. Проверь ключ в разделе «Настройки» или запроси новый в CurseForge for Studios.');
    }
    throw error;
  }
}

function curseForgeLoaderType(loader) {
  if (loader === 'forge') return 1;
  if (loader === 'fabric') return 4;
  if (loader === 'quilt') return 5;
  if (loader === 'neoforge') return 6;
  return 0;
}

async function searchModCatalog(payload) {
  const provider = payload && payload.provider === 'curseforge' ? 'curseforge' : 'modrinth';
  const requestedKind = String(payload && payload.kind || 'mod').toLowerCase();
  const kind = ['mod', 'modpack', 'resourcepack', 'shader'].includes(requestedKind) ? requestedKind : 'mod';
  if (provider === 'curseforge' && !['mod', 'modpack'].includes(kind)) {
    throw new Error('Ресурспаки и шейдеры в этом каталоге устанавливаются через Modrinth.');
  }
  const query = String(payload && payload.query || '').trim().slice(0, 100);
  const minecraftVersion = validateVersionId(payload && payload.minecraftVersion);
  const loader = isSupportedLoader(payload && payload.loader) ? String(payload.loader).toLowerCase() : '';
  if (provider === 'modrinth') {
    const facets = [[`project_type:${kind}`], [`versions:${minecraftVersion}`]];
    if (loader && kind === 'mod') facets.push([`categories:${loader}`]);
    const params = new URLSearchParams({ query, facets: JSON.stringify(facets), limit: '40', index: 'relevance' });
    const result = await fetchJson(`${MODRINTH_API_URL}/search?${params.toString()}`);
    return {
      provider, kind,
      hits: (Array.isArray(result.hits) ? result.hits : []).map((item) => ({
        id: item.project_id,
        title: item.title,
        description: item.description || '',
        author: item.author || '',
        downloads: Number(item.downloads || 0),
        iconUrl: item.icon_url || '',
        slug: item.slug || '',
        source: 'modrinth',
        webUrl: `https://modrinth.com/${kind === 'resourcepack' ? 'resourcepack' : kind === 'shader' ? 'shader' : kind}/${encodeURIComponent(item.slug || item.project_id)}`
      }))
    };
  }

  const params = new URLSearchParams({
    gameId: '432',
    classId: kind === 'modpack' ? '4471' : '6',
    pageSize: '40',
    index: '0'
  });
  if (query) params.set('searchFilter', query);
  if (minecraftVersion) params.set('gameVersion', minecraftVersion);
  if (loader) params.set('modLoaderType', String(curseForgeLoaderType(loader)));
  const result = await fetchCurseForgeJson(`/mods/search?${params.toString()}`);
  return {
    provider, kind,
    hits: (Array.isArray(result.data) ? result.data : []).map((item) => ({
      id: String(item.id),
      title: item.name,
      description: item.summary || '',
      author: Array.isArray(item.authors) && item.authors[0] ? item.authors[0].name : '',
      downloads: Number(item.downloadCount || 0),
      iconUrl: item.logo?.thumbnailUrl || item.logo?.url || '',
      slug: item.slug || '',
      source: 'curseforge',
      webUrl: item.links && item.links.websiteUrl ? item.links.websiteUrl : `https://www.curseforge.com/minecraft/${kind === 'modpack' ? 'modpacks' : 'mc-mods'}/${encodeURIComponent(item.slug || item.id)}`
    }))
  };
}

function isModFilePresent(modsDir, fileName) {
  const wanted = path.basename(String(fileName || '')).toLowerCase();
  if (!wanted) return false;
  try {
    return fs.readdirSync(modsDir).some((entry) => {
      const name = entry.toLowerCase();
      return name === wanted || name === `${wanted}.disabled`;
    });
  } catch {
    return false;
  }
}

function modRegistryPath(instance) {
  return path.join(instance.rootDir, 'mod-install-registry.json');
}

function readModInstallRegistry(instance) {
  try {
    const value = JSON.parse(fs.readFileSync(modRegistryPath(instance), 'utf8'));
    return Array.isArray(value) ? value.filter((item) => item && typeof item.provider === 'string' && typeof item.projectId === 'string' && typeof item.fileName === 'string') : [];
  } catch {
    return [];
  }
}

function isModProjectInstalled(instance, provider, projectId, modsDir) {
  const id = String(projectId);
  return readModInstallRegistry(instance).some((item) => item.provider === provider && item.projectId === id && isModFilePresent(modsDir, item.fileName));
}

function recordInstalledMod(instance, provider, projectId, fileName, version) {
  const registry = readModInstallRegistry(instance).filter((item) => !(item.provider === provider && item.projectId === String(projectId)));
  registry.push({ provider, projectId: String(projectId), fileName: path.basename(fileName), version: String(version || ''), installedAt: new Date().toISOString() });
  fs.writeFileSync(modRegistryPath(instance), JSON.stringify(registry, null, 2), 'utf8');
}

function chooseModrinthJar(version) {
  const files = Array.isArray(version && version.files) ? version.files : [];
  return files.find((file) => file && file.primary && /\.jar$/i.test(file.filename || '') && file.url)
    || files.find((file) => file && /\.jar$/i.test(file.filename || '') && file.url)
    || null;
}

async function getCompatibleModrinthVersion(projectId, instance, pinnedVersionId = '') {
  if (pinnedVersionId) {
    try {
      const pinned = await fetchJson(`${MODRINTH_API_URL}/version/${encodeURIComponent(pinnedVersionId)}`);
      const supportedVersions = Array.isArray(pinned.game_versions) ? pinned.game_versions : [];
      const supportedLoaders = Array.isArray(pinned.loaders) ? pinned.loaders : [];
      if (supportedVersions.includes(instance.minecraftVersion) && supportedLoaders.includes(instance.loaderType) && chooseModrinthJar(pinned)) return pinned;
    } catch {
      // If a pinned version is no longer available, resolve a current compatible version by project.
    }
  }
  const params = new URLSearchParams({
    game_versions: JSON.stringify([instance.minecraftVersion]),
    loaders: JSON.stringify([instance.loaderType])
  });
  const versions = await fetchJson(`${MODRINTH_API_URL}/project/${encodeURIComponent(projectId)}/version?${params.toString()}`);
  if (!Array.isArray(versions) || !versions.length) {
    throw new Error(`Не найдена версия мода ${projectId} для Minecraft ${instance.minecraftVersion} и ${instance.loaderType}.`);
  }
  return versions.find((item) => item && item.version_type === 'release' && chooseModrinthJar(item))
    || versions.find((item) => item && chooseModrinthJar(item))
    || null;
}

async function installModrinthDependencyTree(projectId, instance, modsDir, context, pinnedVersionId = '', depth = 0) {
  const id = String(projectId || '').trim();
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) throw new Error(`Некорректный ID зависимости Modrinth: ${id || '(пусто)'}.`);
  if (depth > 20) throw new Error('Цепочка обязательных зависимостей Modrinth слишком глубокая (более 20 уровней).');
  const key = `modrinth:${id}`;
  if (context.done.has(key)) return null;
  if (context.visiting.has(key)) return null;
  if (isModProjectInstalled(instance, 'modrinth', id, modsDir)) {
    context.done.add(key);
    reportModProgress(`Уже установлен Modrinth-проект ${id}, пропускаем.`);
    return null;
  }

  context.visiting.add(key);
  try {
    reportModProgress(depth ? `Проверяем обязательную библиотеку ${id}…` : `Проверяем мод ${id} и его обязательные библиотеки…`);
    const version = await getCompatibleModrinthVersion(id, instance, pinnedVersionId);
    if (!version) throw new Error(`Не найден подходящий JAR для проекта ${id}.`);

    const dependencies = Array.isArray(version.dependencies) ? version.dependencies : [];
    for (const dependency of dependencies.filter((item) => item && item.dependency_type === 'required')) {
      let dependencyProjectId = dependency.project_id || '';
      let dependencyVersionId = dependency.version_id || '';
      if (!dependencyProjectId && dependencyVersionId) {
        const pinnedDependency = await fetchJson(`${MODRINTH_API_URL}/version/${encodeURIComponent(dependencyVersionId)}`);
        dependencyProjectId = pinnedDependency.project_id || '';
      }
      if (!dependencyProjectId) {
        throw new Error(`Modrinth вернул обязательную зависимость без project_id для ${id}.`);
      }
      await installModrinthDependencyTree(dependencyProjectId, instance, modsDir, context, dependencyVersionId, depth + 1);
    }

    const file = chooseModrinthJar(version);
    if (!file) throw new Error(`У проекта ${id} нет совместимого JAR-файла.`);
    let installed = null;
    if (!isModFilePresent(modsDir, file.filename)) {
      const buffer = await fetchDownloadBuffer(file.url, 300 * 1024 * 1024, ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']);
      verifyFileHashes(buffer, file.hashes || {});
      fs.mkdirSync(modsDir, { recursive: true });
      const target = uniqueFilePath(modsDir, file.filename);
      fs.writeFileSync(target, buffer);
      installed = { fileName: path.basename(target), version: version.version_number || '', projectId: id };
      recordInstalledMod(instance, 'modrinth', id, installed.fileName, installed.version);
      context.installed.push(installed);
      reportModProgress(`Установлена библиотека/мод ${installed.fileName}.`, 'success');
    } else {
      recordInstalledMod(instance, 'modrinth', id, file.filename, version.version_number || '');
      reportModProgress(`Файл ${file.filename} уже существует, повторная загрузка не нужна.`);
    }
    context.done.add(key);
    return installed;
  } finally {
    context.visiting.delete(key);
  }
}

function chooseCurseForgeJar(files, instance) {
  const candidates = (Array.isArray(files) ? files : []).filter((file) => file && file.isAvailable && /\.jar$/i.test(file.fileName || ''));
  const gameMatches = candidates.filter((file) => Array.isArray(file.gameVersions) && file.gameVersions.includes(instance.minecraftVersion));
  const usable = gameMatches.length ? gameMatches : candidates;
  return usable.find((file) => Number(file.releaseType) === 1) || usable[0] || null;
}

async function getCompatibleCurseForgeFile(modId, instance) {
  const params = new URLSearchParams({
    gameVersion: instance.minecraftVersion,
    modLoaderType: String(curseForgeLoaderType(instance.loaderType)),
    pageSize: '50',
    index: '0'
  });
  const result = await fetchCurseForgeJson(`/mods/${encodeURIComponent(modId)}/files?${params.toString()}`);
  const file = chooseCurseForgeJar(result.data, instance);
  if (!file) throw new Error(`На CurseForge не найден совместимый JAR для обязательного проекта ${modId} (${instance.minecraftVersion}, ${instance.loaderType}).`);
  return file;
}

async function installCurseForgeDependencyTree(modId, instance, modsDir, context, providedFile = null, depth = 0) {
  const id = String(modId || '').trim();
  if (!/^\d{1,12}$/.test(id)) throw new Error(`Некорректный ID зависимости CurseForge: ${id || '(пусто)'}.`);
  if (depth > 20) throw new Error('Цепочка обязательных зависимостей CurseForge слишком глубокая (более 20 уровней).');
  const key = `curseforge:${id}`;
  if (context.done.has(key) || context.visiting.has(key)) return null;
  if (isModProjectInstalled(instance, 'curseforge', id, modsDir)) {
    context.done.add(key);
    reportModProgress(`Проект CurseForge ${id} уже установлен, пропускаем.`);
    return null;
  }

  context.visiting.add(key);
  try {
    reportModProgress(depth ? `Проверяем обязательную библиотеку CurseForge ${id}…` : `Проверяем мод CurseForge ${id} и его обязательные библиотеки…`);
    const file = providedFile || await getCompatibleCurseForgeFile(id, instance);
    const dependencies = Array.isArray(file.dependencies) ? file.dependencies : [];
    for (const dependency of dependencies.filter((item) => item && Number(item.relationType) === 3 && Number(item.modId) > 0)) {
      await installCurseForgeDependencyTree(String(dependency.modId), instance, modsDir, context, null, depth + 1);
    }

    let installed = null;
    if (!isModFilePresent(modsDir, file.fileName)) {
      installed = await downloadCurseForgeModFile(id, file, modsDir);
      recordInstalledMod(instance, 'curseforge', id, installed.fileName, installed.version);
      context.installed.push(installed);
      reportModProgress(`Установлена библиотека/мод ${installed.fileName}.`, 'success');
    } else {
      recordInstalledMod(instance, 'curseforge', id, file.fileName, file.displayName || '');
      reportModProgress(`Файл ${file.fileName} уже существует, повторная загрузка не нужна.`);
    }
    context.done.add(key);
    return installed;
  } finally {
    context.visiting.delete(key);
  }
}

async function installModForInstance(payload) {
  assertGameNotRunning();
  const instance = getInstanceRecord(payload && payload.instanceId);
  if (!isSupportedLoader(instance.loaderType)) throw new Error('Сначала установи Fabric, Forge, NeoForge или Quilt для этого профиля.');
  const provider = payload && payload.provider === 'curseforge' ? 'curseforge' : 'modrinth';
  const projectId = String(payload && payload.projectId || '').trim();
  if (!projectId) throw new Error('Не выбран мод для установки.');
  const modsDir = path.join(instance.rootDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  reportModProgress(`Подготавливаем установку мода для профиля «${instance.name}»…`);

  const context = { done: new Set(), visiting: new Set(), installed: [] };
  if (provider === 'modrinth') {
    await installModrinthDependencyTree(projectId, instance, modsDir, context);
  } else {
    await installCurseForgeDependencyTree(projectId, instance, modsDir, context);
  }

  const rootRegistry = readModInstallRegistry(instance).find((item) => item.provider === provider && item.projectId === projectId && isModFilePresent(modsDir, item.fileName));
  const rootFile = rootRegistry ? rootRegistry.fileName : (context.installed[context.installed.length - 1] ? context.installed[context.installed.length - 1].fileName : 'уже установлен');
  const dependencyCount = Math.max(0, context.installed.length - 1);
  reportModProgress(`Установка завершена: ${rootFile}. Новых обязательных библиотек: ${dependencyCount}.`, 'success');
  return { success: true, installed: { fileName: rootFile }, dependenciesInstalled: dependencyCount, mods: listManagedMods(instance.id) };
}
function listManagedMods(instanceId) {
  const instance = getInstanceRecord(instanceId);
  const modsDir = path.join(instance.rootDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  return fs.readdirSync(modsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (/\.jar$/i.test(entry.name) || /\.jar\.disabled$/i.test(entry.name)))
    .map((entry) => {
      const fullPath = path.join(modsDir, entry.name);
      const stat = fs.statSync(fullPath);
      return { fileName: entry.name, enabled: !/\.jar\.disabled$/i.test(entry.name), size: stat.size, modifiedAt: stat.mtime.toISOString() };
    }).sort((a, b) => a.fileName.localeCompare(b.fileName));
}

function getManagedModPath(instance, fileName) {
  const safeName = path.basename(String(fileName || '').replace(/\\/g, '/'));
  if (!safeName || safeName !== fileName) throw new Error('Некорректное имя файла мода.');
  const modsDir = path.resolve(instance.rootDir, 'mods');
  const target = path.resolve(modsDir, safeName);
  if (path.dirname(target) !== modsDir) throw new Error('Недопустимый путь к моду.');
  return { modsDir, target };
}

function toggleManagedMod(payload) {
  assertGameNotRunning();
  const instance = getInstanceRecord(payload && payload.instanceId);
  const { target } = getManagedModPath(instance, payload && payload.fileName);
  if (!fs.existsSync(target)) throw new Error('Файл мода не найден.');
  const currentName = path.basename(target);
  const enable = Boolean(payload && payload.enabled);
  let nextName;
  if (enable) {
    if (!/\.jar\.disabled$/i.test(currentName)) return { success: true, mods: listManagedMods(instance.id) };
    nextName = currentName.replace(/\.disabled$/i, '');
  } else {
    if (/\.jar\.disabled$/i.test(currentName)) return { success: true, mods: listManagedMods(instance.id) };
    if (!/\.jar$/i.test(currentName)) throw new Error('Управлять можно только JAR-файлами модов.');
    nextName = `${currentName}.disabled`;
  }
  const destination = path.join(path.dirname(target), nextName);
  if (fs.existsSync(destination)) throw new Error(`Файл ${nextName} уже существует.`);
  fs.renameSync(target, destination);
  return { success: true, mods: listManagedMods(instance.id) };
}

function removeManagedMod(payload) {
  assertGameNotRunning();
  const instance = getInstanceRecord(payload && payload.instanceId);
  const { target } = getManagedModPath(instance, payload && payload.fileName);
  if (!fs.existsSync(target)) throw new Error('Файл мода не найден.');
  fs.unlinkSync(target);
  return { success: true, mods: listManagedMods(instance.id) };
}

async function installLoaderInstance(payload) {
  assertGameNotRunning();
  const minecraftVersion = validateVersionId(payload && payload.minecraftVersion);
  const versionList = await listVersions(false);
  const versionInfo = versionList.versions.find((entry) => entry.id === minecraftVersion);
  if (!versionInfo || versionInfo.type !== 'release') throw new Error('Для создания профиля загрузчика выбери стабильный релиз Minecraft.');
  const loaderType = String(payload && payload.loaderType || 'fabric').toLowerCase();
  if (!isSupportedLoader(loaderType)) throw new Error('Выбери Fabric, Forge, NeoForge или Quilt.');
  const name = String(payload && payload.name || '').trim() || `${minecraftVersion} · ${loaderDisplayName(loaderType)}`;
  const existing = findInstanceByName(name);
  if (existing) {
    if (existing.minecraftVersion !== minecraftVersion || existing.loaderType !== loaderType) {
      throw new Error(`Профиль «${name}» уже существует с другой версией Minecraft или загрузчиком. Выбери другое название.`);
    }
    if (existing.launchable) {
      reportModProgress(`Профиль «${name}» уже установлен. Повторная установка не требуется.`);
      return { success: true, alreadyInstalled: true, instance: existing, instances: listInstances() };
    }
  }
  const instance = existing || createInstanceRecord({ name, minecraftVersion, loaderType, source: 'loader-install' });
  try {
    fs.mkdirSync(instance.rootDir, { recursive: true });
    ensureLauncherProfiles(instance.rootDir);
    const installed = await installLoaderProfileInRoot(minecraftVersion, instance.rootDir, loaderType);
    const registry = readInstancesRegistry();
    const index = registry.findIndex((entry) => entry.id === instance.id);
    if (index >= 0) {
      registry[index].profileId = installed.profileId;
      registry[index].loaderVersion = installed.loaderVersion;
      writeInstancesRegistry(registry);
    }
    reportModProgress(`Профиль ${name} готов. Загрузчик: ${loaderDisplayName(loaderType)} ${installed.loaderVersion}.`, 'success');
    return { success: true, alreadyInstalled: false, instance: getInstanceRecord(instance.id), instances: listInstances() };
  } catch (error) {
    if (!existing) {
      try { removeInstanceRecord(instance.id); } catch { /* Keep the original installer error. */ }
    }
    throw error;
  }
}

function copyPackOverrides(zip, entries, rootDir, prefix = 'overrides/') {
  let copied = 0;
  for (const entry of entries) {
    if (entry.isDirectory || !entry.entryName.startsWith(prefix)) continue;
    const relative = entry.entryName.slice(prefix.length);
    if (!relative) continue;
    const destination = safePackPath(rootDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, entry.getData());
    copied += 1;
  }
  return copied;
}

async function installMrpackBuffer(buffer, sourceName = 'Modrinth сборка') {
  assertGameNotRunning();
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(buffer); } catch (error) { throw new Error(`Не удалось открыть .mrpack: ${error.message}`); }
  const entries = archiveEntries(zip);
  const manifest = readArchiveJson(zip, 'modrinth.index.json');
  if (!manifest || manifest.formatVersion !== 1 || manifest.game !== 'minecraft' || !Array.isArray(manifest.files) || !manifest.dependencies) {
    throw new Error('В архиве не найден корректный Modrinth modpack: отсутствует modrinth.index.json версии 1.');
  }
  const minecraftVersion = validateVersionId(manifest.dependencies.minecraft);
  let loaderType = 'vanilla';
  let loaderVersion = '';
  if (manifest.dependencies.neoforge) { loaderType = 'neoforge'; loaderVersion = String(manifest.dependencies.neoforge); }
  else if (manifest.dependencies['quilt-loader']) { loaderType = 'quilt'; loaderVersion = String(manifest.dependencies['quilt-loader']); }
  else if (manifest.dependencies['fabric-loader']) { loaderType = 'fabric'; loaderVersion = String(manifest.dependencies['fabric-loader']); }
  else if (manifest.dependencies.forge) { loaderType = 'forge'; loaderVersion = String(manifest.dependencies.forge); }
  const versionList = await listVersions(false);
  if (!versionList.versions.some((entry) => entry.id === minecraftVersion)) throw new Error(`Minecraft ${minecraftVersion} отсутствует в официальном манифесте Mojang.`);
  const name = String(manifest.name || sourceName.replace(/\.(mrpack|zip)$/i, '')).slice(0, 64);
  const instance = createInstanceRecord({ name, minecraftVersion, loaderType, loaderVersion, source: 'modrinth-pack' });
  try {
    if (loaderType !== 'vanilla') {
      const installed = await installLoaderProfileInRoot(minecraftVersion, instance.rootDir, loaderType, loaderVersion);
      updateInstanceLoader(instance.id, installed);
    }
    let completed = 0;
    const clientFiles = manifest.files.filter((file) => !(file.env && file.env.client === 'unsupported'));
    for (const file of clientFiles) {
      if (!file || !Array.isArray(file.downloads) || !file.downloads.length) throw new Error(`Для файла ${file && file.path ? file.path : 'из сборки'} не указана ссылка загрузки.`);
      const destination = safePackPath(instance.rootDir, file.path);
      const allowlist = ['cdn.modrinth.com', 'github.com', 'githubusercontent.com', 'gitlab.com'];
      reportModProgress(`Сборка ${name}: загрузка ${completed + 1}/${clientFiles.length} — ${file.path}`);
      const expectedSize = Number(file.fileSize || 0);
      const downloadLimit = expectedSize > 0
        ? Math.min(expectedSize + 5 * 1024 * 1024, 500 * 1024 * 1024)
        : 500 * 1024 * 1024;
      let data = null;
      let lastDownloadError = null;
      for (const downloadUrl of file.downloads) {
        try {
          data = await fetchDownloadBuffer(downloadUrl, downloadLimit, allowlist);
          break;
        } catch (error) {
          lastDownloadError = error;
        }
      }
      if (!data) throw new Error(`Не удалось скачать ${file.path}: ${lastDownloadError ? lastDownloadError.message : 'нет доступной ссылки'}`);
      if (!file.hashes || !/^[a-f0-9]{40}$/i.test(String(file.hashes.sha1 || '')) || !/^[a-f0-9]{128}$/i.test(String(file.hashes.sha512 || ''))) {
        throw new Error(`Для файла ${file.path} отсутствуют обязательные контрольные суммы SHA-1/SHA-512.`);
      }
      verifyFileHashes(data, file.hashes);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, data);
      completed += 1;
    }
    const copiedOverrides = copyPackOverrides(zip, entries, instance.rootDir, 'overrides/');
    const copiedClientOverrides = copyPackOverrides(zip, entries, instance.rootDir, 'client-overrides/');
    reportModProgress(`Сборка «${name}» установлена: ${completed} файлов модов и ресурсов, ${copiedOverrides + copiedClientOverrides} файлов настроек.`, 'success');
    return getInstanceRecord(instance.id);
  } catch (error) {
    try { removeInstanceRecord(instance.id); } catch { /* Preserve original error. */ }
    throw error;
  }
}

function updateInstanceLoader(instanceId, installed) {
  const registry = readInstancesRegistry();
  const index = registry.findIndex((item) => item.id === instanceId);
  if (index < 0) throw new Error('Профиль сборки не найден в реестре.');
  registry[index].profileId = installed.profileId;
  registry[index].loaderVersion = installed.loaderVersion;
  writeInstancesRegistry(registry);
}

async function installCurseForgePackBuffer(buffer, sourceName = 'CurseForge сборка') {
  assertGameNotRunning();
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(buffer); } catch (error) { throw new Error(`Не удалось открыть ZIP сборки: ${error.message}`); }
  const entries = archiveEntries(zip);
  const manifest = readArchiveJson(zip, 'manifest.json');
  if (!manifest || !manifest.minecraft || !manifest.minecraft.version || !Array.isArray(manifest.files)) {
    throw new Error('В ZIP не найден корректный manifest.json сборки CurseForge.');
  }
  const minecraftVersion = validateVersionId(manifest.minecraft.version);
  const loaderInfo = Array.isArray(manifest.minecraft.modLoaders)
    ? (manifest.minecraft.modLoaders.find((item) => item && item.primary) || manifest.minecraft.modLoaders[0])
    : null;
  let loaderType = 'vanilla';
  let loaderVersion = '';
  if (loaderInfo && typeof loaderInfo.id === 'string') {
    const loaderId = loaderInfo.id;
    if (/^neoforge-/i.test(loaderId)) { loaderType = 'neoforge'; loaderVersion = loaderId.replace(/^neoforge-/i, ''); }
    else if (/^quilt(?:-loader)?-/i.test(loaderId)) { loaderType = 'quilt'; loaderVersion = loaderId.replace(/^quilt(?:-loader)?-/i, ''); }
    else if (/^forge-/i.test(loaderId)) { loaderType = 'forge'; loaderVersion = loaderId.replace(/^forge-/i, ''); }
    else if (/^fabric(?:-loader)?-/i.test(loaderId)) { loaderType = 'fabric'; loaderVersion = loaderId.replace(/^fabric(?:-loader)?-/i, ''); }
  }
  const versionList = await listVersions(false);
  if (!versionList.versions.some((entry) => entry.id === minecraftVersion)) throw new Error(`Minecraft ${minecraftVersion} отсутствует в официальном манифесте Mojang.`);
  const name = String(manifest.name || sourceName.replace(/\.(mrpack|zip)$/i, '')).slice(0, 64);
  const instance = createInstanceRecord({ name, minecraftVersion, loaderType, loaderVersion, source: 'curseforge-pack' });
  try {
    if (loaderType !== 'vanilla') {
      const installed = await installLoaderProfileInRoot(minecraftVersion, instance.rootDir, loaderType, loaderVersion);
      updateInstanceLoader(instance.id, installed);
    }
    const requiredFiles = manifest.files.filter((file) => file && file.required !== false);
    for (let index = 0; index < requiredFiles.length; index += 1) {
      const fileEntry = requiredFiles[index];
      if (!Number.isInteger(Number(fileEntry.projectID)) || !Number.isInteger(Number(fileEntry.fileID))) throw new Error('Манифест содержит некорректный ID файла CurseForge.');
      reportModProgress(`Сборка ${name}: получаем файл ${index + 1}/${requiredFiles.length}…`);
      const fileResult = await fetchCurseForgeJson(`/mods/${encodeURIComponent(fileEntry.projectID)}/files/${encodeURIComponent(fileEntry.fileID)}`);
      const fileData = fileResult.data;
      if (!fileData || !fileData.isAvailable) throw new Error(`Файл CurseForge ${fileEntry.fileID} недоступен.`);
      const url = await getCurseForgeFileDownloadUrl(fileEntry.projectID, fileEntry.fileID, fileData);
      const data = await fetchDownloadBuffer(url, 500 * 1024 * 1024, null, curseForgeHeaders());
      const sha1Hash = Array.isArray(fileData.hashes) ? fileData.hashes.find((hash) => hash && hash.algo === 1 && /^[a-f0-9]{40}$/i.test(hash.value || '')) : null;
      if (sha1Hash) verifyFileHashes(data, { sha1: sha1Hash.value });
      const modsDir = path.join(instance.rootDir, 'mods');
      fs.mkdirSync(modsDir, { recursive: true });
      const target = uniqueFilePath(modsDir, fileData.fileName || `curseforge-${fileEntry.projectID}-${fileEntry.fileID}.jar`);
      fs.writeFileSync(target, data);
    }
    const overrideFolder = String(manifest.overrides || 'overrides').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const copied = copyPackOverrides(zip, entries, instance.rootDir, `${overrideFolder}/`);
    reportModProgress(`Сборка CurseForge «${name}» установлена: ${requiredFiles.length} модов, ${copied} файлов настроек.`, 'success');
    return getInstanceRecord(instance.id);
  } catch (error) {
    try { removeInstanceRecord(instance.id); } catch { /* Preserve original error. */ }
    throw error;
  }
}

async function installModrinthContentForInstance(payload) {
  assertGameNotRunning();
  const instance = getInstanceRecord(payload && payload.instanceId);
  const kind = String(payload && payload.kind || '').toLowerCase();
  if (!['resourcepack', 'shader'].includes(kind)) throw new Error('Можно установить только ресурспак или шейдер.');
  const projectId = String(payload && payload.projectId || '').trim();
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(projectId)) throw new Error('Некорректный ID проекта Modrinth.');

  const targetFolder = kind === 'resourcepack' ? 'resourcepacks' : 'shaderpacks';
  const targetDir = path.join(instance.rootDir, targetFolder);
  fs.mkdirSync(targetDir, { recursive: true });
  const registryPath = path.join(instance.rootDir, 'content-install-registry.json');
  let registry = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    if (Array.isArray(parsed)) registry = parsed;
  } catch { /* No content registry yet. */ }
  const existing = registry.find((item) => item && item.kind === kind && String(item.projectId) === projectId
    && fs.existsSync(path.join(targetDir, path.basename(String(item.fileName || '')))));
  if (existing) {
    reportModProgress(`${kind === 'resourcepack' ? 'Ресурспак' : 'Шейдер'} уже установлен: ${existing.fileName}. Повторная загрузка пропущена.`);
    return { success: true, alreadyInstalled: true, kind, fileName: existing.fileName };
  }

  reportModProgress(`Ищем совместимую версию ${kind === 'resourcepack' ? 'ресурспака' : 'шейдера'}…`);
  const versionParams = new URLSearchParams({ game_versions: JSON.stringify([instance.minecraftVersion]) });
  if (kind === 'resourcepack') versionParams.set('loaders', JSON.stringify(['minecraft']));
  let versions = await fetchJson(`${MODRINTH_API_URL}/project/${encodeURIComponent(projectId)}/version?${versionParams.toString()}`);
  if (!Array.isArray(versions) || !versions.length) {
    const fallbackParams = new URLSearchParams({ game_versions: JSON.stringify([instance.minecraftVersion]) });
    versions = await fetchJson(`${MODRINTH_API_URL}/project/${encodeURIComponent(projectId)}/version?${fallbackParams.toString()}`);
  }
  const supported = (Array.isArray(versions) ? versions : []).filter((version) => {
    const gameVersions = Array.isArray(version.game_versions) ? version.game_versions : [];
    const loaders = Array.isArray(version.loaders) ? version.loaders : [];
    return gameVersions.includes(instance.minecraftVersion) && (kind === 'shader' || !loaders.length || loaders.includes('minecraft'));
  });
  const selected = supported.find((version) => version.version_type === 'release' && Array.isArray(version.files) && version.files.some((file) => /\.zip$/i.test(file.filename || '') && file.url))
    || supported.find((version) => Array.isArray(version.files) && version.files.some((file) => /\.zip$/i.test(file.filename || '') && file.url));
  if (!selected) throw new Error(`Для ${kind === 'resourcepack' ? 'ресурспака' : 'шейдера'} не найдена ZIP-версия под Minecraft ${instance.minecraftVersion}.`);
  const file = (selected.files || []).find((item) => item && item.primary && /\.zip$/i.test(item.filename || '') && item.url)
    || (selected.files || []).find((item) => item && /\.zip$/i.test(item.filename || '') && item.url);
  if (!file) throw new Error('Modrinth не предоставил ZIP-файл выбранного проекта.');
  if (fs.readdirSync(targetDir).some((entry) => entry.toLowerCase() === String(file.filename).toLowerCase())) {
    reportModProgress(`${file.filename} уже находится в ${targetFolder}, пропускаем.`);
    return { success: true, alreadyInstalled: true, kind, fileName: file.filename };
  }
  const buffer = await fetchDownloadBuffer(file.url, 300 * 1024 * 1024, ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']);
  verifyFileHashes(buffer, file.hashes || {});
  const destination = uniqueFilePath(targetDir, file.filename);
  fs.writeFileSync(destination, buffer);
  registry = registry.filter((item) => !(item && item.kind === kind && String(item.projectId) === projectId));
  registry.push({ kind, projectId, fileName: path.basename(destination), version: String(selected.version_number || ''), installedAt: new Date().toISOString() });
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');
  reportModProgress(`Установлено: ${path.basename(destination)} → ${targetFolder}.`, 'success');
  return { success: true, alreadyInstalled: false, kind, fileName: path.basename(destination), version: selected.version_number || '' };
}

async function installOptimizationForInstance(instanceId) {
  assertGameNotRunning();
  const instance = getInstanceRecord(instanceId);
  if (instance.loaderType !== 'fabric') throw new Error('Оптимизация Sodium + Lithium + FerriteCore доступна для Fabric. Выбери Fabric-профиль или создай его в разделе «Моды и сборки».');
  const modsDir = path.join(instance.rootDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const context = { done: new Set(), visiting: new Set(), installed: [] };
  const projects = [
    { slug: 'sodium', label: 'Sodium' },
    { slug: 'lithium', label: 'Lithium' },
    { slug: 'ferrite-core', label: 'FerriteCore' }
  ];
  for (const project of projects) {
    reportModProgress(`Проверяем ${project.label} для Minecraft ${instance.minecraftVersion}…`);
    const metadata = await fetchJson(`${MODRINTH_API_URL}/project/${encodeURIComponent(project.slug)}`);
    if (!metadata || !metadata.id) throw new Error(`Modrinth не нашёл проект ${project.label}.`);
    await installModrinthDependencyTree(metadata.id, instance, modsDir, context);
  }
  return { success: true, installed: context.installed, alreadyInstalled: context.installed.length === 0 };
}

function validateArchiveSegment(value) {
  const segment = String(value || '');
  if (!segment || segment === '.' || segment === '..' || /[\\/:*?\"<>|\x00-\x1F]/.test(segment)) {
    throw new Error('В исходной папке найдено имя файла, которое нельзя безопасно добавить в ZIP.');
  }
  return segment;
}

function addDirectoryToArchive(zip, sourceDir, archivePrefix, state = { total: 0 }) {
  if (!fs.existsSync(sourceDir)) return;
  const prefixParts = String(archivePrefix || '').replace(/\\/g, '/').split('/').filter(Boolean).map(validateArchiveSegment);
  if (!prefixParts.length) throw new Error('Не удалось определить папку внутри ZIP-архива.');
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const safeName = validateArchiveSegment(entry.name);
    const source = path.join(sourceDir, entry.name);
    const archiveName = [...prefixParts, safeName].join('/');
    if (entry.isDirectory()) {
      addDirectoryToArchive(zip, source, archiveName, state);
    } else if (entry.isFile()) {
      const stat = fs.statSync(source);
      state.total += stat.size;
      if (state.total > 2 * 1024 * 1024 * 1024) throw new Error('Экспортируемая сборка превышает лимит 2 ГБ.');
      zip.addFile(archiveName, fs.readFileSync(source));
    }
  }
}

async function exportInstanceArchive(instanceId) {
  assertGameNotRunning();
  const instance = getInstanceRecord(instanceId);
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Поделиться сборкой Neva Launcher',
    defaultPath: `${instance.name.replace(/[\\/:*?"<>|]/g, '_')}.neva.zip`,
    filters: [{ name: 'Neva modpack ZIP', extensions: ['zip'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const manifest = {
    format: 'neva-instance-pack',
    formatVersion: 1,
    name: instance.name,
    minecraftVersion: instance.minecraftVersion,
    loaderType: instance.loaderType,
    loaderVersion: instance.loaderVersion || '',
    settings: { ram: Math.min(32, Math.max(2, Number(preferences.ram) || 4)) },
    modRegistry: readModInstallRegistry(instance).filter((item) => isModFilePresent(path.join(instance.rootDir, 'mods'), item.fileName)),
    contentRegistry: (() => { try { const value = JSON.parse(fs.readFileSync(path.join(instance.rootDir, 'content-install-registry.json'), 'utf8')); return Array.isArray(value) ? value.filter((item) => item && ['resourcepack', 'shader'].includes(item.kind) && typeof item.projectId === 'string' && typeof item.fileName === 'string') : []; } catch { return []; } })(),
    createdAt: new Date().toISOString(),
    contents: ['mods', 'resourcepacks', 'shaderpacks', 'config', 'options.txt']
  };
  zip.addFile('neva-pack.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  const state = { total: 0 };
  for (const folder of ['mods', 'resourcepacks', 'shaderpacks', 'config']) {
    addDirectoryToArchive(zip, path.join(instance.rootDir, folder), `game/${folder}`, state);
  }
  const optionsPath = path.join(instance.rootDir, 'options.txt');
  if (fs.existsSync(optionsPath) && fs.statSync(optionsPath).isFile()) {
    const stat = fs.statSync(optionsPath); state.total += stat.size;
    if (state.total > 2 * 1024 * 1024 * 1024) throw new Error('Экспортируемая сборка превышает лимит 2 ГБ.');
    zip.addFile('game/options.txt', fs.readFileSync(optionsPath));
  }
  zip.writeZip(result.filePath);
  reportModProgress(`Сборка «${instance.name}» экспортирована в ${result.filePath}.`, 'success');
  return { success: true, filePath: result.filePath };
}

function uniqueImportedInstanceName(baseName) {
  const base = String(baseName || 'Импортированная сборка').trim().replace(/[\\/:*?"<>|\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').slice(0, 54) || 'Импортированная сборка';
  const existing = readInstancesRegistry();
  if (!existing.some((item) => normalizeInstanceName(item.name) === normalizeInstanceName(base))) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base.slice(0, 48)} (${index})`;
    if (!existing.some((item) => normalizeInstanceName(item.name) === normalizeInstanceName(candidate))) return candidate;
  }
  throw new Error('Не удалось подобрать свободное название для импортированной сборки.');
}

async function importNevaInstanceArchive() {
  assertGameNotRunning();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Импортировать сборку Neva Launcher',
    properties: ['openFile'],
    filters: [{ name: 'Neva modpack ZIP', extensions: ['zip'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const archivePath = result.filePaths[0];
  const stat = fs.statSync(archivePath);
  if (stat.size > 1024 * 1024 * 1024) throw new Error('Архив сборки больше 1 ГБ.');
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(fs.readFileSync(archivePath)); }
  catch (error) { throw new Error(`Не удалось открыть ZIP: ${error.message}`); }
  const entries = archiveEntries(zip);
  const manifest = readArchiveJson(zip, 'neva-pack.json');
  if (!manifest || manifest.format !== 'neva-instance-pack' || Number(manifest.formatVersion) !== 1) {
    throw new Error('Это не архив сборки Neva Launcher или его формат не поддерживается. Используй кнопку «Поделиться сборкой» в Neva Launcher.');
  }
  const minecraftVersion = validateVersionId(manifest.minecraftVersion);
  const loaderType = String(manifest.loaderType || 'vanilla').toLowerCase();
  if (!isSupportedLoader(loaderType, true)) throw new Error(`Архив содержит неподдерживаемый загрузчик ${loaderType}.`);
  const loaderVersion = String(manifest.loaderVersion || '').slice(0, 80);
  const name = uniqueImportedInstanceName(`Копия — ${manifest.name || 'Сборка друга'}`);
  const instance = createInstanceRecord({ name, minecraftVersion, loaderType, loaderVersion: '', source: 'neva-pack-import' });
  try {
    let profileId = '';
    let installedLoaderVersion = '';
    if (loaderType !== 'vanilla') {
      reportModProgress(`Устанавливаем ${loaderDisplayName(loaderType)} для импортируемой сборки…`);
      const installed = await installLoaderProfileInRoot(minecraftVersion, instance.rootDir, loaderType, loaderVersion);
      profileId = installed.profileId;
      installedLoaderVersion = installed.loaderVersion;
    }
    const allowedFolders = new Set(['mods', 'resourcepacks', 'shaderpacks', 'config']);
    let copied = 0;
    for (const entry of entries) {
      if (entry.isDirectory || !entry.entryName.startsWith('game/')) continue;
      const relative = entry.entryName.slice('game/'.length);
      if (!relative) continue;
      const firstSegment = relative.split('/')[0];
      if (relative !== 'options.txt' && !allowedFolders.has(firstSegment)) continue;
      const destination = safePackPath(instance.rootDir, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, entry.getData());
      copied += 1;
    }
    const registry = readInstancesRegistry();
    const index = registry.findIndex((item) => item.id === instance.id);
    if (index >= 0) {
      registry[index].profileId = profileId;
      registry[index].loaderVersion = installedLoaderVersion || loaderVersion;
      writeInstancesRegistry(registry);
    }
    const importedModRegistry = (Array.isArray(manifest.modRegistry) ? manifest.modRegistry : []).filter((item) => {
      if (!item || !['modrinth', 'curseforge'].includes(item.provider) || !/^[A-Za-z0-9_-]{1,80}$/.test(String(item.projectId || ''))) return false;
      const fileName = path.basename(String(item.fileName || ''));
      return Boolean(fileName && fs.existsSync(path.join(instance.rootDir, 'mods', fileName)));
    }).map((item) => ({ provider: item.provider, projectId: String(item.projectId), fileName: path.basename(String(item.fileName)), version: String(item.version || '').slice(0, 80), installedAt: String(item.installedAt || '') }));
    if (importedModRegistry.length) fs.writeFileSync(modRegistryPath(instance), JSON.stringify(importedModRegistry, null, 2), 'utf8');
    const importedContentRegistry = (Array.isArray(manifest.contentRegistry) ? manifest.contentRegistry : []).filter((item) => {
      if (!item || !['resourcepack', 'shader'].includes(item.kind) || !/^[A-Za-z0-9_-]{1,80}$/.test(String(item.projectId || ''))) return false;
      const fileName = path.basename(String(item.fileName || ''));
      const folder = item.kind === 'resourcepack' ? 'resourcepacks' : 'shaderpacks';
      return Boolean(fileName && fs.existsSync(path.join(instance.rootDir, folder, fileName)));
    }).map((item) => ({ kind: item.kind, projectId: String(item.projectId), fileName: path.basename(String(item.fileName)), version: String(item.version || '').slice(0, 80), installedAt: String(item.installedAt || '') }));
    if (importedContentRegistry.length) fs.writeFileSync(path.join(instance.rootDir, 'content-install-registry.json'), JSON.stringify(importedContentRegistry, null, 2), 'utf8');
    const ram = Number(manifest.settings && manifest.settings.ram);
    fs.writeFileSync(path.join(instance.rootDir, 'neva-profile-settings.json'), JSON.stringify({ ram: Number.isFinite(ram) ? Math.min(32, Math.max(2, ram)) : 4 }, null, 2), 'utf8');
    const finalInstance = getInstanceRecord(instance.id);
    reportModProgress(`Сборка «${finalInstance.name}» импортирована: ${copied} файлов.`, 'success');
    return { success: true, instance: finalInstance, instances: listInstances() };
  } catch (error) {
    try { removeInstanceRecord(instance.id); } catch { /* Preserve original import failure. */ }
    throw error;
  }
}

function getWorldWorkspaceRoot(instanceId = '') {
  if (!instanceId) return gameRootDir();
  return getInstanceRecord(instanceId).rootDir;
}

function listWorldsAndScreenshots(instanceId = '') {
  const rootDir = getWorldWorkspaceRoot(instanceId);
  const savesDir = path.join(rootDir, 'saves');
  const screenshotsDir = path.join(rootDir, 'screenshots');
  fs.mkdirSync(savesDir, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const worlds = fs.readdirSync(savesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => {
    const fullPath = path.join(savesDir, entry.name);
    let modifiedAt = 0;
    try { modifiedAt = fs.statSync(path.join(fullPath, 'level.dat')).mtimeMs; } catch { try { modifiedAt = fs.statSync(fullPath).mtimeMs; } catch { /* Unknown timestamp. */ } }
    return { name: entry.name, modifiedAt };
  }).sort((a, b) => b.modifiedAt - a.modifiedAt);

  const imageEntries = fs.readdirSync(screenshotsDir, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
    .map((entry) => ({ entry, fullPath: path.join(screenshotsDir, entry.name) }))
    .sort((a, b) => fs.statSync(b.fullPath).mtimeMs - fs.statSync(a.fullPath).mtimeMs).slice(0, 30);
  let previewBytes = 0;
  const screenshots = imageEntries.map(({ entry, fullPath }) => {
    const fileStat = fs.statSync(fullPath);
    const extension = path.extname(entry.name).toLowerCase();
    const mime = extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg' : extension === '.webp' ? 'image/webp' : 'image/png';
    const previewAvailable = fileStat.size <= 8 * 1024 * 1024 && previewBytes + fileStat.size <= 48 * 1024 * 1024;
    if (previewAvailable) previewBytes += fileStat.size;
    return {
      fileName: entry.name,
      modifiedAt: fileStat.mtime.toISOString(),
      size: fileStat.size,
      previewAvailable,
      dataUrl: previewAvailable ? `data:${mime};base64,${fs.readFileSync(fullPath).toString('base64')}` : ''
    };
  });
  return { worlds, screenshots, instanceId: String(instanceId || '') };
}

async function backupWorldArchive(payload) {
  assertGameNotRunning();
  const instanceId = String(payload && payload.instanceId || '');
  const worldName = String(payload && payload.worldName || '').trim();
  if (!worldName || worldName.includes('..') || /[\\/]/.test(worldName)) throw new Error('Некорректное название мира.');
  const rootDir = getWorldWorkspaceRoot(instanceId);
  const savesDir = path.resolve(rootDir, 'saves');
  const worldDir = path.resolve(savesDir, worldName);
  if (!worldDir.startsWith(`${savesDir}${path.sep}`) || !fs.existsSync(worldDir) || !fs.statSync(worldDir).isDirectory()) throw new Error('Папка выбранного мира не найдена.');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Создать резервную копию мира',
    defaultPath: `${worldName.replace(/[\\/:*?"<>|]/g, '_')}-backup.zip`,
    filters: [{ name: 'ZIP-архив мира', extensions: ['zip'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  addDirectoryToArchive(zip, worldDir, worldName, { total: 0 });
  zip.writeZip(result.filePath);
  reportModProgress(`Создана резервная копия мира ${worldName}.`, 'success');
  return { success: true, filePath: result.filePath };
}

const serverStatusCache = new Map();
async function getFavoriteServerStatus(address) {
  const endpoint = parseServerEndpoint(address);
  const key = endpoint.address.toLowerCase();
  const cached = serverStatusCache.get(key);
  if (cached && Date.now() - cached.checkedAt < 60_000) return cached.value;
  let value;
  try {
    const result = await fetchJson(`https://api.mcsrvstat.us/3/${encodeURIComponent(endpoint.address)}`, 12000, { 'User-Agent': 'NevaLauncher/Beta-1.0 (desktop launcher; server status check)' });
    value = {
      address: endpoint.address,
      online: Boolean(result && result.online),
      playersOnline: Number(result && result.players && result.players.online || 0),
      playersMax: Number(result && result.players && result.players.max || 0),
      version: String(result && result.version || ''),
      motd: Array.isArray(result && result.motd && result.motd.clean) ? result.motd.clean.join(' ').slice(0, 180) : '',
      checkedAt: new Date().toISOString()
    };
  } catch (error) {
    value = { address: endpoint.address, online: false, error: error.message, playersOnline: 0, playersMax: 0, version: '', motd: '', checkedAt: new Date().toISOString() };
  }
  serverStatusCache.set(key, { value, checkedAt: Date.now() });
  return value;
}

async function installModpackFromFile() {
  assertGameNotRunning();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Импортировать сборку Minecraft',
    properties: ['openFile'],
    filters: [{ name: 'Minecraft modpack', extensions: ['mrpack', 'zip'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const filePath = result.filePaths[0];
  const stats = fs.statSync(filePath);
  if (stats.size > 500 * 1024 * 1024) throw new Error('Архив сборки больше 500 МБ.');
  const buffer = fs.readFileSync(filePath);
  const filename = path.basename(filePath);
  const instance = /\.mrpack$/i.test(filename)
    ? await installMrpackBuffer(buffer, filename)
    : await installCurseForgePackBuffer(buffer, filename);
  return { success: true, instance, instances: listInstances() };
}

async function installPackFromCatalog(payload) {
  assertGameNotRunning();
  const provider = payload && payload.provider === 'curseforge' ? 'curseforge' : 'modrinth';
  const projectId = String(payload && payload.projectId || '').trim();
  if (!projectId) throw new Error('Не выбрана сборка для установки.');
  const minecraftVersion = validateVersionId(payload && payload.minecraftVersion);
  const loader = isSupportedLoader(payload && payload.loader) ? String(payload.loader).toLowerCase() : '';
  if (provider === 'modrinth') {
    const versionParams = new URLSearchParams({ game_versions: JSON.stringify([minecraftVersion]) });
    if (loader) versionParams.set('loaders', JSON.stringify([loader]));
    const versions = await fetchJson(`${MODRINTH_API_URL}/project/${encodeURIComponent(projectId)}/version?${versionParams.toString()}`);
    if (!Array.isArray(versions) || !versions.length) throw new Error(`У этой сборки нет версий для Minecraft ${minecraftVersion}${loader ? ` и ${loader}` : ''}.`);
    const release = versions.find((item) => item.version_type === 'release' && Array.isArray(item.files) && item.files.some((file) => /\.mrpack$/i.test(file.filename || '')))
      || versions.find((item) => Array.isArray(item.files) && item.files.some((file) => /\.mrpack$/i.test(file.filename || '')));
    if (!release) throw new Error('Modrinth не предоставил файл .mrpack для этой сборки.');
    const file = release.files.find((item) => item.primary && /\.mrpack$/i.test(item.filename || '')) || release.files.find((item) => /\.mrpack$/i.test(item.filename || ''));
    const buffer = await fetchDownloadBuffer(file.url, 500 * 1024 * 1024, ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']);
    const instance = await installMrpackBuffer(buffer, file.filename || release.name || projectId);
    return { success: true, instance, instances: listInstances() };
  }
  const params = new URLSearchParams({ pageSize: '50', index: '0' });
  params.set('gameVersion', minecraftVersion);
  if (loader) params.set('modLoaderType', String(curseForgeLoaderType(loader)));
  const result = await fetchCurseForgeJson(`/mods/${encodeURIComponent(projectId)}/files?${params.toString()}`);
  const files = Array.isArray(result.data) ? result.data : [];
  const fileData = files.find((file) => file && file.isAvailable && file.fileName && /\.zip$/i.test(file.fileName))
    || files.find((file) => file && file.isAvailable && file.fileName && /\.mrpack$/i.test(file.fileName));
  if (!fileData) throw new Error('На CurseForge не найдена доступная ZIP-сборка для выбранного проекта.');
  const url = await getCurseForgeFileDownloadUrl(projectId, fileData.id, fileData);
  const buffer = await fetchDownloadBuffer(url, 500 * 1024 * 1024, null, curseForgeHeaders());
  const instance = /\.mrpack$/i.test(fileData.fileName)
    ? await installMrpackBuffer(buffer, fileData.fileName)
    : await installCurseForgePackBuffer(buffer, fileData.fileName);
  return { success: true, instance, instances: listInstances() };
}

async function launchInstance(instanceId) {
  const instance = getInstanceRecord(instanceId);
  if (instance.loaderType !== 'vanilla' && !instance.profileId) throw new Error('У этого профиля ещё не установлен загрузчик.');
  return launchMinecraft({
    instanceId: instance.id,
    accountId: preferences.selectedAccountId,
    ram: preferences.ram,
    javaPath: preferences.javaPath
  });
}


async function launchMinecraft(payload) {
  assertNoInstallOperations();
  return runExclusiveOperation('game-launch', () => launchMinecraftInternal(payload));
}

async function launchMinecraftInternal(payload) {
  if (launchInProgress || activeGameProcess) {
    throw new Error('Игра уже запущена или выполняется подготовка к запуску.');
  }

  const selectedAccount = getStoredAccount(payload.accountId || preferences.selectedAccountId);
  if (!selectedAccount) throw new Error('Нет выбранного аккаунта. Нажми на блок аккаунта и добавь профиль.');
  const nickname = validateNickname(selectedAccount.username);
  const selectedInstance = payload.instanceId ? getInstanceRecord(payload.instanceId) : null;
  const versionId = validateVersionId(selectedInstance ? selectedInstance.minecraftVersion : payload.versionId);
  const versionType = String(selectedInstance ? 'release' : (payload.versionType || 'release'));
  const launchRoot = selectedInstance ? selectedInstance.rootDir : gameRootDir();
  const customProfileId = selectedInstance && selectedInstance.loaderType !== 'vanilla' ? path.basename(selectedInstance.profileId || '') : '';
  if (selectedInstance && selectedInstance.loaderType !== 'vanilla') {
    const profileJson = path.join(launchRoot, 'versions', customProfileId, `${customProfileId}.json`);
    if (!customProfileId || !fs.existsSync(profileJson)) throw new Error(`Профиль ${loaderDisplayName(selectedInstance.loaderType)} повреждён или отсутствует. Переустанови загрузчик для этой сборки.`);
  }
  const allowedTypes = new Set(['release', 'snapshot', 'old_alpha', 'old_beta']);
  if (!allowedTypes.has(versionType)) {
    throw new Error('Неизвестный тип версии Minecraft.');
  }

  const memoryGb = Math.min(32, Math.max(2, Number(payload.ram) || preferences.ram || 4));
  const requiredJavaMajor = requiredJavaMajorForVersion(versionId);
  let javaPath = String(payload.javaPath || preferences.javaPath || '').trim();
  const javaInfo = await detectJava(javaPath, versionId);
  if (!javaInfo) {
    throw new Error(`Для Minecraft ${versionId} нужна Java ${requiredJavaMajor}. Лаунчер не нашёл установленную Java ${requiredJavaMajor}. Установи её и нажми «Найти автоматически».`);
  }
  javaPath = javaInfo.path;
  if (javaInfo.major !== requiredJavaMajor) {
    throw new Error(`Minecraft ${versionId} требует Java ${requiredJavaMajor}. Сейчас найдена Java ${javaInfo.major}.`);
  }
  preferences.javaPath = javaPath;
  savePreferences();

  const versionList = await listVersions(false);
  const selectedVersion = versionList.versions.find((item) => item.id === versionId);
  if (!selectedVersion) {
    throw new Error('Этой версии нет в актуальном списке Mojang. Обновите список версий.');
  }

  recentLogEntries = [];
  gameStopRequested = false;
  launchInProgress = true;
  sendToRenderer('launcher:state', { state: 'preparing', text: 'Подготовка Minecraft…' });
  sendLaunchLog('info', `Подготовка ${versionId} для игрока ${nickname}.`);
  sendLaunchLog('info', `Java: ${javaPath}`);
  sendLaunchLog('info', `Выделено оперативной памяти: ${memoryGb} ГБ.`);

  try {
    const { Client } = require('minecraft-launcher-core');
    const launcher = new Client();
    activeLauncher = launcher;

    launcher.on('debug', (message) => sendLaunchLog('debug', sanitizeLogValue(message)));
    launcher.on('data', (message) => sendLaunchLog('game', sanitizeLogValue(message)));
    launcher.on('download', (message) => sendLaunchLog('info', `Загружено: ${sanitizeLogValue(message)}`));
    launcher.on('progress', (progress) => {
      sendToRenderer('launcher:progress', {
        kind: 'progress',
        value: progress && typeof progress === 'object' ? progress : { message: sanitizeLogValue(progress) }
      });
    });
    launcher.on('download-status', (status) => {
      sendToRenderer('launcher:progress', {
        kind: 'download',
        value: status && typeof status === 'object' ? status : { message: sanitizeLogValue(status) }
      });
    });
    let gameCloseHandled = false;
    const finalizeGameClose = (code, signal = null) => {
      if (gameCloseHandled) return;
      gameCloseHandled = true;
      const userStopped = gameStopRequested;
      gameStopRequested = false;
      sendLaunchLog(code === 0 || userStopped ? 'success' : 'warn', `Minecraft завершил работу. Код выхода: ${code}${signal ? `, сигнал: ${signal}` : ''}.`);
      activeGameProcess = null;
      activeLauncher = null;
      launchInProgress = false;
      sendToRenderer('launcher:state', { state: 'idle', text: 'Готов к запуску' });
      const crashed = !userStopped && code !== 0;
      const logSnapshot = recentLogEntries.slice(-55).map((entry) => ({ ...entry }));
      sendToRenderer('launcher:game-closed', {
        code,
        signal,
        userStopped,
        crashed,
        reason: crashed ? inferCrashReason(code, signal) : '',
        logs: logSnapshot
      });
    };
    launcher.on('close', (code) => finalizeGameClose(code, null));

    const useSkinLoader = Boolean(
      !selectedInstance
      && preferences.skinLoaderEnabled
      && preferences.skinLoaderVersion === versionId
      && preferences.skinLoaderProfileId
    );
    if (useSkinLoader) {
      const fabricProfileId = path.basename(preferences.skinLoaderProfileId);
      const fabricJsonPath = path.join(gameRootDir(), 'versions', fabricProfileId, `${fabricProfileId}.json`);
      const modFileName = path.basename(preferences.skinLoaderModFile || '');
      const modJarPath = path.join(gameRootDir(), 'mods', modFileName);
      if (!fs.existsSync(fabricJsonPath)) {
        throw new Error(`Fabric-профиль для ${versionId} не найден. Открой «Профиль» и повтори установку поддержки скинов.`);
      }
      if (!modFileName || !fs.existsSync(modJarPath)) {
        throw new Error(`Файл CustomSkinLoader для ${versionId} не найден. Повтори установку поддержки скинов в разделе «Профиль».`);
      }
      if (preferences.skinPath && fs.existsSync(preferences.skinPath)) {
        syncLocalSkinForNickname(nickname);
        savePreferences();
      }
      sendLaunchLog('info', `Используется Fabric + CustomSkinLoader для Minecraft ${versionId}.`);
    }

    const offlineUuid = getOfflineUuid(nickname);
    sendLaunchLog('info', `Аккаунт: ${nickname} · ${accountTypeLabel(selectedAccount.type)}.`);
    const authorization = await getAccountAuthorization(selectedAccount);
    const customJvmArgs = [];
    if (selectedAccount.type === 'elyby') {
      const injectorPath = await ensureAuthlibInjector();
      // MCLC passes customArgs directly to child_process.spawn as argv entries.
      // Keep the complete -javaagent value in ONE argument; spawn handles paths with spaces,
      // and literal quote characters would become part of the JVM argument.
      customJvmArgs.push(`-javaagent:${injectorPath}=ely.by`);
      sendLaunchLog('success', 'Authlib-injector Ely.by подготовлен.');
    }
    const launchOptions = {
      authorization,
      root: launchRoot,
      version: {
        number: versionId,
        type: versionType,
        ...(customProfileId ? { custom: customProfileId } : {}),
        ...(useSkinLoader ? { custom: path.basename(preferences.skinLoaderProfileId) } : {})
      },
      memory: {
        max: `${memoryGb}G`,
        min: '1G'
      },
      javaPath,
      timeout: 120000,
      ...(customJvmArgs.length ? { customArgs: customJvmArgs } : {}),
      ...(() => {
        const serverArgs = getOptionalServerLaunchArgs(payload.server);
        return serverArgs.length ? { customLaunchArgs: serverArgs } : {};
      })()
    };

    let downloadProxy = null;
    let child = null;
    try {
      downloadProxy = await startMinecraftDownloadProxy();
      sendLaunchLog('info', 'Подготовлен резервный маршрут загрузки Mojang → BMCLAPI.');
      launchOptions.overrides = {
        url: {
          meta: `${downloadProxy.baseUrl}/meta`,
          resource: `${downloadProxy.baseUrl}/assets`,
          mavenForge: `${downloadProxy.baseUrl}/forge/`,
          defaultRepoForge: `${downloadProxy.baseUrl}/maven/`,
          fallbackMaven: `${downloadProxy.baseUrl}/maven/`
        },
        maxSockets: 2
      };
      child = await launcher.launch(launchOptions);
    } finally {
      if (downloadProxy) await downloadProxy.close();
    }
    if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function') {
      throw new Error('minecraft-launcher-core не смог создать процесс игры. Открой консоль запуска выше: там указана причина (загрузка файлов, Java или несовместимая версия).');
    }

    activeGameProcess = child;
    launchInProgress = false;

    if (typeof child.on === 'function') {
      child.on('error', (error) => {
        sendLaunchLog('error', `Ошибка процесса Minecraft: ${error.message}`);
      });
      child.on('exit', (code, signal) => finalizeGameClose(code, signal));
    }

    sendToRenderer('launcher:state', { state: 'running', text: 'Minecraft запущен' });
    sendLaunchLog('success', `Процесс Minecraft запущен. Аккаунт: ${nickname} · ${accountTypeLabel(selectedAccount.type)}.`);
    if (preferences.minimizeOnLaunch && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) mainWindow.minimize(); }, 650);
    }
    return { success: true, uuid: selectedAccount.uuid || offlineUuid, javaPath, versionId, accountType: selectedAccount.type };
  } catch (error) {
    launchInProgress = false;
    activeLauncher = null;
    activeGameProcess = null;
    sendToRenderer('launcher:state', { state: 'idle', text: 'Готов к запуску' });
    sendLaunchLog('error', error.message || 'Неизвестная ошибка запуска.');
    throw new Error(error.message || 'Не удалось запустить Minecraft.');
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:get-initial-data', async () => {
    ensureDirectories();
    loadPreferences();
    const totalMemoryGb = Math.max(2, Math.floor(os.totalmem() / (1024 ** 3)));
    const javaInfo = await detectJava(preferences.javaPath);
    if (javaInfo && (!preferences.javaPath || !fs.existsSync(preferences.javaPath))) {
      preferences.javaPath = javaInfo.path;
      savePreferences();
    }

    return {
      preferences: getPublicPreferences(),
      accounts: preferences.accounts.map(publicAccount),
      totalMemoryGb,
      platform: process.platform,
      java: javaInfo,
      gameRoot: gameRootDir(),
      skin: getSkinPreviewData(),
      skinLoader: { enabled: preferences.skinLoaderEnabled, version: preferences.skinLoaderVersion, profileId: preferences.skinLoaderProfileId, modFile: preferences.skinLoaderModFile }
    };
  });

  ipcMain.handle('versions:get', async (_event, forceRefresh) => {
    return listVersions(Boolean(forceRefresh));
  });

  ipcMain.handle('settings:save', async (_event, nextPreferences) => {
    const activeAccount = getStoredAccount();
    const nickname = activeAccount ? activeAccount.username : String(nextPreferences.nickname || 'Player').trim();
    if (nickname && !/^[A-Za-z0-9_]{3,16}$/.test(nickname)) {
      throw new Error('Ник должен содержать 3–16 символов: A–Z, 0–9 и _.');
    }

    preferences = {
      ...preferences,
      nickname: nickname || 'Player',
      ram: Math.min(32, Math.max(2, Number(nextPreferences.ram) || 4)),
      javaPath: typeof nextPreferences.javaPath === 'string' ? nextPreferences.javaPath : preferences.javaPath,
      skinModel: nextPreferences.skinModel === 'slim' ? 'slim' : (nextPreferences.skinModel === 'classic' ? 'classic' : preferences.skinModel),
      curseforgeApiKey: typeof nextPreferences.curseforgeApiKey === 'string' ? nextPreferences.curseforgeApiKey.trim().slice(0, 256) : preferences.curseforgeApiKey,
      favoriteServers: Array.isArray(nextPreferences.favoriteServers) ? normalizeFavoriteServers(nextPreferences.favoriteServers) : preferences.favoriteServers,
      minimizeOnLaunch: typeof nextPreferences.minimizeOnLaunch === 'boolean' ? nextPreferences.minimizeOnLaunch : preferences.minimizeOnLaunch,
      lastSelectedVersionId: typeof nextPreferences.lastSelectedVersionId === 'string' ? nextPreferences.lastSelectedVersionId.slice(0, 40) : preferences.lastSelectedVersionId,
      lastSelectedInstanceId: typeof nextPreferences.lastSelectedInstanceId === 'string' ? nextPreferences.lastSelectedInstanceId.slice(0, 120) : preferences.lastSelectedInstanceId
    };
    if (preferences.skinPath && fs.existsSync(preferences.skinPath)) {
      syncLocalSkinForNickname(preferences.nickname);
    }
    savePreferences();
    return { success: true, preferences: getPublicPreferences(), skin: getSkinPreviewData() };
  });

  ipcMain.handle('accounts:add-offline', async (_event, payload) => {
    const username = validateNickname(payload && payload.username);
    const account = {
      id: crypto.randomUUID(), username, type: 'offline', uuid: getOfflineUuid(username),
      clientToken: crypto.randomUUID(), accessToken: '', refreshToken: '', avatarDataUrl: '', skinUrl: ''
    };
    preferences.accounts.push(account);
    persistAccountSelection(account);
    return { account: publicAccount(account), preferences: getPublicPreferences() };
  });

  ipcMain.handle('accounts:add-ely', async (_event, payload) => addElyAccount(payload || {}));
  ipcMain.handle('accounts:add-microsoft', async () => addMicrosoftAccount());
  ipcMain.handle('accounts:select', async (_event, accountId) => selectStoredAccount(accountId));
  ipcMain.handle('accounts:remove', async (_event, accountId) => removeStoredAccount(accountId));

  ipcMain.handle('skin:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите PNG-скин Minecraft',
      properties: ['openFile'],
      filters: [{ name: 'Minecraft skin (PNG)', extensions: ['png'] }]
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const sourcePath = result.filePaths[0];
    const stats = fs.statSync(sourcePath);
    if (stats.size > 5 * 1024 * 1024) throw new Error('Файл скина слишком большой. Максимальный размер — 5 МБ.');
    const bytes = fs.readFileSync(sourcePath);
    const dimensions = inspectSkinPng(bytes);
    const skinFolder = path.join(appDataDir(), 'skins');
    fs.mkdirSync(skinFolder, { recursive: true });
    const destination = path.join(skinFolder, 'custom-skin.png');
    fs.copyFileSync(sourcePath, destination);
    preferences.skinPath = destination;
    preferences.skinFileName = path.basename(sourcePath).slice(0, 120);
    if (preferences.skinLoaderEnabled) syncLocalSkinForNickname(preferences.nickname);
    savePreferences();
    sendLaunchLog('success', `Скин сохранён: ${dimensions.width}×${dimensions.height}.`);
    return getSkinPreviewData();
  });

  ipcMain.handle('skin:reset', async () => {
    if (preferences.skinPath && fs.existsSync(preferences.skinPath)) {
      try { fs.unlinkSync(preferences.skinPath); } catch { /* The preview can still be reset if Windows temporarily locks the file. */ }
    }
    if (preferences.skinInstalledPath) {
      const localSkinRoot = `${path.resolve(path.join(gameRootDir(), 'CustomSkinLoader', 'LocalSkin', 'skins'))}${path.sep}`;
      const oldPath = path.resolve(preferences.skinInstalledPath);
      if (oldPath.startsWith(localSkinRoot) && fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch { /* The mod may have the texture open. */ }
      }
    }
    preferences.skinPath = '';
    preferences.skinFileName = '';
    preferences.skinInstalledPath = '';
    savePreferences();
    return { success: true, skin: null };
  });

  ipcMain.handle('skin:install-support', async (_event, payload) => {
    const versionId = String(payload && payload.versionId || 'unknown');
    return runExclusiveMutation(`skin-support:${versionId}`, () => installCustomSkinLoader(payload || {}));
  });

  ipcMain.handle('java:detect', async (_event, versionId) => detectJava(preferences.javaPath, String(versionId || '')));

  ipcMain.handle('app:copy-text', async (_event, value) => {
    clipboard.writeText(String(value || '').slice(0, 250000));
    return { success: true };
  });

  ipcMain.handle('java:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите Java',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: 'Java', extensions: ['exe'] }, { name: 'Все файлы', extensions: ['*'] }]
        : [{ name: 'Java', extensions: ['*'] }]
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const selected = result.filePaths[0];
    const javaInfo = await runJavaVersion(selected);
    if (!javaInfo) {
      throw new Error('Выбранный файл не удалось запустить как Java. Укажите файл java.exe (или java на macOS/Linux).');
    }

    preferences.javaPath = selected;
    savePreferences();
    return javaInfo;
  });

  ipcMain.handle('mods:search', async (_event, payload) => searchModCatalog(payload || {}));
  ipcMain.handle('mods:install', async (_event, payload) => {
    const instanceId = String(payload && payload.instanceId || 'unknown');
    return runExclusiveMutation(`instance-mods:${instanceId}`, () => installModForInstance(payload || {}));
  });
  ipcMain.handle('content:install', async (_event, payload) => {
    const instanceId = String(payload && payload.instanceId || 'unknown');
    const kind = String(payload && payload.kind || 'content');
    return runExclusiveMutation(`instance-content:${instanceId}:${kind}`, () => installModrinthContentForInstance(payload || {}));
  });
  ipcMain.handle('mods:optimize', async (_event, payload) => {
    const instanceId = String(payload && payload.instanceId || 'unknown');
    return runExclusiveMutation(`instance-optimize:${instanceId}`, () => installOptimizationForInstance(instanceId));
  });
  ipcMain.handle('mods:list', async (_event, payload) => listManagedMods(payload && payload.instanceId));
  ipcMain.handle('mods:toggle', async (_event, payload) => {
    const instanceId = String(payload && payload.instanceId || 'unknown');
    return runExclusiveMutation(`instance-mods:${instanceId}`, async () => toggleManagedMod(payload || {}));
  });
  ipcMain.handle('mods:remove', async (_event, payload) => {
    const instanceId = String(payload && payload.instanceId || 'unknown');
    return runExclusiveMutation(`instance-mods:${instanceId}`, async () => removeManagedMod(payload || {}));
  });
  ipcMain.handle('loaders:install', async (_event, payload) => {
    const nameKey = normalizeInstanceName(payload && payload.name) || `${payload && payload.minecraftVersion || ''}:${payload && payload.loaderType || ''}`;
    return runExclusiveMutation(`loader-install:${nameKey}`, () => installLoaderInstance(payload || {}));
  });
  ipcMain.handle('instances:list', async () => listInstances());
  ipcMain.handle('instances:remove', async (_event, payload) => runExclusiveMutation(`instance-remove:${String(payload && payload.instanceId || 'unknown')}`, () => { assertGameNotRunning(); return removeInstanceRecord(payload && payload.instanceId); }));
  ipcMain.handle('instances:launch', async (_event, payload) => launchInstance(payload && payload.instanceId));
  ipcMain.handle('packs:import', async () => runExclusiveMutation('packs:import', () => installModpackFromFile()));
  ipcMain.handle('packs:export-instance', async (_event, payload) => runExclusiveMutation(`packs:export:${String(payload && payload.instanceId || 'unknown')}`, () => exportInstanceArchive(payload && payload.instanceId)));
  ipcMain.handle('packs:import-neva', async () => runExclusiveMutation('packs:import-neva', () => importNevaInstanceArchive()));
  ipcMain.handle('packs:install', async (_event, payload) => {
    const key = `${String(payload && payload.provider || 'modrinth')}:${String(payload && payload.projectId || 'unknown')}`;
    return runExclusiveMutation(`packs:install:${key}`, () => installPackFromCatalog(payload || {}));
  });

  ipcMain.handle('worlds:list', async (_event, payload) => listWorldsAndScreenshots(payload && payload.instanceId));
  ipcMain.handle('worlds:backup', async (_event, payload) => runExclusiveMutation(`world-backup:${String(payload && payload.worldName || 'unknown')}`, () => backupWorldArchive(payload || {})));
  ipcMain.handle('servers:status', async (_event, payload) => getFavoriteServerStatus(String(payload && payload.address || '')));

  ipcMain.handle('game:launch', async (_event, payload) => launchMinecraft(payload || {}));

  ipcMain.handle('game:stop', async () => {
    if (activeGameProcess && typeof activeGameProcess.kill === 'function') {
      try {
        gameStopRequested = true;
        activeGameProcess.kill();
        sendLaunchLog('warn', 'Отправлена команда завершения Minecraft.');
        return { success: true };
      } catch (error) {
        throw new Error(`Не удалось завершить игру: ${error.message}`);
      }
    }

    if (activeLauncher && launchInProgress) {
      sendLaunchLog('warn', 'Процесс игры ещё не был передан лаунчеру. Дождитесь окончания подготовки.');
      return { success: false, message: 'Игра ещё подготавливается.' };
    }
    return { success: false, message: 'Активный процесс игры не найден.' };
  });

  ipcMain.on('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.on('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });

  ipcMain.on('window:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
}

app.whenReady().then(() => {
  ensureDirectories();
  loadPreferences();
  registerIpcHandlers();
  makeWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) makeWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

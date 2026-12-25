'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

const state = {
  preferences: { nickname: 'Player', ram: 4, javaPath: '', skinPath: '', skinModel: 'classic', skinLoaderEnabled: false, skinLoaderVersion: '', skinLoaderProfileId: '', lastSelectedVersionId: '', lastSelectedInstanceId: '', accounts: [], selectedAccountId: '' },
  accounts: [],
  selectedAccountId: '',
  accountMode: 'offline',
  accountBusy: false,
  skin: null,
  skinRenderToken: 0,
  totalMemoryGb: 8,
  java: null,
  versions: [],
  selectedVersionId: '',
  filter: 'release',
  search: '',
  visibleCount: 60,
  currentPage: 'play',
  launching: false,
  gameRunning: false,
  instances: [],
  selectedInstanceId: '',
  modsSearchResults: [],
  packsSearchResults: [],
  modsBusy: false,
  modsSearchBusy: false,
  packsSearchBusy: false,
  catalogKind: 'mod',
  favoriteServerStatuses: {},
  selectedWorldInstanceId: null,
  worldsData: { worlds: [], screenshots: [] },
  lastCrashText: '',
  modsBusySnapshots: []
};

const api = window.launcherAPI;

async function persistLauncherSelections() {
  if (!api || !state.preferences) return;
  state.preferences.lastSelectedVersionId = state.selectedVersionId || '';
  state.preferences.lastSelectedInstanceId = state.selectedInstanceId || '';
  try {
    const result = await api.saveSettings({ ...state.preferences });
    if (result && result.preferences) state.preferences = result.preferences;
  } catch (error) {
    addLog(`Не удалось сохранить выбранную версию/профиль: ${error.message}`, 'warn');
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function selectedAccount() {
  return state.accounts.find((account) => account.id === state.selectedAccountId) || null;
}

function accountTypeText(type) {
  return type === 'elyby' ? 'Ely.by' : type === 'microsoft' ? 'Лицензия' : 'Офлайн';
}

function accountTypeClass(type) {
  return type === 'elyby' ? 'elyby' : type === 'microsoft' ? 'microsoft' : 'offline';
}

function updateAccountIdentity() {
  const account = selectedAccount();
  const username = account ? account.username : 'Нет аккаунта';
  const typeText = account ? accountTypeText(account.type) : 'Выбери способ входа';
  const avatar = account && account.avatarDataUrl ? account.avatarDataUrl : 'assets/steve.png';
  const setText = (selector, value) => { const element = $(selector); if (element) element.textContent = value; };
  const setValue = (selector, value) => { const element = $(selector); if (element) element.value = value; };
  const setAvatar = (selector) => {
    const image = $(selector);
    if (!image) return;
    image.onerror = () => { image.onerror = null; image.src = 'assets/steve.png'; };
    image.src = avatar;
  };
  setText('#sidebarNickname', username);
  setText('#sidebarAccountType', account ? typeText : 'Добавить аккаунт');
  setText('#accountMainName', username);
  const typeBadge = $('#accountMainType');
  if (typeBadge) {
    typeBadge.textContent = typeText;
    typeBadge.className = `account-type-badge ${accountTypeClass(account && account.type)}`;
  }
  setAvatar('#accountMainAvatar');
  setAvatar('#sidebarAccountAvatar');
  setValue('#nicknameInput', username);
  setValue('#settingsNicknameInput', account ? account.username : (state.preferences.nickname || 'Player'));
  setText('#profileNickname', username);
  setValue('#profileNicknameInput', account ? account.username : (state.preferences.nickname || 'Player'));
  setText('#profileIdentityAvatar', username.charAt(0).toUpperCase() || 'P');
}

function renderAccountManager() {
  const host = $('#accountList');
  host.replaceChildren();
  if (!state.accounts.length) {
    const empty = document.createElement('div');
    empty.className = 'account-empty-state';
    empty.innerHTML = '<span class="account-empty-icon">✦</span><strong>Нет добавленных аккаунтов</strong><small>Добавь автономный профиль или войди через Ely.by / Microsoft.</small>';
    host.appendChild(empty);
  } else {
    for (const account of state.accounts) {
      const card = document.createElement('article');
      card.className = `account-card${account.id === state.selectedAccountId ? ' selected' : ''}`;
      card.dataset.accountId = account.id;
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'account-card-select';
      select.dataset.selectAccount = account.id;
      select.innerHTML = `
        <span class="account-card-copy"><strong>${escapeHtml(account.username)}</strong><small class="account-type-badge ${accountTypeClass(account.type)}">${accountTypeText(account.type)}</small></span>
        <span class="account-card-state">${account.id === state.selectedAccountId ? 'ВЫБРАН' : 'ВЫБРАТЬ'}</span>`;
      const avatar = document.createElement('img');
      avatar.className = 'account-card-avatar';
      avatar.alt = `Голова ${account.username}`;
      avatar.src = account.avatarDataUrl || 'assets/steve.png';
      avatar.onerror = () => { avatar.onerror = null; avatar.src = 'assets/steve.png'; };
      select.prepend(avatar);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'account-remove-button';
      remove.dataset.removeAccount = account.id;
      remove.setAttribute('aria-label', `Удалить аккаунт ${account.username}`);
      remove.title = 'Удалить аккаунт';
      remove.textContent = '×';
      card.append(select, remove);
      host.appendChild(card);
    }
  }
  updateAccountIdentity();
  const launch = $('#launchButton');
  if (launch) launch.disabled = !getSelectedVersion() || !selectedAccount() || state.launching || state.gameRunning;
}

function openAccountManager() {
  renderAccountManager();
  $('#accountListView').classList.remove('hidden');
  $('#accountAddView').classList.add('hidden');
  $('#accountOverlay').classList.remove('hidden');
  $('#accountOverlay').setAttribute('aria-hidden', 'false');
  $('#closeAccountModalButton').focus();
}

function closeAccountManager() {
  $('#accountOverlay').classList.add('hidden');
  $('#accountOverlay').setAttribute('aria-hidden', 'true');
  $('#accountAuthError').classList.add('hidden');
  $('#accountAuthProgress').classList.add('hidden');
}

function showAccountAddView() {
  $('#accountListView').classList.add('hidden');
  $('#accountAddView').classList.remove('hidden');
  setAccountMode('offline');
  $('#accountAuthError').classList.add('hidden');
  $('#offlineNicknameInput').focus();
}

function setAccountMode(mode) {
  state.accountMode = ['offline', 'elyby', 'microsoft'].includes(mode) ? mode : 'offline';
  $$('.account-mode-tab').forEach((tab) => {
    const active = tab.dataset.accountMode === state.accountMode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $('#offlineAccountForm').classList.toggle('hidden', state.accountMode !== 'offline');
  $('#elyAccountForm').classList.toggle('hidden', state.accountMode !== 'elyby');
  $('#microsoftAccountForm').classList.toggle('hidden', state.accountMode !== 'microsoft');
  $('#accountAuthError').classList.add('hidden');
}

function setAccountBusy(busy, message = 'Подключаем аккаунт…') {
  state.accountBusy = Boolean(busy);
  $('#accountAuthProgress').classList.toggle('hidden', !state.accountBusy);
  $('#accountAuthProgressText').textContent = message;
  $$('.account-mode-tab, #backToAccountsButton, #closeAccountModalButton, #openAddAccountButton').forEach((control) => {
    control.disabled = state.accountBusy;
  });
  $$('.account-submit-button').forEach((control) => { control.disabled = state.accountBusy; });
}

function showAccountAuthError(message) {
  const host = $('#accountAuthError');
  host.textContent = message;
  host.classList.remove('hidden');
}

async function applyAccountResult(result) {
  state.accounts = result && result.preferences && Array.isArray(result.preferences.accounts)
    ? result.preferences.accounts
    : [...state.accounts, result.account];
  state.preferences = result.preferences || { ...state.preferences, accounts: state.accounts };
  state.selectedAccountId = state.preferences.selectedAccountId || (result.account && result.account.id) || state.selectedAccountId;
  if (!state.selectedAccountId && result.account) state.selectedAccountId = result.account.id;
  updateNicknameUI(selectedAccount() ? selectedAccount().username : state.preferences.nickname);
  renderAccountManager();
  updateSelectedVersionUI();
  await persistLauncherSelections();
  closeAccountManager();
  showToast(`Аккаунт ${result.account ? result.account.username : ''} добавлен.`, 'success');
}

async function submitOfflineAccount(event) {
  event.preventDefault();
  const username = $('#offlineNicknameInput').value.trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) {
    showAccountAuthError('Ник должен содержать 3–16 символов: латинские буквы, цифры и _.');
    return;
  }
  setAccountBusy(true, 'Создаём автономный UUID…');
  try {
    const result = await api.addOfflineAccount({ username });
    await applyAccountResult(result);
    $('#offlineNicknameInput').value = '';
  } catch (error) { showAccountAuthError(error.message); }
  finally { setAccountBusy(false); }
}

async function submitElyAccount(event) {
  event.preventDefault();
  const username = $('#elyLoginInput').value.trim();
  const password = $('#elyPasswordInput').value;
  const totp = $('#elyTotpInput').value.trim();
  if (!username || !password) { showAccountAuthError('Введи логин и пароль Ely.by.'); return; }
  setAccountBusy(true, 'Проверяем данные в Ely.by…');
  try {
    const result = await api.addElyAccount({ username, password, totp });
    $('#elyPasswordInput').value = '';
    $('#elyTotpInput').value = '';
    await applyAccountResult(result);
  } catch (error) {
    const message = String(error.message || 'Не удалось войти в Ely.by.');
    if (message.startsWith('ELY_2FA_REQUIRED:')) {
      $('#elyTotpInput').focus();
      showAccountAuthError(message.slice('ELY_2FA_REQUIRED:'.length));
    } else showAccountAuthError(message);
  } finally { setAccountBusy(false); }
}

async function submitMicrosoftAccount() {
  setAccountBusy(true, 'Открываем окно Microsoft…');
  $('#microsoftLoginButton').textContent = 'Ожидание авторизации…';
  try {
    const result = await api.addMicrosoftAccount();
    await applyAccountResult(result);
  } catch (error) { showAccountAuthError(error.message); }
  finally {
    setAccountBusy(false);
    $('#microsoftLoginButton').innerHTML = 'Войти через Microsoft <span>→</span>';
  }
}

async function chooseAccount(accountId) {
  if (state.accountBusy) return;
  try {
    const result = await api.selectAccount(accountId);
    state.accounts = result.preferences.accounts || state.accounts;
    state.preferences = result.preferences;
    state.selectedAccountId = result.account.id;
    updateNicknameUI(result.account.username);
    renderAccountManager();
    await persistLauncherSelections();
    closeAccountManager();
    showToast(`Выбран аккаунт ${result.account.username}.`, 'success');
  } catch (error) { showAccountAuthError(error.message); }
}

async function deleteAccount(accountId) {
  const account = state.accounts.find((entry) => entry.id === accountId);
  if (!account || state.accountBusy) return;
  if (!window.confirm(`Удалить аккаунт «${account.username}» из NevaLauncher?`)) return;
  try {
    const result = await api.removeAccount(accountId);
    state.accounts = result.accounts || [];
    state.preferences = result.preferences;
    state.selectedAccountId = state.preferences.selectedAccountId || '';
    updateNicknameUI(selectedAccount() ? selectedAccount().username : 'Player');
    renderAccountManager();
    await persistLauncherSelections();
    showToast(`Аккаунт ${account.username} удалён.`, 'success');
    if (!state.accounts.length) openAccountManager();
  } catch (error) { showAccountAuthError(error.message); }
}

function formatDate(value) {
  if (!value) return 'Дата неизвестна';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Дата неизвестна';
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit', month: 'short', year: 'numeric'
  }).format(date);
}

function typeLabel(type) {
  if (type === 'release') return 'РЕЛИЗ';
  if (type === 'snapshot') return 'СНАПШОТ';
  if (type === 'old_alpha') return 'OLD ALPHA';
  if (type === 'old_beta') return 'OLD BETA';
  return String(type || 'VERSION').toUpperCase();
}

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  $('#toastRegion').appendChild(toast);
  window.setTimeout(() => toast.remove(), 4200);
}

function setMainStatus(text) {
  $('#mainStatus').textContent = text;
  $('#consoleStatus').textContent = text;
}

function addLog(message, level = 'info', time = new Date().toISOString()) {
  const output = $('#consoleOutput');
  const line = document.createElement('div');
  line.className = `log-line ${level}`;
  const stamp = document.createElement('span');
  stamp.className = 'log-time';
  const date = new Date(time);
  stamp.textContent = Number.isNaN(date.getTime())
    ? 'SYSTEM'
    : date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const body = document.createElement('span');
  body.textContent = String(message);
  line.append(stamp, body);
  output.appendChild(line);

  while (output.children.length > 180) output.removeChild(output.firstChild);
  output.scrollTop = output.scrollHeight;
}

function setPage(pageName) {
  const validPages = ['play', 'versions', 'mods', 'profile', 'worlds', 'settings'];
  const page = validPages.includes(pageName) ? pageName : 'play';
  state.currentPage = page;

  $$('.page').forEach((item) => item.classList.toggle('active', item.id === `page-${page}`));
  $$('.nav-item[data-page]').forEach((item) => item.classList.toggle('active', item.dataset.page === page));

  if (page === 'versions') renderVersions();
  if (page === 'settings') syncSettingsFields();
  if (page === 'profile') { updateSkinVersionLabel(); renderSkinPreview(); }
  if (page === 'mods') { populateLoaderVersionSelect(); loadInstances(); }
  if (page === 'worlds') { renderWorldInstanceSelect(); loadWorlds(); }
}

function updateNicknameUI(nickname) {
  const account = selectedAccount();
  const value = account ? account.username : (nickname || 'Player');
  const setText = (selector, nextValue) => { const element = $(selector); if (element) element.textContent = nextValue; };
  const setValue = (selector, nextValue) => { const element = $(selector); if (element) element.value = nextValue; };
  setText('#sidebarNickname', value);
  setText('#profileNickname', value);
  setValue('#nicknameInput', value);
  setValue('#settingsNicknameInput', value);
  setValue('#profileNicknameInput', value);
  setText('#profileIdentityAvatar', value.charAt(0).toUpperCase() || 'P');
  refreshOnlineSkinPreview(value);
  if ($('#accountMainName')) updateAccountIdentity();
}

function refreshOnlineSkinPreview(nickname) {
  const image = $('#onlineSkinPreview');
  if (!image) return;
  const safeName = String(nickname || 'Steve').trim() || 'Steve';
  image.dataset.fallback = '0';
  image.src = `https://mc-heads.net/body/${encodeURIComponent(safeName)}/160`;
  image.alt = `3D-скин игрока ${safeName} с MC-Heads`;
  $('#onlinePreviewStatus').textContent = 'MC-HEADS.NET';
  image.onerror = () => {
    if (image.dataset.fallback === '0') {
      image.dataset.fallback = '1';
      image.src = `https://mc-heads.net/avatar/${encodeURIComponent(safeName)}/100`;
      $('#onlinePreviewStatus').textContent = 'АВАТАР';
    } else if (image.dataset.fallback === '1') {
      image.dataset.fallback = '2';
      image.src = 'assets/icons/skin-placeholder.svg';
      image.alt = 'Локальная заглушка превью скина';
      $('#onlinePreviewStatus').textContent = 'ЛОКАЛЬНЫЙ ПРЕВЬЮ';
    }
  };
}

function projectSkinPoint(x, y, z, centerX, centerY, scale) {
  return {
    x: centerX + (x - z) * scale * 0.72,
    y: centerY + (x + z) * scale * 0.34 + y * scale * 0.86
  };
}

function drawSkinTexturedFace(ctx, image, sx, sy, sw, sh, points) {
  if (sx < 0 || sy < 0 || sx + sw > image.naturalWidth || sy + sh > image.naturalHeight) return;
  const p0 = points[0];
  const p1 = points[1];
  const p3 = points[3];
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  ctx.lineTo(points[1].x, points[1].y);
  ctx.lineTo(points[2].x, points[2].y);
  ctx.lineTo(points[3].x, points[3].y);
  ctx.closePath();
  ctx.clip();
  const a = (p1.x - p0.x) / sw;
  const b = (p1.y - p0.y) / sw;
  const c = (p3.x - p0.x) / sh;
  const d = (p3.y - p0.y) / sh;
  ctx.transform(a, b, c, d, p0.x, p0.y);
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
  ctx.restore();
}

function drawSkinCuboid(ctx, image, centerX, topY, centerZ, width, height, depth, uv, projection, overlay = false) {
  const left = centerX - width / 2;
  const right = centerX + width / 2;
  const front = centerZ + depth / 2;
  const back = centerZ - depth / 2;
  const top = topY;
  const bottom = topY + height;
  const point = (x, y, z) => projectSkinPoint(x, y, z, projection.centerX, projection.centerY, projection.scale);

  const topPoints = [point(left, top, front), point(right, top, front), point(right, top, back), point(left, top, back)];
  const rightPoints = [point(right, top, front), point(right, top, back), point(right, bottom, back), point(right, bottom, front)];
  const frontPoints = [point(left, top, front), point(right, top, front), point(right, bottom, front), point(left, bottom, front)];

  const textureScale = image.naturalWidth / 64;
  const scaleUv = (rect) => rect.map((value) => value * textureScale);
  if (uv.top) drawSkinTexturedFace(ctx, image, ...scaleUv(uv.top), topPoints);
  if (uv.side) drawSkinTexturedFace(ctx, image, ...scaleUv(uv.side), rightPoints);
  if (uv.front) drawSkinTexturedFace(ctx, image, ...scaleUv(uv.front), frontPoints);

  if (overlay && image.naturalWidth >= 64 && image.naturalHeight >= 64) {
    const extra = overlay;
    const ox = extra.x;
    const oy = extra.y;
    const textureScale = image.naturalWidth / 64;
    const topExtra = [ox + width, oy, width, depth].map((value) => value * textureScale);
    const sideExtra = [ox + width * 2, oy + depth, depth, height].map((value) => value * textureScale);
    const frontExtra = [ox + width, oy + depth, width, height].map((value) => value * textureScale);
    drawSkinTexturedFace(ctx, image, ...topExtra, topPoints);
    drawSkinTexturedFace(ctx, image, ...sideExtra, rightPoints);
    drawSkinTexturedFace(ctx, image, ...frontExtra, frontPoints);
  }
}

function renderSkinCanvas() {
  const canvas = $('#skinPreviewCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,.16)';
  ctx.beginPath();
  ctx.ellipse(canvas.width / 2, 365, 76, 15, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  if (!state.skin || !state.skin.dataUrl) {
    ctx.save();
    ctx.fillStyle = 'rgba(126,145,135,.12)';
    ctx.fillRect(130, 110, 100, 120);
    ctx.strokeStyle = 'rgba(126,145,135,.34)';
    ctx.lineWidth = 1;
    ctx.strokeRect(130.5, 110.5, 99, 119);
    ctx.fillStyle = '#9AA79F';
    ctx.font = '12px Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PNG SKIN', 180, 176);
    ctx.fillStyle = '#64716C';
    ctx.font = '9px Consolas, monospace';
    ctx.fillText('UPLOAD TO PREVIEW', 180, 196);
    ctx.restore();
    return;
  }

  const token = ++state.skinRenderToken;
  const image = new Image();
  image.onload = () => {
    if (token !== state.skinRenderToken) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.19)';
    ctx.beginPath();
    ctx.ellipse(canvas.width / 2, 370, 76, 15, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const projection = { centerX: 180, centerY: 72, scale: 9.2 };
    const isLegacy = image.naturalHeight * 2 === image.naturalWidth;
    const slim = state.preferences.skinModel === 'slim';
    const headUV = {
      top: [8, 0, 8, 8], side: [16, 8, 8, 8], front: [8, 8, 8, 8]
    };
    const bodyUV = {
      top: [20, 16, 8, 4], side: [28, 20, 4, 12], front: [20, 20, 8, 12]
    };
    const rightArmUV = {
      top: [44, 16, 4, 4], side: [48, 20, 4, 12], front: [44, 20, 4, 12]
    };
    const leftArmUV = isLegacy ? rightArmUV : {
      top: [36, 48, 4, 4], side: [40, 52, 4, 12], front: [36, 52, 4, 12]
    };
    const rightLegUV = {
      top: [4, 16, 4, 4], side: [8, 20, 4, 12], front: [4, 20, 4, 12]
    };
    const leftLegUV = isLegacy ? rightLegUV : {
      top: [20, 48, 4, 4], side: [24, 52, 4, 12], front: [20, 52, 4, 12]
    };

    // Draw the rear-side limbs first, then torso and head, then the front-side limbs.
    drawSkinCuboid(ctx, image, -6, 8, -0.5, slim ? 3 : 4, 12, 4, leftArmUV, projection);
    drawSkinCuboid(ctx, image, -2, 20, -0.2, 4, 12, 4, leftLegUV, projection);
    drawSkinCuboid(ctx, image, 0, 8, 0, 8, 12, 4, bodyUV, projection);
    drawSkinCuboid(ctx, image, 0, 0, 0, 8, 8, 8, headUV, projection, !isLegacy ? { x: 32, y: 0 } : false);
    drawSkinCuboid(ctx, image, 6, 8, 0.5, slim ? 3 : 4, 12, 4, rightArmUV, projection);
    drawSkinCuboid(ctx, image, 2, 20, 0.2, 4, 12, 4, rightLegUV, projection);

    $('#skinPreviewCaption').textContent = `${slim ? 'SLIM / ALEX' : 'CLASSIC / STEVE'} · LOCAL 3D PREVIEW`;
    $('#skinPreviewType').textContent = slim ? 'SLIM MODEL' : 'CLASSIC MODEL';
  };
  image.onerror = () => {
    if (token !== state.skinRenderToken) return;
    $('#skinPreviewCaption').textContent = 'НЕ УДАЛОСЬ ОТКРЫТЬ ТЕКСТУРУ';
  };
  image.src = state.skin.dataUrl;
}

function renderSkinPreview() {
  renderSkinCanvas();
  const skin = state.skin;
  const hasSkin = Boolean(skin && skin.dataUrl);
  $('#skinFileName').textContent = hasSkin ? skin.fileName : 'Скин не выбран';
  $('#skinFileDimensions').textContent = hasSkin ? `${skin.width}×${skin.height} px · PNG` : '64×64 или HD';
  $('#skinFileState').textContent = hasSkin ? 'ЗАГРУЖЕН' : 'НЕТ ФАЙЛА';
  $('#skinFileState').classList.toggle('ready', hasSkin);
  $('#resetSkinButton').disabled = !hasSkin;
  $('#skinFilePlaceholder').hidden = hasSkin;
  $('#skinFileThumbnail').hidden = !hasSkin;
  if (hasSkin) $('#skinFileThumbnail').src = skin.dataUrl;
  $('#skinPreviewDetails').textContent = hasSkin
    ? `${skin.width}×${skin.height} PNG · ${skin.model === 'slim' ? 'Slim' : 'Classic'}`
    : 'Локальная текстура не загружена';
  $('#skinModelSelect').value = state.preferences.skinModel === 'slim' ? 'slim' : 'classic';
  updateSkinSupportUI();
}

function updateSkinVersionLabel() {
  const version = getSelectedVersion();
  $('#skinInstallVersionLabel').textContent = version ? `${version.id} · ${typeLabel(version.type)}` : 'Не выбрана';
  const installedFor = state.preferences.skinLoaderVersion;
  if (installedFor && version && installedFor === version.id) {
    $('#skinInstallHint').textContent = `Fabric-профиль уже настроен для ${version.id}.`;
  } else if (installedFor && version) {
    $('#skinInstallHint').textContent = `Установлено для ${installedFor}. Для ${version.id} настрой поддержку отдельно.`;
  } else {
    $('#skinInstallHint').textContent = 'Понадобится интернет и установленная Java.';
  }
}

function updateSkinSupportUI() {
  const version = getSelectedVersion();
  const installedFor = state.preferences.skinLoaderVersion;
  const isInstalled = Boolean(state.preferences.skinLoaderEnabled && version && installedFor === version.id);
  const hasSkin = Boolean(state.skin && state.skin.dataUrl);
  const supportDot = document.querySelector('.support-meta-dot');
  supportDot.classList.toggle('active', isInstalled);
  $('#skinSupportStatus').textContent = isInstalled
    ? `Установлен для ${installedFor} · CustomSkinLoader + Fabric`
    : installedFor
      ? `Установлен для ${installedFor}; текущая версия не настроена`
      : 'Поддержка скина ещё не установлена';
  $('#installSkinSupportButton').disabled = !hasSkin || !version || version.type !== 'release';
  $('#installSkinSupportButton').querySelector('span:first-child').textContent = isInstalled ? 'Переустановить поддержку' : 'Установить поддержку';
  if (version && version.type !== 'release') {
    $('#skinInstallHint').textContent = 'Автоматическая установка доступна для стабильных релизов.';
  }
}

async function saveProfileNickname() {
  const nickname = $('#profileNicknameInput').value.trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(nickname)) {
    showToast('Ник должен содержать 3–16 символов: A–Z, 0–9 и _.', 'error');
    $('#profileNicknameInput').focus();
    return;
  }
  state.preferences.nickname = nickname;
  $('#settingsNicknameInput').value = nickname;
  $('#nicknameInput').value = nickname;
  try {
    const result = await api.saveSettings({ ...state.preferences, nickname });
    state.preferences = result.preferences;
    updateNicknameUI(nickname);
    showToast('Ник сохранён.', 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function updateRamUI(ram) {
  const value = Number(ram) || 4;
  $('#ramValue').innerHTML = `${value} <small>ГБ</small>`;
  $('#quickRamValue').textContent = `${value} ГБ`;
  $('#launchRamLabel').textContent = `ОЗУ: ${value} ГБ`;
  $('#ramSlider').value = value;
  const min = Number($('#ramSlider').min);
  const max = Number($('#ramSlider').max);
  const percent = ((value - min) / (max - min)) * 100;
  $('#ramSlider').style.background = `linear-gradient(90deg,#22C55E 0%,#22C55E ${percent}%,#303842 ${percent}%,#303842 100%)`;
  $('#ramRecommendation').textContent = value >= 10
    ? 'Большой объём RAM полезен для тяжёлых сборок, но оставь запас системе.'
    : value >= 6
      ? 'Хороший запас для большинства модов и ресурс-паков.'
      : 'Для обычной игры обычно достаточно 4–6 ГБ.';
}

function updateJavaUI(javaInfo) {
  state.java = javaInfo || null;
  if (javaInfo) {
    const label = javaInfo.label || `Java ${javaInfo.version || ''}`.trim();
    $('#launchJavaLabel').textContent = label;
    $('#quickJavaValue').textContent = label;
    $('#javaVersionLabel').textContent = label;
    $('#javaPathLabel').textContent = javaInfo.path || 'Системный путь Java';
    $('#javaState').textContent = 'НАЙДЕНА';
    $('#javaState').style.color = '#7DDC9A';
    $('#javaDetection').style.borderColor = 'rgba(34,197,94,.18)';
  } else {
    $('#launchJavaLabel').textContent = 'Java не найдена';
    $('#quickJavaValue').textContent = 'Не найдена';
    $('#javaVersionLabel').textContent = 'Java не найдена';
    $('#javaPathLabel').textContent = 'Установите Java или выберите java.exe';
    $('#javaState').textContent = 'НЕТ';
    $('#javaState').style.color = '#F0A0A0';
    $('#javaDetection').style.borderColor = 'rgba(248,113,113,.18)';
  }
}

function getSelectedVersion() {
  return state.versions.find((version) => version.id === state.selectedVersionId) || null;
}

function updateSelectedVersionUI() {
  const version = getSelectedVersion();
  const select = $('#playVersionSelect');

  if (!version) {
    $('#selectedTypeChip').textContent = 'VERSION';
    $('#selectedVersionDate').textContent = 'Выберите версию из списка';
    $('#launchButton').disabled = true;
    return;
  }

  select.value = version.id;
  $('#selectedTypeChip').textContent = typeLabel(version.type);
  $('#selectedVersionDate').textContent = `Выпуск: ${formatDate(version.releaseTime)}`;
  $('#launchButton').disabled = state.launching || state.gameRunning || !selectedAccount();
}

function renderPlayVersionSelect() {
  const select = $('#playVersionSelect');
  const previous = state.selectedVersionId || state.preferences.lastSelectedVersionId || '';
  select.replaceChildren();

  const recommended = state.versions.filter((version) => version.type === 'release').slice(0, 40);
  if (!recommended.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Нет доступных версий';
    select.appendChild(option);
    return;
  }

  for (const version of recommended) {
    const option = document.createElement('option');
    option.value = version.id;
    option.textContent = version.id;
    select.appendChild(option);
  }

  const savedVersion = state.versions.find((version) => version.id === previous);
  if (savedVersion && !recommended.some((version) => version.id === savedVersion.id)) {
    const option = document.createElement('option');
    option.value = savedVersion.id;
    option.textContent = `${savedVersion.id} · сохранена`;
    select.appendChild(option);
  }

  if (savedVersion) {
    state.selectedVersionId = savedVersion.id;
    select.value = savedVersion.id;
  } else {
    const latestRelease = state.versions.find((version) => version.type === 'release');
    state.selectedVersionId = latestRelease ? latestRelease.id : recommended[0].id;
    select.value = state.selectedVersionId;
  }
  updateSelectedVersionUI();
}

function filteredVersions() {
  const query = state.search.trim().toLowerCase();
  return state.versions.filter((version) => {
    const inType = state.filter === 'old'
      ? version.type === 'old_alpha' || version.type === 'old_beta'
      : version.type === state.filter;
    const inSearch = !query || version.id.toLowerCase().includes(query);
    return inType && inSearch;
  });
}

function renderVersions() {
  const list = $('#versionList');
  const results = filteredVersions();
  const visible = results.slice(0, state.visibleCount);
  list.replaceChildren();

  $('#versionResultsCount').textContent = `${results.length.toLocaleString('ru-RU')} версий найдено`;
  $('#loadMoreVersionsButton').classList.toggle('hidden', visible.length >= results.length);

  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.versions.length
      ? 'Ничего не найдено. Измени поисковый запрос.'
      : 'Список версий пока недоступен.';
    list.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const version of visible) {
    const row = document.createElement('div');
    row.className = `version-row${version.id === state.selectedVersionId ? ' selected' : ''}`;

    const icon = document.createElement('div');
    icon.className = 'version-row-icon';
    icon.textContent = version.type === 'snapshot' ? 'SN' : version.type === 'release' ? 'MC' : 'OLD';

    const copy = document.createElement('div');
    copy.className = 'version-row-copy';
    const name = document.createElement('strong');
    name.textContent = version.id;
    const date = document.createElement('small');
    date.textContent = `Дата выпуска: ${formatDate(version.releaseTime)}`;
    copy.append(name, date);

    const type = document.createElement('span');
    type.className = `version-row-type ${version.type}`;
    type.textContent = typeLabel(version.type);

    const choose = document.createElement('button');
    choose.className = 'choose-version-button';
    choose.type = 'button';
    choose.textContent = version.id === state.selectedVersionId ? 'Выбрана' : 'Выбрать';
    choose.addEventListener('click', () => {
      state.selectedVersionId = version.id;
      if (version.type === 'release' || version.type === 'snapshot') {
        const select = $('#playVersionSelect');
        if (![...select.options].some((option) => option.value === version.id)) {
          const option = document.createElement('option');
          option.value = version.id;
          option.textContent = version.id;
          select.insertBefore(option, select.firstChild);
        }
        select.value = version.id;
      }
      updateSelectedVersionUI();
      renderVersions();
      persistLauncherSelections();
      showToast(`Выбрана версия ${version.id}`, 'success');
    });

    row.append(icon, copy, type, choose);
    fragment.appendChild(row);
  }
  list.appendChild(fragment);
}

function updateVersionCounts() {
  const releases = state.versions.filter((version) => version.type === 'release').length;
  $('#versionNavCount').textContent = releases ? String(releases) : '—';
  $('#quickVersionCount').textContent = state.versions.length
    ? `${state.versions.length.toLocaleString('ru-RU')} версий`
    : 'Не загружено';
}

async function loadVersions(forceRefresh = false) {
  $('#versionList').innerHTML = '<div class="empty-state">Получаем список версий…</div>';
  $('#versionResultsCount').textContent = 'Загрузка списка версий…';
  $('#refreshVersionsButton').disabled = true;
  try {
    const result = await api.getVersions(forceRefresh);
    state.versions = result.versions || [];
    updateVersionCounts();
    renderPlayVersionSelect();

    if (result.source === 'online') {
      $('#connectionLabel').textContent = 'Подключено к Mojang';
      $('#manifestUpdated').textContent = `Манифест: ${formatDate(result.fetchedAt)}`;
      addLog(`Получен официальный список Mojang: ${state.versions.length} версий.`, 'success');
    } else if (result.source === 'mirror') {
      $('#connectionLabel').textContent = 'Резервное зеркало BMCLAPI';
      $('#manifestUpdated').textContent = `Источник: BMCLAPI · ${formatDate(result.fetchedAt)}`;
      addLog(`Получен список версий через BMCLAPI: ${state.versions.length} версий.`, 'warn');
    } else {
      $('#connectionLabel').textContent = 'Локальный кеш версий';
      $('#manifestUpdated').textContent = 'Источник: локальный кеш';
      if (result.warning) addLog(`Используется кеш списка версий: ${result.warning}`, 'warn');
    }

    renderVersions();
    populateLoaderVersionSelect();
    if (result.warning) showToast(result.source === 'mirror' ? 'Mojang недоступен. Список версий загружен через BMCLAPI.' : 'Серверы недоступны. Используется сохранённый кеш.', 'info');
  } catch (error) {
    $('#connectionLabel').textContent = 'Нет соединения с Mojang';
    $('#manifestUpdated').textContent = 'Манифест недоступен';
    $('#versionList').innerHTML = '<div class="empty-state">Список версий недоступен. Проверь интернет и нажми «Обновить список».</div>';
    $('#versionResultsCount').textContent = 'Ошибка загрузки';
    showToast(error.message, 'error');
    addLog(error.message, 'error');
  } finally {
    $('#refreshVersionsButton').disabled = false;
  }
}

function syncSettingsFields() {
  updateRamUI(state.preferences.ram);
  $('#settingsNicknameInput').value = state.preferences.nickname;
  if ($('#curseforgeApiKeyInput')) $('#curseforgeApiKeyInput').value = state.preferences.curseforgeApiKey || '';
  if ($('#minimizeOnLaunchCheckbox')) $('#minimizeOnLaunchCheckbox').checked = Boolean(state.preferences.minimizeOnLaunch);
  const servers = Array.isArray(state.preferences.favoriteServers) ? state.preferences.favoriteServers : [];
  for (let index = 0; index < 3; index += 1) {
    const item = servers[index] || {};
    const nameInput = $(`#favoriteServerName${index + 1}`);
    const addressInput = $(`#favoriteServerAddress${index + 1}`);
    if (nameInput) nameInput.value = item.name || '';
    if (addressInput) addressInput.value = item.address || '';
  }
  $('#ramMaxLabel').textContent = `${Math.max(2, Math.min(16, state.totalMemoryGb - 1))} ГБ`;
}

async function savePreferences() {
  const nickname = $('#settingsNicknameInput').value.trim() || $('#nicknameInput').value.trim() || state.preferences.nickname;
  const ram = Number($('#ramSlider').value);
  try {
    const result = await api.saveSettings({
      nickname,
      ram,
      javaPath: state.preferences.javaPath,
      skinModel: state.preferences.skinModel,
      curseforgeApiKey: $('#curseforgeApiKeyInput') ? $('#curseforgeApiKeyInput').value.trim() : (state.preferences.curseforgeApiKey || ''),
      favoriteServers: [1, 2, 3].map((index) => ({ name: $(`#favoriteServerName${index}`).value.trim(), address: $(`#favoriteServerAddress${index}`).value.trim() })).filter((item) => item.name && item.address),
      minimizeOnLaunch: Boolean($('#minimizeOnLaunchCheckbox') && $('#minimizeOnLaunchCheckbox').checked),
      lastSelectedVersionId: state.selectedVersionId || state.preferences.lastSelectedVersionId || '',
      lastSelectedInstanceId: state.selectedInstanceId || state.preferences.lastSelectedInstanceId || ''
    });
    state.preferences = result.preferences;
    updateNicknameUI(selectedAccount() ? selectedAccount().username : state.preferences.nickname);
    renderAccountManager();
    updateRamUI(state.preferences.ram);
    state.skin = result.skin || state.skin;
    renderSkinPreview();
    updateSkinVersionLabel();
    renderFavoriteServers();
    refreshFavoriteServerStatuses().catch(() => {});
    showToast('Настройки сохранены.', 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function populateLoaderVersionSelect() {
  const select = $('#loaderMinecraftVersionSelect');
  if (!select) return;
  const releases = state.versions.filter((version) => version.type === 'release');
  if (!releases.length) {
    select.innerHTML = '<option value="">Список версий недоступен</option>';
    return;
  }
  const previous = select.value;
  select.innerHTML = releases.slice(0, 120).map((version) => `<option value="${escapeHtml(version.id)}">${escapeHtml(version.id)}</option>`).join('');
  const desired = previous && releases.some((version) => version.id === previous)
    ? previous
    : (state.selectedVersionId && releases.some((version) => version.id === state.selectedVersionId) ? state.selectedVersionId : releases[0].id);
  select.value = desired;
}

function selectedModInstance() {
  return state.instances.find((instance) => instance.id === state.selectedInstanceId) || null;
}

function refreshModsActionDisabledStates() {
  const busy = Boolean(state.modsBusy || state.launching || state.gameRunning);
  const mutationButtons = $$('#installLoaderButton, #importModpackButton, #importInstanceArchiveButton, #exportInstanceButton, #optimizeButton, #refreshInstancesButton, #refreshInstanceLibraryButton, .catalog-install-button, .catalog-content-install-button, .mod-toggle-button, .mod-delete-button, .world-backup-button');
  mutationButtons.forEach((button) => { button.disabled = busy; });
  const searchModsButton = $('#searchModsButton');
  const searchPacksButton = $('#searchPacksButton');
  if (searchModsButton) searchModsButton.disabled = busy || state.modsSearchBusy;
  if (searchPacksButton) searchPacksButton.disabled = busy || state.packsSearchBusy;
  $$('.instance-play-button, .instance-select-button').forEach((button) => {
    const instanceId = button.dataset.launchInstance || button.dataset.selectInstance;
    const instance = state.instances.find((item) => item.id === instanceId);
    const cannotLaunch = button.classList.contains('instance-play-button') && (!instance || !instance.launchable);
    button.disabled = busy || cannotLaunch;
  });
  $$('.favorite-server-join').forEach((button) => { button.disabled = Boolean(busy); });
  const selector = $('#modInstanceSelect');
  if (selector) selector.disabled = Boolean(busy || !state.instances.length);
  const launchButton = $('#launchButton');
  if (launchButton) launchButton.disabled = Boolean(busy || !getSelectedVersion());
}

function beginModsUiOperation(button, label = 'Установка…') {
  if (state.modsBusy) return false;
  state.modsBusy = true;
  state.modsBusySnapshots = [];
  const controls = $$('#installLoaderButton, #importModpackButton, #importInstanceArchiveButton, #exportInstanceButton, #optimizeButton, #searchModsButton, #searchPacksButton, #refreshInstancesButton, #refreshInstanceLibraryButton, .catalog-install-button, .catalog-content-install-button, .mod-toggle-button, .mod-delete-button, .world-backup-button');
  controls.forEach((control) => {
    state.modsBusySnapshots.push({ control, disabled: control.disabled, innerHTML: control.innerHTML, textContent: control.textContent });
    control.disabled = true;
  });
  if (button) {
    button.disabled = true;
    button.textContent = label;
  }
  refreshModsActionDisabledStates();
  return true;
}

function endModsUiOperation() {
  const snapshots = state.modsBusySnapshots;
  state.modsBusy = false;
  // Restore the clicked button's original label; other disabled states are recalculated below.
  for (const snapshot of snapshots) {
    if (snapshot.control && snapshot.control.isConnected && snapshot.control.innerHTML !== snapshot.innerHTML) {
      snapshot.control.innerHTML = snapshot.innerHTML;
    }
  }
  state.modsBusySnapshots = [];
  refreshModsActionDisabledStates();
}

function setModsOperationStatus(message, isError = false) {
  const target = $('#modsOperationStatus');
  if (!target) return;
  target.textContent = String(message || 'Мастерская готова');
  target.classList.toggle('error', Boolean(isError));
}

function renderModInstanceContext() {
  const instance = selectedModInstance();
  const select = $('#modInstanceSelect');
  const name = $('#modsActiveInstanceName');
  const meta = $('#modsActiveInstanceMeta');
  if (select) {
    if (!state.instances.length) {
      select.innerHTML = '<option value="">Нет установленных профилей</option>';
      select.disabled = true;
    } else {
      select.disabled = Boolean(state.modsBusy || state.launching || state.gameRunning);
      select.innerHTML = state.instances.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} · ${escapeHtml(item.minecraftVersion)}</option>`).join('');
      select.value = instance ? instance.id : state.instances[0].id;
      if (!instance) state.selectedInstanceId = select.value;
    }
  }
  const active = selectedModInstance();
  if (name) name.textContent = active ? active.name : 'Профиль ещё не выбран';
  const loaderLabels = { vanilla: 'Vanilla', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };
  if (meta) meta.textContent = active
    ? `Minecraft ${active.minecraftVersion} · ${loaderLabels[active.loaderType] || 'Unknown'} ${active.loaderVersion || ''} · ${active.launchable ? 'готов к запуску' : 'проверяется при запуске'}`
    : 'Сначала создай профиль с загрузчиком или импортируй сборку.';
}

async function loadInstances(preferredId = '') {
  try {
    const instances = await api.listInstances();
    state.instances = Array.isArray(instances) ? instances : [];
    const preferred = preferredId || state.selectedInstanceId || state.preferences.lastSelectedInstanceId || '';
    state.selectedInstanceId = state.instances.some((item) => item.id === preferred)
      ? preferred
      : (state.instances[0] ? state.instances[0].id : '');
    if (state.preferences.lastSelectedInstanceId !== state.selectedInstanceId) persistLauncherSelections();
    renderModInstanceContext();
    renderInstanceLibrary();
    renderWorldInstanceSelect();
    const badge = $('#modsNavCount');
    if (badge) badge.textContent = String(state.instances.length);
    await loadManagedMods();
    refreshModsActionDisabledStates();
  } catch (error) {
    showToast(`Не удалось получить игровые профили: ${error.message}`, 'error');
    setModsOperationStatus(error.message, true);
  }
}

function renderInstanceLibrary() {
  const container = $('#instanceLibraryList');
  if (!container) return;
  if (!state.instances.length) {
    container.innerHTML = '<div class="mods-empty-state">Пока нет созданных профилей. Создай профиль Fabric, Forge, NeoForge или Quilt либо импортируй готовую сборку.</div>';
    return;
  }
  container.innerHTML = state.instances.map((instance) => {
    const loaderLabel = ({ fabric: 'FABRIC', forge: 'FORGE', neoforge: 'NEOFORGE', quilt: 'QUILT', vanilla: 'VANILLA' })[instance.loaderType] || 'UNKNOWN';
    const stateLabel = instance.launchable ? 'ГОТОВ К ИГРЕ' : 'НУЖНА ПРОВЕРКА';
    return `<article class="instance-library-row" data-instance-id="${escapeHtml(instance.id)}">
      <div class="instance-loader-icon">${instance.loaderType === 'fabric' ? 'F' : instance.loaderType === 'forge' ? '⚒' : instance.loaderType === 'neoforge' ? 'N' : instance.loaderType === 'quilt' ? 'Q' : 'M'}</div>
      <div class="instance-library-copy"><strong>${escapeHtml(instance.name)}</strong><span>${escapeHtml(instance.minecraftVersion)} · ${loaderLabel}${instance.loaderVersion ? ` ${escapeHtml(instance.loaderVersion)}` : ''}</span></div>
      <span class="instance-state-label ${instance.launchable ? 'ready' : ''}">${stateLabel}</span>
      <button class="outline-button instance-select-button" data-select-instance="${escapeHtml(instance.id)}" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>Моды</button>
      <button class="launch-button instance-play-button" data-launch-instance="${escapeHtml(instance.id)}" ${instance.launchable && !state.modsBusy && !state.launching && !state.gameRunning ? '' : 'disabled'}>Играть <span>→</span></button>
    </article>`;
  }).join('');
}

async function loadManagedMods() {
  const container = $('#managedModsList');
  if (!container) return;
  const instance = selectedModInstance();
  if (!instance) {
    container.innerHTML = '<div class="mods-empty-state">Выбери или создай профиль игры, чтобы увидеть его папку mods.</div>';
    $('#managedModsCount').textContent = '0 ФАЙЛОВ';
    return;
  }
  if (!['fabric', 'forge', 'neoforge', 'quilt'].includes(instance.loaderType)) {
    container.innerHTML = '<div class="mods-empty-state">Для установки модов этому профилю нужен Fabric, Forge, NeoForge или Quilt. Создай профиль с загрузчиком выше.</div>'; 
    $('#managedModsCount').textContent = '0 ФАЙЛОВ';
    return;
  }
  try {
    const mods = await api.listMods({ instanceId: instance.id });
    $('#managedModsCount').textContent = `${mods.length} ФАЙЛОВ`;
    if (!mods.length) {
      container.innerHTML = '<div class="mods-empty-state">Папка mods пока пуста. Найди мод в каталоге выше.</div>';
      return;
    }
    container.innerHTML = mods.map((mod) => `<div class="managed-mod-row">
      <div class="managed-mod-icon">${mod.enabled ? '✳' : 'Ⅱ'}</div>
      <div class="managed-mod-copy"><strong title="${escapeHtml(mod.fileName)}">${escapeHtml(mod.fileName)}</strong><span>${formatBytes(mod.size)} · ${mod.enabled ? 'Включён' : 'Выключен'}</span></div>
      <button class="mod-toggle-button ${mod.enabled ? '' : 'is-disabled'}" data-toggle-mod="${escapeHtml(mod.fileName)}" data-enabled="${mod.enabled ? 'false' : 'true'}" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>${mod.enabled ? 'Выключить' : 'Включить'}</button>
      <button class="mod-delete-button" data-remove-mod="${escapeHtml(mod.fileName)}" title="Удалить мод" aria-label="Удалить мод" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>×</button>
    </div>`).join('');
  } catch (error) {
    container.innerHTML = `<div class="mods-empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} Б`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} КБ`;
  return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
}

function renderCatalogResults(containerSelector, results, kind) {
  const container = $(containerSelector);
  if (!container) return;
  if (!results.length) {
    container.innerHTML = '<div class="mods-empty-state">Ничего не найдено. Попробуй изменить запрос или платформу.</div>';
    return;
  }
  container.innerHTML = results.map((item) => {
    const title = escapeHtml(item.title || 'Без названия');
    const description = escapeHtml(item.description || 'Описание отсутствует.');
    const author = escapeHtml(item.author || item.source || 'Автор неизвестен');
    const downloads = Number(item.downloads || 0).toLocaleString('ru-RU');
    const id = escapeHtml(item.id);
    const action = kind === 'mod'
      ? `<button class="catalog-install-button" data-install-mod="${id}" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>Установить <span>＋</span></button>`
      : kind === 'modpack'
        ? `<button class="catalog-install-button" data-install-pack="${id}" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>Установить сборку <span>↓</span></button>`
        : `<button class="catalog-content-install-button" data-install-content="${id}" data-content-kind="${kind}" ${state.modsBusy || state.launching || state.gameRunning ? 'disabled' : ''}>Установить <span>＋</span></button>`;
    const rawIcon = String(item.iconUrl || '').trim();
    const iconUrl = /^https?:\/\//i.test(rawIcon) ? escapeHtml(rawIcon) : 'assets/icons/catalog-placeholder.svg';
    return `<article class="catalog-result-card">
      <div class="catalog-result-mark"><img class="catalog-result-icon" src="${iconUrl}" alt="" loading="lazy" decoding="async" data-fallback="assets/icons/catalog-placeholder.svg"></div>
      <div class="catalog-result-copy"><strong>${title}</strong><p>${description}</p><div class="catalog-result-meta"><span>${author}</span><span>${downloads} загрузок</span><span>${item.source === 'curseforge' ? 'CURSEFORGE' : 'MODRINTH'}</span></div></div>
      ${action}
    </article>`;
  }).join('');
  container.querySelectorAll('.catalog-result-icon').forEach((image) => {
    image.addEventListener('error', () => {
      if (image.dataset.fallbackApplied === '1') return;
      image.dataset.fallbackApplied = '1';
      image.src = image.dataset.fallback || 'assets/icons/catalog-placeholder.svg';
    }, { once: true });
  });
}

function currentCatalogContext() {
  const instance = selectedModInstance();
  const minecraftVersion = instance ? instance.minecraftVersion : ($('#loaderMinecraftVersionSelect').value || state.selectedVersionId);
  const loader = instance ? instance.loaderType : ($('#loaderTypeSelect').value || 'fabric');
  return { instance, minecraftVersion, loader };
}

async function searchMods() {
  if (state.modsBusy || state.launching || state.gameRunning) return;
  const { instance, minecraftVersion, loader } = currentCatalogContext();
  const kind = state.catalogKind || 'mod';
  if (!instance) {
    showToast('Сначала создай и выбери игровой профиль.', 'error');
    return;
  }
  if (kind === 'mod' && !['fabric', 'forge', 'neoforge', 'quilt'].includes(loader)) {
    showToast('Для установки модов выбери профиль с Fabric, Forge, NeoForge или Quilt.', 'error');
    return;
  }
  const button = $('#searchModsButton');
  state.modsSearchBusy = true;
  refreshModsActionDisabledStates();
  $('#modsSearchMeta').textContent = 'Ищем совместимые версии…';
  setModsOperationStatus('Поиск модов…');
  try {
    const result = await api.searchCatalog({
      provider: kind === 'mod' ? $('#modsProviderSelect').value : 'modrinth',
      kind,
      query: $('#modsSearchInput').value.trim(),
      minecraftVersion,
      loader
    });
    state.modsSearchResults = result.hits || [];
    renderCatalogResults('#modsCatalogResults', state.modsSearchResults, kind);
    const label = kind === 'resourcepack' ? 'ресурспаков' : kind === 'shader' ? 'шейдеров' : 'модов';
    $('#modsSearchMeta').textContent = `${state.modsSearchResults.length} ${label} · Minecraft ${minecraftVersion}${kind === 'mod' ? ` · ${loader.toUpperCase()}` : ''}`;
    setModsOperationStatus('Каталог обновлён');
  } catch (error) {
    state.modsSearchResults = [];
    $('#modsCatalogResults').innerHTML = `<div class="mods-empty-state">${escapeHtml(error.message)}</div>`;
    $('#modsSearchMeta').textContent = 'Поиск не выполнен';
    setModsOperationStatus(error.message, true);
    showToast(error.message, 'error');
  } finally {
    state.modsSearchBusy = false;
    refreshModsActionDisabledStates();
  }
}

function setCatalogKind(kind) {
  const allowed = ['mod', 'resourcepack', 'shader'];
  state.catalogKind = allowed.includes(kind) ? kind : 'mod';
  $$('.catalog-kind-tab').forEach((button) => button.classList.toggle('active', button.dataset.contentKind === state.catalogKind));
  const provider = $('#modsProviderSelect');
  const isModrinthOnly = state.catalogKind !== 'mod';
  if (isModrinthOnly) provider.value = 'modrinth';
  provider.disabled = isModrinthOnly;
  $('#modsSearchInput').placeholder = state.catalogKind === 'resourcepack'
    ? 'Название ресурспака, например Faithful…'
    : state.catalogKind === 'shader' ? 'Название шейдера, например Complementary…' : 'Название мода, например Sodium или JEI…';
  $('#searchModsButton').textContent = state.catalogKind === 'resourcepack' ? 'Найти ресурспаки' : state.catalogKind === 'shader' ? 'Найти шейдеры' : 'Найти моды';
  $('#modsCatalogResults').innerHTML = `<div class="mods-empty-state">Введи запрос и нажми «${state.catalogKind === 'resourcepack' ? 'Найти ресурспаки' : state.catalogKind === 'shader' ? 'Найти шейдеры' : 'Найти моды'}».</div>`;
  $('#modsSearchMeta').textContent = isModrinthOnly ? 'Ресурспаки и шейдеры ищутся на Modrinth.' : 'Выбери платформу и введи запрос.';
}

async function installCatalogContent(projectId, kind, button) {
  const instance = selectedModInstance();
  if (!instance) { showToast('Сначала выбери игровой профиль.', 'error'); return; }
  if (!beginModsUiOperation(button, 'Установка…')) return;
  setModsOperationStatus(kind === 'resourcepack' ? 'Скачиваем ресурспак…' : 'Скачиваем шейдер…');
  try {
    const result = await api.installContent({ kind, projectId, instanceId: instance.id });
    const label = kind === 'resourcepack' ? 'Ресурспак' : 'Шейдер';
    showToast(result.alreadyInstalled ? `${label} уже установлен: ${result.fileName}` : `${label} установлен: ${result.fileName}`, 'success');
    setModsOperationStatus(`${label} сохранён в профиль ${instance.name}`);
  } catch (error) {
    showToast(error.message, 'error');
    setModsOperationStatus(error.message, true);
  } finally {
    endModsUiOperation();
  }
}

async function optimizeSelectedInstance(button = $('#optimizeButton')) {
  const instance = selectedModInstance();
  if (!instance) { showToast('Сначала создай и выбери Fabric-профиль во вкладке «Моды и сборки».', 'error'); return; }
  if (instance.loaderType !== 'fabric') { showToast('Набор Sodium + Lithium + FerriteCore требует Fabric. Выбери профиль Fabric.', 'error'); return; }
  if (!beginModsUiOperation(button, 'Оптимизация…')) return;
  setModsOperationStatus('Устанавливаем Sodium, Lithium и FerriteCore…');
  try {
    const result = await api.optimizeInstance({ instanceId: instance.id });
    await loadInstances(instance.id);
    const count = Array.isArray(result.installed) ? result.installed.length : 0;
    showToast(count ? `Оптимизация установлена. Новых файлов: ${count}.` : 'Все компоненты оптимизации уже установлены.', 'success');
    setModsOperationStatus('Оптимизация Fabric-профиля готова');
  } catch (error) {
    showToast(error.message, 'error');
    setModsOperationStatus(error.message, true);
  } finally { endModsUiOperation(); }
}

async function exportSelectedInstance(button = $('#exportInstanceButton')) {
  const instance = selectedModInstance();
  if (!instance) { showToast('Сначала выбери профиль, который нужно отправить другу.', 'error'); return; }
  if (!beginModsUiOperation(button, 'Упаковка…')) return;
  try {
    const result = await api.exportInstancePack({ instanceId: instance.id });
    if (result && result.success) showToast('Сборка экспортирована в ZIP.', 'success');
  } catch (error) { showToast(error.message, 'error'); }
  finally { endModsUiOperation(); }
}

async function importNevaPack(button = $('#importInstanceArchiveButton')) {
  if (!beginModsUiOperation(button, 'Импорт…')) return;
  try {
    const result = await api.importInstancePack();
    if (result && result.instance) {
      await loadInstances(result.instance.id);
      showToast(`Сборка «${result.instance.name}» импортирована.`, 'success');
    }
  } catch (error) { showToast(error.message, 'error'); }
  finally { endModsUiOperation(); }
}

function renderWorldInstanceSelect() {
  const select = $('#worldsInstanceSelect');
  if (!select) return;
  const previous = state.selectedWorldInstanceId;
  const options = ['<option value="">Основной Minecraft</option>'];
  for (const instance of state.instances) options.push(`<option value="${escapeHtml(instance.id)}">${escapeHtml(instance.name)} · ${escapeHtml(instance.minecraftVersion)}</option>`);
  select.innerHTML = options.join('');
  const preferred = previous === null ? (state.selectedInstanceId || '') : previous;
  state.selectedWorldInstanceId = state.instances.some((item) => item.id === preferred) ? preferred : '';
  select.value = state.selectedWorldInstanceId;
}

function renderWorlds() {
  const worlds = Array.isArray(state.worldsData.worlds) ? state.worldsData.worlds : [];
  const screenshots = Array.isArray(state.worldsData.screenshots) ? state.worldsData.screenshots : [];
  $('#worldsCount').textContent = `${worlds.length} миров`;
  $('#screenshotsCount').textContent = `${screenshots.length} скриншотов`;
  $('#worldsList').innerHTML = worlds.length ? worlds.map((world) => `<article class="world-row"><div class="world-symbol">▦</div><div class="world-copy"><strong>${escapeHtml(world.name)}</strong><span>Изменён: ${world.modifiedAt ? formatDate(world.modifiedAt) : 'дата неизвестна'}</span></div><button class="outline-button world-backup-button" data-backup-world="${escapeHtml(world.name)}">Сделать бэкап <span>↓</span></button></article>`).join('') : '<div class="mods-empty-state">В выбранном профиле пока нет одиночных миров.</div>';
  $('#screenshotsGrid').innerHTML = screenshots.length ? screenshots.map((shot) => `<button class="screenshot-card" type="button" data-open-screenshot="${escapeHtml(shot.fileName)}" ${shot.previewAvailable ? '' : 'disabled'}><span class="screenshot-thumb">${shot.previewAvailable ? `<img src="${shot.dataUrl}" alt="${escapeHtml(shot.fileName)}" loading="lazy">` : '<span class="screenshot-unavailable">Файл слишком большой для предпросмотра</span>'}</span><span class="screenshot-name">${escapeHtml(shot.fileName)}</span></button>`).join('') : '<div class="mods-empty-state">Скриншоты появятся здесь после первого снимка в игре.</div>';
  if (!screenshots.length) return;
  $('#screenshotsGrid').querySelectorAll('[data-open-screenshot]').forEach((button) => button.addEventListener('click', () => {
    const selected = screenshots.find((item) => item.fileName === button.dataset.openScreenshot);
    if (!selected || !selected.dataUrl) return;
    $('#screenshotFullscreenImage').src = selected.dataUrl;
    $('#screenshotFullscreenTitle').textContent = selected.fileName;
    $('#screenshotFullscreenOverlay').classList.remove('hidden');
  }));
}

async function loadWorlds() {
  $('#worldsList').innerHTML = '<div class="mods-empty-state">Загружаем миры…</div>';
  $('#screenshotsGrid').innerHTML = '<div class="mods-empty-state">Загружаем скриншоты…</div>';
  try {
    state.worldsData = await api.listWorlds({ instanceId: state.selectedWorldInstanceId });
    renderWorlds();
  } catch (error) {
    $('#worldsList').innerHTML = `<div class="mods-empty-state">${escapeHtml(error.message)}</div>`;
    $('#screenshotsGrid').innerHTML = '';
  }
}

async function backupSelectedWorld(worldName, button) {
  if (!beginModsUiOperation(button, 'Архивация…')) return;
  try {
    const result = await api.backupWorld({ instanceId: state.selectedWorldInstanceId, worldName });
    if (result && result.success) showToast(`Резервная копия мира «${worldName}» создана.`, 'success');
  } catch (error) { showToast(error.message, 'error'); }
  finally { endModsUiOperation(); }
}

function renderFavoriteServers() {
  const container = $('#favoriteServersList');
  if (!container) return;
  const servers = Array.isArray(state.preferences.favoriteServers) ? state.preferences.favoriteServers : [];
  if (!servers.length) {
    container.innerHTML = '<div class="mods-empty-state">Добавь до трёх серверов в настройках — они появятся здесь.</div>';
    return;
  }
  container.innerHTML = servers.map((server, index) => {
    const status = state.favoriteServerStatuses[server.address];
    const online = status && status.online;
    const stateLabel = !status ? 'Проверяем…' : online ? `Онлайн · ${status.playersOnline}/${status.playersMax}` : 'Не в сети';
    const versionLabel = status && status.version ? ` · ${escapeHtml(status.version)}` : '';
    return `<article class="favorite-server-card"><div class="server-status-dot ${online ? 'online' : status ? 'offline' : 'checking'}"></div><div class="favorite-server-copy"><strong>${escapeHtml(server.name)}</strong><span>${escapeHtml(server.address)}</span><small>${stateLabel}${versionLabel}</small></div><button class="outline-button favorite-server-join" data-join-server="${index}" ${state.launching || state.gameRunning || state.modsBusy ? 'disabled' : ''}>Быстрый вход <span>→</span></button></article>`;
  }).join('');
}

async function refreshFavoriteServerStatuses() {
  const servers = Array.isArray(state.preferences.favoriteServers) ? state.preferences.favoriteServers : [];
  renderFavoriteServers();
  await Promise.all(servers.map(async (server) => {
    try { state.favoriteServerStatuses[server.address] = await api.getServerStatus({ address: server.address }); }
    catch (error) { state.favoriteServerStatuses[server.address] = { online: false, error: error.message }; }
  }));
  renderFavoriteServers();
}

async function searchPacks() {
  if (state.modsBusy || state.launching || state.gameRunning) return;
  const { instance, minecraftVersion, loader } = currentCatalogContext();
  if (!minecraftVersion) {
    showToast('Сначала дождись загрузки версий Minecraft.', 'error');
    return;
  }
  const button = $('#searchPacksButton');
  state.packsSearchBusy = true;
  refreshModsActionDisabledStates();
  $('#packsSearchMeta').textContent = 'Ищем сборки…';
  setModsOperationStatus('Поиск сборок…');
  try {
    const result = await api.searchCatalog({
      provider: $('#modsProviderSelect').value,
      kind: 'modpack',
      query: $('#packsSearchInput').value.trim(),
      minecraftVersion,
      loader
    });
    state.packsSearchResults = result.hits || [];
    renderCatalogResults('#packsCatalogResults', state.packsSearchResults, 'modpack');
    $('#packsSearchMeta').textContent = `${state.packsSearchResults.length} сборок · ориентир Minecraft ${minecraftVersion}${instance ? ` · ${loader.toUpperCase()}` : ''}`;
    setModsOperationStatus('Каталог сборок обновлён');
  } catch (error) {
    state.packsSearchResults = [];
    $('#packsCatalogResults').innerHTML = `<div class="mods-empty-state">${escapeHtml(error.message)}</div>`;
    $('#packsSearchMeta').textContent = 'Поиск не выполнен';
    setModsOperationStatus(error.message, true);
    showToast(error.message, 'error');
  } finally {
    state.packsSearchBusy = false;
    refreshModsActionDisabledStates();
  }
}

async function installCatalogMod(projectId, button) {
  const instance = selectedModInstance();
  if (!instance) { showToast('Сначала выбери игровой профиль.', 'error'); return; }
  if (!beginModsUiOperation(button, 'Установка…')) return;
  setModsOperationStatus('Скачиваем мод и обязательные библиотеки…');
  try {
    const result = await api.installMod({ provider: $('#modsProviderSelect').value, projectId, instanceId: instance.id });
    await loadInstances(instance.id);
    showToast(`Мод установлен: ${result.installed.fileName}`, 'success');
    setModsOperationStatus('Мод и обязательные библиотеки установлены');
  } catch (error) {
    showToast(error.message, 'error');
    setModsOperationStatus(error.message, true);
  } finally {
    endModsUiOperation();
  }
}

async function installCatalogPack(projectId, button) {
  if (!beginModsUiOperation(button, 'Установка сборки…')) return;
  setModsOperationStatus('Устанавливаем сборку…');
  try {
    const context = currentCatalogContext();
    const result = await api.installPack({ provider: $('#modsProviderSelect').value, projectId, minecraftVersion: context.minecraftVersion, loader: context.loader });
    await loadInstances(result.instance.id);
    showToast(`Сборка «${result.instance.name}» установлена.`, 'success');
    setModsOperationStatus('Сборка установлена');
  } catch (error) {
    showToast(error.message, 'error');
    setModsOperationStatus(error.message, true);
  } finally {
    endModsUiOperation();
  }
}

async function installSelectedLoader() {
  const minecraftVersion = $('#loaderMinecraftVersionSelect').value;
  const loaderType = $('#loaderTypeSelect').value;
  if (!minecraftVersion) { showToast('Сначала выбери стабильную версию Minecraft.', 'error'); return; }
  const button = $('#installLoaderButton');
  if (!beginModsUiOperation(button, 'Установка…')) return;
  $('#loaderInstallHint').textContent = 'Скачиваем официальный установщик и создаём отдельный игровой профиль. Не закрывай лаунчер.';
  setModsOperationStatus(`Устанавливаем ${loaderType.toUpperCase()}…`);
  try {
    const result = await api.installLoader({ minecraftVersion, loaderType, name: $('#loaderInstanceName').value.trim() });
    $('#loaderInstanceName').value = '';
    await loadInstances(result.instance.id);
    $('#loaderInstallHint').textContent = result.alreadyInstalled
      ? `Профиль ${result.instance.name} уже был установлен. Повторная работа не потребовалась.`
      : `Профиль ${result.instance.name} создан. Его можно выбрать в списке ниже и запускать отдельно.`;
    showToast(result.alreadyInstalled ? `Профиль ${result.instance.name} уже существует.` : `${loaderType.toUpperCase()} установлен для Minecraft ${minecraftVersion}.`, 'success');
    setModsOperationStatus(result.alreadyInstalled ? 'Использован существующий профиль' : 'Загрузчик установлен');
  } catch (error) {
    $('#loaderInstallHint').textContent = error.message;
    setModsOperationStatus(error.message, true);
    showToast(error.message, 'error');
  } finally {
    endModsUiOperation();
  }
}

async function importModpackFile() {
  const button = $('#importModpackButton');
  if (!beginModsUiOperation(button, 'Импортируем…')) return;
  setModsOperationStatus('Импортируем сборку…');
  try {
    const result = await api.importModpack();
    if (result && result.instance) {
      await loadInstances(result.instance.id);
      showToast(`Сборка «${result.instance.name}» импортирована.`, 'success');
      setModsOperationStatus('Сборка импортирована');
    }
  } catch (error) {
    showToast(error.message, 'error');
    setModsOperationStatus(error.message, true);
  } finally {
    endModsUiOperation();
  }
}

async function launchSelectedInstance(instanceId) {
  if (state.modsBusy) { showToast('Дождись завершения установки модов или загрузчика.', 'info'); return; }
  if (state.launching || state.gameRunning) { showToast('Minecraft уже запущен или готовится к запуску.', 'info'); return; }
  const instance = state.instances.find((item) => item.id === instanceId);
  if (!instance) { showToast('Игровой профиль не найден.', 'error'); return; }
  try {
    if (!selectedAccount()) { openAccountManager(); return; }
    state.preferences.nickname = selectedAccount().username;
    state.preferences.ram = Number($('#ramSlider').value);
    state.selectedInstanceId = instance.id;
    state.preferences.lastSelectedInstanceId = instance.id;
    await api.saveSettings(state.preferences);
    setLaunchState(true, `Подготовка профиля ${instance.name}…`);
    await api.launchInstance({ instanceId });
    showToast(`Запущен профиль «${instance.name}».`, 'success');
  } catch (error) {
    state.launching = false;
    state.gameRunning = false;
    setMainStatus('Готов к запуску');
    refreshModsActionDisabledStates();
    showToast(error.message, 'error');
    addLog(error.message, 'error');
  }
}

async function handleManagedModAction(event) {
  const toggleButton = event.target.closest('[data-toggle-mod]');
  const removeButton = event.target.closest('[data-remove-mod]');
  const actionButton = toggleButton || removeButton;
  const instance = selectedModInstance();
  if (!instance || !actionButton || !beginModsUiOperation(actionButton, toggleButton ? 'Обновление…' : 'Удаление…')) return;
  try {
    if (toggleButton) {
      await api.toggleMod({ instanceId: instance.id, fileName: toggleButton.dataset.toggleMod, enabled: toggleButton.dataset.enabled === 'true' });
      await loadInstances(instance.id);
      showToast(toggleButton.dataset.enabled === 'true' ? 'Мод включён.' : 'Мод выключен.', 'success');
    }
    if (removeButton) {
      const name = removeButton.dataset.removeMod;
      if (!window.confirm(`Удалить файл мода «${name}» из этого профиля?`)) return;
      await api.removeMod({ instanceId: instance.id, fileName: name });
      await loadInstances(instance.id);
      showToast('Мод удалён.', 'success');
    }
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    endModsUiOperation();
  }
}

async function saveCurseForgeKey() {
  const key = $('#curseforgeApiKeyInput').value.trim();
  try {
    const result = await api.saveSettings({ ...state.preferences, curseforgeApiKey: key });
    state.preferences = result.preferences;
    $('#curseforgeApiKeyInput').value = key;
    showToast(key ? 'API-ключ CurseForge сохранён.' : 'API-ключ CurseForge удалён.', 'success');
  } catch (error) { showToast(error.message, 'error'); }
}

function setLaunchState(launching, statusText) {
  state.launching = launching;
  state.gameRunning = statusText === 'Minecraft запущен';
  $('#launchButton').disabled = launching || state.gameRunning || !getSelectedVersion() || !selectedAccount();
  $('#launchButton').querySelector('span:nth-of-type(1)').textContent = launching
    ? 'Запуск…'
    : state.gameRunning ? 'Игра запущена' : 'Играть';
  $('#stopButton').classList.toggle('hidden', !launching && !state.gameRunning);
  setMainStatus(statusText);
  refreshModsActionDisabledStates();
}

async function launchGame(server = null) {
  if (state.modsBusy || state.launching || state.gameRunning) return;

  // Ignore click events or empty optional values. A server is supplied only
  // by the explicit Favourite Server quick-join action.
  const serverAddress = typeof server === 'string'
    ? server.trim()
    : (server && typeof server === 'object' && typeof server.address === 'string'
      ? server.address.trim()
      : '');

  const account = selectedAccount();
  const nickname = account ? account.username : '';
  const version = getSelectedVersion();

  if (!account) {
    openAccountManager();
    showToast('Сначала добавь или выбери аккаунт.', 'info');
    return;
  }
  if (!version) {
    showToast('Сначала выбери версию Minecraft.', 'error');
    return;
  }

  state.preferences.nickname = nickname;
  state.preferences.ram = Number($('#ramSlider').value);
  state.preferences.javaPath = state.java ? state.java.path : state.preferences.javaPath;
  state.preferences.lastSelectedVersionId = version.id;

  try {
    await api.saveSettings(state.preferences);
    setLaunchState(true, 'Подготовка Minecraft…');
    $('#stopButton').classList.remove('hidden');
    addLog(`Запрос на запуск ${version.id} отправлен.`, 'info');

    const result = await api.launchGame({
      nickname,
      accountId: account.id,
      versionId: version.id,
      versionType: version.type,
      ...(serverAddress && selectedModInstance() ? { instanceId: selectedModInstance().id } : {}),
      ram: state.preferences.ram,
      javaPath: state.preferences.javaPath,
      skinModel: state.preferences.skinModel,
      ...(serverAddress ? { server: { address: serverAddress } } : {})
    });

    if (result && result.success) {
      setLaunchState(false, 'Minecraft запущен');
      $('#stopButton').classList.remove('hidden');
      showToast(`Minecraft ${version.id} запущен.`, 'success');
    }
  } catch (error) {
    state.launching = false;
    state.gameRunning = false;
    $('#launchButton').disabled = state.modsBusy || !getSelectedVersion() || !selectedAccount();
    $('#launchButton').querySelector('span:nth-of-type(1)').textContent = 'Играть';
    refreshModsActionDisabledStates();
    $('#stopButton').classList.add('hidden');
    setMainStatus('Готов к запуску');
    refreshModsActionDisabledStates();
    showToast(error.message, 'error');
    addLog(error.message, 'error');
  }
}

async function refreshJava() {
  $('#javaVersionLabel').textContent = 'Ищем Java…';
  $('#javaPathLabel').textContent = 'Проверка системных путей';
  $('#javaState').textContent = '…';
  try {
    const selected = getSelectedVersion();
    const javaInfo = await api.detectJava(selected ? selected.id : '');
    state.preferences.javaPath = javaInfo ? javaInfo.path : '';
    updateJavaUI(javaInfo);
    if (javaInfo) {
      addLog(`Найдена ${javaInfo.label}: ${javaInfo.path}`, 'success');
    } else {
      addLog('Java не найдена. Установи Java 21 (64-bit) или укажи путь вручную.', 'warn');
    }
  } catch (error) {
    updateJavaUI(null);
    showToast(error.message, 'error');
  }
}

function registerEvents() {
  $('#openAccountManagerButton').addEventListener('click', openAccountManager);
  $('#openAccountManagerDockButton').addEventListener('click', openAccountManager);
  $('#closeAccountModalButton').addEventListener('click', closeAccountManager);
  $('#accountOverlay').addEventListener('click', (event) => { if (event.target.id === 'accountOverlay') closeAccountManager(); });
  $('#openAddAccountButton').addEventListener('click', showAccountAddView);
  $('#backToAccountsButton').addEventListener('click', () => {
    $('#accountAddView').classList.add('hidden');
    $('#accountListView').classList.remove('hidden');
    $('#accountAuthError').classList.add('hidden');
    renderAccountManager();
  });
  $$('.account-mode-tab').forEach((tab) => tab.addEventListener('click', () => setAccountMode(tab.dataset.accountMode)));
  $('#offlineAccountForm').addEventListener('submit', submitOfflineAccount);
  $('#elyAccountForm').addEventListener('submit', submitElyAccount);
  $('#microsoftLoginButton').addEventListener('click', submitMicrosoftAccount);
  $('#accountList').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove-account]');
    const select = event.target.closest('[data-select-account]');
    if (remove) { event.stopPropagation(); deleteAccount(remove.dataset.removeAccount); }
    else if (select) chooseAccount(select.dataset.selectAccount);
  });

  $$('.nav-item[data-page]').forEach((button) => {
    button.addEventListener('click', () => setPage(button.dataset.page));
  });

  $$('[data-open-settings]').forEach((button) => {
    button.addEventListener('click', () => setPage('settings'));
  });

  $('#minimizeButton').addEventListener('click', () => api.minimizeWindow());
  $('#maximizeButton').addEventListener('click', () => api.toggleMaximizeWindow());
  $('#closeButton').addEventListener('click', () => api.closeWindow());
  $('#helpButton').addEventListener('click', () => startGuide());
  $('#guideNextButton').addEventListener('click', () => advanceGuide());
  $('#guideSkipButton').addEventListener('click', () => finishGuide());
  $('#guideCloseButton').addEventListener('click', () => finishGuide());
  $('#crashCloseButton').addEventListener('click', () => hideCrashDialog());
  $('#closeCrashButton').addEventListener('click', () => hideCrashDialog());
  $('#copyCrashButton').addEventListener('click', async () => {
    if (!state.lastCrashText) return;
    try {
      await api.copyText(state.lastCrashText);
      showToast('Текст ошибки скопирован.', 'success');
    } catch (error) {
      showToast(`Не удалось скопировать: ${error.message}`, 'error');
    }
  });

  $('#openVersionsButton').addEventListener('click', () => setPage('versions'));
  $('#quickVersionsButton').addEventListener('click', () => setPage('versions'));
  $('#playVersionSelect').addEventListener('change', (event) => {
    state.selectedVersionId = event.target.value;
    updateSelectedVersionUI();
    updateSkinVersionLabel();
    updateSkinSupportUI();
    persistLauncherSelections();
    refreshJava().catch(() => {});
  });

  $$('.filter-tab').forEach((button) => {
    button.addEventListener('click', () => {
      state.filter = button.dataset.filter;
      state.visibleCount = 60;
      $$('.filter-tab').forEach((tab) => tab.classList.toggle('active', tab === button));
      renderVersions();
    });
  });

  $('#versionSearch').addEventListener('input', (event) => {
    state.search = event.target.value;
    state.visibleCount = 60;
    renderVersions();
  });

  $('#loadMoreVersionsButton').addEventListener('click', () => {
    state.visibleCount += 60;
    renderVersions();
  });

  $('#refreshVersionsButton').addEventListener('click', () => loadVersions(true));
  $('#launchButton').addEventListener('click', () => launchGame());
  $('#stopButton').addEventListener('click', async () => {
    try {
      const result = await api.stopGame();
      if (result && result.message) showToast(result.message, 'info');
    } catch (error) {
      showToast(error.message, 'error');
    }
  });

  $('#clearLogsButton').addEventListener('click', () => {
    $('#consoleOutput').replaceChildren();
    addLog('Журнал очищен.', 'system');
  });

  $('#ramSlider').addEventListener('input', (event) => {
    const value = Number(event.target.value);
    state.preferences.ram = value;
    updateRamUI(value);
  });
  $('#ramSlider').addEventListener('change', savePreferences);
  $('#saveSettingsButton').addEventListener('click', savePreferences);
  $('#saveFavoriteServersButton').addEventListener('click', savePreferences);
  $('#minimizeOnLaunchCheckbox').addEventListener('change', savePreferences);

  $('#nicknameInput').addEventListener('change', async (event) => {
    const nickname = event.target.value.trim();
    if (/^[A-Za-z0-9_]{3,16}$/.test(nickname)) {
      state.preferences.nickname = nickname;
      updateNicknameUI(nickname);
      await savePreferences();
    }
  });

  $('#editProfileButton').addEventListener('click', () => { setPage('settings'); $('#settingsNicknameInput').focus(); });
  $('#saveProfileNicknameButton').addEventListener('click', saveProfileNickname);
  $('#profileNicknameInput').addEventListener('input', (event) => {
    const previewNickname = event.target.value.trim() || 'Steve';
    const previewName = $('#skinPreviewName');
    if (previewName) previewName.textContent = event.target.value.trim() || 'Новый игрок';
    refreshOnlineSkinPreview(previewNickname);
  });
  $('#profileNicknameInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') saveProfileNickname(); });
  $('#profileNicknameInput').addEventListener('change', saveProfileNickname);

  $('#chooseSkinButton').addEventListener('click', async () => {
    try {
      const skin = await api.chooseSkin();
      if (!skin) return;
      state.skin = skin;
      state.preferences.skinModel = skin.model || state.preferences.skinModel;
      renderSkinPreview();
      showToast(`Скин ${skin.width}×${skin.height} загружен.`, 'success');
    } catch (error) { showToast(error.message, 'error'); }
  });

  $('#resetSkinButton').addEventListener('click', async () => {
    try {
      await api.resetSkin();
      state.skin = null;
      state.preferences.skinPath = '';
      renderSkinPreview();
      showToast('Локальный скин сброшен.', 'success');
    } catch (error) { showToast(error.message, 'error'); }
  });

  $('#skinModelSelect').addEventListener('change', async (event) => {
    state.preferences.skinModel = event.target.value === 'slim' ? 'slim' : 'classic';
    renderSkinPreview();
    try {
      const result = await api.saveSettings({ ...state.preferences, nickname: $('#profileNicknameInput').value.trim() || state.preferences.nickname });
      state.preferences = result.preferences;
      state.skin = result.skin || state.skin;
      renderSkinPreview();
    } catch (error) { showToast(error.message, 'error'); }
  });

  $('#installSkinSupportButton').addEventListener('click', async () => {
    const version = getSelectedVersion();
    if (!version) { showToast('Сначала выбери версию Minecraft на вкладке «Играть».', 'error'); return; }
    const button = $('#installSkinSupportButton');
    button.disabled = true;
    button.querySelector('span:first-child').textContent = 'Установка…';
    $('#skinSupportStatus').textContent = 'Загружаем Fabric и CustomSkinLoader…';
    $('#skinInstallHint').textContent = 'Не закрывай лаунчер до завершения установки.';
    addLog(`Установка поддержки скинов для Minecraft ${version.id}…`, 'info');
    try {
      const result = await api.installSkinSupport({ versionId: version.id, versionType: version.type });
      state.preferences.skinLoaderEnabled = true;
      state.preferences.skinLoaderVersion = result.minecraftVersion;
      state.preferences.skinLoaderProfileId = result.profileId;
      updateSkinSupportUI();
      updateSkinVersionLabel();
      showToast(`CustomSkinLoader установлен для ${result.minecraftVersion}.`, 'success');
      addLog(`Профиль Fabric готов: ${result.profileId}`, 'success');
    } catch (error) {
      $('#skinSupportStatus').textContent = 'Не удалось установить поддержку скинов';
      $('#skinInstallHint').textContent = error.message;
      showToast(error.message, 'error');
      addLog(error.message, 'error');
    } finally {
      updateSkinSupportUI();
      button.disabled = !state.skin || !getSelectedVersion() || getSelectedVersion().type !== 'release';
    }
  });

  $('#installLoaderButton').addEventListener('click', installSelectedLoader);
  $('#refreshInstancesButton').addEventListener('click', () => loadInstances());
  $('#refreshInstanceLibraryButton').addEventListener('click', () => loadInstances());
  $('#modInstanceSelect').addEventListener('change', async (event) => {
    state.selectedInstanceId = event.target.value;
    persistLauncherSelections();
    renderModInstanceContext();
    await loadManagedMods();
  });
  $('#searchModsButton').addEventListener('click', searchMods);
  $('#modsSearchInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') searchMods(); });
  $('#searchPacksButton').addEventListener('click', searchPacks);
  $('#packsSearchInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') searchPacks(); });
  $('#modsCatalogResults').addEventListener('click', (event) => {
    const button = event.target.closest('[data-install-mod]');
    if (button) installCatalogMod(button.dataset.installMod, button);
  });
  $('#packsCatalogResults').addEventListener('click', (event) => {
    const button = event.target.closest('[data-install-pack]');
    if (button) installCatalogPack(button.dataset.installPack, button);
  });
  $('#managedModsList').addEventListener('click', handleManagedModAction);
  $('#instanceLibraryList').addEventListener('click', (event) => {
    const launchButton = event.target.closest('[data-launch-instance]');
    const selectButton = event.target.closest('[data-select-instance]');
    if (selectButton) {
      state.selectedInstanceId = selectButton.dataset.selectInstance;
      persistLauncherSelections();
      renderModInstanceContext();
      loadManagedMods();
    }
    if (launchButton && !launchButton.disabled) launchSelectedInstance(launchButton.dataset.launchInstance);
  });
  $('#importModpackButton').addEventListener('click', importModpackFile);
  $('#saveCurseForgeKeyButton').addEventListener('click', saveCurseForgeKey);
  $('#optimizeButton').addEventListener('click', () => optimizeSelectedInstance());
  $('#exportInstanceButton').addEventListener('click', () => exportSelectedInstance());
  $('#importInstanceArchiveButton').addEventListener('click', () => importNevaPack());
  $$('.catalog-kind-tab').forEach((button) => button.addEventListener('click', () => setCatalogKind(button.dataset.contentKind)));
  $('#modsCatalogResults').addEventListener('click', (event) => {
    const contentButton = event.target.closest('[data-install-content]');
    if (contentButton) installCatalogContent(contentButton.dataset.installContent, contentButton.dataset.contentKind, contentButton);
  });
  $('#worldsInstanceSelect').addEventListener('change', (event) => {
    state.selectedWorldInstanceId = event.target.value;
    loadWorlds();
  });
  $('#refreshWorldsButton').addEventListener('click', loadWorlds);
  $('#worldsList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-backup-world]');
    if (button) backupSelectedWorld(button.dataset.backupWorld, button);
  });
  $('#closeScreenshotFullscreen').addEventListener('click', () => $('#screenshotFullscreenOverlay').classList.add('hidden'));
  $('#screenshotFullscreenOverlay').addEventListener('click', (event) => { if (event.target.id === 'screenshotFullscreenOverlay') $('#screenshotFullscreenOverlay').classList.add('hidden'); });
  $('#favoriteServersList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-join-server]');
    if (!button || button.disabled) return;
    const server = (state.preferences.favoriteServers || [])[Number(button.dataset.joinServer)];
    if (server) launchGame(server.address);
  });
  $('#refreshFavoriteServersButton').addEventListener('click', refreshFavoriteServerStatuses);
  $('#modsProviderSelect').addEventListener('change', () => {
    if (state.catalogKind !== 'mod') { $('#modsProviderSelect').value = 'modrinth'; return; }
    $('#modsSearchMeta').textContent = `Платформа: ${$('#modsProviderSelect').selectedOptions[0].textContent}. Выполни поиск ещё раз.`;
    $('#packsSearchMeta').textContent = `Платформа: ${$('#modsProviderSelect').selectedOptions[0].textContent}. Выполни поиск ещё раз.`;
  });

  $('#detectJavaButton').addEventListener('click', refreshJava);
  $('#chooseJavaButton').addEventListener('click', async () => {
    try {
      const javaInfo = await api.chooseJava();
      if (!javaInfo) return;
      state.preferences.javaPath = javaInfo.path;
      updateJavaUI(javaInfo);
      showToast(`${javaInfo.label} выбрана.`, 'success');
      await savePreferences();
    } catch (error) {
      showToast(error.message, 'error');
    }
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      setPage('versions');
      $('#versionSearch').focus();
    }
    if (event.key === 'Escape' && !$('#accountOverlay').classList.contains('hidden')) { closeAccountManager(); return; }
    if (event.key === 'Escape' && !$('#guideOverlay').classList.contains('hidden')) { finishGuide(); return; }
    if (event.key === 'Escape' && !$('#crashOverlay').classList.contains('hidden')) { hideCrashDialog(); return; }
    if (event.key === 'Escape' && state.currentPage !== 'play') setPage('play');

    if (event.key === 'Enter' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && state.currentPage === 'play') {
      const active = document.activeElement;
      const tag = active && active.tagName ? active.tagName.toLowerCase() : '';
      const typingOrControl = ['input', 'textarea', 'select', 'button'].includes(tag)
        || Boolean(active && active.isContentEditable);
      const overlayOpen = !$('#guideOverlay').classList.contains('hidden')
        || !$('#crashOverlay').classList.contains('hidden')
        || !$('#screenshotFullscreenOverlay').classList.contains('hidden')
        || !$('#accountOverlay').classList.contains('hidden');
      if (!typingOrControl && !overlayOpen) {
        event.preventDefault();
        launchGame();
      }
    }
  });
}

function registerIpcEvents() {
  api.on('launcher:log', (payload) => addLog(payload.message, payload.level, payload.time));
  api.on('launcher:state', (payload) => {
    const running = payload.state === 'running';
    const preparing = payload.state === 'preparing';
    state.launching = preparing;
    state.gameRunning = running;
    $('#launchButton').disabled = running || preparing || !getSelectedVersion();
    $('#launchButton').querySelector('span:nth-of-type(1)').textContent = preparing
      ? 'Запуск…'
      : running ? 'Игра запущена' : 'Играть';
    $('#stopButton').classList.toggle('hidden', !running && !preparing);
    setMainStatus(payload.text || 'Готов к запуску');
    refreshModsActionDisabledStates();
  });
  api.on('launcher:progress', (payload) => {
    const value = payload.value || {};
    let message = value.message || value.task || value.type || (payload.kind === 'download' ? 'Загрузка файлов игры…' : 'Подготовка файлов…');
    if (value.type && Number.isFinite(Number(value.task)) && Number.isFinite(Number(value.total)) && Number(value.total) > 0) {
      message = `${value.type}: ${Number(value.task).toLocaleString('ru-RU')} / ${Number(value.total).toLocaleString('ru-RU')}`;
    }
    $('#consoleStatus').textContent = String(message).slice(0, 90);
    if (payload.kind === 'mods' && $('#modsOperationStatus')) setModsOperationStatus(String(message).slice(0, 100));
    if ($('#skinSupportStatus') && state.currentPage === 'profile' && payload.kind === 'skin-install') {
      $('#skinSupportStatus').textContent = String(message).slice(0, 100);
    }
  });
  api.on('launcher:game-closed', (payload) => {
    state.launching = false;
    state.gameRunning = false;
    $('#launchButton').disabled = !getSelectedVersion();
    $('#launchButton').querySelector('span:nth-of-type(1)').textContent = 'Играть';
    $('#stopButton').classList.add('hidden');
    setMainStatus('Готов к запуску');
    $('#consoleStatus').textContent = `Игра завершена (код ${payload.code ?? '—'})`;
    refreshModsActionDisabledStates();
    if (payload && payload.crashed) showCrashDialog(payload);
  });
}


const GUIDE_STEPS = [
  {
    page: 'profile', selector: '.profile-controls-column',
    title: 'Ник и скин',
    text: 'Во вкладке «Профиль» можно изменить игровой ник, загрузить свой PNG-скин и выбрать модель рук Classic или Slim.'
  },
  {
    page: 'play', selector: '#playVersionSelect',
    title: 'Выбор версии Minecraft',
    text: 'Здесь выбирается версия игры. Список обновляется из официального манифеста Mojang; новые релизы появятся автоматически.'
  },
  {
    page: 'mods', selector: '#loaderTypeSelect',
    title: 'Загрузчик модов',
    text: 'Перед установкой модов создай игровой профиль и выбери Fabric, Forge, NeoForge или Quilt. Моды должны совпадать с версией Minecraft и загрузчиком.'
  },
  {
    page: 'mods', selector: '#modsSearchInput',
    title: 'Каталог и управление модами',
    text: 'Ищи моды в Modrinth или CurseForge. Установленные файлы можно включать, выключать и удалять в блоке управления модами.'
  },
  {
    page: 'settings', selector: '#ramSlider',
    title: 'Оперативная память',
    text: 'Установи объём RAM для Minecraft. Не отдавай игре всю память компьютера — оставь запас Windows и другим программам.'
  },
  {
    page: 'play', selector: '#launchButton',
    title: 'Запуск игры',
    text: 'Проверь ник и версию, затем нажми зелёную кнопку «Играть». Лаунчер подберёт подходящую Java и подготовит недостающие файлы.'
  }
];

let guideIndex = 0;
let guidePositionHandler = null;

function guideWait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function positionGuideSpotlight(target) {
  if (!target || $('#guideOverlay').classList.contains('hidden')) return;
  const rect = target.getBoundingClientRect();
  const padding = 7;
  const top = Math.max(8, rect.top - padding);
  const left = Math.max(8, rect.left - padding);
  const width = Math.min(window.innerWidth - left - 8, rect.width + padding * 2);
  const height = Math.min(window.innerHeight - top - 8, rect.height + padding * 2);
  const spotlight = $('#guideSpotlight');
  spotlight.style.top = `${top}px`;
  spotlight.style.left = `${left}px`;
  spotlight.style.width = `${Math.max(28, width)}px`;
  spotlight.style.height = `${Math.max(28, height)}px`;
  spotlight.classList.remove('hidden');
}

async function displayGuideStep() {
  if (guideIndex >= GUIDE_STEPS.length) {
    finishGuide();
    return;
  }
  const step = GUIDE_STEPS[guideIndex];
  setPage(step.page);
  await guideWait(170);
  const target = document.querySelector(step.selector);
  if (!target) {
    guideIndex += 1;
    await displayGuideStep();
    return;
  }
  target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  await guideWait(260);
  $('#guideProgress').textContent = `ШАГ ${guideIndex + 1} ИЗ ${GUIDE_STEPS.length}`;
  $('#guideTitle').textContent = step.title;
  $('#guideText').textContent = step.text;
  $('#guideNextButton').innerHTML = guideIndex === GUIDE_STEPS.length - 1 ? 'Завершить <span>✓</span>' : 'Далее <span>→</span>';
  positionGuideSpotlight(target);
  $('#guideSpotlight').dataset.target = step.selector;
}

async function startGuide() {
  guideIndex = 0;
  $('#guideOverlay').classList.remove('hidden');
  $('#guideOverlay').setAttribute('aria-hidden', 'false');
  guidePositionHandler = () => {
    const selector = $('#guideSpotlight').dataset.target;
    if (selector) positionGuideSpotlight(document.querySelector(selector));
  };
  window.addEventListener('resize', guidePositionHandler);
  window.addEventListener('scroll', guidePositionHandler, true);
  await displayGuideStep();
}

async function advanceGuide() {
  guideIndex += 1;
  await displayGuideStep();
}

function finishGuide() {
  $('#guideOverlay').classList.add('hidden');
  $('#guideOverlay').setAttribute('aria-hidden', 'true');
  $('#guideSpotlight').classList.add('hidden');
  $('#guideSpotlight').removeAttribute('data-target');
  if (guidePositionHandler) {
    window.removeEventListener('resize', guidePositionHandler);
    window.removeEventListener('scroll', guidePositionHandler, true);
    guidePositionHandler = null;
  }
  try { localStorage.setItem('neva-launcher-guide-complete-v1', '1'); } catch { /* The guide can still be started with the help button. */ }
}

function showCrashDialog(payload) {
  const logs = Array.isArray(payload.logs) ? payload.logs.slice(-45) : [];
  const codeText = payload.code === null || payload.code === undefined ? 'неизвестен' : String(payload.code);
  const signalText = payload.signal ? ` · сигнал ${payload.signal}` : '';
  const lines = logs.map((entry) => {
    const stamp = entry.time ? new Date(entry.time).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'LOG';
    const level = String(entry.level || 'info').toUpperCase();
    return `[${stamp}] [${level}] ${String(entry.message || '')}`;
  });
  const report = [
    'Neva Launcher — отчёт о завершении Minecraft',
    `Код выхода: ${codeText}${signalText}`,
    `Причина-подсказка: ${payload.reason || 'Не определена'}`,
    '',
    ...lines
  ].join('\n');
  state.lastCrashText = report;
  $('#crashMeta').textContent = `Код завершения: ${codeText}${signalText}`;
  $('#crashReason').textContent = payload.reason || 'Не удалось определить точную причину. Скопируй лог для диагностики.';
  $('#crashLog').textContent = lines.length ? lines.join('\n') : 'Нет сохранённых строк лога.';
  $('#crashOverlay').classList.remove('hidden');
}

function hideCrashDialog() {
  $('#crashOverlay').classList.add('hidden');
}

async function init() {
  registerEvents();
  registerIpcEvents();

  try {
    const data = await api.getInitialData();
    state.preferences = data.preferences || state.preferences;
    state.accounts = Array.isArray(data.accounts) ? data.accounts : (Array.isArray(state.preferences.accounts) ? state.preferences.accounts : []);
    state.selectedAccountId = state.preferences.selectedAccountId || '';
    state.preferences.accounts = state.accounts;
    state.selectedVersionId = state.preferences.lastSelectedVersionId || '';
    state.selectedInstanceId = state.preferences.lastSelectedInstanceId || '';
    state.skin = data.skin || null;
    state.totalMemoryGb = data.totalMemoryGb || 8;
    $('#ramSlider').max = String(Math.max(2, Math.min(16, state.totalMemoryGb - 1)));
    $('#ramMaxLabel').textContent = `${$('#ramSlider').max} ГБ`;

    if (data.java) {
      state.java = data.java;
      state.preferences.javaPath = data.java.path;
    }
    updateNicknameUI(state.preferences.nickname);
    updateRamUI(state.preferences.ram);
    renderSkinPreview();
    updateSkinVersionLabel();
    updateJavaUI(data.java);
    syncSettingsFields();

    addLog('NevaLauncher Beta 1.0 инициализирован.', 'success');
    addLog(`Папка игры: ${data.gameRoot}`, 'debug');

    await loadVersions(false);
    populateLoaderVersionSelect();
    await loadInstances();
    renderFavoriteServers();
    refreshFavoriteServerStatuses().catch(() => {});
    renderWorldInstanceSelect();
    updateSelectedVersionUI();
    updateSkinVersionLabel();
    updateSkinSupportUI();
    await persistLauncherSelections();
    let guideCompleted = false;
    try { guideCompleted = localStorage.getItem('neva-launcher-guide-complete-v1') === '1'; } catch { guideCompleted = false; }
    if (!selectedAccount()) {
      window.setTimeout(() => openAccountManager(), 250);
    } else if (!guideCompleted) {
      window.setTimeout(() => startGuide(), 650);
    }
  } catch (error) {
    showToast(`Не удалось инициализировать лаунчер: ${error.message}`, 'error');
    addLog(error.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', init);

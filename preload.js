'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const allowedEvents = new Set([
  'launcher:log',
  'launcher:state',
  'launcher:progress',
  'launcher:game-closed'
]);

contextBridge.exposeInMainWorld('launcherAPI', {
  getInitialData: () => ipcRenderer.invoke('app:get-initial-data'),
  getVersions: (forceRefresh = false) => ipcRenderer.invoke('versions:get', Boolean(forceRefresh)),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  addOfflineAccount: (payload) => ipcRenderer.invoke('accounts:add-offline', payload),
  addElyAccount: (payload) => ipcRenderer.invoke('accounts:add-ely', payload),
  addMicrosoftAccount: () => ipcRenderer.invoke('accounts:add-microsoft'),
  selectAccount: (accountId) => ipcRenderer.invoke('accounts:select', String(accountId || '')),
  removeAccount: (accountId) => ipcRenderer.invoke('accounts:remove', String(accountId || '')),
  detectJava: (versionId = '') => ipcRenderer.invoke('java:detect', String(versionId || '')),
  copyText: (value) => ipcRenderer.invoke('app:copy-text', String(value || '')),
  chooseJava: () => ipcRenderer.invoke('java:choose'),
  chooseSkin: () => ipcRenderer.invoke('skin:choose'),
  resetSkin: () => ipcRenderer.invoke('skin:reset'),
  installSkinSupport: (payload) => ipcRenderer.invoke('skin:install-support', payload),
  searchCatalog: (payload) => ipcRenderer.invoke('mods:search', payload),
  installMod: (payload) => ipcRenderer.invoke('mods:install', payload),
  installContent: (payload) => ipcRenderer.invoke('content:install', payload),
  optimizeInstance: (payload) => ipcRenderer.invoke('mods:optimize', payload),
  listMods: (payload) => ipcRenderer.invoke('mods:list', payload),
  toggleMod: (payload) => ipcRenderer.invoke('mods:toggle', payload),
  removeMod: (payload) => ipcRenderer.invoke('mods:remove', payload),
  installLoader: (payload) => ipcRenderer.invoke('loaders:install', payload),
  listInstances: () => ipcRenderer.invoke('instances:list'),
  removeInstance: (payload) => ipcRenderer.invoke('instances:remove', payload),
  launchInstance: (payload) => ipcRenderer.invoke('instances:launch', payload),
  importModpack: () => ipcRenderer.invoke('packs:import'),
  exportInstancePack: (payload) => ipcRenderer.invoke('packs:export-instance', payload),
  importInstancePack: () => ipcRenderer.invoke('packs:import-neva'),
  listWorlds: (payload) => ipcRenderer.invoke('worlds:list', payload),
  backupWorld: (payload) => ipcRenderer.invoke('worlds:backup', payload),
  getServerStatus: (payload) => ipcRenderer.invoke('servers:status', payload),
  installPack: (payload) => ipcRenderer.invoke('packs:install', payload),
  launchGame: (payload) => ipcRenderer.invoke('game:launch', payload),
  stopGame: () => ipcRenderer.invoke('game:stop'),
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.send('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.send('window:close'),
  on: (channel, callback) => {
    if (!allowedEvents.has(channel) || typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
});

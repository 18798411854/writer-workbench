'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbench', {
  isDesktop: true,
  restart: () => ipcRenderer.send('wb:restart'),
  install: (file) => ipcRenderer.send('wb:install', file),
});

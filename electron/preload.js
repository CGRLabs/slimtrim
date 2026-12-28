'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('slimtrimAddons', {
  list: () => ipcRenderer.invoke('addons:list'),
  install: (id) => ipcRenderer.invoke('addons:install', id),
  remove: (id) => ipcRenderer.invoke('addons:remove', id),
  analyze: (id, pcm, sampleRate, onProgress) => {
    const listener = (_event, progress) => {
      if (onProgress) onProgress(progress);
    };
    ipcRenderer.on('addon-inference-progress', listener);
    // Send the typed array directly (structured clone) instead of expanding it
    // into a plain JS array, which is very slow for long recordings.
    const samples = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm);
    return ipcRenderer.invoke('addons:analyze', id, samples, sampleRate).finally(() => {
      ipcRenderer.removeListener('addon-inference-progress', listener);
    });
  },
  enhance: (channels, sampleRate, onProgress) => {
    const listener = (_event, progress) => {
      if (onProgress) onProgress(progress);
    };
    ipcRenderer.on('addon-inference-progress', listener);
    return ipcRenderer.invoke('addons:enhance', channels.map((channel) => channel.slice()), sampleRate).finally(() => {
      ipcRenderer.removeListener('addon-inference-progress', listener);
    });
  },
  extractAudioFromVideo: (file) => ipcRenderer.invoke('media:extract-video-audio', webUtils.getPathForFile(file)),
  onProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('addon-progress', listener);
    return () => ipcRenderer.removeListener('addon-progress', listener);
  },
});

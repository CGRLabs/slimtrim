'use strict';

/**
 * SlimTrim - Electron main process.
 * Loads the zero-build web app from index.html as a desktop window.
 * Exports are routed through a native Save dialog (will-download handler).
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { app, BrowserWindow, dialog, shell, session, ipcMain } = require('electron');
const { setupAddonManager } = require('./addon-manager');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

const execFileAsync = promisify(execFile);

const requestedVariant = process.env.SLIMTRIM_VARIANT;
const packagedIdentity = (app.getName() + ' ' + path.basename(process.execPath)).toLowerCase();
const variant = requestedVariant === 'lite' ||
  (requestedVariant !== 'pro' && packagedIdentity.includes('lite'))
  ? 'lite'
  : 'pro';
const APP_TITLE = variant === 'lite' ? 'SlimTrim Lite' : 'SlimTrim Pro';
const WINDOW_BG = '#0e1014'; // matches --bg in css/style.css (no white flash)

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    title: APP_TITLE,
    backgroundColor: WINDOW_BG,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // No application menu (the in-page UI is the app).
  mainWindow.setMenu(null);

  // The app is a single local document: never navigate away from it, and never
  // open child windows. External links (none today) open in the default browser.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'index.html'), {
    query: { variant },
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

/**
 * Intercept renderer downloads (export WAV/MP3) and ask where to save,
 * instead of Chromium's silent background download.
 */
function setupDownloads(win) {
  win.webContents.session.on('will-download', (event, item) => {
    const suggested = item.getSuggestedFilename() || 'slimtrim-export.wav';
    const ext = path.extname(suggested).toLowerCase();
    const filters = ext === '.mp3'
      ? [{ name: 'MP3 Audio', extensions: ['mp3'] }]
      : [{ name: 'WAV Audio', extensions: ['wav'] }];

    const result = dialog.showSaveDialogSync(win, {
      title: 'Export ' + (ext === '.mp3' ? 'MP3' : 'WAV'),
      defaultPath: suggested,
      filters,
    });

    if (!result) {
      event.preventDefault(); // user cancelled
      return;
    }
    item.setSavePath(result);
  });
}

function setupVideoMedia() {
  ipcMain.handle('media:extract-video-audio', async (_event, sourcePath) => {
    if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
      throw new Error('A local video file is required.');
    }
    const sourceStat = await fs.promises.stat(sourcePath);
    if (!sourceStat.isFile()) throw new Error('The selected video file is unavailable.');

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'slimtrim-video-'));
    const outputPath = path.join(tempDir, 'audio.wav');
    try {
      await execFileAsync(ffmpegPath, [
        '-v', 'error', '-i', sourcePath, '-map', '0:a:0', '-vn',
        '-c:a', 'pcm_f32le', '-f', 'wav', outputPath,
      ], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      return new Uint8Array(await fs.promises.readFile(outputPath));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
}

app.whenReady().then(() => {
  // The renderer only needs local audio decoding; deny camera, mic, geolocation,
  // notifications, and other permission prompts from web content.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  setupAddonManager();
  setupVideoMedia();
  const win = createWindow();
  setupDownloads(win);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const w = createWindow();
      setupDownloads(w);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

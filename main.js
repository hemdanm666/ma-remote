'use strict';

const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  dialog,
  screen,
  clipboard,
  shell,
  session
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// Lazy-load @nut-tree-fork/nut-js so app still launches cleanly on headless/unsupported systems
let nut = null;
let nutLoadError = null;
try {
  nut = require('@nut-tree-fork/nut-js');
  if (nut.mouse && nut.mouse.config) {
    nut.mouse.config.autoDelayMs = 0;
    nut.mouse.config.mouseSpeed = 2000;
  }
  if (nut.keyboard && nut.keyboard.config) {
    nut.keyboard.config.autoDelayMs = 0;
  }
} catch (err) {
  nutLoadError = err ? err.message : 'Unable to load @nut-tree-fork/nut-js';
  console.warn('[MA Remote] nut.js unavailable:', nutLoadError);
}

const { createSignalingServer } = require('./server');

let mainWindow = null;
let localServerInstance = null;
let localServerPort = 3000;

// Security state enforced in Main Process (cannot be bypassed by remote peer)
let authorizedSessionToken = null;
let isControlLocked = false;
let preferredSaveFolder = null;

// Track active held keys & mouse buttons to prevent stuck inputs on disconnect/lock
const heldKeys = new Set();
const heldButtons = new Set();

// Active streaming file writes Map<transferId, { stream, filePath, bytesWritten, expectedSize }>
const activeFileWrites = new Map();

function getConfigPath() {
  return path.join(app.getPath('userData'), 'ma-remote-config.json');
}

function generateInstallId() {
  return crypto.randomUUID();
}

function generateSessionPassword() {
  // Fresh 6-digit random password on every launch or regenerate click
  return String(crypto.randomInt(100000, 1000000));
}

function getLocalLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info && info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function loadConfig() {
  const defaults = {
    installId: generateInstallId(),
    deviceId: null, // Always allocated uniquely & permanently by signaling server
    deviceSecret: null, // Cryptographic secret protecting ownership of deviceId
    serverUrl: 'https://ma-remote.cloud.run',
    saveFolder: app.getPath('downloads'),
    autoSaveToFolder: false
  };
  try {
    const cfgPath = getConfigPath();
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const cfg = {
        installId: typeof parsed.installId === 'string' && parsed.installId.length >= 12
          ? parsed.installId
          : defaults.installId,
        deviceId: /^[A-Za-z0-9]{6,12}$/.test(String(parsed.deviceId || ''))
          ? String(parsed.deviceId)
          : null,
        deviceSecret: typeof parsed.deviceSecret === 'string' && parsed.deviceSecret.length >= 32
          ? parsed.deviceSecret
          : null,
        serverUrl: typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
          ? parsed.serverUrl.trim()
          : defaults.serverUrl,
        saveFolder: typeof parsed.saveFolder === 'string' && parsed.saveFolder.trim() && fs.existsSync(parsed.saveFolder)
          ? parsed.saveFolder
          : defaults.saveFolder,
        autoSaveToFolder: Boolean(parsed.autoSaveToFolder)
      };
      if (!parsed.installId) saveConfig({ installId: cfg.installId });
      return cfg;
    }
  } catch (err) {
    console.warn('[MA Remote] Failed to load config:', err.message);
  }
  saveConfig(defaults);
  return defaults;
}

function saveConfig(partial) {
  try {
    const cfgPath = getConfigPath();
    let current = {};
    if (fs.existsSync(cfgPath)) {
      try {
        current = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch (_) {
        current = {};
      }
    }
    const merged = { ...current, ...partial };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  } catch (err) {
    console.warn('[MA Remote] Failed to save config:', err.message);
    return partial;
  }
}

function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'received-file'));
  // Strip Windows reserved characters
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return cleaned || `file-${Date.now()}`;
}

function resolveNutButton(buttonIndex) {
  if (!nut || !nut.Button) return null;
  if (buttonIndex === 2) return nut.Button.RIGHT;
  if (buttonIndex === 1) return nut.Button.MIDDLE;
  return nut.Button.LEFT;
}

function buildKeyMap() {
  if (!nut || !nut.Key) return {};
  const K = nut.Key;
  return {
    // Letters
    KeyA: K.A, KeyB: K.B, KeyC: K.C, KeyD: K.D, KeyE: K.E, KeyF: K.F, KeyG: K.G,
    KeyH: K.H, KeyI: K.I, KeyJ: K.J, KeyK: K.K, KeyL: K.L, KeyM: K.M, KeyN: K.N,
    KeyO: K.O, KeyP: K.P, KeyQ: K.Q, KeyR: K.R, KeyS: K.S, KeyT: K.T, KeyU: K.U,
    KeyV: K.V, KeyW: K.W, KeyX: K.X, KeyY: K.Y, KeyZ: K.Z,
    // Digits
    Digit0: K.Num0, Digit1: K.Num1, Digit2: K.Num2, Digit3: K.Num3, Digit4: K.Num4,
    Digit5: K.Num5, Digit6: K.Num6, Digit7: K.Num7, Digit8: K.Num8, Digit9: K.Num9,
    // Function keys
    F1: K.F1, F2: K.F2, F3: K.F3, F4: K.F4, F5: K.F5, F6: K.F6,
    F7: K.F7, F8: K.F8, F9: K.F9, F10: K.F10, F11: K.F11, F12: K.F12,
    // Navigation & editing
    Enter: K.Return,
    NumpadEnter: K.Return,
    Escape: K.Escape,
    Backspace: K.Backspace,
    Tab: K.Tab,
    Space: K.Space,
    Delete: K.Delete,
    Insert: K.Insert,
    Home: K.Home,
    End: K.End,
    PageUp: K.PageUp,
    PageDown: K.PageDown,
    ArrowUp: K.Up,
    ArrowDown: K.Down,
    ArrowLeft: K.Left,
    ArrowRight: K.Right,
    // Modifiers
    ShiftLeft: K.LeftShift,
    ShiftRight: K.RightShift,
    ControlLeft: K.LeftControl,
    ControlRight: K.RightControl,
    AltLeft: K.LeftAlt,
    AltRight: K.RightAlt,
    MetaLeft: K.LeftWin,
    MetaRight: K.RightWin,
    CapsLock: K.CapsLock,
    NumLock: K.NumLock,
    ScrollLock: K.ScrollLock,
    PrintScreen: K.Print,
    Pause: K.Pause,
    // Punctuation
    Minus: K.Minus,
    Equal: K.Equal,
    BracketLeft: K.LeftBracket,
    BracketRight: K.RightBracket,
    Backslash: K.Backslash,
    Semicolon: K.Semicolon,
    Quote: K.Quote,
    Backquote: K.Grave,
    Comma: K.Comma,
    Period: K.Period,
    Slash: K.Slash,
    // Numpad
    Numpad0: K.NumPad0, Numpad1: K.NumPad1, Numpad2: K.NumPad2, Numpad3: K.NumPad3,
    Numpad4: K.NumPad4, Numpad5: K.NumPad5, Numpad6: K.NumPad6, Numpad7: K.NumPad7,
    Numpad8: K.NumPad8, Numpad9: K.NumPad9,
    NumpadAdd: K.Add,
    NumpadSubtract: K.Subtract,
    NumpadMultiply: K.Multiply,
    NumpadDivide: K.Divide,
    NumpadDecimal: K.Decimal
  };
}

const KEY_MAP = buildKeyMap();

async function releaseAllInputs() {
  if (!nut) {
    heldKeys.clear();
    heldButtons.clear();
    return;
  }
  for (const key of Array.from(heldKeys)) {
    try {
      await nut.keyboard.releaseKey(key);
    } catch (_) {}
  }
  heldKeys.clear();
  for (const btn of Array.from(heldButtons)) {
    try {
      await nut.mouse.releaseButton(btn);
    } catch (_) {}
  }
  heldButtons.clear();
}

function getNormalizedPoint(normX, normY) {
  const display = screen.getPrimaryDisplay();
  const bounds = display.bounds;
  const clampedX = Math.max(0, Math.min(1, Number(normX) || 0));
  const clampedY = Math.max(0, Math.min(1, Number(normY) || 0));
  return {
    x: Math.round(bounds.x + clampedX * (bounds.width - 1)),
    y: Math.round(bounds.y + clampedY * (bounds.height - 1))
  };
}

async function executeControlEvent(event) {
  if (!event || typeof event !== 'object') return { ok: false, reason: 'invalid_event' };
  if (!authorizedSessionToken) return { ok: false, reason: 'unauthorized' };
  if (isControlLocked) return { ok: false, reason: 'locked' };
  if (!nut) return { ok: false, reason: 'nut_unavailable', error: nutLoadError };

  try {
    switch (event.type) {
      case 'mousemove': {
        const pt = getNormalizedPoint(event.x, event.y);
        await nut.mouse.setPosition(new nut.Point(pt.x, pt.y));
        break;
      }
      case 'mousedown': {
        const pt = getNormalizedPoint(event.x, event.y);
        const btn = resolveNutButton(event.button);
        if (btn === null) break;
        await nut.mouse.setPosition(new nut.Point(pt.x, pt.y));
        await nut.mouse.pressButton(btn);
        heldButtons.add(btn);
        break;
      }
      case 'mouseup': {
        const pt = getNormalizedPoint(event.x, event.y);
        const btn = resolveNutButton(event.button);
        if (btn === null) break;
        await nut.mouse.setPosition(new nut.Point(pt.x, pt.y));
        await nut.mouse.releaseButton(btn);
        heldButtons.delete(btn);
        break;
      }
      case 'dblclick': {
        const pt = getNormalizedPoint(event.x, event.y);
        const btn = resolveNutButton(event.button);
        if (btn === null) break;
        await nut.mouse.setPosition(new nut.Point(pt.x, pt.y));
        await nut.mouse.doubleClick(btn);
        break;
      }
      case 'wheel': {
        const dy = Number(event.deltaY) || 0;
        const dx = Number(event.deltaX) || 0;
        const vSteps = Math.min(300, Math.max(0, Math.round(Math.abs(dy) * 0.8)));
        const hSteps = Math.min(300, Math.max(0, Math.round(Math.abs(dx) * 0.8)));
        if (dy > 0 && vSteps > 0) await nut.mouse.scrollDown(vSteps);
        else if (dy < 0 && vSteps > 0) await nut.mouse.scrollUp(vSteps);
        if (dx > 0 && hSteps > 0) await nut.mouse.scrollRight(hSteps);
        else if (dx < 0 && hSteps > 0) await nut.mouse.scrollLeft(hSteps);
        break;
      }
      case 'keydown': {
        const mappedKey = KEY_MAP[event.code];
        if (mappedKey !== undefined) {
          await nut.keyboard.pressKey(mappedKey);
          heldKeys.add(mappedKey);
        } else if (event.key && event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
          await nut.keyboard.type(event.key);
        }
        break;
      }
      case 'keyup': {
        const mappedKey = KEY_MAP[event.code];
        if (mappedKey !== undefined) {
          await nut.keyboard.releaseKey(mappedKey);
          heldKeys.delete(mappedKey);
        }
        break;
      }
      case 'type': {
        if (typeof event.text === 'string' && event.text.length > 0 && event.text.length <= 1024) {
          await nut.keyboard.type(event.text);
        }
        break;
      }
      case 'release-all': {
        await releaseAllInputs();
        break;
      }
      default:
        return { ok: false, reason: 'unknown_event_type' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'execution_error', error: err.message };
  }
}

function createWindow() {
  const iconPath = process.platform === 'win32'
    ? path.join(__dirname, 'assets', 'icon.ico')
    : path.join(__dirname, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 660,
    backgroundColor: '#090d16',
    title: 'MA Remote',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('enter-full-screen', () => {
    mainWindow.webContents.send('fullscreen-changed', true);
  });
  mainWindow.on('leave-full-screen', () => {
    mainWindow.webContents.send('fullscreen-changed', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  ipcMain.handle('get-init-info', () => {
    const cfg = loadConfig();
    preferredSaveFolder = cfg.saveFolder;
    return {
      installId: cfg.installId,
      deviceId: cfg.deviceId,
      deviceSecret: cfg.deviceSecret,
      password: generateSessionPassword(),
      serverUrl: cfg.serverUrl,
      saveFolder: cfg.saveFolder,
      autoSaveToFolder: cfg.autoSaveToFolder,
      platform: process.platform,
      nutAvailable: Boolean(nut),
      nutError: nutLoadError,
      localServerRunning: Boolean(localServerInstance),
      localServerPort,
      lanUrls: getLocalLanUrls(localServerPort),
      version: app.getVersion()
    };
  });

  ipcMain.handle('save-device-identity', (_, payload = {}) => {
    const updates = {};
    if (typeof payload.deviceId === 'string' && /^[A-Za-z0-9]{6,12}$/.test(payload.deviceId)) {
      updates.deviceId = payload.deviceId;
    }
    if (typeof payload.deviceSecret === 'string' && payload.deviceSecret.length >= 32) {
      updates.deviceSecret = payload.deviceSecret;
    }
    return saveConfig(updates);
  });

  ipcMain.handle('get-lan-urls', () => {
    return getLocalLanUrls(localServerPort);
  });

  ipcMain.handle('regenerate-password', () => {
    return generateSessionPassword();
  });

  ipcMain.handle('save-settings', (_, settings = {}) => {
    const updates = {};
    if (typeof settings.serverUrl === 'string' && settings.serverUrl.trim()) {
      updates.serverUrl = settings.serverUrl.trim().replace(/\/+$/, '');
    }
    if (typeof settings.autoSaveToFolder === 'boolean') {
      updates.autoSaveToFolder = settings.autoSaveToFolder;
    }
    if (typeof settings.saveFolder === 'string' && settings.saveFolder.trim()) {
      updates.saveFolder = settings.saveFolder.trim();
      preferredSaveFolder = updates.saveFolder;
    }
    return saveConfig(updates);
  });

  ipcMain.handle('copy-text', (_, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('toggle-fullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });

  ipcMain.handle('get-screen-sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 320, height: 180 }
    });
    const display = screen.getPrimaryDisplay();
    return sources.map((s) => ({
      id: s.id,
      name: s.name,
      display_id: s.display_id,
      bounds: display.bounds,
      scaleFactor: display.scaleFactor
    }));
  });

  // Authorization gate controlled exclusively by handshake result
  ipcMain.handle('set-session-authorized', async (_, { authorized, sessionToken } = {}) => {
    if (authorized && sessionToken) {
      authorizedSessionToken = String(sessionToken);
      isControlLocked = false;
      return { ok: true };
    }
    authorizedSessionToken = null;
    isControlLocked = false;
    await releaseAllInputs();
    return { ok: true };
  });

  ipcMain.handle('set-control-locked', async (_, locked) => {
    isControlLocked = Boolean(locked);
    if (isControlLocked) {
      await releaseAllInputs();
    }
    return { locked: isControlLocked };
  });

  ipcMain.handle('execute-control-event', async (_, payload = {}) => {
    if (!payload.sessionToken || payload.sessionToken !== authorizedSessionToken) {
      return { ok: false, reason: 'invalid_session_token' };
    }
    return executeControlEvent(payload.event);
  });

  // Save Folder & Save File Dialog (streaming chunks straight to disk)
  ipcMain.handle('select-save-folder', async () => {
    if (!mainWindow) return { canceled: true };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'اختر مجلد حفظ الملفات المستلمة',
      defaultPath: preferredSaveFolder || app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true };
    }
    preferredSaveFolder = result.filePaths[0];
    saveConfig({ saveFolder: preferredSaveFolder });
    return { canceled: false, folderPath: preferredSaveFolder };
  });

  ipcMain.handle('open-save-folder', async (_, folderPath) => {
    const target = folderPath && fs.existsSync(folderPath)
      ? folderPath
      : (preferredSaveFolder && fs.existsSync(preferredSaveFolder)
        ? preferredSaveFolder
        : app.getPath('downloads'));
    await shell.openPath(target);
    return true;
  });

  ipcMain.handle('show-item-in-folder', (_, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    return false;
  });

  ipcMain.handle('file-save-start', async (_, { transferId, fileName, fileSize, useAutoSave } = {}) => {
    if (!transferId) return { canceled: true, error: 'Missing transferId' };
    const safeName = sanitizeFileName(fileName);
    const baseFolder = preferredSaveFolder && fs.existsSync(preferredSaveFolder)
      ? preferredSaveFolder
      : app.getPath('downloads');

    let targetPath = '';

    if (useAutoSave) {
      // Avoid overwriting existing files silently
      const ext = path.extname(safeName);
      const stem = path.basename(safeName, ext);
      targetPath = path.join(baseFolder, safeName);
      let counter = 1;
      while (fs.existsSync(targetPath)) {
        targetPath = path.join(baseFolder, `${stem} (${counter})${ext}`);
        counter += 1;
      }
    } else {
      const dialogRes = await dialog.showSaveDialog(mainWindow, {
        title: `حفظ الملف المستلم: ${safeName}`,
        defaultPath: path.join(baseFolder, safeName),
        buttonLabel: 'حفظ'
      });
      if (dialogRes.canceled || !dialogRes.filePath) {
        return { canceled: true };
      }
      targetPath = dialogRes.filePath;
    }

    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const stream = fs.createWriteStream(targetPath);
      activeFileWrites.set(transferId, {
        stream,
        filePath: targetPath,
        bytesWritten: 0,
        expectedSize: Number(fileSize) || 0
      });
      return { canceled: false, filePath: targetPath };
    } catch (err) {
      return { canceled: true, error: err.message };
    }
  });

  ipcMain.handle('file-save-chunk', async (_, { transferId, chunk } = {}) => {
    const entry = activeFileWrites.get(transferId);
    if (!entry) return { ok: false, error: 'Transfer not active' };
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      await new Promise((resolve, reject) => {
        const canContinue = entry.stream.write(buf, (err) => {
          if (err) reject(err);
        });
        if (canContinue) resolve();
        else entry.stream.once('drain', resolve);
      });
      entry.bytesWritten += buf.length;
      return { ok: true, bytesWritten: entry.bytesWritten };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('file-save-finish', async (_, { transferId } = {}) => {
    const entry = activeFileWrites.get(transferId);
    if (!entry) return { ok: false, error: 'Transfer not found' };
    activeFileWrites.delete(transferId);
    try {
      await new Promise((resolve, reject) => {
        entry.stream.end((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      return { ok: true, filePath: entry.filePath, bytesWritten: entry.bytesWritten };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('file-save-cancel', (_, { transferId, deletePartial } = {}) => {
    const entry = activeFileWrites.get(transferId);
    if (!entry) return { ok: true };
    activeFileWrites.delete(transferId);
    try {
      entry.stream.destroy();
      if (deletePartial && entry.filePath && fs.existsSync(entry.filePath)) {
        fs.unlinkSync(entry.filePath);
      }
    } catch (_) {}
    return { ok: true };
  });

  // Optional built-in signaling server (so users can host directly from inside MA Remote too)
  ipcMain.handle('start-local-server', async (_, port) => {
    if (localServerInstance) {
      return { ok: true, running: true, port: localServerPort, url: `http://localhost:${localServerPort}` };
    }
    const targetPort = Number(port) || 3000;
    try {
      const srv = createSignalingServer({
        port: targetPort,
        host: '0.0.0.0',
        dataDir: path.join(app.getPath('userData'), 'server-data')
      });
      const info = await srv.start();
      localServerInstance = srv;
      localServerPort = info.port;
      return {
        ok: true,
        running: true,
        port: info.port,
        url: `http://localhost:${info.port}`,
        lanUrls: getLocalLanUrls(info.port)
      };
    } catch (err) {
      return { ok: false, running: false, error: err.message };
    }
  });

  ipcMain.handle('stop-local-server', async () => {
    if (localServerInstance) {
      const srv = localServerInstance;
      localServerInstance = null;
      await srv.stop();
    }
    return { ok: true, running: false };
  });
}

// Single-instance lock is optional; allow multiple instances when testing 2 windows on one PC!
app.whenReady().then(() => {
  // Handle Electron display media requests cleanly if invoked via getDisplayMedia
  if (session.defaultSession && session.defaultSession.setDisplayMediaRequestHandler) {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        callback({ video: sources[0] });
      } catch (_) {
        callback({});
      }
    });
  }

  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async () => {
  authorizedSessionToken = null;
  await releaseAllInputs();
  for (const [id, entry] of activeFileWrites.entries()) {
    try {
      entry.stream.destroy();
    } catch (_) {}
    activeFileWrites.delete(id);
  }
  if (localServerInstance) {
    try {
      await localServerInstance.stop();
    } catch (_) {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

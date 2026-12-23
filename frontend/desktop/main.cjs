const { app, BrowserWindow, dialog, ipcMain, session, shell, systemPreferences } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

let mainWindow = null;
let agentdProc = null;

function checkAgentdHealth() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:7681/healthz', { timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureAgentdRunning() {
  if (await checkAgentdHealth()) {
    return;
  }
  const binPath = app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'agentd')
    : path.join(__dirname, 'bin', 'agentd');

  if (!fs.existsSync(binPath)) {
    return;
  }

  const dataDir = path.join(app.getPath('userData'), 'agentd-data');
  fs.mkdirSync(dataDir, { recursive: true });

  const env = {
    ...process.env,
    AGENTD_BIND_ADDR: process.env.AGENTD_BIND_ADDR || '127.0.0.1:7681',
    AGENTD_DATA_DIR: dataDir,
    PATH: `${process.env.PATH || ''}:/opt/homebrew/bin:/usr/local/bin:${process.env.HOME || ''}/.npm-global/bin`,
  };

  agentdProc = spawn(binPath, [], { env, stdio: 'ignore' });
  agentdProc.on('exit', () => {
    agentdProc = null;
  });

  // Give agentd up to 1.5s to listen
  for (let i = 0; i < 10; i++) {
    if (await checkAgentdHealth()) break;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'Codex Remote',
    backgroundColor: '#F3F3F1',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const indexPath = path.join(__dirname, '..', 'dist', 'index.html');
  mainWindow.loadFile(indexPath);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  // Allow camera (including macOS Continuity Camera / iPhone camera) for QR pairing in our local window.
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'media' || permission === 'camera') return true;
    return false;
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media' || permission === 'camera') {
      if (process.platform === 'darwin' && systemPreferences.askForMediaAccess) {
        systemPreferences.askForMediaAccess('camera').then(callback).catch(() => callback(false));
        return;
      }
      callback(true);
      return;
    }
    callback(false);
  });

  ipcMain.handle('dialog:pickDirectory', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Codex 操作的工作目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return null;
    }
    return res.filePaths[0];
  });

  await ensureAgentdRunning();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  if (agentdProc) {
    agentdProc.kill('SIGTERM');
    agentdProc = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

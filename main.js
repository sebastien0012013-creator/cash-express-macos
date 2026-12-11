const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec, execFile } = require('child_process');
const http = require('http');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';

// Détection automatique des chemins en mode Dev ou après installation
const baseResourcePath = app.isPackaged
  ? path.join(process.resourcesPath, 'resources')
  : path.join(__dirname, 'resources');

const adbBinaryName = isWin ? 'adb.exe' : 'adb';
const adbPath = path.join(baseResourcePath, adbBinaryName);
const apkPath = path.join(baseResourcePath, 'cashexpress-diag.apk');

const iconFileName = isMac ? 'icon.icns' : 'icon.ico';
const iconPath = path.join(__dirname, 'build', iconFileName);
const historyFilePath = path.join(app.getPath('userData'), 'historique_diagnostics.json');

let mainWindow = null;
let currentDeviceSerial = null;
let apkInstalledForSerial = null;
let isInstalling = false;
let currentDeviceInfo = null;
let lastPulledPdfName = null;
let pollInterval = null;

// Sur macOS, s'assure que le binaire adb est exécutable
function ensureAdbExecutable() {
  if (isMac && fs.existsSync(adbPath)) {
    try {
      fs.chmodSync(adbPath, 0o755);
    } catch (e) {
      console.error('Impossible de définir chmod +x sur adb :', e);
    }
  }
}

// Gestion de l'historique persistant (JSON)
function loadHistory() {
  try {
    if (fs.existsSync(historyFilePath)) {
      return JSON.parse(fs.readFileSync(historyFilePath, 'utf8'));
    }
  } catch (e) {
    console.error('Erreur lecture historique :', e);
  }
  return [];
}

function saveToHistory(deviceInfo, pdfPath, win) {
  if (!deviceInfo) return;
  const history = loadHistory();
  const today = new Date().toLocaleString('fr-FR');
  const dateDay = today.split(' ')[0];

  const existingIndex = history.findIndex(
    item =>
      (pdfPath && item.pdfPath === pdfPath) ||
      (item.model === deviceInfo.model &&
        item.imei === deviceInfo.imei &&
        item.date.startsWith(dateDay))
  );

  const entry = {
    date: today,
    brand: deviceInfo.brand || 'ANDROID',
    model: deviceInfo.model || 'Inconnu',
    imei: deviceInfo.imei || 'Non renseigné',
    os: deviceInfo.os || '',
    ram: deviceInfo.ram || '',
    pdfPath: pdfPath || (existingIndex !== -1 ? history[existingIndex].pdfPath : null)
  };

  if (existingIndex !== -1) {
    history[existingIndex] = entry;
  } else {
    history.unshift(entry);
  }

  fs.writeFileSync(historyFilePath, JSON.stringify(history, null, 2), 'utf8');
  if (win && !win.isDestroyed()) {
    win.webContents.send('history-updated', history);
  }
}

// Ponts IPC pour l'interface HTML
ipcMain.handle('get-history', () => loadHistory());
ipcMain.on('open-pdf', (event, pdfPath) => {
  if (pdfPath && fs.existsSync(pdfPath)) {
    shell.openPath(pdfPath);
  }
});
ipcMain.on('clear-history', (event) => {
  fs.writeFileSync(historyFilePath, '[]', 'utf8');
  event.sender.send('history-updated', []);
});

// Serveur API pour envoyer les données au téléphone
function startDiagnosticServer() {
  http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });

    if (req.url === '/api/device' && currentDeviceInfo) {
      res.end(JSON.stringify({ connected: true, data: currentDeviceInfo }));
    } else {
      res.end(JSON.stringify({ connected: false }));
    }
  }).listen(8080, '127.0.0.1', () => console.log('Serveur API PC en écoute sur le port 8080'));
}

function getStandardCapacity(gb) {
  if (gb <= 12) return 8; if (gb <= 24) return 16; if (gb <= 45) return 32;
  if (gb <= 80) return 64; if (gb <= 150) return 128; if (gb <= 300) return 256;
  if (gb <= 600) return 512; return 1024;
}

// Récupère automatiquement le dernier rapport PDF depuis le téléphone vers l'ordinateur
function pullLatestPdfFromPhone(serial, win) {
  const shellCmd = isWin
    ? `"${adbPath}" -s ${serial} shell "ls -t /sdcard/Documents/CashExpress/*.pdf /sdcard/Documents/*.pdf 2>/dev/null | head -n 1"`
    : `"${adbPath}" -s ${serial} shell 'ls -t /sdcard/Documents/CashExpress/*.pdf /sdcard/Documents/*.pdf 2>/dev/null | head -n 1'`;

  exec(shellCmd, (err, stdout) => {
    if (err || !stdout) return;

    const remotePdfPath = stdout.trim().replace(/\r/g, '');
    if (!remotePdfPath || !remotePdfPath.endsWith('.pdf')) return;

    const fileName = path.basename(remotePdfPath);
    if (fileName === lastPulledPdfName) return;

    const localDir = path.join(app.getPath('downloads'), 'Rapports_CashExpress');
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }

    const localPdfPath = path.join(localDir, fileName);

    execFile(adbPath, ['-s', serial, 'pull', remotePdfPath, localPdfPath], (pullErr) => {
      if (!pullErr && fs.existsSync(localPdfPath)) {
        lastPulledPdfName = fileName;
        console.log('Rapport PDF rapatrié :', localPdfPath);

        saveToHistory(currentDeviceInfo, localPdfPath, win);
        if (win && !win.isDestroyed()) {
          win.webContents.send('pdf-pulled', localPdfPath);
        }
        shell.openPath(localPdfPath);
      }
    });
  });
}

function startPolling(win) {
  if (pollInterval) clearInterval(pollInterval);

  pollInterval = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (!fs.existsSync(adbPath)) return;

    execFile(adbPath, ['devices'], (errAndroid, stdoutAndroid) => {
      if (!errAndroid && stdoutAndroid) {
        const lines = stdoutAndroid.split('\n').map(line => line.trim());
        const deviceLine = lines.find(line => line.includes('\tdevice') || line.includes('   device'));

        if (deviceLine) {
          const serial = deviceLine.split(/\s+/)[0];
          if (serial) {
            currentDeviceSerial = serial;

            // 1. INSTALLATION AUTOMATIQUE DE L'APK
            if (apkInstalledForSerial !== serial && !isInstalling && fs.existsSync(apkPath)) {
              isInstalling = true;
              execFile(adbPath, ['-s', serial, 'install', '-r', apkPath], (errInstall) => {
                if (!errInstall) {
                  apkInstalledForSerial = serial;
                }
                isInstalling = false;
              });
            }

            // 2. EXTRACTION DES CARACTÉRISTIQUES ET RAPATRIEMENT DU PDF VIA ADB
            if (!isInstalling) {
              execFile(adbPath, ['-s', serial, 'reverse', 'tcp:8080', 'tcp:8080'], () => {});

              const infoCmd = isWin
                ? `"${adbPath}" -s ${serial} shell "getprop; cat /proc/meminfo"`
                : `"${adbPath}" -s ${serial} shell 'getprop; cat /proc/meminfo'`;

              exec(infoCmd, (errInfos, stdoutInfos) => {
                const getVal = (key) => {
                  const match = stdoutInfos ? stdoutInfos.match(new RegExp(`\\[${key}\\]: \\[(.*?)\\]`)) : null;
                  return match ? match[1] : '';
                };

                let ramDisplay = '?';
                const imeiAuto = getVal('persist.radio.imei') || getVal('ro.ril.oem.imei') || '';

                if (stdoutInfos) {
                  const memMatch = stdoutInfos.match(/MemTotal:\s+(\d+)\s+kB/i);
                  if (memMatch) {
                    ramDisplay = getStandardCapacity(parseInt(memMatch[1], 10) / (1024 * 1024)) + ' Go';
                  }
                }

                const model = getVal('ro.product.model');
                const brand = getVal('ro.product.brand').toUpperCase();
                const os = getVal('ro.build.version.release');
                const cpu = getVal('ro.hardware') || getVal('ro.board.platform');

                currentDeviceInfo = {
                  model: model,
                  imei: imeiAuto,
                  brand: brand,
                  os: 'Android ' + os,
                  cpu: cpu,
                  ram: ramDisplay
                };

                if (win && !win.isDestroyed()) {
                  win.webContents.send('device-auto-detected', currentDeviceInfo);
                }
                saveToHistory(currentDeviceInfo, null, win);
                pullLatestPdfFromPhone(serial, win);
              });
            }
            return;
          }
        } else {
          if (currentDeviceSerial !== null && !isInstalling) {
            currentDeviceSerial = null;
            apkInstalledForSerial = null;
            currentDeviceInfo = null;
            lastPulledPdfName = null;
            if (win && !win.isDestroyed()) {
              win.webContents.send('device-disconnected');
            }
          }
        }
      }
    });
  }, 3000);
}

function createWindow() {
  ensureAdbExecutable();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: !isMac && fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'www', 'index.html'));
  mainWindow.setMenuBarVisibility(false);

  startPolling(mainWindow);
}

app.whenReady().then(() => {
  startDiagnosticServer();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
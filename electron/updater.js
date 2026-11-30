// Automatic updates from the GitHub Releases page.
// - Windows: electron-updater downloads the new installer in the background and installs it on restart.
// - Mac: our own updater (mac-update.js), because Apple's requires a paid Developer ID.
// Updates never restart the app while a stream is live or about to start.
import { app, dialog, Notification, net } from 'electron';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as mac from './mac-update.js';

const REPO = 'fizoccct-creator/multistream-scheduler';
const MAC_ASSET = 'Multistream-Scheduler-Mac.dmg';
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 60 * 1000;
const QUIET_BEFORE_START_MS = 20 * 60 * 1000; // don't restart this close to a scheduled stream

const isMac = process.platform === 'darwin';
let opts = null; // { isBusy, beforeRestart, onChange }
let status = { state: 'idle', version: null, error: null }; // idle | checking | downloading | ready | error
let readyPrompted = null;
let macStaged = null; // path of the downloaded new Mac app
let macSwapScheduled = false;
let winUpdater = null;

const setStatus = (patch) => {
  status = { ...status, ...patch };
  opts?.onChange?.(status);
};
export const getStatus = () => status;

// True when a stream is running or one starts soon.
export function streamsBusy(jobs) {
  const soon = Date.now() + QUIET_BEFORE_START_MS;
  return jobs.some((j) => ['live', 'starting'].includes(j.status) || (j.status === 'scheduled' && Date.parse(j.startAt) < soon));
}

export function initUpdater(options) {
  opts = options;
  if (!app.isPackaged) return; // updates only apply to the installed app
  if (!isMac) {
    const require = createRequire(import.meta.url);
    winUpdater = require('electron-updater').autoUpdater;
    winUpdater.autoDownload = true;
    winUpdater.autoInstallOnAppQuit = true; // "Later" = installed the next time the app quits
    winUpdater.on('checking-for-update', () => setStatus({ state: 'checking', error: null }));
    winUpdater.on('update-available', (info) => setStatus({ state: 'downloading', version: info.version }));
    winUpdater.on('update-not-available', () => setStatus({ state: 'idle' }));
    winUpdater.on('update-downloaded', (info) => { setStatus({ state: 'ready', version: info.version }); promptWhenFree(); });
    winUpdater.on('error', (err) => setStatus({ state: 'error', error: err.message }));
  }
  setTimeout(() => check(false), FIRST_CHECK_MS);
  setInterval(() => check(false), CHECK_EVERY_MS);
  setInterval(promptWhenFree, 5 * 60 * 1000); // an update that waited for a stream to end
}

// manual=true when the user clicked "Check for updates…": always show the result.
export async function check(manual) {
  if (!app.isPackaged) {
    if (manual) dialog.showMessageBox({ message: 'Updates only work in the installed app.' });
    return;
  }
  if (status.state === 'checking' || status.state === 'downloading') {
    if (manual) dialog.showMessageBox({ message: 'Already checking for an update…' });
    return;
  }
  if (status.state === 'ready') {
    if (manual) {
      readyPrompted = null;
      promptWhenFree(true);
    }
    return;
  }
  try {
    if (isMac) await checkMac();
    else await winUpdater.checkForUpdates();
    if (!manual) return;
    if (status.state === 'idle') dialog.showMessageBox({ message: "You're up to date", detail: `Multistream Scheduler ${app.getVersion()} is the newest version.` });
    else if (status.state === 'downloading') dialog.showMessageBox({ message: `Downloading version ${status.version}…`, detail: "You'll be asked to restart when it's ready." });
  } catch (err) {
    setStatus({ state: 'error', error: err.message });
    if (manual) dialog.showMessageBox({ type: 'warning', message: 'Could not check for updates', detail: err.message });
  }
}

async function checkMac() {
  setStatus({ state: 'checking', error: null });
  const update = await mac.findUpdate({
    feedUrl: `https://api.github.com/repos/${REPO}/releases/latest`,
    currentVersion: app.getVersion(),
    assetName: MAC_ASSET,
    fetchFn: (url, init) => net.fetch(url, init),
  });
  if (!update) return setStatus({ state: 'idle' });
  const reason = mac.cannotInstallReason(mac.currentBundle(app.getPath('exe')));
  if (reason) {
    setStatus({ state: 'error', version: update.version, error: reason });
    throw new Error(`Version ${update.version} is available, but it can't be installed automatically. ${reason}`);
  }
  setStatus({ state: 'downloading', version: update.version });
  // Run the download in the background; a manual check returns right away with "Downloading…".
  mac.downloadAndStage(update, { workDir: path.join(app.getPath('userData'), 'update'), appName: app.getName(), fetchFn: (url, init) => net.fetch(url, init) })
    .then((staged) => {
      macStaged = staged;
      setStatus({ state: 'ready' });
      promptWhenFree();
    })
    .catch((err) => setStatus({ state: 'error', error: err.message }));
}

async function promptWhenFree(force = false) {
  if (status.state !== 'ready' || (!force && readyPrompted === status.version)) return;
  if (opts.isBusy()) return; // ask again after the stream
  readyPrompted = status.version;
  const { response } = await dialog.showMessageBox({
    type: 'info',
    buttons: ['Restart now', 'Later'],
    defaultId: 0,
    cancelId: 1,
    message: `Version ${status.version} is ready to install`,
    detail: 'The app restarts in a few seconds. Choose Later to install it the next time you quit the app.',
  });
  if (response === 0) installNow();
}

export function installNow() {
  if (status.state !== 'ready') return;
  if (opts.isBusy()) {
    dialog.showMessageBox({ type: 'warning', message: 'A stream is live or starting soon', detail: 'The update will be offered again after it ends.' });
    return;
  }
  opts.beforeRestart(); // lets the app quit without its "are you sure?" prompt
  if (isMac) {
    scheduleMacSwap(true);
    app.quit();
  } else {
    winUpdater.quitAndInstall(true, true); // silent install, reopen afterwards
  }
}

// Called when the app quits normally: a downloaded Mac update is installed then (Windows does this itself).
export function onQuit() {
  if (isMac && status.state === 'ready') scheduleMacSwap(false);
}

function scheduleMacSwap(relaunch) {
  if (macSwapScheduled || !macStaged) return;
  macSwapScheduled = true;
  mac.scheduleSwap({
    pid: process.pid,
    bundle: mac.currentBundle(app.getPath('exe')),
    staged: macStaged,
    relaunch,
    logFile: path.join(app.getPath('userData'), 'update.log'),
  });
}

// Shown once a version is installed, so you know the update worked.
export function announceIfUpdated(lastVersion, saveVersion) {
  const now = app.getVersion();
  if (lastVersion && mac.compareVersions(now, lastVersion) > 0) {
    new Notification({ title: `Updated to version ${now}`, body: 'Multistream Scheduler is up to date.' }).show();
  }
  if (lastVersion !== now) saveVersion(now);
}

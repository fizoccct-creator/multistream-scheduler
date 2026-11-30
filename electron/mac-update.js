// Mac self-update without a paid Apple Developer ID.
// Apple's built-in updater (Squirrel.Mac) only accepts Developer-ID-signed apps, so instead we:
//   1. ask GitHub for the latest release,
//   2. download its DMG (files downloaded by the app itself get no quarantine flag),
//   3. copy the new app out of the DMG into a staging folder,
//   4. after the app quits, a small script swaps the old app for the new one and reopens it.
// No Electron imports here, so this file can be tested with plain Node.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 120000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.trim())));
});

export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// Returns { version, url, size, sha256 } when GitHub has a newer Mac installer, otherwise null.
// fetchFn lets the app pass Electron's net.fetch, which follows the computer's proxy settings.
export async function findUpdate({ feedUrl, currentVersion, assetName, fetchFn = fetch }) {
  const res = await fetchFn(feedUrl, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'multistream-scheduler-updater' } });
  if (!res.ok) throw new Error(`Could not check for updates (GitHub said ${res.status}).`);
  const release = await res.json();
  const version = String(release.tag_name || '').replace(/^v/, '');
  if (!version || release.draft || release.prerelease || compareVersions(version, currentVersion) <= 0) return null;
  const asset = (release.assets || []).find((a) => a.name === assetName);
  if (!asset) return null; // a release without a Mac installer (yet): try again later
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset.digest || '')?.[1] || null;
  return { version, url: asset.browser_download_url, size: asset.size, sha256 };
}

// Downloads the DMG and copies the app out of it. Returns the path of the staged .app.
export async function downloadAndStage(update, { workDir, appName, fetchFn = fetch }) {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const dmg = path.join(workDir, 'update.dmg');
  const mount = path.join(workDir, 'mnt');
  const staged = path.join(workDir, 'staged', `${appName}.app`);

  const res = await fetchFn(update.url, { headers: { 'user-agent': 'multistream-scheduler-updater' } });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}).`);
  const hash = crypto.createHash('sha256');
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => hash.update(chunk));
  await pipeline(body, fs.createWriteStream(dmg));
  const got = hash.digest('hex');
  if (update.sha256 && got !== update.sha256) throw new Error('The downloaded update was damaged (checksum did not match).');
  if (update.size && fs.statSync(dmg).size !== update.size) throw new Error('The downloaded update is incomplete.');

  fs.mkdirSync(mount, { recursive: true });
  await run('hdiutil', ['attach', '-nobrowse', '-noautoopen', '-readonly', '-mountpoint', mount, dmg]);
  try {
    const appDir = fs.readdirSync(mount).find((f) => f.endsWith('.app'));
    if (!appDir) throw new Error('The update has no app inside.');
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    await run('ditto', [path.join(mount, appDir), staged]);
  } finally {
    await run('hdiutil', ['detach', mount, '-force']).catch(() => {});
  }
  fs.rmSync(dmg, { force: true });

  const version = await run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(staged, 'Contents', 'Info.plist')]);
  if (compareVersions(version, update.version) !== 0) throw new Error(`The update contains version ${version}, expected ${update.version}.`);
  await run('codesign', ['--verify', '--deep', staged]); // catches a corrupted copy
  return staged;
}

// The installed .app folder this process runs from, e.g. /Applications/Multistream Scheduler.app
export function currentBundle(exePath) {
  const bundle = path.resolve(exePath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

// Why the app can't replace itself, or null if it can.
export function cannotInstallReason(bundle) {
  if (!bundle) return 'This copy is not running as an installed app.';
  if (bundle.startsWith('/Volumes/')) return 'The app is running from the installer window. Drag it to Applications first.';
  if (bundle.includes('/AppTranslocation/')) return 'macOS is running the app from a temporary location. Move it to Applications, open it from there, then try again.';
  try {
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
  } catch {
    return `No permission to replace the app in ${path.dirname(bundle)}.`;
  }
  return null;
}

// Starts a detached script that waits for this app to exit, swaps in the new version
// (putting the old one back if anything fails) and optionally reopens it.
export function scheduleSwap({ pid, bundle, staged, relaunch, logFile }) {
  const script = path.join(path.dirname(path.dirname(staged)), 'swap.sh');
  fs.writeFileSync(script, `#!/bin/sh
OLD="$1"; NEW="$2"; PID="$3"; RELAUNCH="$4"
while kill -0 "$PID" 2>/dev/null; do sleep 0.5; done
sleep 1
rm -rf "$OLD.previous"
if mv "$OLD" "$OLD.previous" && ditto "$NEW" "$OLD"; then
  rm -rf "$OLD.previous" "$NEW"
  echo "$(date) updated $OLD"
else
  rm -rf "$OLD"; mv "$OLD.previous" "$OLD"
  echo "$(date) update failed, kept the old version"
fi
xattr -dr com.apple.quarantine "$OLD" 2>/dev/null
[ "$RELAUNCH" = "1" ] && open "$OLD"
`, { mode: 0o755 });
  const out = fs.openSync(logFile, 'a');
  const child = spawn('/bin/sh', [script, bundle, staged, String(pid), relaunch ? '1' : '0'], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
}

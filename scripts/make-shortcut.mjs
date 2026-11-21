// Creates an "Agent Widget" shortcut on the desktop, with the app icon.
//
//   node scripts/make-shortcut.mjs                 desktop shortcut (what `npm run shortcut` does)
//   node scripts/make-shortcut.mjs --start-menu    also add it to the Start menu, so the
//                                                  widget can be found by typing its name
//
// The shortcut starts this folder's Electron with this folder as the app, the same thing
// `npm run widget` does. A shortcut started from Explorer does not carry the VS Code
// variables, so nothing needs removing. If the widget is already running, the shortcut
// shows it. Run this again if the project folder moves. An existing shortcut is replaced.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const icon = path.join(root, 'assets', 'icon.ico');

if (process.platform !== 'win32') {
  console.error('Shortcuts are only made on Windows.');
  process.exit(1);
}
for (const [file, fix] of [
  [String(electron), 'npm install'],
  [path.join(root, 'dist', 'desktop', 'main.js'), 'npm run build'],
  [icon, 'npm run icons'],
]) {
  if (!fs.existsSync(file)) {
    console.error(`Missing ${file}. Run: ${fix}`);
    process.exit(1);
  }
}

// Special folder names for [Environment]::GetFolderPath. These also find a desktop that
// OneDrive has moved.
const folders = ['Desktop', ...(process.argv.includes('--start-menu') ? ['Programs'] : [])];

// The paths go in as environment variables, so no quoting of them is needed in the script.
const script = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in $env:AW_FOLDERS.Split('|')) {
  $file = Join-Path ([Environment]::GetFolderPath($folder)) 'Agent Widget.lnk'
  $link = $shell.CreateShortcut($file)
  $link.TargetPath = $env:AW_TARGET
  $link.Arguments = '"' + $env:AW_APP + '"'
  $link.WorkingDirectory = $env:AW_APP
  $link.IconLocation = $env:AW_ICON + ',0'
  $link.Description = 'Shows what your AI coding agents are doing'
  $link.Save()
  Write-Output $file
}
`;

const result = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  {
    env: { ...process.env, AW_FOLDERS: folders.join('|'), AW_TARGET: String(electron), AW_APP: root, AW_ICON: icon },
    encoding: 'utf8',
  },
);
if (result.status !== 0) {
  console.error(result.stderr || result.error?.message || 'PowerShell failed');
  process.exit(1);
}
for (const file of result.stdout.split(/\r?\n/).filter(Boolean)) console.log(`Created ${file}`);

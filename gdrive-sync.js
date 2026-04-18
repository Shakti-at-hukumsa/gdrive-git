#!/usr/bin/env node

/**
 * GDrive-Git: Git-like version control backed by Google Drive
 * Auto-syncs every 6 hours, tracks changes, supports .gdriveignore
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const readline = require('readline');

// ─── Config paths ──────────────────────────────────────────────────────────
const HOME = process.env.USERPROFILE || process.env.HOME || '';
const CONFIG_DIR = path.join(HOME, '.gdrive-git');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const TOKEN_FILE = path.join(CONFIG_DIR, 'token.json');
const CREDENTIALS_FILE = path.join(CONFIG_DIR, 'credentials.json');
const IGNORE_FILENAME = '.gdriveignore';

// ─── Default ignored folders/patterns (always ignored) ────────────────────
const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  '.svn',
  '__pycache__',
  '.DS_Store',
  'Thumbs.db',
  '.gdrive-git',
  '*.log',
  '*.tmp',
  '*.temp',
  'dist',
  'build',
  '.env',
  '.env.local',
];

// ─── Load config ───────────────────────────────────────────────────────────
function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// ─── .gdriveignore parser ──────────────────────────────────────────────────
function loadIgnorePatterns(rootDir) {
  const patterns = [...DEFAULT_IGNORE];
  const ignoreFile = path.join(rootDir, IGNORE_FILENAME);
  if (fs.existsSync(ignoreFile)) {
    const lines = fs.readFileSync(ignoreFile, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        patterns.push(trimmed);
      }
    }
  }
  return patterns;
}

function isIgnored(filePath, rootDir, patterns) {
  const relative = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const parts = relative.split('/');

  for (const pattern of patterns) {
    // Exact folder/file name match at any depth
    if (!pattern.includes('/') && !pattern.includes('*')) {
      if (parts.includes(pattern)) return true;
    }
    // Wildcard pattern (e.g., *.log)
    if (pattern.startsWith('*')) {
      const ext = pattern.slice(1);
      if (relative.endsWith(ext)) return true;
    }
    // Starts-with match
    if (relative.startsWith(pattern)) return true;
    // Direct name match
    if (path.basename(filePath) === pattern) return true;
  }
  return false;
}

// ─── File hashing ──────────────────────────────────────────────────────────
function hashFile(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

// ─── Snapshot: records hash of every tracked file ─────────────────────────
function buildSnapshot(dir, patterns) {
  const snapshot = {};

  function walk(current) {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }

    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (isIgnored(full, dir, patterns)) continue;

      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(dir, full).replace(/\\/g, '/');
        snapshot[rel] = hashFile(full);
      }
    }
  }

  walk(dir);
  return snapshot;
}

// ─── Diff two snapshots ────────────────────────────────────────────────────
function diffSnapshots(oldSnap, newSnap) {
  const added = [], modified = [], deleted = [];

  for (const [file, hash] of Object.entries(newSnap)) {
    if (!oldSnap[file]) added.push(file);
    else if (oldSnap[file] !== hash) modified.push(file);
  }

  for (const file of Object.keys(oldSnap)) {
    if (!newSnap[file]) deleted.push(file);
  }

  return { added, modified, deleted };
}

// ─── Google Drive API wrapper ──────────────────────────────────────────────
const { google } = require('googleapis');

async function getAuthClient() {
  if (!fs.existsSync(CREDENTIALS_FILE)) {
    throw new Error(
      'credentials.json not found!\nRun: node gdrive-sync.js setup'
    );
  }

  const creds = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
  const { client_secret, client_id, redirect_uris } =
    creds.installed || creds.web;

  const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris[0]
  );

  if (fs.existsSync(TOKEN_FILE)) {
    const token = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    oAuth2Client.setCredentials(token);

    // Auto-refresh if expired
    oAuth2Client.on('tokens', (tokens) => {
      const existing = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
      const merged = { ...existing, ...tokens };
      fs.writeFileSync(TOKEN_FILE, JSON.stringify(merged, null, 2));
    });

    return oAuth2Client;
  }

  // Need to authorize
  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/drive'],
  });

  console.log('\n🔑 Authorize GDrive-Git by visiting:\n');
  console.log('  ' + authUrl + '\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const code = await new Promise((resolve) =>
    rl.question('Paste the authorization code here: ', (ans) => {
      rl.close();
      resolve(ans.trim());
    })
  );

  const { tokens } = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokens);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2));
  console.log('✅ Token saved!\n');
  return oAuth2Client;
}

// ─── GDrive helpers ────────────────────────────────────────────────────────
async function findOrCreateFolder(drive, name, parentId = null) {
  const q = parentId
    ? `name='${name}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`
    : `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;

  const res = await drive.files.list({
    q,
    fields: 'files(id, name)',
    spaces: 'drive',
  });

  if (res.data.files.length > 0) return res.data.files[0].id;

  const folder = await drive.files.create({
    requestBody: {
      name, 
      mimeType: 'application/vnd.google-apps.folder',
      parents: parentId ? [parentId] : [],
    },
    fields: 'id',
  });
  return folder.data.id;
}

async function uploadFile(drive, localPath, driveParentId, fileName) {
  const mimeType = 'application/octet-stream';
  const media = { mimeType, body: fs.createReadStream(localPath) };

  // Check if file already exists
  const q = `name='${fileName}' and '${driveParentId}' in parents and trashed=false`;
  const existing = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });

  if (existing.data.files.length > 0) {
    // Update existing file
    await drive.files.update({
      fileId: existing.data.files[0].id,
      media,
    });
    return existing.data.files[0].id;
  } else {
    // Create new file
    const res = await drive.files.create({
      requestBody: { name: fileName, parents: [driveParentId] },
      media,
      fields: 'id',
    });
    return res.data.id;
  }
}

async function deleteFileByName(drive, fileName, driveParentId) {
  const q = `name='${fileName}' and '${driveParentId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });
  for (const f of res.data.files) {
    await drive.files.delete({ fileId: f.id });
  }
}

// ─── Ensure nested folder path on Drive ───────────────────────────────────
async function ensureDrivePath(drive, parts, rootFolderId) {
  let parentId = rootFolderId;
  for (const part of parts) {
    parentId = await findOrCreateFolder(drive, part, parentId);
  }
  return parentId;
}

// ─── Version manifest (stored on Drive) ───────────────────────────────────
async function loadManifest(drive, metaFolderId) {
  const q = `name='manifest.json' and '${metaFolderId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });
  if (res.data.files.length === 0) return { versions: [], snapshot: {} };

  const content = await drive.files.get(
    { fileId: res.data.files[0].id, alt: 'media' },
    { responseType: 'text' }
  );
  return JSON.parse(content.data);
}

async function saveManifest(drive, metaFolderId, manifest) {
  const { Readable } = require('stream');
  const json = JSON.stringify(manifest, null, 2);
  const stream = Readable.from([json]);

  const q = `name='manifest.json' and '${metaFolderId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });

  if (res.data.files.length > 0) {
    await drive.files.update({
      fileId: res.data.files[0].id,
      media: { mimeType: 'application/json', body: stream },
    });
  } else {
    await drive.files.create({
      requestBody: { name: 'manifest.json', parents: [metaFolderId] },
      media: { mimeType: 'application/json', body: stream },
    });
  }
}

// ─── CORE SYNC ─────────────────────────────────────────────────────────────
async function sync(options = {}) {
  const cfg = loadConfig();
  const watchDirs = cfg.watchDirs || [];

  if (watchDirs.length === 0) {
    console.log('⚠️  No directories tracked. Run: node gdrive-sync.js add <path>');
    return;
  }

  console.log(`\n🚀 GDrive-Git Sync — ${new Date().toLocaleString()}`);
  console.log('─'.repeat(50));

  const auth = await getAuthClient();
  const drive = google.drive({ version: 'v3', auth });

  // Root folder on Drive
  const rootFolderId = await findOrCreateFolder(drive, 'GDrive-Git-Backup');
  const metaFolderId = await findOrCreateFolder(drive, '.gdrive-git-meta', rootFolderId);

  let manifest = await loadManifest(drive, metaFolderId);
  let totalAdded = 0, totalModified = 0, totalDeleted = 0;

  for (const watchDir of watchDirs) {
    if (!fs.existsSync(watchDir)) {
      console.log(`⚠️  Skipping (not found): ${watchDir}`);
      continue;
    }

    const dirName = path.basename(watchDir);
    console.log(`\n📁 Syncing: ${watchDir}`);

    const patterns = loadIgnorePatterns(watchDir);
    const newSnapshot = buildSnapshot(watchDir, patterns);
    const oldSnapshot = manifest.snapshot[watchDir] || {};
    const diff = diffSnapshots(oldSnapshot, newSnapshot);

    const { added, modified, deleted } = diff;
    const changes = added.length + modified.length + deleted.length;

    if (changes === 0) {
      console.log('  ✓ No changes detected');
      continue;
    }

    console.log(`  📊 Changes: +${added.length} added, ~${modified.length} modified, -${deleted.length} deleted`);

    // Drive folder for this directory
    const dirFolderId = await findOrCreateFolder(drive, dirName, rootFolderId);

    // Upload added & modified
    for (const relPath of [...added, ...modified]) {
      const localFull = path.join(watchDir, relPath);
      const parts = relPath.split('/');
      const fileName = parts.pop();
      
      let parentId = dirFolderId;
      if (parts.length > 0) {
        parentId = await ensureDrivePath(drive, parts, dirFolderId);
      }

      process.stdout.write(`  ⬆️  ${relPath}...`);
      try {
        await uploadFile(drive, localFull, parentId, fileName);
        console.log(' ✓');
      } catch (e) {
        console.log(` ✗ (${e.message})`);
      }
    }

    // Handle deleted files
    for (const relPath of deleted) {
      const parts = relPath.split('/');
      const fileName = parts.pop();
      let parentId = dirFolderId;
      if (parts.length > 0) {
        try { parentId = await ensureDrivePath(drive, parts, dirFolderId); } catch { continue; }
      }
      process.stdout.write(`  🗑️  ${relPath}...`);
      try {
        await deleteFileByName(drive, fileName, parentId);
        console.log(' ✓');
      } catch (e) {
        console.log(` ✗ (${e.message})`);
      }
    }

    // Record version commit
    const versionEntry = {
      timestamp: new Date().toISOString(),
      directory: watchDir,
      added: added.length,
      modified: modified.length,
      deleted: deleted.length,
      files: { added, modified, deleted },
    };

    if (!manifest.versions) manifest.versions = [];
    manifest.versions.push(versionEntry);

    // Keep last 100 versions
    if (manifest.versions.length > 100) {
      manifest.versions = manifest.versions.slice(-100);
    }

    // Update snapshot
    if (!manifest.snapshot) manifest.snapshot = {};
    manifest.snapshot[watchDir] = newSnapshot;

    totalAdded += added.length;
    totalModified += modified.length;
    totalDeleted += deleted.length;
  }

  await saveManifest(drive, metaFolderId, manifest);

  console.log('\n─'.repeat(50));
  console.log(`✅ Sync complete! +${totalAdded} added, ~${totalModified} modified, -${totalDeleted} deleted`);
  console.log(`📅 Next auto-sync in 6 hours\n`);
}

// ─── STATUS ────────────────────────────────────────────────────────────────
async function status() {
  const cfg = loadConfig();
  const watchDirs = cfg.watchDirs || [];

  console.log('\n📊 GDrive-Git Status');
  console.log('─'.repeat(40));

  if (watchDirs.length === 0) {
    console.log('No directories tracked.\nRun: node gdrive-sync.js add <path>');
    return;
  }

  for (const watchDir of watchDirs) {
    if (!fs.existsSync(watchDir)) {
      console.log(`⚠️  [MISSING] ${watchDir}`);
      continue;
    }

    const patterns = loadIgnorePatterns(watchDir);
    const snapshot = buildSnapshot(watchDir, patterns);
    const fileCount = Object.keys(snapshot).length;
    console.log(`\n📁 ${watchDir}`);
    console.log(`   Files tracked: ${fileCount}`);

    // Check ignore file
    const ignoreFile = path.join(watchDir, IGNORE_FILENAME);
    if (fs.existsSync(ignoreFile)) {
      const lines = fs.readFileSync(ignoreFile, 'utf8').split('\n')
        .filter(l => l.trim() && !l.startsWith('#'));
      console.log(`   Custom ignores: ${lines.join(', ')}`);
    }
  }

  console.log('\n📋 Tracked directories:');
  watchDirs.forEach(d => console.log(`  • ${d}`));
}

// ─── LOG (version history) ─────────────────────────────────────────────────
async function log() {
  let auth, drive, manifest;
  try {
    auth = await getAuthClient();
    drive = google.drive({ version: 'v3', auth });
    const rootFolderId = await findOrCreateFolder(drive, 'GDrive-Git-Backup');
    const metaFolderId = await findOrCreateFolder(drive, '.gdrive-git-meta', rootFolderId);
    manifest = await loadManifest(drive, metaFolderId);
  } catch (e) {
    console.error('Could not connect to Drive:', e.message);
    return;
  }

  const versions = (manifest.versions || []).slice().reverse();
  console.log('\n📜 GDrive-Git Log (most recent first)');
  console.log('─'.repeat(50));

  if (versions.length === 0) {
    console.log('No commits yet. Run: node gdrive-sync.js sync');
    return;
  }

  for (const v of versions.slice(0, 20)) {
    const d = new Date(v.timestamp);
    console.log(`\n🕐 ${d.toLocaleString()}`);
    console.log(`   📁 ${v.directory}`);
    console.log(`   +${v.added} added  ~${v.modified} modified  -${v.deleted} deleted`);
    if (v.files?.added?.length)    console.log(`   Added:    ${v.files.added.slice(0,3).join(', ')}${v.files.added.length>3?'...':''}`);
    if (v.files?.modified?.length) console.log(`   Modified: ${v.files.modified.slice(0,3).join(', ')}${v.files.modified.length>3?'...':''}`);
    if (v.files?.deleted?.length)  console.log(`   Deleted:  ${v.files.deleted.slice(0,3).join(', ')}${v.files.deleted.length>3?'...':''}`);
  }

  console.log(`\nTotal commits: ${versions.length}`);
}

// ─── ADD DIRECTORY ─────────────────────────────────────────────────────────
function addDirectory(dirPath) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    console.error(`❌ Directory not found: ${resolved}`);
    process.exit(1);
  }

  const cfg = loadConfig();
  if (!cfg.watchDirs) cfg.watchDirs = [];

  if (cfg.watchDirs.includes(resolved)) {
    console.log(`Already tracking: ${resolved}`);
    return;
  }

  cfg.watchDirs.push(resolved);
  saveConfig(cfg);
  console.log(`✅ Now tracking: ${resolved}`);
  console.log(`💡 Create ${IGNORE_FILENAME} in that folder to ignore specific items.`);
}

function removeDirectory(dirPath) {
  const resolved = path.resolve(dirPath);
  const cfg = loadConfig();
  cfg.watchDirs = (cfg.watchDirs || []).filter(d => d !== resolved);
  saveConfig(cfg);
  console.log(`✅ Removed: ${resolved}`);
}

// ─── SETUP ─────────────────────────────────────────────────────────────────
async function setup() {
  console.log('\n🛠️  GDrive-Git Setup');
  console.log('─'.repeat(40));
  console.log('\nStep 1: Go to https://console.cloud.google.com/');
  console.log('Step 2: Create a project → Enable Google Drive API');
  console.log('Step 3: Create OAuth 2.0 credentials (Desktop app)');
  console.log(`Step 4: Download credentials.json → save to ${CREDENTIALS_FILE}\n`);

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const cfg = loadConfig();
  if (!cfg.watchDirs) cfg.watchDirs = [];
  saveConfig(cfg);

  if (!fs.existsSync(CREDENTIALS_FILE)) {
    console.log(`⚠️  Place credentials.json at:\n   ${CREDENTIALS_FILE}`);
    console.log('\nThen run again to authenticate.');
    return;
  }

  try {
    await getAuthClient();
    console.log('✅ Authentication successful!');
    console.log('\nNext steps:');
    console.log('  node gdrive-sync.js add C:\\MyProject');
    console.log('  node gdrive-sync.js sync');
    console.log('  node gdrive-sync.js schedule   (auto every 6h)');
  } catch (e) {
    console.error('Auth failed:', e.message);
  }
}

// ─── IGNORE helper ─────────────────────────────────────────────────────────
function addIgnore(dirPath, ...patterns) {
  const resolved = path.resolve(dirPath);
  const ignoreFile = path.join(resolved, IGNORE_FILENAME);

  let existing = '';
  if (fs.existsSync(ignoreFile)) {
    existing = fs.readFileSync(ignoreFile, 'utf8');
  } else {
    existing = `# GDrive-Git Ignore File
# Add folder names or file patterns to ignore
# Examples:
#   node_modules
#   *.log
#   secret_folder
#   build
\n`;
  }

  const toAdd = patterns.filter(p => !existing.includes(p));
  if (toAdd.length === 0) {
    console.log('All patterns already in ignore file.');
    return;
  }

  fs.writeFileSync(ignoreFile, existing + toAdd.join('\n') + '\n');
  console.log(`✅ Added to ${ignoreFile}: ${toAdd.join(', ')}`);
}

// ─── SCHEDULE (Windows Task Scheduler) ────────────────────────────────────
async function schedule() {
  const scriptPath = path.resolve(__filename);
  const nodePath = process.execPath;
  const taskName = 'GDriveGitAutoSync';

  // Windows only
  if (process.platform !== 'win32') {
    console.log('⚠️  schedule command is for Windows.');
    console.log('For Linux/Mac, add to crontab:');
    console.log(`  0 */6 * * * ${nodePath} ${scriptPath} sync`);
    return;
  }

  try {
    // Delete existing task if present
    try { execSync(`schtasks /delete /tn "${taskName}" /f`, { stdio: 'pipe' }); } catch {}

    // Helper to escape XML special characters
    function escapeXml(str) {
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
    }

    const cmd = `${nodePath} "${scriptPath}" sync`;
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT6H</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${new Date().toISOString().replace(/\.\d+Z$/, '')}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
    <BootTrigger>
      <Enabled>true</Enabled>
      <Delay>PT2M</Delay>
    </BootTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(nodePath)}</Command>
      <Arguments>${escapeXml(`"${scriptPath}" sync`)}</Arguments>
      <WorkingDirectory>${escapeXml(HOME)}</WorkingDirectory>
    </Exec>
  </Actions>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <Enabled>true</Enabled>
  </Settings>
</Task>`;

    const xmlFile = path.join(CONFIG_DIR, 'task.xml');
    // Write with UTF-16 LE BOM
    const bom = Buffer.from([0xFF, 0xFE]);
    const xmlBuffer = Buffer.from(xml, 'utf16le');
    fs.writeFileSync(xmlFile, Buffer.concat([bom, xmlBuffer]));

    execSync(`schtasks /create /tn "${taskName}" /xml "${xmlFile}" /f`, { stdio: 'inherit' });

    console.log('\n✅ Windows Task Scheduler configured!');
    console.log(`   Task: ${taskName}`);
    console.log('   Runs: Every 6 hours + on Windows startup (after 2min delay)');
    console.log('\nManage with:');
    console.log('  schtasks /query /tn GDriveGitAutoSync');
    console.log('  schtasks /run   /tn GDriveGitAutoSync   (run now)');
    console.log('  schtasks /delete /tn GDriveGitAutoSync  (remove)');
  } catch (e) {
    console.error('Failed to create task:', e.message);
    console.log('\nTry running as Administrator, or manually create a task to run:');
    console.log(`  ${nodePath} "${scriptPath}" sync`);
  }
}

// ─── UNSCHEDULE ────────────────────────────────────────────────────────────
function unschedule() {
  if (process.platform !== 'win32') {
    console.log('Remove the crontab entry manually.');
    return;
  }
  try {
    execSync('schtasks /delete /tn GDriveGitAutoSync /f', { stdio: 'inherit' });
    console.log('✅ Auto-sync task removed.');
  } catch (e) {
    console.error('Could not remove task:', e.message);
  }
}

// ─── CLI ───────────────────────────────────────────────────────────────────
const [,, command, ...args] = process.argv;

const HELP = `
GDrive-Git — Git-like version control on Google Drive
─────────────────────────────────────────────────────
Commands:
  setup                      First-time Google OAuth setup
  add <path>                 Track a directory
  remove <path>              Stop tracking a directory
  sync                       Upload all changes now
  status                     Show tracked dirs & change summary
  log                        Show version history from Drive
  ignore <path> <pattern..>  Add patterns to .gdriveignore
  schedule                   Install Windows auto-sync (every 6h)
  unschedule                 Remove Windows auto-sync task
  help                       Show this help

.gdriveignore (put in any tracked folder):
  node_modules               Ignore by folder name
  *.log                      Ignore by extension
  secret                     Ignore folder named 'secret'
  # comment line             Comments supported

Examples:
  node gdrive-sync.js setup
  node gdrive-sync.js add C:\\Users\\Me\\Projects
  node gdrive-sync.js ignore C:\\Users\\Me\\Projects node_modules dist .env
  node gdrive-sync.js sync
  node gdrive-sync.js schedule
  node gdrive-sync.js log
`;

(async () => {
  switch (command) {
    case 'setup':      await setup(); break;
    case 'add':        addDirectory(args[0]); break;
    case 'remove':     removeDirectory(args[0]); break;
    case 'sync':       await sync(); break;
    case 'status':     await status(); break;
    case 'log':        await log(); break;
    case 'schedule':   await schedule(); break;
    case 'unschedule': unschedule(); break;
    case 'ignore':     addIgnore(args[0], ...args.slice(1)); break;
    case 'help':
    default:           console.log(HELP);
  }
})().catch(err => {
  console.error('\n❌ Error:', err.message);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});

# GDrive-Git 🗂️☁️

**Git-like version control backed by Google Drive** — auto-syncs every 6 hours on Windows, tracks only changes, and respects ignore rules.

---

## Features

| Feature | Description |
|---|---|
| 🔄 Auto-sync | Runs every 6 hours via Windows Task Scheduler |
| 📦 Delta uploads | Only uploads added/modified files |
| 🗑️ Delete tracking | Mirrors deletions on Drive |
| 📜 Version history | Full commit log with timestamps |
| 🚫 Ignore rules | `.gdriveignore` — just write folder names, no paths |
| 🔐 OAuth 2.0 | Secure Google login, token auto-refreshed |
| 📁 Multi-folder | Track as many directories as you want |

---

## Quick Start

### 1. Install

```bash
npm install
```

### 2. Google Cloud Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project (or use existing)
3. Enable **Google Drive API**
4. Go to **Credentials → Create Credentials → OAuth 2.0 Client ID**
5. Choose **Desktop app**, download `credentials.json`
6. Save it to: `C:\Users\YourName\.gdrive-git\credentials.json`

### 3. First-time Setup

```bash
node gdrive-sync.js setup
```

This will open a browser for Google login and save your token.

### 4. Track your folders

```bash
node gdrive-sync.js add C:\Users\Me\Projects
node gdrive-sync.js add D:\Work\Documents
```

### 5. Sync now

```bash
node gdrive-sync.js sync
```

### 6. Schedule auto-sync every 6 hours (Windows)

```bash
# Run as Administrator!
node gdrive-sync.js schedule
```

---

## Commands

```
setup                      First-time Google OAuth setup
add <path>                 Track a directory for syncing
remove <path>              Stop tracking a directory
sync                       Upload all changes to Drive now
status                     Show tracked dirs & pending changes
log                        Show version history from Drive
ignore <path> <name...>    Add names to .gdriveignore
schedule                   Install Windows Task Scheduler (every 6h)
unschedule                 Remove the scheduled task
help                       Show help
```

---

## .gdriveignore

Place a `.gdriveignore` file in any tracked folder. Just write folder/file names — **no paths needed**.

```
# Ignore by folder name (ignored at ANY depth in the tree)
node_modules
dist
build
.cache

# Ignore by extension
*.log
*.tmp
*.bak

# Ignore specific files
.env
secrets.json
```

> You can also run: `node gdrive-sync.js ignore C:\MyProject node_modules dist .env`

---

## How It Works

```
Local Folder
    │
    ├── Scan all files → SHA-256 hash each file
    │
    ├── Compare with last snapshot (stored on Drive)
    │        Added / Modified / Deleted
    │
    ├── Upload only changed files to Google Drive
    │
    ├── Save new snapshot + commit entry to manifest.json
    │
    └── Next sync in 6 hours ↺
```

**Drive folder structure:**
```
GDrive-Git-Backup/
├── .gdrive-git-meta/
│   └── manifest.json        ← version history + snapshots
├── Projects/                ← mirrors your local folder name
│   ├── src/
│   │   └── index.js
│   └── README.md
└── Documents/
    └── report.docx
```

---

## Windows Task Scheduler

The `schedule` command creates a task that:
- Runs **every 6 hours**
- Also runs **2 minutes after Windows startup**
- Only runs when **network is available**
- Runs **silently in background**

Manage it:
```cmd
schtasks /query /tn GDriveGitAutoSync        # Check status
schtasks /run   /tn GDriveGitAutoSync        # Run immediately
schtasks /delete /tn GDriveGitAutoSync       # Remove task
```

---

## Troubleshooting

**"credentials.json not found"**
→ Download from Google Cloud Console → save to `C:\Users\YourName\.gdrive-git\credentials.json`

**"Schedule failed"**
→ Run Command Prompt as Administrator

**"No changes detected" but files changed**
→ Check `.gdriveignore` — your folder might be ignored

**Debug mode:**
```bash
set DEBUG=1 && node gdrive-sync.js sync
```

#!/usr/bin/env node
'use strict';

const fs = require('fs/promises');
const fssync = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const chokidar = require('chokidar');

const AUDIT_BRANCH = 'refs/heads/audit/intent-log';
const LOCK_RETRY_MS = 2000;
const DEBOUNCE_MS = 500;
const LOCK_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES']);

function log(msg) {
  const now = new Date().toISOString();
  process.stdout.write(`[${now}] ${msg}\n`);
}

function fail(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
  });

  if (options.allowFailure) {
    return result;
  }

  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    const stdout = (result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${stderr || stdout}`);
  }

  return result;
}

function getCurrentGitBranch(repoRoot) {
  const short = runGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoRoot,
    allowFailure: true,
  });

  if (short.status === 0) {
    const name = (short.stdout || '').trim();
    if (name) return name;
  }

  const sha = runGit(['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    allowFailure: true,
  });

  const suffix = (sha.stdout || '').trim() || 'unknown';
  return `detached-${suffix}`;
}

function branchNameToPathSegment(branchName) {
  const sanitized = branchName
    .replace(/[^a-zA-Z0-9._/-]+/g, '_')
    .replace(/[\\/]+/g, '__')
    .replace(/^_+|_+$/g, '');

  return sanitized || 'unknown-branch';
}

function normalizeFsPath(value) {
  const normalized = path.normalize(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function fileUriToPath(uri) {
  if (!uri || !uri.startsWith('file://')) return null;
  try {
    const asUrl = new URL(uri);
    return decodeURIComponent(asUrl.pathname);
  } catch {
    return null;
  }
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function findWorkspaceStorageRoot() {
  const candidates = [];

  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'Code', 'User', 'workspaceStorage'));
  }

  if (process.platform !== 'win32') {
    candidates.push(path.join(os.homedir(), '.config', 'Code', 'User', 'workspaceStorage'));
  }

  // Local fallback is useful for offline analysis or copied workspaceStorage snapshots.
  candidates.push(path.join(process.cwd(), 'workspaceStorage'));

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(`workspaceStorage not found. Checked: ${candidates.join(', ')}`);
}

async function findAllWorkspaceDirs(workspaceStorageRoot) {
  const entries = await fs.readdir(workspaceStorageRoot, { withFileTypes: true });
  const results = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const workspaceJsonPath = path.join(workspaceStorageRoot, entry.name, 'workspace.json');
    try {
      const raw = await fs.readFile(workspaceJsonPath, 'utf8');
      const parsed = JSON.parse(raw);
      const folder = parsed && typeof parsed.folder === 'string' ? parsed.folder : null;
      const folderPath = fileUriToPath(folder);
      if (!folderPath) continue;

      results.push({
        workspaceStoragePath: path.join(workspaceStorageRoot, entry.name),
        workspaceId: entry.name,
        folderPath,
      });
    } catch {
      // Ignore unreadable or malformed workspace.json files.
    }
  }

  return results;
}

function wsInfoForPath(workspaces, absPath) {
  return workspaces.find((ws) =>
    absPath === ws.workspaceStoragePath ||
    absPath.startsWith(ws.workspaceStoragePath + path.sep)
  );
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function isScratchContentRelativePath(relPosix) {
  return /^chatEditingSessions\/([^/]+)\/contents\/[^/]+$/i.test(relPosix);
}

function shouldCaptureRelativePath(relPosix) {
  if (relPosix === 'state.vscdb') return false;

  if (/^chatSessions\/[^/]+\.jsonl$/i.test(relPosix)) return true;
  if (/^chatEditingSessions\/[^/]+\/state\.json$/i.test(relPosix)) return true;
  if (isScratchContentRelativePath(relPosix)) return true;

  if (/^GitHub\.copilot-chat\/.+\.jsonl$/i.test(relPosix)) return true;
  if (/^mighty-bird\.github-copilot-chat\/.+\.jsonl$/i.test(relPosix)) return true;
  if (/\/Memory\.md$/i.test(relPosix)) return true;

  return false;
}

function shouldKeepTrackedRelativePath(relPosix) {
  if (/^chatSessions\/[^/]+\.jsonl$/i.test(relPosix)) return true;
  if (/^chatEditingSessions\/[^/]+\/state\.json$/i.test(relPosix)) return true;
  if (/^chatEditingSessions\/[^/]+\/contents-by-blob\/[0-9a-f]{40}$/i.test(relPosix)) return true;
  if (/^GitHub\.copilot-chat\/.+\.jsonl$/i.test(relPosix)) return true;
  if (/^mighty-bird\.github-copilot-chat\/.+\.jsonl$/i.test(relPosix)) return true;
  if (/\/Memory\.md$/i.test(relPosix)) return true;

  return false;
}

function trackedPathFor(branchPathSegment, workspaceId, relPosix, blobId) {
  const branchPrefix = `branches/${branchPathSegment}`;
  const contentMatch = relPosix.match(/^chatEditingSessions\/([^/]+)\/contents\/[^/]+$/i);
  if (contentMatch) {
    const sessionGuid = contentMatch[1];
    return `${branchPrefix}/workspaceStorage/${workspaceId}/chatEditingSessions/${sessionGuid}/contents-by-blob/${blobId}`;
  }

  return `${branchPrefix}/workspaceStorage/${workspaceId}/${relPosix}`;
}

function extractSessionGuid(relPath) {
  const posixRel = toPosix(relPath);
  let match = posixRel.match(/^chatSessions\/([0-9a-fA-F-]{36})\.jsonl$/);
  if (match) return match[1];

  match = posixRel.match(/^chatEditingSessions\/([0-9a-fA-F-]{36})\//);
  if (match) return match[1];

  return 'unknown-session';
}

function formatLocalTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const second = pad(date.getSeconds());

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offsetHour = pad(Math.floor(abs / 60));
  const offsetMin = pad(abs % 60);

  return `${year}-${month}-${day} ${hour}:${minute}:${second} ${sign}${offsetHour}${offsetMin}`;
}

function ensureGitRepoRoot(cwd) {
  const result = runGit(['rev-parse', '--show-toplevel'], { cwd });
  const repoRoot = result.stdout.trim();
  if (!repoRoot) {
    throw new Error('Could not resolve git repository root.');
  }

  const normalizedRepoRoot = normalizeFsPath(repoRoot);
  const normalizedCwd = normalizeFsPath(cwd);
  if (normalizedRepoRoot !== normalizedCwd) {
    throw new Error(`Run this daemon from repo root. repo=${repoRoot}, cwd=${cwd}`);
  }

  return repoRoot;
}

function refExists(repoRoot) {
  const result = runGit(['show-ref', '--verify', '--quiet', AUDIT_BRANCH], {
    cwd: repoRoot,
    allowFailure: true,
  });
  return result.status === 0;
}

function getRefCommit(repoRoot) {
  const result = runGit(['rev-parse', AUDIT_BRANCH], { cwd: repoRoot });
  return result.stdout.trim();
}

function getRefTree(repoRoot) {
  const result = runGit(['rev-parse', `${AUDIT_BRANCH}^{tree}`], { cwd: repoRoot });
  return result.stdout.trim();
}

function syncAuditIndexFromRef(repoRoot, auditEnv) {
  if (!refExists(repoRoot)) {
    return;
  }

  runGit(['read-tree', AUDIT_BRANCH], {
    cwd: repoRoot,
    env: auditEnv,
  });
}

function pruneNoisyPathsFromAuditIndex(repoRoot, auditEnv, branchPathSegment, workspaceId) {
  const prefix = `branches/${branchPathSegment}/workspaceStorage/${workspaceId}/`;
  const listed = runGit(['ls-files', '-z'], {
    cwd: repoRoot,
    env: auditEnv,
  }).stdout;

  const paths = listed.split('\u0000').filter(Boolean);
  const toRemove = [];

  for (const trackedPath of paths) {
    if (!trackedPath.startsWith(prefix)) continue;
    const relPosix = trackedPath.slice(prefix.length);
    if (!shouldKeepTrackedRelativePath(relPosix)) {
      toRemove.push(trackedPath);
    }
  }

  if (toRemove.length === 0) {
    return 0;
  }

  const chunkSize = 200;
  for (let i = 0; i < toRemove.length; i += chunkSize) {
    const chunk = toRemove.slice(i, i + chunkSize);
    runGit(['update-index', '--force-remove', '--', ...chunk], {
      cwd: repoRoot,
      env: auditEnv,
    });
  }

  return toRemove.length;
}

function initAuditBranch(repoRoot, auditEnv) {
  if (refExists(repoRoot)) {
    return;
  }

  const emptyTree = runGit(['hash-object', '-t', 'tree', '/dev/null'], {
    cwd: repoRoot,
  }).stdout.trim();

  // Reset custom index to a known empty state, then create an orphan commit.
  if (fssync.existsSync(auditEnv.GIT_INDEX_FILE)) {
    fssync.unlinkSync(auditEnv.GIT_INDEX_FILE);
  }

  runGit(['read-tree', emptyTree], { cwd: repoRoot, env: auditEnv });

  const message = 'audit(init): orphan root for intent-log';
  const commit = runGit(['commit-tree', emptyTree, '-m', message], {
    cwd: repoRoot,
    env: auditEnv,
  }).stdout.trim();

  runGit(['update-ref', AUDIT_BRANCH, commit], { cwd: repoRoot });
  log('Initialized orphan audit branch audit/intent-log');
}

async function safeCopyWithOneRetry(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });

  try {
    await fs.copyFile(src, dest);
    return { copied: true, retried: false };
  } catch (err) {
    if (!LOCK_ERRORS.has(err && err.code)) {
      throw err;
    }

    log(`File locked, retrying in ${LOCK_RETRY_MS}ms: ${src} (${err.code})`);
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));

    try {
      await fs.copyFile(src, dest);
      return { copied: true, retried: true };
    } catch (retryErr) {
      if (LOCK_ERRORS.has(retryErr && retryErr.code)) {
        log(`Skipped locked file after retry: ${src} (${retryErr.code})`);
        return { copied: false, skippedLocked: true };
      }
      throw retryErr;
    }
  }
}

function gitHashBlob(repoRoot, absoluteFilePath) {
  const result = runGit(['hash-object', '-w', '--', absoluteFilePath], { cwd: repoRoot });
  return result.stdout.trim();
}

function stageBlobToAuditIndex(repoRoot, auditEnv, blobId, trackedPath) {
  runGit(['update-index', '--add', '--cacheinfo', '100644', blobId, trackedPath], {
    cwd: repoRoot,
    env: auditEnv,
  });
}

function commitAuditIndex(repoRoot, auditEnv, message) {
  const newTree = runGit(['write-tree'], { cwd: repoRoot, env: auditEnv }).stdout.trim();

  if (refExists(repoRoot)) {
    const parentTree = getRefTree(repoRoot);
    if (newTree === parentTree) {
      return { committed: false, reason: 'no-tree-change' };
    }

    const parent = getRefCommit(repoRoot);
    const commit = runGit(['commit-tree', newTree, '-p', parent, '-m', message], {
      cwd: repoRoot,
      env: auditEnv,
    }).stdout.trim();

    runGit(['update-ref', AUDIT_BRANCH, commit], { cwd: repoRoot });
    return { committed: true, commit };
  }

  const commit = runGit(['commit-tree', newTree, '-m', message], {
    cwd: repoRoot,
    env: auditEnv,
  }).stdout.trim();

  runGit(['update-ref', AUDIT_BRANCH, commit], { cwd: repoRoot });
  return { committed: true, commit };
}

async function buildContext() {
  const cwd = process.cwd();
  const repoRoot = ensureGitRepoRoot(cwd);
  const workspaceStorageRoot = await findWorkspaceStorageRoot();
  const workspaces = await findAllWorkspaceDirs(workspaceStorageRoot);

  if (workspaces.length === 0) {
    throw new Error(`No workspaceStorage entries found under ${workspaceStorageRoot}`);
  }

  const gitDir = runGit(['rev-parse', '--git-dir'], { cwd: repoRoot }).stdout.trim();
  const gitDirAbs = path.isAbsolute(gitDir) ? gitDir : path.join(repoRoot, gitDir);
  const cacheRoot = path.join(gitDirAbs, 'audit-cache');
  const auditIndexPath = path.join(gitDirAbs, 'audit-index');

  const auditEnv = {
    ...process.env,
    GIT_INDEX_FILE: auditIndexPath,
  };

  await fs.mkdir(cacheRoot, { recursive: true });
  initAuditBranch(repoRoot, auditEnv);
  syncAuditIndexFromRef(repoRoot, auditEnv);

  // Prune noisy legacy paths for every known workspace.
  let totalPruned = 0;
  for (const ws of workspaces) {
    // The branch segment for an old workspace isn't known precisely, so we
    // scan all index entries for this workspaceId regardless of branch prefix.
    const listed = runGit(['ls-files', '-z'], { cwd: repoRoot, env: auditEnv }).stdout;
    const paths = listed.split('\u0000').filter(Boolean);
    const toRemove = [];
    for (const trackedPath of paths) {
      if (!trackedPath.includes(`/workspaceStorage/${ws.workspaceId}/`)) continue;
      const relPosix = trackedPath.replace(/^.*?\/workspaceStorage\/[^/]+\//, '');
      if (!shouldKeepTrackedRelativePath(relPosix)) {
        toRemove.push(trackedPath);
      }
    }
    if (toRemove.length > 0) {
      const chunkSize = 200;
      for (let i = 0; i < toRemove.length; i += chunkSize) {
        runGit(['update-index', '--force-remove', '--', ...toRemove.slice(i, i + chunkSize)], {
          cwd: repoRoot,
          env: auditEnv,
        });
      }
      totalPruned += toRemove.length;
    }
  }
  if (totalPruned > 0) {
    log(`Pruned ${totalPruned} noisy paths from audit index`);
  }

  return {
    cwd,
    repoRoot,
    workspaceStorageRoot,
    workspaces,
    gitDirAbs,
    cacheRoot,
    auditIndexPath,
    auditEnv,
  };
}

async function processChangedFile(ctx, wsInfo, absPath) {
  const rel = path.relative(wsInfo.workspaceStoragePath, absPath);
  if (!rel || rel.startsWith('..')) {
    return;
  }

  const relPosix = toPosix(rel);
  if (!shouldCaptureRelativePath(relPosix)) {
    return;
  }

  // Resolve branch from the workspace's own repo folder at change time.
  const sourceBranchName = getCurrentGitBranch(wsInfo.folderPath);
  const branchPathSegment = branchNameToPathSegment(sourceBranchName);

  const cacheFilePath = path.join(
    ctx.cacheRoot,
    'branches',
    branchPathSegment,
    wsInfo.workspaceId,
    rel
  );

  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (!stat.isFile()) {
    return;
  }

  const copyResult = await safeCopyWithOneRetry(absPath, cacheFilePath);
  if (!copyResult.copied) {
    return;
  }

  const blobId = gitHashBlob(ctx.repoRoot, cacheFilePath);
  const trackedPath = trackedPathFor(branchPathSegment, wsInfo.workspaceId, relPosix, blobId);
  stageBlobToAuditIndex(ctx.repoRoot, ctx.auditEnv, blobId, trackedPath);

  const sessionGuid = extractSessionGuid(rel);
  const localTs = formatLocalTimestamp(stat.mtime);
  const itemLabel = isScratchContentRelativePath(relPosix)
    ? `contents-by-blob/${blobId.slice(0, 12)}`
    : path.basename(rel);
  const message = `audit(${sessionGuid}) [${sourceBranchName}]: ${localTs} - ${itemLabel}`;

  const committed = commitAuditIndex(ctx.repoRoot, ctx.auditEnv, message);
  if (committed.committed) {
    log(`Audit commit ${committed.commit.slice(0, 12)} [${wsInfo.workspaceId.slice(0, 8)}] for ${relPosix}`);
  }
}

function createWatcher(ctx) {
  const globs = [
    'chatSessions/*.jsonl',
    'chatEditingSessions/*/state.json',
    'chatEditingSessions/*/contents/*',
    'GitHub.copilot-chat/**/*.jsonl',
    'GitHub.copilot-chat/**/Memory.md',
    'mighty-bird.github-copilot-chat/**/*.jsonl',
    'mighty-bird.github-copilot-chat/**/Memory.md',
  ];

  const roots = ctx.workspaces.flatMap((ws) =>
    globs.map((g) => path.join(ws.workspaceStoragePath, g))
  );

  const watcher = chokidar.watch(roots, {
    ignoreInitial: false,
    persistent: true,
    awaitWriteFinish: {
      stabilityThreshold: 350,
      pollInterval: 100,
    },
  });

  const timers = new Map();

  const enqueue = (filePath) => {
    const existing = timers.get(filePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(async () => {
      timers.delete(filePath);
      const wsInfo = wsInfoForPath(ctx.workspaces, filePath);
      if (!wsInfo) return;
      try {
        await processChangedFile(ctx, wsInfo, filePath);
      } catch (err) {
        log(`Error processing ${filePath}: ${err.message}`);
      }
    }, DEBOUNCE_MS);

    timers.set(filePath, timer);
  };

  watcher.on('add', enqueue);
  watcher.on('change', enqueue);
  watcher.on('error', (err) => log(`Watcher error: ${err.message}`));

  const shutdown = async () => {
    log('Stopping watcher...');
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    await watcher.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return watcher;
}

async function run() {
  const watchMode = process.argv.includes('--watch') || process.argv.length === 2;
  const onceMode = process.argv.includes('--once');

  const ctx = await buildContext();

  log(`cwd: ${ctx.cwd}`);
  log(`workspaceStorage root: ${ctx.workspaceStorageRoot}`);
  log(`workspaces found: ${ctx.workspaces.length}`);
  for (const ws of ctx.workspaces) {
    log(`  [${ws.workspaceId.slice(0, 8)}] ${ws.folderPath}`);
  }
  log(`audit index: ${ctx.auditIndexPath}`);

  if (onceMode) {
    const seedDirs = [
      'chatSessions',
      'chatEditingSessions',
      'GitHub.copilot-chat',
      'mighty-bird.github-copilot-chat',
    ];

    for (const wsInfo of ctx.workspaces) {
      for (const subDir of seedDirs) {
        const seed = path.join(wsInfo.workspaceStoragePath, subDir);
        if (!(await pathExists(seed))) continue;
        const stack = [seed];
        while (stack.length) {
          const current = stack.pop();
          const stat = await fs.stat(current).catch(() => null);
          if (!stat) continue;

          if (stat.isDirectory()) {
            const children = await fs.readdir(current);
            for (const child of children) {
              stack.push(path.join(current, child));
            }
            continue;
          }

          await processChangedFile(ctx, wsInfo, current);
        }
      }
    }

    log('One-shot sync complete.');
    return;
  }

  if (watchMode) {
    createWatcher(ctx);
    log('Audit daemon running in watch mode.');
    return;
  }

  log('No mode selected. Use --watch (default) or --once.');
}

run().catch((err) => {
  fail(`Fatal: ${err.message}`);
});

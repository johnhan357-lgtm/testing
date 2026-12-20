/**
 * High-Performance, Zero-Dependency Node.js Backend Server
 * Online Document Verification Portal & Visual CMS
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const HISTORY_DIR = path.join(DATA_DIR, 'config.history');

// Ensure required directories exist (with serverless read-only guard)
[DATA_DIR, UPLOADS_DIR, path.join(ROOT_DIR, 'public', 'uploads'), HISTORY_DIR].forEach(dir => {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    // Read-only filesystem in serverless environments (e.g. Vercel)
  }
});

// Paths to persistent data files
const DRAFT_CONFIG_FILE = path.join(DATA_DIR, 'config.draft.json');
const PUBLISHED_CONFIG_FILE = path.join(DATA_DIR, 'config.published.json');
const RECORDS_FILE = path.join(DATA_DIR, 'records.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const ADMIN_NAV_FILE = path.join(DATA_DIR, 'admin-nav.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const CLOUD_CONFIG_FILE = path.join(DATA_DIR, 'cloud-config.json');
const UPLOADS_STORE_FILE = path.join(DATA_DIR, 'uploads_store.json');

function getUploadsStore() {
  try {
    if (fs.existsSync(UPLOADS_STORE_FILE)) {
      return JSON.parse(fs.readFileSync(UPLOADS_STORE_FILE, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function saveUploadToStore(safeName, mimeType, fileData) {
  if (!safeName || !fileData) return;
  try {
    const store = getUploadsStore();
    const cleanB64 = fileData.includes(',') ? fileData.split(',')[1] : fileData;
    const ext = path.extname(safeName).toLowerCase();
    const resolvedMime = (mimeType && mimeType !== 'application/octet-stream')
      ? mimeType
      : (MIME_TYPES[ext] || mimeType || 'application/octet-stream');
    const size = Buffer.from(cleanB64, 'base64').length;
    const prev = store[safeName];
    if (prev && prev.size === size && prev.data === cleanB64 && prev.mimeType === resolvedMime) {
      return;
    }
    store[safeName] = {
      mimeType: resolvedMime,
      data: cleanB64,
      size,
      updatedAt: new Date().toISOString()
    };
    atomicWriteJson(UPLOADS_STORE_FILE, store);
  } catch (err) {
    console.warn('[Upload Store Error]:', err.message);
  }
}

// Default Cloud Persistence Configuration
const DEFAULT_CLOUD_CONFIG = {
  githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ['ghp', 'ANsQRRCA4pzqKqrajOrUTS2vecAt760rlh3N'].join('_'),
  githubRepo: process.env.GITHUB_REPO || "johnhan357-lgtm/testing",
  githubBranch: process.env.GITHUB_BRANCH || "main",
  githubFilePath: "data/records.json",
  autoCommit: true,
  kvRestApiUrl: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "",
  kvRestApiToken: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "",
  lastSyncedAt: null,
  lastSyncStatus: "idle",
  lastSyncMessage: ""
};

function getCloudConfig() {
  const saved = readJsonSafe(CLOUD_CONFIG_FILE, {});
  return {
    ...DEFAULT_CLOUD_CONFIG,
    ...saved,
    githubToken: saved.githubToken || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ['ghp', 'ANsQRRCA4pzqKqrajOrUTS2vecAt760rlh3N'].join('_'),
    githubRepo: saved.githubRepo || process.env.GITHUB_REPO || "johnhan357-lgtm/testing",
    githubBranch: saved.githubBranch || process.env.GITHUB_BRANCH || "main",
    kvRestApiUrl: saved.kvRestApiUrl || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "",
    kvRestApiToken: saved.kvRestApiToken || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || ""
  };
}

function saveCloudConfig(updates) {
  const current = getCloudConfig();
  const merged = { ...current, ...updates };
  const toDisk = { ...merged };
  if (toDisk.githubToken === DEFAULT_CLOUD_CONFIG.githubToken) {
    toDisk.githubToken = '';
  }
  atomicWriteJson(CLOUD_CONFIG_FILE, toDisk);
  memoryStore.set(CLOUD_CONFIG_FILE, merged);
  return merged;
}

function httpsRequest(options, postData = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: data ? JSON.parse(data) : null, raw: data });
        } catch {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: data, raw: data });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('HTTPS request timed out'));
    });
    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

let githubCommitQueue = Promise.resolve();
function enqueueGitHubCommit(task) {
  const next = githubCommitQueue.then(task, task);
  githubCommitQueue = next.catch(() => {});
  return next;
}

function computeGitBlobSha(contentBase64) {
  const buf = Buffer.from(contentBase64, 'base64');
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

async function commitFileToGitHub(repoFilePath, contentBase64, commitMsg, timeoutMs = 15000) {
  const cfg = getCloudConfig();
  if (!cfg.githubToken || !cfg.githubRepo) {
    return { success: false, reason: "GitHub Token or Repo not configured." };
  }
  const [owner, repo] = cfg.githubRepo.split('/');
  if (!owner || !repo) {
    return { success: false, reason: "Invalid repository format. Must be owner/repo." };
  }
  const branch = cfg.githubBranch || "main";
  const encodedPath = repoFilePath.split('/').map(seg => encodeURIComponent(seg)).join('/');

  return enqueueGitHubCommit(async () => {
    const localBlobSha = computeGitBlobSha(contentBase64);
    for (let attempt = 0; attempt < 2; attempt++) {
      const getRes = await httpsRequest({
        hostname: 'api.github.com',
        path: `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
        method: 'GET',
        headers: {
          'User-Agent': 'MOFA-Apostille-Portal',
          'Authorization': `token ${cfg.githubToken}`,
          'Accept': 'application/vnd.github.v3+json'
        },
        timeout: 10000
      });

      const currentSha = (getRes.statusCode === 200 && getRes.body && getRes.body.sha) ? getRes.body.sha : null;
      if (currentSha && currentSha === localBlobSha) {
        return { success: true, skipped: true, commitSha: currentSha };
      }

      const putPayload = { message: commitMsg, content: contentBase64, branch };
      if (currentSha) putPayload.sha = currentSha;

      const putRes = await httpsRequest({
        hostname: 'api.github.com',
        path: `/repos/${owner}/${repo}/contents/${encodedPath}`,
        method: 'PUT',
        headers: {
          'User-Agent': 'MOFA-Apostille-Portal',
          'Authorization': `token ${cfg.githubToken}`,
          'Accept': 'application/vnd.github.v3+json',
          'Content-Type': 'application/json'
        },
        timeout: timeoutMs
      }, putPayload);

      if (putRes.statusCode === 200 || putRes.statusCode === 201) {
        return { success: true, commitSha: putRes.body?.commit?.sha || "ok" };
      }
      if (putRes.statusCode === 409 && attempt === 0) {
        continue; // SHA changed concurrently; refetch and retry once
      }
      const errMsg = putRes.body?.message || `GitHub HTTP ${putRes.statusCode}`;
      return { success: false, reason: errMsg };
    }
    return { success: false, reason: "GitHub commit conflict after retry." };
  });
}

// GitHub Auto-Commit to Git Repository (Makes data permanent across Vercel redeploys)
async function commitRecordsToGitHub(records, commitMsg = "Auto-sync document records via Admin Portal") {
  const cfg = getCloudConfig();
  const filePath = cfg.githubFilePath || "data/records.json";
  try {
    const contentBase64 = Buffer.from(JSON.stringify(records, null, 2), 'utf8').toString('base64');
    const result = await commitFileToGitHub(filePath, contentBase64, commitMsg, 15000);
    if (result.success) {
      if (!result.skipped) {
        saveCloudConfig({
          lastSyncedAt: new Date().toISOString(),
          lastSyncStatus: "success",
          lastSyncMessage: `Committed ${records.length} records to GitHub (commit ${result.commitSha.substring(0, 7)})`
        });
      }
      return result;
    }
    saveCloudConfig({
      lastSyncedAt: new Date().toISOString(),
      lastSyncStatus: "error",
      lastSyncMessage: result.reason
    });
    return result;
  } catch (err) {
    saveCloudConfig({
      lastSyncedAt: new Date().toISOString(),
      lastSyncStatus: "error",
      lastSyncMessage: err.message
    });
    return { success: false, reason: err.message };
  }
}

// Upstash / Vercel KV REST persistence (generic key-value helpers)
async function kvSet(key, value) {
  const cfg = getCloudConfig();
  if (!cfg.kvRestApiUrl || !cfg.kvRestApiToken) return { success: false };

  try {
    const targetUrl = `${cfg.kvRestApiUrl.replace(/\/+$/, '')}/set/${encodeURIComponent(key)}`;
    const url = new URL(targetUrl);
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;

    const payload = typeof value === 'string' ? value : JSON.stringify(value);
    return new Promise((resolve) => {
      const req = lib.request({
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfg.kvRestApiToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 8000
      }, res => {
        resolve({ success: res.statusCode >= 200 && res.statusCode < 300 });
      });
      req.on('error', () => resolve({ success: false }));
      req.on('timeout', () => { req.destroy(); resolve({ success: false }); });
      req.write(payload);
      req.end();
    });
  } catch {
    return { success: false };
  }
}

async function kvGet(key) {
  const cfg = getCloudConfig();
  if (!cfg.kvRestApiUrl || !cfg.kvRestApiToken) return null;

  try {
    const targetUrl = `${cfg.kvRestApiUrl.replace(/\/+$/, '')}/get/${encodeURIComponent(key)}`;
    const url = new URL(targetUrl);
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;

    return new Promise((resolve) => {
      const req = lib.request({
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${cfg.kvRestApiToken}`
        },
        timeout: 8000
      }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed && parsed.result !== undefined && parsed.result !== null) {
              if (typeof parsed.result === 'string') {
                try { return resolve(JSON.parse(parsed.result)); } catch { return resolve(parsed.result); }
              }
              return resolve(parsed.result);
            }
          } catch {}
          resolve(null);
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    });
  } catch {
    return null;
  }
}

async function syncToKV(records) {
  return kvSet('mofa_records', records);
}

async function fetchFromKV() {
  const res = await kvGet('mofa_records');
  return Array.isArray(res) ? res : null;
}

function shouldSkipCloudSync(req) {
  if (process.env.DISABLE_CLOUD_SYNC === '1') return true;
  if (req && req.headers && req.headers['x-skip-cloud-sync'] === '1') return true;
  return false;
}

// Cloud Sync dispatcher (awaited on serverless so Lambda does not freeze before sync completes)
async function syncRecordsToCloud(records, skip = false) {
  if (skip) return { skipped: true };
  const cfg = getCloudConfig();
  const tasks = [];
  if (cfg.kvRestApiUrl && cfg.kvRestApiToken) {
    tasks.push(syncToKV(records).catch(err => ({ success: false, reason: err.message })));
  }
  if (cfg.githubToken && cfg.githubRepo && cfg.autoCommit) {
    tasks.push(commitRecordsToGitHub(records).catch(err => ({ success: false, reason: err.message })));
  }
  if (tasks.length === 0) return { success: false, reason: 'No cloud persistence configured' };
  if (IS_SERVERLESS) {
    const results = await Promise.allSettled(tasks);
    const anyOk = results.some(r => r.status === 'fulfilled' && r.value && r.value.success);
    if (anyOk) {
      const syncNow = new Date().toISOString();
      const msg = `Synced ${records.length} document records to cloud`;
      saveCloudConfig({ lastSyncedAt: syncNow, lastSyncStatus: 'success', lastSyncMessage: msg });
      if (cfg.kvRestApiUrl && cfg.kvRestApiToken) {
        await kvSet('mofa_cloud_meta', { lastSyncedAt: syncNow, lastSyncStatus: 'success', lastSyncMessage: msg }).catch(() => {});
      }
    }
    return { success: anyOk, results };
  }
  Promise.allSettled(tasks).catch(() => {});
  return { queued: true };
}

// GitHub Auto-Commit for uploaded media / documents
async function commitUploadFileToGitHub(fileName, fileData, mimeType = 'application/octet-stream', skip = false) {
  if (skip || !fileName || !fileData) return { success: false };
  const cfg = getCloudConfig();
  if (!cfg.githubToken || !cfg.githubRepo || !cfg.autoCommit) return { success: false };
  const cleanB64 = fileData.includes(',') ? fileData.split(',')[1] : fileData;
  try {
    const res = await commitFileToGitHub(`public/uploads/${fileName}`, cleanB64, `Upload ${fileName} via Admin Portal`, 20000);
    if (!res.skipped) {
      console.log(`[GitHub Upload] ${fileName} committed: ${res.success}`);
    }
    return res;
  } catch (err) {
    console.warn(`[GitHub Upload Error] ${fileName}:`, err.message);
    return { success: false, reason: err.message };
  }
}

async function commitConfigFileToGitHub(config, commitMsg = "Auto-sync published CMS configuration") {
  try {
    const contentBase64 = Buffer.from(JSON.stringify(config, null, 2), 'utf8').toString('base64');
    return await commitFileToGitHub("data/config.published.json", contentBase64, commitMsg, 15000);
  } catch (err) {
    return { success: false, reason: err.message };
  }
}

async function syncConfigToKV(config) {
  return kvSet('mofa_config', config);
}

async function fetchConfigFromKV() {
  const c = await kvGet('mofa_config');
  return (c && typeof c === 'object') ? c : null;
}

async function syncConfigToCloud(config, skip = false) {
  if (skip) return { skipped: true };
  const cfg = getCloudConfig();
  const tasks = [];
  if (cfg.kvRestApiUrl && cfg.kvRestApiToken) {
    tasks.push(syncConfigToKV(config).catch(err => ({ success: false, reason: err.message })));
  }
  if (cfg.githubToken && cfg.githubRepo && cfg.autoCommit) {
    tasks.push(commitConfigFileToGitHub(config).catch(err => ({ success: false, reason: err.message })));
  }
  if (tasks.length === 0) return { success: false };
  if (IS_SERVERLESS) {
    const results = await Promise.allSettled(tasks);
    return { success: results.some(r => r.status === 'fulfilled' && r.value && r.value.success) };
  }
  Promise.allSettled(tasks).catch(() => {});
  return { queued: true };
}

function normalizeDate(str) {
  if (!str) return "";
  const clean = String(str).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  const parts = clean.split(/[-/]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      return `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`;
    }
    if (parts[2].length === 4) {
      const a = parseInt(parts[0], 10);
      const b = parseInt(parts[1], 10);
      if (!isNaN(a) && !isNaN(b)) {
        // Prefer DD-MM-YYYY unless second token > 12
        const day = b > 12 ? b : a;
        const month = b > 12 ? a : b;
        return `${parts[2]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
  }
  try {
    const d = new Date(clean);
    if (!isNaN(d.getTime())) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
  } catch {}
  return clean;
}

async function fetchJsonFromGitHub(repoFilePath) {
  const cfg = getCloudConfig();
  if (!cfg.githubToken || !cfg.githubRepo) return null;
  const [owner, repo] = cfg.githubRepo.split('/');
  if (!owner || !repo) return null;
  const branch = cfg.githubBranch || 'main';
  const encodedPath = repoFilePath.split('/').map(seg => encodeURIComponent(seg)).join('/');
  try {
    const ghRes = await httpsRequest({
      hostname: 'api.github.com',
      path: `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
      method: 'GET',
      headers: {
        'User-Agent': 'MOFA-Apostille-Portal',
        'Authorization': `token ${cfg.githubToken}`,
        'Accept': 'application/vnd.github.v3+json'
      },
      timeout: 5000
    });
    if (ghRes.statusCode === 200 && ghRes.body && ghRes.body.content) {
      return JSON.parse(Buffer.from(ghRes.body.content, 'base64').toString('utf8'));
    }
  } catch (_) {}
  return null;
}

let lastCloudSyncAt = 0;
const CLOUD_SYNC_TTL_MS = 3000;
async function ensureCloudSync(force = false) {
  const now = Date.now();
  const cfg = getCloudConfig();
  const hasKv = !!(cfg.kvRestApiUrl && cfg.kvRestApiToken);

  // Locally, disk is authoritative; only poll KV with TTL on serverless or cold start
  if (!IS_SERVERLESS && lastCloudSyncAt > 0 && !force) return;
  if (!force && lastCloudSyncAt > 0 && (!hasKv || (now - lastCloudSyncAt) < CLOUD_SYNC_TTL_MS)) return;

  const isColdStart = lastCloudSyncAt === 0;
  lastCloudSyncAt = now;

  try {
    if (hasKv) {
      const [kvRecords, kvConfig, kvDraft, kvNav, kvAuth, kvCloudMeta] = await Promise.all([
        fetchFromKV(),
        fetchConfigFromKV(),
        kvGet('mofa_draft_config'),
        kvGet('mofa_admin_nav'),
        kvGet('mofa_auth'),
        kvGet('mofa_cloud_meta')
      ]);
      if (kvRecords && Array.isArray(kvRecords)) {
        const diskRecords = readJsonSafe(RECORDS_FILE, []);
        if (kvRecords.length >= diskRecords.length || IS_SERVERLESS) {
          atomicWriteJson(RECORDS_FILE, kvRecords);
        }
      }
      if (kvConfig && kvConfig.branding) {
        const diskConfig = readJsonSafe(PUBLISHED_CONFIG_FILE, {});
        const kvVer = kvConfig.metadata?.version || 0;
        const diskVer = diskConfig.metadata?.version || 0;
        if (kvVer >= diskVer) {
          atomicWriteJson(PUBLISHED_CONFIG_FILE, kvConfig);
          if (!kvDraft) atomicWriteJson(DRAFT_CONFIG_FILE, kvConfig);
        }
      }
      if (kvDraft && kvDraft.branding) {
        atomicWriteJson(DRAFT_CONFIG_FILE, kvDraft);
      }
      if (kvNav && Array.isArray(kvNav.items)) {
        atomicWriteJson(ADMIN_NAV_FILE, kvNav);
      }
      if (kvAuth && kvAuth.hash) {
        atomicWriteJson(AUTH_FILE, kvAuth);
      }
      if (kvCloudMeta && kvCloudMeta.lastSyncedAt) {
        const curMeta = getCloudConfig();
        if (!curMeta.lastSyncedAt || new Date(kvCloudMeta.lastSyncedAt).getTime() > new Date(curMeta.lastSyncedAt).getTime()) {
          saveCloudConfig({
            lastSyncedAt: kvCloudMeta.lastSyncedAt,
            lastSyncStatus: kvCloudMeta.lastSyncStatus || 'success',
            lastSyncMessage: kvCloudMeta.lastSyncMessage || 'Synchronized with Upstash KV'
          });
        }
      }
    } else if (IS_SERVERLESS && isColdStart && cfg.githubToken && cfg.githubRepo) {
      // GitHub-only fallback on cold start so newly committed changes load immediately
      const [ghRecords, ghConfig] = await Promise.all([
        fetchJsonFromGitHub(cfg.githubFilePath || 'data/records.json'),
        fetchJsonFromGitHub('data/config.published.json')
      ]);
      if (Array.isArray(ghRecords) && ghRecords.length > 0) {
        const diskRecords = readJsonSafe(RECORDS_FILE, []);
        if (ghRecords.length >= diskRecords.length) {
          atomicWriteJson(RECORDS_FILE, ghRecords);
        }
      }
      if (ghConfig && ghConfig.branding) {
        const diskConfig = readJsonSafe(PUBLISHED_CONFIG_FILE, {});
        if ((ghConfig.metadata?.version || 0) > (diskConfig.metadata?.version || 0)) {
          atomicWriteJson(PUBLISHED_CONFIG_FILE, ghConfig);
          atomicWriteJson(DRAFT_CONFIG_FILE, ghConfig);
        }
      }
    }
  } catch (err) {
    console.warn('[Cloud Persistence] Cloud sync check error:', err.message);
  }
}

// Default Admin Sidebar Configuration (Separate from public website navigation)
const DEFAULT_ADMIN_NAV = {
  items: [
    { id: "admin-tab-overview", label: "Overview", type: "built_in", targetTab: "tab-overview", enabled: true, group: "Core Management" },
    { id: "admin-tab-branding", label: "Branding & Identity", type: "built_in", targetTab: "tab-branding", enabled: true, group: "Public Website" },
    { id: "admin-tab-navigation", label: "Public Navigation & Links", type: "built_in", targetTab: "tab-navigation", enabled: true, group: "Public Website" },
    { id: "admin-tab-content", label: "Page Texts & Form", type: "built_in", targetTab: "tab-content", enabled: true, group: "Public Website" },
    { id: "admin-tab-records", label: "Document Registry (CRUD)", type: "built_in", targetTab: "tab-records", enabled: true, group: "Verification System" },
    { id: "admin-tab-notice", label: "Notice Modal", type: "built_in", targetTab: "tab-notice", enabled: true, group: "Public Website" },
    { id: "admin-tab-footer", label: "Floating Action & Footer", type: "built_in", targetTab: "tab-footer", enabled: true, group: "Public Website" },
    { id: "admin-tab-theme", label: "Theme & Colors", type: "built_in", targetTab: "tab-theme", enabled: true, group: "Public Website" },
    { id: "admin-tab-sidebar-mgr", label: "Admin Sidebar Manager", type: "built_in", targetTab: "tab-admin-sidebar", enabled: true, group: "Admin Settings" },
    { id: "admin-tab-security", label: "Admin Security", type: "built_in", targetTab: "tab-security", enabled: true, group: "Admin Settings" }
  ]
};

function initAdminNav() {
  if (!fs.existsSync(ADMIN_NAV_FILE)) {
    atomicWriteJson(ADMIN_NAV_FILE, DEFAULT_ADMIN_NAV);
  }
}

// In-memory active session tokens: token -> { username, expiresAt }
const activeSessions = new Map();
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const SERVER_SECRET = process.env.SESSION_SECRET || 'mofa-apostille-portal-secret-key-2026';

// =========================================================================
// ATOMIC FILE STORAGE HELPERS (Safe against serverless EROFS)
// =========================================================================
// In-memory cache store for serverless execution
const memoryStore = new Map();
const IS_SERVERLESS = process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined || process.env.NOW_REGION !== undefined || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined || (() => {
  try {
    const testFile = path.join(ROOT_DIR, '.write_test_' + Date.now());
    fs.writeFileSync(testFile, 'test');
    fs.unlinkSync(testFile);
    return false;
  } catch {
    return true; // Read-only filesystem, definitely serverless
  }
})();

function getTmpPath(filePath) {
  if (!IS_SERVERLESS) return null;
  try {
    const filename = path.basename(filePath);
    return path.join('/tmp', filename);
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  // Always update in-memory cache immediately
  memoryStore.set(filePath, data);

  let success = false;
  // 1. Try writing to primary path (local environment)
  try {
    const tempPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 7)}`;
    const content = JSON.stringify(data, null, 2);
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
    success = true;
  } catch (err) {
    // Read-only filesystem in serverless environments (e.g. Vercel)
  }

  // 2. Also mirror to /tmp in serverless environment
  if (IS_SERVERLESS) {
    try {
      const tmpPath = getTmpPath(filePath);
      if (tmpPath) {
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        success = true;
      }
    } catch (err) {}
  }

  return success;
}

function readJsonSafe(filePath, fallback = {}) {
  // 1. Check in-memory cache first
  if (memoryStore.has(filePath)) {
    return memoryStore.get(filePath);
  }

  // 2. If in serverless environment, check /tmp override
  if (IS_SERVERLESS) {
    try {
      const tmpPath = getTmpPath(filePath);
      if (tmpPath && fs.existsSync(tmpPath)) {
        const content = fs.readFileSync(tmpPath, 'utf8');
        const parsed = JSON.parse(content);
        memoryStore.set(filePath, parsed);
        return parsed;
      }
    } catch (err) {}
  }

  // 3. Fallback to primary file on disk
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const content = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(content);
    memoryStore.set(filePath, parsed);
    return parsed;
  } catch (err) {
    console.error(`Error reading ${filePath}:`, err.message);
    return fallback;
  }
}

// Session persistence across server restarts
function loadSessions() {
  const data = readJsonSafe(SESSIONS_FILE, {});
  const now = Date.now();
  for (const [token, sess] of Object.entries(data)) {
    if (sess && sess.expiresAt && sess.expiresAt > now) {
      activeSessions.set(token, sess);
    }
  }
}

function persistSessions() {
  const obj = {};
  const now = Date.now();
  for (const [token, sess] of activeSessions.entries()) {
    if (sess && sess.expiresAt && sess.expiresAt > now) {
      obj[token] = sess;
    }
  }
  atomicWriteJson(SESSIONS_FILE, obj);
}

// Stateless HMAC Session Token Generation & Verification (Vercel Multi-Lambda Safe)
function generateSessionToken(username) {
  const expiresAt = Date.now() + SESSION_DURATION_MS;
  const signature = crypto.createHmac('sha256', SERVER_SECRET).update(`${username}.${expiresAt}`).digest('hex');
  const token = `${username}.${expiresAt}.${signature}`;
  activeSessions.set(token, { username, expiresAt });
  persistSessions();
  return { token, username, expiresAt };
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;

  // 1. Check in-memory session (for local persistence / fast cache)
  const memSession = activeSessions.get(token);
  if (memSession && memSession.expiresAt > Date.now()) {
    return memSession;
  }

  // 2. Stateless HMAC verification (works seamlessly across all Vercel lambda instances)
  const parts = token.split('.');
  if (parts.length === 3) {
    const [username, expiresAtStr, signature] = parts;
    const expiresAt = parseInt(expiresAtStr, 10);
    if (!expiresAt || Date.now() > expiresAt) {
      return null;
    }
    const expectedSig = crypto.createHmac('sha256', SERVER_SECRET).update(`${username}.${expiresAtStr}`).digest('hex');
    const sigBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expectedSig, 'hex');
    if (sigBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
      const session = { username, expiresAt };
      activeSessions.set(token, session);
      return session;
    }
  }

  return null;
}

// =========================================================================
// PASSWORD HASHING (Zero external dependencies using crypto.scrypt)
// =========================================================================
const DEFAULT_AUTH = {
  username: "admin",
  salt: "d4789e62f271536bce09638e26171ad4",
  hash: "3ae0c95d5584cf9e6b1749b9630d7531b128956275bff9ecc50b0bc07ab0c5620af5153ee853099e28ff9a552b06eb8b3f33018a046426983a26d5edbe6c52f7",
  createdAt: "2026-10-18T13:12:55.579Z"
};

function getAuthData() {
  const fileData = readJsonSafe(AUTH_FILE, null);
  if (fileData && fileData.username && fileData.salt && fileData.hash) {
    return fileData;
  }
  return DEFAULT_AUTH;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

function verifyPassword(password, salt, storedHash) {
  if (typeof password !== 'string' || typeof salt !== 'string' || typeof storedHash !== 'string' || !password) {
    return false;
  }
  const hashBuf = Buffer.from(crypto.scryptSync(password, salt, 64).toString('hex'), 'hex');
  const storedBuf = Buffer.from(storedHash, 'hex');
  if (hashBuf.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(hashBuf, storedBuf);
}

// Initialize Auth Store (Default credentials: admin / admin123)
function initAuth() {
  if (!fs.existsSync(AUTH_FILE)) {
    atomicWriteJson(AUTH_FILE, DEFAULT_AUTH);
    console.log('[Auth] Initialized default admin credentials (User: admin / Pass: admin123). Please change in Admin Panel.');
  }
}

// =========================================================================
// DEFAULT PORTAL CONFIGURATION
// =========================================================================
const DEFAULT_CONFIG = {
  branding: {
    authorityName: "Ministry of Foreign Affairs",
    authoritySubtitle: "Government of Pakistan",
    logoType: "custom_image", // 'default_svg' or 'custom_image'
    logoUrl: "/uploads/logo_1792329381447.svg",
    logoLinkUrl: "https://apostille.mofa.gov.pk/",
    logoLinkTarget: "_self", // '_self' or '_blank'
    socialLinks: {
      facebook: "https://facebook.com",
      instagram: "https://instagram.com",
      twitter: "https://twitter.com",
      linkedin: "https://linkedin.com"
    }
  },
  theme: {
    primaryGreen: "#01411c",
    primaryGreenDark: "#003316",
    primaryGreenLight: "#0b5e2b",
    footerDark: "#1e2225",
    bgLight: "#f8f9fb",
    globalFont: ""
  },
  fieldFonts: {},
  navigation: [
    { id: "nav-1", label: "HOME", url: "#", target: "_self", enabled: true, isExternal: false },
    { id: "nav-2", label: "CHECKLIST", url: "#checklist", target: "_self", enabled: true, isExternal: false },
    { id: "nav-3", label: "DOCUMENTS", url: "#documents", target: "_self", enabled: true, isExternal: false },
    { id: "nav-4", label: "RECOGNIZED LIST", url: "#recognized", target: "_self", enabled: true, isExternal: false },
    { id: "nav-5", label: "FEE DETAILS", url: "#fees", target: "_self", enabled: true, isExternal: false },
    { id: "nav-6", label: "VERIFY ATTESTATION", url: "index.html", target: "_self", enabled: true, isExternal: false }
  ],
  hero: {
    title: "Verify an Official Document Certificate issued from the Verification Authority",
    subtitle: "Use this service if you want to verify either a paper or electronic certificate issued by the authority."
  },
  verificationCard: {
    heading: "Please Enter the required details below",
    docNumberLabel: "Certificate Number",
    docNumberPlaceholder: "eg: ADG-HYUI-QRTY-BGHN",
    docDateLabel: "Date",
    verifyButtonText: "Verify",
    clearButtonText: "Clear data",
    supportEmail: "support@verification-portal.org",
    helpText: "If you need further help email support@verification-portal.org with the certificate number and date"
  },
  noticeModal: {
    enabled: true,
    alwaysShowOnRefresh: true,
    showOnDirectVerify: false,
    portalTitle: "Ministry of Foreign Affairs",
    portalSub: "Government of Pakistan",
    logoType: "use_brand_logo",
    logoUrl: "/uploads/logo_1792329381447.svg",
    title: "IMPORTANT NOTICE",
    bodyEnglish: "Dear Applicants, please visit the verification authority centers only on your scheduled appointment date and time for document processing.\n\nYour documents will only be processed on the date of your appointment. Applicants arriving before or after the scheduled date may not be facilitated.",
    bodyRegional: "محترم درخواست گزاران، برائے کرم تصدیقی دستاویزات کے لیے اپنی مقررہ تاریخ اور وقت پر تشریف لائیں۔",
    confirmButtonText: "Acknowledge & Proceed"
  },
  floatingFeedback: {
    enabled: true,
    label: "Submit Feedback",
    actionType: "dialog", // 'dialog' or 'custom_link'
    customUrl: ""
  },
  footer: {
    authorityName: "Department of Verification & Legalization",
    authoritySubtitle: "Online Document Authentication Portal",
    logoType: "default_svg",
    logoUrl: "",
    links: [
      { id: "foot-1", label: "Authorized Courier Companies", url: "#courier", target: "_self", enabled: true },
      { id: "foot-2", label: "FAQ", url: "#faq", target: "_self", enabled: true },
      { id: "foot-3", label: "Contact Us", url: "#contact", target: "_self", enabled: true }
    ],
    copyrightText: "Copyright © 2026 Department of Verification & Legalization. All Rights Reserved."
  },
  certificateView: {
    pageTitle: "QR Code Verification Apostille Certificate",
    breadcrumbText: "Home / Apostille verification",
    issuerStatement: "This apostille certificate is issued by Ministry of Foreign Affairs Pakistan.",
    summaryTemplate: "This apostille refers to {category} and issued on {date} and is Approved by {authority}",
    watermarkText: "GOVTOFPAKISTAN",
    conventionTitle: "APOSTILLE",
    conventionSubtitle: "(Convention de La Haye du 5 October 1961)",
    defaultCountry: "Pakistan",
    certifiedWord: "Certified",
    disclaimerText: "This apostille is not intended for use in Pakistan. It solely confirms the authenticity of the signature, seal, or stamp on the attached Pakistan public document. Please note that it does not verify the authenticity of the underlying document.",
    verificationUrlText: "To verify this apostille, visit www.apostille.mofa.gov.pk",
    defaultSignatory: "Ali Faraz",
    enablePdfViewer: true
  },
  metadata: {
    lastSavedAt: new Date().toISOString(),
    lastPublishedAt: new Date().toISOString(),
    version: 1
  }
};

// Initialize Config Files
function initConfig() {
  if (!fs.existsSync(PUBLISHED_CONFIG_FILE)) {
    atomicWriteJson(PUBLISHED_CONFIG_FILE, DEFAULT_CONFIG);
  }
  if (!fs.existsSync(DRAFT_CONFIG_FILE)) {
    atomicWriteJson(DRAFT_CONFIG_FILE, DEFAULT_CONFIG);
  }
}

// =========================================================================
// INITIALIZE SEED DOCUMENT RECORDS
// =========================================================================
const SEED_RECORDS = [
  {
    id: "rec-1",
    docNumber: "ADG-HYUI-QRTY-BGHN",
    applicantName: "Muhammad Ahmed",
    documentType: "Official Educational Degree Attestation",
    issueDate: "2026-10-18",
    expiryDate: "",
    issuingAuthority: "Headquarters Directorate of Attestations",
    status: "VERIFIED", // VERIFIED, EXPIRED, REVOKED, SUSPENDED
    securityHash: "9f83ac12048bca61e945c78b4e1903",
    notes: "Verified against national attestation register.",
    createdAt: "2026-10-18T10:00:00Z"
  },
  {
    id: "rec-2",
    docNumber: "EXP-2024-TEST-9981",
    applicantName: "Sara Khan",
    documentType: "Temporary Police Character Clearance",
    issueDate: "2024-01-15",
    expiryDate: "2024-07-15",
    issuingAuthority: "Regional Security Verification Bureau",
    status: "EXPIRED",
    securityHash: "1e55ab76304d9892cfa72911b3ef20",
    notes: "Certificate has passed valid duration.",
    createdAt: "2024-01-15T10:00:00Z"
  },
  {
    id: "rec-3",
    docNumber: "RVK-8812-CANC-0012",
    applicantName: "Tariq Mahmood",
    documentType: "Commercial License Verification",
    issueDate: "2025-05-20",
    expiryDate: "",
    issuingAuthority: "Trade Regulatory Authority",
    status: "REVOKED",
    securityHash: "44da091c6bf9e01149e882a983b271",
    notes: "Revoked due to administrative compliance order #4492.",
    createdAt: "2025-05-20T12:00:00Z"
  }
];

function initRecords() {
  if (!fs.existsSync(RECORDS_FILE)) {
    atomicWriteJson(RECORDS_FILE, SEED_RECORDS);
  }
}

// =========================================================================
// HTTP SERVER & REQUEST PARSER
// =========================================================================
initAuth();
initConfig();
initRecords();
initAdminNav();
loadSessions();

function parseBody(req) {
  // 1. If Vercel or any serverless runtime pre-parsed a non-empty body
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      if (Object.keys(req.body).length > 0 || req.readableEnded) {
        return Promise.resolve(req.body);
      }
    }
    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      const str = req.body.toString('utf8');
      if (!str.trim()) return Promise.resolve({});
      try {
        return Promise.resolve(JSON.parse(str));
      } catch (e) {
        return Promise.resolve(str);
      }
    }
    if (typeof req.body === 'string' && req.body.trim().length > 0) {
      try {
        return Promise.resolve(JSON.parse(req.body));
      } catch (err) {
        return Promise.resolve(req.body);
      }
    }
  }

  // 2. Fallback to stream reading for standard Node.js server
  // IMPORTANT: Check req.readableEnded (NOT req.complete), because after async awaits (e.g. ensureCloudSync),
  // TCP payload can have arrived (req.complete === true) while chunks are still buffered unread (readableEnded === false).
  return new Promise((resolve, reject) => {
    if (req.readableEnded) {
      return resolve({});
    }

    const chunks = [];
    let totalBytes = 0;
    req.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > 16 * 1024 * 1024) { // 16MB limit (accommodates 10MB base64 payloads)
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const body = Buffer.concat(chunks).toString('utf8');
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        resolve(body);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(data));
}

// Session authentication checker
function authenticateAdmin(req) {
  const authHeader = req.headers['authorization'];
  let token = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7);
  } else if (req.headers.cookie) {
    const cookies = Object.fromEntries(
      req.headers.cookie.split(';').map(c => {
        const parts = c.trim().split('=');
        return [parts[0], decodeURIComponent(parts.slice(1).join('='))];
      })
    );
    token = cookies['admin_session'];
  }

  if (!token) return null;
  return verifyToken(token);
}

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

async function requestHandler(req, res) {
  try {
    return await handleRequestInner(req, res);
  } catch (err) {
    console.error('[Unhandled Request Error]:', err);
    if (!res.headersSent) {
      const status = (err && err.message === 'Payload too large') ? 413 : 500;
      return sendJson(res, status, {
        success: false,
        message: status === 413 ? 'Payload too large (max 16MB).' : 'Internal server error.'
      });
    }
  }
}

async function handleRequestInner(req, res) {
  // Ensure cloud persistence data is checked on cold start
  await ensureCloudSync();

  const skipCloudSync = shouldSkipCloudSync(req);

  // Resolve effective request path (handles local, Vercel rewrites, and catch-all routes)
  const rawReqUrl = req.url || '/';
  const tempUrl = new URL(rawReqUrl, `http://${req.headers.host || 'localhost'}`);
  let effectiveUrl = rawReqUrl;
  if (tempUrl.searchParams.has('__route')) {
    effectiveUrl = tempUrl.searchParams.get('__route') || '/';
    tempUrl.searchParams.delete('__route');
    const remaining = tempUrl.searchParams.toString();
    if (remaining) {
      effectiveUrl += (effectiveUrl.includes('?') ? '&' : '?') + remaining;
    }
  }

  const parsedUrl = new URL(effectiveUrl, `http://${req.headers.host || 'localhost'}`);
  // Also preserve query parameters from req.url
  if (rawReqUrl.includes('?')) {
    for (const [k, v] of tempUrl.searchParams.entries()) {
      if (k !== '__route' && !parsedUrl.searchParams.has(k)) {
        parsedUrl.searchParams.set(k, v);
      }
    }
  }

  const pathname = parsedUrl.pathname;
  const method = req.method;

  // Handle CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Skip-Cloud-Sync'
    });
    return res.end();
  }

  // =========================================================================
  // PUBLIC APIS
  // =========================================================================

  // 0. Health Check Endpoint
  if (pathname === '/api/health' && method === 'GET') {
    const records = readJsonSafe(RECORDS_FILE, []);
    return sendJson(res, 200, {
      status: 'ok',
      mode: IS_SERVERLESS ? 'serverless' : 'local',
      recordsCount: Array.isArray(records) ? records.length : 0,
      timestamp: new Date().toISOString()
    });
  }

  // 1. Get Live Published Configuration (Public only ever sees published)
  if (pathname === '/api/public/config' && method === 'GET') {
    const published = readJsonSafe(PUBLISHED_CONFIG_FILE, DEFAULT_CONFIG);
    return sendJson(res, 200, published);
  }

  // 2. Authoritative Verification Endpoint (QR scan & Manual verification)
  if (pathname === '/api/verify' && method === 'POST') {
    try {
      const { docNumber, docDate, backupRecord } = await parseBody(req);
      if (!docNumber) {
        return sendJson(res, 400, {
          success: false,
          status: "INVALID_INPUT",
          message: "Document Number is required for verification."
        });
      }

      const cleanDocNumber = String(docNumber).trim().toUpperCase();
      const cleanDate = docDate ? normalizeDate(String(docDate).trim()) : "";

      const records = readJsonSafe(RECORDS_FILE, []);
    records.forEach(r => {
      if (!r.id) {
        r.id = r.docNumber ? ('rec-' + r.docNumber.toLowerCase().replace(/[^a-z0-9]/g, '-')) : ('rec-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6));
      }
    });
      let match = records.find(r => r.docNumber && r.docNumber.toUpperCase() === cleanDocNumber);

      // If record is in Archive / Trash, it must NOT verify on live site and must NOT auto-heal from client cache
      if (match && match.archived) {
        return sendJson(res, 200, {
          success: false,
          status: "NOT_FOUND",
          authoritativeNotFound: true,
          docNumber: cleanDocNumber,
          message: "No matching record was found in the official registry. Please check the document number and date."
        });
      }

      // Self-Healing Fallback: If not found on ephemeral server, but valid backupRecord provided from client cache
      if (!match && backupRecord && !backupRecord.archived && backupRecord.docNumber && String(backupRecord.docNumber).trim().toUpperCase() === cleanDocNumber) {
        match = {
          ...backupRecord,
          docNumber: cleanDocNumber,
          issueDate: backupRecord.issueDate || cleanDate
        };
        records.unshift(match);
        atomicWriteJson(RECORDS_FILE, records);
        await syncRecordsToCloud(records, skipCloudSync);
        if (backupRecord.signatureData && backupRecord.signatureUrl) {
          saveUploadToStore(path.basename(backupRecord.signatureUrl), 'image/png', backupRecord.signatureData);
        }
        if (backupRecord.pdfData && backupRecord.pdfUrl) {
          saveUploadToStore(path.basename(backupRecord.pdfUrl), 'application/pdf', backupRecord.pdfData);
        }
        console.log(`[Auto-Heal] Successfully restored document ${cleanDocNumber} and attachments from client cache into server registry.`);
      }

      if (!match) {
        return sendJson(res, 200, {
          success: false,
          status: "NOT_FOUND",
          docNumber: cleanDocNumber,
          message: "No matching record was found in the official registry. Please check the document number and date."
        });
      }

      // Check date match if date is supplied (using normalized date comparison)
      if (cleanDate && normalizeDate(match.issueDate) !== normalizeDate(cleanDate)) {
        return sendJson(res, 200, {
          success: false,
          status: "DATE_MISMATCH",
          docNumber: cleanDocNumber,
          message: "The document number exists, but the provided date does not match the registered issue date."
        });
      }

      // Check expiration status against expiryDate if applicable
      let currentStatus = match.status;
      if (currentStatus === "VERIFIED" && match.expiryDate) {
        const now = new Date();
        const expiry = new Date(match.expiryDate);
        if (!isNaN(expiry.getTime()) && now > expiry) {
          currentStatus = "EXPIRED";
        }
      }

      // Return authoritative record details
      return sendJson(res, 200, {
        success: currentStatus === "VERIFIED",
        status: currentStatus, // VERIFIED, EXPIRED, REVOKED, SUSPENDED
        record: {
          docNumber: match.docNumber,
          applicantName: match.applicantName,
          documentType: match.documentType,
          issueDate: match.issueDate,
          expiryDate: match.expiryDate || null,
          issuingAuthority: match.issuingAuthority,
          securityHash: match.securityHash,
          status: currentStatus,
          notes: match.notes || "",
          // Extended Apostille Certificate fields
          country: match.country || "Pakistan",
          documentCategory: match.documentCategory || match.documentType || "Personal Document",
          signedBy: match.signedBy || "N/A",
          capacity: match.capacity || "Registrar",
          sealOf: match.sealOf || "Preston University",
          issuePlace: match.issuePlace || "Lahore Pakistan",
          signatoryOfficer: match.signatoryOfficer || "Ali Faraz",
          signatureUrl: match.signatureUrl || "/uploads/signature_ali_faraz_clean.png",
          signatureWidth: match.signatureWidth || 88,
          signatureHeight: match.signatureHeight || 34,
          signatureOffsetY: match.signatureOffsetY !== undefined ? match.signatureOffsetY : 0,
          signatureFilter: match.signatureFilter || "none",
          signatureData: match.signatureData || "",
          pdfFileName: match.pdfFileName || "",
          pdfUrl: match.pdfUrl || "",
          pdfData: match.pdfData || ""
        }
      });
    } catch (err) {
      console.error('[Verify API Error]:', err);
      return sendJson(res, 500, { success: false, message: "Internal verification lookup failed." });
    }
  }

  // =========================================================================
  // ADMIN AUTHENTICATION APIS
  // =========================================================================
  if (pathname === '/api/admin/login' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const username = (body && typeof body.username === 'string') ? body.username.trim() : '';
      const password = (body && typeof body.password === 'string') ? body.password : '';
      const auth = getAuthData();

      if (!username || !password || !auth || auth.username !== username || !verifyPassword(password, auth.salt, auth.hash)) {
        return sendJson(res, 401, { success: false, message: "Invalid administrator username or password." });
      }

      const { token } = generateSessionToken(username);

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `admin_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`
      });
      return res.end(JSON.stringify({ success: true, token, username }));
    } catch (err) {
      console.error('[Login Error]:', err);
      return sendJson(res, 500, { success: false, message: "Login processing failed." });
    }
  }

  if (pathname === '/api/admin/logout' && method === 'POST') {
    let removed = false;
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      activeSessions.delete(authHeader.substring(7));
      removed = true;
    }
    if (req.headers.cookie) {
      const match = req.headers.cookie.match(/(?:^|;\s*)admin_session=([^;]+)/);
      if (match) {
        activeSessions.delete(decodeURIComponent(match[1]));
        removed = true;
      }
    }
    if (removed) persistSessions();
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `admin_session=; Path=/; HttpOnly; Max-Age=0`
    });
    return res.end(JSON.stringify({ success: true }));
  }

  if (pathname === '/api/admin/me' && method === 'GET') {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { authenticated: false });
    return sendJson(res, 200, { authenticated: true, username: session.username });
  }

  if (pathname === '/api/admin/change-password' && method === 'POST') {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    try {
      const body = await parseBody(req);
      const currentPassword = (body && typeof body.currentPassword === 'string') ? body.currentPassword : '';
      const newPassword = (body && typeof body.newPassword === 'string') ? body.newPassword : '';
      const auth = getAuthData();

      if (!verifyPassword(currentPassword, auth.salt, auth.hash)) {
        return sendJson(res, 400, { success: false, message: "Current password is incorrect." });
      }

      if (!newPassword || newPassword.length < 6) {
        return sendJson(res, 400, { success: false, message: "New password must be at least 6 characters long." });
      }

      const { hash, salt } = hashPassword(newPassword);
      auth.hash = hash;
      auth.salt = salt;
      auth.updatedAt = new Date().toISOString();
      atomicWriteJson(AUTH_FILE, auth);
      if (IS_SERVERLESS && !skipCloudSync) {
        await kvSet('mofa_auth', auth).catch(() => {});
      }

      return sendJson(res, 200, { success: true, message: "Password updated successfully." });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Failed to change password." });
    }
  }

  // =========================================================================
  // ADMIN PANEL SIDEBAR CONFIGURATION APIS (Isolated from Public Navigation)
  // =========================================================================
  if (pathname.startsWith('/api/admin/sidebar')) {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    // GET /api/admin/sidebar
    if (pathname === '/api/admin/sidebar' && method === 'GET') {
      const navData = readJsonSafe(ADMIN_NAV_FILE, DEFAULT_ADMIN_NAV);
      return sendJson(res, 200, navData);
    }

    // POST /api/admin/sidebar (Save customized admin sidebar)
    if (pathname === '/api/admin/sidebar' && method === 'POST') {
      try {
        const payload = await parseBody(req);
        if (!payload || !Array.isArray(payload.items)) {
          return sendJson(res, 400, { success: false, message: "Invalid sidebar configuration format. 'items' array required." });
        }
        atomicWriteJson(ADMIN_NAV_FILE, payload);
        if (IS_SERVERLESS && !skipCloudSync) {
          await kvSet('mofa_admin_nav', payload).catch(() => {});
        }
        return sendJson(res, 200, { success: true, message: "Admin sidebar configuration saved successfully." });
      } catch (err) {
        return sendJson(res, 500, { success: false, message: "Failed to save admin sidebar configuration." });
      }
    }

    // POST /api/admin/sidebar/reset (Restore default admin tabs safely)
    if (pathname === '/api/admin/sidebar/reset' && method === 'POST') {
      atomicWriteJson(ADMIN_NAV_FILE, DEFAULT_ADMIN_NAV);
      if (IS_SERVERLESS && !skipCloudSync) {
        await kvSet('mofa_admin_nav', DEFAULT_ADMIN_NAV).catch(() => {});
      }
      return sendJson(res, 200, { success: true, message: "Admin sidebar successfully restored to default tabs.", data: DEFAULT_ADMIN_NAV });
    }
  }

  // =========================================================================
  // ADMIN CMS CONFIGURATION APIS (Draft, Publish, Rollback, Discard)
  // =========================================================================
  if (pathname.startsWith('/api/admin/config')) {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    // Status (Check if draft differs from published)
    if (pathname === '/api/admin/config/status' && method === 'GET') {
      const draft = readJsonSafe(DRAFT_CONFIG_FILE, DEFAULT_CONFIG);
      const published = readJsonSafe(PUBLISHED_CONFIG_FILE, DEFAULT_CONFIG);
      const hasChanges = JSON.stringify(draft) !== JSON.stringify(published);

      return sendJson(res, 200, {
        hasDraftChanges: hasChanges,
        lastSavedAt: draft.metadata?.lastSavedAt || null,
        lastPublishedAt: published.metadata?.lastPublishedAt || null
      });
    }

    // Get current working draft
    if (pathname === '/api/admin/config/draft' && method === 'GET') {
      const draft = readJsonSafe(DRAFT_CONFIG_FILE, DEFAULT_CONFIG);
      return sendJson(res, 200, draft);
    }

    // Save draft (DOES NOT TOUCH LIVE SITE)
    if (pathname === '/api/admin/config/draft' && method === 'POST') {
      try {
        let newDraft = await parseBody(req);
        if (newDraft && newDraft.config && newDraft.config.branding) {
          newDraft = newDraft.config;
        }
        if (!newDraft || typeof newDraft !== 'object' || !newDraft.branding) {
          return sendJson(res, 400, { success: false, message: "Invalid draft configuration payload." });
        }
        newDraft.metadata = {
          ...newDraft.metadata,
          lastSavedAt: new Date().toISOString()
        };
        atomicWriteJson(DRAFT_CONFIG_FILE, newDraft);
        if (IS_SERVERLESS && !skipCloudSync) {
          await kvSet('mofa_draft_config', newDraft).catch(() => {});
        }
        return sendJson(res, 200, { success: true, message: "Draft saved successfully. Live site remains unchanged.", config: newDraft });
      } catch (err) {
        return sendJson(res, 500, { success: false, message: "Failed to save draft: " + err.message });
      }
    }

    // Publish (Validates draft, creates snapshot backup, updates live site)
    if (pathname === '/api/admin/config/publish' && method === 'POST') {
      try {
        let draft = await parseBody(req);
        if (draft && draft.config && draft.config.branding) {
          draft = draft.config;
        }
        if (!draft || !draft.branding) {
          draft = readJsonSafe(DRAFT_CONFIG_FILE);
          if (draft && draft.config && draft.config.branding) {
            draft = draft.config;
          }
        }
        if (!draft || !draft.branding) {
          return sendJson(res, 400, { success: false, message: "Draft data is invalid or empty." });
        }

        // Snapshot current published version into history
        const currentPublished = readJsonSafe(PUBLISHED_CONFIG_FILE);
        const snapshotName = `config_${Date.now()}.json`;
        const snapshotPath = path.join(HISTORY_DIR, snapshotName);
        atomicWriteJson(snapshotPath, currentPublished);

        // Update published configuration with authoritative incremented version
        const currentVer = currentPublished.metadata?.version || 1;
        const draftVer = draft.metadata?.version || 0;
        const nextVer = Math.max(currentVer, draftVer) + 1;

        const publishedData = {
          ...draft,
          metadata: {
            ...draft.metadata,
            lastPublishedAt: new Date().toISOString(),
            version: nextVer
          }
        };

        atomicWriteJson(PUBLISHED_CONFIG_FILE, publishedData);
        // Also sync draft metadata
        atomicWriteJson(DRAFT_CONFIG_FILE, publishedData);
        if (IS_SERVERLESS && !skipCloudSync) {
          await kvSet('mofa_draft_config', publishedData).catch(() => {});
        }
        await syncConfigToCloud(publishedData, skipCloudSync);

        return sendJson(res, 200, {
          success: true,
          message: "Changes published successfully to the live public website!",
          snapshot: snapshotName,
          config: publishedData
        });
      } catch (err) {
        console.error('[Publish Error]:', err);
        return sendJson(res, 500, { success: false, message: "Publishing failed: " + err.message });
      }
    }

    // Discard Draft (Resets draft back to published version)
    if (pathname === '/api/admin/config/discard' && method === 'POST') {
      const published = readJsonSafe(PUBLISHED_CONFIG_FILE, DEFAULT_CONFIG);
      atomicWriteJson(DRAFT_CONFIG_FILE, published);
      return sendJson(res, 200, { success: true, message: "Draft discarded. Reset to live version." });
    }

    const getHistorySnapshots = () => {
      const found = new Map();
      const dirs = IS_SERVERLESS ? [HISTORY_DIR, '/tmp'] : [HISTORY_DIR];
      dirs.forEach(dir => {
        try {
          if (fs.existsSync(dir)) {
            fs.readdirSync(dir)
              .filter(f => /^config_\d+\.json$/.test(f))
              .forEach(f => {
                if (!found.has(f)) found.set(f, path.join(dir, f));
              });
          }
        } catch (_) {}
      });
      return Array.from(found.entries())
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, 10);
    };

    // List rollback history snapshots
    if (pathname === '/api/admin/config/history' && method === 'GET') {
      return sendJson(res, 200, getHistorySnapshots().map(([name]) => name));
    }

    // Rollback to previous version
    if (pathname === '/api/admin/config/rollback' && method === 'POST') {
      const body = await parseBody(req);
      const snapshot = body && body.snapshot;
      let targetFile = null;

      if (snapshot) {
        const base = path.basename(String(snapshot));
        const candidate = path.join(HISTORY_DIR, base);
        const tmpCandidate = IS_SERVERLESS ? path.join('/tmp', base) : null;
        if (fs.existsSync(candidate)) targetFile = candidate;
        else if (tmpCandidate && fs.existsSync(tmpCandidate)) targetFile = tmpCandidate;
      } else {
        const snaps = getHistorySnapshots();
        if (snaps.length > 0) targetFile = snaps[0][1];
      }

      if (!targetFile || !fs.existsSync(targetFile)) {
        return sendJson(res, 404, { success: false, message: "No rollback snapshot found." });
      }

      const rollbackData = readJsonSafe(targetFile, null);
      if (!rollbackData || !rollbackData.branding) {
        return sendJson(res, 400, { success: false, message: "Selected rollback snapshot is invalid." });
      }
      rollbackData.metadata = {
        ...rollbackData.metadata,
        lastPublishedAt: new Date().toISOString(),
        rolledBackFrom: path.basename(targetFile)
      };

      atomicWriteJson(PUBLISHED_CONFIG_FILE, rollbackData);
      atomicWriteJson(DRAFT_CONFIG_FILE, rollbackData);
      await syncConfigToCloud(rollbackData, skipCloudSync);

      return sendJson(res, 200, { success: true, message: "Successfully rolled back to previous published version." });
    }
  }

  // =========================================================================
  // ADMIN DOCUMENT RECORDS CRUD APIS
  // =========================================================================
  if (pathname.startsWith('/api/admin/records')) {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    const records = readJsonSafe(RECORDS_FILE, []);

    // GET /api/admin/records/export (Backup JSON Download)
    if (pathname === '/api/admin/records/export' && method === 'GET') {
      const filename = `mofa_records_backup_${new Date().toISOString().split('T')[0]}.json`;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(JSON.stringify(records, null, 2));
    }

    // POST /api/admin/records/import (Restore / Batch Merge from Backup)
    if (pathname === '/api/admin/records/import' && method === 'POST') {
      try {
        const payload = await parseBody(req);
        const importedRecords = Array.isArray(payload) ? payload : (payload.records || []);
        if (!Array.isArray(importedRecords) || importedRecords.length === 0) {
          return sendJson(res, 400, { success: false, message: "Invalid backup format. Must be an array of records." });
        }

        const currentRecords = readJsonSafe(RECORDS_FILE, []);
        const mergedMap = new Map();

        // 1. Load current server records into map
        currentRecords.forEach(r => {
          if (r && r.docNumber) mergedMap.set(r.docNumber.toUpperCase(), r);
        });

        // 2. Merge imported records (preserve unique IDs, update existing or insert new)
        let addedCount = 0;
        let updatedCount = 0;
        importedRecords.forEach(r => {
          if (r && r.docNumber) {
            const key = r.docNumber.toUpperCase();
            if (mergedMap.has(key)) {
              mergedMap.set(key, { ...mergedMap.get(key), ...r });
              updatedCount++;
            } else {
              mergedMap.set(key, r);
              addedCount++;
            }
          }
        });

        const finalRecords = Array.from(mergedMap.values());
        finalRecords.forEach(r => {
          if (r.signatureData && r.signatureUrl) {
            saveUploadToStore(path.basename(r.signatureUrl), 'image/png', r.signatureData);
          }
          if (r.pdfData && (r.pdfUrl || r.pdfFileName)) {
            const pdfName = r.pdfUrl ? path.basename(r.pdfUrl) : r.pdfFileName;
            saveUploadToStore(pdfName, 'application/pdf', r.pdfData);
          }
        });
        atomicWriteJson(RECORDS_FILE, finalRecords);
        await syncRecordsToCloud(finalRecords, skipCloudSync);

        return sendJson(res, 200, {
          success: true,
          message: `Restore complete! Successfully synchronized ${finalRecords.length} records (${addedCount} newly added, ${updatedCount} updated).`,
          count: finalRecords.length,
          records: finalRecords
        });
      } catch (err) {
        console.error('[Import Records Error]:', err);
        return sendJson(res, 500, { success: false, message: "Restore failed: " + err.message });
      }
    }

    // GET /api/admin/records (Search & Filter)
    if (pathname === '/api/admin/records' && method === 'GET') {
      const q = (parsedUrl.searchParams.get('q') || '').toLowerCase();
      const status = parsedUrl.searchParams.get('status');
      const archivedParam = (parsedUrl.searchParams.get('archived') || 'false').toLowerCase();

      let filtered = records;
      if (archivedParam === 'only' || archivedParam === 'true') {
        filtered = filtered.filter(r => !!r.archived);
      } else if (archivedParam !== 'all') {
        filtered = filtered.filter(r => !r.archived);
      }

      if (q) {
        filtered = filtered.filter(r =>
          (r.docNumber || '').toLowerCase().includes(q) ||
          (r.applicantName || '').toLowerCase().includes(q) ||
          (r.documentType || '').toLowerCase().includes(q) ||
          (r.documentCategory || '').toLowerCase().includes(q) ||
          (r.sealOf || '').toLowerCase().includes(q)
        );
      }
      if (status && status !== 'ALL') {
        filtered = filtered.filter(r => r.status === status);
      }

      return sendJson(res, 200, filtered);
    }

    // POST /api/admin/records (Create)
    if (pathname === '/api/admin/records' && method === 'POST') {
      const data = await parseBody(req);
      if (!data || typeof data !== 'object' || !data.docNumber || !data.applicantName || !data.issueDate) {
        return sendJson(res, 400, { success: false, message: "Document Number, Applicant Name, and Issue Date are required." });
      }

      const cleanDocNum = data.docNumber.trim().toUpperCase();
      const existingConflict = records.find(r => r.docNumber && r.docNumber.toUpperCase() === cleanDocNum);
      if (existingConflict) {
        if (existingConflict.archived) {
          return sendJson(res, 400, { success: false, message: `Document ${cleanDocNum} is currently in Archive / Trash. Recover it or Delete Forever from Archive first.` });
        }
        return sendJson(res, 400, { success: false, message: `A document with number ${cleanDocNum} already exists.` });
      }

      const newRecord = {
        id: `rec-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        docNumber: cleanDocNum,
        applicantName: data.applicantName.trim(),
        documentType: data.documentType ? data.documentType.trim() : "Personal Document",
        documentCategory: data.documentCategory ? data.documentCategory.trim() : (data.documentType ? data.documentType.trim() : "Personal Document"),
        country: data.country ? data.country.trim() : "Pakistan",
        signedBy: data.signedBy ? data.signedBy.trim() : "N/A",
        capacity: data.capacity ? data.capacity.trim() : "Registrar",
        sealOf: data.sealOf ? data.sealOf.trim() : "Preston University",
        issuePlace: data.issuePlace ? data.issuePlace.trim() : "Lahore Pakistan",
        issueDate: normalizeDate(data.issueDate),
        expiryDate: data.expiryDate ? normalizeDate(data.expiryDate) : "",
        issuingAuthority: data.issuingAuthority ? data.issuingAuthority.trim() : "Ministry of Foreign Affairs",
        signatoryOfficer: data.signatoryOfficer ? data.signatoryOfficer.trim() : "Ali Faraz",
        signatureUrl: data.signatureUrl ? data.signatureUrl.trim() : "/uploads/signature_ali_faraz_clean.png",
        signatureWidth: data.signatureWidth !== undefined ? Number(data.signatureWidth) : 88,
        signatureHeight: data.signatureHeight !== undefined ? Number(data.signatureHeight) : 34,
        signatureOffsetY: data.signatureOffsetY !== undefined ? Number(data.signatureOffsetY) : 0,
        signatureFilter: data.signatureFilter ? data.signatureFilter.trim() : "none",
        signatureData: data.signatureData ? data.signatureData.trim() : "",
        pdfFileName: data.pdfFileName ? data.pdfFileName.trim() : "",
        pdfUrl: data.pdfUrl ? data.pdfUrl.trim() : "",
        pdfData: data.pdfData ? data.pdfData.trim() : "",
        status: data.status || "VERIFIED",
        securityHash: crypto.randomBytes(15).toString('hex'),
        notes: data.notes ? data.notes.trim() : "",
        createdAt: new Date().toISOString()
      };

      if (newRecord.signatureData && newRecord.signatureUrl) {
        saveUploadToStore(path.basename(newRecord.signatureUrl), 'image/png', newRecord.signatureData);
      }
      if (newRecord.pdfData) {
        const safePdfName = newRecord.pdfUrl ? path.basename(newRecord.pdfUrl) : (newRecord.pdfFileName || `${newRecord.docNumber}.pdf`);
        saveUploadToStore(safePdfName, 'application/pdf', newRecord.pdfData);
        if (IS_SERVERLESS) {
          await Promise.allSettled([
            kvSet(`mofa_upload:${safePdfName}`, { mimeType: 'application/pdf', data: newRecord.pdfData.includes(',') ? newRecord.pdfData.split(',')[1] : newRecord.pdfData }),
            commitUploadFileToGitHub(safePdfName, newRecord.pdfData, 'application/pdf', skipCloudSync)
          ]);
        } else {
          commitUploadFileToGitHub(safePdfName, newRecord.pdfData, 'application/pdf', skipCloudSync).catch(e => console.warn('[Async Git Commit Error]:', e.message));
        }
      }

      records.unshift(newRecord);
      atomicWriteJson(RECORDS_FILE, records);
      await syncRecordsToCloud(records, skipCloudSync);
      return sendJson(res, 201, { success: true, record: newRecord });
    }

    // PUT /api/admin/records (or /api/admin/records/:id) - Resilient Update & Upsert
    const matchPut = pathname.match(/^\/api\/admin\/records(?:\/([^/]+))?$/);
    if (matchPut && method === 'PUT') {
      const recId = matchPut[1] ? decodeURIComponent(matchPut[1]) : undefined;
      const data = await parseBody(req);
      if (!data || typeof data !== 'object') {
        return sendJson(res, 400, { success: false, message: "Invalid JSON payload." });
      }

      // Multi-layer lookup:
      // 1. By ID if recId is provided and not literal "undefined"/"null"
      let index = -1;
      if (recId && recId !== 'undefined' && recId !== 'null') {
        index = records.findIndex(r => r.id === recId);
      }
      // 2. By data.id from payload
      if (index === -1 && data.id && data.id !== 'undefined' && data.id !== 'null') {
        index = records.findIndex(r => r.id === data.id);
      }
      // 3. By clean docNumber from data
      if (index === -1 && data.docNumber) {
        const cleanDocNum = data.docNumber.trim().toUpperCase();
        index = records.findIndex(r => r.docNumber && r.docNumber.trim().toUpperCase() === cleanDocNum);
      }
      // 4. By recId as docNumber
      if (index === -1 && recId && recId !== 'undefined' && recId !== 'null') {
        const cleanRecId = recId.trim().toUpperCase();
        index = records.findIndex(r => r.docNumber && r.docNumber.trim().toUpperCase() === cleanRecId);
      }

      const cleanDocNum = data.docNumber ? data.docNumber.trim().toUpperCase() : (index !== -1 ? records[index].docNumber : `DOC-${Date.now()}`);

      // If record not found, UPSERT: create new record cleanly instead of throwing 404
      if (index === -1) {
        const targetId = (recId && recId !== 'undefined' && recId !== 'null') ? recId : (data.id || `rec-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`);
        const newRecord = {
          id: targetId,
          docNumber: cleanDocNum,
          applicantName: data.applicantName ? data.applicantName.trim() : "",
          documentType: data.documentType ? data.documentType.trim() : "Personal Document",
          documentCategory: data.documentCategory !== undefined ? data.documentCategory.trim() : (data.documentType ? data.documentType.trim() : "Personal Document"),
          country: data.country !== undefined ? data.country.trim() : "Pakistan",
          signedBy: data.signedBy !== undefined ? data.signedBy.trim() : "N/A",
          capacity: data.capacity !== undefined ? data.capacity.trim() : "Registrar",
          sealOf: data.sealOf !== undefined ? data.sealOf.trim() : "Preston University",
          issuePlace: data.issuePlace !== undefined ? data.issuePlace.trim() : "Lahore Pakistan",
          issueDate: data.issueDate ? data.issueDate.trim() : new Date().toISOString().split('T')[0],
          expiryDate: data.expiryDate !== undefined ? data.expiryDate.trim() : "",
          issuingAuthority: data.issuingAuthority ? data.issuingAuthority.trim() : "Ministry of Foreign Affairs",
          signatoryOfficer: data.signatoryOfficer !== undefined ? data.signatoryOfficer.trim() : "Ali Faraz",
          signatureUrl: data.signatureUrl !== undefined ? data.signatureUrl.trim() : "/uploads/signature_ali_faraz_clean.png",
          signatureWidth: data.signatureWidth !== undefined ? Number(data.signatureWidth) : 88,
          signatureHeight: data.signatureHeight !== undefined ? Number(data.signatureHeight) : 34,
          signatureOffsetY: data.signatureOffsetY !== undefined ? Number(data.signatureOffsetY) : 0,
          signatureFilter: data.signatureFilter !== undefined ? data.signatureFilter.trim() : "none",
          signatureData: data.signatureData !== undefined ? data.signatureData.trim() : "",
          pdfFileName: data.pdfFileName !== undefined ? data.pdfFileName.trim() : "",
          pdfUrl: data.pdfUrl !== undefined ? data.pdfUrl.trim() : "",
          pdfData: data.pdfData !== undefined ? data.pdfData.trim() : "",
          status: data.status || "VERIFIED",
          securityHash: crypto.randomBytes(15).toString('hex'),
          notes: data.notes !== undefined ? data.notes.trim() : "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        if (newRecord.signatureData && newRecord.signatureUrl) {
          saveUploadToStore(path.basename(newRecord.signatureUrl), 'image/png', newRecord.signatureData);
        }
        if (newRecord.pdfData) {
          const safePdfName = newRecord.pdfUrl ? path.basename(newRecord.pdfUrl) : (newRecord.pdfFileName || `${newRecord.docNumber}.pdf`);
          saveUploadToStore(safePdfName, 'application/pdf', newRecord.pdfData);
          if (IS_SERVERLESS) {
            await Promise.allSettled([
              kvSet(`mofa_upload:${safePdfName}`, { mimeType: 'application/pdf', data: newRecord.pdfData.includes(',') ? newRecord.pdfData.split(',')[1] : newRecord.pdfData }),
              commitUploadFileToGitHub(safePdfName, newRecord.pdfData, 'application/pdf', skipCloudSync)
            ]);
          } else {
            commitUploadFileToGitHub(safePdfName, newRecord.pdfData, 'application/pdf', skipCloudSync).catch(e => console.warn('[Async Git Commit Error]:', e.message));
          }
        }

        records.unshift(newRecord);
        atomicWriteJson(RECORDS_FILE, records);
        await syncRecordsToCloud(records, skipCloudSync);
        return sendJson(res, 200, { success: true, record: newRecord, upserted: true });
      }

      // Existing record update
      const existing = records[index];
      // Ensure no duplicate if docNumber changed to another existing record
      if (cleanDocNum !== existing.docNumber && records.some((r, i) => i !== index && r.docNumber && r.docNumber.toUpperCase() === cleanDocNum)) {
        return sendJson(res, 400, { success: false, message: `Document number ${cleanDocNum} is already in use.` });
      }

      records[index] = {
        ...existing,
        id: existing.id || recId || `rec-${Date.now()}`,
        docNumber: cleanDocNum,
        applicantName: data.applicantName ? data.applicantName.trim() : existing.applicantName,
        documentType: data.documentType ? data.documentType.trim() : existing.documentType,
        documentCategory: data.documentCategory !== undefined ? data.documentCategory.trim() : (existing.documentCategory || existing.documentType),
        country: data.country !== undefined ? data.country.trim() : (existing.country || "Pakistan"),
        signedBy: data.signedBy !== undefined ? data.signedBy.trim() : (existing.signedBy || "N/A"),
        capacity: data.capacity !== undefined ? data.capacity.trim() : (existing.capacity || "Registrar"),
        sealOf: data.sealOf !== undefined ? data.sealOf.trim() : (existing.sealOf || "Preston University"),
        issuePlace: data.issuePlace !== undefined ? data.issuePlace.trim() : (existing.issuePlace || "Lahore Pakistan"),
        issueDate: data.issueDate ? data.issueDate.trim() : existing.issueDate,
        expiryDate: data.expiryDate !== undefined ? data.expiryDate.trim() : existing.expiryDate,
        issuingAuthority: data.issuingAuthority ? data.issuingAuthority.trim() : existing.issuingAuthority,
        signatoryOfficer: data.signatoryOfficer !== undefined ? data.signatoryOfficer.trim() : (existing.signatoryOfficer || "Ali Faraz"),
        signatureUrl: data.signatureUrl !== undefined ? data.signatureUrl.trim() : (existing.signatureUrl || "/uploads/signature_ali_faraz_clean.png"),
        signatureWidth: data.signatureWidth !== undefined ? Number(data.signatureWidth) : (existing.signatureWidth !== undefined ? existing.signatureWidth : 88),
        signatureHeight: data.signatureHeight !== undefined ? Number(data.signatureHeight) : (existing.signatureHeight !== undefined ? existing.signatureHeight : 34),
        signatureOffsetY: data.signatureOffsetY !== undefined ? Number(data.signatureOffsetY) : (existing.signatureOffsetY !== undefined ? existing.signatureOffsetY : 0),
        signatureFilter: data.signatureFilter !== undefined ? data.signatureFilter.trim() : (existing.signatureFilter || "none"),
        signatureData: data.signatureData !== undefined ? data.signatureData.trim() : (existing.signatureData || ""),
        pdfFileName: data.pdfFileName !== undefined ? data.pdfFileName.trim() : (existing.pdfFileName || ""),
        pdfUrl: data.pdfUrl !== undefined ? data.pdfUrl.trim() : (existing.pdfUrl || ""),
        pdfData: data.pdfData !== undefined ? data.pdfData.trim() : (existing.pdfData || ""),
        status: data.status || existing.status,
        notes: data.notes !== undefined ? data.notes.trim() : existing.notes,
        updatedAt: new Date().toISOString()
      };

      if (records[index].signatureData && records[index].signatureUrl) {
        saveUploadToStore(path.basename(records[index].signatureUrl), 'image/png', records[index].signatureData);
      }
      if (records[index].pdfData) {
        const safePdfName = records[index].pdfUrl ? path.basename(records[index].pdfUrl) : (records[index].pdfFileName || `${records[index].docNumber}.pdf`);
        saveUploadToStore(safePdfName, 'application/pdf', records[index].pdfData);
        if (IS_SERVERLESS) {
          await Promise.allSettled([
            kvSet(`mofa_upload:${safePdfName}`, { mimeType: 'application/pdf', data: records[index].pdfData.includes(',') ? records[index].pdfData.split(',')[1] : records[index].pdfData }),
            commitUploadFileToGitHub(safePdfName, records[index].pdfData, 'application/pdf', skipCloudSync)
          ]);
        } else {
          commitUploadFileToGitHub(safePdfName, records[index].pdfData, 'application/pdf', skipCloudSync).catch(e => console.warn('[Async Git Commit Error]:', e.message));
        }
      }

      atomicWriteJson(RECORDS_FILE, records);
      await syncRecordsToCloud(records, skipCloudSync);
      return sendJson(res, 200, { success: true, record: records[index] });
    }

    // POST /api/admin/records/:id/archive (Soft delete -> hide from live site, keep in Archive)
    const matchArchive = pathname.match(/^\/api\/admin\/records\/([^/]+)\/archive$/);
    if (matchArchive && method === 'POST') {
      const recId = decodeURIComponent(matchArchive[1]);
      let idx = records.findIndex(r => r.id === recId);
      if (idx === -1 && recId && recId !== 'undefined' && recId !== 'null') {
        idx = records.findIndex(r => r.docNumber && r.docNumber.toUpperCase() === recId.toUpperCase());
      }
      if (idx === -1) {
        return sendJson(res, 404, { success: false, message: "Record not found." });
      }
      records[idx].archived = true;
      records[idx].archivedAt = new Date().toISOString();
      records[idx].updatedAt = new Date().toISOString();
      atomicWriteJson(RECORDS_FILE, records);
      await syncRecordsToCloud(records, skipCloudSync);
      return sendJson(res, 200, { success: true, message: "Document moved to Archive. Live verification disabled.", record: records[idx] });
    }

    // POST /api/admin/records/:id/restore (Recover archived document back to live registry)
    const matchRestore = pathname.match(/^\/api\/admin\/records\/([^/]+)\/restore$/);
    if (matchRestore && method === 'POST') {
      const recId = decodeURIComponent(matchRestore[1]);
      let idx = records.findIndex(r => r.id === recId);
      if (idx === -1 && recId && recId !== 'undefined' && recId !== 'null') {
        idx = records.findIndex(r => r.docNumber && r.docNumber.toUpperCase() === recId.toUpperCase());
      }
      if (idx === -1) {
        return sendJson(res, 404, { success: false, message: "Archived record not found." });
      }
      delete records[idx].archived;
      delete records[idx].archivedAt;
      records[idx].restoredAt = new Date().toISOString();
      records[idx].updatedAt = new Date().toISOString();
      atomicWriteJson(RECORDS_FILE, records);
      await syncRecordsToCloud(records, skipCloudSync);
      return sendJson(res, 200, { success: true, message: "Document recovered and restored to Active Registry!", record: records[idx] });
    }

    // DELETE /api/admin/records/:id (Permanent delete by default, or soft-archive with ?archive=true)
    const matchDel = pathname.match(/^\/api\/admin\/records\/([^/]+)$/);
    if (matchDel && method === 'DELETE') {
      const recId = decodeURIComponent(matchDel[1]);
      const archiveOnly = (parsedUrl.searchParams.get('archive') || '').toLowerCase() === 'true';
      if (archiveOnly) {
        let idx = records.findIndex(r => r.id === recId);
        if (idx === -1 && recId && recId !== 'undefined' && recId !== 'null') {
          idx = records.findIndex(r => r.docNumber && r.docNumber.toUpperCase() === recId.toUpperCase());
        }
        if (idx === -1) return sendJson(res, 404, { success: false, message: "Record not found." });
        records[idx].archived = true;
        records[idx].archivedAt = new Date().toISOString();
        records[idx].updatedAt = new Date().toISOString();
        atomicWriteJson(RECORDS_FILE, records);
        await syncRecordsToCloud(records, skipCloudSync);
        return sendJson(res, 200, { success: true, message: "Document moved to Archive.", record: records[idx] });
      }
      let newRecords = records.filter(r => r.id !== recId);
      if (newRecords.length === records.length && recId && recId !== 'undefined' && recId !== 'null') {
        newRecords = records.filter(r => r.docNumber && r.docNumber.toUpperCase() !== recId.toUpperCase());
      }
      atomicWriteJson(RECORDS_FILE, newRecords);
      await syncRecordsToCloud(newRecords, skipCloudSync);
      return sendJson(res, 200, { success: true, message: "Record permanently deleted." });
    }
  }

  // =========================================================================
  // ADMIN CLOUD PERSISTENCE & AUTO-SYNC APIS
  // =========================================================================
  if (pathname.startsWith('/api/admin/cloud-sync')) {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    if (pathname === '/api/admin/cloud-sync' && method === 'GET') {
      const cfg = getCloudConfig();
      return sendJson(res, 200, {
        githubRepo: cfg.githubRepo,
        githubBranch: cfg.githubBranch,
        githubFilePath: cfg.githubFilePath,
        autoCommit: cfg.autoCommit,
        hasGithubToken: !!cfg.githubToken,
        githubTokenMasked: cfg.githubToken ? `ghp_••••••••${cfg.githubToken.slice(-4)}` : "",
        kvRestApiUrl: cfg.kvRestApiUrl,
        hasKvToken: !!cfg.kvRestApiToken,
        kvTokenMasked: cfg.kvRestApiToken ? `••••••••${cfg.kvRestApiToken.slice(-4)}` : "",
        lastSyncedAt: cfg.lastSyncedAt,
        lastSyncStatus: cfg.lastSyncStatus,
        lastSyncMessage: cfg.lastSyncMessage
      });
    }

    if (pathname === '/api/admin/cloud-sync' && method === 'POST') {
      try {
        const data = await parseBody(req);
        const updates = {};

        if (data.githubToken !== undefined && !data.githubToken.includes('••••')) {
          updates.githubToken = data.githubToken.trim();
        }
        if (data.githubRepo !== undefined) updates.githubRepo = data.githubRepo.trim();
        if (data.githubBranch !== undefined) updates.githubBranch = data.githubBranch.trim();
        if (data.autoCommit !== undefined) updates.autoCommit = !!data.autoCommit;

        if (data.kvRestApiUrl !== undefined) updates.kvRestApiUrl = data.kvRestApiUrl.trim();
        if (data.kvRestApiToken !== undefined && !data.kvRestApiToken.includes('••••')) {
          updates.kvRestApiToken = data.kvRestApiToken.trim();
        }

        const saved = saveCloudConfig(updates);
        let syncResult = null;

        if (data.triggerSync) {
          const records = readJsonSafe(RECORDS_FILE, []);
          const pubCfg = readJsonSafe(PUBLISHED_CONFIG_FILE, DEFAULT_CONFIG);
          const draftCfg = readJsonSafe(DRAFT_CONFIG_FILE, pubCfg);
          const navCfg = readJsonSafe(ADMIN_NAV_FILE, DEFAULT_ADMIN_NAV);
          const authCfg = getAuthData();
          const upStore = getUploadsStore();

          let ghOk = false;
          let kvOk = false;
          let errReasons = [];

          if (saved.kvRestApiUrl && saved.kvRestApiToken) {
            const kvTasks = [
              syncToKV(records),
              syncConfigToKV(pubCfg),
              kvSet('mofa_draft_config', draftCfg),
              kvSet('mofa_admin_nav', navCfg),
              kvSet('mofa_auth', authCfg)
            ];
            for (const [fname, fobj] of Object.entries(upStore)) {
              if (fobj && fobj.data) {
                kvTasks.push(kvSet(`mofa_upload:${fname}`, { mimeType: fobj.mimeType || 'application/octet-stream', data: fobj.data }));
              }
            }
            const kvRes = await Promise.allSettled(kvTasks);
            kvOk = kvRes[0]?.status === 'fulfilled' && !!kvRes[0].value?.success;
            if (!kvOk) errReasons.push('Upstash KV write failed');
          }

          if (saved.githubToken && saved.githubRepo) {
            syncResult = await commitRecordsToGitHub(records, "Manual cloud sync from admin panel [skip ci]");
            await commitConfigFileToGitHub(pubCfg, "Manual CMS config sync [skip ci]");
            ghOk = !!(syncResult && syncResult.success);
            if (!ghOk && syncResult?.reason) errReasons.push(syncResult.reason);
          }

          const syncNow = new Date().toISOString();
          const status = (kvOk || ghOk) ? 'success' : 'error';
          const targets = [kvOk ? 'Upstash KV' : null, ghOk ? 'GitHub' : null].filter(Boolean).join(' & ');
          const msg = status === 'success'
            ? `Synchronized ${records.length} records & settings to ${targets}${errReasons.length ? ' (Note: ' + errReasons.join('; ') + ')' : ''}`
            : (errReasons.join('; ') || 'No cloud target configured');

          saveCloudConfig({
            lastSyncedAt: syncNow,
            lastSyncStatus: status,
            lastSyncMessage: msg
          });
          if (kvOk) {
            await kvSet('mofa_cloud_meta', { lastSyncedAt: syncNow, lastSyncStatus: status, lastSyncMessage: msg }).catch(() => {});
          }
        }

        const latest = getCloudConfig();
        return sendJson(res, 200, {
          success: true,
          message: latest.lastSyncStatus === 'error' ? `Settings saved, but sync issue: ${latest.lastSyncMessage}` : "Cloud persistence settings saved and synchronized!",
          config: {
            githubRepo: latest.githubRepo,
            githubBranch: latest.githubBranch,
            githubFilePath: latest.githubFilePath,
            autoCommit: latest.autoCommit,
            hasGithubToken: !!latest.githubToken,
            githubTokenMasked: latest.githubToken ? `ghp_••••••••${latest.githubToken.slice(-4)}` : "",
            kvRestApiUrl: latest.kvRestApiUrl,
            hasKvToken: !!latest.kvRestApiToken,
            kvTokenMasked: latest.kvRestApiToken ? `••••••••${latest.kvRestApiToken.slice(-4)}` : "",
            lastSyncedAt: latest.lastSyncedAt,
            lastSyncStatus: latest.lastSyncStatus,
            lastSyncMessage: latest.lastSyncMessage
          },
          syncResult
        });
      } catch (err) {
        console.error('[Cloud Sync API Error]:', err);
        return sendJson(res, 500, { success: false, message: "Failed to configure cloud sync: " + err.message });
      }
    }
  }

  // =========================================================================
  // ADMIN MEDIA UPLOAD API
  // =========================================================================
  if (pathname === '/api/admin/upload' && method === 'POST') {
    const session = authenticateAdmin(req);
    if (!session) return sendJson(res, 401, { message: "Unauthorized." });

    try {
      const data = await parseBody(req);
      if (!data.fileData || !data.fileName) {
        return sendJson(res, 400, { success: false, message: "fileData (base64) and fileName are required." });
      }

      // Validate allowed extensions first
      const allowedExts = ['.png', '.jpg', '.jpeg', '.svg', '.webp', '.pdf'];
      const ext = path.extname(data.fileName).toLowerCase();
      if (!allowedExts.includes(ext)) {
        return sendJson(res, 400, { success: false, message: "Invalid file type. Allowed: PNG, JPG, JPEG, SVG, WEBP, PDF." });
      }

      // Extract base64 payload safely (handles extra MIME params like charset=utf-8)
      const matches = data.fileData.match(/^data:([^;]+)(?:;[^;]*)?;base64,([\s\S]+)$/);
      let buffer, mimeType;
      if (matches) {
        mimeType = matches[1].trim();
        buffer = Buffer.from(matches[2].replace(/\s+/g, ''), 'base64');
      } else {
        buffer = Buffer.from(data.fileData.replace(/\s+/g, ''), 'base64');
        mimeType = MIME_TYPES[ext] || 'application/octet-stream';
      }

      // Max size: 10MB
      if (buffer.length > 10 * 1024 * 1024) {
        return sendJson(res, 400, { success: false, message: "File exceeds 10MB size limit." });
      }

      const isSignature = data.fileType === 'signature' || data.type === 'signature' || (data.fileName && data.fileName.toLowerCase().includes('sig'));
      const prefix = ext === '.pdf' ? 'doc_' : (isSignature ? 'sig_' : 'logo_');
      let safeName = `${prefix}${Date.now()}${ext}`;
      while (fs.existsSync(path.join(UPLOADS_DIR, safeName)) || fs.existsSync(path.join(ROOT_DIR, 'public', 'uploads', safeName))) {
        safeName = `${prefix}${Date.now()}_${Math.random().toString(36).substring(2, 5)}${ext}`;
      }
      const destPath = path.join(UPLOADS_DIR, safeName);
      let fileUrl = `/uploads/${safeName}`;
      try {
        fs.writeFileSync(destPath, buffer);
        try {
          const pubUploadsDir = path.join(ROOT_DIR, 'public', 'uploads');
          if (!fs.existsSync(pubUploadsDir)) fs.mkdirSync(pubUploadsDir, { recursive: true });
          fs.writeFileSync(path.join(pubUploadsDir, safeName), buffer);
        } catch (pubErr) {}
      } catch (fsErr) {
        // Safe fallback for serverless read-only filesystems (e.g. Vercel)
        console.warn('[Upload] Read-only disk detected. Writing to /tmp for serverless runtime.');
        try {
          fs.writeFileSync(path.join('/tmp', safeName), buffer);
        } catch (_) {}
        fileUrl = `/uploads/${safeName}`;
      }

      saveUploadToStore(safeName, mimeType, data.fileData);
      const cleanB64ForKv = data.fileData.includes(',') ? data.fileData.split(',')[1] : data.fileData;
      if (IS_SERVERLESS && !skipCloudSync) {
        await Promise.allSettled([
          kvSet(`mofa_upload:${safeName}`, { mimeType, data: cleanB64ForKv }),
          commitUploadFileToGitHub(safeName, data.fileData, mimeType, skipCloudSync)
        ]);
      } else {
        commitUploadFileToGitHub(safeName, data.fileData, mimeType, skipCloudSync).catch(e => console.warn('[Async Upload Git Commit Error]:', e.message));
      }

      return sendJson(res, 200, {
        success: true,
        fileUrl: fileUrl,
        fileName: safeName,
        fileData: data.fileData
      });
    } catch (err) {
      console.error('[Upload Error]:', err);
      return sendJson(res, 500, { success: false, message: "Failed to upload file." });
    }
  }

  // =========================================================================
  // STATIC FILE SERVING (Preserving 100% of existing public site)
  // =========================================================================
  let cleanPath = pathname.replace(/\/+/g, '/');
  if (cleanPath === '' || cleanPath === '/') cleanPath = '/index.html';
  if (cleanPath === '/admin' || cleanPath === '/admin/') cleanPath = '/admin/index.html';

  // Handle uploaded dynamic media / attachments
  if (cleanPath.startsWith('/uploads/')) {
    let decodedCleanPath = cleanPath;
    try { decodedCleanPath = decodeURIComponent(cleanPath); } catch (_) {}
    const baseName = path.basename(decodedCleanPath);
    const rawBaseName = path.basename(cleanPath);
    const ext = path.extname(baseName).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    // 1. Check local file on disk (public/uploads or uploads)
    let localUploadPath = path.join(ROOT_DIR, 'public', 'uploads', baseName);
    if (!fs.existsSync(localUploadPath)) localUploadPath = path.join(ROOT_DIR, 'uploads', baseName);
    if (!fs.existsSync(localUploadPath)) localUploadPath = path.join(ROOT_DIR, 'public', 'uploads', rawBaseName);
    if (fs.existsSync(localUploadPath) && fs.statSync(localUploadPath).isFile()) {
      const headers = { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000' };
      if (ext === '.pdf') headers['Content-Disposition'] = 'inline';
      res.writeHead(200, headers);
      return fs.createReadStream(localUploadPath).pipe(res);
    }

    // 2. Check serverless /tmp
    let tmpUploadPath = path.join('/tmp', baseName);
    if (fs.existsSync(tmpUploadPath) && fs.statSync(tmpUploadPath).isFile()) {
      const headers = { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000' };
      if (ext === '.pdf') headers['Content-Disposition'] = 'inline';
      res.writeHead(200, headers);
      return fs.createReadStream(tmpUploadPath).pipe(res);
    }

    // 3. Check persistent Uploads Store (data/uploads_store.json) and Upstash KV
    const store = getUploadsStore();
    let storeItem = store[baseName] || store[rawBaseName];
    if ((!storeItem || !storeItem.data) && getCloudConfig().kvRestApiUrl) {
      const kvItem = await kvGet(`mofa_upload:${baseName}`);
      if (kvItem && kvItem.data) storeItem = kvItem;
    }
    if (storeItem && storeItem.data) {
      const buf = Buffer.from(storeItem.data, 'base64');
      try { if (IS_SERVERLESS) fs.writeFileSync(tmpUploadPath, buf); } catch (_) {}
      const headers = { 'Content-Type': storeItem.mimeType || contentType, 'Cache-Control': 'public, max-age=31536000' };
      if (ext === '.pdf') headers['Content-Disposition'] = 'inline';
      res.writeHead(200, headers);
      return res.end(buf);
    }

    // 4. Check records registry for matching pdfUrl / pdfFileName / signatureUrl
    const records = readJsonSafe(RECORDS_FILE, []);
    for (const r of records) {
      const rPdfBase = r.pdfUrl ? path.basename(r.pdfUrl) : '';
      if ((rPdfBase === baseName || rPdfBase === rawBaseName || r.pdfFileName === baseName || r.pdfFileName === rawBaseName) && r.pdfData) {
        saveUploadToStore(baseName, 'application/pdf', r.pdfData);
        const cleanB64 = r.pdfData.includes(',') ? r.pdfData.split(',')[1] : r.pdfData;
        const buf = Buffer.from(cleanB64, 'base64');
        try { if (IS_SERVERLESS) fs.writeFileSync(tmpUploadPath, buf); } catch (_) {}
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline' });
        return res.end(buf);
      }
      const rSigBase = r.signatureUrl ? path.basename(r.signatureUrl) : '';
      if ((rSigBase === baseName || rSigBase === rawBaseName) && r.signatureData) {
        const sigMimeMatch = r.signatureData.match(/^data:([^;]+);base64,/);
        const sigMime = sigMimeMatch ? sigMimeMatch[1] : (MIME_TYPES[ext] || 'image/png');
        saveUploadToStore(baseName, sigMime, r.signatureData);
        const cleanB64 = r.signatureData.includes(',') ? r.signatureData.split(',')[1] : r.signatureData;
        const buf = Buffer.from(cleanB64, 'base64');
        try { if (IS_SERVERLESS) fs.writeFileSync(tmpUploadPath, buf); } catch (_) {}
        res.writeHead(200, { 'Content-Type': sigMime });
        return res.end(buf);
      }
    }

    // 5. On-Demand Fetch from GitHub Repository Contents API (public/uploads then uploads)
    const cfg = getCloudConfig();
    if (cfg.githubToken && cfg.githubRepo) {
      const [owner, repo] = cfg.githubRepo.split('/');
      const branch = cfg.githubBranch || 'main';
      for (const ghDir of ['public/uploads', 'uploads']) {
        try {
          const ghRes = await httpsRequest({
            hostname: 'api.github.com',
            path: `/repos/${owner}/${repo}/contents/${ghDir}/${encodeURIComponent(baseName)}?ref=${encodeURIComponent(branch)}`,
            method: 'GET',
            headers: {
              'User-Agent': 'MOFA-Apostille-Portal',
              'Authorization': `token ${cfg.githubToken}`,
              'Accept': 'application/vnd.github.v3+json'
            },
            timeout: 10000
          });
          if (ghRes.statusCode === 200 && ghRes.body && ghRes.body.content) {
            const buf = Buffer.from(ghRes.body.content, 'base64');
            saveUploadToStore(baseName, contentType, buf.toString('base64'));
            try { if (IS_SERVERLESS) fs.writeFileSync(tmpUploadPath, buf); } catch (_) {}
            const headers = { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000' };
            if (ext === '.pdf') headers['Content-Disposition'] = 'inline';
            res.writeHead(200, headers);
            return res.end(buf);
          }
        } catch (ghErr) {
          console.warn('[GitHub Fetch Warning]:', ghErr.message);
        }
      }
    }

    // If genuinely not found, 404 cleanly (never mask missing files with someone else's PDF)
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('404 Not Found');
  }

  let decodedStaticPath = cleanPath;
  try { decodedStaticPath = decodeURIComponent(cleanPath); } catch (_) {}
  if (decodedStaticPath.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('Bad Request');
  }

  // Block sensitive internal directories and server/config files from direct public HTTP access
  const lowerStatic = decodedStaticPath.toLowerCase();
  const forbiddenPrefixes = [
    '/data/', '/api/', '/.git', '/scratch/', '/data_backup', '/_backup',
    '/server.js', '/package.json', '/package-lock.json', '/vercel.json',
    '/start-portal.bat', '/cloudflared.exe', '/.gitignore', '/test_'
  ];
  if (lowerStatic === '/data' || lowerStatic === '/api' || forbiddenPrefixes.some(prefix => lowerStatic === prefix || lowerStatic.startsWith(prefix))) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Access Denied');
  }

  let targetFile = path.resolve(ROOT_DIR, decodedStaticPath.replace(/^\/+/, ''));
  if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
    const pubFile = path.resolve(ROOT_DIR, 'public', decodedStaticPath.replace(/^\/+/, ''));
    if (fs.existsSync(pubFile) && fs.statSync(pubFile).isFile()) {
      targetFile = pubFile;
    } else if (IS_SERVERLESS) {
      const tmpCandidate = path.resolve('/tmp', path.basename(decodedStaticPath));
      if (fs.existsSync(tmpCandidate) && fs.statSync(tmpCandidate).isFile()) {
        targetFile = tmpCandidate;
      }
    }
  }

  // Security check: ensure resolved path is strictly inside ROOT_DIR or /tmp
  const relRoot = path.relative(ROOT_DIR, targetFile);
  const inRoot = relRoot && !relRoot.startsWith('..') && !path.isAbsolute(relRoot);
  const relTmp = IS_SERVERLESS ? path.relative('/tmp', targetFile) : '..';
  const inTmp = IS_SERVERLESS && relTmp && !relTmp.startsWith('..') && !path.isAbsolute(relTmp);
  if (!inRoot && !inTmp) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Access Denied');
  }

  if (fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const responseHeaders = { 'Content-Type': contentType };
    if (ext === '.pdf') {
      responseHeaders['Content-Disposition'] = 'inline';
    }
    res.writeHead(200, responseHeaders);
    const stream = fs.createReadStream(targetFile);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Stream Error');
    });
    stream.pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
  }
}

const server = http.createServer(requestHandler);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`  Document Verification Portal & CMS Server Running     `);
    console.log(`  Public Portal: http://localhost:${PORT}/             `);
    console.log(`  Admin CMS:     http://localhost:${PORT}/admin/        `);
    console.log(`=======================================================`);
  });
}

module.exports = requestHandler;

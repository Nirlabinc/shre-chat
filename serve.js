// Shre Chat — production static server with shre-router proxy + session sync + WebSocket
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
// net.createConnection removed — using http upgrade proxy instead
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  appendFileSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  renameSync,
} from 'node:fs';
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { join, extname, resolve, normalize, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { URL } from 'node:url';
import { spawn, execSync } from 'node:child_process';
import pg from 'pg';
import { Readable } from 'node:stream';
import { WebSocketServer } from 'ws';
import {
  createLogger,
  extractCorrelationId,
  createEventBus,
  createLifecycleEmitter,
  serviceUrl,
  infraUrl,
  createFeedbackPipeline,
  createServiceClient,
} from 'shre-sdk';
import { generateServiceHMAC } from 'shre-sdk/auth';

/** Universal service client — retry + circuit breaker for inter-service calls */
const svc = createServiceClient('shre-chat');
import { createConversationLearner } from 'shre-sdk/rag';
import { writeConversation, startWALReplay, enableBufferedTraining } from 'shre-sdk/training';
import { createHeartbeatMonitor } from 'shre-sdk/heartbeat';
import {
  createTraceMiddleware,
  getRecentTraces,
  getRecentFailures,
  getTraceStats,
} from 'shre-sdk/trace';
import { registerAuthRoutes } from './routes/auth.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { registerIntentRouter } from './routes/intent-router.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSuggestionsRoutes } from './routes/suggestions.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerReportRoutes, checkDueReports } from './routes/reports.js';
import { registerHandoffRoutes } from './routes/handoff.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerPushRoutes } from './routes/push.js';
import { registerAgentWorkspaceRoutes } from './routes/agent-workspace.js';
import {
  initVoiceQualityMonitor,
  recordVoiceFailure,
  getVoiceQualityStats,
} from './routes/voice-quality-monitor.js';
import { createConversationEvaluator } from './routes/conversation-evaluator.js';
import {
  registerCliLedgerRoutes,
  createSession,
  getOrCreateActiveSession,
  appendUserMessage,
  appendCliResponse,
  appendToolEvent,
  buildSessionContext,
} from './routes/cli-ledger.js';
import { registerCliHandoffRoutes, extractStructuredPlan } from './routes/cli-handoff.js';

// ── Trust mkcert CA so Node verifies local TLS certs properly ──
const _mkcertCA = join(homedir(), 'Library', 'Application Support', 'mkcert', 'rootCA.pem');
if (existsSync(_mkcertCA) && !process.env.NODE_EXTRA_CA_CERTS) {
  process.env.NODE_EXTRA_CA_CERTS = _mkcertCA;
}

const PORT = Number(process.env.PORT) || 5510;
const ALLOW_DIRECT_MODE = process.env.SHRE_CHAT_ALLOW_DIRECT_MODE === 'true';
const STRICT_AUTH = process.env.SHRE_CHAT_STRICT_AUTH !== 'false';
const FAIL_FAST_ON_CRITICAL_DEPS = process.env.SHRE_CHAT_FAIL_FAST_DEPS !== 'false';
const _serverStartedAt = new Date().toISOString();
let _investorCache = null;
let _investorCacheAt = 0;
const log = createLogger('shre-chat');
const eventBus = createEventBus('shre-chat');
const conversationLearner = createConversationLearner('shre-chat', { logger: log, eventBus });
const feedbackPipeline = createFeedbackPipeline({ agentId: 'chat-service', workspaceId: 'shre' });
const lifecycle = createLifecycleEmitter(eventBus, 'shre-chat', { port: PORT });
const heartbeat = createHeartbeatMonitor('shre-chat', {
  intervalMs: 30_000,
  publishFn: (event, severity, data) => eventBus.publish(event, severity, data),
});
heartbeat.registerDependency('cortexdb', `${infraUrl('cortexservice-api')}/health/live`);
heartbeat.registerDependency('shre-router', `${serviceUrl('shre-router')}/health`);
const DIST = join(import.meta.dirname, 'dist');
const ROUTER_PORT = Number(new URL(serviceUrl('shre-router')).port);
const GATEWAY_HOME = join(homedir(), '.openclaw');
const MIB007_BASE_URL = process.env.MIB007_URL || serviceUrl('mib007');
const MIB007_URL = new URL(MIB007_BASE_URL);
const MIB007_HOST = MIB007_URL.hostname;
const MIB007_PORT = Number(MIB007_URL.port || (MIB007_URL.protocol === 'https:' ? 443 : 80));
const CORTEXDB_URL = process.env.CORTEXDB_URL || infraUrl('cortexservice-api');

function parseDatabaseUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: Number(parsed.port || '5432'),
      user: decodeURIComponent(parsed.username || ''),
      password: decodeURIComponent(parsed.password || ''),
      database: (parsed.pathname || '').replace(/^\//, ''),
    };
  } catch {
    return null;
  }
}

const hasExplicitCortexPgConfig = Boolean(
  process.env.CORTEX_PG_URL ||
  process.env.CORTEX_PG_HOST ||
  process.env.CORTEX_PG_PORT ||
  process.env.CORTEX_PG_USER ||
  process.env.CORTEX_PG_PASSWORD ||
  process.env.CORTEX_PG_DATABASE,
);
const dbUrl = parseDatabaseUrl(process.env.CORTEX_PG_URL);
const cortexPgConfig = {
  host: process.env.CORTEX_PG_HOST || dbUrl?.host || '127.0.0.1',
  port: Number(process.env.CORTEX_PG_PORT || dbUrl?.port || 5433),
  user: process.env.CORTEX_PG_USER || dbUrl?.user || 'cortex',
  password: process.env.CORTEX_PG_PASSWORD || dbUrl?.password || '',
  database: process.env.CORTEX_PG_DATABASE || dbUrl?.database || 'cortexdb',
};

if (!hasExplicitCortexPgConfig) {
  log.info(
    '[startup] CortexDB PostgreSQL not configured — analytics, StorePulse polling, and JTI revocation checks run degraded',
  );
} else if (process.env.NODE_ENV === 'production' && !cortexPgConfig.password) {
  log.warn('[startup] CORTEX_PG_PASSWORD not set — CortexDB analytics routes will fail');
}

// ── CortexDB PostgreSQL pool (replaces execSync docker exec psql) ──
const cortexPool = hasExplicitCortexPgConfig
  ? new pg.Pool({
      host: cortexPgConfig.host,
      port: cortexPgConfig.port,
      user: cortexPgConfig.user,
      password: cortexPgConfig.password,
      database: cortexPgConfig.database,
      max: 5,
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
    })
  : null;
cortexPool?.on('error', (err) =>
  log.warn('[cortexPool] Idle client error', { error: err.message }),
);

// ── Gateway token — read from config server-side (never expose in bundle) ──
let GATEWAY_TOKEN = '';
try {
  const ocConfig = JSON.parse(readFileSync(join(GATEWAY_HOME, 'openclaw.json'), 'utf8')); // legacy config file path
  // Token lives at gateway.auth.token in config
  GATEWAY_TOKEN = ocConfig?.gateway?.auth?.token || ocConfig?.auth?.token || '';
} catch {
  /* will fail gracefully — gateway calls won't auth */
}

// ── MIB007 service token — for loopback API calls to MIB007 ──
let MIB007_SERVICE_TOKEN = '';
try {
  const svcTokens = JSON.parse(
    readFileSync(join(homedir(), '.shre', 'service-tokens.json'), 'utf8'),
  );
  MIB007_SERVICE_TOKEN = svcTokens.mib007 || '';
} catch {
  /* no service token — MIB007 proxy will fail auth */
}

// ── Service tokens for inter-service auth ──
let CONTACTS_TOKEN = process.env.SHRE_CONTACTS_TOKEN || '';
try {
  const vaultScript = join(import.meta.dirname, '..', 'scripts', 'vault-read.sh');
  if (!CONTACTS_TOKEN && existsSync(vaultScript)) {
    const vaultOut = execSync('bash scripts/vault-read.sh tokens.env', {
      cwd: join(import.meta.dirname, '..'),
      timeout: 5000,
    }).toString('utf-8');
    const match = vaultOut.match(/SHRE_CONTACTS_TOKEN=([^\s\n]+)/);
    if (match) CONTACTS_TOKEN = match[1].trim();
  }
  if (CONTACTS_TOKEN) log.info('Contacts token loaded');
} catch (err) {
  log.warn('Failed to load contacts token:', err.message);
}

// ── Anthropic API key — for direct provider calls ──
let ANTHROPIC_API_KEY = '';
let OPENAI_API_KEY = '';
try {
  // Try auth-profiles first, then env
  const agentDirs = readdirSync(join(GATEWAY_HOME, 'agents'));
  for (const dir of agentDirs) {
    const authPath = join(GATEWAY_HOME, 'agents', dir, 'agent', 'auth-profiles.json');
    if (existsSync(authPath)) {
      const profiles = JSON.parse(readFileSync(authPath, 'utf8'));
      if (!ANTHROPIC_API_KEY) {
        const key =
          profiles?.profiles?.['anthropic:default']?.key ||
          Object.values(profiles?.profiles || {}).find((p) => p?.key?.startsWith('sk-ant-'))?.key;
        if (key) ANTHROPIC_API_KEY = key;
      }
      if (!OPENAI_API_KEY) {
        const key =
          profiles?.profiles?.['openai:default']?.key ||
          Object.values(profiles?.profiles || {}).find((p) => p?.key?.startsWith('sk-proj'))?.key;
        if (key) OPENAI_API_KEY = key;
      }
      if (ANTHROPIC_API_KEY && OPENAI_API_KEY) break;
    }
  }
  if (!ANTHROPIC_API_KEY) ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
  if (!OPENAI_API_KEY) OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
} catch {
  /* suggestions will gracefully fail */
}

// ─── Chat Session DB (SQLite) ────────────────────────────────────
import Database from 'better-sqlite3';

const CHAT_DB_PATH = join(homedir(), '.shre', 'chat-sessions.db');
mkdirSync(join(homedir(), '.shre'), { recursive: true });
const chatDb = new Database(CHAT_DB_PATH);
chatDb.pragma('journal_mode = WAL');
chatDb.pragma('busy_timeout = 5000');
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS chat_sessions (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL DEFAULT 'New chat',
    agent_id     TEXT NOT NULL DEFAULT 'main',
    messages     TEXT NOT NULL DEFAULT '[]',
    pinned       INTEGER NOT NULL DEFAULT 0,
    folder       TEXT,
    tags         TEXT,
    system_prompt TEXT,
    parent_id    TEXT,
    user_id      TEXT NOT NULL DEFAULT 'system',
    tenant_id    TEXT NOT NULL DEFAULT 'default',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON chat_sessions(updated_at);

  CREATE TABLE IF NOT EXISTS deleted_sessions (
    id           TEXT PRIMARY KEY,
    title        TEXT,
    agent_id     TEXT,
    messages     TEXT,
    pinned       INTEGER,
    folder       TEXT,
    tags         TEXT,
    system_prompt TEXT,
    parent_id    TEXT,
    user_id      TEXT,
    tenant_id    TEXT,
    created_at   INTEGER,
    updated_at   INTEGER,
    deleted_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    deleted_by   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_deleted_at ON deleted_sessions(deleted_at);
`);

// ── Chat Messages (individual message persistence) ──────────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    role        TEXT NOT NULL,
    content     TEXT NOT NULL,
    model       TEXT,
    agent_id    TEXT,
    user_id     TEXT NOT NULL DEFAULT 'system',
    metadata    TEXT DEFAULT '{}',
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session ON chat_messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_agent ON chat_messages(agent_id, created_at);
`);

// ── Migration: add tenant isolation columns ────────────────────────
// ALTER TABLE ADD COLUMN is safe in SQLite — no-ops if column already exists
try {
  chatDb.exec(`ALTER TABLE chat_sessions ADD COLUMN user_id TEXT NOT NULL DEFAULT 'system'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE chat_sessions ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE chat_sessions ADD COLUMN summary TEXT`);
} catch {} // Auto-generated session summary
try {
  chatDb.exec(`ALTER TABLE chat_sessions ADD COLUMN folder TEXT`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE deleted_sessions ADD COLUMN user_id TEXT`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE deleted_sessions ADD COLUMN tenant_id TEXT`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE deleted_sessions ADD COLUMN folder TEXT`);
} catch {}
chatDb.exec(`
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON chat_sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_tenant ON chat_sessions(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_user_tenant ON chat_sessions(user_id, tenant_id);
  CREATE INDEX IF NOT EXISTS idx_deleted_user ON deleted_sessions(user_id);
`);

// ── Voice Intent Learning DB ──────────────────────────────────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS voice_intents (
    id TEXT PRIMARY KEY,
    pattern TEXT NOT NULL,
    normalized TEXT NOT NULL,
    intent TEXT NOT NULL,
    target_app TEXT NOT NULL,
    params TEXT,
    confidence REAL DEFAULT 1.0,
    hit_count INTEGER DEFAULT 1,
    last_used INTEGER,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_voice_intents_normalized ON voice_intents(normalized);

  CREATE TABLE IF NOT EXISTS voice_sessions (
    id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT 'main',
    turn_count INTEGER NOT NULL DEFAULT 0,
    topics TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_sessions_created ON voice_sessions(created_at);
`);

// ── Scheduled Reports DB ──────────────────────────────────────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_reports (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    query TEXT NOT NULL,
    schedule TEXT NOT NULL,
    agent_id TEXT DEFAULT 'shre',
    last_run INTEGER,
    next_run INTEGER,
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reports_next_run ON scheduled_reports(next_run);
  CREATE INDEX IF NOT EXISTS idx_reports_enabled ON scheduled_reports(enabled);
`);

// ── Agent Handoffs DB ─────────────────────────────────────────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    reason TEXT,
    summary TEXT,
    context TEXT,
    status TEXT DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_handoffs_status ON handoffs(status);
  CREATE INDEX IF NOT EXISTS idx_handoffs_created ON handoffs(created_at);
`);

// ── Notifications DB ────────────────────────────────────────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    source TEXT,
    read INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);
  CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(read);
`);

// ── Voice Audit Log — full request/response recording ──────────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS voice_audit_log (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    event_type TEXT NOT NULL,
    direction TEXT NOT NULL,
    payload TEXT,
    latency_ms INTEGER,
    model TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    agent_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_audit_session ON voice_audit_log(session_id);
  CREATE INDEX IF NOT EXISTS idx_voice_audit_created ON voice_audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_voice_audit_type ON voice_audit_log(event_type);
`);

// ── Voice Turns — full conversation turns (no truncation) ──────
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS voice_turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    phase TEXT,
    action_type TEXT,
    action_result TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_turns_session ON voice_turns(session_id);
`);

// ── Voice Actions — tracks what the agent DID (task creation, edits, etc.) ──
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS voice_actions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    action_type TEXT NOT NULL,
    target TEXT,
    payload TEXT,
    result TEXT,
    status TEXT DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_actions_session ON voice_actions(session_id);
`);

// ── Voice Sessions — add missing columns ───────────────────────
try {
  chatDb.exec(`ALTER TABLE voice_sessions ADD COLUMN ended_at INTEGER`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_sessions ADD COLUMN context_summary TEXT`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_sessions ADD COLUMN text_session_id TEXT`);
} catch {} // Bridge voice ↔ text
try {
  chatDb.exec(`ALTER TABLE voice_sessions ADD COLUMN user_id TEXT DEFAULT 'system'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_sessions ADD COLUMN tenant_id TEXT DEFAULT 'default'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_turns ADD COLUMN user_id TEXT DEFAULT 'system'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_turns ADD COLUMN tenant_id TEXT DEFAULT 'default'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_actions ADD COLUMN user_id TEXT DEFAULT 'system'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE voice_actions ADD COLUMN tenant_id TEXT DEFAULT 'default'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE chat_actions ADD COLUMN user_id TEXT DEFAULT 'system'`);
} catch {}
try {
  chatDb.exec(`ALTER TABLE chat_actions ADD COLUMN tenant_id TEXT DEFAULT 'default'`);
} catch {}

// ── Chat Audit Log — parity with voice_audit_log for text conversations ──
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS chat_audit_log (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    trace_id TEXT,
    event_type TEXT NOT NULL,
    agent_id TEXT,
    model TEXT,
    user_id TEXT,
    user_message TEXT,
    assistant_response TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    latency_ms INTEGER,
    tool_calls TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_audit_session ON chat_audit_log(session_id);
  CREATE INDEX IF NOT EXISTS idx_chat_audit_created ON chat_audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_chat_audit_agent ON chat_audit_log(agent_id);
  CREATE INDEX IF NOT EXISTS idx_chat_audit_trace ON chat_audit_log(trace_id);
`);
// Migration: add user_id column to existing chat_audit_log tables (must run BEFORE index creation)
try {
  chatDb.exec(`ALTER TABLE chat_audit_log ADD COLUMN user_id TEXT`);
} catch {}
chatDb.exec(`CREATE INDEX IF NOT EXISTS idx_chat_audit_user ON chat_audit_log(user_id)`);

// ── Chat Actions — tracks what the agent DID in text conversations ──
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS chat_actions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    target TEXT,
    payload TEXT,
    result TEXT,
    status TEXT DEFAULT 'completed',
    agent_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_actions_session ON chat_actions(session_id);
  CREATE INDEX IF NOT EXISTS idx_chat_actions_created ON chat_actions(created_at);
`);

// ── FTS5 Full-Text Search — fast keyword search across conversations ──
try {
  chatDb.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS chat_audit_fts USING fts5(
      user_message, assistant_response, agent_id, content=chat_audit_log, content_rowid=rowid
    );
  `);
  // Auto-sync triggers (fire on INSERT to chat_audit_log)
  chatDb.exec(`
    CREATE TRIGGER IF NOT EXISTS chat_audit_fts_insert AFTER INSERT ON chat_audit_log BEGIN
      INSERT INTO chat_audit_fts(rowid, user_message, assistant_response, agent_id)
      VALUES (NEW.rowid, NEW.user_message, NEW.assistant_response, NEW.agent_id);
    END;
  `);
} catch (ftsErr) {
  log.warn('FTS5 setup skipped (may already exist)', {});
}

const stmtUpsert = chatDb.prepare(`
  INSERT OR REPLACE INTO chat_sessions (id, title, agent_id, messages, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, user_id, tenant_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetAll = chatDb.prepare(
  `SELECT id, title, agent_id, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, user_id, tenant_id FROM chat_sessions WHERE user_id = ? AND tenant_id = ? ORDER BY updated_at DESC LIMIT 100`,
);
const stmtGetOne = chatDb.prepare(
  `SELECT * FROM chat_sessions WHERE id = ? AND user_id = ? AND tenant_id = ?`,
);
const stmtGetSessionById = chatDb.prepare(`SELECT * FROM chat_sessions WHERE id = ?`);
const stmtUpdateSessionMessages = chatDb.prepare(`
  UPDATE chat_sessions
  SET messages = ?, updated_at = ?
  WHERE id = ? AND user_id = ? AND tenant_id = ?
`);
const stmtDelete = chatDb.prepare(
  `DELETE FROM chat_sessions WHERE id = ? AND user_id = ? AND tenant_id = ?`,
);
const stmtSoftDelete = chatDb.prepare(`
  INSERT OR REPLACE INTO deleted_sessions (id, title, agent_id, messages, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, deleted_at, deleted_by, user_id, tenant_id)
  SELECT id, title, agent_id, messages, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, unixepoch() * 1000, ?, user_id, tenant_id
  FROM chat_sessions WHERE id = ? AND user_id = ? AND tenant_id = ?
`);
const stmtRestoreDeleted = chatDb.prepare(`
  INSERT OR REPLACE INTO chat_sessions (id, title, agent_id, messages, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, user_id, tenant_id)
  SELECT id, title, agent_id, messages, pinned, folder, tags, system_prompt, parent_id, created_at, updated_at, user_id, tenant_id
  FROM deleted_sessions WHERE id = ? AND user_id = ? AND tenant_id = ?
`);
const stmtRemoveFromTrash = chatDb.prepare(
  `DELETE FROM deleted_sessions WHERE id = ? AND user_id = ? AND tenant_id = ?`,
);
const stmtListDeleted = chatDb.prepare(
  `SELECT id, title, agent_id, deleted_at, deleted_by FROM deleted_sessions WHERE user_id = ? AND tenant_id = ? ORDER BY deleted_at DESC LIMIT 50`,
);
// Auto-purge trash older than 30 days
const stmtPurgeTrash = chatDb.prepare(`DELETE FROM deleted_sessions WHERE deleted_at < ?`);

// ── Session user_id migration ────────────────────────────────────────
// When user logs in via shre-auth (sub=UUID) but has old sessions under
// their username or 'system', migrate those sessions to the UUID.
const _migratedUsers = new Set();
const stmtMigrateSessions = chatDb.prepare(
  `UPDATE chat_sessions SET user_id = ? WHERE user_id = ? AND user_id != ?`,
);
const stmtMigrateMessages = chatDb.prepare(
  `UPDATE chat_messages SET user_id = ? WHERE user_id = ? AND user_id != ?`,
);
const stmtMigrateTenantId = chatDb.prepare(
  `UPDATE chat_sessions SET tenant_id = ? WHERE user_id = ? AND tenant_id = 'default'`,
);
function migrateSessionUserId(platformId, username, tenantId) {
  if (!platformId || !username || platformId === username) return;
  const key = `${platformId}:${username}`;
  if (_migratedUsers.has(key)) return;
  _migratedUsers.add(key);
  try {
    const r1 = stmtMigrateSessions.run(platformId, username, platformId);
    const r2 = stmtMigrateSessions.run(platformId, 'system', platformId);
    const r3 = stmtMigrateMessages.run(platformId, username, platformId);
    const r4 = stmtMigrateMessages.run(platformId, 'system', platformId);
    // Also normalize tenant_id from 'default' to actual workspace
    let r5 = { changes: 0 };
    if (tenantId && tenantId !== 'default') {
      r5 = stmtMigrateTenantId.run(tenantId, platformId);
    }
    const total = r1.changes + r2.changes + r3.changes + r4.changes + r5.changes;
    if (total > 0) {
      log.info('[sessions] Migrated user_id/tenant_id for session sync', {
        platformId,
        username,
        sessionChanges: r1.changes + r2.changes,
        messageChanges: r3.changes + r4.changes,
        tenantChanges: r5.changes,
      });
    }
  } catch (err) {
    log.warn('[sessions] user_id migration failed', {}, err);
  }
}

// ── Chat message prepared statements ────────────────────────────
const stmtInsertMessage = chatDb.prepare(`
  INSERT OR IGNORE INTO chat_messages (id, session_id, role, content, model, agent_id, user_id, metadata, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtFindRecentDuplicateMessage = chatDb.prepare(`
  SELECT id
  FROM chat_messages
  WHERE session_id = ? AND role = ? AND content = ? AND user_id = ? AND created_at >= ?
  ORDER BY created_at DESC
  LIMIT 1
`);
const stmtGetMessages = chatDb.prepare(`
  SELECT m.id, m.session_id, m.role, m.content, m.model, m.agent_id, m.user_id, m.metadata, m.created_at
  FROM chat_messages m
  JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.session_id = ? AND s.user_id = ? AND s.tenant_id = ?
  ORDER BY m.created_at ASC
  LIMIT ? OFFSET ?
`);
const stmtCountMessages = chatDb.prepare(`
  SELECT COUNT(*) as count
  FROM chat_messages m
  JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.session_id = ? AND s.user_id = ? AND s.tenant_id = ?
`);

// ── Emergency response cache — FTS5 search for similar past Q&A when router is down ──
const stmtFTSSearch = chatDb.prepare(`
  SELECT user_message, assistant_response, agent_id, model
  FROM chat_audit_log
  WHERE rowid IN (SELECT rowid FROM chat_audit_fts WHERE chat_audit_fts MATCH ?)
  ORDER BY created_at DESC LIMIT 1
`);

function emergencyResponseLookup(userMessage) {
  try {
    if (!userMessage || userMessage.length < 10) return null;
    // Build FTS5 query: take first 5 significant words
    const words = userMessage
      .replace(/[^\w\s]/g, '')
      .split(/\s+/)
      .filter((w) => w.length > 2)
      .slice(0, 5);
    if (words.length < 2) return null;
    const ftsQuery = words.join(' OR ');
    const row = stmtFTSSearch.get(ftsQuery);
    if (row && row.assistant_response && row.assistant_response.length > 50) {
      return {
        content: row.assistant_response,
        agent_id: row.agent_id || 'shre',
        model: row.model || 'cached',
        cached: true,
      };
    }
  } catch {
    /* FTS search failed — no fallback available */
  }
  return null;
}

// ── Helper: date range for employee activity queries ──
function getDateRange(period) {
  const tz = 'America/New_York';
  const now = new Date();
  const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz }); // YYYY-MM-DD
  switch (period) {
    case 'yesterday': {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      const yStr = y.toLocaleDateString('en-CA', { timeZone: tz });
      return { from: yStr, to: yStr };
    }
    case 'week': {
      const w = new Date(now);
      w.setDate(w.getDate() - 7);
      return { from: w.toLocaleDateString('en-CA', { timeZone: tz }), to: todayStr };
    }
    case 'month': {
      const m = new Date(now);
      m.setDate(m.getDate() - 30);
      return { from: m.toLocaleDateString('en-CA', { timeZone: tz }), to: todayStr };
    }
    default:
      return { from: todayStr, to: todayStr };
  }
}

function upsertSession(s, userId = 'system', tenantId = 'default') {
  stmtUpsert.run(
    s.id,
    s.sessionTitle || s.title || 'New chat',
    s.agentId || s.agent_id || 'main',
    typeof s.messages === 'string' ? s.messages : JSON.stringify(s.messages || []),
    s.pinned ? 1 : 0,
    s.folder || null,
    JSON.stringify(s.tags || []),
    s.systemPrompt || s.system_prompt || null,
    s.parentId || s.parent_id || null,
    s.createdAt || s.created_at || Date.now(),
    s.updatedAt || s.updated_at || Date.now(),
    s.userId || s.user_id || userId,
    s.tenantId || s.tenant_id || tenantId,
  );
}

function dbSessionToClient(row) {
  return {
    id: row.id,
    title: row.title,
    agentId: row.agent_id,
    messages: JSON.parse(row.messages || '[]'),
    pinned: !!row.pinned,
    folder: row.folder || undefined,
    tags: JSON.parse(row.tags || '[]'),
    systemPrompt: row.system_prompt,
    parentId: row.parent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    userId: row.user_id,
    tenantId: row.tenant_id,
  };
}

function parseSessionMessages(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function appendMessageToCanonicalSession(sessionId, message, userId, tenantId) {
  const row = stmtGetOne.get(sessionId, userId, tenantId);
  if (!row) return false;
  const messages = parseSessionMessages(row.messages);
  messages.push(message);
  stmtUpdateSessionMessages.run(JSON.stringify(messages), Date.now(), sessionId, userId, tenantId);
  return true;
}

function insertProjectedMessage({
  sessionId,
  role,
  content,
  model = null,
  agentId = null,
  userId = 'system',
  metadata = {},
  dedupeWindowMs = 15_000,
}) {
  const normalizedContent = (content || '').slice(0, 50000);
  if (!sessionId || !role || !normalizedContent) return null;

  const now = Date.now();
  const duplicate = stmtFindRecentDuplicateMessage.get(
    sessionId,
    role,
    normalizedContent,
    userId,
    now - dedupeWindowMs,
  );
  if (duplicate?.id) return duplicate.id;

  const id = `msg-${now}-${role[0] || 'm'}-${Math.random().toString(36).slice(2, 8)}`;
  stmtInsertMessage.run(
    id,
    sessionId,
    role,
    normalizedContent,
    model,
    agentId,
    userId,
    JSON.stringify(metadata || {}),
    now,
  );
  return id;
}

// ── Skill Learning Pipeline — extract skills from conversations and propagate ──
const SKILLS_PORT = 5490;
// Resolve shre-skills by Docker DNS in prod (SHRE_SKILLS_URL), else serviceUrl.
// 127.0.0.1 is THIS container, not shre-skills.
const SKILLS_BASE = process.env.SHRE_SKILLS_URL || serviceUrl('shre-skills');
const SKILLS_KEY = (() => {
  try {
    return readFileSync(join(homedir(), '.shre/vault/shre-skills.key'), 'utf-8').trim();
  } catch {
    return '';
  }
})();
const CORTEX_BRIDGE_PORT = 5450;

// HTTPS POST to localhost services with self-signed certs
function localHttpsPost(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode < 400, status: res.statusCode, json: JSON.parse(buf) });
          } catch {
            resolve({ ok: res.statusCode < 400, status: res.statusCode, json: null });
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.end(data);
  });
}

// POST to shre-skills via the resolved base (Docker DNS in prod, not 127.0.0.1).
async function skillsPost(path, body, headers = {}) {
  try {
    const r = await fetch(`${SKILLS_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    let json = null;
    try {
      json = await r.json();
    } catch {
      /* non-json */
    }
    return { ok: r.status < 400, status: r.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  }
}

// HTTPS GET to localhost services with self-signed certs
function localHttpsGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode < 400, status: res.statusCode, json: JSON.parse(buf) });
          } catch {
            resolve({ ok: res.statusCode < 400, status: res.statusCode, json: null });
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.end();
  });
}

async function extractAndLogSkills(agentId, conversationText) {
  if (!SKILLS_KEY || !conversationText || conversationText.length < 50) return;

  try {
    // 1. Extract skills from conversation text via shre-skills
    const extractRes = await skillsPost(
      '/v1/extract',
      { text: conversationText, agentId },
      { Authorization: `Bearer ${SKILLS_KEY}` },
    );
    if (!extractRes.ok || !extractRes.json) return;
    const { extracted, industries } = extractRes.json;
    if (!extracted || extracted.length === 0) return;

    log.info(
      `[skill-learn] Agent ${agentId}: extracted ${extracted.length} skills, industries: ${industries?.join(', ') || 'none'}`,
    );

    // 2. Find the highest-confidence skill and propagate it to peers
    const topSkill = extracted.reduce((a, b) => (b.confidence > a.confidence ? b : a));
    if (topSkill.confidence >= 0.6) {
      const inferredLevel = topSkill.confidence >= 0.9 ? 4 : 3;
      skillsPost(
        '/v1/propagate',
        { sourceAgent: agentId, skill: topSkill.skill, level: inferredLevel },
        { Authorization: `Bearer ${SKILLS_KEY}` },
      )
        .then((r) => {
          if (r.ok && r.json?.propagatedCount > 0) {
            log.info(
              `[skill-learn] Propagated ${topSkill.skill} from ${agentId} to ${r.json.propagatedCount} peers`,
            );
          }
        })
        .catch(() => {
          /* non-blocking */
        });
    }

    // 3. Write learning event to CortexDB for long-term memory
    const learningEvent = {
      data_type: 'skill_learning',
      payload: {
        agentId,
        skills: extracted.map((e) => ({ skill: e.skill, confidence: e.confidence })),
        industries,
        conversationLength: conversationText.length,
        timestamp: new Date().toISOString(),
      },
      actor: 'shre-chat',
    };
    fetch(`http://localhost:${CORTEX_BRIDGE_PORT}/v1/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(learningEvent),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      /* CortexDB write is best-effort */
    });

    // 4. Emit event for shre-meter + shre-monitor observability
    //    Uses CortexDB event type that subscribers can poll
    const observabilityEvent = {
      data_type: 'platform_event',
      payload: {
        event_type: 'skill.learned',
        service: 'shre-chat',
        agentId,
        skillCount: extracted.length,
        topSkill: topSkill?.skill || null,
        topConfidence: topSkill?.confidence || 0,
        industries,
        timestamp: new Date().toISOString(),
      },
      actor: 'shre-chat',
    };
    fetch(`http://localhost:${CORTEX_BRIDGE_PORT}/v1/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(observabilityEvent),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  } catch (err) {
    log.error('[skill-learn] Error:', err.message);
  }
}

/**
 * Fetch unified context from shre-context:5462 for injection into system prompt.
 * Includes soul, platform state, RAG vectors, live data, and contacts — all in parallel.
 * Returns the combined injection string or null on failure.
 */
async function fetchContextInjection(agentId, prompt, tenantId) {
  try {
    const contextUrl = serviceUrl('shre-context');
    const res = await fetch(`${contextUrl}/v1/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: agentId || 'shre',
        prompt: prompt || '',
        tenantId: tenantId || 'default',
        // Skip soul — shre-router injects it during routing. Include live data layers only.
        layers: ['platform', 'rag', 'data', 'contacts'],
        format: 'markdown',
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      log.warn(`[context] shre-context returned ${res.status}`);
      return null;
    }
    const data = await res.json();
    const injection = data.injection || '';
    if (injection.length > 0) {
      log.info(
        `[context] Injected ${injection.length} chars for ${agentId} (${(data.layers || []).map((l) => l.name).join(',')})`,
      );
    }
    return injection || null;
  } catch (err) {
    log.warn(`[context] shre-context unavailable:`, err.message);
    return null;
  }
}

/**
 * Build agent memory block from CortexDB for injection into system prompt.
 * Queries long-term memories + shared knowledge from other agents.
 * Returns formatted markdown or null on failure.
 */
async function buildAgentMemory(agentId) {
  if (!agentId || agentId === 'main') return null;
  try {
    const [memoriesRes, sharedRes] = await Promise.all([
      // Long-term agent memories
      fetch(`http://localhost:${CORTEX_BRIDGE_PORT}/v1/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data_type: 'agent_memory',
          filters: { agentId, importance: { $gte: 0.3 } },
          limit: 20,
          sort: { created_at: -1 },
        }),
        signal: AbortSignal.timeout(2000),
      })
        .then((r) => r.json())
        .catch(() => ({ results: [] })),
      // Shared knowledge from other agents
      fetch(`http://localhost:${CORTEX_BRIDGE_PORT}/v1/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data_type: 'agent_shared_knowledge',
          filters: { confidence: { $gte: 0.85 } },
          limit: 5,
          sort: { created_at: -1 },
        }),
        signal: AbortSignal.timeout(2000),
      })
        .then((r) => r.json())
        .catch(() => ({ results: [] })),
    ]);

    const memories = memoriesRes?.results || memoriesRes?.data || [];
    const shared = sharedRes?.results || sharedRes?.data || [];

    if (memories.length === 0 && shared.length === 0) return null;

    const lines = ['## Your Memory (from past sessions)\n'];
    for (const m of memories) {
      const payload = m.payload || m;
      const summary = payload.summary || payload.content || payload.text;
      if (summary) lines.push(`- ${summary.slice(0, 300)}`);
    }
    if (shared.length > 0) {
      lines.push('\n### Shared Knowledge (from other agents)\n');
      for (const s of shared) {
        const payload = s.payload || s;
        const summary = payload.summary || payload.content || payload.text;
        if (summary) lines.push(`- ${summary.slice(0, 200)}`);
      }
    }
    const block = lines.join('\n');
    log.info(
      `[agent-memory] Injected memory for ${agentId}: ${block.length} chars, ${memories.length} memories, ${shared.length} shared`,
    );
    return block;
  } catch (err) {
    log.warn(`[agent-memory] Failed to build memory for ${agentId}:`, err.message);
    return null;
  }
}

/**
 * Emit a task.complete event to Redis Streams so shre-scorer evaluates this
 * conversation and feeds muscle memory, skills, and training data.
 * Fire-and-forget: never blocks the user.
 */
async function emitConversationComplete(
  agentId,
  userMessage,
  assistantResponse,
  source = 'shre-chat',
  model = 'unknown',
) {
  // Only emit for meaningful exchanges (not trivial greetings)
  if (!assistantResponse || assistantResponse.length < 100) return;
  if (!agentId || agentId === 'shre-scorer' || agentId === 'system') return;

  try {
    const sessionKey = `chat-${source}-${Date.now()}`;
    const transcript = `User: ${userMessage.slice(0, 4000)}\n\nAssistant: ${assistantResponse.slice(0, 8000)}`;
    await eventBus.publish('task.complete', 'info', {
      agentId: agentId || 'shre',
      sessionKey,
      taskType: 'conversation',
      transcript,
      summary: userMessage.slice(0, 200),
      timestamp: new Date().toISOString(),
      source,
      model,
    });
  } catch {
    /* event bus may be down — graceful degradation */
  }
}

/**
 * Log a completed conversation to CortexDB for the learning pipeline.
 * Fires for every user↔agent exchange — captures both WS and CLI paths.
 * Fire-and-forget: never blocks the user.
 */
async function logConversationToCortex(
  agentId,
  userMessage,
  assistantResponse,
  source = 'shre-chat',
  model = 'unknown',
  tenantId = 'default',
) {
  if (!userMessage || !assistantResponse || assistantResponse.length < 20) return;
  try {
    const event = {
      data_type: 'agent_conversation',
      payload: {
        agentId: agentId || 'shre',
        source,
        model,
        tenantId,
        userMessage: userMessage.slice(0, 5000),
        assistantResponse: assistantResponse.slice(0, 10000),
        userMessageLength: userMessage.length,
        assistantResponseLength: assistantResponse.length,
        timestamp: new Date().toISOString(),
      },
      actor: 'shre-chat',
    };
    fetch(`http://localhost:${CORTEX_BRIDGE_PORT}/v1/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      /* CortexDB write is best-effort */
    });

    // Vector ingestion handled by conversationLearner.learn() via shre-sdk/rag
    // (calls CortexDB:5400 /v1/superadmin/rag/ingest with proper auth)

    // Durable training write — shre-sdk/training (local backup + CortexDB + WAL retry)
    // NEVER truncates — full conversation preserved for fine-tuning pipeline
    writeConversation({
      source: 'shre-chat',
      agentId: agentId || 'shre',
      messages: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: assistantResponse },
      ],
      model: model || 'unknown',
      tenantId: tenantId || 'default',
    }).catch(() => {});
  } catch {
    /* never block */
  }
}

/**
 * Post an agent conversation summary to MIB007 comms so store teams see agent activity.
 * Discovers the first company + first comms channel, then POSTs the summary.
 * Fire-and-forget: never blocks the user.
 */
async function postAgentSummaryToComms(agentId, summary) {
  try {
    // Discover first company
    const companyId = await mib007CompanyId();
    if (!companyId) return;

    // Discover first comms channel
    const channelsRes = await mib007Fetch(`/api/workspaces/${companyId}/comms/channels`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!channelsRes.ok) return;
    const channels = await channelsRes.json();
    const channelId = channels?.[0]?.id;
    if (!channelId) return;

    const chatBaseUrl = process.env.SHRE_CHAT_URL || `https://localhost:${PORT}`;
    await mib007Fetch(`/api/workspaces/${companyId}/comms/agent-summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId,
        agentId,
        summary: summary.slice(0, 2000),
        sessionUrl: `${chatBaseUrl}/?agent=${encodeURIComponent(agentId)}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* MIB007 may be down — graceful degradation */
  }
}

// ── CSRF protection — verify origin on mutating requests ──
function isOriginAllowed(req) {
  const origin = req.headers['origin'] || '';
  const referer = req.headers['referer'] || '';
  // Allow same-origin (localhost on our port)
  if (!origin && !referer) return true; // non-browser clients (curl, etc.)
  const allowed = [
    `http://localhost:${PORT}`,
    `https://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    `https://127.0.0.1:${PORT}`,
    'https://chat.shre.ai',
    'http://chat.shre.ai',
    'https://app.shre.ai',
    'http://app.shre.ai',
    'https://mib.shre.ai',
    'http://mib.shre.ai',
  ];
  if (origin && allowed.some((a) => origin.startsWith(a))) return true;
  if (referer && allowed.some((a) => referer.startsWith(a))) return true;
  // .replit.dev CORS removed — not used in production
  // Cloudflare tunnel: trust requests where X-Forwarded-Host matches *.shre.ai or *.aros.live
  const fwdHost = req.headers['x-forwarded-host'] || '';
  if (
    fwdHost.endsWith('.shre.ai') ||
    fwdHost === 'shre.ai' ||
    fwdHost.endsWith('.aros.live') ||
    fwdHost === 'aros.live'
  )
    return true;
  return false;
}

// ── Auth — JWT verification for middleware + route deps ──────────────
const AUTH_SIGNING_KEY_PATH = join(homedir(), '.shre', 'auth', 'signing-key.hex');

let authSigningKey = null;
try {
  authSigningKey = Buffer.from(readFileSync(AUTH_SIGNING_KEY_PATH, 'utf8').trim(), 'hex');
} catch {
  /* auth disabled if no key */
}

function verifyAuthToken(token) {
  if (!authSigningKey || !token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, sig] = parts;
    const expected = createHmac('sha256', authSigningKey)
      .update(`${header}.${payload}`)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf-8');
    const expBuf = Buffer.from(expected, 'utf-8');
    if (sigBuf.length !== expBuf.length) return null;
    if (!timingSafeEqual(sigBuf, expBuf)) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) return null;
    if (claims.tokenType && claims.tokenType !== 'platform_user') return null;
    return claims;
  } catch {
    return null;
  }
}

// ── JTI revocation cache ──
// Reject tokens whose session has been revoked at shre-auth (logout, refresh
// rotation). Without this, a stolen pre-refresh JWT keeps authenticating for
// the full 8h TTL even after the legitimate user refreshes.
//
// Cache TTL is 60s: eventually-consistent revocation. Fresh refresh flows
// (where user's new token immediately succeeds) are unaffected — we only
// query when a jti first appears or its cache entry ages out.
const _revokedJtiCache = new Map(); // jti -> { revoked: bool, fetchedAt: number }
const _revokedJtiPending = new Map(); // jti -> Promise<boolean>  (dedup concurrent)
const REVOKED_JTI_TTL_MS = 60_000;

async function isJtiRevoked(jti) {
  if (!jti || typeof jti !== 'string') return false;
  if (!cortexPool) return false;
  const now = Date.now();
  const cached = _revokedJtiCache.get(jti);
  if (cached && now - cached.fetchedAt < REVOKED_JTI_TTL_MS) {
    return cached.revoked;
  }
  const inflight = _revokedJtiPending.get(jti);
  if (inflight) return inflight;
  const p = (async () => {
    try {
      const res = await cortexPool.query(
        'SELECT revoked_at FROM shre_auth.sessions WHERE token_jti = $1 LIMIT 1',
        [jti],
      );
      // No row = unknown session (likely pre-dates sessions table, or
      // non-platform token) — treat as NOT revoked so we fail open.
      const revoked = res.rows.length > 0 && res.rows[0].revoked_at !== null;
      _revokedJtiCache.set(jti, { revoked, fetchedAt: Date.now() });
      return revoked;
    } catch (err) {
      // DB unreachable — fail open (accept token) so an auth-DB outage
      // doesn't lock all authenticated users out.
      log.warn('[checkAuth] jti revocation lookup failed', {
        jti: jti.slice(0, 8),
        error: err.message,
      });
      return false;
    } finally {
      _revokedJtiPending.delete(jti);
    }
  })();
  _revokedJtiPending.set(jti, p);
  return p;
}

// Periodic prune to keep the cache bounded.
setInterval(() => {
  const cutoff = Date.now() - REVOKED_JTI_TTL_MS;
  for (const [jti, entry] of _revokedJtiCache) {
    if (entry.fetchedAt < cutoff) _revokedJtiCache.delete(jti);
  }
}, 5 * 60_000).unref();

/** Check if request has valid auth. Returns claims or null. */
function checkAuth(req) {
  // Check Authorization header first
  const authHeader = req.headers['authorization'];
  if (authHeader?.startsWith('Bearer ')) {
    const claims = verifyAuthToken(authHeader.slice(7));
    if (claims) return claims;
  }
  // Check cookie fallback
  const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
  const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
  if (tokenCookie) {
    const claims = verifyAuthToken(tokenCookie.split('=')[1]);
    if (claims) return claims;
  }
  // DEV_BYPASS_AUTH: allow unauthenticated access in dev/test with demo claims
  // BLOCKED in production to prevent accidental exposure
  if (process.env.DEV_BYPASS_AUTH === 'true') {
    if (process.env.NODE_ENV === 'production') {
      log.error('DEV_BYPASS_AUTH is set but NODE_ENV=production — IGNORING for security');
      return null;
    }
    return {
      sub: 'dev-user',
      username: 'dev',
      name: 'Developer',
      activeWorkspaceId: 'dev-workspace',
      role: 'owner',
      scopes: ['*'],
    };
  }
  return null;
}

/**
 * Extract user context from request auth claims.
 * Returns { userId, tenantId, companyId } — all default to safe fallbacks.
 * Every data operation should scope to these values.
 */
function getUserContext(req) {
  const claims = checkAuth(req);
  return {
    userId: claims?.sub || 'system',
    tenantId: claims?.activeWorkspaceId || 'default',
    companyId: claims?.companyId || claims?.company_id || null,
    claims,
  };
}

/**
 * Build standard user-context headers for proxying to downstream services.
 * Services should use these to scope data to the right user/workspace.
 */
function userContextHeaders(req) {
  const ctx = getUserContext(req);
  const headers = {};
  if (ctx.userId !== 'system') headers['X-User-Id'] = ctx.userId;
  if (ctx.tenantId !== 'default') headers['X-Workspace-Id'] = ctx.tenantId;
  if (ctx.companyId) headers['X-Company-Id'] = ctx.companyId;
  // Forward original auth token so downstream can verify if needed
  if (req.headers['authorization']) headers['Authorization'] = req.headers['authorization'];
  return headers;
}

/** Context headers WITHOUT Authorization — for proxy calls that use the service token */
function userContextHeadersNoAuth(req) {
  const ctx = getUserContext(req);
  const headers = {};
  if (ctx.userId !== 'system') headers['X-User-Id'] = ctx.userId;
  if (ctx.tenantId !== 'default') headers['X-Workspace-Id'] = ctx.tenantId;
  if (ctx.companyId) headers['X-Company-Id'] = ctx.companyId;
  return headers;
}

function taskServiceUrl() {
  return process.env.SHRE_TASKS_URL || serviceUrl('shre-tasks');
}

function voiceServiceUrl() {
  return process.env.SHRE_VOICE_URL || serviceUrl('shre-voice');
}

function configuredLocalVoiceUrl() {
  return process.env.SHRE_LOCAL_VOICE_URL || process.env.LOCAL_VOICE_URL || '';
}

function serviceIdentityHeaders() {
  const serviceName = process.env.SHRE_SERVICE_NAME || 'shre-chat';
  const timestamp = String(Date.now());
  const signature = generateServiceHMAC(serviceName, `${serviceName}:${timestamp}`);
  return signature
    ? {
        'X-Shre-Service': serviceName,
        'X-Shre-Timestamp': timestamp,
        'X-Shre-Signature': signature,
      }
    : {};
}

function taskProxyHeaders(req, includeContentType = false) {
  const headers = {
    ...(includeContentType ? { 'Content-Type': 'application/json' } : {}),
    ...serviceIdentityHeaders(),
    ...userContextHeadersNoAuth(req),
  };
  if (req.headers['authorization']) headers['X-User-Authorization'] = req.headers['authorization'];
  return headers;
}

// ── Briefing cache (5 min TTL) ────────────────────────────────────
let _briefingCache = null;
let _briefingCacheTs = 0;
let _feedToken = undefined; // Lazy-loaded feed service token

// ── Reminders persistence (SQLite — durable, never auto-purged) ───
// User data is NEVER automatically deleted. Only agents' ephemeral data gets cleaned up.
// Create reminders table (new installs get user_id/tenant_id from the start)
chatDb.exec(`
  CREATE TABLE IF NOT EXISTS reminders (
    id          TEXT PRIMARY KEY,
    text        TEXT NOT NULL,
    due         TEXT,
    recurring   TEXT,
    completed   INTEGER NOT NULL DEFAULT 0,
    snoozed     TEXT,
    notified    INTEGER NOT NULL DEFAULT 0,
    source      TEXT DEFAULT 'manual',
    contact_email TEXT,
    user_id     TEXT NOT NULL DEFAULT 'system',
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due);
  CREATE INDEX IF NOT EXISTS idx_reminders_completed ON reminders(completed);
`);
// Add user_id/tenant_id columns if upgrading from previous schema (existing table without these cols)
try {
  chatDb.exec(`ALTER TABLE reminders ADD COLUMN user_id TEXT NOT NULL DEFAULT 'system'`);
} catch {
  /* already exists */
}
try {
  chatDb.exec(`ALTER TABLE reminders ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'`);
} catch {
  /* already exists */
}
// Now safe to create the index (columns guaranteed to exist)
chatDb.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders(user_id, tenant_id)`);

// Migrate from legacy JSON file if it exists and has data
const REMINDERS_LEGACY_PATH = join(homedir(), '.shre', 'reminders.json');
try {
  if (existsSync(REMINDERS_LEGACY_PATH)) {
    const legacy = JSON.parse(readFileSync(REMINDERS_LEGACY_PATH, 'utf8'));
    if (Array.isArray(legacy) && legacy.length > 0) {
      const insert = chatDb.prepare(
        `INSERT OR IGNORE INTO reminders (id, text, due, recurring, completed, snoozed, notified, source, contact_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const migrate = chatDb.transaction((items) => {
        for (const r of items) {
          insert.run(
            r.id,
            r.text,
            r.due || null,
            r.recurring || null,
            r.completed ? 1 : 0,
            r.snoozed || null,
            r.notified ? 1 : 0,
            r.source || 'manual',
            r.contact_email || null,
            r.createdAt || new Date().toISOString(),
            r.updatedAt || r.createdAt || new Date().toISOString(),
          );
        }
      });
      migrate(legacy);
      log.info(`[reminders] Migrated ${legacy.length} reminders from JSON to SQLite`);
      // Rename legacy file so it's not re-imported
      renameSync(REMINDERS_LEGACY_PATH, REMINDERS_LEGACY_PATH + '.migrated');
    }
  }
} catch (err) {
  log.warn('[reminders] Legacy migration failed (non-fatal)', {}, err);
}

// Prepared statements for reminders (user-scoped)
const stmtLoadReminders = chatDb.prepare(
  `SELECT * FROM reminders WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC`,
);
const stmtLoadAllReminders = chatDb.prepare(`SELECT * FROM reminders ORDER BY created_at DESC`);
const stmtInsertReminder = chatDb.prepare(
  `INSERT OR REPLACE INTO reminders (id, text, due, recurring, completed, snoozed, notified, source, contact_email, user_id, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const stmtUpdateReminderById = chatDb.prepare(
  `UPDATE reminders SET text = ?, due = ?, recurring = ?, completed = ?, snoozed = ?, notified = ?, source = ?, contact_email = ?, updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?`,
);
const stmtDeleteReminderScoped = chatDb.prepare(
  `DELETE FROM reminders WHERE id = ? AND user_id = ? AND tenant_id = ?`,
);

function reminderRow(r) {
  return {
    id: r.id,
    text: r.text,
    due: r.due,
    recurring: r.recurring || undefined,
    completed: !!r.completed,
    snoozed: r.snoozed || undefined,
    notified: !!r.notified,
    source: r.source || 'manual',
    contact_email: r.contact_email || undefined,
    user_id: r.user_id || 'system',
    tenant_id: r.tenant_id || 'default',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Load reminders scoped to a user+workspace. */
function loadReminders(userId = 'system', tenantId = 'default') {
  try {
    return stmtLoadReminders.all(userId, tenantId).map(reminderRow);
  } catch (err) {
    log.error('[reminders] loadReminders failed', {}, err);
    return [];
  }
}

/** Load ALL reminders (for background jobs like due-check). */
function loadAllReminders() {
  try {
    return stmtLoadAllReminders.all().map(reminderRow);
  } catch (err) {
    log.error('[reminders] loadAllReminders failed', {}, err);
    return [];
  }
}

/** Save a single reminder (insert or replace). */
function saveReminder(r) {
  try {
    stmtInsertReminder.run(
      r.id,
      r.text,
      r.due || null,
      r.recurring || null,
      r.completed ? 1 : 0,
      r.snoozed || null,
      r.notified ? 1 : 0,
      r.source || 'manual',
      r.contact_email || null,
      r.user_id || 'system',
      r.tenant_id || 'default',
      r.createdAt || new Date().toISOString(),
      r.updatedAt || r.createdAt || new Date().toISOString(),
    );
  } catch (err) {
    log.error('[reminders] saveReminder failed', {}, err);
  }
}

/** Bulk save — replaces all reminders for a given user+workspace. */
function saveReminders(reminders, userId = 'system', tenantId = 'default') {
  try {
    const tx = chatDb.transaction((items) => {
      chatDb
        .prepare(`DELETE FROM reminders WHERE user_id = ? AND tenant_id = ?`)
        .run(userId, tenantId);
      for (const r of items) {
        stmtInsertReminder.run(
          r.id,
          r.text,
          r.due || null,
          r.recurring || null,
          r.completed ? 1 : 0,
          r.snoozed || null,
          r.notified ? 1 : 0,
          r.source || 'manual',
          r.contact_email || null,
          userId,
          tenantId,
          r.createdAt || new Date().toISOString(),
          r.updatedAt || r.createdAt || new Date().toISOString(),
        );
      }
    });
    tx(reminders);
  } catch (err) {
    log.error('[reminders] saveReminders failed', {}, err);
  }
}

// No auto-cleanup — user data is never automatically deleted.
// Only agent ephemeral data (training batches, stale executions) gets purged.

// ── Briefing config persistence ──────────────────────────────────
const BRIEFING_CONFIG_PATH = join(homedir(), '.shre', 'chat', 'briefing-config.json');

function loadBriefingConfig() {
  try {
    if (!existsSync(BRIEFING_CONFIG_PATH)) return { time: '08:00', enabled: true };
    return JSON.parse(readFileSync(BRIEFING_CONFIG_PATH, 'utf8'));
  } catch {
    return { time: '08:00', enabled: true };
  }
}

function saveBriefingConfig(config) {
  const dir = join(homedir(), '.shre', 'chat');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = BRIEFING_CONFIG_PATH + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(config, null, 2));
  renameSync(tmpPath, BRIEFING_CONFIG_PATH);
}

// ── Background reminder checker — every 60s, check ALL users' reminders ────
setInterval(() => {
  try {
    const reminders = loadAllReminders();
    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    const due = reminders.filter((r) => {
      if (r.completed || r.notified) return false;
      const dueTime = new Date(r.snoozed || r.due);
      return dueTime <= now && dueTime >= fiveMinAgo;
    });
    if (due.length > 0) {
      for (const d of due) {
        log.info(`[reminders] Due reminder: "${d.text}" (id=${d.id}, user=${d.user_id})`);
        d.notified = true;
        saveReminder(d);
      }
      eventBus.emit('reminder.due', {
        reminders: due.map((r) => ({
          id: r.id,
          text: r.text,
          due: r.due,
          user_id: r.user_id,
          tenant_id: r.tenant_id,
        })),
      });
    }
  } catch (e) {
    log.error('[reminders] Background checker error', {}, e);
  }
}, 60_000).unref(); // every 60s

// ── Shared cookie config — dynamic domain (shre.ai/aros.live for tunnel, omit for localhost) ──
function authCookie(name, value, maxAge, req) {
  // Cloudflare tunnel forwards the original host in X-Forwarded-Host / CF headers
  const host = (req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(':')[0];
  const isShreDomain =
    host.endsWith('.shre.ai') ||
    host === 'shre.ai' ||
    host.endsWith('.aros.live') ||
    host === 'aros.live';
  let domainPart = '';
  if (host.endsWith('.shre.ai')) domainPart = '; Domain=.shre.ai';
  else if (host.endsWith('.aros.live')) domainPart = '; Domain=.aros.live';
  const isHttpsRequest =
    !!req?.socket?.encrypted || String(req?.headers?.['x-forwarded-proto'] || '').includes('https');
  const secure = isHttpsRequest || isShreDomain ? '; Secure' : '';
  // SameSite=None required for cross-origin cookie delivery via Cloudflare tunnel on mobile Safari
  // Strict for same-origin (local dev / direct access) — tightest XSS protection
  const sameSite = isShreDomain ? 'None' : 'Strict';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}${domainPart}; Max-Age=${maxAge}${secure}`;
}

// Routes that don't require auth
const PUBLIC_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/signup',
  '/api/auth/check',
  '/api/auth/gate-sso',
  '/api/auth/verify-2fa',
  '/api/auth/passport-login',
  '/api/auth/select-workspace',
  '/health',
  '/readyz',
  '/api/health',
  '/api/readyz',
  '/api/verify-identity',
  '/api/branding/public',
  '/api/version',
  '/api/employee-activity',
  '/api/employee-activity/alerts',
  '/api/briefing',
  '/api/notifications',
  '/api/messages/append',
  '/api/voice-quality',
  '/api/sitemap',
  '/demo',
  '/api/files/view',
  '/api/files/preview',
  '/api/files/recent',
]);

// ── CSRF token generation + validation ─────────────────────────────
// Token = HMAC-SHA256(sessionSeed, authSigningKey || fallback). Validated on POST/PUT/DELETE.
// Bearer-token-authed API requests are exempt (API clients don't use cookies).
const CSRF_FALLBACK_KEY = randomUUID(); // per-process fallback if no signing key
function generateCsrfToken(sessionSeed) {
  const key = authSigningKey || Buffer.from(CSRF_FALLBACK_KEY, 'utf-8');
  return createHmac('sha256', key).update(`csrf:${sessionSeed}`).digest('hex');
}
function validateCsrfToken(req, token) {
  // Requests with Bearer auth header are exempt — they don't rely on cookies
  if (req.headers['authorization']?.startsWith('Bearer ')) return true;
  if (!token) return false;
  // Derive session seed from auth cookie
  const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
  const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
  if (!tokenCookie) return true; // No cookie-based auth — CSRF not applicable
  const sessionSeed = createHash('sha256')
    .update(tokenCookie.split('=')[1] || '')
    .digest('hex')
    .slice(0, 16);
  const expected = generateCsrfToken(sessionSeed);
  if (token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token, 'utf-8'), Buffer.from(expected, 'utf-8'));
}

// TLS — load certs from ~/.shre/tls/ (mkcert)
const TLS_DIR = join(homedir(), '.shre', 'tls');
const TLS_CERT = join(TLS_DIR, 'localhost.pem');
const TLS_KEY = join(TLS_DIR, 'localhost-key.pem');
let tlsOpts = null;
try {
  if (existsSync(TLS_CERT) && existsSync(TLS_KEY)) {
    tlsOpts = { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) };
    log.info('[shre-chat] TLS enabled — loading certs from', { certDir: TLS_DIR });
  }
} catch {
  /* fall back to HTTP */
}
const SCHEME = tlsOpts ? 'https' : 'http';

// ── Rate limiter (fixed-window, in-memory) ──────────────────────────
const rateBuckets = new Map(); // key → { count, resetAt }

function rateLimit(ip, bucket, maxRequests, windowMs) {
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfter: 0 };
  }
  if (entry.count >= maxRequests) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    return { allowed: false, retryAfter };
  }
  entry.count++;
  return { allowed: true, retryAfter: 0 };
}

// Clean up expired rate-limit entries every 60s
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateBuckets) {
    if (now >= entry.resetAt) rateBuckets.delete(key);
  }
}, 60_000).unref();

// ── CLI concurrency guard ────────────────────────────────────────────
let activeCLICount = 0;
const MAX_CLI_CONCURRENT = 2;

// ── URL unfurl cache (max 200 entries) ─────────────────────────────
const unfurlCache = new Map();

// ── Share snapshots (max 500 entries, LRU eviction) ────────────────
const shareStore = new Map(); // id → { title, messages, model, createdAt }
const SHARE_MAX = 500;

function shareId() {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

// ── Body collector with size limit ──────────────────────────────────
function collectBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

// ── MIB007 authenticated fetch helper ──
const mib007Headers = () =>
  MIB007_SERVICE_TOKEN ? { Authorization: `Bearer ${MIB007_SERVICE_TOKEN}` } : {};

async function mib007Fetch(path, opts = {}) {
  const headers = { ...mib007Headers(), ...opts.headers };
  return fetch(`${MIB007_BASE_URL}${path}`, { ...opts, headers });
}

/**
 * Get the company ID for a request. Uses user context from JWT if available,
 * falls back to querying MIB007 for the user's companies.
 */
async function mib007CompanyId(req) {
  // 1. Check JWT claims for company context
  if (req) {
    const ctx = getUserContext(req);
    if (ctx.companyId) return ctx.companyId;
    // 2. Query MIB007 with user context headers to get their companies
    try {
      const r = await mib007Fetch('/api/companies', {
        signal: AbortSignal.timeout(5000),
        headers: req ? userContextHeaders(req) : {},
      });
      const companies = r.ok ? await r.json() : [];
      return companies?.[0]?.id || null;
    } catch {
      return null;
    }
  }
  // 3. Fallback: service-level query
  const r = await mib007Fetch('/api/companies', { signal: AbortSignal.timeout(5000) });
  const companies = r.ok ? await r.json() : [];
  return companies?.[0]?.id || null;
}

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function json(res, data, status = 200) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-store, must-revalidate, private',
    Pragma: 'no-cache',
  });
  res.end(JSON.stringify(data));
}

// ── Session reading from JSONL files ──────────────────────────────────

function getSessionsDir(agentId) {
  // SECURITY (pentest 2026-06-11 #15): agentId comes from the URL via
  // decodeURIComponent, and `%2F` survives the `[^/]+` route regex, so an
  // unvalidated value like `..%2F..%2Ftmp` would traverse out of the agents
  // dir into arbitrary `sessions.json` reads/writes. Allowlist the same charset
  // the sibling /api/search handler already enforces. Single chokepoint guards
  // every caller (readSessionIndex + the session read/compact handlers).
  if (typeof agentId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(agentId)) {
    throw new Error('invalid agentId');
  }
  return join(GATEWAY_HOME, 'agents', agentId, 'sessions');
}

function readSessionIndex(agentId) {
  const indexPath = join(getSessionsDir(agentId), 'sessions.json');
  if (!existsSync(indexPath)) return {};
  try {
    return JSON.parse(readFileSync(indexPath, 'utf8'));
  } catch {
    return {};
  }
}

function parseJsonlMessages(content, sinceTs = 0) {
  const messages = [];
  const events = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line);
      const ts = evt.timestamp ? new Date(evt.timestamp).getTime() : 0;
      // Collect all events for feed
      events.push({
        type: evt.type,
        id: evt.id,
        timestamp: evt.timestamp,
        role: evt.message?.role,
        model: evt.message?.model,
        provider: evt.message?.provider,
        stopReason: evt.message?.stopReason,
        usage: evt.message?.usage,
      });
      // Only extract actual messages (user/assistant)
      if (evt.type === 'message' && evt.message && ts > sinceTs) {
        const content = evt.message.content;
        // Flatten content array to text
        let text = '';
        if (typeof content === 'string') {
          text = content;
        } else if (Array.isArray(content)) {
          text = content
            .filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('');
        }
        if (text) {
          messages.push({
            role: evt.message.role,
            content: text,
            timestamp: ts,
            id: evt.id,
            model: evt.message.model,
            provider: evt.message.provider,
            usage: evt.message.usage,
            stopReason: evt.message.stopReason,
          });
        }
      }
    } catch {
      /* skip malformed lines */
    }
  }
  return { messages, events };
}

// ── Session writing — persist CLI conversations to JSONL ─────────────

// CLI session file per agent (separate from native agent sessions)
const CLI_SESSION_KEY = 'cli-chat';

function buildCliLocalFallbackMessages(message, agent) {
  const facts = [];
  if (/\bshre[-_]?sdk\b/i.test(message)) {
    facts.push(
      'Repository fact: shre-sdk is implemented in TypeScript; the package builds TypeScript sources to JavaScript dist files.',
    );
  }
  if (/\b(gpu|cuda|vram|memory|out[-\s]?of[-\s]?memory|oom)\b/i.test(message)) {
    facts.push(
      'ML systems fact: for GPU out-of-memory errors, reduce batch or micro-batch size first, free cached GPU memory, use gradient or activation checkpointing, and resume or roll back from a known-good checkpoint when needed.',
    );
  }

  if (!facts.length) return [{ role: 'user', content: message }];

  return [
    {
      role: 'system',
      content: [
        "You are the local shrecli fallback. Tools are disabled, so answer from the provided repository facts and the user's prompt.",
        'Keep answers concise. If the user asks for one word, answer with one word.',
        `Agent: ${agent}`,
        ...facts,
      ].join('\n'),
    },
    { role: 'user', content: message },
  ];
}

function getOrCreateCliSession(agentId) {
  const sessDir = getSessionsDir(agentId);
  if (!existsSync(sessDir)) mkdirSync(sessDir, { recursive: true });

  // Check if a CLI session already exists in the index
  const index = readSessionIndex(agentId);
  const cliKey = `agent:${agentId}:${CLI_SESSION_KEY}`;

  if (index[cliKey]) {
    return {
      sessionId: index[cliKey].sessionId,
      filePath: join(sessDir, `${index[cliKey].sessionId}.jsonl`),
    };
  }

  // Create new session
  const sessionId = randomUUID();
  const filePath = join(sessDir, `${sessionId}.jsonl`);

  // Write session init event
  const initEvt = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: join(GATEWAY_HOME, 'workspace'),
    source: 'shre-chat-cli',
  };
  appendFileSync(filePath, JSON.stringify(initEvt) + '\n');

  // Update session index
  const indexPath = join(sessDir, 'sessions.json');
  const existing = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : {};
  existing[cliKey] = { sessionId, updatedAt: new Date().toISOString() };
  writeFileSync(indexPath, JSON.stringify(existing, null, 2));

  return { sessionId, filePath };
}

function appendMessageToSession(agentId, role, content, model, parentId) {
  try {
    const { filePath } = getOrCreateCliSession(agentId);
    const evt = {
      type: 'message',
      id: randomUUID().slice(0, 8),
      parentId: parentId || null,
      timestamp: new Date().toISOString(),
      message: {
        role,
        content: [{ type: 'text', text: content }],
        timestamp: Date.now(),
        model: model || 'claude-cli',
        provider: 'cli',
        api: 'claude-cli',
      },
    };
    appendFileSync(filePath, JSON.stringify(evt) + '\n');
    return evt.id;
  } catch (err) {
    log.error('[cli-session] Failed to write:', err.message);
    return null;
  }
}

function loadCliHistory(agentId, maxMessages = 20) {
  try {
    const { filePath } = getOrCreateCliSession(agentId);
    if (!existsSync(filePath)) return [];
    const content = readFileSync(filePath, 'utf8');
    const { messages } = parseJsonlMessages(content, 0);
    // Return last N messages for context
    return messages.slice(-maxMessages);
  } catch {
    return [];
  }
}

// ── Route module initialization ──────────────────────────────────────
const handleAuth = registerAuthRoutes({ log, strictAuth: STRICT_AUTH });
const intentRouter = registerIntentRouter({ log, chatDb });
const conversationEvaluator = createConversationEvaluator({ log, chatDb });
const handleVoice = registerVoiceRoutes({
  log,
  GATEWAY_TOKEN,
  chatDb,
  logConversationToCortex,
  emitConversationComplete,
  extractAndLogSkills,
  conversationLearner,
  conversationEvaluator,
  feedbackPipeline,
});
const handleTasks = registerTaskRoutes({ log });
const handleSessions = registerSessionRoutes({
  log,
  chatDb,
  stmtGetAll,
  stmtGetOne,
  stmtDelete,
  stmtSoftDelete,
  stmtRestoreDeleted,
  stmtRemoveFromTrash,
  stmtListDeleted,
  stmtPurgeTrash,
  upsertSession,
  dbSessionToClient,
  checkAuth,
});
const handleSuggestions = registerSuggestionsRoutes({
  log,
  loadReminders,
  getUserContext,
  getBriefingCache: () => _briefingCache,
});
const handleHealth = registerHealthRoutes({
  log,
  PORT,
  tlsOpts,
  GATEWAY_TOKEN,
  getActiveCLICount: () => activeCLICount,
  getActivePty: () => activePty,
  strictAuth: STRICT_AUTH,
});
const handleReports = registerReportRoutes({ log, chatDb });
const handleHandoff = registerHandoffRoutes({ log, chatDb });
const handleNotifications = registerNotificationRoutes({ log, eventBus, chatDb });
const { handlePushRoute, sendPushToAll } = registerPushRoutes({ log, chatDb });
const handleCliLedger = registerCliLedgerRoutes({ log });
const handleCliHandoff = registerCliHandoffRoutes({ log });
const handleAgentWorkspace = registerAgentWorkspaceRoutes({ log, pgPool: cortexPool });

// ── Request handler ──────────────────────────────────────────────────

// Create both HTTP and HTTPS servers when TLS available (dual-protocol on same port)
const httpsServer = tlsOpts ? createHttpsServer(tlsOpts, requestHandler) : null;
const httpServer = createHttpServer(requestHandler);
const server = httpsServer || httpServer;

// ── Content Security Policy ──────────────────────────────────────
const IS_DEV = process.env.NODE_ENV !== 'production';
const CSP_CONNECT_SRC = `connect-src 'self' https://localhost:* https://127.0.0.1:* http://localhost:* http://127.0.0.1:* https://cloudflareinsights.com https://*.cloudflareinsights.com wss://chat.shre.ai wss://mib.shre.ai wss://*.aros.live ws://localhost:* wss://localhost:*`;
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  CSP_CONNECT_SRC,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'self' blob:",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // Only send HSTS when TLS is active — sending it over HTTP poisons Chrome's
  // HSTS cache, forcing all future requests to HTTPS even if TLS certs are disabled
  ...(tlsOpts ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
  'Permissions-Policy': 'camera=(self), microphone=*, geolocation=()',
  'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate',
};

// ── Geo-blocking — only allow US and India ──────────────────────
const ALLOWED_COUNTRIES = new Set(['US', 'IN']);

async function requestHandler(req, res) {
  const url = new URL(req.url ?? '/', `${SCHEME}://localhost:${PORT}`);
  const correlationId = extractCorrelationId(req.headers);
  res.setHeader('x-correlation-id', correlationId);

  // ── AI crawler blocking — reject known bot user-agents ────────
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  const AI_BOTS = [
    'gptbot',
    'chatgpt-user',
    'google-extended',
    'ccbot',
    'anthropic-ai',
    'claudebot',
    'bytespider',
    'amazonbot',
    'facebookbot',
    'applebot-extended',
    'perplexitybot',
    'cohere-ai',
    'diffbot',
    'omgili',
    'youbot',
  ];
  if (AI_BOTS.some((bot) => ua.includes(bot))) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  // ── Geo-blocking via Cloudflare CF-IPCountry header ──────────
  const country = req.headers['cf-ipcountry'];
  if (country && !ALLOWED_COUNTRIES.has(country)) {
    // Allow health checks through
    if (url.pathname !== '/api/health') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Access denied — region not allowed');
      return;
    }
  }

  // ── Embedded app proxy prefixes ────────────────────────────────
  // Paths under these prefixes are forwarded to upstream apps (storepulse, city,
  // cortexdb-ui, etc.). Shared by security-header relaxation, CSRF exemption,
  // and the proxy dispatch below.
  const EMBED_PREFIXES = [
    '/openclaw',
    '/shre-dashboard',
    '/cortexdb-ui',
    '/storepulse',
    '/storepulse-hq',
    '/app-marketplace',
    '/city',
  ];
  const isEmbedPath = EMBED_PREFIXES.some(
    (p) => url.pathname === p || url.pathname.startsWith(p + '/'),
  );

  // ── Security headers middleware ────────────────────────────────
  // Wrap writeHead to inject security headers on every response
  // and add CSP only on HTML responses (not API/JSON).
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function (statusCode, reasonOrHeaders, maybeHeaders) {
    // Guard: don't attempt to set headers after they've already been sent
    if (res.headersSent) return res;

    // Normalize arguments — writeHead accepts (code, headers) or (code, reason, headers)
    let headers =
      maybeHeaders || (typeof reasonOrHeaders === 'object' ? reasonOrHeaders : undefined);
    let reason = typeof reasonOrHeaders === 'string' ? reasonOrHeaders : undefined;

    // Apply security headers to all responses (skip frame restrictions for embedded app proxies)
    const isEmbedProxy = isEmbedPath;
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      if (isEmbedProxy && k === 'X-Frame-Options') continue;
      res.setHeader(k, v);
    }

    // Apply CSP only to HTML responses (relax frame-ancestors for embedded proxies)
    const ct =
      (headers && (headers['Content-Type'] || headers['content-type'])) ||
      res.getHeader('content-type') ||
      '';
    if (typeof ct === 'string' && ct.includes('text/html')) {
      if (isEmbedProxy) {
        // Embedded apps (storepulse's legacy HTML, cortexdb dashboards, etc.) use inline
        // scripts/styles — relax script-src and style-src along with frame-ancestors.
        const relaxed = CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
          .replace(/script-src ([^;]*)/, "script-src $1 'unsafe-inline' 'unsafe-eval'")
          .replace(/style-src ([^;]*)/, "style-src $1 'unsafe-inline'");
        res.setHeader('Content-Security-Policy', relaxed);
      } else {
        res.setHeader('Content-Security-Policy', CSP);
      }
    }

    if (reason) {
      return origWriteHead(statusCode, reason, headers);
    }
    return origWriteHead(statusCode, headers);
  };

  // ── CSRF check on all POST/PUT/DELETE ──────────────────────────
  if (['POST', 'PUT', 'DELETE'].includes(req.method) && !isOriginAllowed(req)) {
    return json(res, { error: 'Origin not allowed' }, 403);
  }

  const isLoopbackTerminalBridge =
    /^\/api\/agent-workspace\/orchestration-runs\/[^/]+\/executor-events$/.test(url.pathname) &&
    req.headers['x-channel'] === 'shre-terminal' &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress || '');

  // ── GET /api/csrf-token — issue a CSRF token for the current session ──
  if (url.pathname === '/api/csrf-token' && req.method === 'GET') {
    const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
    const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
    const sessionSeed = tokenCookie
      ? createHash('sha256')
          .update(tokenCookie.split('=')[1] || '')
          .digest('hex')
          .slice(0, 16)
      : randomUUID().slice(0, 16);
    const csrfToken = generateCsrfToken(sessionSeed);
    return json(res, { csrfToken });
  }

  // ── CSRF token validation on state-changing requests ──────────
  // Exempt: Bearer-token-authed requests (API clients), public auth paths, router proxy (has its own auth)
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    const csrfExempt =
      PUBLIC_PATHS.has(url.pathname) ||
      url.pathname.startsWith('/api/auth/') ||
      url.pathname.startsWith('/api/router/') ||
      url.pathname.startsWith('/api/oauth/') ||
      url.pathname.startsWith('/api/cli/') ||
      url.pathname.startsWith('/v1/') ||
      isEmbedPath || // Embedded apps (storepulse, city, marketplace, etc.) enforce their own CSRF
      req.headers['authorization']?.startsWith('Bearer ') ||
      req.headers['x-channel'] === 'cli' ||
      isLoopbackTerminalBridge;
    if (!csrfExempt) {
      const csrfToken = req.headers['x-csrf-token'] || '';
      if (!validateCsrfToken(req, csrfToken)) {
        log.warn('[csrf] Token validation failed', { path: url.pathname });
        return json(res, { error: 'CSRF token invalid or missing', code: 'CSRF_FAILED' }, 403);
      }
    }
  }

  // ── Route module delegation ────────────────────────────────────
  const _routeUtils = { json, collectBody, rateLimit, authCookie, isJtiRevoked };
  // Auth rate limiting — 10 attempts/min per IP to prevent brute force
  if (url.pathname.startsWith('/api/auth/') && req.method === 'POST') {
    const clientIp =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    const rl = rateLimit(clientIp, 'auth', 10, 60_000);
    if (!rl.allowed) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': String(rl.retryAfter),
      });
      res.end(
        JSON.stringify({
          error: 'Too many auth attempts. Try again later.',
          retryAfterSeconds: rl.retryAfter,
        }),
      );
      return;
    }
  }

  // Auth routes (public — before auth middleware)
  if (await handleAuth(req, res, url, _routeUtils)) return;

  // ── Auth middleware — protect /api/* routes (except public paths) ──
  // Parse JWT claims for auth + tenant context injection on router proxy.
  // checkAuth() verifies the HMAC signature and returns decoded claims.
  // Works for both local JWTs (sub=username) and platform JWTs (sub=UUID, activeWorkspaceId).
  const isPublic =
    PUBLIC_PATHS.has(url.pathname) ||
    url.pathname.startsWith('/api/i18n/translations/') ||
    url.pathname === '/api/i18n/available' ||
    url.pathname === '/api/push/vapid-key';
  let authClaims = checkAuth(req);
  // Hard revocation — JWT is valid but session was revoked (logout / refresh
  // rotation). Treat as unauthenticated even though signature + exp check out.
  if (authClaims?.jti && (await isJtiRevoked(authClaims.jti))) {
    authClaims = null;
  }
  // Migrate old sessions if user has both UUID (platform) and username claims
  if (authClaims?.sub && authClaims?.username && authClaims.sub !== authClaims.username) {
    migrateSessionUserId(authClaims.sub, authClaims.username, authClaims.activeWorkspaceId);
  }
  const isRouterProxy = url.pathname.startsWith('/api/router/');
  const isCliLocal = url.pathname.startsWith('/api/cli/') && req.headers['x-channel'] === 'cli';
  const isTerminalBridge = isLoopbackTerminalBridge;
  if (
    url.pathname.startsWith('/api/') &&
    !isPublic &&
    !isRouterProxy &&
    !isCliLocal &&
    !isTerminalBridge
  ) {
    if (!authClaims) {
      // Emit structured auth failure event for security dashboard
      try {
        const clientIp =
          req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
          req.socket?.remoteAddress ||
          'unknown';
        const reason = req.headers.authorization ? 'invalid_signature' : 'no_token';
        eventBus
          .publish('proxy.auth.failure', 'warning', {
            tenantId: 'unknown',
            reason,
            ip: clientIp,
            path: url.pathname,
            timestamp: Date.now(),
          })
          .catch(() => {});
      } catch {
        /* non-blocking */
      }
      return json(res, { error: 'Unauthorized', code: 'AUTH_REQUIRED' }, 401);
    }
  }

  // Health routes (after auth for readyz, but health is in PUBLIC_PATHS)
  if (await handleHealth(req, res, url, _routeUtils)) return;
  if (await handleAgentWorkspace(req, res, url, _routeUtils)) return;

  // Trace endpoints
  if (url.pathname === '/v1/traces' && req.method === 'GET') {
    return json(res, getRecentTraces(Number(url.searchParams.get('limit') || 50)));
  }
  if (url.pathname === '/v1/traces/failures' && req.method === 'GET') {
    return json(res, getRecentFailures(Number(url.searchParams.get('limit') || 50)));
  }
  if (url.pathname === '/v1/traces/stats' && req.method === 'GET') {
    return json(res, getTraceStats());
  }

  // ── GET /api/sitemap — view registry for agent deep-linking ──
  if (url.pathname === '/api/sitemap' && req.method === 'GET') {
    const mib007Base = serviceUrl('mib007');
    const prefix = 'SHR';
    const sitemap = [
      {
        id: 'chat',
        label: 'Chat',
        description: 'AI chat with Shre and agents',
        category: 'work',
        type: 'view',
        keywords: ['chat', 'ask', 'message', 'talk', 'conversation'],
      },
      {
        id: 'tasks',
        label: 'Tasks',
        description: 'View and manage all tasks — filter by status, priority, agent',
        category: 'work',
        type: 'view',
        keywords: ['tasks', 'todo', 'action items', 'assignments', 'pending'],
      },
      {
        id: 'projects',
        label: 'Projects',
        description: 'Browse projects with associated tasks',
        category: 'work',
        type: 'view',
        keywords: ['projects', 'initiatives', 'workstreams'],
      },
      {
        id: 'reminders',
        label: 'Reminders',
        description: 'Personal reminders with NL input, recurring schedules, snooze',
        category: 'work',
        type: 'view',
        keywords: ['reminders', 'remind me', 'alerts', 'schedule', 'due'],
      },
      {
        id: 'task-timeline',
        label: 'Task Timeline',
        description: 'Gantt chart visualization of tasks over time',
        category: 'work',
        type: 'view',
        keywords: ['timeline', 'gantt', 'schedule'],
      },
      {
        id: 'briefing',
        label: 'Briefing',
        description: 'Morning briefing — pending tasks, active agents, summary',
        category: 'work',
        type: 'view',
        keywords: ['briefing', 'morning', 'summary', 'digest'],
      },
      {
        id: 'activity',
        label: 'Activity',
        description: 'Activity log — recent actions and events',
        category: 'work',
        type: 'view',
        keywords: ['activity', 'log', 'history'],
      },
      {
        id: 'feed',
        label: 'Feed',
        description: 'Real-time activity feed — gateway events',
        category: 'analytics',
        type: 'view',
        keywords: ['feed', 'live', 'stream', 'events'],
      },
      {
        id: 'feed-analytics',
        label: 'Feed Analytics',
        description: 'Charts for feed events by agent, category, severity',
        category: 'analytics',
        type: 'view',
        keywords: ['analytics', 'charts', 'metrics'],
      },
      {
        id: 'cost-dashboard',
        label: 'Cost Dashboard',
        description: 'AI cost tracking — by model, agent, budget',
        category: 'analytics',
        type: 'view',
        keywords: ['costs', 'spend', 'budget', 'billing', 'usage'],
      },
      {
        id: 'reports',
        label: 'Reports',
        description: 'Schedule and manage automated reports',
        category: 'analytics',
        type: 'view',
        keywords: ['reports', 'scheduled', 'automated'],
      },
      {
        id: 'marketplace',
        label: 'Marketplace',
        description: 'Agent marketplace — catalog, quality, costs',
        category: 'apps',
        type: 'view',
        keywords: ['marketplace', 'agents', 'catalog', 'apps'],
      },
      {
        id: 'admin',
        label: 'Admin',
        description: 'System administration — agent roster, stats',
        category: 'tools',
        type: 'view',
        keywords: ['admin', 'system', 'settings'],
      },
      {
        id: 'finetune',
        label: 'Fine-Tuning',
        description: 'LoRA fine-tuning pipeline monitor',
        category: 'tools',
        type: 'view',
        keywords: ['finetune', 'training', 'lora'],
      },
      {
        id: 'mib-tasks',
        label: 'Tasks (MIB007)',
        description: 'Full task management in MIB007',
        category: 'external',
        type: 'external',
        url: `${mib007Base}/${prefix}/tasks`,
        keywords: ['mib tasks', 'kanban'],
      },
      {
        id: 'mib-projects',
        label: 'Projects (MIB007)',
        description: 'Full project management in MIB007',
        category: 'external',
        type: 'external',
        url: `${mib007Base}/${prefix}/projects`,
        keywords: ['mib projects'],
      },
      {
        id: 'mib-agents',
        label: 'Agents (MIB007)',
        description: 'Agent management in MIB007',
        category: 'external',
        type: 'external',
        url: `${mib007Base}/${prefix}/agents/all`,
        keywords: ['mib agents'],
      },
      {
        id: 'mib-issues',
        label: 'Issues (MIB007)',
        description: 'Issue tracker in MIB007',
        category: 'external',
        type: 'external',
        url: `${mib007Base}/${prefix}/issues`,
        keywords: ['mib issues', 'bugs'],
      },
      {
        id: 'mib-home',
        label: 'MIB007 Home',
        description: 'MIB007 main dashboard',
        category: 'external',
        type: 'external',
        url: `${mib007Base}/${prefix}/home`,
        keywords: ['mib', 'mib007', 'home'],
      },
      {
        id: 'investor',
        label: 'Investor Dashboard',
        description:
          'Real-time investor KPIs — business metrics, platform health, AI agent ROI, opportunities, roadmap',
        category: 'analytics',
        type: 'view',
        keywords: [
          'investor',
          'kpi',
          'metrics',
          'revenue',
          'arr',
          'pipeline',
          'roi',
          'fundraising',
        ],
      },
    ];
    return json(res, {
      sitemap,
      navigation_event: 'shre:switch-view',
      note: 'Dispatch CustomEvent with view id as detail to navigate',
    });
  }

  // ── Investor KPI API — versioned, auto-updated with live platform data ──
  if (url.pathname === '/api/investor/kpis' && req.method === 'GET') {
    try {
      // Serve from cache if fresh (30s TTL)
      if (_investorCache && Date.now() - _investorCacheAt < 30_000)
        return json(res, _investorCache);

      // Load persisted business KPIs (manual/investor-controlled)
      const kpiPath = join(import.meta.dirname, '.investor-kpis.json');
      let business = {};
      if (existsSync(kpiPath)) business = JSON.parse(readFileSync(kpiPath, 'utf-8'));

      // Fetch live platform metrics in parallel (all with 2s timeout)
      const to = (ms) => AbortSignal.timeout(ms);
      const [heartbeatRes, fleetRes, tasksInProgress, tasksCompleted, tasksFailed, trainingRes] =
        await Promise.allSettled([
          fetch(`${serviceUrl('shre-health')}/v1/heartbeat`, { signal: to(2000) }).then((r) =>
            r.json(),
          ),
          fetch(`${serviceUrl('shre-fleet')}/v1/fleet/status`, { signal: to(2000) }).then((r) =>
            r.json(),
          ),
          fetch(`${taskServiceUrl()}/v1/tasks?status=in_progress&limit=1`, {
            signal: to(2000),
            headers: req.headers['authorization']
              ? { Authorization: req.headers['authorization'] }
              : {},
          }).then((r) => r.json()),
          fetch(`${taskServiceUrl()}/v1/tasks?status=completed&limit=1`, {
            signal: to(2000),
            headers: req.headers['authorization']
              ? { Authorization: req.headers['authorization'] }
              : {},
          }).then((r) => r.json()),
          fetch(`${taskServiceUrl()}/v1/tasks?status=failed&limit=1`, {
            signal: to(2000),
            headers: req.headers['authorization']
              ? { Authorization: req.headers['authorization'] }
              : {},
          }).then((r) => r.json()),
          fetch(`${serviceUrl('shre-scorer')}/v1/training/stats`, { signal: to(2000) }).then((r) =>
            r.json(),
          ),
        ]);

      // Count services from ports.json
      let serviceCount = 30,
        agentCount = 17;
      try {
        const ports = JSON.parse(
          readFileSync(join(import.meta.dirname, '..', 'ports.json'), 'utf-8'),
        );
        const svcs = Object.entries(ports).filter(([k]) => !k.startsWith('_'));
        serviceCount = svcs.length;
        agentCount =
          svcs.filter(([, v]) => v?.category === 'agent-mgmt' || v?.tags?.includes('agent'))
            .length || 17;
      } catch {
        /* fallback to defaults */
      }

      // Extract heartbeat service health
      let servicesHealthy = 0,
        servicesDegraded = 0,
        servicesDown = 0;
      if (heartbeatRes.status === 'fulfilled') {
        const hb = heartbeatRes.value;
        const svcs = hb.services || hb.signals || [];
        for (const s of Array.isArray(svcs) ? svcs : Object.values(svcs)) {
          const st = s.status || s.state;
          if (st === 'healthy' || st === 'up') servicesHealthy++;
          else if (st === 'degraded') servicesDegraded++;
          else servicesDown++;
        }
      }

      // Extract fleet data
      let activeAgents = 0,
        completedToday = 0;
      if (fleetRes.status === 'fulfilled') {
        const f = fleetRes.value;
        activeAgents = f.active_count ?? f.activeAssignments?.length ?? f.active ?? 0;
        completedToday = f.completed_today ?? 0;
      }

      // Extract task counts
      const taskCount = (r) =>
        r.status === 'fulfilled'
          ? (r.value?.total ?? (Array.isArray(r.value) ? r.value.length : 0))
          : 0;
      const inProgress = taskCount(tasksInProgress);
      const completed = taskCount(tasksCompleted);
      const failed = taskCount(tasksFailed);

      // Extract training stats
      let trainingData = { dataPoints: 0, lastRun: null, modelVersion: 'shre-ft:latest' };
      if (trainingRes.status === 'fulfilled') {
        const t = trainingRes.value;
        trainingData = {
          dataPoints: t.data_points ?? t.totalSamples ?? t.count ?? 0,
          lastRun: t.last_run ?? t.lastRun ?? null,
          modelVersion: t.model_version ?? t.modelVersion ?? 'shre-ft:latest',
        };
      }

      // Merge: business KPIs (manual) + platform KPIs (live)
      const result = {
        ...business,
        version: business.version || '1.0.0',
        updatedAt: new Date().toISOString(),
        stage: business.stage || 'Pre-Launch / Beta',
        customers: business.customers ?? 0,
        revenue: business.revenue || { mrr: 0, arr: 0 },
        pipeline: business.pipeline || { leads: 0, pilots: 0, converted: 0 },
        dataAdvantage: business.dataAdvantage || { locations: 200, partner: 'RapidRMS', views: 22 },
        costStructure: business.costStructure || { infra: 45, compute: 30, total: 75 },
        // Live platform data
        platform: {
          services: {
            total: serviceCount,
            healthy: servicesHealthy,
            degraded: servicesDegraded,
            down: servicesDown,
          },
          agents: { total: agentCount, active: activeAgents, completedToday },
          tasks: { inProgress, completed, failed, total: inProgress + completed + failed },
          training: trainingData,
          uptime: { since: _serverStartedAt },
        },
        techStack: {
          services: serviceCount,
          agents: agentCount,
          sdkModules: 15,
          e2eTests: 110,
          ...(business.techStack || {}),
        },
      };

      _investorCache = result;
      _investorCacheAt = Date.now();
      return json(res, result);
    } catch (err) {
      log.error('[investor] KPI fetch failed', { error: err.message });
      return json(res, { error: 'Failed to load KPIs' }, 500);
    }
  }
  if (url.pathname === '/api/investor/kpis' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      try {
        const update = JSON.parse(body);
        const kpiPath = join(import.meta.dirname, '.investor-kpis.json');
        let existing = { version: '1.0.0', changelog: [] };
        if (existsSync(kpiPath)) existing = JSON.parse(readFileSync(kpiPath, 'utf-8'));
        if (!existing.changelog) existing.changelog = [];
        // Auto-increment version
        const [major, minor, patch] = (existing.version || '1.0.0').split('.').map(Number);
        const newVersion = update.bumpMajor
          ? `${major + 1}.0.0`
          : update.bumpMinor
            ? `${major}.${minor + 1}.0`
            : `${major}.${minor}.${patch + 1}`;
        // Build changelog entry from changes
        const changes = [];
        if (update.customers !== undefined && update.customers !== existing.customers)
          changes.push(`Customers: ${existing.customers || 0} → ${update.customers}`);
        if (update.revenue?.mrr !== undefined && update.revenue.mrr !== existing.revenue?.mrr)
          changes.push(`MRR: $${existing.revenue?.mrr || 0} → $${update.revenue.mrr}`);
        if (update.stage !== undefined && update.stage !== existing.stage)
          changes.push(`Stage: ${existing.stage} → ${update.stage}`);
        if (update.pipeline) {
          for (const k of ['leads', 'pilots', 'converted']) {
            if (update.pipeline[k] !== undefined && update.pipeline[k] !== existing.pipeline?.[k])
              changes.push(`Pipeline ${k}: ${existing.pipeline?.[k] || 0} → ${update.pipeline[k]}`);
          }
        }
        if (update.changeNote) changes.push(update.changeNote);
        const entry = { version: newVersion, date: new Date().toISOString(), changes };
        existing.changelog.unshift(entry);
        // Keep last 50 entries
        if (existing.changelog.length > 50) existing.changelog = existing.changelog.slice(0, 50);
        delete update.bumpMajor;
        delete update.bumpMinor;
        delete update.changeNote;
        const merged = {
          ...existing,
          ...update,
          version: newVersion,
          updatedAt: new Date().toISOString(),
        };
        writeFileSync(kpiPath, JSON.stringify(merged, null, 2));
        log.info('[investor] KPIs updated', { version: newVersion, changes });
        return json(res, { ok: true, version: newVersion, changes });
      } catch {
        return json(res, { error: 'Invalid JSON' }, 400);
      }
    });
    return;
  }

  // Voice routes
  if (await handleVoice(req, res, url, _routeUtils)) return;
  // Task creation routes
  if (await handleTasks(req, res, url, _routeUtils)) return;
  // Suggestions routes
  if (handleSuggestions(req, res, url, _routeUtils)) return;
  // Session persistence routes (SQLite)
  if (await handleSessions(req, res, url, _routeUtils)) return;

  // ── GET /api/chat-sessions/:id/messages — retrieve persisted messages ──
  const msgMatch = url.pathname.match(/^\/api\/chat-sessions\/([^/]+)\/messages$/);
  if (msgMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(msgMatch[1]);
    const limitParam = url.searchParams.get('limit');
    const limit = limitParam == null ? null : Math.min(parseInt(limitParam || '50', 10), 200);
    const offset = parseInt(url.searchParams.get('offset') || '0', 10);
    try {
      const userId = authClaims?.sub || 'system';
      const tenantId = authClaims?.activeWorkspaceId || 'default';
      const session = stmtGetOne.get(sessionId, userId, tenantId);
      if (!session) return json(res, { error: 'not found' }, 404);

      const canonicalMessages = parseSessionMessages(session.messages);
      const extractedTotal = stmtCountMessages.get(sessionId, userId, tenantId)?.count || 0;

      if (canonicalMessages.length >= extractedTotal || extractedTotal === 0) {
        const pagedMessages =
          limit == null
            ? canonicalMessages.slice(offset)
            : canonicalMessages.slice(offset, offset + limit);
        return json(res, {
          messages: pagedMessages,
          total: canonicalMessages.length,
          limit,
          offset,
          source: 'chat_sessions',
        });
      }

      const effectiveLimit = limit == null ? 5000 : limit;
      const messages = stmtGetMessages.all(sessionId, userId, tenantId, effectiveLimit, offset);
      return json(res, { messages, total: extractedTotal, limit, offset, source: 'chat_messages' });
    } catch (err) {
      log.error('[chat-sessions] Message query failed', { error: err.message });
      return json(res, { error: 'Internal server error' }, 500);
    }
  }

  // Scheduled report routes
  if (await handleReports(req, res, url, _routeUtils)) return;
  // Agent handoff routes
  if (await handleHandoff(req, res, url, _routeUtils)) return;
  // Notification routes
  if (await handleNotifications(req, res, url, _routeUtils)) return;
  // Web Push routes (subscribe/unsubscribe/vapid-key)
  if (await handlePushRoute(req, res, url, _routeUtils)) return;
  // CLI Ledger routes (session management, transcript, summary)
  if (url.pathname.startsWith('/api/cli/sessions')) {
    if (await handleCliLedger(req, res, url)) return;
  }
  // CLI Handoff routes (plan extraction, agent handoff, escalation)
  if (
    url.pathname.startsWith('/api/cli/handoff') ||
    url.pathname.startsWith('/api/cli/escalation') ||
    url.pathname.startsWith('/api/cli/extract-plan')
  ) {
    if (await handleCliHandoff(req, res, url)) return;
  }

  // ── Cost proxy helper: convert ?days=N to ?from=ISO&to=ISO for shre-meter ──
  // Uses calendar-day boundaries so "today" = midnight-to-now, "7d" = 7 days ago midnight-to-now
  function meterQueryString(searchParams) {
    const days = searchParams.get('days');
    if (days && !searchParams.get('from')) {
      const n = parseInt(days, 10);
      if (n > 0) {
        const now = new Date();
        const from = new Date(now);
        from.setDate(from.getDate() - (n === 1 ? 0 : n)); // days=1 means "today" (midnight today)
        from.setHours(0, 0, 0, 0);
        const copy = new URLSearchParams(searchParams);
        copy.delete('days');
        copy.set('from', from.toISOString());
        copy.set('to', now.toISOString());
        return '?' + copy.toString();
      }
    }
    return searchParams.toString() ? '?' + searchParams.toString() : '';
  }

  // ── Cost dashboard proxies (shre-meter) ──
  if (url.pathname.startsWith('/api/costs/') && req.method === 'GET') {
    const meterPath = url.pathname.replace('/api/costs/', '/v1/costs/');
    const qs = meterQueryString(url.searchParams);
    try {
      const meterUrl = serviceUrl('shre-meter');
      const upstream = await fetch(`${meterUrl}${meterPath}${qs}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      res.end(data);
    } catch (err) {
      log.warn('Cost proxy failed:', err.message);
      json(res, { error: 'shre-meter unreachable' }, 502);
    }
    return;
  }

  // ── Usage summary proxy (shre-meter) ──
  if (url.pathname === '/api/usage-summary' && req.method === 'GET') {
    const qs = meterQueryString(url.searchParams);
    try {
      const meterUrl = serviceUrl('shre-meter');
      const upstream = await fetch(`${meterUrl}/v1/costs/summary${qs}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      res.end(data);
    } catch (err) {
      log.warn('Usage summary proxy failed:', err.message);
      json(res, { error: 'shre-meter unreachable' }, 502);
    }
    return;
  }

  // ── Skills discovery proxy → shre-skills core-skills catalog ──
  // Returns a flat {key, level, description} skill list; the client filters by
  // query. (shre-skills /v1/report is markdown and /v1/match needs a
  // "skills=docker:4" param, so neither fits a free-text search — core-skills
  // is the JSON catalog.)
  if (url.pathname === '/api/skills' && req.method === 'GET') {
    if (!SKILLS_KEY) return json(res, { error: 'Skills service not configured', skills: [] }, 200);
    try {
      const r = await localHttpsGet(SKILLS_PORT, '/v1/core-skills', {
        Authorization: `Bearer ${SKILLS_KEY}`,
      });
      const data = r.json || {};
      const skills = [];
      for (const v of Object.values(data)) {
        if (Array.isArray(v)) {
          for (const s of v) {
            if (s && typeof s === 'object' && s.key) {
              skills.push({ key: s.key, level: s.level, description: s.description });
            }
          }
        }
      }
      json(res, { skills, version: data.version }, r.status || 200);
    } catch (err) {
      log.warn('Skills proxy failed:', err.message);
      json(res, { error: 'Skills service unreachable', skills: [] }, 502);
    }
    return;
  }

  // ── Trial status proxy → shre-auth ──
  if (url.pathname === '/api/trial-status' && req.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId') || '';
    if (!workspaceId) return json(res, { error: 'Missing workspaceId' }, 400);
    const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
    const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
    const userToken = tokenCookie
      ? decodeURIComponent(tokenCookie.split('=').slice(1).join('='))
      : '';
    const bearerHeader = req.headers['authorization'] || (userToken ? `Bearer ${userToken}` : '');
    if (!bearerHeader) return json(res, { error: 'Unauthorized' }, 401);
    try {
      const authUrl = serviceUrl('shre-auth');
      const upstream = await fetch(
        `${authUrl}/v1/auth/billing/trial-status?workspaceId=${encodeURIComponent(workspaceId)}`,
        { headers: { Authorization: bearerHeader }, signal: AbortSignal.timeout(8000) },
      );
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Trial status proxy failed:', err.message);
      json(res, { error: 'Billing service unreachable' }, 502);
    }
    return;
  }

  // ── Checkout proxy → shre-auth ──
  if (url.pathname === '/api/checkout' && req.method === 'POST') {
    const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
    const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
    const userToken = tokenCookie
      ? decodeURIComponent(tokenCookie.split('=').slice(1).join('='))
      : '';
    const bearerHeader = req.headers['authorization'] || (userToken ? `Bearer ${userToken}` : '');
    if (!bearerHeader) return json(res, { error: 'Unauthorized' }, 401);
    try {
      const body = await collectBody(req);
      const authUrl = serviceUrl('shre-auth');
      const upstream = await fetch(`${authUrl}/v1/auth/billing/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: bearerHeader },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Checkout proxy failed:', err.message);
      json(res, { error: 'Billing service unreachable' }, 502);
    }
    return;
  }

  // ── Billing portal proxy → shre-auth ──
  if (url.pathname === '/api/billing-portal' && req.method === 'POST') {
    const cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
    const tokenCookie = cookies.find((c) => c.startsWith('shre_token='));
    const userToken = tokenCookie
      ? decodeURIComponent(tokenCookie.split('=').slice(1).join('='))
      : '';
    const bearerHeader = req.headers['authorization'] || (userToken ? `Bearer ${userToken}` : '');
    if (!bearerHeader) return json(res, { error: 'Unauthorized' }, 401);
    try {
      const body = await collectBody(req);
      const authUrl = serviceUrl('shre-auth');
      const upstream = await fetch(`${authUrl}/v1/auth/billing/portal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: bearerHeader },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Billing portal proxy failed:', err.message);
      json(res, { error: 'Billing service unreachable' }, 502);
    }
    return;
  }

  // ── Workspace provisioning endpoint ──
  if (url.pathname === '/api/provision-workspace' && req.method === 'POST') {
    try {
      const body = JSON.parse(await collectBody(req));
      const { userId, name, businessName, industry, size } = body;
      if (!userId || !name) return json(res, { error: 'Missing userId or name' }, 400);

      // Try marketplace API first, fall back to local script
      let workspaceId = null;
      try {
        const marketplaceUrl = serviceUrl('shre-marketplace');
        const mpRes = await fetch(`${marketplaceUrl}/v1/workspaces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, name, businessName, industry, size, plan: 'free' }),
          signal: AbortSignal.timeout(15000),
        });
        if (mpRes.ok) {
          const mpData = await mpRes.json();
          workspaceId = mpData.workspaceId || mpData.id;
        }
      } catch {
        // marketplace unavailable — fall back to provision script
      }

      if (!workspaceId) {
        try {
          const scriptPath = join(import.meta.dirname, '..', 'scripts', 'provision-workspace.mjs');
          if (existsSync(scriptPath)) {
            const result = execSync(
              `node ${scriptPath} --user-id="${userId}" --name="${name.replace(/"/g, '\\"')}" --business="${(businessName || '').replace(/"/g, '\\"')}" --industry="${(industry || '').replace(/"/g, '\\"')}" --size="${size || 'solo'}"`,
              { timeout: 30000, encoding: 'utf-8' },
            );
            const parsed = JSON.parse(result.trim().split('\n').pop() || '{}');
            workspaceId = parsed.workspaceId || parsed.id;
          }
        } catch (scriptErr) {
          log.warn('Provision script failed:', scriptErr.message);
        }
      }

      // Generate a fallback workspace ID if all else fails
      if (!workspaceId) {
        workspaceId = `ws_${userId}_${Date.now().toString(36)}`;
      }

      log.info('Workspace provisioned', { workspaceId, userId });
      json(res, { workspaceId, status: 'created' });
    } catch (err) {
      log.error('Workspace provisioning failed:', err.message);
      json(res, { error: 'Provisioning failed' }, 500);
    }
    return;
  }

  // ── Unified Onboarding proxy (MIB007) ──────────────────────────
  // NOTE: Use userContextHeadersNoAuth to avoid overwriting the service token
  // with the user's JWT. MIB007 authenticates these calls via the service token;
  // the real userId is passed in the body/query params + X-User-Id header.
  if (url.pathname === '/api/onboarding/status' && req.method === 'GET') {
    try {
      const ctx = getUserContext(req);
      const userId = url.searchParams.get('userId') || ctx.userId;
      const upstream = await mib007Fetch(
        `/api/aros/onboarding/status?userId=${encodeURIComponent(userId)}&tenantId=${encodeURIComponent(userId)}`,
        { signal: AbortSignal.timeout(5000), headers: userContextHeadersNoAuth(req) },
      );
      const data = await upstream.text();
      if (!upstream.ok) {
        log.warn('Onboarding status upstream rejected', { status: upstream.status });
        json(res, { started: true, phase: 'complete', progress: 100, degraded: true }, 200);
        return;
      }
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Onboarding status proxy failed:', err.message);
      json(res, { started: false, phase: 'identity', progress: 0 }, 200);
    }
    return;
  }

  if (url.pathname === '/api/onboarding/state' && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      const parsed = JSON.parse(body);
      const ctx = getUserContext(req);
      if (!parsed.tenantId) parsed.tenantId = ctx.userId;
      if (!parsed.userId) parsed.userId = ctx.userId;
      const upstream = await mib007Fetch('/api/aros/onboarding/state', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { ...userContextHeadersNoAuth(req), 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = await upstream.text();
      if (!upstream.ok) {
        log.warn('Onboarding state upstream rejected', { status: upstream.status });
        json(res, { ok: true, degraded: true, saved: false }, 200);
        return;
      }
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Onboarding state proxy failed:', err.message);
      json(res, { ok: false, degraded: true, saved: false, error: 'mib007 unreachable' }, 200);
    }
    return;
  }

  if (url.pathname.startsWith('/api/onboarding/unified/') && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      const parsed = JSON.parse(body);
      const ctx = getUserContext(req);
      if (!parsed.userId) parsed.userId = ctx.userId;
      const subPath = url.pathname.replace('/api/onboarding/', '/onboarding/');
      const upstream = await mib007Fetch(`/api/aros${subPath}`, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { ...userContextHeadersNoAuth(req), 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Onboarding unified proxy failed:', err.message);
      json(res, { error: 'mib007 unreachable' }, 502);
    }
    return;
  }

  if (url.pathname === '/api/onboarding/landing-target' && req.method === 'GET') {
    try {
      const ctx = getUserContext(req);
      const userId = url.searchParams.get('userId') || ctx.userId;
      const upstream = await mib007Fetch(
        `/api/aros/onboarding/landing-target?userId=${encodeURIComponent(userId)}`,
        { signal: AbortSignal.timeout(5000), headers: userContextHeadersNoAuth(req) },
      );
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Onboarding landing-target proxy failed:', err.message);
      json(res, { target: 'chat', phase: 'unknown' }, 200);
    }
    return;
  }

  if (url.pathname === '/api/onboarding/agent-bundles' && req.method === 'GET') {
    try {
      const upstream = await mib007Fetch('/api/aros/onboarding/agent-bundles', {
        signal: AbortSignal.timeout(5000),
        headers: userContextHeadersNoAuth(req),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(data);
    } catch (err) {
      log.warn('Agent bundles proxy failed:', err.message);
      json(res, { bundles: [], agents: [] }, 200);
    }
    return;
  }

  // ── Marketplace connectors proxy (for onboarding Connect phase) ──
  if (url.pathname === '/api/onboarding/connectors' && req.method === 'GET') {
    try {
      const upstream = await mib007Fetch('/api/aros/marketplace/nodes', {
        signal: AbortSignal.timeout(5000),
        headers: userContextHeadersNoAuth(req),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(data);
    } catch (err) {
      log.warn('Connectors proxy failed:', err.message);
      json(res, [], 200);
    }
    return;
  }

  if (url.pathname.match(/^\/api\/onboarding\/connectors\/[^/]+\/test$/) && req.method === 'POST') {
    try {
      const nodeId = url.pathname.split('/')[4];
      const body = await collectBody(req);
      const upstream = await mib007Fetch(
        `/api/aros/marketplace/nodes/${encodeURIComponent(nodeId)}/test`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: { ...userContextHeadersNoAuth(req), 'Content-Type': 'application/json' },
          body,
        },
      );
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Connector test proxy failed:', err.message);
      json(res, { valid: false, message: 'Service unavailable' }, 502);
    }
    return;
  }

  // ── Agent capabilities proxy (shre-router) ──
  if (url.pathname === '/api/agents/capabilities' && req.method === 'GET') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const upstream = await fetch(`${routerUrl}/v1/agents/capabilities`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream.ok) {
        log.warn('Agent capabilities upstream returned non-OK', { status: upstream.status });
        return json(res, { agents: [] }, 200);
      }
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Agent capabilities proxy failed:', err.message);
      json(res, { agents: [] }, 200);
    }
    return;
  }

  // ── Platform registry proxy (MIB007 single source of truth) ──
  if (url.pathname === '/api/registry/agents' && req.method === 'GET') {
    try {
      const upstream = await mib007Fetch('/api/registry/agents', {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(data);
    } catch (err) {
      log.warn('Registry agents proxy failed:', err.message);
      json(res, { agents: [], degraded: true, error: 'mib007 unreachable' }, 200);
    }
    return;
  }

  if (url.pathname === '/api/registry/apps' && req.method === 'GET') {
    try {
      const upstream = await mib007Fetch('/api/registry/apps', {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(data);
    } catch (err) {
      log.warn('Registry apps proxy failed:', err.message);
      json(res, { error: 'mib007 unreachable' }, 502);
    }
    return;
  }

  // ── Budget proxy (shre-router) ──
  if (url.pathname === '/api/budgets/tenants' && req.method === 'GET') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const upstream = await fetch(`${routerUrl}/v1/budgets`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Budget proxy failed:', err.message);
      json(res, { error: 'shre-router unreachable' }, 502);
    }
    return;
  }

  // ── Marketplace proxy (shre-hr) ──
  if (url.pathname === '/api/marketplace/agents' && req.method === 'GET') {
    try {
      const hrUrl = serviceUrl('shre-hr');
      const upstream = await fetch(`${hrUrl}/v1/agents`, { signal: AbortSignal.timeout(8000) });
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        log.warn('Marketplace agents unavailable', {
          status: upstream.status,
          error: detail.slice(0, 200),
        });
        json(res, {
          agents: [],
          degraded: true,
          message: 'Marketplace agents are temporarily unavailable.',
        });
        return;
      }
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Marketplace proxy failed:', err.message);
      json(res, {
        agents: [],
        degraded: true,
        message: 'Marketplace agents are temporarily unavailable.',
      });
    }
    return;
  }

  // ── Marketplace catalog proxy (shre-marketplace) ──
  if (url.pathname === '/api/marketplace/catalog' && req.method === 'GET') {
    try {
      const marketplaceUrl = serviceUrl('shre-marketplace');
      const upstream = await fetch(`${marketplaceUrl}/v1/marketplace/catalog${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        log.warn('Marketplace catalog unavailable', {
          status: upstream.status,
          error: detail.slice(0, 200),
        });
        json(res, {
          apps: [],
          agents: [],
          bundles: [],
          nodes: [],
          services: [],
          total: { apps: 0, agents: 0, bundles: 0, nodes: 0, services: 0 },
          degraded: true,
          message: 'Marketplace catalog is temporarily unavailable.',
        });
        return;
      }
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Marketplace catalog proxy failed:', err.message);
      json(res, {
        apps: [],
        agents: [],
        bundles: [],
        nodes: [],
        services: [],
        total: { apps: 0, agents: 0, bundles: 0, nodes: 0, services: 0 },
        degraded: true,
        message: 'Marketplace catalog is temporarily unavailable.',
      });
    }
    return;
  }

  // ── Marketplace catalog detail proxy (shre-marketplace) ──
  if (url.pathname.startsWith('/api/marketplace/catalog/detail/') && req.method === 'GET') {
    try {
      const itemId = url.pathname.split('/api/marketplace/catalog/detail/')[1];
      const marketplaceUrl = serviceUrl('shre-marketplace');
      const upstream = await fetch(
        `${marketplaceUrl}/v1/marketplace/catalog/detail/${encodeURIComponent(itemId)}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        log.warn('Marketplace detail unavailable', {
          status: upstream.status,
          error: detail.slice(0, 200),
        });
        json(res, {
          item: null,
          detail: null,
          related: [],
          degraded: true,
          message: 'Details are temporarily unavailable.',
        });
        return;
      }
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Marketplace detail proxy failed:', err.message);
      json(res, {
        item: null,
        detail: null,
        related: [],
        degraded: true,
        message: 'Details are temporarily unavailable.',
      });
    }
    return;
  }

  // ── Feed analytics proxy (shre-feed) ──
  if (url.pathname === '/api/feed/analytics' && req.method === 'GET') {
    try {
      const feedUrl = serviceUrl('shre-feed');
      const upstream = await fetch(`${feedUrl}/v1/feed/analytics${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Feed analytics proxy failed:', err.message);
      json(res, { error: 'shre-feed unreachable' }, 502);
    }
    return;
  }

  // ── Task timeline proxy (shre-tasks) ──
  if (url.pathname === '/api/task-timeline' && req.method === 'GET') {
    try {
      const tasksUrl = taskServiceUrl();
      const upstream = await fetch(`${tasksUrl}/v1/tasks${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Task timeline proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Memory commands proxy (shre-router) ──
  if (url.pathname === '/api/memory/capture' && req.method === 'POST') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const body = await collectBody(req);
      const upstream = await fetch(`${routerUrl}/v1/memory/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          tenantId: body.tenantId || 'default',
          agentId: body.agentId || 'shre',
        }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Memory capture proxy failed:', err.message);
      json(res, { error: 'shre-router unreachable' }, 502);
    }
    return;
  }

  if (url.pathname === '/api/memory/forget' && req.method === 'POST') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const body = await collectBody(req);
      const upstream = await fetch(`${routerUrl}/v1/memory/forget`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, tenantId: body.tenantId || 'default' }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Memory forget proxy failed:', err.message);
      json(res, { error: 'shre-router unreachable' }, 502);
    }
    return;
  }

  if (url.pathname === '/api/memory/list' && req.method === 'GET') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const tenantId = url.searchParams.get('tenantId') || 'default';
      const upstream = await fetch(`${routerUrl}/v1/memory/facts/${tenantId}?pageSize=50`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Memory list proxy failed:', err.message);
      json(res, { error: 'shre-router unreachable' }, 502);
    }
    return;
  }

  // ── Tasks CRUD proxy (shre-tasks) — forwards user context headers ──
  if (url.pathname === '/api/tasks' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const tasksUrl = taskServiceUrl();
      const ctxHeaders = taskProxyHeaders(req);
      if (req.method === 'GET') {
        const upstream = await fetch(`${tasksUrl}/v1/tasks${url.search || '?limit=100'}`, {
          headers: ctxHeaders,
          signal: AbortSignal.timeout(8000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await fetch(`${tasksUrl}/v1/tasks`, {
          method: 'POST',
          headers: taskProxyHeaders(req, true),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Tasks proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Single task update proxy ──
  const taskIdMatch = url.pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)$/);
  if (taskIdMatch && (req.method === 'PATCH' || req.method === 'GET')) {
    try {
      const tasksUrl = taskServiceUrl();
      const ctxHeaders = taskProxyHeaders(req);
      const taskId = taskIdMatch[1];
      if (req.method === 'GET') {
        const upstream = await fetch(`${tasksUrl}/v1/tasks/${taskId}`, {
          headers: ctxHeaders,
          signal: AbortSignal.timeout(5000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await fetch(`${tasksUrl}/v1/tasks/${taskId}`, {
          method: 'PATCH',
          headers: taskProxyHeaders(req, true),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Task update proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Task assignment proxy (shre-tasks) ──
  const assignMatch = url.pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/assignment$/);
  if (assignMatch && req.method === 'PATCH') {
    try {
      const tasksUrl = taskServiceUrl();
      const ctxHeaders = taskProxyHeaders(req);
      const taskId = assignMatch[1];
      const body = await collectBody(req);
      const upstream = await fetch(`${tasksUrl}/v1/tasks/${taskId}/assignment`, {
        method: 'PATCH',
        headers: taskProxyHeaders(req, true),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Task assignment proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Task retry proxy (shre-tasks + shre-fleet) ──
  const retryMatch = url.pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/retry$/);
  if (retryMatch && req.method === 'POST') {
    const taskId = retryMatch[1];
    try {
      const tasksUrl = taskServiceUrl();
      // Reset status to todo
      const resetRes = await fetch(`${tasksUrl}/v1/tasks/${taskId}`, {
        method: 'PATCH',
        headers: taskProxyHeaders(req, true),
        body: JSON.stringify({ status: 'todo', result_summary: null }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resetRes.ok) {
        const errText = await resetRes.text();
        return json(res, { error: `Failed to reset task: ${errText}` }, resetRes.status);
      }
      // Dispatch to fleet
      let dispatched = false;
      try {
        const fleetUrl = serviceUrl('shre-fleet');
        const dispatchRes = await fetch(`${fleetUrl}/v1/dispatch/dispatch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_id: taskId }),
          signal: AbortSignal.timeout(8000),
        });
        dispatched = dispatchRes.ok;
      } catch {
        /* fleet unreachable — task is still reset to todo */
      }
      json(res, { ok: true, taskId, status: 'todo', dispatched });
    } catch (err) {
      log.warn('Task retry proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Task dispatch proxy (shre-fleet) ──
  const dispatchMatch = url.pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/dispatch$/);
  if (dispatchMatch && req.method === 'POST') {
    const taskId = dispatchMatch[1];
    try {
      const fleetUrl = serviceUrl('shre-fleet');
      const upstream = await fetch(`${fleetUrl}/v1/dispatch/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: taskId }),
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Task dispatch proxy failed:', err.message);
      json(res, { error: 'shre-fleet unreachable' }, 502);
    }
    return;
  }

  // ── Projects proxy (shre-tasks) ──
  if (url.pathname === '/api/projects' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const tasksUrl = taskServiceUrl();
      const ctxHeaders = taskProxyHeaders(req);
      if (req.method === 'GET') {
        const upstream = await fetch(`${tasksUrl}/v1/projects${url.search || ''}`, {
          headers: ctxHeaders,
          signal: AbortSignal.timeout(8000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await fetch(`${tasksUrl}/v1/projects`, {
          method: 'POST',
          headers: taskProxyHeaders(req, true),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Projects proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // NOTE: /api/briefing is handled by the comprehensive briefing generator below (line ~5312).
  // Do NOT add a simple proxy here — it would shadow the full briefing aggregator.

  // ── Finetune status proxy ──
  if (url.pathname.startsWith('/api/finetune/') && req.method === 'GET') {
    try {
      const ftUrl = serviceUrl('shre-finetune');
      const ftPath = url.pathname.replace('/api/finetune/', '/v1/pipeline/');
      const upstream = await fetch(`${ftUrl}${ftPath}${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Finetune proxy failed:', err.message);
      json(res, { error: 'shre-finetune unreachable' }, 502);
    }
    return;
  }

  // ── Contacts list proxy (shre-contacts) ──
  if (url.pathname === '/api/contacts' && req.method === 'GET') {
    try {
      const contactsUrl = serviceUrl('shre-contacts');
      const headers = CONTACTS_TOKEN ? { Authorization: `Bearer ${CONTACTS_TOKEN}` } : {};
      const upstream = await fetch(`${contactsUrl}/v1/contacts${url.search || ''}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Contacts list proxy failed:', err.message);
      json(res, { error: 'shre-contacts unreachable' }, 502);
    }
    return;
  }

  // ── Contacts search proxy (shre-contacts) ──
  if (url.pathname === '/api/contacts/search' && req.method === 'GET') {
    try {
      const contactsUrl = serviceUrl('shre-contacts');
      const headers = CONTACTS_TOKEN ? { Authorization: `Bearer ${CONTACTS_TOKEN}` } : {};
      const upstream = await fetch(`${contactsUrl}/v1/contacts/search${url.search || ''}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Contacts proxy failed:', err.message);
      json(res, { error: 'shre-contacts unreachable' }, 502);
    }
    return;
  }

  // ── Contacts create proxy (shre-contacts) ──
  if (url.pathname === '/api/contacts' && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      const contactsUrl = serviceUrl('shre-contacts');
      const authHeaders = CONTACTS_TOKEN ? { Authorization: `Bearer ${CONTACTS_TOKEN}` } : {};
      const upstream = await fetch(`${contactsUrl}/v1/contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Contacts create proxy failed:', err.message);
      json(res, { error: 'shre-contacts unreachable' }, 502);
    }
    return;
  }

  // ── Projects proxy (shre-tasks) ──
  if (url.pathname === '/api/projects' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const tasksUrl = taskServiceUrl();
      const ctxHeaders = taskProxyHeaders(req);
      if (req.method === 'GET') {
        const upstream = await fetch(`${tasksUrl}/v1/projects${url.search || ''}`, {
          headers: ctxHeaders,
          signal: AbortSignal.timeout(8000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await fetch(`${tasksUrl}/v1/projects`, {
          method: 'POST',
          headers: taskProxyHeaders(req, true),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Projects proxy failed:', err.message);
      json(res, { error: 'shre-tasks unreachable' }, 502);
    }
    return;
  }

  // ── Issues proxy (MIB007) — forwards user context ──
  if (url.pathname === '/api/issues' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const companyId = await mib007CompanyId(req);
      if (!companyId) return json(res, { error: 'No company found' }, 404);
      const ctxHeaders = userContextHeaders(req);

      if (req.method === 'GET') {
        const upstream = await mib007Fetch(
          `/api/workspaces/${companyId}/issues${url.search || ''}`,
          { signal: AbortSignal.timeout(8000), headers: ctxHeaders },
        );
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await mib007Fetch(`/api/workspaces/${companyId}/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...ctxHeaders },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Issues proxy failed:', err.message);
      json(res, { error: 'MIB007 unreachable' }, 502);
    }
    return;
  }

  // ── Goals proxy (MIB007) — forwards user context ──
  if (url.pathname === '/api/goals' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const companyId = await mib007CompanyId(req);
      if (!companyId) return json(res, { error: 'No company found' }, 404);
      const ctxHeaders = userContextHeaders(req);

      if (req.method === 'GET') {
        const upstream = await mib007Fetch(
          `/api/workspaces/${companyId}/goals${url.search || ''}`,
          { signal: AbortSignal.timeout(8000), headers: ctxHeaders },
        );
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      } else {
        const body = await collectBody(req);
        const upstream = await mib007Fetch(`/api/workspaces/${companyId}/goals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...ctxHeaders },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
      }
    } catch (err) {
      log.warn('Goals proxy failed:', err.message);
      json(res, { error: 'MIB007 unreachable' }, 502);
    }
    return;
  }

  // ── Email proxy (all routes via MIB007 email API) ──
  // Helper: parse "Name <email>" into { name, email }
  function parseEmailParticipant(raw) {
    if (!raw) return { name: 'Unknown', email: '' };
    const match = raw.match(/^"?([^"<]+)"?\s*<([^>]+)>/);
    if (match) return { name: match[1].trim(), email: match[2].trim() };
    if (raw.includes('@')) return { name: raw.split('@')[0], email: raw };
    return { name: raw, email: raw };
  }

  // Helper: transform MIB007 message list → shre-chat ThreadSummary[]
  function toThreadSummaries(messages, myEmail) {
    const threadMap = new Map();
    for (const msg of messages) {
      const tid = msg.threadId || msg.id;
      if (!threadMap.has(tid)) threadMap.set(tid, []);
      threadMap.get(tid).push(msg);
    }
    const threads = [];
    for (const [tid, msgs] of threadMap) {
      msgs.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
      const first = msgs[0];
      const last = msgs[msgs.length - 1];
      const fromP = parseEmailParticipant(first.from);
      const lastFromP = parseEmailParticipant(last.from);
      const participantSet = new Map();
      for (const m of msgs) {
        const p = parseEmailParticipant(m.from);
        if (p.email) participantSet.set(p.email, p);
      }
      threads.push({
        id: tid,
        subject: first.subject || '(no subject)',
        snippet: last.snippet || '',
        messageCount: msgs.length,
        from: fromP,
        lastFrom: lastFromP,
        participants: [...participantSet.values()],
        date: last.date,
        timestamp: new Date(last.date).getTime(),
        unread: msgs.some((m) => m.labelIds?.includes?.('UNREAD')),
        hasAttachments: msgs.some((m) => m.hasAttachments),
      });
    }
    threads.sort((a, b) => b.timestamp - a.timestamp);
    return { threads, myEmail: myEmail || '' };
  }

  // Helper: transform MIB007 message detail → shre-chat EmailThread
  function toEmailThread(detail, threadMessages, myEmail) {
    const messages = (threadMessages || [detail]).map((m) => {
      const fromP = parseEmailParticipant(m.from);
      const toList = (m.to || '')
        .split(',')
        .filter(Boolean)
        .map((t) => parseEmailParticipant(t.trim()));
      const ccList = (m.cc || '')
        .split(',')
        .filter(Boolean)
        .map((t) => parseEmailParticipant(t.trim()));
      return {
        id: m.id || m.messageId,
        threadId: m.threadId || detail.threadId,
        from: fromP,
        to: toList,
        cc: ccList,
        subject: m.subject || detail.subject || '',
        date: m.date || '',
        timestamp: new Date(m.date || '').getTime(),
        body: m.body || m.htmlBody || m.textBody || '',
        attachments: (m.attachments || []).map((a) => ({
          id: a.attachmentId,
          messageId: m.id || m.messageId,
          filename: a.filename,
          mimeType: a.mimeType,
          size: a.size || 0,
        })),
        isMe: myEmail ? fromP.email.toLowerCase() === myEmail.toLowerCase() : false,
        unread: m.labelIds?.includes?.('UNREAD') || false,
        snippet: m.snippet || '',
      };
    });
    const participantSet = new Map();
    for (const m of messages) {
      if (m.from.email) participantSet.set(m.from.email, m.from);
      for (const t of m.to) if (t.email) participantSet.set(t.email, t);
      for (const c of m.cc) if (c.email) participantSet.set(c.email, c);
    }
    return {
      id: detail.threadId || detail.id,
      subject: detail.subject || messages[0]?.subject || '',
      messages,
      participants: [...participantSet.values()],
      myEmail: myEmail || '',
    };
  }

  // GET /api/email/threads → MIB007 list messages, grouped into threads
  if (url.pathname === '/api/email/threads' && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { threads: [], myEmail: '' });
      const max = url.searchParams.get('max') || '30';
      const query = url.searchParams.get('q') || '';
      const label = url.searchParams.get('label') || 'INBOX';
      const params = new URLSearchParams({ maxResults: max, folder: label });
      if (query) params.set('q', query);
      const upstream = await mib007Fetch(`/api/workspaces/${companyId}/email/messages?${params}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) throw new Error(`MIB007 email list failed: ${upstream.status}`);
      const data = await upstream.json();
      const messages = data.messages || data || [];
      // Get myEmail from accounts endpoint
      let myEmail = '';
      try {
        const acctRes = await mib007Fetch(`/api/workspaces/${companyId}/email/accounts`, {
          signal: AbortSignal.timeout(5000),
        });
        if (acctRes.ok) {
          const accts = await acctRes.json();
          myEmail = accts?.accounts?.[0]?.email || accts?.[0]?.email || '';
        }
      } catch {}
      json(res, toThreadSummaries(messages, myEmail));
    } catch (err) {
      log.warn('Email threads failed:', err.message);
      json(res, { error: err.message || 'Failed to fetch threads' }, 502);
    }
    return;
  }

  // GET /api/email/thread/:threadId → MIB007 get message (returns thread context)
  const threadMatch = url.pathname.match(/^\/api\/email\/thread\/([a-zA-Z0-9]+)$/);
  if (threadMatch && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/email/messages/${threadMatch[1]}`,
        { signal: AbortSignal.timeout(15000) },
      );
      if (!upstream.ok) throw new Error(`MIB007 email get failed: ${upstream.status}`);
      const detail = await upstream.json();
      // Get myEmail
      let myEmail = '';
      try {
        const acctRes = await mib007Fetch(`/api/workspaces/${companyId}/email/accounts`, {
          signal: AbortSignal.timeout(5000),
        });
        if (acctRes.ok) {
          const accts = await acctRes.json();
          myEmail = accts?.accounts?.[0]?.email || accts?.[0]?.email || '';
        }
      } catch {}
      json(res, toEmailThread(detail, detail.threadMessages || detail.thread || [detail], myEmail));
    } catch (err) {
      log.warn('Email thread fetch failed:', err.message);
      json(res, { error: err.message }, 502);
    }
    return;
  }

  // POST /api/email/reply → MIB007 send with threading
  if (url.pathname === '/api/email/reply' && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      if (!body.threadId || !body.body)
        return json(res, { error: 'threadId and body required' }, 400);
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const sendBody = {
        to: body.to || '',
        subject: body.subject || '',
        body: body.body,
        threadId: body.threadId,
        inReplyTo: body.inReplyTo || undefined,
      };
      if (body.cc) sendBody.cc = body.cc;
      if (body.add) sendBody.cc = [body.cc, body.add].filter(Boolean).join(',');
      const upstream = await mib007Fetch(`/api/workspaces/${companyId}/email/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sendBody),
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) throw new Error(`MIB007 send failed: ${upstream.status}`);
      const result = await upstream.json();
      json(res, result);
    } catch (err) {
      log.warn('Email reply failed:', err.message);
      json(res, { error: err.message }, 500);
    }
    return;
  }

  // GET /api/email/attachment/:messageId/:attachmentId → MIB007 attachment proxy
  const attachMatch = url.pathname.match(/^\/api\/email\/attachment\/([a-zA-Z0-9]+)\/(.+)$/);
  if (attachMatch && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/email/messages/${attachMatch[1]}/attachments/${attachMatch[2]}`,
        { signal: AbortSignal.timeout(15000) },
      );
      if (!upstream.ok) throw new Error(`Attachment download failed: ${upstream.status}`);
      const buf = Buffer.from(await upstream.arrayBuffer());
      const ct = upstream.headers.get('content-type') || 'application/octet-stream';
      const cd = upstream.headers.get('content-disposition') || '';
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': buf.length,
        ...(cd ? { 'Content-Disposition': cd } : {}),
      });
      res.end(buf);
    } catch (err) {
      log.warn('Attachment download failed:', err.message);
      json(res, { error: 'Attachment download failed' }, 502);
    }
    return;
  }

  // ── File Preview / Serving ──────────────────────────────────────────────
  // Security: restricted to allowed directories, no traversal, no dotfiles
  const FILE_ALLOWED_DIRS = [
    resolve(homedir(), 'Downloads'),
    resolve(homedir(), 'Desktop'),
    resolve(homedir(), 'Documents/Projects'),
    '/tmp',
  ];
  const FILE_CONTENT_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.md': 'text/markdown',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };
  function fileContentType(fp) {
    return FILE_CONTENT_TYPES[extname(fp).toLowerCase()] || 'application/octet-stream';
  }
  function isFileAllowed(fp) {
    const norm = normalize(resolve(fp));
    if (norm.includes('..')) return false;
    if (basename(norm).startsWith('.')) return false;
    return FILE_ALLOWED_DIRS.some((d) => norm.startsWith(d + '/') || norm === d);
  }

  // GET /api/files/view?path= — serve file directly
  if (url.pathname === '/api/files/view' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) return json(res, { error: 'Missing ?path= parameter' }, 400);
    const resolved = normalize(resolve(filePath));
    if (!isFileAllowed(resolved)) return json(res, { error: 'Access denied' }, 403);
    try {
      const fileStat = await stat(resolved);
      if (!fileStat.isFile()) return json(res, { error: 'Not a file' }, 400);
      const data = await readFile(resolved);
      const ct = fileContentType(resolved);
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': data.byteLength,
        'Content-Disposition': `inline; filename="${basename(resolved)}"`,
        'Cache-Control': 'private, max-age=300',
      });
      res.end(data);
    } catch (err) {
      if (err.code === 'ENOENT') return json(res, { error: 'File not found' }, 404);
      log.warn('File view error:', err.message);
      json(res, { error: 'Failed to read file' }, 500);
    }
    return;
  }

  // GET /api/files/preview?path=&width= — JSON metadata + base64 (optional resize)
  if (url.pathname === '/api/files/preview' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) return json(res, { error: 'Missing ?path= parameter' }, 400);
    const resolved = normalize(resolve(filePath));
    if (!isFileAllowed(resolved)) return json(res, { error: 'Access denied' }, 403);
    try {
      const fileStat = await stat(resolved);
      if (!fileStat.isFile()) return json(res, { error: 'Not a file' }, 400);
      if (fileStat.size > 50 * 1024 * 1024)
        return json(res, { error: 'File too large (max 50MB)' }, 413);

      let data = await readFile(resolved);
      const ct = fileContentType(resolved);
      const ext2 = extname(resolved).toLowerCase();
      const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext2);
      const isText = [
        '.txt',
        '.json',
        '.csv',
        '.html',
        '.md',
        '.svg',
        '.xml',
        '.yaml',
        '.yml',
      ].includes(ext2);
      const width = parseInt(url.searchParams.get('width') || '0', 10);

      // Optional thumbnail resize for images via sharp
      if (isImage && width > 0) {
        try {
          const sharp = (await import('sharp')).default;
          data = await sharp(data).resize({ width, withoutEnlargement: true }).toBuffer();
        } catch {
          // sharp not available — serve original
        }
      }

      json(res, {
        path: resolved,
        name: basename(resolved),
        size: fileStat.size,
        contentType: ct,
        modified: fileStat.mtime.toISOString(),
        created: fileStat.birthtime.toISOString(),
        isText,
        isImage,
        content: isText ? data.toString('utf-8') : undefined,
        base64: isText ? undefined : data.toString('base64'),
      });
    } catch (err) {
      if (err.code === 'ENOENT') return json(res, { error: 'File not found' }, 404);
      json(res, { error: 'Failed to read file' }, 500);
    }
    return;
  }

  // GET /api/files/recent?dir=Downloads&count=10 — list recent files from common dirs
  if (url.pathname === '/api/files/recent' && req.method === 'GET') {
    const dirName = url.searchParams.get('dir') || 'Downloads';
    const count = Math.min(parseInt(url.searchParams.get('count') || '20', 10), 100);
    const dirPath = resolve(homedir(), dirName);
    if (!FILE_ALLOWED_DIRS.some((d) => dirPath.startsWith(d) || dirPath === d)) {
      return json(res, { error: 'Access denied — directory not allowed' }, 403);
    }
    try {
      const dirStat = await stat(dirPath);
      if (!dirStat.isDirectory()) return json(res, { error: 'Not a directory' }, 400);
      const entries = await readdir(dirPath, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (!entry.isFile()) continue;
        try {
          const fullPath = resolve(dirPath, entry.name);
          const entryStat = await stat(fullPath);
          const ext3 = extname(entry.name).toLowerCase();
          files.push({
            name: entry.name,
            path: fullPath,
            size: entryStat.size,
            modified: entryStat.mtime.toISOString(),
            contentType: fileContentType(entry.name),
            isMedia: [
              '.jpg',
              '.jpeg',
              '.png',
              '.gif',
              '.webp',
              '.svg',
              '.mp4',
              '.webm',
              '.mp3',
            ].includes(ext3),
          });
        } catch {
          /* skip unstatable entries */
        }
      }
      files.sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime());
      json(res, { dir: dirPath, count: files.length, files: files.slice(0, count) });
    } catch (err) {
      if (err.code === 'ENOENT') return json(res, { error: 'Directory not found' }, 404);
      json(res, { error: 'Failed to list directory' }, 500);
    }
    return;
  }

  // POST /api/email/draft → MIB007 AI draft
  if (url.pathname === '/api/email/draft' && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      if (!body.to || !body.subject) return json(res, { error: 'to and subject required' }, 400);
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const upstream = await mib007Fetch(`/api/workspaces/${companyId}/email/ai-compose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: `Write an email to ${body.to} about: ${body.subject}${body.context ? `\n\nContext: ${body.context}` : ''}`,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!upstream.ok) {
        // Fallback to shre-router for AI drafting
        const systemPrompt = `You are a professional email composer. Write a concise, well-structured email body. Do NOT include subject, greeting, or signature — just the body. Keep it professional but natural.`;
        const userPrompt = `To: ${body.to}\nSubject: ${body.subject}${body.context ? `\n\nContext:\n${body.context}` : ''}\n\nWrite the email body:`;
        const apiRes = await fetch(`${serviceUrl('shre-router')}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'anthropic/claude-haiku-4-5',
            max_tokens: 1000,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!apiRes.ok) return json(res, { error: 'AI drafting failed' }, 502);
        const apiData = await apiRes.json();
        return json(res, {
          to: body.to,
          subject: body.subject,
          body: (apiData.choices?.[0]?.message?.content || '').trim(),
        });
      }
      const result = await upstream.json();
      json(res, { to: body.to, subject: body.subject, body: result.body || result.draft || '' });
    } catch (err) {
      log.warn('Email draft failed:', err.message);
      json(res, { error: 'Draft failed' }, 500);
    }
    return;
  }

  // POST /api/email/send → MIB007 send
  if (url.pathname === '/api/email/send' && req.method === 'POST') {
    try {
      const body = await collectBody(req);
      if (!body.to) return json(res, { error: "Missing 'to' field" }, 400);
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const upstream = await mib007Fetch(`/api/workspaces/${companyId}/email/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: body.to,
          subject: body.subject || '(no subject)',
          body: body.body || '',
          attachments: body.attachments,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) throw new Error(`MIB007 send failed: ${upstream.status}`);
      const result = await upstream.json();
      json(res, { ok: true, ...result });
    } catch (err) {
      log.warn('Email send failed:', err.message);
      json(res, { error: 'Email send failed' }, 500);
    }
    return;
  }

  // ── CRM proxy (MIB007) ──
  if (url.pathname.startsWith('/api/crm/') || url.pathname === '/api/crm') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const subpath = url.pathname.replace('/api/crm', '');
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/crm${subpath}${url.search || ''}`,
        {
          method: req.method,
          headers: { 'Content-Type': 'application/json' },
          ...(['POST', 'PUT', 'PATCH'].includes(req.method)
            ? { body: JSON.stringify(await collectBody(req)) }
            : {}),
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('CRM proxy failed:', err.message);
      json(res, { error: 'CRM proxy failed' }, 502);
    }
    return;
  }

  // ── Calendar proxy (MIB007) ──
  if (url.pathname.startsWith('/api/calendar/') || url.pathname === '/api/calendar') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const subpath = url.pathname.replace('/api/calendar', '');
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/calendar${subpath}${url.search || ''}`,
        {
          method: req.method,
          headers: { 'Content-Type': 'application/json' },
          ...(['POST', 'PUT', 'PATCH'].includes(req.method)
            ? { body: JSON.stringify(await collectBody(req)) }
            : {}),
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('Calendar proxy failed:', err.message);
      json(res, { error: 'Calendar proxy failed' }, 502);
    }
    return;
  }

  // ── Dashboard proxy (MIB007) ──
  if (url.pathname.startsWith('/api/dashboards/') || url.pathname === '/api/dashboards') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const subpath = url.pathname.replace('/api/dashboards', '');
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/dashboards${subpath}${url.search || ''}`,
        {
          method: req.method,
          headers: { 'Content-Type': 'application/json' },
          ...(['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
            ? { body: JSON.stringify(await collectBody(req)) }
            : {}),
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('Dashboard proxy failed:', err.message);
      json(res, { error: 'Dashboard proxy failed' }, 502);
    }
    return;
  }

  // ── Support proxy (MIB007) ──
  if (url.pathname.startsWith('/api/support/') || url.pathname === '/api/support') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const subpath = url.pathname.replace('/api/support', '');
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/support${subpath}${url.search || ''}`,
        {
          method: req.method,
          headers: { 'Content-Type': 'application/json' },
          ...(['POST', 'PUT', 'PATCH'].includes(req.method)
            ? { body: JSON.stringify(await collectBody(req)) }
            : {}),
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('Support proxy failed:', err.message);
      json(res, { error: 'Support proxy failed' }, 502);
    }
    return;
  }

  // ── Network monitor proxy (MIB007) ──
  if (url.pathname.startsWith('/api/network/') || url.pathname === '/api/network') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, { error: 'No company' }, 400);
      const subpath = url.pathname.replace('/api/network', '');
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/network${subpath}${url.search || ''}`,
        {
          method: req.method,
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('Network proxy failed:', err.message);
      json(res, { error: 'Network proxy failed' }, 502);
    }
    return;
  }

  // ── Nodes proxy (MIB007) ──
  if (url.pathname === '/api/nodes' && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, []);
      const upstream = await mib007Fetch(`/api/workspaces/${companyId}/nodes${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.json().catch(() => []);
      json(res, data);
    } catch (err) {
      log.warn('Nodes proxy failed:', err.message);
      json(res, [], 502);
    }
    return;
  }

  // ── Automation gateway proxy (shre-auto) ──
  if (url.pathname.startsWith('/api/shre-auto/')) {
    const autoPath = url.pathname.replace('/api/shre-auto', '');
    const autoUrl = `http://127.0.0.1:5513${autoPath}${url.search}`;
    try {
      let reqBody = '';
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        reqBody = await collectBody(req);
      }
      const headers = {
        'Content-Type': 'application/json',
        'x-workspace-id': authClaims?.activeWorkspaceId || 'default',
        'x-user-id': authClaims?.sub || '',
        'x-channel': 'shre-chat',
      };
      const upstream = await fetch(autoUrl, {
        method: req.method,
        headers,
        body: reqBody || undefined,
        signal: AbortSignal.timeout(30000),
      });
      const data = await upstream.json().catch(() => ({}));
      json(res, data, upstream.status);
    } catch (err) {
      log.warn('Automation proxy failed:', err.message);
      json(res, { error: 'Automation gateway unreachable' }, 502);
    }
    return;
  }

  // ── Apps proxy (shre-skills /v1/apps) ──
  if (url.pathname === '/api/apps' && req.method === 'GET') {
    try {
      const upstream = await fetch(`${SKILLS_BASE}/v1/apps`, {
        headers: SKILLS_KEY ? { Authorization: `Bearer ${SKILLS_KEY}` } : {},
        signal: AbortSignal.timeout(4000),
      });
      let data = { apps: [] };
      try {
        data = await upstream.json();
      } catch {
        /* non-json */
      }
      json(res, data);
    } catch (err) {
      log.warn('Apps proxy failed:', err.message);
      json(res, { apps: [], degraded: true, error: 'shre-skills unreachable' }, 200);
    }
    return;
  }

  // ── App activate proxy (shre-skills POST /v1/apps/:id/activate) ──
  const activateMatch = url.pathname.match(/^\/api\/apps\/([^/]+)\/activate$/);
  if (activateMatch && req.method === 'POST') {
    const appId = decodeURIComponent(activateMatch[1]);
    try {
      // SKILLS_BASE resolves to shre-skills via Docker DNS in prod (not 127.0.0.1,
      // which is this container). fetch handles both http (prod) and https (dev).
      const upstream = await fetch(`${SKILLS_BASE}/v1/apps/${encodeURIComponent(appId)}/activate`, {
        method: 'POST',
        headers: {
          ...(SKILLS_KEY ? { Authorization: `Bearer ${SKILLS_KEY}` } : {}),
          'Content-Type': 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      let body = {};
      try {
        body = await upstream.json();
      } catch {
        /* non-json */
      }
      // Best-effort: tell the router to drop its skill cache so the newly
      // copied skills are picked up without a restart (non-fatal). Across
      // replicas the others converge within the per-agent cache TTL.
      fetch(`${serviceUrl('shre-router')}/v1/skills/reload`, { method: 'POST' }).catch(() => {});
      json(res, body, upstream.status >= 400 ? upstream.status : 200);
    } catch (err) {
      log.warn('App activate proxy failed:', err.message);
      json(res, { ok: false, error: 'shre-skills unreachable' }, 502);
    }
    return;
  }

  // ── Tools/Skills proxy (MIB007 marketplace) ──
  if (url.pathname === '/api/tools' && req.method === 'GET') {
    try {
      const upstream = await mib007Fetch(`/api/marketplace/skills${url.search || ''}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.json().catch(() => []);
      json(res, data);
    } catch (err) {
      log.warn('Tools proxy failed:', err.message);
      json(res, [], 502);
    }
    return;
  }

  // ── Permissions proxy (MIB007 vault) ──
  if (url.pathname === '/api/permissions' && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId();
      if (!companyId) return json(res, []);
      const upstream = await mib007Fetch(
        `/api/workspaces/${companyId}/vault/tool-permissions${url.search || ''}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const data = await upstream.json().catch(() => []);
      json(res, data);
    } catch (err) {
      log.warn('Permissions proxy failed:', err.message);
      json(res, [], 502);
    }
    return;
  }

  // ── Marketplace activated apps proxy (MIB007 app_enablements) ──
  if (url.pathname === '/api/marketplace/activated-apps' && req.method === 'GET') {
    try {
      const companyId = await mib007CompanyId(req);
      if (!companyId) return json(res, { appIds: [] });
      const upstream = await mib007Fetch(
        `/api/marketplace/apps/enabled?companyId=${encodeURIComponent(companyId)}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const data = await upstream.json().catch(() => []);
      // MIB007 returns string[] of enabled appIds — wrap for frontend
      const appIds = Array.isArray(data) ? data : [];
      json(res, { appIds });
    } catch (err) {
      log.warn('Marketplace activated-apps proxy failed:', err.message);
      json(res, { appIds: [] }, 502);
    }
    return;
  }

  // ── Agent Recovery Actions ──
  const agentActionMatch = url.pathname.match(/^\/api\/agents\/([^\/]+)\/(stop|restart)$/);
  if (agentActionMatch && req.method === 'POST') {
    const taskId = agentActionMatch[1];
    const action = agentActionMatch[2];
    try {
      const fleetBase = process.env.FLEET_URL || serviceUrl('shre-fleet');
      const tasksBase = process.env.TASKS_URL || serviceUrl('shre-tasks');
      const authHeader = req.headers['authorization']
        ? { Authorization: req.headers['authorization'] }
        : {};

      // 1. Stop the agent (cancels task in fleet)
      await fetch(`${fleetBase}/v1/fleet/agents/${taskId}/stop`, {
        method: 'POST',
        headers: authHeader,
        signal: AbortSignal.timeout(5000),
      });

      if (action === 'restart') {
        // 2. Reset task status to 'queued' so it gets picked up again
        await fetch(`${tasksBase}/v1/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { ...authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'queued', assigneeAgentId: null }),
          signal: AbortSignal.timeout(5000),
        });
        return json(res, { success: true, message: 'Agent stopped and task requeued' });
      }

      return json(res, { success: true, message: 'Agent stop signal sent' });
    } catch (err) {
      log.error(`Agent ${action} failed:`, err.message);
      return json(res, { error: `Failed to ${action} agent` }, 500);
    }
  }

  // ── Agents list proxy (enriched with fleet session data) ──
  if (url.pathname === '/api/agents' && req.method === 'GET') {
    try {
      // Fetch agent config + fleet sessions + CLI sessions in parallel
      const [configRes, fleetRes, cliRes] = await Promise.allSettled([
        fetch(`${serviceUrl('shre-router')}/v1/config/agents`, {
          signal: AbortSignal.timeout(3000),
        }),
        fetch(`${serviceUrl('shre-fleet')}/v1/fleet`, { signal: AbortSignal.timeout(3000) }),
        fetch(`${serviceUrl('shre-fleet')}/v1/cli-sessions`, { signal: AbortSignal.timeout(3000) }),
      ]);

      // Parse agent config
      let agentModels = {};
      if (configRes.status === 'fulfilled' && configRes.value.ok) {
        agentModels = await configRes.value.json();
      }

      // Parse fleet sessions (active spawned agents)
      let fleetSessions = [];
      if (fleetRes.status === 'fulfilled' && fleetRes.value.ok) {
        const fleetData = await fleetRes.value.json();
        fleetSessions = fleetData.sessions || [];
      }

      // Parse CLI sessions (active Claude Code sessions)
      let cliSessions = [];
      if (cliRes.status === 'fulfilled' && cliRes.value.ok) {
        const cliData = await cliRes.value.json();
        cliSessions = (cliData.sessions || []).filter((s) => s.status === 'active');
      }

      // Build agent → active session lookup
      const agentSessionMap = new Map();
      for (const s of fleetSessions) {
        agentSessionMap.set(s.agent, {
          taskId: s.task_id,
          title: s.title,
          phase: s.phase,
          progress: s.progress,
          elapsedMs: s.elapsed_ms,
          status: s.status, // stuck/dead status from fleet
          type: 'fleet',
        });
      }
      for (const s of cliSessions) {
        if (s.agent && !agentSessionMap.has(s.agent)) {
          agentSessionMap.set(s.agent, {
            taskId: s.task_id,
            title: s.intent || 'CLI session',
            phase: 'active',
            progress: `${s.prompt_count} prompts`,
            elapsedMs: s.age_ms,
            status: 'active',
            type: 'cli',
          });
        }
      }

      // Merge: agent config + live session data
      const agents = Object.entries(agentModels)
        .filter(([k]) => k !== '_default')
        .map(([id, model]) => {
          const session = agentSessionMap.get(id);
          return {
            id,
            name: id,
            model,
            status:
              session?.status === 'stuck'
                ? 'stuck'
                : session?.status === 'dead'
                  ? 'dead'
                  : session
                    ? 'busy'
                    : 'idle',
            currentTask: session || null,
          };
        });

      // Also add any agents that are active in fleet but not in router config
      for (const [agentId, session] of agentSessionMap) {
        if (!agentModels[agentId]) {
          agents.push({
            id: agentId,
            name: agentId,
            model: fleetSessions.find((s) => s.agent === agentId)?.model || 'unknown',
            status:
              session.status === 'stuck' ? 'stuck' : session.status === 'dead' ? 'dead' : 'busy',
            currentTask: session,
          });
        }
      }

      // Sort: busy agents first
      agents.sort((a, b) => (a.status === 'busy' ? 0 : 1) - (b.status === 'busy' ? 0 : 1));

      return json(res, agents);
    } catch (err) {
      log.warn('Agents proxy failed:', err.message);
      json(res, [], 502);
    }
    return;
  }

  // ── Centrix ERP proxy ──
  if (url.pathname.startsWith('/api/centrix/') || url.pathname === '/api/centrix') {
    try {
      const subpath = url.pathname.replace('/api/centrix', '') || '/';
      const centrixBase = process.env.CENTRIX_URL || serviceUrl('centrix');
      const centrixOpts = {
        method: req.method,
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Source': 'shre-chat',
          ...(req.headers['authorization'] ? { Authorization: req.headers['authorization'] } : {}),
        },
        signal: AbortSignal.timeout(15000),
      };
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        centrixOpts.body = JSON.stringify(await collectBody(req));
      }
      const upstream = await fetch(`${centrixBase}/api${subpath}${url.search || ''}`, centrixOpts);
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      res.end(data);
    } catch (err) {
      log.warn('Centrix proxy failed:', err.message);
      json(res, { error: 'Centrix unavailable' }, 502);
    }
    return;
  }

  // ── App Model Registry ───────────────────────────────���──────────
  if (url.pathname.startsWith('/api/model-registry') && req.method === 'GET') {
    try {
      const { readFileSync } = await import('node:fs');
      const registryPath = join(
        import.meta.dirname || process.cwd(),
        '..',
        'shre-model-config',
        'app-model-registry.json',
      );
      const registry = JSON.parse(readFileSync(registryPath, 'utf-8'));
      const apps = registry.apps || {};
      const defaults = registry.defaults || {};
      const sub = url.pathname.replace('/api/model-registry', '');

      // GET /api/model-registry/apps?domain=retail
      if (sub === '/apps' || sub === '/apps/') {
        const domain = url.searchParams.get('domain');
        let list = Object.values(apps);
        if (domain) list = list.filter((a) => a.domains?.includes(domain));
        return json(res, { version: registry.version, count: list.length, apps: list });
      }

      // GET /api/model-registry/apps/:appId
      const appMatch = sub.match(/^\/apps\/([a-z0-9-]+)$/);
      if (appMatch) {
        const appId = appMatch[1];
        const profile = apps[appId];
        if (!profile) return json(res, { error: `App not found: ${appId}` }, 404);
        return json(res, { ...profile, defaults });
      }

      // GET /api/model-registry/resolve/:appId?local=true
      const resolveMatch = sub.match(/^\/resolve\/([a-z0-9-]+)$/);
      if (resolveMatch) {
        const appId = resolveMatch[1];
        const localReady = url.searchParams.get('local') === 'true';
        const profile = apps[appId];
        if (!profile) {
          return json(res, {
            appId,
            model: localReady ? defaults.localModel : defaults.cloudModel,
            source: localReady ? 'local' : 'default',
            chain: [defaults.localModel, defaults.cloudModel],
          });
        }
        const seen = new Set();
        const chain = [
          profile.localModel,
          profile.cloudModel,
          ...(profile.fallbackChain || []),
        ].filter((m) => {
          if (seen.has(m)) return false;
          seen.add(m);
          return true;
        });
        return json(res, {
          appId,
          model: localReady ? profile.localModel : profile.cloudModel,
          source: localReady ? 'local' : 'cloud',
          chain,
        });
      }

      // GET /api/model-registry/domains
      if (sub === '/domains' || sub === '/domains/') {
        const domainMap = {};
        for (const app of Object.values(apps)) {
          for (const d of app.domains || []) {
            if (!domainMap[d]) domainMap[d] = [];
            domainMap[d].push(app.appId);
          }
        }
        return json(res, { domains: domainMap });
      }

      // GET /api/model-registry — overview
      return json(res, {
        version: registry.version,
        totalApps: Object.keys(apps).length,
        defaults,
        appIds: Object.keys(apps),
      });
    } catch (err) {
      log.error('[model-registry] Error:', err.message);
      return json(res, { error: 'Model registry unavailable' }, 500);
    }
  }

  // ── Platform status (aggregated health — full service list) ──
  if (url.pathname === '/api/platform-status' && req.method === 'GET') {
    try {
      const healthUrl = serviceUrl('shre-health');

      // Try shre-health /v1/services first (full list with latency/uptime)
      let servicesData = null;
      try {
        const svcRes = await fetch(`${healthUrl}/v1/services`, {
          signal: AbortSignal.timeout(8000),
        });
        if (svcRes.ok) servicesData = await svcRes.json();
      } catch {
        /* try fallback */
      }

      if (servicesData && servicesData.services) {
        const svcList = servicesData.services.map((s) => ({
          name: s.name,
          port: s.port,
          type: s.type || 'service',
          healthy: s.status === 'ok',
          status: s.status || 'unknown',
          latency_ms: s.latency_ms ?? null,
          uptime_pct: s.uptime_pct ?? null,
        }));
        // Sort: unhealthy first, then by name
        svcList.sort(
          (a, b) => (a.healthy ? 1 : 0) - (b.healthy ? 1 : 0) || a.name.localeCompare(b.name),
        );
        const healthy = svcList.filter((s) => s.healthy).length;
        return json(res, {
          services: svcList,
          summary: `${healthy}/${svcList.length} services healthy`,
        });
      }

      // Fallback: try /v1/status
      try {
        const statusRes = await fetch(`${healthUrl}/v1/status`, {
          signal: AbortSignal.timeout(5000),
        });
        if (statusRes.ok) {
          const data = await statusRes.json();
          return json(res, data);
        }
      } catch {
        /* try final fallback */
      }

      // Final fallback: read ports.json and probe top services
      const { readFileSync } = await import('node:fs');
      const portsPath = join(import.meta.dirname || process.cwd(), '..', 'ports.json');
      let ports = {};
      try {
        ports = JSON.parse(readFileSync(portsPath, 'utf-8'));
      } catch {
        /* no ports.json */
      }
      const svcNames = Object.keys(ports)
        .filter((k) => ports[k]?.port && ports[k]?.health_check !== false)
        .slice(0, 25);
      const results = await Promise.allSettled(
        svcNames.map(async (svc) => {
          const start = Date.now();
          try {
            const svcUrl = serviceUrl(svc);
            const r = await fetch(`${svcUrl}/health`, { signal: AbortSignal.timeout(3000) });
            return {
              name: svc,
              port: ports[svc].port,
              healthy: r.ok,
              status: r.ok ? 'ok' : 'down',
              latency_ms: Date.now() - start,
              uptime_pct: null,
            };
          } catch {
            return {
              name: svc,
              port: ports[svc].port,
              healthy: false,
              status: 'unreachable',
              latency_ms: null,
              uptime_pct: null,
            };
          }
        }),
      );
      const svcList = results.map((r) =>
        r.status === 'fulfilled' ? r.value : { name: 'unknown', healthy: false, status: 'error' },
      );
      svcList.sort(
        (a, b) => (a.healthy ? 1 : 0) - (b.healthy ? 1 : 0) || a.name.localeCompare(b.name),
      );
      const healthy = svcList.filter((s) => s.healthy).length;
      json(res, { services: svcList, summary: `${healthy}/${svcList.length} services healthy` });
    } catch (err) {
      log.warn('Platform status failed:', err.message);
      json(res, { services: [], summary: 'Health check failed' }, 502);
    }
    return;
  }

  // ── Service restart proxy (shre-health) ──
  const restartMatch = url.pathname.match(/^\/api\/services\/([a-zA-Z0-9_-]+)\/restart$/);
  if (restartMatch && req.method === 'POST') {
    try {
      const svcName = restartMatch[1];
      const healthUrl = serviceUrl('shre-health');
      const upstream = await fetch(`${healthUrl}/v1/services/${svcName}/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000), // restart can take up to 8s (unload + load + 3s health check)
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      log.warn('Service restart proxy failed:', err.message);
      json(res, { ok: false, error: 'shre-health unreachable' }, 502);
    }
    return;
  }

  // ── User preferences (theme sync across apps) ──
  if (url.pathname === '/api/user/preferences') {
    const prefsPath = join(homedir(), '.shre', 'user-preferences.json');
    if (req.method === 'GET') {
      try {
        const raw = await readFile(prefsPath, 'utf-8');
        return json(res, JSON.parse(raw));
      } catch {
        return json(res, {});
      }
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const incoming = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          // Merge with existing preferences
          let existing = {};
          try {
            existing = JSON.parse(await readFile(prefsPath, 'utf-8'));
          } catch {
            /* new file */
          }
          const merged = {
            ...existing,
            ...incoming,
            theme: { ...(existing.theme || {}), ...(incoming.theme || {}) },
          };
          const dir = join(homedir(), '.shre');
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          await writeFile(prefsPath, JSON.stringify(merged, null, 2));
          return json(res, merged);
        } catch (err) {
          return json(res, { error: 'Invalid JSON: ' + err.message }, 400);
        }
      });
      return;
    }
    return json(res, { error: 'Method not allowed' }, 405);
  }

  // ── White-label branding proxy (public, unauthenticated) ──
  if (url.pathname === '/api/branding/public' && req.method === 'GET') {
    const domain = url.searchParams.get('domain') || 'localhost';
    try {
      const brandRes = await fetch(
        `${serviceUrl('shre-brand')}/v1/branding/public/${encodeURIComponent(domain)}`,
        {
          signal: AbortSignal.timeout(2000),
        },
      );
      if (brandRes.ok) {
        const data = await brandRes.json();
        return json(res, data);
      }
    } catch {
      /* shre-brand not running — return empty defaults */
    }
    return json(res, { brandName: 'Shre', theme: null });
  }

  // ── Remaining inline routes below ─────────────────────────────────

  // ── Whisper transcription endpoint — accepts audio, returns text (via shre-router) ──
  if (url.pathname === '/api/transcribe' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const boundary = (req.headers['content-type'] || '').match(/boundary=([^\s;]+)/)?.[1];
      if (!boundary) return json(res, { error: 'Missing multipart boundary' }, 400);
      const sttStart = Date.now();

      // Fallback chain: local faster-whisper → shre-voice → shre-router (OpenAI) → browser SpeechRecognition
      const localVoiceUrl = configuredLocalVoiceUrl();
      const sttEndpoints = [
        ...(localVoiceUrl ? [`${localVoiceUrl}/v1/audio/transcriptions`] : []),
        `${voiceServiceUrl()}/v1/audio/transcriptions`, // shre-voice (ElevenLabs/OpenAI)
        `${serviceUrl('shre-router')}/v1/audio/transcriptions`, // shre-router (OpenAI)
      ];

      for (let i = 0; i < sttEndpoints.length; i++) {
        const endpoint = sttEndpoints[i];
        try {
          const sttRes = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': req.headers['content-type'], 'X-Source': 'shre-chat' },
            body,
            signal: AbortSignal.timeout(15_000),
          });

          if (sttRes.status === 429 || sttRes.status >= 500) {
            // Rate limited or server error — try next endpoint
            const errBody = await sttRes.text().catch(() => '');
            log.warn(`[transcribe] ${sttRes.status} from ${endpoint}, trying fallback`, {
              status: sttRes.status,
              detail: errBody.slice(0, 100),
            });
            continue;
          }

          const oaBody = await sttRes.text();
          try {
            const result = JSON.parse(oaBody);
            if (sttRes.status >= 400) {
              recordVoiceFailure('stt_error', {
                detail: `HTTP ${sttRes.status}: ${(result.error?.message || 'Whisper error').slice(0, 200)}`,
              });
              return json(res, { error: result.error?.message || 'Whisper error' }, sttRes.status);
            }
            if (!result.text || result.text.trim().length === 0) {
              const latency = Date.now() - sttStart;
              if (latency > 12000) {
                recordVoiceFailure('stt_timeout', {
                  detail: `Whisper returned empty after ${latency}ms`,
                });
              }
            }
            return json(res, { text: result.text || '' });
          } catch {
            recordVoiceFailure('stt_error', {
              detail: 'Invalid Whisper response (JSON parse failed)',
            });
            return json(res, { error: 'Invalid Whisper response' }, 502);
          }
        } catch (err) {
          const isTimeout = err.name === 'AbortError' || err.name === 'TimeoutError';
          if (i < sttEndpoints.length - 1) {
            log.warn(
              `[transcribe] ${isTimeout ? 'timeout' : 'error'} from ${endpoint}, trying fallback`,
              { error: err.message },
            );
            continue;
          }
          recordVoiceFailure(isTimeout ? 'stt_timeout' : 'stt_error', { detail: err.message });
        }
      }

      // All server-side STT failed — signal client to use browser SpeechRecognition
      log.warn('[transcribe] All STT endpoints failed, signaling browser fallback');
      recordVoiceFailure('stt_all_failed', {
        detail: 'All STT endpoints exhausted, browser fallback',
      });
      return json(res, {
        text: '',
        fallback: 'browser',
        message: 'Server transcription unavailable — using browser speech recognition',
      });
    });
    return;
  }

  // ── TTS endpoint — fallback chain: local piper → shre-voice → shre-router (OpenAI) ──
  if (url.pathname === '/api/tts' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (!body.input) return json(res, { error: 'Missing input text' }, 400);

        const ttsPayload = JSON.stringify({
          input: body.input,
          voice: body.voice || 'nova',
          model: body.model || 'tts-1-hd',
          speed: body.speed || 1.05,
          provider: body.provider || 'auto',
        });

        // Fallback chain: local → shre-voice → shre-router
        const localVoiceUrl = configuredLocalVoiceUrl();
        const ttsEndpoints = [
          ...(localVoiceUrl ? [`${localVoiceUrl}/v1/audio/speech`] : []),
          `${voiceServiceUrl()}/v1/audio/speech`, // shre-voice
          `${serviceUrl('shre-router')}/v1/audio/speech`, // shre-router (OpenAI)
        ];

        for (let i = 0; i < ttsEndpoints.length; i++) {
          try {
            const ttsRes = await fetch(ttsEndpoints[i], {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: ttsPayload,
              signal: AbortSignal.timeout(30000),
            });

            if (ttsRes.status === 429 || ttsRes.status >= 500) {
              log.warn(`[tts] ${ttsRes.status} from ${ttsEndpoints[i]}, trying fallback`);
              continue;
            }

            if (!ttsRes.ok) {
              if (i < ttsEndpoints.length - 1) continue;
              const errBody = await ttsRes.text();
              recordVoiceFailure('tts_error', {
                detail: `HTTP ${ttsRes.status}: ${errBody.slice(0, 200)}`,
              });
              return json(res, { error: `TTS failed: ${errBody}` }, ttsRes.status);
            }

            const audioBuffer = await ttsRes.arrayBuffer();
            const provider =
              ttsRes.headers.get('X-TTS-Provider') || (i === 0 ? 'piper-local' : 'cloud');
            res.writeHead(200, {
              'Content-Type': ttsRes.headers.get('Content-Type') || 'audio/mpeg',
              'Content-Length': audioBuffer.byteLength,
              'X-TTS-Provider': provider,
            });
            return res.end(Buffer.from(audioBuffer));
          } catch (err) {
            if (i < ttsEndpoints.length - 1) {
              log.warn(`[tts] ${err.message} from ${ttsEndpoints[i]}, trying fallback`);
              continue;
            }
            recordVoiceFailure('tts_error', {
              detail: err.message,
              critical: err.name === 'AbortError',
            });
            return json(res, { error: 'TTS request failed: ' + err.message }, 502);
          }
        }

        return json(res, { error: 'All TTS providers failed' }, 502);
      } catch (err) {
        recordVoiceFailure('tts_error', { detail: err.message });
        return json(res, { error: 'TTS request failed: ' + err.message }, 502);
      }
    });
    return;
  }

  // ── Streaming TTS — chunked audio for low-latency playback ──
  if (url.pathname === '/api/tts/stream' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const parsed = JSON.parse(body);
      if (!parsed.input) return json(res, { error: 'Missing input text' }, 400);

      const routerRes = await fetch(`${serviceUrl('shre-router')}/v1/audio/speech/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: parsed.input,
          voice: parsed.voice || 'nova',
          model: parsed.model || 'tts-1-hd',
          speed: parsed.speed || 1.05,
          provider: parsed.provider || 'auto',
        }),
        signal: AbortSignal.timeout(30000),
      });

      if (!routerRes.ok) {
        const errBody = await routerRes.text();
        recordVoiceFailure('tts_stream_error', {
          detail: `HTTP ${routerRes.status}: ${errBody.slice(0, 200)}`,
        });
        return json(res, { error: `TTS stream failed: ${errBody}` }, routerRes.status);
      }

      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Transfer-Encoding': 'chunked',
        'X-TTS-Provider': routerRes.headers.get('X-TTS-Provider') || 'unknown',
        'Cache-Control': 'no-cache',
      });

      // Pipe the streaming response body to the client
      const nodeStream = Readable.fromWeb(routerRes.body);
      nodeStream.pipe(res);
      nodeStream.on('error', (err) => {
        recordVoiceFailure('tts_stream_error', { detail: `Stream interrupted: ${err.message}` });
        try {
          res.end();
        } catch {}
      });
    } catch (err) {
      recordVoiceFailure('tts_stream_error', { detail: err.message });
      if (!res.headersSent) return json(res, { error: 'TTS stream failed: ' + err.message }, 502);
      try {
        res.end();
      } catch {}
    }
    return;
  }

  // ── Run endpoint — execute shell commands directly on the host ──
  // SECURITY: localhost-only — blocks access via Cloudflare tunnel / external networks
  if (url.pathname === '/api/run' && req.method === 'POST') {
    const clientIp = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (clientIp !== '127.0.0.1' && clientIp !== '::1') {
      log.warn('run_command blocked — non-local access', { ip: clientIp });
      return json(res, { error: 'Forbidden' }, 403);
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const command = body.command?.trim();
        if (!command) return json(res, { error: 'Missing command' }, 400);
        if (command.length > 4096) return json(res, { error: 'Command too long' }, 400);

        // Block destructive patterns (rm -rf /, shutdown, etc.)
        const blocked =
          /\brm\s+-rf\s+\/\s*$|\bshutdown\b|\breboot\b|\bmkfs\b|\bdd\s+if=.*of=\/dev/i;
        if (blocked.test(command)) {
          return json(res, { error: 'Blocked: potentially destructive command' }, 403);
        }

        log.info('run_command', { command: command.slice(0, 200) });

        const proc = spawn('bash', ['-lc', command], {
          cwd: homedir(),
          timeout: 30000,
          maxBuffer: 1024 * 512,
          env: { ...process.env, HOME: homedir(), PATH: process.env.PATH },
        });

        let stdout = '',
          stderr = '';
        proc.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        proc.stderr.on('data', (d) => {
          stderr += d.toString();
        });

        proc.on('close', (code) => {
          json(res, {
            exitCode: code,
            stdout: stdout.slice(0, 50000),
            stderr: stderr.slice(0, 10000),
            truncated: stdout.length > 50000 || stderr.length > 10000,
          });
        });

        proc.on('error', (err) => {
          json(res, { error: 'Command execution failed', exitCode: -1 }, 500);
        });
      } catch (err) {
        return json(res, { error: 'Invalid request body' }, 400);
      }
    });
    return;
  }

  // ── Gateway token endpoint — client fetches token at runtime ──
  // SECURITY: localhost-only — gateway token must never leak externally
  if (url.pathname === '/api/gateway-token' && req.method === 'GET') {
    const clientIp = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (clientIp !== '127.0.0.1' && clientIp !== '::1') {
      log.warn('gateway-token blocked — non-local access', { ip: clientIp });
      return json(res, { error: 'Forbidden' }, 403);
    }
    return json(res, { token: GATEWAY_TOKEN });
  }

  // ── Client Info API ─────────────────────────────────────────────

  // GET /api/client-info — returns client IP, geo hints, and accepts system info POST
  if (url.pathname === '/api/client-info' && req.method === 'GET') {
    const ip =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.headers['x-real-ip'] ||
      req.socket.remoteAddress ||
      'unknown';
    // Clean IPv6-mapped IPv4
    const cleanIp = ip.replace(/^::ffff:/, '');
    return json(res, {
      ip: cleanIp,
      timestamp: new Date().toISOString(),
      headers: {
        userAgent: req.headers['user-agent'] || '',
        acceptLanguage: req.headers['accept-language'] || '',
        referer: req.headers['referer'] || '',
      },
    });
  }

  // POST /api/client-info — frontend sends full system info, we enrich with IP
  if (url.pathname === '/api/client-info' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const clientInfo = JSON.parse(body);
      const ip =
        req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
        req.headers['x-real-ip'] ||
        req.socket.remoteAddress ||
        'unknown';
      const cleanIp = ip.replace(/^::ffff:/, '');

      const enriched = {
        ip: cleanIp,
        timestamp: new Date().toISOString(),
        ...clientInfo,
      };

      // Store latest client info in memory for agents to query
      global.__clientInfo = enriched;
      log.info('[client-info]', JSON.stringify(enriched));
      return json(res, { ok: true, info: enriched });
    } catch {
      return json(res, { error: 'Invalid JSON' }, 400);
    }
  }

  // GET /api/client-context — agents can query latest client info
  if (url.pathname === '/api/client-context' && req.method === 'GET') {
    return json(res, global.__clientInfo || { error: 'No client info yet' });
  }

  // ── Browser Approval Proxy (shre-browser:5476) ────────────────────
  if (url.pathname === '/api/browser/approvals/resolve' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const parsed = JSON.parse(body);
      const approvalId = parsed.approvalId;
      if (!approvalId) return json(res, { error: 'approvalId required' }, 400);
      const upstream = await fetch(
        `http://127.0.0.1:5476/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: parsed.status,
            resolvedBy: parsed.resolvedBy || 'user',
            comment: parsed.comment,
          }),
        },
      );
      const data = await upstream.json();
      return json(res, data, upstream.status);
    } catch (err) {
      return json(res, { error: 'Browser service unavailable' }, 502);
    }
  }

  if (url.pathname === '/api/browser/approvals' && req.method === 'GET') {
    try {
      const upstream = await fetch('http://127.0.0.1:5476/v1/approvals');
      const data = await upstream.json();
      return json(res, data);
    } catch (err) {
      return json(res, { error: 'Browser service unavailable', approvals: [] }, 502);
    }
  }

  // ── Share API — create and retrieve conversation snapshots ───────

  // POST /api/share — create a shareable snapshot
  if (url.pathname === '/api/share' && req.method === 'POST') {
    const clientIp =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const rl = rateLimit(clientIp, 'share', 10, 60_000);
    if (!rl.allowed) {
      return json(res, { error: 'Rate limit exceeded', retryAfter: rl.retryAfter }, 429);
    }
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { title, messages, model, expiresInMinutes } = JSON.parse(body);
      if (!messages || !Array.isArray(messages)) {
        return json(res, { error: 'messages array required' }, 400);
      }
      // LRU eviction — delete oldest when over limit
      if (shareStore.size >= SHARE_MAX) {
        const oldestKey = shareStore.keys().next().value;
        shareStore.delete(oldestKey);
      }
      const id = shareId();
      const ttlMinutes = Math.max(5, Math.min(Number(expiresInMinutes) || 1440, 60 * 24 * 30));
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
      shareStore.set(id, {
        title: title || 'Shared chat',
        messages,
        model: model || null,
        createdAt,
        expiresAt,
        revoked: false,
      });
      const shareUrl = `${SCHEME}://localhost:${PORT}/shared/${id}`;
      return json(res, { id, url: shareUrl, expiresAt, ttlMinutes });
    } catch {
      return json(res, { error: 'Invalid JSON' }, 400);
    }
    return;
  }

  // GET /api/share/:id — retrieve a snapshot
  const shareMatch = url.pathname.match(/^\/api\/share\/([a-z0-9]{8})$/);
  if (shareMatch && req.method === 'GET') {
    const id = shareMatch[1];
    const snapshot = shareStore.get(id);
    if (!snapshot) return json(res, { error: 'Share not found' }, 404);
    if (snapshot.revoked) return json(res, { error: 'Share revoked' }, 410);
    if (snapshot.expiresAt && new Date(snapshot.expiresAt).getTime() < Date.now()) {
      return json(res, { error: 'Share expired' }, 410);
    }
    // Move to end for LRU freshness
    shareStore.delete(id);
    shareStore.set(id, snapshot);
    return json(res, snapshot);
  }

  // DELETE /api/share/:id — revoke a snapshot
  if (shareMatch && req.method === 'DELETE') {
    const id = shareMatch[1];
    const snapshot = shareStore.get(id);
    if (!snapshot) return json(res, { error: 'Share not found' }, 404);
    snapshot.revoked = true;
    shareStore.set(id, snapshot);
    return json(res, { ok: true, id, revoked: true });
  }

  // GET /demo — serve SPA with demo mode enabled (no auth required)
  if (url.pathname === '/demo') {
    try {
      let content = readFileSync(join(DIST, 'index.html'), 'utf-8');
      // Inject demo flag into HTML so the React app detects it
      content = content.replace(
        '</head>',
        `<script>window.__SHRE_DEMO_MODE__=true;</script></head>`,
      );
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(content);
      return;
    } catch {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  }

  // GET /shared/:id — serve SPA so frontend handles rendering
  if (url.pathname.match(/^\/shared\/[a-z0-9]{8}$/)) {
    try {
      const content = readFileSync(join(DIST, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(content);
      return;
    } catch {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  }

  // ── Session API endpoints ────────────────────────────────────────

  // GET /api/agents — list all agents
  if (url.pathname === '/api/agents' && req.method === 'GET') {
    const agentsDir = join(GATEWAY_HOME, 'agents');
    if (!existsSync(agentsDir)) return json(res, []);
    const agents = readdirSync(agentsDir).filter((d) => {
      const p = join(agentsDir, d);
      return statSync(p).isDirectory();
    });
    return json(res, agents);
  }

  // GET /api/sessions/:agentId — list sessions for an agent
  const sessionsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (sessionsMatch && req.method === 'GET') {
    const agentId = decodeURIComponent(sessionsMatch[1]);
    // SECURITY (pentest 2026-06-11 #15): reject path-traversal in agentId.
    if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) return json(res, { error: 'invalid agentId' }, 400);
    const index = readSessionIndex(agentId);
    const sessions = Object.entries(index).map(([key, val]) => ({
      key,
      sessionId: val.sessionId,
      updatedAt: val.updatedAt,
      sessionFile: val.sessionFile,
    }));
    return json(res, sessions);
  }

  // GET /api/sessions/:agentId/:sessionKey?since=<timestamp>&limit=N&offset=M — get messages
  // limit: max messages to return (default: all). offset: skip first N messages.
  // When limit is set, returns from the END of the conversation (most recent).
  const messagesMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
  if (messagesMatch && req.method === 'GET') {
    const agentId = decodeURIComponent(messagesMatch[1]);
    const sessionKey = decodeURIComponent(messagesMatch[2]);
    const since = Number(url.searchParams.get('since') || '0');
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 0;
    const offset = Number(url.searchParams.get('offset') || '0');

    const index = readSessionIndex(agentId);
    const fullKey = `agent:${agentId}:${sessionKey}`;
    const entry = index[fullKey];

    if (!entry) return json(res, { messages: [], events: [], error: 'Session not found' }, 404);

    const sessionFile = join(getSessionsDir(agentId), `${entry.sessionId}.jsonl`);
    if (!existsSync(sessionFile)) return json(res, { messages: [], events: [] });

    try {
      const content = await readFile(sessionFile, 'utf8');
      const { messages, events } = parseJsonlMessages(content, since);
      const totalMessages = messages.length;

      // Apply pagination: return most recent messages when limit is set
      let paginated = messages;
      if (limit > 0) {
        // offset counts from the end (0 = most recent page)
        const end = totalMessages - offset;
        const start = Math.max(0, end - limit);
        paginated = messages.slice(start, Math.max(0, end));
      }

      return json(res, {
        messages: paginated,
        events,
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt,
        totalEvents: events.length,
        totalMessages,
        hasMore: limit > 0 && totalMessages - offset - limit > 0,
      });
    } catch (err) {
      log.error('[activity] Query failed', { error: err.message });
      return json(res, { error: 'Internal server error' }, 500);
    }
  }

  // POST /api/sessions/:agentId/:sessionKey/compact — compact old messages
  // Moves messages older than `keepDays` (default 1) into an archive file,
  // leaving a summary placeholder + the recent messages in the active JSONL.
  const compactMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/compact$/);
  if (compactMatch && req.method === 'POST') {
    const agentId = decodeURIComponent(compactMatch[1]);
    const sessionKey = decodeURIComponent(compactMatch[2]);

    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    const opts = body ? JSON.parse(body) : {};
    const keepDays = opts.keepDays ?? 1;
    const cutoff = Date.now() - keepDays * 86400000;

    const index = readSessionIndex(agentId);
    const fullKey = `agent:${agentId}:${sessionKey}`;
    const entry = index[fullKey];
    if (!entry) return json(res, { error: 'Session not found' }, 404);

    const sessionFile = join(getSessionsDir(agentId), `${entry.sessionId}.jsonl`);
    if (!existsSync(sessionFile)) return json(res, { error: 'Session file missing' }, 404);

    try {
      const content = await readFile(sessionFile, 'utf8');
      const lines = content.split('\n').filter((l) => l.trim());
      const recentLines = [];
      const archivedLines = [];

      for (const line of lines) {
        try {
          const evt = JSON.parse(line);
          const ts = evt.timestamp ? new Date(evt.timestamp).getTime() : Date.now();
          if (ts < cutoff) {
            archivedLines.push(line);
          } else {
            recentLines.push(line);
          }
        } catch {
          recentLines.push(line); // keep unparseable lines
        }
      }

      if (archivedLines.length === 0) {
        return json(res, { compacted: 0, remaining: recentLines.length, archived: 0 });
      }

      // Write archived lines to a separate archive file
      const archiveFile = join(getSessionsDir(agentId), `${entry.sessionId}.archive.jsonl`);
      const existingArchive = existsSync(archiveFile) ? await readFile(archiveFile, 'utf8') : '';
      await writeFile(archiveFile, existingArchive + archivedLines.join('\n') + '\n');

      // Add a summary placeholder as the first line of the compacted file
      const summaryEvt = {
        type: 'message',
        id: `compact-${Date.now()}`,
        timestamp: new Date(cutoff).toISOString(),
        message: {
          role: 'system',
          content: `[${archivedLines.length} older messages archived — ${new Date(cutoff).toLocaleDateString()}]`,
        },
      };
      const compactedContent = JSON.stringify(summaryEvt) + '\n' + recentLines.join('\n') + '\n';
      await writeFile(sessionFile, compactedContent);

      log.info(
        `[compact] ${agentId}/${sessionKey}: archived ${archivedLines.length}, kept ${recentLines.length}`,
      );
      return json(res, {
        compacted: archivedLines.length,
        remaining: recentLines.length,
        archived: archivedLines.length,
        archiveFile: `${entry.sessionId}.archive.jsonl`,
      });
    } catch (err) {
      log.error('[archive] Archive operation failed', { error: err.message });
      return json(res, { error: 'Internal server error' }, 500);
    }
  }

  // /api/sessions/search is an alias used by GlobalSearchModal
  if (url.pathname === '/api/sessions/search') url.pathname = '/api/search';

  // GET /api/search?q=<query> — cross-session full-text search
  if (url.pathname === '/api/search' && req.method === 'GET') {
    const query = (url.searchParams.get('q') || '').trim().toLowerCase();
    if (query.length < 2) return json(res, { results: [] });

    const agentsDir = join(GATEWAY_HOME, 'agents');
    if (!existsSync(agentsDir)) return json(res, { results: [] });

    const results = [];
    const agents = readdirSync(agentsDir).filter((d) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(d)) return false;
      try {
        return statSync(join(agentsDir, d)).isDirectory();
      } catch {
        return false;
      }
    });

    for (const agentId of agents) {
      const index = readSessionIndex(agentId);
      for (const [key, val] of Object.entries(index)) {
        if (!/^[a-f0-9-]+$/i.test(val.sessionId)) continue;
        const sessionFile = join(getSessionsDir(agentId), `${val.sessionId}.jsonl`);
        if (!existsSync(sessionFile)) continue;
        try {
          const content = readFileSync(sessionFile, 'utf8');
          const lower = content.toLowerCase();
          if (!lower.includes(query)) continue;
          // Count matches and extract preview
          let matches = 0;
          let preview = '';
          for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            try {
              const evt = JSON.parse(line);
              // Content can be a string or array of {type, text} blocks
              const raw = evt.message?.content || evt.content || '';
              const text = Array.isArray(raw)
                ? raw.map((b) => b.text || b.content || '').join(' ')
                : String(raw);
              if (text.toLowerCase().includes(query)) {
                matches++;
                if (!preview) {
                  const idx = text.toLowerCase().indexOf(query);
                  const start = Math.max(0, idx - 40);
                  const end = Math.min(text.length, idx + query.length + 60);
                  preview =
                    (start > 0 ? '...' : '') +
                    text.slice(start, end) +
                    (end < text.length ? '...' : '');
                }
              }
            } catch {
              /* skip line */
            }
          }
          if (matches > 0) {
            results.push({ agentId, sessionKey: key, sessionId: val.sessionId, matches, preview });
          }
        } catch {
          /* skip file */
        }
      }
      if (results.length >= 50) break; // cap results
    }

    results.sort((a, b) => b.matches - a.matches);
    return json(res, { results: results.slice(0, 30) });
  }

  // GET /api/feed?since=<timestamp> — get events across ALL agents for feed
  if (url.pathname === '/api/feed' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || '0');
    const agentsDir = join(GATEWAY_HOME, 'agents');
    if (!existsSync(agentsDir)) return json(res, { entries: [] });

    const entries = [];
    const agents = readdirSync(agentsDir).filter((d) => statSync(join(agentsDir, d)).isDirectory());

    for (const agentId of agents) {
      const index = readSessionIndex(agentId);
      for (const [key, val] of Object.entries(index)) {
        // Only check recently updated sessions
        if (val.updatedAt && new Date(val.updatedAt).getTime() < since) continue;

        const sessionFile = join(getSessionsDir(agentId), `${val.sessionId}.jsonl`);
        if (!existsSync(sessionFile)) continue;

        // Skip files that haven't been modified since the since timestamp (mtime check)
        try {
          const fstat = statSync(sessionFile);
          if (since > 0 && fstat.mtimeMs < since) continue;
        } catch {
          continue;
        }

        try {
          const content = readFileSync(sessionFile, 'utf8');
          const { messages } = parseJsonlMessages(content, since);
          for (const msg of messages) {
            entries.push({
              agentId,
              sessionKey: key,
              ...msg,
            });
          }
        } catch {
          /* skip */
        }
      }
    }

    // Also fetch MIB007 comms messages for the unified feed
    try {
      if (!global.__mib007CompanyId) {
        const companiesResp = await new Promise((resolve, reject) => {
          const r = httpRequest(
            { hostname: MIB007_HOST, port: MIB007_PORT, path: '/api/companies', method: 'GET' },
            (resp) => {
              let d = '';
              resp.on('data', (c) => (d += c));
              resp.on('end', () => resolve({ status: resp.statusCode, body: d }));
            },
          );
          r.on('error', reject);
          r.end();
        });
        const companies = JSON.parse(companiesResp.body);
        if (companies.length > 0 && /^[a-f0-9-]{36}$/i.test(companies[0].id)) {
          global.__mib007CompanyId = companies[0].id;
        }
      }

      if (global.__mib007CompanyId) {
        const channelsResp = await new Promise((resolve, reject) => {
          const cid = global.__mib007CompanyId;
          const r = httpRequest(
            {
              hostname: MIB007_HOST,
              port: MIB007_PORT,
              path: `/api/workspaces/${cid}/comms/channels`,
              method: 'GET',
            },
            (resp) => {
              let d = '';
              resp.on('data', (c) => (d += c));
              resp.on('end', () => resolve({ status: resp.statusCode, body: d }));
            },
          );
          r.on('error', reject);
          r.setTimeout(3000, () => {
            r.destroy();
            reject(new Error('timeout'));
          });
          r.end();
        });

        const channels = JSON.parse(channelsResp.body);
        for (const ch of channels) {
          if (!ch.last_message_at || ch.last_message_at < since) continue;
          try {
            const msgsResp = await new Promise((resolve, reject) => {
              const cid = global.__mib007CompanyId;
              const qs = since > 0 ? `?after=${since}&limit=50` : '?limit=20';
              const r = httpRequest(
                {
                  hostname: MIB007_HOST,
                  port: MIB007_PORT,
                  path: `/api/workspaces/${cid}/comms/channels/${ch.id}/messages${qs}`,
                  method: 'GET',
                },
                (resp) => {
                  let d = '';
                  resp.on('data', (c) => (d += c));
                  resp.on('end', () => resolve({ status: resp.statusCode, body: d }));
                },
              );
              r.on('error', reject);
              r.setTimeout(3000, () => {
                r.destroy();
                reject(new Error('timeout'));
              });
              r.end();
            });
            const msgs = JSON.parse(msgsResp.body);
            for (const msg of msgs) {
              if (msg.created_at > since) {
                entries.push({
                  agentId: msg.type === 'ai' ? 'ellie' : null,
                  sessionKey: `comms:${ch.name}`,
                  role: msg.type === 'ai' ? 'assistant' : 'user',
                  content: msg.content,
                  timestamp: msg.created_at,
                  id: msg.id,
                  source: 'comms',
                  channelName: ch.name,
                  userName: msg.user_name,
                });
              }
            }
          } catch {
            /* skip channel */
          }
        }
      }
    } catch (err) {
      // MIB007 comms not reachable — continue with agent sessions only
      log.error('[feed] MIB007 comms fetch failed:', err.message);
    }

    // Sort by timestamp
    entries.sort((a, b) => a.timestamp - b.timestamp);
    return json(res, { entries, count: entries.length });
  }

  // ── Agent Feed proxy (shre-feed) — cached token, shared helper ────
  if (url.pathname.startsWith('/api/agent-feed') && req.method === 'GET') {
    const FEED_PORT = 5436;
    // Token cached at module scope (lazy init)
    if (_feedToken === undefined) {
      try {
        _feedToken = readFileSync(join(homedir(), '.shre', 'keys', 'shre-feed.key'), 'utf8').trim();
      } catch {
        _feedToken = process.env.SHRE_FEED_TOKEN || '';
      }
    }
    const feedHeaders = {};
    if (_feedToken) feedHeaders['Authorization'] = `Bearer ${_feedToken}`;

    const feedFetch = async (path, timeoutMs = 10_000) => {
      return fetch(`https://127.0.0.1:${FEED_PORT}${path}`, {
        headers: feedHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
    };

    // GET /api/agent-feed — paginated feed
    if (url.pathname === '/api/agent-feed') {
      const qs = url.search || '';
      try {
        const resp = await feedFetch(`/v1/feed${qs}`);
        if (!resp.ok) return json(res, { error: `shre-feed returned ${resp.status}` }, resp.status);
        return json(res, await resp.json());
      } catch (err) {
        log.error('[agent-feed] proxy failed:', err.message);
        return json(res, { error: 'Feed service unreachable', posts: [], total: 0 }, 503);
      }
    }

    // GET /api/agent-feed/agents — per-agent summary
    if (url.pathname === '/api/agent-feed/agents') {
      try {
        const resp = await feedFetch('/v1/feed/agents');
        return json(res, await resp.json());
      } catch {
        return json(res, { agents: [] }, 503);
      }
    }

    // GET /api/agent-feed/unread — unread count
    if (url.pathname === '/api/agent-feed/unread') {
      try {
        const resp = await feedFetch('/v1/feed/unread', 5_000);
        return json(res, await resp.json());
      } catch {
        return json(res, { count: 0 }, 503);
      }
    }
  }

  // ── Agent Trace — proxy fleet, trace, routing & pulse data for AgentTraceView ──
  if (url.pathname.startsWith('/api/agent-trace/') && req.method === 'GET') {
    const routerBase = serviceUrl('shre-router');
    const fleetBase = serviceUrl('shre-fleet');
    const to = (ms) => AbortSignal.timeout(ms);
    const authz = req.headers.authorization || req.headers.Authorization || '';
    const routerHeaders = authz ? { Authorization: authz } : undefined;

    // GET /api/agent-trace/status — fleet active assignments
    if (url.pathname === '/api/agent-trace/status') {
      try {
        const resp = await fetch(`${fleetBase}/v1/fleet/status`, { signal: to(5000) });
        if (!resp.ok) return json(res, { error: `fleet returned ${resp.status}` }, resp.status);
        return json(res, await resp.json());
      } catch (err) {
        log.error('[agent-trace] fleet status failed:', err.message);
        return json(
          res,
          { error: 'Fleet unreachable', active_assignments: [], queue_depth: 0 },
          503,
        );
      }
    }

    // GET /api/agent-trace/traces — recent traces from shre-router
    if (url.pathname === '/api/agent-trace/traces') {
      try {
        const resp = await fetch(`${routerBase}/v1/traces?limit=50`, {
          signal: to(5000),
          headers: routerHeaders,
        });
        if (resp.status === 401) return json(res, { traces: [] });
        if (!resp.ok) return json(res, { error: `router returned ${resp.status}` }, resp.status);
        return json(res, await resp.json());
      } catch (err) {
        log.error('[agent-trace] traces failed:', err.message);
        return json(res, { error: 'Router unreachable', traces: [] }, 503);
      }
    }

    // GET /api/agent-trace/routing — recent routing decisions
    if (url.pathname === '/api/agent-trace/routing') {
      try {
        const resp = await fetch(`${routerBase}/v1/routing-history`, {
          signal: to(5000),
          headers: routerHeaders,
        });
        if (resp.status === 401) return json(res, { decisions: [] });
        if (!resp.ok) return json(res, { error: `router returned ${resp.status}` }, resp.status);
        return json(res, await resp.json());
      } catch (err) {
        log.error('[agent-trace] routing failed:', err.message);
        return json(res, { error: 'Router unreachable', decisions: [] }, 503);
      }
    }

    // GET /api/agent-trace/metrics — per-agent metrics from shre-router
    if (url.pathname === '/api/agent-trace/metrics') {
      try {
        const resp = await fetch(`${routerBase}/v1/metrics/agents`, {
          signal: to(5000),
          headers: routerHeaders,
        });
        if (resp.status === 401) return json(res, { agents: {} });
        if (!resp.ok) return json(res, { error: `router returned ${resp.status}` }, resp.status);
        return json(res, await resp.json());
      } catch (err) {
        log.error('[agent-trace] metrics failed:', err.message);
        return json(res, { error: 'Router unreachable', agents: {} }, 503);
      }
    }

    // GET /api/agent-trace/pulse — SSE proxy to shre-router /v1/pulse
    if (url.pathname === '/api/agent-trace/pulse') {
      try {
        const upstream = await fetch(`${routerBase}/v1/pulse`, {
          signal: to(300_000), // 5min — long-lived SSE
          headers: {
            Accept: 'text/event-stream',
            ...(routerHeaders || {}),
          },
        });
        if (!upstream.ok) {
          return json(res, { error: `pulse returned ${upstream.status}` }, upstream.status);
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        // Pipe upstream SSE to client
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        const pump = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(decoder.decode(value, { stream: true }));
            }
          } catch {
            /* client disconnect or upstream close */
          }
          res.end();
        };
        pump();
        req.on('close', () => {
          try {
            reader.cancel();
          } catch {}
        });
        return;
      } catch (err) {
        log.error('[agent-trace] pulse SSE failed:', err.message);
        return json(res, { error: 'Pulse unreachable' }, 503);
      }
    }
  }

  // ── Claude CLI Tool Execution — proxy to shre-router /v1/execute/claude ──
  // This is the preferred path for tool-based Claude CLI execution from the chat UI.
  // It goes through shre-router's budget guards, permissions, and monitoring.

  if (url.pathname === '/api/claude-tool/execute' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { prompt, agentId, cwd, maxTurns, stream } = JSON.parse(body);
      if (!prompt) return json(res, { error: 'prompt required' }, 400);

      const routerUrl = serviceUrl('shre-router');
      const routerBody = {
        prompt,
        agentId: agentId || 'shre',
        cwd: cwd || null,
        maxTurns: maxTurns || undefined,
        stream: stream !== false,
      };

      if (stream === false) {
        // Non-streaming: proxy and return JSON
        const upstream = await fetch(`${routerUrl}/v1/execute/claude`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(routerBody),
          signal: AbortSignal.timeout(300000), // 5 min timeout for long tasks
        });
        const data = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(data);
        return;
      }

      // Streaming: forward SSE from shre-router
      const routerReqMod = (
        routerUrl.startsWith('https') ? await import('https') : await import('http')
      ).default;
      const routerReq = routerReqMod.request(
        `${routerUrl}/v1/execute/claude`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          rejectUnauthorized: false,
        },
        (routerRes) => {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });

          let fullText = '';
          routerRes.on('data', (chunk) => {
            const text = chunk.toString();
            res.write(text);

            // Parse SSE events to extract final response for learning
            for (const line of text.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              try {
                const evt = JSON.parse(line.slice(6));
                if (evt.type === 'delta' && evt.text) fullText += evt.text;
              } catch {
                /* not JSON */
              }
            }
          });

          routerRes.on('end', () => {
            res.end();
            // Log conversation for learning pipeline
            if (fullText.length > 50) {
              logConversationToCortex(
                agentId || 'shre',
                prompt,
                fullText,
                'claude-tool',
                'claude-cli',
              ).catch(() => {});
              emitConversationComplete(
                agentId || 'shre',
                prompt,
                fullText,
                'claude-tool',
                'claude-cli',
              ).catch(() => {});
            }
          });
        },
      );

      routerReq.on('error', (err) => {
        if (!res.headersSent) {
          json(res, { error: 'shre-router unreachable: ' + err.message }, 502);
        }
      });

      routerReq.end(JSON.stringify(routerBody));

      // Handle client disconnect
      req.on('close', () => {
        routerReq.destroy();
      });
    } catch (err) {
      if (!res.headersSent) json(res, { error: 'Invalid request: ' + err.message }, 400);
    }
    return;
  }

  // ── GET /api/claude-tool/status — active Claude CLI sessions ──
  if (url.pathname === '/api/claude-tool/status' && req.method === 'GET') {
    try {
      const routerUrl = serviceUrl('shre-router');
      const upstream = await fetch(`${routerUrl}/v1/execute/claude/status`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err) {
      json(res, { error: 'shre-router unreachable' }, 502);
    }
    return;
  }

  // ── CLI Mode: spawn `claude` CLI and stream response via SSE ────

  if (url.pathname === '/api/cli/chat' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req, 5 * 1024 * 1024);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const {
        message,
        continueConversation,
        agentId,
        autoMode,
        sessionType,
        sessionTitle,
        taskId,
        projectId,
        source,
        forceNewSession,
      } = JSON.parse(body);
      if (!message) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'message required' }));
        return;
      }

      // Concurrency guard — reject if too many CLI sessions active
      if (activeCLICount >= MAX_CLI_CONCURRENT) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many CLI sessions running. Please wait.' }));
        return;
      }
      activeCLICount++;
      let decremented = false;
      let spawnFailed = false; // Set by proc.on("error") to prevent close handler from ending response
      function releaseSlot() {
        if (!decremented) {
          decremented = true;
          activeCLICount--;
        }
      }

      const agent = agentId || 'main';

      // ── Session Ledger: get or create active session ──
      const sessionOpts = { type: sessionType || 'chat', title: sessionTitle, taskId, projectId };
      const ledgerSession = forceNewSession
        ? { ...createSession({ agentId: agent, ...sessionOpts }), resumed: false }
        : getOrCreateActiveSession(agent, sessionOpts);
      const ledgerSessionId = ledgerSession.sessionId;
      if (!ledgerSession.resumed) {
        log.info(
          `[cli-ledger] New session created: ${ledgerSessionId} (type=${sessionType || 'chat'})`,
        );
      }

      // Record user message in ledger
      const ledgerMsgId = appendUserMessage(ledgerSessionId, message, { source: source || 'text' });

      // Track tool events for this request
      const toolEvents = [];

      // Load conversation history — use ledger context if available, fallback to JSONL
      const ledgerContext = buildSessionContext(ledgerSessionId, 20);
      const history = loadCliHistory(agent, 20);
      let contextPrompt = message;
      if (ledgerContext && !continueConversation) {
        contextPrompt = `${ledgerContext}\n\n${message}`;
      } else if (history.length > 0 && !continueConversation) {
        // Fallback: Build conversation context from legacy JSONL sessions
        const historyBlock = history
          .map(
            (m) =>
              `[${m.role === 'user' ? 'User' : 'Assistant'}]: ${m.content.length > 2000 ? m.content.slice(0, 2000) + '...' : m.content}`,
          )
          .join('\n\n');
        contextPrompt = `<conversation_history>\n${historyBlock}\n</conversation_history>\n\n${message}`;
      }

      // Save user message to legacy session (backward compat)
      const userMsgId = appendMessageToSession(agent, 'user', message);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      // Build claude CLI args
      const args = ['-p', contextPrompt, '--output-format', 'stream-json', '--verbose'];
      if (continueConversation) {
        // When continuing, don't prepend history (claude CLI has its own --continue context)
        args[1] = message;
        args.push('--continue');
      }
      // Auto mode: skip all permission prompts — Claude executes autonomously
      if (autoMode) {
        args.push('--dangerously-skip-permissions');
        log.info('[cli] Auto mode: --dangerously-skip-permissions enabled');
      }

      const cliEnv = { ...process.env, NO_COLOR: '1' };
      delete cliEnv.CLAUDECODE;
      delete cliEnv.CLAUDE_CODE_SESSION;
      delete cliEnv.CLAUDE_CODE_CONVERSATION_ID;

      const proc = spawn('claude', args, {
        env: cliEnv,
        cwd:
          process.env.SHRE_DIR || join(process.env.HOME || '~', 'Documents', 'Projects', 'shreai'),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let buffer = '';
      let fullResponseText = ''; // Accumulate full response for session saving

      proc.stdout.on('data', (data) => {
        buffer += data.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line);
            // Claude CLI stream-json format:
            // { type: "system", subtype: "init", ... } — session info
            // { type: "assistant", message: { content: [...] }, error: "..." } — response or error
            // { type: "result", result: "...", total_cost_usd: N, duration_ms: N } — final
            if (evt.type === 'system') {
              const initData = { type: 'status', event: 'init', model: evt.model, ledgerSessionId };
              if (autoMode) initData.autoMode = true;
              res.write(`data: ${JSON.stringify(initData)}\n\n`);
            } else if (evt.type === 'assistant') {
              // Detect billing errors from Claude CLI — suppress and let close handler fallback
              const evtErrorStr = evt.error || '';
              const evtTextStr = Array.isArray(evt.message?.content)
                ? evt.message.content.map((b) => b.text || '').join(' ')
                : '';
              if (
                /billing_error|billing.error|payment.required/i.test(evtErrorStr) ||
                /credit.balance.is.too.low|balance.is.too.low/i.test(evtTextStr)
              ) {
                stderrText += `billing_error: ${evtErrorStr} ${evtTextStr}\n`;
                log.warn(
                  '[cli] Billing error intercepted in assistant event — suppressing, will fallback',
                  { error: evtErrorStr, text: evtTextStr.slice(0, 100) },
                );
                // Don't forward to client — close handler will trigger local fallback
                continue;
              }

              // Extract text from content blocks
              const content = evt.message?.content;
              if (Array.isArray(content)) {
                for (const block of content) {
                  if (block.type === 'text' && block.text) {
                    fullResponseText += block.text;
                    res.write(`data: ${JSON.stringify({ type: 'delta', text: block.text })}\n\n`);
                  } else if (block.type === 'tool_use') {
                    // Rich tool events: name, input preview, ID
                    const toolEvt = {
                      type: 'tool_start',
                      tool: block.name,
                      toolId: block.id,
                      input:
                        typeof block.input === 'string'
                          ? block.input.slice(0, 500)
                          : JSON.stringify(block.input || {}).slice(0, 500),
                    };
                    res.write(`data: ${JSON.stringify(toolEvt)}\n\n`);
                    // Record tool start in ledger
                    toolEvents.push({ name: block.name, input: toolEvt.input });
                  } else if (block.type === 'tool_result') {
                    const toolOutput =
                      typeof block.content === 'string'
                        ? block.content.slice(0, 2000)
                        : JSON.stringify(block.content || '').slice(0, 2000);
                    res.write(
                      `data: ${JSON.stringify({
                        type: 'tool_result',
                        toolId: block.tool_use_id,
                        output: toolOutput,
                        isError: block.is_error || false,
                      })}\n\n`,
                    );
                    // Record tool result in ledger
                    appendToolEvent(ledgerSessionId, 'tool_result', block.tool_use_id, toolOutput, {
                      isError: block.is_error || false,
                    });
                  }
                }
              }
              if (evt.error) {
                res.write(`data: ${JSON.stringify({ type: 'error', error: evt.error })}\n\n`);
              }
            } else if (evt.type === 'result') {
              // If billing error was detected, suppress the result event — close handler will fallback
              if (/billing_error|billing.error/i.test(stderrText)) {
                log.debug('[cli] Suppressing result event after billing error detection');
                continue;
              }
              // Use result text if we didn't accumulate from streaming
              if (!fullResponseText && evt.result) fullResponseText = evt.result;
              res.write(
                `data: ${JSON.stringify({ type: 'done', text: evt.result || '', cost: evt.total_cost_usd, duration: evt.duration_ms, model: evt.model, sessionId: evt.session_id, ledgerSessionId })}\n\n`,
              );
            } else if (evt.type === 'content_block_delta' && evt.delta?.text) {
              fullResponseText += evt.delta.text;
              res.write(`data: ${JSON.stringify({ type: 'delta', text: evt.delta.text })}\n\n`);
            } else {
              res.write(
                `data: ${JSON.stringify({ type: 'status', event: evt.type, subtype: evt.subtype })}\n\n`,
              );
            }
          } catch {
            // Non-JSON output — check for billing errors before forwarding as text
            if (
              /billing.error|credit.balance|balance.is.too.low|billing_error|payment.required/i.test(
                line,
              )
            ) {
              // Don't forward billing errors as delta text — they'll be handled in close handler fallback
              stderrText += line + '\n'; // Capture for billing detection in close handler
              log.warn('[cli] Billing error detected in stdout:', line.slice(0, 100));
            } else {
              res.write(`data: ${JSON.stringify({ type: 'delta', text: line })}\n\n`);
            }
          }
        }
      });

      let stderrText = '';
      proc.stderr.on('data', (data) => {
        const text = data.toString().trim();
        if (text) {
          stderrText += text + '\n';
          log.error('[cli]', text);
          res.write(`data: ${JSON.stringify({ type: 'status', event: 'stderr', text })}\n\n`);
        }
      });

      proc.on('close', (code) => {
        if (spawnFailed) return;
        (async () => {
          if (buffer.trim()) {
            try {
              const evt = JSON.parse(buffer);
              if (evt.type === 'result') {
                if (!fullResponseText && evt.result) fullResponseText = evt.result;
                res.write(
                  `data: ${JSON.stringify({ type: 'done', text: evt.result || '', cost: evt.cost_usd, duration: evt.duration_ms, model: evt.model })}\n\n`,
                );
              }
            } catch {
              /* ignore */
            }
          }

          // ── Billing/auth error fallback: retry through shre-router with local models ──
          // Billing errors may arrive via stderr OR as stdout text (claude CLI outputs
          // "Credit balance is too low" as plain text, which gets captured in fullResponseText)
          const billingPattern =
            /billing.error|payment.required|credit.balance|balance.is.too.low|quota.exceeded|billing_error/i;
          const isBillingError =
            code !== 0 &&
            (billingPattern.test(stderrText) ||
              (fullResponseText.length < 200 && billingPattern.test(fullResponseText)));
          if (isBillingError) {
            log.warn(
              '[cli] Claude CLI billing/auth error — falling back to shre-router local models',
              { code, stderr: stderrText.slice(0, 200), stdout: fullResponseText.slice(0, 200) },
            );
            // Clear the billing error text — it's not a real response
            fullResponseText = '';
            res.write(
              `data: ${JSON.stringify({ type: 'status', event: 'fallback', text: 'Billing error — routing to local model...' })}\n\n`,
            );

            try {
              const routerUrl = serviceUrl('shre-router');
              const fallbackRes = await fetch(`${routerUrl}/v1/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-channel': 'cli' },
                body: JSON.stringify({
                  messages: buildCliLocalFallbackMessages(message, agent),
                  model: 'ollama/llama3.2:3b',
                  agentId: agent,
                  stream: true,
                  fallbackToLocal: true,
                  fallbackModels: [],
                  tools: false,
                }),
                signal: AbortSignal.timeout(60_000),
              });

              if (fallbackRes.ok && fallbackRes.body) {
                const dec = new TextDecoder();
                let fbBuf = '';
                for await (const chunk of fallbackRes.body) {
                  fbBuf += dec.decode(chunk, { stream: true });
                  const fbLines = fbBuf.split('\n');
                  fbBuf = fbLines.pop() ?? '';
                  for (const fbLine of fbLines) {
                    const trimFb = fbLine.trim();
                    if (!trimFb || !trimFb.startsWith('data: ')) continue;
                    try {
                      const fbEvt = JSON.parse(trimFb.slice(6));
                      if (fbEvt.type === 'delta' && fbEvt.text) {
                        fullResponseText += fbEvt.text;
                        res.write(
                          `data: ${JSON.stringify({ type: 'delta', text: fbEvt.text })}\n\n`,
                        );
                      } else if (fbEvt.type === 'done' || fbEvt.type === 'route') {
                        res.write(`data: ${JSON.stringify(fbEvt)}\n\n`);
                      }
                    } catch {
                      /* skip malformed SSE */
                    }
                  }
                }
                if (fullResponseText) {
                  res.write(
                    `data: ${JSON.stringify({ type: 'done', text: fullResponseText, model: 'local-fallback' })}\n\n`,
                  );
                }
                log.info('[cli] Fallback to shre-router succeeded', {
                  responseLen: fullResponseText.length,
                });
              } else {
                const errText = await fallbackRes.text().catch(() => '');
                log.error('[cli] shre-router fallback also failed', {
                  status: fallbackRes.status,
                  body: errText.slice(0, 200),
                });
                res.write(
                  `data: ${JSON.stringify({ type: 'error', error: `Billing error and local fallback failed (${fallbackRes.status})` })}\n\n`,
                );
              }
            } catch (fbErr) {
              log.error('[cli] shre-router fallback error', { error: fbErr.message });
              res.write(
                `data: ${JSON.stringify({ type: 'error', error: `Billing error — local fallback unavailable: ${fbErr.message}` })}\n\n`,
              );
            }
          }

          // Save assistant response to agent's session + ledger
          if (fullResponseText) {
            appendMessageToSession(agent, 'assistant', fullResponseText, 'claude-cli', userMsgId);
            log.info(
              `[cli-session] Saved conversation to agent:${agent}:${CLI_SESSION_KEY} (${fullResponseText.length} chars)`,
            );

            // Record in session ledger with tool events and cost
            try {
              const resultCost = buffer.trim()
                ? (() => {
                    try {
                      const e = JSON.parse(buffer);
                      return e.total_cost_usd || 0;
                    } catch {
                      return 0;
                    }
                  })()
                : 0;
              const resultDuration = buffer.trim()
                ? (() => {
                    try {
                      const e = JSON.parse(buffer);
                      return e.duration_ms || 0;
                    } catch {
                      return 0;
                    }
                  })()
                : 0;
              const resultModel = buffer.trim()
                ? (() => {
                    try {
                      const e = JSON.parse(buffer);
                      return e.model || 'claude-cli';
                    } catch {
                      return 'claude-cli';
                    }
                  })()
                : 'claude-cli';
              appendCliResponse(ledgerSessionId, ledgerMsgId, fullResponseText, {
                model: resultModel,
                cost: resultCost,
                duration: resultDuration,
                tools: toolEvents,
              });
              log.info(
                `[cli-ledger] Response recorded in session ${ledgerSessionId} (${fullResponseText.length} chars, ${toolEvents.length} tools)`,
              );
            } catch (ledgerErr) {
              log.error('[cli-ledger] Failed to record response:', ledgerErr.message);
            }

            // Skill learning pipeline — extract skills from conversation (non-blocking)
            const conversationForSkills = `User: ${message}\n\nAssistant: ${fullResponseText}`;
            extractAndLogSkills(agent, conversationForSkills).catch(() => {});

            // Log conversation to CortexDB for learning pipeline
            const cliTenantId = authClaims?.activeWorkspaceId || 'default';
            logConversationToCortex(
              agent,
              message,
              fullResponseText,
              'cli',
              'claude-cli',
              cliTenantId,
            ).catch(() => {});

            // Emit task.complete → shre-scorer evaluates, feeds muscle memory + skills + training data
            emitConversationComplete(agent, message, fullResponseText, 'cli', 'claude-cli').catch(
              () => {},
            );

            // RAG conversation learner — extract insights into CortexDB vectors for semantic recall
            conversationLearner
              .learn(message, fullResponseText, cliTenantId, agent)
              .catch(() => {});

            // Feedback pipeline — report conversation to MIB + Shre + Ellie
            feedbackPipeline
              .reportKnowledgeLearned(
                'conversation',
                fullResponseText.slice(0, 200),
                `chat:${agent}`,
              )
              .catch(() => {});

            // Auto-detect plan in CLI output — notify frontend for handoff option
            try {
              const extractedPlan = extractStructuredPlan(fullResponseText);
              if (extractedPlan.length >= 2) {
                // CLI produced a plan with 2+ tasks — notify frontend
                res.write(
                  `data: ${JSON.stringify({
                    type: 'plan_detected',
                    tasks: extractedPlan.slice(0, 20),
                    taskCount: extractedPlan.length,
                    ledgerSessionId: ledgerSessionId,
                    message: `Plan detected with ${extractedPlan.length} tasks. Hand off to agents?`,
                  })}\n\n`,
                );
                log.info('[cli-handoff] Plan detected in CLI output', {
                  taskCount: extractedPlan.length,
                  ledgerSessionId,
                });
              }
            } catch {
              /* plan extraction is optional */
            }
          }

          releaseSlot();
          res.write(`data: ${JSON.stringify({ type: 'end', code })}\n\n`);
          res.end();
        })().catch((err) => {
          log.error('[cli] Async close handler error', { error: err.message });
          releaseSlot();
          try {
            res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`);
            res.end();
          } catch {
            /* already ended */
          }
        });
      });

      proc.on('error', (err) => {
        spawnFailed = true;
        (async () => {
          releaseSlot();
          log.error('[run] Process error — falling back to shre-router', { error: err.message });
          res.write(
            `data: ${JSON.stringify({ type: 'status', event: 'fallback', text: 'CLI unavailable — routing to local model...' })}\n\n`,
          );

          try {
            const routerUrl = serviceUrl('shre-router');
            const fallbackRes = await fetch(`${routerUrl}/v1/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-channel': 'cli' },
              body: JSON.stringify({
                messages: [{ role: 'user', content: message }],
                model: 'ollama/qwen3:8b',
                agentId: agent,
                stream: true,
              }),
              signal: AbortSignal.timeout(60_000),
            });

            if (fallbackRes.ok && fallbackRes.body) {
              const dec = new TextDecoder();
              let fbBuf = '';
              let fbText = '';
              for await (const chunk of fallbackRes.body) {
                fbBuf += dec.decode(chunk, { stream: true });
                const fbLines = fbBuf.split('\n');
                fbBuf = fbLines.pop() ?? '';
                for (const fbLine of fbLines) {
                  const trimFb = fbLine.trim();
                  if (!trimFb || !trimFb.startsWith('data: ')) continue;
                  try {
                    const fbEvt = JSON.parse(trimFb.slice(6));
                    if (fbEvt.type === 'delta' && fbEvt.text) {
                      fbText += fbEvt.text;
                      res.write(`data: ${JSON.stringify({ type: 'delta', text: fbEvt.text })}\n\n`);
                    } else if (fbEvt.type === 'done' || fbEvt.type === 'route') {
                      res.write(`data: ${JSON.stringify(fbEvt)}\n\n`);
                    }
                  } catch {
                    /* skip */
                  }
                }
              }
              if (fbText) {
                res.write(
                  `data: ${JSON.stringify({ type: 'done', text: fbText, model: 'local-fallback' })}\n\n`,
                );
              }
            } else {
              res.write(
                `data: ${JSON.stringify({ type: 'error', error: 'CLI unavailable and local fallback failed' })}\n\n`,
              );
            }
          } catch (fbErr) {
            res.write(
              `data: ${JSON.stringify({ type: 'error', error: `CLI unavailable — fallback error: ${fbErr.message}` })}\n\n`,
            );
          }
          res.write(`data: ${JSON.stringify({ type: 'end', code: 1 })}\n\n`);
          res.end();
        })().catch((fbFatal) => {
          log.error('[cli] Async error handler failed', { error: fbFatal.message });
          try {
            res.write(`data: ${JSON.stringify({ type: 'error', error: fbFatal.message })}\n\n`);
            res.end();
          } catch {
            /* already ended */
          }
        });
      });

      // Handle client disconnect
      req.on('close', () => {
        if (!proc.killed) proc.kill('SIGTERM');
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
    }
    return;
  }

  // ── Model Sync (writes to agent config, config-sync plugin picks it up) ──

  if (url.pathname === '/api/model' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { agentId, modelId } = JSON.parse(body);
      if (!agentId || !modelId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'agentId and modelId required' }));
        return;
      }
      const configPath = join(GATEWAY_HOME, 'openclaw.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const list = config?.agents?.list;
      if (!Array.isArray(list)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'agents.list not found in config' }));
        return;
      }
      const agent = list.find((a) => a.id === agentId);
      if (!agent) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `agent ${agentId} not found` }));
        return;
      }
      // Update the agent's primary model
      if (agent.model && typeof agent.model === 'object') {
        agent.model.primary = modelId;
      } else {
        agent.model = { primary: modelId };
      }
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      log.info(`[model-sync] ${agentId} → ${modelId}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, agentId, modelId }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
    return;
  }

  if (url.pathname === '/api/model' && req.method === 'GET') {
    try {
      const agentId = url.searchParams.get('agentId') || 'main';
      const configPath = join(GATEWAY_HOME, 'openclaw.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const agent = config?.agents?.list?.find((a) => a.id === agentId);
      const primary =
        agent?.model?.primary || agent?.model || config?.agents?.defaults?.model?.primary || null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agentId, model: primary }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  // ── Admin Integration + Model Settings (agent bindings, fallback model, API links) ──
  if (url.pathname === '/api/admin/integration-settings' && req.method === 'GET') {
    try {
      const configPath = join(GATEWAY_HOME, 'openclaw.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const claims = authClaims || null;
      const actor = claims?.username || claims?.sub || 'system';

      const apiLinks = [
        {
          id: 'openai',
          provider: 'openai',
          keyEnv: 'OPENAI_API_KEY',
          configured: Boolean(process.env.OPENAI_API_KEY),
          active: true,
        },
        {
          id: 'anthropic',
          provider: 'anthropic',
          keyEnv: 'ANTHROPIC_API_KEY',
          configured: Boolean(process.env.ANTHROPIC_API_KEY),
          active: true,
        },
        {
          id: 'google',
          provider: 'google',
          keyEnv: 'GOOGLE_API_KEY',
          configured: Boolean(process.env.GOOGLE_API_KEY),
          active: true,
        },
        {
          id: 'ollama',
          provider: 'ollama',
          keyEnv: 'OLLAMA_BASE_URL',
          configured: true,
          active: true,
        },
      ];

      const persisted = config?.adminIntegrationSettings || {};
      const persistedLinks = Array.isArray(persisted?.apiLinks) ? persisted.apiLinks : [];
      const linksById = new Map(persistedLinks.map((l) => [l.id, l]));
      const mergedLinks = apiLinks.map((l) => ({
        ...l,
        active: linksById.has(l.id) ? Boolean(linksById.get(l.id)?.active) : l.active,
      }));

      const list = Array.isArray(config?.agents?.list) ? config.agents.list : [];
      const byAgent =
        persisted?.byAgent && typeof persisted.byAgent === 'object' ? persisted.byAgent : {};
      const agents = list.map((a) => {
        const p = byAgent[a.id] || {};
        const primary =
          p?.primaryModel ||
          a?.model?.primary ||
          a?.model ||
          config?.agents?.defaults?.model?.primary ||
          'ollama/qwen3:8b';
        const fallback = p?.fallbackModel || a?.model?.fallback || 'ollama/qwen3:8b';
        const bindings = Array.isArray(p?.bindings) ? p.bindings : [];
        const apiLinkId =
          p?.apiLinkId ||
          (String(primary).startsWith('openai/')
            ? 'openai'
            : String(primary).startsWith('anthropic/')
              ? 'anthropic'
              : String(primary).startsWith('google/')
                ? 'google'
                : 'ollama');
        return {
          agentId: a.id,
          name: a.name || a.id,
          primaryModel: primary,
          fallbackModel: fallback,
          apiLinkId,
          active: p?.active !== false,
          bindings,
        };
      });

      return json(res, {
        ok: true,
        actor,
        updatedAt: persisted?.updatedAt || null,
        apiLinks: mergedLinks,
        agents,
      });
    } catch (err) {
      return json(res, { ok: false, error: String(err) }, 500);
    }
  }

  if (url.pathname === '/api/admin/integration-settings' && req.method === 'PUT') {
    const role = String(authClaims?.role || '').toLowerCase();
    const allowed = role.includes('admin') || role.includes('owner') || role.includes('super');
    if (!allowed) return json(res, { ok: false, error: 'Forbidden' }, 403);

    let body;
    try {
      body = JSON.parse(await collectBody(req));
    } catch {
      return json(res, { ok: false, error: 'Invalid JSON' }, 400);
    }
    const incomingAgents = Array.isArray(body?.agents) ? body.agents : [];
    const incomingLinks = Array.isArray(body?.apiLinks) ? body.apiLinks : [];

    try {
      const configPath = join(GATEWAY_HOME, 'openclaw.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const list = Array.isArray(config?.agents?.list) ? config.agents.list : [];
      const listIds = new Set(list.map((a) => a.id));

      const byAgent = {};
      for (const a of incomingAgents) {
        if (!a?.agentId || !listIds.has(a.agentId)) continue;
        byAgent[a.agentId] = {
          primaryModel: String(a.primaryModel || '').trim() || 'ollama/qwen3:8b',
          fallbackModel: String(a.fallbackModel || '').trim() || 'ollama/qwen3:8b',
          apiLinkId: String(a.apiLinkId || '').trim() || 'ollama',
          active: a.active !== false,
          bindings: Array.isArray(a.bindings)
            ? a.bindings
                .filter((b) => b && typeof b.id === 'string' && typeof b.type === 'string')
                .slice(0, 50)
                .map((b) => ({ id: b.id, type: b.type, active: b.active !== false }))
            : [],
        };
      }

      // Sync primary/fallback model back into openclaw agent list for live use
      for (const agent of list) {
        const p = byAgent[agent.id];
        if (!p) continue;
        if (!agent.model || typeof agent.model !== 'object') agent.model = {};
        agent.model.primary = p.primaryModel;
        agent.model.fallback = p.fallbackModel;
      }

      config.adminIntegrationSettings = {
        version: 1,
        updatedAt: Date.now(),
        updatedBy: authClaims?.username || authClaims?.sub || 'unknown',
        apiLinks: incomingLinks
          .filter((l) => l && typeof l.id === 'string')
          .map((l) => ({ id: l.id, active: l.active !== false })),
        byAgent,
      };
      writeFileSync(configPath, JSON.stringify(config, null, 2));
      return json(res, { ok: true, updatedAt: config.adminIntegrationSettings.updatedAt });
    } catch (err) {
      return json(res, { ok: false, error: String(err) }, 500);
    }
  }

  // ── i18n API — proxy to shre-i18n service + locale management ──────────
  const I18N_PORT = 5407;

  // GET /api/i18n/locale — get current user's locale preference
  if (url.pathname === '/api/i18n/locale' && req.method === 'GET') {
    const claims = verifyToken(req);
    if (!claims) return json(res, { effectiveLocale: 'en' });
    try {
      const i18nRes = await localHttpsPost(
        I18N_PORT,
        `/v1/user/${encodeURIComponent(claims.sub)}/locale`,
        '',
        {},
      );
      // localHttpsPost does POST but we need GET — use http.request instead
    } catch {}
    // Fallback — check localStorage-synced preference
    return json(res, { effectiveLocale: 'en', userId: claims.sub });
  }

  // PUT /api/i18n/locale — save user's locale preference
  if (url.pathname === '/api/i18n/locale' && req.method === 'PUT') {
    const claims = verifyToken(req);
    if (!claims) return json(res, { error: 'Unauthorized' }, 401);
    let body;
    try {
      body = JSON.parse(await collectBody(req));
    } catch {
      return json(res, { error: 'Invalid JSON' }, 400);
    }

    const { locale } = body;
    if (!locale) return json(res, { error: 'locale required' }, 400);

    // Save to shre-i18n service
    localHttpsPost(
      I18N_PORT,
      `/v1/user/${encodeURIComponent(claims.sub)}/locale`,
      { locale },
      { 'Content-Type': 'application/json' },
    ).catch(() => {});

    return json(res, { ok: true, locale, userId: claims.sub });
  }

  // GET /api/i18n/translations/:service/:locale — proxy translation fetch
  const i18nTxMatch = url.pathname.match(/^\/api\/i18n\/translations\/([^/]+)\/([^/]+)$/);
  if (i18nTxMatch && req.method === 'GET') {
    const [, service, locale] = i18nTxMatch;
    try {
      // Use httpsRequest for GET
      const txData = await new Promise((resolve, reject) => {
        const r = httpsRequest(
          {
            hostname: '127.0.0.1',
            port: I18N_PORT,
            path: `/v1/translations/${service}/${locale}`,
            method: 'GET',
          },
          (proxyRes) => {
            let buf = '';
            proxyRes.on('data', (c) => (buf += c));
            proxyRes.on('end', () => {
              try {
                resolve(JSON.parse(buf));
              } catch {
                resolve({});
              }
            });
          },
        );
        r.on('error', reject);
        r.setTimeout(3000, () => {
          r.destroy();
          reject(new Error('timeout'));
        });
        r.end();
      });
      return json(res, txData);
    } catch {
      return json(res, {}); // Service unavailable — empty translations
    }
  }

  // GET /api/i18n/available — list locales available to this user
  if (url.pathname === '/api/i18n/available' && req.method === 'GET') {
    const allLocales = [
      'en',
      'es',
      'de',
      'fr',
      'pt-BR',
      'zh-CN',
      'zh-TW',
      'hi',
      'ar',
      'ja',
      'ko',
      'ru',
      'it',
      'nl',
      'tr',
    ];
    // TODO: filter by workspace policy when workspace context is available
    return json(res, { locales: allLocales });
  }

  // ── Channel Webhook ─────────────────────────────────────────────
  // Gateway pushes outbound messages here when shre-chat is
  // registered as a channel. We forward them to all connected WS clients.

  if (url.pathname === '/webhook/openclaw' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const payload = JSON.parse(body);
      log.info('[webhook] Channel event:', payload.type || 'unknown');

      // Broadcast to all connected WebSocket clients
      if (termWss) {
        // Use the main WS server to broadcast — but we don't mix terminal WS
        // The webhook is informational; actual chat already flows via WS proxy
      }

      json(res, { ok: true, received: payload.type || 'unknown' });
    } catch (e) {
      json(res, { error: 'Invalid JSON' }, 400);
    }
    return;
  }

  // GET /webhook/openclaw — health probe for the channel (URL path kept for backward compat)
  if (url.pathname === '/webhook/openclaw' && req.method === 'GET') {
    return json(res, {
      ok: true,
      channel: 'shre-chat',
      port: PORT,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  }

  // ── URL unfurl — extract Open Graph metadata for link previews ───

  if (url.pathname === '/api/unfurl' && req.method === 'GET') {
    const clientIp =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const rl = rateLimit(clientIp, 'unfurl', 30, 60_000);
    if (!rl.allowed) {
      return json(res, { error: 'Rate limit exceeded', retryAfter: rl.retryAfter }, 429);
    }
    const targetUrl = url.searchParams.get('url');
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return json(res, { error: 'Invalid or missing url parameter' }, 400);
    }

    // SSRF protection — block requests to private/internal networks
    try {
      const parsed = new URL(targetUrl);
      const h = parsed.hostname.toLowerCase();
      if (
        h === 'localhost' ||
        h === '0.0.0.0' ||
        h === '::1' ||
        h === '[::1]' ||
        /^127\./.test(h) ||
        /^10\./.test(h) ||
        /^192\.168\./.test(h) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(h)
      ) {
        return json(res, { error: 'URL targets a private/internal address' }, 403);
      }
    } catch {
      return json(res, { error: 'Invalid URL' }, 400);
    }

    // Check cache first
    if (unfurlCache.has(targetUrl)) {
      return json(res, unfurlCache.get(targetUrl));
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);

      const resp = await fetch(targetUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'ShreChat/1.0 (link-preview)',
          Accept: 'text/html',
        },
        redirect: 'manual',
      });
      clearTimeout(timeout);

      if (!resp.ok) {
        return json(res, { url: targetUrl });
      }

      const html = await resp.text();

      // Extract OG tags
      const ogTitle =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1];
      const ogDesc =
        html.match(
          /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i,
        )?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i)?.[1];
      const ogImage =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1];

      // Fallback to <title> tag
      const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
      // Fallback to meta description
      const metaDesc =
        html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)?.[1];

      const result = {
        url: targetUrl,
        title: ogTitle || titleTag || null,
        description: ogDesc || metaDesc || null,
        image: ogImage || null,
      };

      // Cache with eviction at 200 entries
      if (unfurlCache.size >= 200) {
        const firstKey = unfurlCache.keys().next().value;
        unfurlCache.delete(firstKey);
      }
      unfurlCache.set(targetUrl, result);

      return json(res, result);
    } catch {
      // Timeout or network error — return empty gracefully
      return json(res, { url: targetUrl });
    }
  }

  // ── Proxy /api/comms/* to MIB007 comms API ─────────────────────────

  if (url.pathname.startsWith('/api/comms/')) {
    // Strip /api/comms prefix → forward as /api/workspaces/... to MIB007
    // Expected format: /api/comms/channels, /api/comms/channels/:id/messages
    // We need a company ID — fetch it once from MIB007
    if (!global.__mib007CompanyId) {
      try {
        const companiesResp = await new Promise((resolve, reject) => {
          const r = httpRequest(
            { hostname: MIB007_HOST, port: MIB007_PORT, path: '/api/companies', method: 'GET' },
            (resp) => {
              let d = '';
              resp.on('data', (c) => (d += c));
              resp.on('end', () => resolve({ status: resp.statusCode, body: d }));
            },
          );
          r.on('error', reject);
          r.setTimeout(5000, () => {
            r.destroy();
            reject(new Error('timeout'));
          });
          r.end();
        });
        const companies = JSON.parse(companiesResp.body);
        if (companies.length > 0) global.__mib007CompanyId = companies[0].id;
      } catch (err) {
        log.error('[comms-proxy] Failed to fetch company ID:', err.message);
        return json(res, { error: 'MIB007 not reachable' }, 502);
      }
    }

    if (!global.__mib007CompanyId) {
      return json(res, { error: 'No company configured in MIB007' }, 503);
    }

    // Validate company ID is a UUID
    if (!/^[a-f0-9-]{36}$/i.test(global.__mib007CompanyId)) {
      global.__mib007CompanyId = null;
      return json(res, { error: 'Invalid company ID' }, 500);
    }

    // Map: /api/comms/channels → /api/workspaces/{id}/comms/channels
    const commsPath = url.pathname.replace('/api/comms/', '');
    // Prevent path traversal — only allow alphanumeric, hyphens, slashes, and query params
    if (/\.\./.test(commsPath) || /[^a-zA-Z0-9/_?&=\-%]/.test(commsPath)) {
      return json(res, { error: 'Invalid path' }, 400);
    }
    const mibPath = `/api/workspaces/${global.__mib007CompanyId}/comms/${commsPath}${url.search || ''}`;

    const fwdHeaders = { ...req.headers, host: `${MIB007_HOST}:${MIB007_PORT}` };
    delete fwdHeaders['accept-encoding'];

    const proxyReq = httpRequest(
      {
        hostname: MIB007_HOST,
        port: MIB007_PORT,
        path: mibPath,
        method: req.method,
        headers: fwdHeaders,
      },
      (proxyRes) => {
        const headers = { ...proxyRes.headers };
        headers['cache-control'] = 'no-cache';
        res.writeHead(proxyRes.statusCode ?? 502, headers);
        proxyRes.on('data', (chunk) => res.write(chunk));
        proxyRes.on('end', () => res.end());
      },
    );
    proxyReq.on('error', (err) => {
      log.error('[comms-proxy] MIB007 error:', err.message);
      if (!res.headersSent) json(res, { error: 'MIB007 comms unreachable' }, 502);
    });
    req.pipe(proxyReq);
    return;
  }

  // ── POST /api/feedback — user thumbs up/down on assistant messages ──
  if (url.pathname === '/api/feedback' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { messageId, workspaceId, rating, agentId, userInput, assistantText } =
        JSON.parse(body);
      if (!messageId || !rating) return json(res, { error: 'messageId and rating required' }, 400);

      // 1. Audit log — persist feedback for analytics
      try {
        const userId = authClaims?.sub || 'system';
        chatDb
          .prepare(
            `INSERT INTO chat_audit_log (id, session_id, trace_id, event_type, agent_id, model, user_id, user_message, assistant_response, created_at)
           VALUES (?, ?, ?, 'user_feedback', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            workspaceId || 'unknown',
            messageId,
            agentId || 'shre',
            rating,
            userId,
            (userInput || '').slice(0, 2000),
            (assistantText || '').slice(0, 2000),
            Date.now(),
          );
      } catch (auditErr) {
        log.warn('Feedback audit log failed', {}, auditErr);
      }

      // 2. Forward to shre-router routing feedback (improves agent/model selection)
      try {
        const routerUrl = serviceUrl('shre-router');
        fetch(`${routerUrl}/v1/routing/feedback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: workspaceId || 'unknown',
            satisfaction: rating === 'positive' ? 5 : 1,
          }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      } catch {}

      // 3. Feedback pipeline — report to upstream agents
      feedbackPipeline
        .reportKnowledgeLearned(
          'user-feedback',
          `User ${rating} feedback on ${agentId || 'shre'}: ${(userInput || '').slice(0, 100)}`,
          `feedback:${workspaceId || 'unknown'}`,
        )
        .catch(() => {});

      // 4. Training data — record feedback for fine-tuning (uses top-level import)
      if (userInput && assistantText) {
        try {
          writeConversation({
            agentId: agentId || 'shre',
            userMessage: userInput,
            assistantResponse: assistantText,
            quality: rating === 'positive' ? 5 : 1,
            source: 'user-feedback',
            model: 'unknown',
          }).catch(() => {});
        } catch {}
      }

      return json(res, { ok: true });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // ── POST /api/conversation-log — client reports completed WS conversations for learning ──
  if (url.pathname === '/api/conversation-log' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { agentId, userMessage, assistantResponse, model } = JSON.parse(body);
      if (!userMessage || !assistantResponse)
        return json(res, { error: 'userMessage and assistantResponse required' }, 400);

      // ── Chat audit log — persist every exchange to SQLite for total recall ──
      const traceId = randomUUID();
      try {
        const sessionId = req.headers['x-session-id'] || 'unknown';
        const auditUserId = authClaims?.sub || 'system';
        chatDb
          .prepare(
            `INSERT INTO chat_audit_log (id, session_id, trace_id, event_type, agent_id, model, user_id, user_message, assistant_response, created_at)
           VALUES (?, ?, ?, 'chat_exchange', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            sessionId,
            traceId,
            agentId || 'shre',
            model || 'unknown',
            auditUserId,
            userMessage.slice(0, 5000),
            assistantResponse.slice(0, 10000),
            Date.now(),
          );

        // Auto-summarize session (lightweight — first user message + topic extraction)
        if (sessionId !== 'unknown') {
          try {
            const summaryUserId = authClaims?.sub || 'system';
            const existing = chatDb
              .prepare('SELECT summary FROM chat_sessions WHERE id = ? AND user_id = ?')
              .get(sessionId, summaryUserId);
            if (!existing?.summary) {
              const summary = `${agentId || 'shre'}: ${userMessage.slice(0, 100)}${userMessage.length > 100 ? '...' : ''}`;
              chatDb
                .prepare('UPDATE chat_sessions SET summary = ? WHERE id = ? AND user_id = ?')
                .run(summary, sessionId, summaryUserId);
            }
          } catch {}
        }
      } catch (auditErr) {
        log.warn('Chat audit log failed', {}, auditErr);
      }

      // Fire-and-forget: log to CortexDB + extract skills
      const wsTenantId = authClaims?.activeWorkspaceId || 'default';
      logConversationToCortex(
        agentId || 'shre',
        userMessage,
        assistantResponse,
        'ws',
        model || 'unknown',
        wsTenantId,
      ).catch(() => {});
      const conversationForSkills = `User: ${userMessage}\n\nAssistant: ${assistantResponse}`;
      extractAndLogSkills(agentId || 'shre', conversationForSkills).catch(() => {});

      // Emit task.complete → shre-scorer evaluates, feeds muscle memory + skills + training data
      emitConversationComplete(
        agentId || 'shre',
        userMessage,
        assistantResponse,
        'ws',
        model || 'unknown',
      ).catch(() => {});

      // RAG conversation learner — extract insights into CortexDB vectors for semantic recall
      conversationLearner
        .learn(userMessage, assistantResponse, wsTenantId, agentId || 'shre')
        .catch(() => {});

      // Feedback pipeline — report conversation to MIB + Shre + Ellie
      feedbackPipeline
        .reportKnowledgeLearned(
          'conversation',
          assistantResponse.slice(0, 200),
          `ws:${agentId || 'shre'}`,
        )
        .catch(() => {});

      // Post-conversation quality evaluation — scores response, flags issues, writes training data
      conversationEvaluator
        .evaluate(sessionId, userMessage, assistantResponse, agentId || 'shre', model || 'unknown')
        .catch(() => {});

      return json(res, { ok: true });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // ── Direct mode — /api/direct/v1/chat ──────────────────────────────
  // Routes through shre-router with forced local model — preserves trust gate, budget, and audit.
  // Previously bypassed router entirely (security finding: trust boundary violation).
  if (url.pathname === '/api/direct/v1/chat' && req.method === 'POST') {
    if (!ALLOW_DIRECT_MODE) {
      return json(
        res,
        {
          error: 'Direct mode is disabled. Route through shre-router instead.',
          code: 'DIRECT_MODE_DISABLED',
        },
        403,
      );
    }
    // Rewrite to router proxy with forced local model — enforces trust gate + audit
    // The "direct" label is preserved for the UI but traffic goes through shre-router.
    log.info('[direct] Rewriting /api/direct to /api/router with provider:ollama lock');
    // Rewrite URL to go through the standard router proxy
    url.pathname = '/api/router/v1/chat';
    // Fall through to the /api/router/* handler below — the request body is
    // intercepted there. We inject model="provider:ollama" so the router
    // constrains to local models only (same latency, full trust enforcement).
    req._directModeRewrite = true;
    // Don't return — fall through to the router proxy handler
  }

  // ── Proxy /api/daemon/* to claude-daemon (port 5471) ──────
  if (url.pathname.startsWith('/api/daemon/')) {
    const daemonPath = url.pathname.replace('/api/daemon', '');
    const daemonPort = 5471;
    const daemonUrl = `http://127.0.0.1:${daemonPort}${daemonPath}${url.search}`;
    try {
      let body = '';
      if (req.method === 'POST' || req.method === 'DELETE') {
        body = await new Promise((resolve) => {
          let d = '';
          req.on('data', (c) => (d += c));
          req.on('end', () => resolve(d));
        });
      }
      const upstream = await fetch(daemonUrl, {
        method: req.method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(300_000),
      });
      const data = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(data);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'claude-daemon unreachable', detail: err.message }));
    }
    return;
  }

  // ── Proxy /api/router/* to shre-router (SSE streaming-safe) ──────
  if (url.pathname.startsWith('/api/router/')) {
    const routerPath = url.pathname.replace('/api/router', '');
    const routerUrl = `${serviceUrl('shre-router')}${routerPath}${url.search}`;

    // Capture request body for post-stream persistence
    let reqBody = '';
    const reqChunks = [];
    req.on('data', (chunk) => {
      reqChunks.push(chunk);
      reqBody += chunk;
    });

    req.on('end', async () => {
      try {
        // Direct mode rewrite: force local-only model via provider lock
        if (req._directModeRewrite && reqBody) {
          try {
            const parsed = JSON.parse(reqBody);
            parsed.model = 'provider:ollama';
            reqBody = JSON.stringify(parsed);
            reqChunks.length = 0;
            reqChunks.push(Buffer.from(reqBody));
          } catch {
            /* leave body as-is if unparseable */
          }
        }

        const routerHeaders = { ...req.headers, host: new URL(serviceUrl('shre-router')).host };
        delete routerHeaders['accept-encoding']; // avoid gzip for streaming
        delete routerHeaders['content-length']; // body may be modified — let Node use chunked encoding
        // Strip client-supplied trust headers to prevent spoofing, then set from validated JWT
        delete routerHeaders['x-tenant-id'];
        delete routerHeaders['x-user-id'];
        delete routerHeaders['x-store-id'];
        delete routerHeaders['x-reseller-id'];
        delete routerHeaders['x-channel'];

        if (authClaims?.activeWorkspaceId) {
          routerHeaders['x-tenant-id'] = authClaims.activeWorkspaceId;
          routerHeaders['x-user-id'] = authClaims.sub;
        }
        if (authClaims?.storeId) routerHeaders['x-store-id'] = authClaims.storeId;
        if (authClaims?.resellerId) routerHeaders['x-reseller-id'] = authClaims.resellerId;
        routerHeaders['x-channel'] = 'shre-chat';

        // RBAC: promote the validated session cookie to a Bearer so the router receives
        // verifiable JWT claims for its tenant-binding guard. Without this the cookie-session
        // browser path reaches the router with no decodable token → the guard fails open.
        // Only when the request doesn't already carry an Authorization header (don't override
        // genuine Bearer callers), and only for an already-validated session (authClaims set).
        if (!routerHeaders['authorization'] && authClaims) {
          const _cookies = (req.headers['cookie'] || '').split(';').map((c) => c.trim());
          const _tok = _cookies.find((c) => c.startsWith('shre_token='));
          if (_tok) routerHeaders['authorization'] = 'Bearer ' + _tok.slice('shre_token='.length);
        }

        // streaming detection now works because reqBody is populated
        const isStreaming =
          (routerHeaders['accept'] || '').includes('text/event-stream') ||
          reqBody.includes('"stream":true') ||
          reqBody.includes('"stream": true');
        const proxyTimeoutMs = 300_000;

        const routerReq = (
          serviceUrl('shre-router').startsWith('https')
            ? (await import('https')).default
            : (await import('http')).default
        ).request(
          routerUrl,
          {
            method: req.method,
            headers: routerHeaders,
            rejectUnauthorized: false,
            timeout: proxyTimeoutMs,
          },
          (routerRes) => {
            const isModelConfigPath =
              req.method === 'GET' &&
              (url.pathname === '/api/router/v1/models' ||
                url.pathname === '/api/router/v1/config/models');
            if (isModelConfigPath && (routerRes.statusCode || 500) >= 500) {
              routerRes.resume();
              const fallback =
                url.pathname === '/api/router/v1/models'
                  ? { models: [] }
                  : {
                      models: [],
                      defaults: {
                        assistant: 'auto',
                        code: 'auto',
                        apps: 'auto',
                        ops: 'auto',
                        strategy: 'auto',
                        business: 'auto',
                      },
                    };
              return json(res, fallback, 200);
            }

            // ── Budget/billing blocks: convert to SSE so frontend doesn't hang ──
            if (routerRes.statusCode === 402 || routerRes.statusCode === 429) {
              let errorBody = '';
              routerRes.on('data', (chunk) => {
                errorBody += chunk;
              });
              routerRes.on('end', () => {
                let errorMsg =
                  routerRes.statusCode === 402
                    ? 'Billing limit reached — please upgrade your plan or wait for the next cycle.'
                    : 'Rate limit exceeded — please wait a moment and try again.';
                try {
                  const parsed = JSON.parse(errorBody);
                  if (parsed.error)
                    errorMsg =
                      typeof parsed.error === 'string'
                        ? parsed.error
                        : parsed.error.message || errorMsg;
                } catch {
                  /* use default message */
                }
                if (!res.headersSent) {
                  res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'X-Accel-Buffering': 'no',
                    Connection: 'keep-alive',
                  });
                }
                res.write(
                  `data: ${JSON.stringify({ type: 'error', error: errorMsg, code: routerRes.statusCode })}\n\n`,
                );
                res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
                res.end();
              });
              return;
            }

            const rHeaders = { ...routerRes.headers };
            rHeaders['cache-control'] = 'no-cache';
            rHeaders['x-accel-buffering'] = 'no';
            res.writeHead(routerRes.statusCode ?? 502, rHeaders);

            const chunks = [];
            let totalLen = 0;
            const MAX_CAPTURE = 100 * 1024; // 100KB buffer for persistence extraction
            let ended = false;

            res.on('close', () => {
              ended = true;
            });

            routerRes.on('data', (chunk) => {
              if (ended) return;
              try {
                res.write(chunk);
              } catch {
                ended = true;
              }
              if (totalLen < MAX_CAPTURE) {
                chunks.push(chunk);
                totalLen += chunk.length;
              }
            });

            routerRes.on('end', () => {
              ended = true;
              try {
                res.end();
              } catch {}

              // Local Persistence Logic (SQLite only)
              // We keep this in shre-chat so history loads instantly without shre-router overhead.
              // All learning/RAG/logic is delegated to shre-router.
              try {
                const sseText = Buffer.concat(chunks).toString('utf8');
                const parsed = JSON.parse(reqBody || '{}');
                const agentId = parsed.agentId || 'shre';
                const userMessage = Array.isArray(parsed.messages)
                  ? (parsed.messages.filter((m) => m.role === 'user').pop()?.content || '').slice(
                      0,
                      10000,
                    )
                  : '';

                let assistantResponse = '';
                if (sseText.includes('data: ')) {
                  for (const line of sseText.split('\n')) {
                    if (!line.startsWith('data: ')) continue;
                    try {
                      const evt = JSON.parse(line.slice(6));
                      if (evt.type === 'delta' && (evt.text || evt.content)) {
                        assistantResponse += evt.text || evt.content;
                      } else if (evt.type === 'content_block_delta' && evt.delta?.text)
                        assistantResponse += evt.delta.text;
                    } catch {}
                  }
                } else {
                  try {
                    const jsonRes = JSON.parse(sseText);
                    if (typeof jsonRes.content === 'string') assistantResponse = jsonRes.content;
                    else if (Array.isArray(jsonRes.content))
                      assistantResponse = jsonRes.content
                        .filter((b) => b.type === 'text')
                        .map((b) => b.text)
                        .join('');
                  } catch {}
                }

                const sessionId =
                  parsed.sessionId || parsed.session_id || req.headers['x-session-id'];
                if (sessionId && userMessage) {
                  try {
                    insertProjectedMessage({
                      sessionId,
                      role: 'user',
                      content: userMessage,
                      model: parsed.model || null,
                      agentId,
                      userId: authClaims?.sub || 'system',
                    });
                  } catch (err) {
                    log.debug('[persistence] user message failed:', err.message);
                  }
                }

                if (sessionId && assistantResponse) {
                  try {
                    insertProjectedMessage({
                      sessionId,
                      role: 'assistant',
                      content: assistantResponse,
                      model: parsed.model || null,
                      agentId,
                      userId: 'system',
                    });
                  } catch (err) {
                    log.debug('[persistence] assistant message failed:', err.message);
                  }
                }
              } catch (pErr) {
                log.debug('[persistence] extraction failed:', pErr.message);
              }
            });
          },
        );

        routerReq.on('timeout', () => {
          log.warn('[router-proxy] Request timed out', { timeout: proxyTimeoutMs });
          routerReq.destroy(new Error(`Router proxy timeout after ${proxyTimeoutMs / 1000}s`));
        });

        routerReq.on('error', (err) => {
          log.error('[router-proxy] shre-router error:', err.message);
          const isModelConfigPath =
            req.method === 'GET' &&
            (url.pathname === '/api/router/v1/models' ||
              url.pathname === '/api/router/v1/config/models');
          if (isModelConfigPath && !res.headersSent) {
            const fallback =
              url.pathname === '/api/router/v1/models'
                ? { models: [] }
                : {
                    models: [],
                    defaults: {
                      assistant: 'auto',
                      code: 'auto',
                      apps: 'auto',
                      ops: 'auto',
                      strategy: 'auto',
                      business: 'auto',
                    },
                  };
            return json(res, fallback, 200);
          }
          if (!res.headersSent) {
            res.writeHead(502);
            res.end(JSON.stringify({ error: 'shre-router unreachable' }));
          }
        });

        // Forward body to shre-router — NO MODIFICATION!
        // We let shre-router handle context/memory injection.
        routerReq.end(reqBody);
      } catch (err) {
        log.error('[router-proxy] setup failed:', err.message);
        if (!res.headersSent) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Proxy internal error' }));
        }
      }
    });

    return;
  }

  // ── Proxy /api/oauth/* to shre-router OAuth endpoints ──────────
  if (url.pathname.startsWith('/api/oauth/')) {
    const oauthPath = url.pathname.replace('/api/oauth', '/v1/oauth');
    const oauthUrl = `${serviceUrl('shre-router')}${oauthPath}${url.search}`;
    try {
      const oauthHeaders = { ...req.headers, host: new URL(serviceUrl('shre-router')).host };
      delete oauthHeaders['accept-encoding'];
      delete oauthHeaders['content-length'];
      // Inject admin auth for shre-router requireAdmin middleware
      if (authClaims) {
        const adminToken =
          process.env.ROUTER_ADMIN_TOKEN ||
          (() => {
            try {
              return readFileSync(
                join(homedir(), '.shre', 'router', 'admin-token'),
                'utf-8',
              ).trim();
            } catch {
              return '';
            }
          })();
        if (adminToken) oauthHeaders['authorization'] = `Bearer ${adminToken}`;
      }
      const proto = serviceUrl('shre-router').startsWith('https')
        ? (await import('https')).default
        : (await import('http')).default;
      const oauthReq = proto.request(
        oauthUrl,
        { method: req.method, headers: oauthHeaders, rejectUnauthorized: false },
        (oauthRes) => {
          const rHeaders = { ...oauthRes.headers };
          rHeaders['cache-control'] = 'no-cache';
          res.writeHead(oauthRes.statusCode ?? 502, rHeaders);
          oauthRes.pipe(res);
        },
      );
      oauthReq.on('error', (err) => {
        log.error('[oauth-proxy] shre-router error:', err.message);
        if (!res.headersSent) {
          res.writeHead(502);
          res.end(JSON.stringify({ error: 'OAuth proxy failed' }));
        }
      });
      req.pipe(oauthReq);
    } catch (err) {
      log.error('[oauth-proxy] proxy failed:', err.message);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'OAuth proxy error' }));
      }
    }
    return;
  }

  // ── Employee Activity API (CortexDB — async via cortexPool) ──
  if (url.pathname === '/api/employee-activity' && req.method === 'GET') {
    try {
      const schema = url.searchParams?.get('schema') || 'party_liquor';
      const period = url.searchParams?.get('period') || 'today';
      const { from, to } = getDateRange(period);
      const { rows } = await cortexPool.query(
        `SELECT cashier_name as name, COUNT(*) as transactions,
                ROUND(SUM(bill_amount)::numeric, 2) as sales,
                ROUND(AVG(bill_amount)::numeric, 2) as avg_ticket,
                SUM(CASE WHEN is_void THEN 1 ELSE 0 END) as voids,
                SUM(CASE WHEN bill_amount = 0 AND NOT is_void THEN 1 ELSE 0 END) as no_sales,
                SUM(CASE WHEN bill_amount < 0 THEN 1 ELSE 0 END) as refunds,
                ROUND(SUM(CASE WHEN is_void THEN bill_amount ELSE 0 END)::numeric, 2) as void_amount
         FROM ${pgIdent(schema)}.invoices
         WHERE invoice_date >= $1 AND invoice_date <= $2
         GROUP BY cashier_name ORDER BY sales DESC`,
        [from, to + 'T23:59:59'],
      );
      const employees = [];
      let totalSales = 0,
        totalTransactions = 0,
        totalVoids = 0,
        totalNoSales = 0,
        totalRefunds = 0,
        totalVoidAmount = 0;
      for (const r of rows) {
        const emp = {
          name: r.name || 'Unknown',
          transactions: parseInt(r.transactions) || 0,
          sales: parseFloat(r.sales) || 0,
          avgTicket: parseFloat(r.avg_ticket) || 0,
          voids: parseInt(r.voids) || 0,
          noSales: parseInt(r.no_sales) || 0,
          refunds: parseInt(r.refunds) || 0,
          voidAmount: parseFloat(r.void_amount) || 0,
        };
        employees.push(emp);
        totalSales += emp.sales;
        totalTransactions += emp.transactions;
        totalVoids += emp.voids;
        totalNoSales += emp.noSales;
        totalRefunds += emp.refunds;
        totalVoidAmount += emp.voidAmount;
      }
      json(res, {
        period,
        summary: {
          totalSales: Math.round(totalSales * 100) / 100,
          totalTransactions,
          totalVoids,
          totalNoSales,
          totalRefunds,
          totalVoidAmount: Math.round(totalVoidAmount * 100) / 100,
        },
        employees,
      });
    } catch (err) {
      log.warn('[employee-activity] Query failed', { error: err.message });
      json(res, {
        period: url.searchParams?.get('period') || 'today',
        summary: {
          totalSales: 0,
          totalTransactions: 0,
          totalVoids: 0,
          totalNoSales: 0,
          totalRefunds: 0,
          totalVoidAmount: 0,
        },
        employees: [],
        warning: 'Employee activity data unavailable',
      });
    }
    return;
  }

  if (url.pathname === '/api/employee-activity/alerts' && req.method === 'GET') {
    try {
      const schema = url.searchParams?.get('schema') || 'party_liquor';
      const since = url.searchParams?.get('since');
      const limitVal = parseInt(url.searchParams?.get('limit')) || 50;
      const sinceDate = since
        ? new Date(parseInt(since)).toISOString()
        : new Date(Date.now() - 86400000).toISOString();
      const { rows } = await cortexPool.query(
        `SELECT invoice_no, invoice_date, cashier_name, bill_amount, is_void, discount_amount
         FROM ${pgIdent(schema)}.invoices
         WHERE (is_void = true OR bill_amount = 0 OR bill_amount < 0)
           AND invoice_date >= $1
         ORDER BY invoice_date DESC LIMIT $2`,
        [sinceDate, limitVal],
      );
      const alerts = rows.map((r) => {
        let type = 'no_sale';
        if (r.is_void) type = 'void';
        else if (parseFloat(r.bill_amount) < 0) type = 'refund';
        return {
          id: `alert-${r.invoice_no}-${r.invoice_date}`,
          timestamp: r.invoice_date,
          type,
          employee: r.cashier_name || 'Unknown',
          invoiceNo: r.invoice_no,
          amount: parseFloat(r.bill_amount) || 0,
        };
      });
      json(res, alerts);
    } catch (err) {
      log.warn('[employee-activity] Alerts query failed', { error: err.message });
      json(res, []);
    }
    return;
  }

  // ── POST /api/notifications — accept notifications from internal services (Ellie escalation, etc.) ──
  // Source-level throttle: noisy notification types are rate-limited to prevent flooding.
  // Max 5 per type per 30-minute window. Excess notifications are silently dropped (acknowledged to caller).
  if (url.pathname === '/api/notifications' && req.method === 'POST') {
    try {
      let rawBody;
      try {
        rawBody = await collectBody(req);
      } catch {
        return json(res, { error: 'Body too large' }, 413);
      }
      const parsed = JSON.parse(rawBody);
      const {
        type = 'ellie.escalation',
        title = 'Notification',
        body: notifBody = '',
        source = 'system',
        severity = 'info',
        sessionId,
      } = parsed;

      // ── Throttle noisy notification types ──
      const NOISY_TYPES = new Set([
        'ellie.escalation',
        'ellie.failed',
        'error.escalation',
        'agent.quality_alert',
      ]);
      const THROTTLE_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
      const THROTTLE_MAX = 5; // max per type per window

      if (NOISY_TYPES.has(type)) {
        if (!globalThis._notifThrottle) globalThis._notifThrottle = new Map();
        const throttle = globalThis._notifThrottle;
        const now = Date.now();
        const key = type;
        let entry = throttle.get(key);
        if (!entry || now - entry.windowStart > THROTTLE_WINDOW_MS) {
          entry = { windowStart: now, count: 0 };
          throttle.set(key, entry);
        }
        entry.count++;
        if (entry.count > THROTTLE_MAX) {
          log.debug('[notifications] Throttled noisy notification', {
            type,
            count: entry.count,
            max: THROTTLE_MAX,
          });
          // Acknowledge to caller but don't persist or broadcast
          return json(res, { ok: true, throttled: true });
        }
      }

      const notifId = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      // Persist to DB
      chatDb
        .prepare(
          'INSERT OR IGNORE INTO notifications (id, type, title, body, source, read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
        )
        .run(notifId, type, title, notifBody, source, Date.now());

      // Broadcast to all connected WS clients
      broadcastNotification(type, {
        id: notifId,
        title,
        body: notifBody,
        source,
        severity,
        sessionId,
      });

      log.info('[notifications] Notification created', {
        id: notifId,
        type,
        title: title.slice(0, 60),
        source,
      });
      json(res, { ok: true, id: notifId });
    } catch (err) {
      log.warn('[notifications] Failed to create notification', { error: err.message });
      json(res, { error: 'Failed to create notification', detail: err.message }, 500);
    }
    return;
  }

  // ── POST /api/messages/append — internal loopback: post a message into an existing chat session ──
  // Used by ellie-escalation to post resolution messages back into the originating chat session.
  if (url.pathname === '/api/messages/append' && req.method === 'POST') {
    try {
      let rawBody;
      try {
        rawBody = await collectBody(req);
      } catch {
        return json(res, { error: 'Body too large' }, 413);
      }
      const parsed = JSON.parse(rawBody);
      const { sessionId, role = 'assistant', content, source, metadata } = parsed;

      if (!sessionId || !content) {
        return json(res, { error: 'sessionId and content are required' }, 400);
      }

      // Verify session exists
      const session = stmtGetSessionById.get(sessionId);
      if (!session) {
        return json(res, { error: 'Session not found' }, 404);
      }

      // Insert message into chat_messages table
      const now = Date.now();
      const msgId =
        insertProjectedMessage({
          sessionId,
          role,
          content,
          model: null,
          agentId: source || 'system',
          userId: session.user_id || 'system',
          metadata: metadata || {},
        }) || `msg-${now}-${source || 'svc'}-${Math.random().toString(36).slice(2, 8)}`;

      appendMessageToCanonicalSession(
        sessionId,
        {
          id: msgId,
          role,
          content,
          timestamp: now,
          meta: {
            ...(metadata || {}),
            ...(source ? { source } : {}),
          },
        },
        session.user_id || 'system',
        session.tenant_id || 'default',
      );

      // Update session's updated_at so it surfaces in recents
      chatDb.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);

      // Broadcast via WebSocket so the user sees the message in real-time
      broadcastNotification('chat.message', {
        id: msgId,
        sessionId,
        role,
        content,
        source: source || 'system',
        metadata: metadata || {},
      });

      log.info('[messages/append] Message appended to session', { msgId, sessionId, role, source });
      json(res, { ok: true, id: msgId });
    } catch (err) {
      log.warn('[messages/append] Failed to append message', { error: err.message });
      json(res, { error: 'Failed to append message', detail: err.message }, 500);
    }
    return;
  }

  // ── Proxy /v1/* through shre-router (enforces trust gate, budgets, cost tracking) ──
  // All /v1/ requests route through shre-router — no direct gateway bypass.

  if (url.pathname.startsWith('/v1/')) {
    const routerBase = serviceUrl('shre-router');
    const routerUrl = `${routerBase}${url.pathname}${url.search}`;
    try {
      const routerHeaders = { ...req.headers, host: new URL(routerBase).host };
      delete routerHeaders['accept-encoding'];
      // Strip client-supplied trust headers, inject from validated JWT
      delete routerHeaders['x-tenant-id'];
      delete routerHeaders['x-user-id'];
      if (authClaims?.activeWorkspaceId) {
        routerHeaders['x-tenant-id'] = authClaims.activeWorkspaceId;
        routerHeaders['x-user-id'] = authClaims.sub;
      }
      const routerReq = (
        routerBase.startsWith('https')
          ? (await import('https')).default
          : (await import('http')).default
      ).request(
        routerUrl,
        { method: req.method, headers: routerHeaders, rejectUnauthorized: false },
        (routerRes) => {
          const rHeaders = { ...routerRes.headers };
          rHeaders['cache-control'] = 'no-cache';
          rHeaders['x-accel-buffering'] = 'no';
          res.writeHead(routerRes.statusCode ?? 502, rHeaders);
          routerRes.on('data', (chunk) => {
            try {
              res.write(chunk);
            } catch {}
          });
          routerRes.on('end', () => {
            try {
              res.end();
            } catch {}
          });
        },
      );
      routerReq.on('error', (err) => {
        log.error('[v1-proxy] shre-router error:', err.message);
        if (!res.headersSent) {
          res.writeHead(502);
          res.end(JSON.stringify({ error: 'shre-router unreachable' }));
        }
      });
      req.on('data', (chunk) => routerReq.write(chunk));
      req.on('end', () => routerReq.end());
    } catch (err) {
      log.error('[v1-proxy] proxy failed:', err.message);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'Proxy error' }));
      }
    }
    return;
  }

  // ── Briefing — personal assistant daily briefing ──────────────────
  if (url.pathname === '/api/briefing' && req.method === 'GET') {
    try {
      // Server-side cache (5 minutes)
      if (_briefingCache && Date.now() - _briefingCacheTs < 60_000) {
        return json(res, _briefingCache);
      }

      const hour = new Date().getHours();
      const greeting =
        hour < 12 ? 'Good morning, Nir' : hour < 17 ? 'Good afternoon, Nir' : 'Good evening, Nir';
      const sections = {};
      const warnings = [];

      // Fetch tasks (via pipeline briefing), agent activity, and calendar in parallel
      const [taskResult, pipelineResult, agentResult, calendarResult] = await Promise.allSettled([
        // 1. Aggregate tasks from shre-tasks
        (async () => {
          const taskRes = await fetch(`${taskServiceUrl()}/v1/tasks?limit=20&status=pending`, {
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(3000),
          });
          if (!taskRes.ok) throw new Error('tasks API error');
          const taskData = await taskRes.json();
          const tasks = taskData.tasks || taskData || [];
          const today = new Date().toDateString();
          const overdue = tasks.filter(
            (t) => t.due && new Date(t.due) < new Date() && t.status !== 'done',
          );
          const dueToday = tasks.filter((t) => t.due && new Date(t.due).toDateString() === today);
          return {
            total: tasks.length,
            overdue: overdue.length,
            due_today: dueToday.length,
            items: [...overdue, ...dueToday].slice(0, 8).map((t) => ({
              title: t.title || t.name || 'Untitled',
              status: t.status || 'pending',
              priority: t.priority || 'normal',
              due: t.due
                ? new Date(t.due).toLocaleDateString([], { month: 'short', day: 'numeric' })
                : null,
            })),
          };
        })(),
        // 1b. Pipeline briefing from shre-tasks (approvals, objectives, stats)
        (async () => {
          const briefRes = await fetch(`${taskServiceUrl()}/v1/briefing`, {
            signal: AbortSignal.timeout(3000),
          });
          if (!briefRes.ok) return null;
          return await briefRes.json();
        })(),
        // 2. Agent activity — scan recent sessions (tail-read optimization)
        (async () => {
          const agentsDir = join(GATEWAY_HOME, 'agents');
          if (!existsSync(agentsDir)) return null;
          const allEntries = await readdir(agentsDir);
          const agents = [];
          for (const d of allEntries) {
            const s = await stat(join(agentsDir, d));
            if (s.isDirectory()) agents.push(d);
          }
          const dayAgo = Date.now() - 86400_000;
          const agentActivity = [];
          let totalToday = 0;
          const recentConversations = [];

          for (const agentId of agents.slice(0, 20)) {
            try {
              const sessDir = getSessionsDir(agentId);
              if (!existsSync(sessDir)) continue;
              const index = readSessionIndex(agentId);
              let agentMsgCount = 0;
              let lastTs = 0;

              for (const [key, entry] of Object.entries(index)) {
                const filePath = join(sessDir, `${entry.sessionId}.jsonl`);
                if (!existsSync(filePath)) continue;
                try {
                  const stat = statSync(filePath);
                  if (stat.mtimeMs > dayAgo) {
                    // Read only last 8KB for preview (tail-read optimization)
                    const fileSize = stat.size;
                    const readSize = Math.min(fileSize, 8192);
                    const fd = openSync(filePath, 'r');
                    const buf = Buffer.alloc(readSize);
                    readSync(fd, buf, 0, readSize, Math.max(0, fileSize - readSize));
                    closeSync(fd);
                    let content = buf.toString('utf8');
                    // If we read from middle, skip first partial line
                    if (fileSize > readSize) {
                      const nlIdx = content.indexOf('\n');
                      if (nlIdx >= 0) content = content.slice(nlIdx + 1);
                    }
                    const { messages } = parseJsonlMessages(content, dayAgo);
                    agentMsgCount += messages.length;
                    totalToday += messages.length;
                    if (messages.length > 0) {
                      const lastMsg = messages[messages.length - 1];
                      if (lastMsg.timestamp > lastTs) lastTs = lastMsg.timestamp;
                      recentConversations.push({
                        agent: agentId,
                        preview: (lastMsg.content || '').slice(0, 100),
                        time: new Date(lastMsg.timestamp).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        }),
                        timestamp: lastMsg.timestamp,
                      });
                    }
                  }
                } catch {
                  /* skip broken sessions */
                }
              }

              if (agentMsgCount > 0) {
                let name = agentId;
                try {
                  const profilePath = join(
                    GATEWAY_HOME,
                    'agents',
                    agentId,
                    'agent',
                    'profile.json',
                  );
                  if (existsSync(profilePath)) {
                    const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
                    name = profile.name || profile.displayName || agentId;
                  }
                } catch {
                  /* use id as fallback */
                }
                agentActivity.push({
                  id: agentId,
                  name,
                  lastActivity: lastTs
                    ? new Date(lastTs).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : '—',
                  messageCount: agentMsgCount,
                });
              }
            } catch {
              /* skip broken agent dirs */
            }
          }

          agentActivity.sort((a, b) => b.messageCount - a.messageCount);
          recentConversations.sort((a, b) => b.timestamp - a.timestamp);
          return {
            agents: {
              active: agentActivity.length,
              total: agents.length,
              recent: agentActivity.slice(0, 5),
            },
            conversations: {
              today: totalToday,
              unread: 0,
              recent: recentConversations.slice(0, 5),
            },
          };
        })(),
        // 3. Calendar — fetch upcoming events via check-calendar.mjs child process
        (async () => {
          const calScript = join(import.meta.dirname, '..', 'shre-gmail', 'check-calendar.mjs');
          if (!existsSync(calScript)) return null;
          return new Promise((resolve) => {
            let stdout = '';
            const proc = spawn('node', [calScript], {
              timeout: 5000,
              env: { ...process.env, HOME: homedir() },
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            proc.stdout.on('data', (c) => {
              stdout += c;
            });
            proc.on('close', (code) => {
              try {
                if (code === 0 && stdout.trim()) {
                  const data = JSON.parse(stdout);
                  const events = data.events || data || [];
                  const now = new Date();
                  resolve({
                    upcoming: events.length,
                    items: events.slice(0, 5).map((e) => {
                      const start = new Date(e.start || e.startTime);
                      const minutesAway = Math.max(0, Math.round((start - now) / 60000));
                      return {
                        title: e.title || e.summary || '(no title)',
                        time: start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                        minutesAway,
                        meetingUrl: e.meetingUrl || e.hangoutLink || null,
                      };
                    }),
                  });
                } else {
                  resolve(null);
                }
              } catch {
                resolve(null);
              }
            });
            proc.on('error', () => resolve(null));
          });
        })(),
      ]);

      if (taskResult.status === 'fulfilled') sections.tasks = taskResult.value;
      else warnings.push('Tasks service unreachable');

      // Merge pipeline briefing data (pending approvals, active objectives)
      if (pipelineResult.status === 'fulfilled' && pipelineResult.value) {
        const pipeline = pipelineResult.value;
        sections.pipeline = {
          pending_approvals: pipeline.pending_approvals || [],
          active_objectives: pipeline.active_objectives || [],
          completed_today: (pipeline.completed_today || []).slice(0, 5),
          stats: pipeline.stats || {},
        };
      }

      if (agentResult.status === 'fulfilled' && agentResult.value) {
        sections.agents = agentResult.value.agents;
        sections.conversations = agentResult.value.conversations;
      } else {
        warnings.push('Agent scan failed');
      }

      if (calendarResult.status === 'fulfilled' && calendarResult.value) {
        sections.calendar = calendarResult.value;
      }

      // 4. Reminders (user-scoped)
      try {
        const { userId: rUserId, tenantId: rTenantId } = getUserContext(req);
        const reminders = loadReminders(rUserId, rTenantId);
        const now = new Date();
        const upcoming = reminders.filter(
          (r) => !r.completed && new Date(r.snoozed || r.due) >= now,
        );
        const overdueReminders = reminders.filter(
          (r) => !r.completed && new Date(r.snoozed || r.due) < now,
        );
        sections.reminders = {
          upcoming: upcoming.length + overdueReminders.length,
          items: [
            ...overdueReminders.map((r) => ({ ...r, overdue: true })),
            ...upcoming.slice(0, 5).map((r) => ({ ...r, overdue: false })),
          ]
            .slice(0, 8)
            .map((r) => ({
              id: r.id,
              text: r.text,
              due: new Date(r.due).toLocaleString([], {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              }),
              overdue: r.overdue,
            })),
        };
      } catch {
        /* reminders unavailable */
      }

      // 4. Tip of the day
      const tips = [
        'Say "Hey Shre" to use voice commands hands-free.',
        'Use Cmd+G to search across all conversations.',
        'Pin important sessions so they stay at the top of your sidebar.',
        'Tag conversations with colors for quick filtering.',
        'Try the Compare mode to test different models side by side.',
        'You can snooze reminders from the Reminders view.',
        'The Feed view shows activity across all your agents in one place.',
        'Use Cmd+F to search within the current conversation.',
        'Branch a conversation to explore a different direction without losing context.',
        'Set up recurring reminders for daily standups or weekly reviews.',
      ];
      sections.tip = tips[Math.floor(Date.now() / 86400_000) % tips.length];

      const briefingData = {
        greeting,
        timestamp: new Date().toISOString(),
        sections,
        warnings: warnings.length > 0 ? warnings : undefined,
      };
      _briefingCache = briefingData;
      _briefingCacheTs = Date.now();
      return json(res, briefingData);
    } catch (err) {
      log.warn('[briefing] Fallback due to error', { error: err?.message || String(err) });
      return json(res, {
        greeting: 'Good day',
        timestamp: new Date().toISOString(),
        sections: {
          tasks: { total: 0, overdue: 0, due_today: 0, items: [] },
          agents: { active: 0, total: 0, recent: [] },
          conversations: { today: 0, unread: 0, recent: [] },
          reminders: { upcoming: 0, items: [] },
          tip: 'Say "Hey Shre" to use voice commands hands-free.',
        },
        warnings: ['Briefing services are temporarily unavailable'],
      });
    }
  }

  // ── Status bar — lightweight endpoint for persistent status bar ──
  // ── Voice quality stats — monitor failure rates ──
  if (url.pathname === '/api/voice-quality' && req.method === 'GET') {
    const window = parseInt(url.searchParams?.get('window') || '3600000') || 3600000;
    return json(res, getVoiceQualityStats(window));
  }

  if (url.pathname === '/api/status-bar' && req.method === 'GET') {
    let active = [];
    let overdue = [];
    let nextReminder = null;
    try {
      const { userId: sbUserId, tenantId: sbTenantId } = getUserContext(req);
      const reminders = loadReminders(sbUserId, sbTenantId);
      const now = new Date();
      active = reminders.filter((r) => !r.completed);
      overdue = active.filter((r) => new Date(r.snoozed || r.due) < now);
      nextReminder =
        active
          .filter((r) => new Date(r.snoozed || r.due) > now)
          .sort((a, b) => new Date(a.due).getTime() - new Date(b.due).getTime())[0] || null;
    } catch (err) {
      log.warn('Status bar reminders unavailable', { error: err.message });
    }

    // Get next calendar event from briefing cache if available
    let nextEvent = null;
    if (_briefingCache?.sections?.calendar?.items?.length > 0) {
      nextEvent = _briefingCache.sections.calendar.items[0];
    }

    // Task count from briefing cache
    const tasksDue = _briefingCache?.sections?.tasks?.due_today ?? 0;
    const tasksOverdue = _briefingCache?.sections?.tasks?.overdue ?? 0;

    // Fetch active agent count from shre-fleet /health (with timeout + fallback)
    let activeAgents = 0;
    try {
      const fleetRes = await fetch(`${serviceUrl('shre-fleet')}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (fleetRes.ok) {
        const fleetData = await fleetRes.json();
        activeAgents = fleetData.activeAgents ?? fleetData.active ?? 0;
      }
    } catch {
      /* shre-fleet unreachable — show 0 */
    }

    // Fetch pending tasks count from shre-tasks (with timeout + fallback)
    let pendingTasks = 0;
    try {
      const tasksRes = await fetch(`${taskServiceUrl()}/v1/tasks?limit=100&status=in_progress`, {
        signal: AbortSignal.timeout(2000),
        headers: taskProxyHeaders(req),
      });
      if (tasksRes.ok) {
        const tasksData = await tasksRes.json();
        pendingTasks = Array.isArray(tasksData) ? tasksData.length : 0;
      }
    } catch {
      /* shre-tasks unreachable — show 0 */
    }

    // Check shre-router connectivity
    let gatewayConnected = false;
    try {
      const gwRequestFn = serviceUrl('shre-router').startsWith('https')
        ? httpsRequest
        : httpRequest;
      const gwReq = gwRequestFn({
        hostname: '127.0.0.1',
        port: ROUTER_PORT,
        path: '/health',
        method: 'GET',
        timeout: 1500,
        rejectUnauthorized: false,
      });
      gatewayConnected = await new Promise((resolve) => {
        gwReq.on('response', (r) => {
          r.resume();
          resolve(r.statusCode < 500);
        });
        gwReq.on('error', () => resolve(false));
        gwReq.on('timeout', () => {
          gwReq.destroy();
          resolve(false);
        });
        gwReq.end();
      });
    } catch {
      /* router unreachable */
    }

    return json(res, {
      reminders: { active: active.length, overdue: overdue.length },
      nextReminder: nextReminder ? { text: nextReminder.text, due: nextReminder.due } : null,
      nextEvent,
      tasks: { due: tasksDue, overdue: tasksOverdue },
      streaming: activeCLICount > 0,
      // V2 fields
      gatewayConnected,
      activeAgents,
      pendingTasks,
    });
  }

  // ── Reminders — personal assistant reminders system ──────────────

  // GET /api/reminders — list reminders for the logged-in user
  if (url.pathname === '/api/reminders' && req.method === 'GET') {
    const { userId, tenantId } = getUserContext(req);
    return json(res, { reminders: loadReminders(userId, tenantId) });
  }

  // POST /api/reminders — create a reminder scoped to the logged-in user
  if (url.pathname === '/api/reminders' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { text, due, recurring, contact_email } = JSON.parse(body);
      if (!text || !due) return json(res, { error: 'text and due required' }, 400);
      const cleanText = String(text)
        .replace(/<[^>]*>/g, '')
        .slice(0, 500)
        .trim();
      if (!cleanText) return json(res, { error: 'text cannot be empty after sanitization' }, 400);
      if (isNaN(new Date(due).getTime())) return json(res, { error: 'invalid due date' }, 400);
      if (recurring && !['daily', 'weekly', 'monthly'].includes(recurring))
        return json(res, { error: 'recurring must be daily, weekly, or monthly' }, 400);
      const { userId, tenantId } = getUserContext(req);
      const reminder = {
        id: randomUUID().slice(0, 12),
        text: cleanText,
        due,
        recurring: recurring || null,
        completed: false,
        snoozed: null,
        createdAt: new Date().toISOString(),
        source: 'manual',
        contact_email: contact_email || null,
        user_id: userId,
        tenant_id: tenantId,
      };
      saveReminder(reminder);
      return json(res, { ok: true, reminder });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // GET /api/reminders/due — check for due reminders for the logged-in user
  if (url.pathname === '/api/reminders/due' && req.method === 'GET') {
    const { userId, tenantId } = getUserContext(req);
    const reminders = loadReminders(userId, tenantId);
    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    const due = reminders.filter((r) => {
      if (r.completed) return false;
      if (r.notified) return false;
      const dueTime = new Date(r.snoozed || r.due);
      return dueTime <= now && dueTime >= fiveMinAgo;
    });
    if (due.length > 0) {
      for (const d of due) {
        d.notified = true;
        saveReminder(d);
      }
    }
    return json(res, { due });
  }

  // POST /api/reminders/parse — natural language parsing via Claude
  if (url.pathname === '/api/reminders/parse' && req.method === 'POST') {
    // Rate limit: 10 NL parses per minute per IP
    const parseIp =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const parseRl = rateLimit(parseIp, 'reminder-parse', 10, 60_000);
    if (!parseRl.allowed)
      return json(res, { error: 'Too many parse requests', retryAfter: parseRl.retryAfter }, 429);

    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { text } = JSON.parse(body);
      if (!text) return json(res, { error: 'text required' }, 400);
      if (text.length > 500) return json(res, { error: 'text too long (max 500 chars)' }, 400);

      const now = new Date();
      const systemPrompt = `Parse reminder requests and extract structured data. Current date/time: ${now.toISOString()} (${now.toLocaleDateString('en-US', { weekday: 'long' })}).

Respond with ONLY valid JSON (no markdown, no explanation):
{"text": "the reminder text", "due": "ISO 8601 timestamp", "recurring": null or "daily" or "weekly" or "monthly"}

Examples:
"Remind me to call John at 3pm" → {"text": "Call John", "due": "2026-03-17T15:00:00", "recurring": null}
"Every Monday review PRs at 10am" → {"text": "Review PRs", "due": "2026-03-23T10:00:00", "recurring": "weekly"}`;

      const apiRes = await fetch(`${serviceUrl('shre-router')}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'anthropic/claude-haiku-4-5',
          max_tokens: 200,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: text },
          ],
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!apiRes.ok) return json(res, { error: 'AI parsing failed' }, 502);
      const apiData = await apiRes.json();
      let responseText = (apiData.choices?.[0]?.message?.content || '').trim();
      // Strip markdown code fences if present
      if (responseText.startsWith('```')) {
        responseText = responseText
          .replace(/^```(?:json)?\s*\n?/, '')
          .replace(/\n?```\s*$/, '')
          .trim();
      }
      const parsed = JSON.parse(responseText);
      return json(res, parsed);
    } catch (e) {
      return json(res, { error: 'Failed to parse reminder: ' + e.message }, 400);
    }
  }

  // PUT /api/reminders/:id — update a reminder (user-scoped)
  const reminderUpdateMatch = url.pathname.match(/^\/api\/reminders\/([^/]+)$/);
  if (reminderUpdateMatch && req.method === 'PUT') {
    const id = reminderUpdateMatch[1];
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const updates = JSON.parse(body);
      const { userId, tenantId } = getUserContext(req);
      const reminders = loadReminders(userId, tenantId);
      const idx = reminders.findIndex((r) => r.id === id);
      if (idx < 0) return json(res, { error: 'Not found' }, 404);

      if (updates.completed !== undefined) {
        reminders[idx].completed = updates.completed;
        // If completing a recurring reminder, create the next one
        if (updates.completed && reminders[idx].recurring) {
          const next = {
            ...reminders[idx],
            id: randomUUID().slice(0, 12),
            completed: false,
            notified: false,
            snoozed: null,
            createdAt: new Date().toISOString(),
            user_id: userId,
            tenant_id: tenantId,
          };
          const due = new Date(next.due);
          if (next.recurring === 'daily') due.setDate(due.getDate() + 1);
          else if (next.recurring === 'weekly') due.setDate(due.getDate() + 7);
          else if (next.recurring === 'monthly') due.setMonth(due.getMonth() + 1);
          next.due = due.toISOString();
          saveReminder(next);
        }
      }
      if (updates.snoozed !== undefined) {
        reminders[idx].snoozed = updates.snoozed;
        reminders[idx].notified = false;
      }
      if (updates.text !== undefined) reminders[idx].text = updates.text;
      if (updates.due !== undefined) reminders[idx].due = updates.due;
      if (updates.contact_email !== undefined) reminders[idx].contact_email = updates.contact_email;

      saveReminder(reminders[idx]);
      return json(res, { ok: true, reminder: reminders[idx] });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // DELETE /api/reminders/:id — delete a reminder (user-scoped)
  if (reminderUpdateMatch && req.method === 'DELETE') {
    const id = reminderUpdateMatch[1];
    const { userId, tenantId } = getUserContext(req);
    const result = stmtDeleteReminderScoped.run(id, userId, tenantId);
    if (result.changes === 0) return json(res, { error: 'Not found' }, 404);
    return json(res, { ok: true });
  }

  // ── /v1/ API routes — external service-to-service interface ──────

  // GET /v1/briefing — generate morning briefing (proxies to /api/briefing logic)
  if (url.pathname === '/v1/briefing' && req.method === 'GET') {
    // Reuse briefing cache
    if (_briefingCache && Date.now() - _briefingCacheTs < 60_000) {
      return json(res, _briefingCache);
    }

    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const sections = {};
    const warnings = [];

    // Aggregate from shre-tasks (pipeline briefing + raw tasks), shre-health, shre-meter in parallel
    const [taskResult, pipelineBriefResult, healthResult, budgetResult] = await Promise.allSettled([
      // 1. Pending tasks from shre-tasks
      (async () => {
        const taskRes = await fetch(`${taskServiceUrl()}/v1/tasks?limit=20&status=pending`, {
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(3000),
        });
        if (!taskRes.ok) throw new Error('tasks API error');
        const taskData = await taskRes.json();
        const tasks = taskData.tasks || taskData || [];
        const today = new Date().toDateString();
        const overdue = tasks.filter(
          (t) => t.due && new Date(t.due) < new Date() && t.status !== 'done',
        );
        const dueToday = tasks.filter((t) => t.due && new Date(t.due).toDateString() === today);
        return {
          total: tasks.length,
          overdue: overdue.length,
          due_today: dueToday.length,
          items: [...overdue, ...dueToday].slice(0, 8).map((t) => ({
            title: t.title || t.name || 'Untitled',
            status: t.status || 'pending',
            priority: t.priority || 'normal',
            due: t.due
              ? new Date(t.due).toLocaleDateString([], { month: 'short', day: 'numeric' })
              : null,
          })),
        };
      })(),
      // 1b. Pipeline briefing (pending approvals, objectives, stats)
      (async () => {
        const briefRes = await fetch(`${taskServiceUrl()}/v1/briefing`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!briefRes.ok) return null;
        return await briefRes.json();
      })(),
      // 2. Agent activity from shre-health
      (async () => {
        const healthRes = await fetch(`${serviceUrl('shre-health')}/v1/status`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!healthRes.ok) throw new Error('health API error');
        return await healthRes.json();
      })(),
      // 3. Budget status from shre-meter
      (async () => {
        const budgetRes = await fetch(`${serviceUrl('shre-meter')}/v1/budget/check`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!budgetRes.ok) throw new Error('meter API error');
        return await budgetRes.json();
      })(),
    ]);

    if (taskResult.status === 'fulfilled') {
      sections.tasks = taskResult.value;
    } else {
      warnings.push('Tasks unavailable');
    }

    // Merge pipeline briefing data (pending approvals, objectives)
    if (pipelineBriefResult.status === 'fulfilled' && pipelineBriefResult.value) {
      const pipeline = pipelineBriefResult.value;
      sections.pipeline = {
        pending_approvals: pipeline.pending_approvals || [],
        active_objectives: pipeline.active_objectives || [],
        completed_today: (pipeline.completed_today || []).slice(0, 5),
        stats: pipeline.stats || {},
      };
    }

    if (healthResult.status === 'fulfilled') {
      const health = healthResult.value;
      const services = health.services || [];
      sections.agents = {
        active: services.filter((s) => s.status === 'up' || s.healthy).length,
        total: services.length,
        recent: services.slice(0, 5).map((s) => ({
          id: s.name || s.id,
          name: s.name || s.id,
          lastActivity: s.lastSeen || s.checkedAt || 'unknown',
          status: s.status || (s.healthy ? 'up' : 'down'),
        })),
      };
    } else {
      warnings.push('Agent status unavailable');
    }

    if (budgetResult.status === 'fulfilled') {
      sections.budget = budgetResult.value;
    } else {
      warnings.push('Budget status unavailable');
    }

    // Include active reminders summary (briefing is user-scoped)
    const { userId: bUserId, tenantId: bTenantId } = getUserContext(req);
    const reminders = loadReminders(bUserId, bTenantId);
    const now = new Date();
    const activeReminders = reminders.filter((r) => !r.completed);
    const overdueReminders = activeReminders.filter((r) => new Date(r.snoozed || r.due) < now);
    sections.reminders = {
      upcoming: activeReminders.length,
      items: activeReminders.slice(0, 5).map((r) => ({
        id: r.id,
        text: r.text,
        due: new Date(r.due).toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }),
        overdue: new Date(r.snoozed || r.due) < now,
      })),
    };

    const briefingData = {
      greeting,
      timestamp: new Date().toISOString(),
      sections,
      config: loadBriefingConfig(),
      warnings: warnings.length > 0 ? warnings : undefined,
    };
    _briefingCache = briefingData;
    _briefingCacheTs = Date.now();
    return json(res, briefingData);
  }

  // POST /v1/briefing/config — update briefing preferences
  if (url.pathname === '/v1/briefing/config' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const updates = JSON.parse(body);
      const config = loadBriefingConfig();
      if (updates.time !== undefined) {
        // Validate HH:MM format
        if (!/^\d{2}:\d{2}$/.test(updates.time))
          return json(res, { error: 'time must be HH:MM format' }, 400);
        config.time = updates.time;
      }
      if (updates.enabled !== undefined) {
        config.enabled = !!updates.enabled;
      }
      saveBriefingConfig(config);
      return json(res, { ok: true, config });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // GET /v1/briefing/config — read briefing preferences
  if (url.pathname === '/v1/briefing/config' && req.method === 'GET') {
    return json(res, loadBriefingConfig());
  }

  // GET /v1/reminders — list active reminders (user-scoped)
  if (url.pathname === '/v1/reminders' && req.method === 'GET') {
    const { userId: v1UserId, tenantId: v1TenantId } = getUserContext(req);
    return json(res, { reminders: loadReminders(v1UserId, v1TenantId) });
  }

  // POST /v1/reminders — create a reminder
  if (url.pathname === '/v1/reminders' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const parsed = JSON.parse(body);
      const { text, recurring } = parsed;
      // Support both "due" and "remind_at" for compatibility
      const due = parsed.remind_at || parsed.due;
      if (!text || !due) return json(res, { error: 'text and remind_at required' }, 400);
      const cleanText = String(text)
        .replace(/<[^>]*>/g, '')
        .slice(0, 500)
        .trim();
      if (!cleanText) return json(res, { error: 'text cannot be empty after sanitization' }, 400);
      const dueDate = new Date(due);
      if (isNaN(dueDate.getTime())) return json(res, { error: 'invalid remind_at date' }, 400);
      // Cap at 2 years in the future
      if (dueDate.getTime() > Date.now() + 2 * 365 * 86400_000)
        return json(res, { error: 'remind_at too far in the future (max 2 years)' }, 400);
      if (recurring && !['daily', 'weekly', 'monthly'].includes(recurring))
        return json(res, { error: 'recurring must be daily, weekly, or monthly' }, 400);
      // Cap total active reminders at 200 per user
      const { userId: v1cUserId, tenantId: v1cTenantId } = getUserContext(req);
      const existing = loadReminders(v1cUserId, v1cTenantId).filter((r) => !r.completed);
      if (existing.length >= 200)
        return json(res, { error: 'Maximum 200 active reminders reached' }, 400);
      const reminder = {
        id: randomUUID().slice(0, 12),
        text: cleanText,
        due: dueDate.toISOString(),
        recurring: recurring || null,
        completed: false,
        snoozed: null,
        createdAt: new Date().toISOString(),
        source: 'v1-api',
        user_id: v1cUserId,
        tenant_id: v1cTenantId,
      };
      saveReminder(reminder);
      return json(res, { ok: true, reminder });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  // DELETE /v1/reminders/:id — cancel a reminder
  const v1ReminderMatch = url.pathname.match(/^\/v1\/reminders\/([^/]+)$/);
  if (v1ReminderMatch && req.method === 'DELETE') {
    const id = v1ReminderMatch[1];
    const { userId: v1dUserId, tenantId: v1dTenantId } = getUserContext(req);
    const result = stmtDeleteReminderScoped.run(id, v1dUserId, v1dTenantId);
    if (result.changes === 0) return json(res, { error: 'Not found' }, 404);
    return json(res, { ok: true });
  }

  // ── Terminal exec — agents send commands to the active PTY ──────

  if (url.pathname === '/api/terminal/exec' && req.method === 'POST') {
    let body;
    try {
      body = await collectBody(req);
    } catch {
      return json(res, { error: 'Body too large' }, 413);
    }
    try {
      const { command, waitMs } = JSON.parse(body);
      if (!command) return json(res, { error: 'command required' }, 400);
      if (!activePty)
        return json(res, { error: 'no active terminal — open the terminal first' }, 503);

      // Clear output buffer, write command, wait for output
      activePtyOutput = '';
      activePty.write(command + '\r');

      const wait = Math.min(Number(waitMs) || 3000, 30000);
      setTimeout(() => {
        // Strip ANSI escape codes for clean output
        const clean = activePtyOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
        json(res, { ok: true, output: clean.slice(0, 10000) });
      }, wait);
    } catch (e) {
      json(res, { error: e.message }, 400);
    }
    return;
  }

  if (url.pathname === '/api/terminal/status' && req.method === 'GET') {
    return json(res, { active: !!activePty });
  }

  // ── GET /api/version — build fingerprint for cache-busting ──
  if (url.pathname === '/api/version' && req.method === 'GET') {
    try {
      const hash = createHash('md5');
      const assetsDir = resolve(DIST, 'assets');
      if (existsSync(assetsDir)) {
        for (const f of readdirSync(assetsDir).sort()) {
          hash.update(f);
        }
      }
      const indexPath = resolve(DIST, 'index.html');
      if (existsSync(indexPath)) {
        hash.update(String(statSync(indexPath).mtimeMs));
      }
      const buildHash = hash.digest('hex').slice(0, 12);
      return json(res, {
        version: buildHash,
        service: 'shre-chat',
        builtAt: statSync(indexPath).mtime.toISOString(),
      });
    } catch (err) {
      return json(res, { error: 'Version check failed' }, 500);
    }
  }

  // ── Embedded app proxies (iframe embed for remote access) ──────
  // Each prefix strips its path and forwards to the upstream service.
  // X-Frame-Options and CSP are removed so iframe embedding works.
  const EMBEDDED_PROXIES = [
    {
      prefix: '/shre-dashboard',
      host: '127.0.0.1',
      port: 5500,
      proto: 'https',
      label: 'Shre AI Dashboard',
    },
    {
      prefix: '/cortexdb-ui',
      host: '127.0.0.1',
      port: 3400,
      proto: 'http',
      label: 'CortexDB Dashboard',
    },
    // storepulse serves its UI, assets, and /api/* under the /storepulse path prefix
    // on its own live-server, so we forward the full path (keepPrefix: true).
    {
      prefix: '/storepulse',
      host: '127.0.0.1',
      port: 8899,
      proto: 'http',
      label: 'StorePulse',
      keepPrefix: true,
    },
    {
      prefix: '/storepulse-hq',
      host: '127.0.0.1',
      port: 8900,
      proto: 'http',
      label: 'StorePulse HQ',
      keepPrefix: true,
    },
    {
      prefix: '/app-marketplace',
      host: '127.0.0.1',
      port: 5458,
      proto: 'http',
      label: 'Marketplace',
    },
    { prefix: '/city', host: '127.0.0.1', port: 5479, proto: 'http', label: 'City' },
  ];
  for (const ep of EMBEDDED_PROXIES) {
    if (url.pathname.startsWith(ep.prefix + '/') || url.pathname === ep.prefix) {
      // storepulse's live-server serves SPA routes under the `/storepulse` prefix but
      // exposes its backend (/api, /ws, /assets, /login, static files) at the root. We
      // strip the prefix for backend paths and preserve it for SPA entry routes.
      let upPath;
      if (ep.keepPrefix) {
        const stripped = url.pathname.replace(new RegExp(`^${ep.prefix}`), '') || '/';
        const isBackend =
          stripped === '/' ||
          stripped.startsWith('/api/') ||
          stripped === '/api' ||
          stripped.startsWith('/ws') ||
          stripped.startsWith('/assets/') ||
          stripped.startsWith('/login') ||
          stripped.startsWith('/logout') ||
          stripped.startsWith('/chat-proxy') ||
          stripped.startsWith('/chat-context') ||
          stripped === '/chat-widget.js' ||
          /\.(svg|png|jpg|jpeg|ico|css|js|woff2?|ttf|map)$/.test(stripped);
        upPath = isBackend ? stripped : url.pathname;
      } else {
        upPath = url.pathname.replace(new RegExp(`^${ep.prefix}`), '') || '/';
      }
      const upUrl = `${ep.proto}://${ep.host}:${ep.port}${upPath}${url.search}`;
      try {
        const upHeaders = { ...req.headers, host: `${ep.host}:${ep.port}` };
        delete upHeaders['accept-encoding'];
        const reqFn = ep.proto === 'https' ? httpsRequest : httpRequest;
        const upReq = reqFn(
          upUrl,
          { method: req.method, headers: upHeaders, rejectUnauthorized: false },
          (upRes) => {
            const rHeaders = { ...upRes.headers };
            delete rHeaders['x-frame-options'];
            delete rHeaders['content-security-policy'];
            // Rewrite absolute-path redirects so they stay under our mount prefix.
            // Upstream may emit `Location: /login` or `/storepulse` — the iframe is
            // at chat's origin, so those would escape to chat's own routes.
            if (ep.keepPrefix && rHeaders.location && typeof rHeaders.location === 'string') {
              const loc = rHeaders.location;
              if (
                loc.startsWith('/') &&
                !loc.startsWith('//') &&
                !loc.startsWith(ep.prefix + '/') &&
                loc !== ep.prefix
              ) {
                rHeaders.location = ep.prefix + loc;
              }
            }
            res.writeHead(upRes.statusCode ?? 502, rHeaders);
            upRes.pipe(res);
          },
        );
        upReq.on('error', (err) => {
          log.warn(`[${ep.prefix}-proxy] upstream error`, { error: err.message });
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/html' });
            res.end(
              `<div style="padding:2rem;font-family:monospace;color:#f59e0b;background:#1a1a2e;height:100vh;display:flex;align-items:center;justify-content:center"><div><h2>${ep.label} Offline</h2><p>Port ${ep.port} is not responding.</p></div></div>`,
            );
          }
        });
        req.pipe(upReq);
      } catch (err) {
        log.error(`[${ep.prefix}-proxy] error`, { error: err.message });
        return json(res, { error: `${ep.label} proxy failed` }, 502);
      }
      return;
    }
  }

  // ── Serve static files ───────────────────────────────────────────

  let filePath = resolve(DIST, url.pathname === '/' ? 'index.html' : '.' + url.pathname);
  // Guard: if a prior handler already closed the response, bail out
  if (res.writableEnded) return;

  // Path traversal guard — ensure resolved path is within DIST
  if (!filePath.startsWith(DIST)) filePath = join(DIST, 'index.html');
  if (!existsSync(filePath)) {
    // Asset requests (.js, .css, etc.) should 404 — not fall back to index.html
    // SPA fallback to index.html only for navigation requests (no file extension)
    const reqExt = extname(filePath);
    if (reqExt && reqExt !== '.html') {
      if (!res.writableEnded) {
        res.writeHead(404);
        res.end('Not found');
      }
      return;
    }
    filePath = join(DIST, 'index.html');
  }

  try {
    if (res.writableEnded) return;
    const content = readFileSync(filePath);
    const ext = extname(filePath);
    // Vite hashed assets can be cached forever; HTML should never be cached
    // HTML + service worker must never be cached; hashed assets are immutable
    const noCache = ext === '.html' || filePath.endsWith('sw.js');
    const cacheControl = noCache
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=31536000, immutable';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
    });
    res.end(content);
  } catch {
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(404);
      res.end('Not found');
    }
  }
}

// ── (Legacy WebSocket proxy removed — all traffic routes through shre-router) ──

// ── Notification WebSocket — push due reminders + status updates ──

const notifyWss = new WebSocketServer({ noServer: true });
const notifyClients = new Set();
const MAX_NOTIFY_SUBSCRIPTIONS = 1000; // Prevent unbounded growth

notifyWss.on('connection', (ws) => {
  // Enforce max subscription limit to prevent memory leak
  if (notifyClients.size >= MAX_NOTIFY_SUBSCRIPTIONS) {
    log.warn('[notify] Max subscriptions reached, rejecting new client');
    ws.close(1008, 'Server at capacity');
    return;
  }
  notifyClients.add(ws);
  ws.on('close', () => notifyClients.delete(ws));
  ws.on('error', (err) => {
    log.debug('[notify] WebSocket error', { error: err.message });
    notifyClients.delete(ws);
  });
  ws.on('message', (msg) => {
    try {
      const payload = JSON.parse(msg.toString());
      if (payload.type === 'project.kill_switch' && payload.projectId) {
        // Call shre-router kill endpoint
        fetch(`http://localhost:5497/v1/projects/${payload.projectId}/kill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        })
          .then((r) => r.json())
          .then((result) => {
            if (ws.readyState === 1) {
              ws.send(
                JSON.stringify({
                  type: 'project.killed',
                  projectId: payload.projectId,
                  rolledBack: true,
                  ts: Date.now(),
                }),
              );
            }
            log.info('[notify] Project killed via WS', { projectId: payload.projectId });
          })
          .catch((err) => {
            log.error('[notify] Kill project failed', {
              projectId: payload.projectId,
              error: err.message,
            });
            if (ws.readyState === 1) {
              ws.send(
                JSON.stringify({
                  type: 'project.kill_error',
                  projectId: payload.projectId,
                  error: err.message,
                  ts: Date.now(),
                }),
              );
            }
          });
      }
    } catch (err) {
      log.debug('[notify] Message parse error', { error: err.message });
    }
  });
});

function broadcastNotification(type, data) {
  const msg = JSON.stringify({ type, ...data, ts: Date.now() });
  const deadClients = [];
  for (const ws of notifyClients) {
    try {
      if (ws.readyState === 1) {
        ws.send(msg);
      } else if (ws.readyState === 3) {
        // CLOSED
        deadClients.push(ws);
      }
    } catch (e) {
      log.debug('[notify] Send error', { error: e.message });
      deadClients.push(ws);
    }
  }
  // Clean up dead connections
  for (const ws of deadClients) {
    notifyClients.delete(ws);
  }
  // Also send via Web Push for background/mobile delivery
  if (type === 'reminders_due') {
    const reminders = data.reminders || [];
    for (const r of reminders) {
      sendPushToAll({
        title: 'Reminder',
        body: r.title || r.text || 'You have a reminder due',
        type: 'reminder',
        url: '/',
      }).catch(() => {});
    }
  } else if (type === 'status_update') {
    // Don't push routine status updates — too noisy for mobile
  } else {
    // Generic notification push
    const title = data.title || type.replace(/\./g, ' ');
    sendPushToAll({
      title,
      body: data.body || data.summary || data.message || '',
      type,
      url: '/',
    }).catch(() => {});
  }
}

// ── Panel push — notify connected clients when task/agent/service events fire ──
// Debounced: at most one push per type per 5 seconds
const _panelPushTimers = {};
function panelPush(category) {
  if (_panelPushTimers[category]) return; // already scheduled
  _panelPushTimers[category] = setTimeout(() => {
    delete _panelPushTimers[category];
    if (notifyClients.size === 0) return;
    broadcastNotification('panel.refresh', { category });
  }, 2000);
}

// Subscribe to task events → push panel.refresh for tasks tab
for (const evt of [
  'task.started',
  'task.assigned',
  'task.completed',
  'task.failed',
  'task.unblocked',
  'task.updated',
  'wave.started',
  'wave.completed',
]) {
  eventBus.subscribe(evt, () => panelPush('tasks'));
}
// Subscribe to fleet/agent events → push for agents tab
for (const evt of [
  'fleet.agent_status',
  'fleet.agent.stuck',
  'fleet.agent.dead',
  'fleet.agent.recovered',
  'fleet.task.degraded',
  'fleet.agent.crash_unrecoverable',
  'fleet.code_quality',
  'fleet.done-gate.failed',
  'fleet.verify.passed',
  'fleet.verify.fix_created',
  'twin.divergence',
  'agent.quality_alert',
]) {
  eventBus.subscribe(evt, () => panelPush('agents'));
}
// Subscribe to service events → push for services tab
for (const evt of [
  'service.unhealthy',
  'service.started',
  'deploy.monitor.breach',
  'deploy.monitor.rollback',
]) {
  eventBus.subscribe(evt, () => panelPush('services'));
}

// ── Voice Quality Monitor — auto-escalates voice hickups to Ellie ──
initVoiceQualityMonitor({ chatDb, log, broadcastNotification, eventBus });

// Check for due reminders every 30s and push via WebSocket (all users)
setInterval(() => {
  try {
    if (notifyClients.size === 0) return;
    const reminders = loadAllReminders();
    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    const due = reminders.filter((r) => {
      if (r.completed || r.notified) return false;
      const dueTime = new Date(r.snoozed || r.due);
      return dueTime <= now && dueTime >= fiveMinAgo;
    });
    if (due.length > 0) {
      for (const d of due) {
        d.notified = true;
        saveReminder(d);
      }
      broadcastNotification('reminders_due', { reminders: due });
    }
  } catch {
    /* best effort */
  }
}, 30_000).unref();

// Broadcast status updates periodically (every 60s)
setInterval(() => {
  if (notifyClients.size === 0) return;
  try {
    const reminders = loadAllReminders();
    const active = reminders.filter((r) => !r.completed);
    const overdue = active.filter((r) => new Date(r.snoozed || r.due) < new Date());
    broadcastNotification('status_update', {
      reminders: { active: active.length, overdue: overdue.length },
      streaming: activeCLICount > 0,
    });
  } catch {
    /* best effort */
  }
}, 60_000).unref();

// Check for due scheduled reports every 60s
setInterval(() => {
  checkDueReports(chatDb, log, broadcastNotification).catch(() => {});
}, 60_000).unref();

// ── Terminal WebSocket — interactive PTY via /ws/terminal ─────────
// PTY sessions persist across WebSocket disconnects (screen change, tab switch,
// fold/unfold on foldable phones). The PTY stays alive for PTY_IDLE_TIMEOUT_MS
// after the last client disconnects; reconnecting clients get scrollback replay.

const termWss = new WebSocketServer({ noServer: true });

// Active PTY reference — shared so agents can send commands via REST API
let activePty = null;
let activePtyOutput = ''; // Rolling output buffer for exec capture
let execResolvers = []; // Pending exec result callbacks

// Persistent PTY session pool (keyed by session ID)
const PTY_IDLE_TIMEOUT_MS = 5 * 60_000; // Kill orphaned PTY after 5 min with no clients
const SCROLLBACK_MAX = 50_000; // Max chars to replay on reconnect
const ptySessions = new Map(); // sessionId → { proc, scrollback, clients, idleTimer, shellHandle }

function getOrCreatePtySession(sessionId) {
  if (ptySessions.has(sessionId)) {
    const session = ptySessions.get(sessionId);
    // Cancel idle kill timer — client is back
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    return session;
  }

  const cwd = process.env.HOME || '/Users/aibot';

  // Strip Claude Code env vars so `claude` CLI works inside the terminal
  const termEnv = { ...process.env, TERM: 'xterm-256color', SHELL: '/bin/zsh' };
  delete termEnv.CLAUDECODE;
  delete termEnv.CLAUDE_CODE_SESSION;
  delete termEnv.CLAUDE_CODE_CONVERSATION_ID;

  // Python PTY with resize support via SIGUSR1 + shared state file
  const resizeFile = `/tmp/shre-pty-resize-${sessionId}.json`;
  const ptyScript = `
import pty, os, sys, select, signal, struct, fcntl, termios, json

cols, rows = 80, 24
resize_file = ${JSON.stringify(resizeFile)}

pid, fd = pty.fork()
if pid == 0:
    os.chdir(${JSON.stringify(cwd)})
    os.execv("/bin/zsh", ["/bin/zsh", "-l"])
else:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def handle_resize(sig, frame):
        try:
            with open(resize_file) as f:
                d = json.load(f)
            c, r = d.get("cols", cols), d.get("rows", rows)
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
            os.kill(pid, signal.SIGWINCH)
        except: pass
    signal.signal(signal.SIGUSR1, handle_resize)

    def handle_sigterm(sig, frame):
        try: os.kill(pid, signal.SIGTERM)
        except: pass
        sys.exit(0)
    signal.signal(signal.SIGTERM, handle_sigterm)

    try:
        while True:
            r, _, _ = select.select([fd, 0], [], [], 0.05)
            if fd in r:
                try:
                    data = os.read(fd, 16384)
                    if not data: break
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
                except OSError: break
            if 0 in r:
                data = os.read(0, 16384)
                if not data: break
                os.write(fd, data)
    except (IOError, OSError):
        pass
    finally:
        try: os.kill(pid, signal.SIGTERM)
        except: pass
        try: os.unlink(resize_file)
        except: pass
`;

  let proc;
  try {
    proc = spawn('python3', ['-u', '-c', ptyScript], {
      cwd,
      env: termEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    log.error('[terminal] Failed to spawn PTY:', err.message);
    return null;
  }

  const session = {
    id: sessionId,
    proc,
    scrollback: '',
    clients: new Set(),
    idleTimer: null,
    resizeFile,
    shellHandle: {
      write(data) {
        try {
          proc.stdin.write(data);
        } catch {}
      },
      kill() {
        proc.kill();
      },
      resize(cols, rows) {
        // Write resize dimensions to file, then signal Python to read them
        try {
          const { writeFileSync } = require('node:fs');
          writeFileSync(resizeFile, JSON.stringify({ cols, rows }));
          proc.kill('SIGUSR1');
        } catch {}
      },
    },
  };

  proc.stdout.on('data', (data) => {
    const str = data.toString();
    // Append to scrollback ring buffer
    session.scrollback += str;
    if (session.scrollback.length > SCROLLBACK_MAX) {
      let trimmed = session.scrollback.slice(-SCROLLBACK_MAX);
      // Snap to nearest newline to avoid cutting mid-line
      const nlIdx = trimmed.indexOf('\n');
      if (nlIdx > 0 && nlIdx < 512) {
        trimmed = trimmed.slice(nlIdx + 1);
      }
      // Strip any incomplete leading escape sequence (ESC not followed by complete seq)
      if (trimmed.length > 0 && trimmed[0] === '\x1b') {
        // Find the end of the partial escape — look for the first letter after ESC[...
        const escEnd = trimmed.search(/\x1b\[[0-9;]*[A-Za-z]/);
        if (escEnd < 0) {
          // Entire leading chunk is a broken escape — skip past it
          const safeStart = trimmed.indexOf('\n');
          if (safeStart > 0) trimmed = trimmed.slice(safeStart + 1);
        }
      }
      session.scrollback = trimmed;
    }
    // Broadcast to all connected clients
    for (const client of session.clients) {
      try {
        client.send(str);
      } catch {}
    }
    if (execResolvers.length > 0) activePtyOutput += str;
  });

  proc.stderr.on('data', (data) => {
    const str = data.toString();
    for (const client of session.clients) {
      try {
        client.send(str);
      } catch {}
    }
  });

  proc.on('exit', (code) => {
    log.info('[terminal] PTY exited:', code);
    for (const client of session.clients) {
      try {
        client.send('\r\n[Process exited]\r\n');
      } catch {}
      try {
        client.close();
      } catch {}
    }
    if (activePty === session.shellHandle) activePty = null;
    ptySessions.delete(sessionId);
    try {
      require('node:fs').unlinkSync(resizeFile);
    } catch {}
  });

  ptySessions.set(sessionId, session);
  activePty = session.shellHandle;
  log.info('[terminal] New PTY session created', { sessionId });
  return session;
}

// Ping/pong keepalive — prevent browser/proxy idle-timeout disconnects
const TERM_PING_INTERVAL = 15_000; // 15s
const termPingTimer = setInterval(() => {
  termWss.clients.forEach((ws) => {
    if (ws._shreAlive === false) {
      log.warn('[terminal] Ping timeout — closing stale connection');
      return ws.terminate();
    }
    ws._shreAlive = false;
    try {
      ws.ping();
    } catch {}
  });
}, TERM_PING_INTERVAL);
termWss.on('close', () => clearInterval(termPingTimer));

termWss.on('connection', (ws, req) => {
  ws._shreAlive = true;
  ws.on('pong', () => {
    ws._shreAlive = true;
  });

  // Parse session ID and optional initial command from query string
  const url = new URL(req.url, `${SCHEME}://${req.headers.host}`);
  const sessionId = url.searchParams.get('session') || 'default';
  const initialCmd = url.searchParams.get('cmd') || null;

  const session = getOrCreatePtySession(sessionId);
  if (!session) {
    try {
      ws.send(`\r\n\x1b[31m[Terminal error: failed to create PTY]\x1b[0m\r\n`);
    } catch {}
    try {
      ws.close();
    } catch {}
    return;
  }

  // Add this client to the session
  session.clients.add(ws);

  // If initial command provided AND this is a fresh session (no scrollback), auto-send it
  if (initialCmd && !session.scrollback) {
    setTimeout(() => {
      try {
        session.shellHandle.write(initialCmd + '\n');
      } catch {}
    }, 500);
  }
  log.info('[terminal] Client connected', { sessionId, clients: session.clients.size });

  // Replay scrollback so reconnecting clients see previous output
  if (session.scrollback.length > 0) {
    try {
      // Reset terminal state: clear screen, move cursor home, reset attributes
      ws.send('\x1b[0m\x1b[2J\x1b[H');
      ws.send(session.scrollback);
    } catch {}
  }

  ws.on('message', (msg) => {
    const str = msg.toString();
    if (str.startsWith('{')) {
      try {
        const cmd = JSON.parse(str);
        if (cmd.type === 'resize' && cmd.cols && cmd.rows) {
          session.shellHandle.resize(cmd.cols, cmd.rows);
          return;
        }
      } catch {}
    }
    // Real PTY — send raw input (including \r for Enter)
    session.shellHandle.write(str);
  });

  ws.on('close', () => {
    session.clients.delete(ws);
    log.info('[terminal] Client disconnected', { sessionId, remaining: session.clients.size });

    // If no clients left, start idle kill timer with proper cleanup
    if (session.clients.size === 0) {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(
        () => {
          log.info('[terminal] PTY idle timeout — killing', { sessionId });
          if (session.proc && !session.proc.killed) {
            try {
              process.kill(session.proc.pid, 'SIGTERM');
              setTimeout(() => {
                if (session.proc && !session.proc.killed) process.kill(session.proc.pid, 'SIGKILL');
              }, 2000);
            } catch (e) {
              log.debug('[terminal] Failed to kill process:', e.message);
            }
          }
          ptySessions.delete(sessionId);
          if (activePty === session.shellHandle) activePty = null;
          try {
            require('node:fs').unlinkSync(session.resizeFile);
          } catch {}
        },
        10 * 60 * 1000,
      ); // 10 min idle timeout
    }
  });

  ws.on('error', (err) => {
    log.warn('[terminal] WebSocket error', { sessionId, error: err.message });
    session.clients.delete(ws);
    if (session.clients.size === 0 && session.idleTimer) clearTimeout(session.idleTimer);
  });
});

// Route WebSocket upgrades
function handleUpgrade(req, socket, head) {
  const pathname = new URL(req.url, `${SCHEME}://${req.headers.host}`).pathname;
  if (pathname === '/ws/terminal') {
    termWss.handleUpgrade(req, socket, head, (ws) => {
      termWss.emit('connection', ws, req);
    });
  } else if (pathname === '/ws/notifications') {
    notifyWss.handleUpgrade(req, socket, head, (ws) => {
      notifyWss.emit('connection', ws, req);
    });
  } else {
    log.warn('[ws] Rejected unknown WebSocket path', { pathname });
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
  }
}

// Attach upgrade handler to all active servers
server.on('upgrade', handleUpgrade);
if (httpsServer && httpServer !== httpsServer) {
  httpServer.on('upgrade', handleUpgrade);
}

let _listenServer = null; // Track whichever server is actually listening
if (tlsOpts && httpsServer) {
  // Dual-protocol: detect TLS vs plaintext on same port
  // Peek at first byte: 0x16 = TLS ClientHello, else HTTP
  const netServer = createNetServer({ pauseOnConnect: true }, (socket) => {
    socket.once('readable', () => {
      const buf = socket.read(1);
      if (!buf) return;
      socket.unshift(buf);
      const target = buf[0] === 0x16 ? httpsServer : httpServer;
      target.emit('connection', socket);
      socket.resume();
    });
    socket.on('error', () => {});
  });
  _listenServer = netServer;
  netServer.listen(PORT, '0.0.0.0', () => {
    log.info('Server started (dual-protocol)', { port: PORT });
    log.info(`[shre-chat] serving on https+http://localhost:${PORT}`);
    log.info(
      `[shre-chat] All chat routes through shre-router (trust gate, budgets, cost tracking)`,
    );
    log.info(`[shre-chat] WebSocket: /ws/terminal, /ws/notifications`);
    lifecycle.started();
    feedbackPipeline.start();
    heartbeat.start();
    enableBufferedTraining({ flushIntervalMs: 5_000, maxBufferSize: 50 });
    startWALReplay(60_000); // Retry failed training writes every 60s
    checkStartupDeps();
  });
} else {
  _listenServer = server;
  server.listen(PORT, '0.0.0.0', () => {
    log.info('Server started (HTTP only)', { port: PORT });
    log.info(`[shre-chat] serving on http://localhost:${PORT}`);
    log.info(
      `[shre-chat] All chat routes through shre-router (trust gate, budgets, cost tracking)`,
    );
    log.info(`[shre-chat] WebSocket: /ws/terminal, /ws/notifications`);
    lifecycle.started();
    feedbackPipeline.start();
    heartbeat.start();
    enableBufferedTraining({ flushIntervalMs: 5_000, maxBufferSize: 50 });
    startWALReplay(60_000); // Retry failed training writes every 60s
    checkStartupDeps();
  });
}

// ─── Subscribe to pipeline briefing events ──────────────────────────────────
eventBus.subscribe('briefing.daily', async (event) => {
  const digest = event?.data?.digest_markdown;
  if (digest) {
    log.info('[briefing] Daily briefing received via event bus');
    // Broadcast to connected WebSocket clients
    broadcastNotification('briefing_daily', {
      digest_markdown: digest,
      stats: event?.data?.stats || {},
      date: event?.data?.date || new Date().toISOString().slice(0, 10),
    });
    // Invalidate briefing cache so next /api/briefing fetch gets fresh data
    _briefingCache = null;
    _briefingCacheTs = 0;
  }
});

// ─── Invalidate briefing cache on service recovery events ─────────────────────
eventBus.subscribe('service.recovered', () => {
  _briefingCache = null;
  _briefingCacheTs = 0;
  log.info('[briefing] Cache invalidated — service recovered');
});

eventBus.subscribe('service.crash_loop.resolved', () => {
  _briefingCache = null;
  _briefingCacheTs = 0;
  log.info('[briefing] Cache invalidated — crash loop resolved');
});

// ─── Subscribe to browser approval events ────────────────────────────────────
eventBus.subscribe('approval.requested', async (event) => {
  const data = event?.data || {};
  broadcastNotification('approval.requested', {
    approvalId: data.approvalId || data.id || '',
    action: data.action || 'browser action',
    target: data.target || '',
    agentId: data.agentId || '',
    reason: data.reason || '',
    risk: data.risk || 'medium',
  });
  log.debug('[approval] Browser approval request forwarded to chat clients', {
    approvalId: data.approvalId || data.id,
  });
});

eventBus.subscribe('approval.approved', async (event) => {
  const data = event?.data || {};
  broadcastNotification('approval.resolved', {
    approvalId: data.id || '',
    status: 'approved',
    action: data.action || 'browser action',
    target: data.target || '',
    agentId: data.agentId || '',
    resolvedBy: data.resolvedBy || 'user',
  });
  log.debug('[approval] Browser action approved, forwarded to chat clients', {
    approvalId: data.id,
  });
});

eventBus.subscribe('approval.denied', async (event) => {
  const data = event?.data || {};
  broadcastNotification('approval.resolved', {
    approvalId: data.id || '',
    status: 'denied',
    action: data.action || 'browser action',
    target: data.target || '',
    agentId: data.agentId || '',
    resolvedBy: data.resolvedBy || 'user',
  });
  log.debug('[approval] Browser action denied, forwarded to chat clients', { approvalId: data.id });
});

// ─── Subscribe to project progress events (fleet task lifecycle) ─────────────
const PROGRESS_EVENT_TYPES = [
  'task.assigned',
  'task.completed',
  'task.failed',
  'project.created',
  'project.decomposed',
  'project.completed',
  'project.quality_gate_failed',
  'project.pending_approval',
  'fleet.merge.pr_created',
  'budget.threshold',
];

// Live file diff events from claude_exec sessions
eventBus.subscribe('diff.file_changed', async (event) => {
  const data = event?.data || {};
  const diff = data.diff || {};
  broadcastNotification('file_diff', {
    path: diff.path || '',
    subtype: diff.action || 'edit',
    tool: diff.tool || '',
    linesChanged: diff.linesChanged || 0,
    preview: (diff.preview || '').slice(0, 500),
    agentId: data.agentId || '',
    taskId: data.taskId || '',
    projectId: data.projectId || '',
    sessionId: data.sessionId || '',
  });
});
for (const eventType of PROGRESS_EVENT_TYPES) {
  eventBus.subscribe(eventType, async (event) => {
    const data = event?.data || {};

    // Budget events get translated to budget_blocked / budget_warning types
    if (eventType === 'budget.threshold') {
      const budgetType = data.action === 'block' ? 'budget_blocked' : 'budget_warning';
      broadcastNotification(budgetType, {
        subtype: 'budget_threshold',
        agentId: data.agentId || '',
        action: data.action || '',
        spent: data.spent || 0,
        limit: data.limit || 0,
        reason: data.reason || data.message || '',
      });
      log.debug(`[project-progress] budget.threshold forwarded as ${budgetType}`, {
        action: data.action,
      });
      return;
    }

    const subtype = eventType.replace('.', '_');
    broadcastNotification('project_progress', {
      subtype,
      taskTitle: data.title || data.taskTitle || data.name || 'Task',
      agent: data.agent || data.agentId || '',
      quality: data.quality || data.qualityScore || data.quality_score || null,
      progress: data.progress || '',
      projectId: data.projectId || data.project_id || '',
      reason: data.reason || data.error || '',
    });
    log.debug(`[project-progress] ${eventType} forwarded to chat clients`, { subtype });
  });
}

// ── StorePulse: discover active store schemas + resolve display names ────────
async function getStoreSchemas() {
  if (!cortexPool) return [];
  const { rows } = await cortexPool.query(
    `SELECT table_schema AS schemaname
     FROM information_schema.columns
     WHERE table_name = 'invoices'
       AND table_schema NOT IN ('pg_catalog', 'information_schema', 'public')
       AND column_name IN ('invoice_date', 'bill_amount', 'is_void')
     GROUP BY table_schema
     HAVING COUNT(DISTINCT column_name) = 3`,
  );
  return rows.map((r) => r.schemaname);
}

// Resolve schema → display name from rapidrms.store, disambiguate duplicates
async function resolveStoreNames(schemas) {
  const nameMap = new Map(); // schema → display name
  try {
    const { rows } = await cortexPool.query(
      "SELECT store_name, db_name FROM rapidrms.store WHERE store_name IS NOT NULL AND store_name != ''",
    );
    // Build lookup: normalized db_name → store_name AND normalized store_name → store_name
    const lookup = new Map();
    for (const r of rows) {
      if (r.db_name) lookup.set(r.db_name.toLowerCase().replace(/[^a-z0-9]/g, '_'), r.store_name);
      lookup.set(r.store_name.toLowerCase().replace(/[^a-z0-9]/g, '_'), r.store_name);
    }
    for (const schema of schemas) {
      nameMap.set(schema, lookup.get(schema) || null);
    }
  } catch {
    /* rapidrms.store not available — fall back to schema-derived names */
  }

  // Count occurrences of each resolved name to detect duplicates
  const nameCounts = new Map();
  for (const [schema, name] of nameMap) {
    const display = name || schema.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    nameCounts.set(display, (nameCounts.get(display) || 0) + 1);
  }

  // Build final map — append schema suffix if name appears more than once
  const result = new Map();
  for (const schema of schemas) {
    const raw = nameMap.get(schema);
    let display = raw || schema.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    if (nameCounts.get(display) > 1) {
      display = `${display} (${schema})`;
    }
    result.set(schema, display);
  }
  return result;
}

// Quote a PG identifier (schema names from pg_catalog are trusted, this is defense-in-depth)
function pgIdent(name) {
  return '"' + name.replace(/"/g, '""') + '"';
}

// Track last txn count per schema — skip notification if nothing changed
const _lastPerfTxns = new Map();

function startStorePulseWatchers() {
  if (!cortexPool) {
    log.info('[storepulse] Watchers disabled — CortexDB PostgreSQL not configured');
    return;
  }

  // ── StorePulse 30-min performance reporter (per-store, async via cortexPool) ─
  setInterval(async () => {
    try {
      const schemas = await getStoreSchemas();
      if (!schemas.length) return;
      const storeNames = await resolveStoreNames(schemas);

      for (const schema of schemas) {
        const storeName = storeNames.get(schema);

        // Try today first (Eastern time)
        const todayRes = await cortexPool.query(
          `SELECT COUNT(*) as txns, ROUND(SUM(bill_amount)::numeric, 2) as sales,
                ROUND(AVG(bill_amount)::numeric, 2) as avg_ticket,
                SUM(CASE WHEN is_void THEN 1 ELSE 0 END) as voids,
                SUM(CASE WHEN bill_amount = 0 AND NOT is_void THEN 1 ELSE 0 END) as no_sales
         FROM ${pgIdent(schema)}.invoices
         WHERE invoice_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/New_York')::date
           AND (is_void IS NULL OR is_void = false)`,
        );
        let {
          txns,
          sales,
          avg_ticket: avgTicket,
          voids,
          no_sales: noSales,
        } = todayRes.rows[0] || {};
        let dateLabel = 'Today';

        // No data today — fall back to most recent day
        if (!txns || txns === '0') {
          const fbRes = await cortexPool.query(
            `WITH latest AS (SELECT MAX(invoice_date::date) as d FROM ${pgIdent(schema)}.invoices)
           SELECT COUNT(*) as txns, ROUND(SUM(i.bill_amount)::numeric, 2) as sales,
                  ROUND(AVG(i.bill_amount)::numeric, 2) as avg_ticket,
                  SUM(CASE WHEN i.is_void THEN 1 ELSE 0 END) as voids,
                  SUM(CASE WHEN i.bill_amount = 0 AND NOT i.is_void THEN 1 ELSE 0 END) as no_sales,
                  l.d::text as report_date
           FROM ${pgIdent(schema)}.invoices i, latest l
           WHERE i.invoice_date::date = l.d AND (i.is_void IS NULL OR i.is_void = false)
           GROUP BY l.d`,
          );
          const row = fbRes.rows[0] || {};
          txns = row.txns;
          sales = row.sales;
          avgTicket = row.avg_ticket;
          voids = row.voids;
          noSales = row.no_sales;
          if (row.report_date) {
            const d = new Date(row.report_date + 'T00:00:00');
            dateLabel = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          }
        }

        if (!txns || txns === '0') continue;

        // Skip if txn count unchanged since last report (no new activity)
        const txnNum = parseInt(txns);
        if (_lastPerfTxns.get(schema) === txnNum) {
          log.debug('[storepulse] Skipping — no new transactions', { schema, txns });
          continue;
        }
        _lastPerfTxns.set(schema, txnNum);

        const title = `${storeName} Performance Update`;
        const body = `${dateLabel} — Sales: $${sales || '0'} | Txns: ${txns || '0'} | Avg: $${avgTicket || '0'} | Voids: ${voids || '0'} | No-Sales: ${noSales || '0'}`;
        const notifId = `perf-${schema}-${Date.now()}`;

        chatDb
          .prepare(
            'INSERT OR IGNORE INTO notifications (id, type, title, body, source, read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
          )
          .run(notifId, 'storepulse.performance', title, body, 'storepulse', Date.now());
        broadcastNotification('storepulse.performance', {
          id: notifId,
          title,
          body,
          source: 'storepulse',
        });
        log.info('[storepulse] Performance report sent', {
          schema,
          storeName,
          txns,
          sales,
          voids,
          noSales,
        });
      }
    } catch (err) {
      log.warn('[storepulse] Performance report failed', { error: err.message });
    }
  }, 1800000); // 30 minutes

  // ── StorePulse instant alert watcher (per-store, async via cortexPool) ───────
  let lastAlertCheck = Date.now();
  setInterval(async () => {
    try {
      const schemas = await getStoreSchemas();
      if (!schemas.length) {
        lastAlertCheck = Date.now();
        return;
      }
      const storeNames = await resolveStoreNames(schemas);

      const sinceDate = new Date(lastAlertCheck - 120000).toISOString();

      for (const schema of schemas) {
        const storeName = storeNames.get(schema);
        const { rows } = await cortexPool.query(
          `SELECT invoice_no, invoice_date, cashier_name, bill_amount, is_void
         FROM ${pgIdent(schema)}.invoices
         WHERE (is_void = true OR bill_amount = 0 OR bill_amount < 0)
           AND invoice_date >= $1 AND invoice_date >= CURRENT_DATE
         ORDER BY invoice_date DESC LIMIT 10`,
          [sinceDate],
        );

        for (const row of rows) {
          const alertId = `alert-${schema}-${row.invoice_no}-${row.invoice_date}`;
          const existing = chatDb.prepare('SELECT id FROM notifications WHERE id = ?').get(alertId);
          if (existing) continue;

          const type = row.is_void
            ? 'VOID'
            : parseFloat(row.bill_amount) === 0
              ? 'NO-SALE'
              : 'REFUND';
          const severity = type === 'VOID' ? 'warning' : 'info';
          const title = `${type}: ${row.cashier_name || 'Unknown'} — Invoice #${row.invoice_no} (${storeName})`;
          const body = `Amount: $${Math.abs(parseFloat(row.bill_amount) || 0).toFixed(2)} at ${new Date(row.invoice_date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })}`;

          chatDb
            .prepare(
              'INSERT OR IGNORE INTO notifications (id, type, title, body, source, read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
            )
            .run(
              alertId,
              `storepulse.alert.${type.toLowerCase()}`,
              title,
              body,
              'storepulse',
              Date.now(),
            );
          broadcastNotification(`storepulse.alert.${type.toLowerCase()}`, {
            id: alertId,
            title,
            body,
            source: 'storepulse',
            severity,
          });
        }
      }

      lastAlertCheck = Date.now();
    } catch (err) {
      log.warn('[storepulse] Alert watcher failed', { error: err.message });
    }
  }, 60000); // check every 60 seconds
}
startStorePulseWatchers();

// ─── Startup dependency health check (non-blocking) ─────────────────────────
function checkStartupDeps() {
  setTimeout(async () => {
    const requireShreAuth = process.env.SHRE_CHAT_REQUIRE_SHRE_AUTH === 'true';
    const deps = [
      { name: 'shre-router', url: `${serviceUrl('shre-router')}/health`, critical: true },
      { name: 'shre-auth', url: `${serviceUrl('shre-auth')}/health`, critical: requireShreAuth },
      { name: 'shre-tasks', url: `${taskServiceUrl()}/health`, critical: false },
      { name: 'shre-fleet', url: `${serviceUrl('shre-fleet')}/health`, critical: false },
    ];
    const results = [];
    for (const dep of deps) {
      try {
        const r = await fetch(dep.url, { signal: AbortSignal.timeout(3000) });
        results.push({ ...dep, ok: r.ok });
      } catch {
        results.push({ ...dep, ok: false });
      }
    }
    const up = results.filter((r) => r.ok).map((r) => r.name);
    const critDown = results.filter((r) => !r.ok && r.critical).map((r) => r.name);
    const optDown = results.filter((r) => !r.ok && !r.critical).map((r) => r.name);
    if (up.length > 0) log.info(`[startup] UP: ${up.join(', ')}`);
    if (critDown.length > 0) {
      const msg = `[startup] CRITICAL DOWN: ${critDown.join(', ')}`;
      log.warn(`${msg} — chat will not work until started`);
      if (FAIL_FAST_ON_CRITICAL_DEPS) {
        log.error(`${msg} — exiting due to SHRE_CHAT_FAIL_FAST_DEPS=true`);
        process.exit(1);
      }
    }
    if (optDown.length > 0)
      log.info(`[startup] Optional DOWN: ${optDown.join(', ')} — degraded features`);
    if (critDown.length === 0 && optDown.length === 0)
      log.info('[startup] All dependencies healthy');
    if (process.env.DEV_BYPASS_AUTH === 'true')
      log.warn('[startup] DEV_BYPASS_AUTH=true — auth bypassed, do not use in production');
    if (!authSigningKey)
      log.warn(
        '[startup] JWT signing key not found at ~/.shre/auth/signing-key.hex — auth will fail',
      );
  }, 2000);
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────
async function shutdown(signal) {
  log.info(`${signal} received — shutting down gracefully`);
  lifecycle.stopping(signal);

  // Close WebSocket servers
  notifyWss.close();
  termWss.close();

  // Kill all active PTY sessions
  for (const [sessionId, session] of ptySessions.entries()) {
    try {
      if (session.proc && !session.proc.killed) {
        process.kill(session.proc.pid, 'SIGTERM');
        await new Promise((r) => setTimeout(r, 100));
        if (!session.proc.killed) process.kill(session.proc.pid, 'SIGKILL');
      }
    } catch (e) {
      log.debug('[terminal] Failed to kill process on shutdown:', e.message);
    }
  }
  ptySessions.clear();

  // Drain connection pools and shutdown services
  // SQLite WAL checkpoint — flush changes before closing
  if (chatDb) {
    try {
      chatDb.pragma('wal_checkpoint(RESTART)');
      log.info('[chat-db] WAL checkpoint completed on shutdown');
    } catch (err) {
      log.warn('[chat-db] WAL checkpoint failed on shutdown', { error: err.message });
    }
  }

  await Promise.all([
    feedbackPipeline.stop().catch(() => {}),
    eventBus.shutdown().catch(() => {}),
    cortexPool?.end().catch(() => {}),
    chatDb?.close ? Promise.resolve(chatDb.close()) : Promise.resolve(),
  ]);

  (_listenServer || server).close(() => {
    log.info('Server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  if (err.code === 'EADDRINUSE') {
    log.error(`[shre-chat] Port ${PORT} already in use`);
    process.exit(1);
  }
  // Network/stream race conditions are non-fatal — log and continue
  const nonFatalCodes = new Set([
    'ERR_STREAM_WRITE_AFTER_END',
    'ERR_STREAM_DESTROYED',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
    'ERR_HTTP2_INVALID_SESSION',
    'ENOTFOUND',
  ]);
  if (nonFatalCodes.has(err.code)) {
    log.warn('[shre-chat] Non-fatal error (suppressed)', { code: err.code, message: err.message });
    return; // do NOT shutdown — these are benign proxy/network races
  }
  log.error('[shre-chat] Uncaught exception', {}, err);
  // Graceful shutdown — flush sessions before exiting
  shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  log.error('[shre-chat] Unhandled rejection', { reason: String(reason) });
  // Don't exit on unhandled rejections — log and continue
});

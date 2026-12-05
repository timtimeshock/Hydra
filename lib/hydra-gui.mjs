#!/usr/bin/env node
/**
 * Hydra Windows GUI — local web window over the existing daemon.
 * Console operator stays available; this is the clickable front-end.
 */
import './hydra-env.mjs';
import http from 'http';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawn, execFile, spawnSync } from 'child_process';
import { spawnHydraNode } from './hydra-exec.mjs';
import { resolveProject, HYDRA_ROOT } from './hydra-config.mjs';
import { hydraLocalDir } from './hydra-local.mjs';
import { getActiveModel, setActiveModel } from './hydra-agents.mjs';
import { request } from './hydra-utils.mjs';
import { extractAgentAnswer } from './hydra-shared/agent-executor.mjs';
import {
  initConcierge,
  isConciergeAvailable,
  conciergeTurn,
  getConciergeModelLabel,
  setConciergeBaseUrl,
} from './hydra-concierge.mjs';
import {
  parseCouncilPhaseEvents,
  currentPhaseFromEvents,
  buildRunStatus,
  isHeartbeatChunk,
  parseHeartbeatEvent,
  formatHeartbeatLine,
  formatExitCode,
  isForcedExit,
  stripAnsi,
  publicAgentName,
  isCouncilReportLine,
} from './hydra-run-status.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.env.HYDRA_PROJECT = HYDRA_ROOT;
// Local daemon/GUI must work without WAN — never send 127.0.0.1 through a system proxy.
{
  const bypass = '127.0.0.1,localhost,::1';
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const cur = String(process.env[key] || '').trim();
    process.env[key] = cur ? `${cur},${bypass}` : bypass;
  }
}

const GUI_HOST = process.env.HYDRA_GUI_HOST || '127.0.0.1';
const GUI_PORT = Number.parseInt(process.env.HYDRA_GUI_PORT || '4176', 10);
const DAEMON_URL = process.env.AI_ORCH_URL || 'http://127.0.0.1:4173';
const GUI_DIR = path.join(HYDRA_ROOT, 'gui');

const logLines = [];
let logCarry = '';
const MAX_LOG = 400;
const LOG_FILE = path.join(HYDRA_ROOT, 'docs', 'coordination', 'gui-log.txt');
const hiddenAnswerIds = new Set();
const localAnswers = [];
const MAX_LOCAL_ANSWERS = 8;
let job = null;
let liveCliCache = { at: 0, agents: [] };

function noteJobOutput(chunk) {
  if (!job) return;
  if (isHeartbeatChunk(chunk)) {
    job.lastHeartbeatAt = Date.now();
  } else {
    job.lastOutputAt = Date.now();
  }
  const events = parseCouncilPhaseEvents(chunk);

  // Log errors from council phases
  for (const evt of events) {
    if (evt.action === 'complete' && evt.ok === false) {
      const agent = publicAgentName(evt.agent || '?');
      const phase = evt.phase || '?';
      const error = evt.errorDetail || evt.error || 'Unknown error';
      const cat = evt.errorCategory ? `[${evt.errorCategory}] ` : '';
      appendLog(`✗ ${agent} ${phase}: ${cat}${error.slice(0, 150)}`);
    }
  }

  const phase = currentPhaseFromEvents(events);
  if (phase?.agent) {
    job.currentAgent = phase.agent;
    job.currentPhase = phase.phase || job.currentPhase || '';
    if (phase.round) job.currentRound = phase.round;
  }
}

function formatLogPart(part) {
  const text = stripAnsi(part).replace(/\r/g, '').trimEnd();
  if (!text.trim()) return '';
  if (/^\s*\{/.test(text) && /"type"\s*:\s*"council_/.test(text)) return '';
  const hb = parseHeartbeatEvent(text);
  if (hb) return formatHeartbeatLine(hb);
  if (isCouncilReportLine(text)) return '';
  return text.replace(/\b[Oo]pus\b/g, 'Copilot').replace(/\bOPUS\b/g, 'Copilot');
}

function presentStoredLogLine(line) {
  const match = String(line || '').match(/^(\[[^\]]+\]\s*)([\s\S]*)$/);
  const prefix = match?.[1] || '';
  const body = match?.[2] ?? line;
  const cleaned = formatLogPart(body);
  if (!cleaned) return '';
  return `${prefix}${cleaned}`;
}

function savePersistedLog() {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.writeFileSync(LOG_FILE, logLines.join('\n') + (logLines.length ? '\n' : ''), 'utf8');
  } catch {
    /* disk full / lock */
  }
}

function loadPersistedLog() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const raw = fs.readFileSync(LOG_FILE, 'utf8').replace(/\r/g, '');
    const lines = raw.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-MAX_LOG);
    const cleaned = lines.map(presentStoredLogLine).filter(Boolean);
    logLines.push(...cleaned);
    if (cleaned.length !== lines.length) savePersistedLog();
  } catch {
    /* missing / unreadable */
  }
}

function pushLogLine(cleaned) {
  if (!cleaned) return false;
  logLines.push(`[${new Date().toLocaleTimeString('cs-CZ')}] ${cleaned}`);
  if (logLines.length > MAX_LOG) logLines.splice(0, logLines.length - MAX_LOG);
  return true;
}

function appendLog(line) {
  const text = stripAnsi(String(line || '')).replace(/\r/g, '');
  if (!text && !logCarry) return;
  const parts = (logCarry + text).split('\n');
  logCarry = parts.pop() ?? '';
  let changed = false;
  for (const part of parts) {
    if (pushLogLine(formatLogPart(part))) changed = true;
  }
  if (changed) savePersistedLog();
}

function flushLog() {
  if (!logCarry.trim()) {
    logCarry = '';
    return;
  }
  const cleaned = formatLogPart(logCarry);
  logCarry = '';
  if (pushLogLine(cleaned)) savePersistedLog();
}

function listLiveAgentClis() {
  const now = Date.now();
  if (now - liveCliCache.at < 2500) return Promise.resolve(liveCliCache.agents);
  if (process.platform !== 'win32') {
    liveCliCache = { at: now, agents: [] };
    return Promise.resolve([]);
  }
  // This PC often runs bun-built claude.exe (~/.local/bin), not npm @anthropic-ai/claude.
  const ps = [
    "Get-CimInstance Win32_Process |",
    "Where-Object { $_.CommandLine -match 'gemini\\.js|@openai/codex|codex\\.exe|@anthropic-ai/claude|claude\\.exe|(?:^|\\s)claude\\s+-p|copilot\\.exe|agent\\.exe' } |",
    "ForEach-Object {",
    "  if ($_.CommandLine -match 'gemini\\.js') { 'gemini' }",
    "  elseif ($_.CommandLine -match '@openai/codex|codex\\.exe') { 'codex' }",
    "  elseif ($_.CommandLine -match 'copilot\\.exe') { 'opus' }",
    "  elseif ($_.CommandLine -match 'agent\\.exe' -and $_.CommandLine -match '--mode') { 'opus' }",
    "  elseif ($_.CommandLine -match '@anthropic-ai/claude|claude\\.exe|(?:^|\\s)claude\\s+-p') { 'claude' }",
    "}",
  ].join(' ');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 200_000,
    }, (err, stdout) => {
      const agents = [];
      if (!err) {
        for (const name of String(stdout || '').split(/\r?\n/)) {
          const n = name.trim().toLowerCase();
          if (n && !agents.includes(n)) agents.push(n);
        }
      }
      liveCliCache = { at: Date.now(), agents };
      resolve(agents);
    });
  });
}

async function daemonJson(method, route, body) {
  return request(method, DAEMON_URL, route, body, { timeoutMs: 4_000 });
}

async function daemonHealthy(timeoutMs = 1_500) {
  try {
    const res = await fetch(`${DAEMON_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return Boolean(body?.running ?? body?.ok ?? true);
  } catch {
    return false;
  }
}

/** Prevent parallel daemon spawn storms after reboot / crash. */
let ensureDaemonInFlight = null;
let lastEnsureAttemptAt = 0;

async function ensureDaemon() {
  if (await daemonHealthy()) return true;
  if (ensureDaemonInFlight) return ensureDaemonInFlight;

  const now = Date.now();
  if (now - lastEnsureAttemptAt < 2_500) return false;
  lastEnsureAttemptAt = now;

  ensureDaemonInFlight = (async () => {
    const project = resolveProject({ skipValidation: true });
    appendLog('Starting daemon…');
    const spawnLog = path.join(project.coordDir || path.join(HYDRA_ROOT, 'docs', 'coordination'), 'daemon-spawn.log');
    try { fs.mkdirSync(path.dirname(spawnLog), { recursive: true }); } catch { /* ignore */ }

    let child;
    try {
      const out = fs.openSync(spawnLog, 'a');
      child = spawnHydraNode(path.join(HYDRA_ROOT, 'lib', 'orchestrator-daemon.mjs'), ['start'], {
        cwd: process.env.HYDRA_PROJECT || project.projectRoot,
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
        env: {
          ...process.env,
          HYDRA_PROJECT: process.env.HYDRA_PROJECT || project.projectRoot,
          NO_PROXY: process.env.NO_PROXY || '127.0.0.1,localhost,::1',
          no_proxy: process.env.no_proxy || process.env.NO_PROXY || '127.0.0.1,localhost,::1',
        },
      });
      child.unref();
      child.on('exit', (code, signal) => {
        if (code && code !== 0) {
          appendLog(`Daemon spawn exited early (code ${code}${signal ? `, ${signal}` : ''}) — see daemon-spawn.log`);
        }
      });
      child.on('error', (err) => {
        appendLog(`Daemon spawn error: ${err.message}`);
      });
    } catch (err) {
      appendLog(`Daemon spawn failed: ${err.message}`);
      return false;
    }

    // Cold boot after reboot: Node + first listen can exceed 8s
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await daemonHealthy()) {
        appendLog('Daemon running');
        return true;
      }
      if (child.exitCode != null && child.exitCode !== 0) {
        appendLog(`Daemon failed to stay up (exit ${child.exitCode})`);
        return false;
      }
    }
    appendLog('Daemon se nespustil včas — GUI zkusí znovu samo.');
    return false;
  })();

  try {
    return await ensureDaemonInFlight;
  } finally {
    ensureDaemonInFlight = null;
  }
}

/** Non-blocking retry when snapshot sees daemon down. */
function kickEnsureDaemon() {
  if (ensureDaemonInFlight) return;
  ensureDaemon().catch(() => {});
}

/** Cached WAN probe — GUI stays up either way; agents need this true. */
let internetCache = { at: 0, ok: null };
function probeInternet(timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443 }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => resolve(false));
  });
}
async function getInternetOk() {
  if (Date.now() - internetCache.at < 20_000 && internetCache.ok !== null) {
    return internetCache.ok;
  }
  const ok = await probeInternet();
  internetCache = { at: Date.now(), ok };
  return ok;
}

function sendJson(res, code, data) {
  const raw = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function collectAnswers(state) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  return tasks.slice(-8).reverse().map((t) => {
    const results = Array.isArray(t.results) ? t.results : [];
    const last = results[results.length - 1] || {};
    const parts = [];
    for (const result of results) {
      const text = extractAgentAnswer(result.output || '');
      if (text && !parts.includes(text)) parts.push(text);
    }
    return {
      id: t.id,
      title: t.title || '',
      status: t.status,
      agent: last.agent || t.owner || '',
      answer: parts.join('\n\n'),
    };
  }).filter((row) => row.answer || row.status === 'done');
}

function extractJsonObject(text, start) {
  if (text[start] !== '{') return '';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

function parseCouncilPayload(raw) {
  const text = String(raw || '');
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf('{', from);
    if (at < 0) return null;
    const slice = extractJsonObject(text, at);
    if (slice.includes('"report"')) {
      try {
        const obj = JSON.parse(slice);
        if (obj?.report) return obj;
      } catch { /* keep scanning */ }
    }
    from = at + 1;
  }
  return null;
}

function councilSentence(entry) {
  const parsed = entry?.parsed && typeof entry.parsed === 'object' ? entry.parsed : {};
  const raw = [parsed.view, parsed.critique, parsed.consensus, parsed.decision?.summary]
    .find((value) => typeof value === 'string' && value.trim() && !value.trim().startsWith('{') && !value.trim().startsWith('```'));
  const sentence = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!sentence) return '';
  return sentence.length > 500 ? `${sentence.slice(0, 500)}…` : sentence;
}

export function extractCouncilAnswer(raw) {
  const payload = parseCouncilPayload(raw);
  const report = payload?.report;
  if (!report) {
    const plain = extractAgentAnswer(raw);
    const text = String(plain || '').trim();
    if (!text || text.startsWith('{') || text.includes('"transcript"')) return '';
    return text;
  }
  const transcript = Array.isArray(report.transcript) ? report.transcript : [];
  const lines = ['Hotovo.'];
  for (const entry of transcript) {
    if (!entry) continue;
    const name = publicAgentName(entry.agent || '');
    const phase = entry.phase || '';
    if (entry.ok === false) {
      const err = String(entry.error || 'selhalo').split('\n')[0].slice(0, 240);
      lines.push(`${name} · ${phase}: selhalo — ${err}`);
      continue;
    }
    const sentence = councilSentence(entry);
    lines.push(sentence ? `${name} · ${phase}: ${sentence}` : `${name} · ${phase}: hotovo`);
  }
  const decision = report.finalDecision && typeof report.finalDecision === 'object' ? report.finalDecision : {};
  const summary = String(decision.summary || report.consensus || '').replace(/\s+/g, ' ').trim();
  if (summary && !summary.startsWith('{')) lines.push(`Rozhodnutí: ${summary}`);
  const implementation = [...transcript].reverse().find((entry) => entry?.phase === 'implement') || {};
  const parsed = implementation.parsed && typeof implementation.parsed === 'object' ? implementation.parsed : {};
  const changedPaths = parsed.changed_paths || parsed.changedPaths || parsed.files_changed || parsed.filesChanged || [];
  const paths = Array.isArray(changedPaths) ? changedPaths.filter((value) => typeof value === 'string') : [];
  if (paths.length) lines.push(`Změněné soubory:\n${paths.map((file) => `- ${file}`).join('\n')}`);
  const warn = transcript.map((entry) => entry?.parsed?.projectRootWarning).find((value) => typeof value === 'string' && value.trim());
  if (warn) lines.push(warn);
  return lines.join('\n');
}

function addLocalAnswer(answer) {
  if (!answer?.answer) return;
  localAnswers.unshift(answer);
  if (localAnswers.length > MAX_LOCAL_ANSWERS) localAnswers.length = MAX_LOCAL_ANSWERS;
}

function writePromptFile(text) {
  const file = path.join(os.tmpdir(), `hydra-gui-prompt-${Date.now()}-${process.pid}.txt`);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function startJob(kind, scriptName, extraArgs, promptText) {
  if (job) {
    throw new Error('Už běží úloha: ' + job.kind);
  }
  const projectRoot = process.env.HYDRA_PROJECT || resolveProject({ skipValidation: true }).projectRoot;
  const promptFile = writePromptFile(promptText);
  const args = [`promptFile=${promptFile}`, ...extraArgs];
  appendLog(`▶ ${kind} (${promptText.length} znaků, soubor)`);
  const child = spawnHydraNode(path.join(HYDRA_ROOT, 'lib', scriptName), args, {
    cwd: projectRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HYDRA_PROJECT: projectRoot },
  });
  job = {
    kind,
    startedAt: Date.now(),
    lastOutputAt: Date.now(),
    lastHeartbeatAt: 0,
    currentAgent: null,
    currentPhase: '',
    currentRound: null,
    child,
    stdout: '',
    promptFile,
    stopped: false,
    lastHangLogAt: 0,
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (d) => {
    job?.stdout !== undefined && (job.stdout += d);
    noteJobOutput(d);
    appendLog(d);
  });
  child.stderr?.on('data', (d) => {
    noteJobOutput(d);
    appendLog(d);
  });
  child.on('close', async (code) => {
    flushLog();
    const finishedJob = job;
    const stopped = Boolean(finishedJob?.stopped) || isForcedExit(code);
    job = null;
    if (finishedJob?.promptFile) {
      try { fs.unlinkSync(finishedJob.promptFile); } catch { /* temp */ }
    }
    if (stopped) {
      appendLog(`■ ${kind} zastaveno (${formatExitCode(code)})`);
      appendLog('Council byl zastaven — žádná hotová odpověď.');
      return;
    }
    appendLog(`■ ${kind} skončilo (kód ${formatExitCode(code)})`);
    if (kind === 'council') {
      const answer = extractCouncilAnswer(finishedJob?.stdout || '');
      if (answer) {
        addLocalAnswer({
          id: `council-${Date.now()}`,
          title: 'Hydra Council',
          status: code === 0 ? 'done' : 'failed',
          agent: 'council',
          answer,
        });
        appendLog(`Odpověď Council: ${answer}`);
        return;
      }
    }
    try {
      const packed = await daemonJson('GET', '/state');
      const latest = collectAnswers(packed?.state)[0];
      if (latest?.answer) {
        appendLog(`Odpověď ${latest.agent || ''} ${latest.id}: ${latest.answer}`);
      } else if (kind === 'council') {
        appendLog('Council skončil bez čitelné odpovědi.');
      } else {
        // Dispatch workers already log ✓/✗ per task; /state may lag — don't lie.
        const out = finishedJob?.stdout || '';
        if (!/completed|✓/i.test(out)) {
          appendLog('Dispatch skončil bez čitelné odpovědi.');
        }
      }
    } catch {
      /* ignore */
    }
  });
  child.on('error', (err) => {
    appendLog(`✗ ${kind}: ${err.message}`);
    if (job?.promptFile) {
      try { fs.unlinkSync(job.promptFile); } catch { /* temp */ }
    }
    job = null;
  });
}

function killJobTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Validate a GUI model-menu save. Does not write config.
 * @returns {{ok: true, agent: string, model: string} | {ok: false, error: string}}
 */
export function parseModelUpdate(body) {
  const agent = String(body?.agent || '').toLowerCase();
  if (!['claude', 'opus', 'codex'].includes(agent)) {
    return { ok: false, error: 'Neznámý agent' };
  }
  const model = String(body?.model || '').trim();
  if (!/^[\w.:-]{1,80}$/.test(model)) {
    return { ok: false, error: 'Neznámý model' };
  }
  return { ok: true, agent, model };
}

/** True if a CLI binary is on PATH. Auth method is irrelevant. */
function cliOnPath(name) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const result = spawnSync(cmd, [name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return result.status === 0 && Boolean((result.stdout || '').trim());
  } catch {
    return false;
  }
}

function diagnoseNamedCli(id, command, nameKey, okKey, missingKey, pathHas) {
  if (pathHas(command)) {
    return { id, nameKey, detailKey: okKey, ok: true };
  }
  return { id, nameKey, detailKey: missingKey, ok: false };
}

/**
 * Diagnostics shown in the GUI. Copilot is the critique CLI; Gemini stays
 * as an explicit skip because Council does not call it.
 */
export function buildDiagnostics(pathHas = cliOnPath) {
  return [
    diagnoseNamedCli('claude', 'claude', 'diagNameClaude', 'diagClaudeOk', 'diagClaudeMissing', pathHas),
    diagnoseNamedCli('copilot', 'copilot', 'diagNameCopilot', 'diagCopilotOk', 'diagCopilotMissing', pathHas),
    diagnoseNamedCli('codex', 'codex', 'diagNameCodex', 'diagCodexOk', 'diagCodexMissing', pathHas),
    {
      id: 'gemini',
      nameKey: 'diagNameGemini',
      detailKey: 'diagGeminiSkip',
      ok: true,
      skip: true,
    },
  ];
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/snapshot') {
    let health = null;
    let summary = null;
    let session = null;
    try { health = await daemonJson('GET', '/health'); } catch { /* down */ }
    if (!health?.running) kickEnsureDaemon();
    try { summary = await daemonJson('GET', '/summary'); } catch { /* down */ }
    try { session = await daemonJson('GET', '/session/status'); } catch { /* down */ }
    let answers = [];
    try {
      const packed = await daemonJson('GET', '/state');
      answers = collectAnswers(packed?.state).filter((row) => !hiddenAnswerIds.has(row.id));
    } catch { /* down */ }
    answers = [...localAnswers, ...answers].filter((row) => !hiddenAnswerIds.has(row.id));
    const agents = { claude: 'idle', opus: 'idle', codex: 'idle' };
    const inProgress = session?.inProgressTasks || [];
    for (const t of inProgress) {
      const owner = String(t.owner || '').toLowerCase();
      if (agents[owner] !== undefined) agents[owner] = 'working';
    }
    if (job && !job.currentAgent) {
      const phase = currentPhaseFromEvents(parseCouncilPhaseEvents(logLines.join('\n')));
      if (phase?.agent) {
        job.currentAgent = phase.agent;
        job.currentPhase = phase.phase || '';
        job.currentRound = phase.round || job.currentRound;
      }
    }
    const liveClis = job ? await listLiveAgentClis() : [];
    const runStatus = buildRunStatus({ daemon: Boolean(health?.running), job, liveClis });
    if (job && runStatus.level === 'hanging' && !job.stopped) {
      const now = Date.now();
      if (!job.lastHangLogAt || now - job.lastHangLogAt >= 30_000) {
        job.lastHangLogAt = now;
        appendLog(`⚠ VISÍ — ${runStatus.detail}`);
      }
    }
    if (job) {
      const who = runStatus.agent;
      if (who && agents[who] !== undefined) {
        agents[who] = runStatus.level === 'hanging' ? 'hanging' : 'working';
      }
    }
    const suggestions = session?.agentSuggestions || {};
    for (const [name, info] of Object.entries(suggestions)) {
      if (info?.action === 'resolve_blocker') agents[name] = 'error';
    }
    const tasks = (summary?.summary?.openTasks || []).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      owner: t.owner,
    }));
    if (job && !runStatus.agent) {
      const mark = runStatus.level === 'hanging' ? 'hanging' : 'working';
      for (const t of tasks) {
        const owner = String(t.owner || '').toLowerCase();
        if (agents[owner] === 'idle') agents[owner] = mark;
      }
    }
    const internetOk = internetCache.ok === null
      ? await getInternetOk()
      : internetCache.ok;
    if (Date.now() - internetCache.at > 20_000) {
      getInternetOk().catch(() => {});
    }
    sendJson(res, 200, {
      daemon: Boolean(health?.running),
      hydraRoot: HYDRA_ROOT,
      project: health?.project || resolveProject({ skipValidation: true }).projectName,
      projectRoot: health?.projectRoot || process.env.HYDRA_PROJECT || '',
      localGui: true,
      internetOk,
      agentsNeedInternet: true,
      models: {
        ...(health?.models || {}),
        claude: getActiveModel('claude') || health?.models?.claude,
        opus: getActiveModel('opus') || 'auto',
        codex: getActiveModel('codex') || health?.models?.codex,
      },
      concierge: isConciergeAvailable() ? getConciergeModelLabel() : null,
      job: job ? {
        kind: job.kind,
        elapsedMs: Date.now() - job.startedAt,
        silentMs: Date.now() - (job.lastOutputAt || job.startedAt),
        agent: job.currentAgent,
        phase: job.currentPhase,
      } : null,
      runStatus,
      agents,
      tasks,
      answers,
      log: logLines.slice(-120),
    });
    return;
  }

  if (req.method === 'POST' && route === '/api/chat') {
    const body = await readBody(req);
    const text = String(body.prompt || '').trim();
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'Prázdný prompt' });
      return;
    }
    if (!isConciergeAvailable()) {
      sendJson(res, 400, { ok: false, error: 'Concierge nemá API klíč' });
      return;
    }
    appendLog(`Chat: ${text}`);
    try {
      initConcierge();
      setConciergeBaseUrl(DAEMON_URL);
      const result = await conciergeTurn(text, {});
      appendLog(result.response || '');
      if (result.response) {
        addLocalAnswer({
          id: `chat-${Date.now()}`,
          title: text.slice(0, 80),
          status: 'done',
          agent: 'chat',
          answer: result.response,
        });
      }
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      appendLog(`Chat error: ${err.message}`);
      sendJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/run') {
    const body = await readBody(req);
    const text = String(body.prompt || '').trim();
    const mode = String(body.mode || 'auto');
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'Prázdný prompt' });
      return;
    }
    try {
      if (mode === 'council') {
        startJob('council', 'hydra-council.mjs', ['publish=true', 'emit=json', 'fresh=true'], text);
      } else if (mode === 'one') {
        const agent = String(body.agent || '').toLowerCase();
        if (!['claude', 'opus', 'codex'].includes(agent)) {
          sendJson(res, 400, { ok: false, error: 'Neznámý agent' });
          return;
        }
        const model = String(body.model || '').trim();
        if (model && !/^[\w.:-]{1,80}$/.test(model)) {
          sendJson(res, 400, { ok: false, error: 'Neznámý model' });
          return;
        }
        if (model) setActiveModel(agent, model);
        startJob('one', 'hydra-operator.mjs', ['mode=handoff', `agents=${agent}`, `url=${DAEMON_URL}`], text);
      } else {
        startJob('dispatch', 'hydra-operator.mjs', ['mode=auto', `url=${DAEMON_URL}`], text);
      }
      const kind = mode === 'council' ? 'council' : mode === 'one' ? 'one' : 'dispatch';
      sendJson(res, 200, { ok: true, kind });
    } catch (err) {
      sendJson(res, 409, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/model') {
    const body = await readBody(req);
    const parsed = parseModelUpdate(body);
    if (!parsed.ok) {
      sendJson(res, 400, parsed);
      return;
    }
    try {
      const model = setActiveModel(parsed.agent, parsed.model);
      sendJson(res, 200, { ok: true, agent: parsed.agent, model });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/stop') {
    try {
      let stopped = false;
      let stoppedKind = null;
      // Stop running job (council/dispatch)
      if (job?.child) {
        stoppedKind = job.kind;
        try {
          job.stopped = true;
          killJobTree(job.child);
          appendLog(`⏹ Zastavuji běžící ${stoppedKind}…`);
          stopped = true;
        } catch (killErr) {
          appendLog(`⚠ Chyba při zastavení: ${killErr.message}`);
        }
      }
      // Cancel in-progress tasks
      const { state } = await daemonJson('GET', '/state');
      let cancelled = 0;
      for (const t of state.tasks || []) {
        if (t.status === 'in_progress' || t.status === 'todo') {
          await daemonJson('POST', '/task/update', {
            taskId: t.id,
            status: 'cancelled',
            notes: 'stopped from Hydra GUI',
          });
          cancelled++;
        }
      }
      appendLog(`✓ Zastaveno: ${stopped ? stoppedKind : 'žádný job'}, ${cancelled} úloh zrušeno`);
      sendJson(res, 200, { ok: true, stopped, cancelled });
    } catch (err) {
      appendLog(`✗ Stop error: ${err.message}`);
      sendJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/clear') {
    try {
      const { state } = await daemonJson('GET', '/state');
      let cancelled = 0;
      for (const t of state.tasks || []) {
        if (!['done', 'cancelled'].includes(t.status)) {
          await daemonJson('POST', '/task/update', {
            taskId: t.id,
            status: 'cancelled',
            notes: 'cleared from Hydra GUI',
          });
          cancelled++;
        }
      }
      for (const h of state.handoffs || []) {
        if (!h.acknowledgedAt) {
          await daemonJson('POST', '/handoff/ack', {
            handoffId: h.id,
            agent: String(h.to || 'human').toLowerCase(),
          });
        }
      }
      await daemonJson('POST', '/state/archive', {});
      appendLog(`Vyčištěno: ${cancelled} úloh`);
      sendJson(res, 200, { ok: true, cancelled });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/answers/hide') {
    const body = await readBody(req);
    const id = String(body.id || '').trim();
    if (id) hiddenAnswerIds.add(id);
    sendJson(res, 200, { ok: true, hidden: [...hiddenAnswerIds] });
    return;
  }

  if (req.method === 'POST' && route === '/api/answers/clear') {
    for (const row of localAnswers) hiddenAnswerIds.add(row.id);
    try {
      const packed = await daemonJson('GET', '/state');
      for (const row of collectAnswers(packed?.state)) {
        if (row.id) hiddenAnswerIds.add(row.id);
      }
    } catch {
      /* hide nothing extra */
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && route === '/api/answers/local') {
    const body = await readBody(req);
    const answer = String(body.answer || '').trim();
    if (!answer) {
      sendJson(res, 400, { ok: false, error: 'Prázdná odpověď' });
      return;
    }
    addLocalAnswer({
      id: `local-${Date.now()}`,
      title: String(body.title || 'Poznámka').slice(0, 120),
      status: 'done',
      agent: String(body.agent || 'system').slice(0, 40),
      answer,
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && route === '/api/log/clear') {
    logLines.length = 0;
    appendLog('Log vymazán');
    savePersistedLog();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && route === '/api/daemon/ensure') {
    const ok = await ensureDaemon();
    sendJson(res, 200, { ok, daemon: ok });
    return;
  }

  if (req.method === 'GET' && route === '/api/local-status') {
    const addon = path.join(__dirname, 'hydra-local-gauge.mjs');
    if (!fs.existsSync(addon)) {
      sendJson(res, 404, { ok: false });
      return;
    }
    try {
      const mod = await import(pathToFileURL(addon).href);
      sendJson(res, 200, await mod.localStatus());
    } catch {
      sendJson(res, 200, { ok: false });
    }
    return;
  }

  if (req.method === 'GET' && route === '/api/diagnostics') {
    const results = buildDiagnostics();
    const allOk = results.filter((r) => !r.skip).every((r) => r.ok);
    sendJson(res, 200, { ok: true, allOk, results });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Unknown API route' });
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${GUI_HOST}:${GUI_PORT}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const filePath = path.normalize(path.join(GUI_DIR, rel));
      if (!filePath.startsWith(GUI_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (rel === 'index.html' && fs.existsSync(path.join(GUI_DIR, 'local.js'))) {
        const html = fs.readFileSync(filePath, 'utf8').replace(
          '</body>',
          '<script src="local.js"></script>\n</body>',
        );
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }
      serveFile(res, filePath);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });
}

function findAppBrowser() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export function openWindow(pageUrl = `http://${GUI_HOST}:${GUI_PORT}/`) {
  const browser = findAppBrowser();
  if (browser) {
    // Local app window — don't wait on Edge/Chrome background online services.
    spawn(browser, [
      `--app=${pageUrl}`,
      '--new-window',
      '--window-size=1180,820',
      '--no-first-run',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-features=TranslateUI',
    ], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    }).unref();
    return;
  }
  spawn('cmd', ['/c', 'start', '', pageUrl], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
  }).unref();
}

export async function startGui({ open = true } = {}) {
  hydraLocalDir();
  loadPersistedLog();
  const pageUrl = `http://${GUI_HOST}:${GUI_PORT}/?v=12`;
  const ok = await ensureDaemon();
  if (!ok) appendLog('Daemon se nespustil — GUI poběží a bude daemon znovu zkoušet.');
  if (isConciergeAvailable()) {
    try { initConcierge(); setConciergeBaseUrl(DAEMON_URL); } catch { /* optional */ }
  }
  const server = createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(GUI_PORT, GUI_HOST, resolve);
    });
    appendLog(`GUI ${pageUrl}`);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      appendLog('GUI už běží — otevírám okno');
    } else {
      throw err;
    }
  }
  if (open && process.env.HYDRA_GUI_NO_OPEN !== '1') openWindow(pageUrl);
  return pageUrl;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  startGui().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

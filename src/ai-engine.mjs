import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { GoogleGenAI } from '@google/genai';
import { loadAppConfig } from './store.mjs';

const IS_WIN = process.platform === 'win32';
const DETECTION_TTL_MS = 60_000;

let cachedDetection = null;
let cachedDetectionAt = 0;

export const SUPPORTED_CLI_IDS = ['codex', 'cursor', 'claude', 'gemini-cli', 'agy'];
export const VALID_AI_PROVIDERS = ['auto', 'gemini-api', ...SUPPORTED_CLI_IDS];

// ---------- Helpers ----------

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJsonSafe(p) {
  try {
    if (!fileExists(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function findInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      if (fileExists(full)) return full;
    }
  }
  return '';
}

function firstExistingFile(paths) {
  for (const p of paths) {
    if (fileExists(p)) return p;
  }
  return '';
}

function resolveCursorAgentNodeEntry() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const baseDir = path.join(localAppData, 'cursor-agent');
  if (fileExists(path.join(baseDir, 'node.exe')) && fileExists(path.join(baseDir, 'index.js'))) {
    return {
      nodeExe: path.join(baseDir, 'node.exe'),
      indexJs: path.join(baseDir, 'index.js'),
      displayPath: path.join(baseDir, 'agent.cmd')
    };
  }
  const versionsDir = path.join(baseDir, 'versions');
  if (!dirExists(versionsDir)) return null;
  try {
    const dirs = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i.test(d.name))
      .map(d => d.name)
      .sort((a, b) => {
        const score = (s) => {
          const [y, m, day] = s.split('-')[0].split('.');
          return Number(`${y}${String(m).padStart(2, '0')}${String(day).padStart(2, '0')}`);
        };
        return score(b) - score(a);
      });
    for (const ver of dirs) {
      const nodeExe = path.join(versionsDir, ver, 'node.exe');
      const indexJs = path.join(versionsDir, ver, 'index.js');
      if (fileExists(nodeExe) && fileExists(indexJs)) {
        return {
          nodeExe,
          indexJs,
          displayPath: fileExists(path.join(baseDir, 'agent.cmd'))
            ? path.join(baseDir, 'agent.cmd')
            : indexJs
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function runQuickSync(cmd, args, timeoutMs = 4000) {
  try {
    const isScript = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
    const res = spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      shell: isScript,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {
      status: res.status ?? -1,
      stdout: String(res.stdout || '').trim(),
      stderr: String(res.stderr || '').trim()
    };
  } catch (err) {
    return { status: -1, stdout: '', stderr: err?.message || String(err) };
  }
}

function spawnCommand({ cmd, args, stdinText = null, timeoutMs = 95_000, cwd = os.tmpdir(), env = process.env }) {
  return new Promise((resolve, reject) => {
    const isScript = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
    const child = spawn(cmd, args, {
      cwd,
      env,
      windowsHide: true,
      shell: isScript,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 1500).unref();
      reject(new Error(`本地 CLI 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }
  });
}

export function extractJsonFromText(rawText) {
  const cleaned = String(rawText || '')
    .replace(/\uFEFF/g, '')
    .trim();

  if (!cleaned) {
    throw new Error('模型未返回有效内容');
  }

  // 1. Direct parse
  try {
    return JSON.parse(cleaned);
  } catch {}

  // 2. Fenced code block ```json ... ```
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {}
  }

  // 3. Balanced outermost JSON object scan
  const start = cleaned.indexOf('{');
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = cleaned.slice(start, i + 1);
            try {
              return JSON.parse(slice);
            } catch {}
            break;
          }
        }
      }
    }
  }

  const preview = cleaned.slice(0, 180).replace(/\s+/g, ' ');
  throw new Error(`返回内容不是合法 JSON：${preview}`);
}

export function maskApiKey(key) {
  const clean = String(key || '').trim();
  if (!clean) return '';
  if (clean.length <= 10) return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

// ---------- Local AI CLI Detectors ----------

function detectCodex() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const binPath = IS_WIN
    ? (firstExistingFile([
        path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        path.join(appData, 'npm', 'codex.cmd')
      ]) || findInPath(['codex.exe', 'codex.cmd']))
    : findInPath(['codex']);

  const authPath = path.join(home, '.codex', 'auth.json');
  const auth = readJsonSafe(authPath);
  const hasToken = Boolean(auth?.tokens?.access_token || auth?.tokens?.id_token || auth?.OPENAI_API_KEY || process.env.OPENAI_API_KEY);
  const authMode = String(auth?.auth_mode || '').toLowerCase();

  let statusText = '未检测到';
  let planLabel = 'ChatGPT Plus / Pro 套餐';
  let accountLabel = '';
  if (binPath) {
    if (hasToken) {
      if (authMode === 'chatgpt') {
        statusText = '已登录 ChatGPT 套餐';
        accountLabel = 'ChatGPT OAuth';
      } else if (auth?.OPENAI_API_KEY || process.env.OPENAI_API_KEY) {
        statusText = '已配置 OpenAI 凭证';
        accountLabel = 'OpenAI API';
      } else {
        statusText = '已登录可用';
      }
    } else {
      statusText = '已安装，未登录（终端运行 codex login）';
    }
  }

  return {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    shortName: 'Codex CLI',
    planLabel,
    installed: Boolean(binPath),
    authenticated: Boolean(binPath && hasToken),
    statusText,
    accountLabel,
    binaryPath: binPath,
    capabilities: { text: true, vision: true, nativeVision: true },
    modelHint: '留空使用 Codex 默认模型（如 gpt-5.4 / o4-mini）'
  };
}

function detectCursor() {
  const home = os.homedir();
  const nodeEntry = IS_WIN ? resolveCursorAgentNodeEntry() : null;
  const binPath = nodeEntry
    ? nodeEntry.displayPath
    : (IS_WIN
        ? findInPath(['cursor-agent.cmd', 'agent.cmd'])
        : findInPath(['cursor-agent', 'agent']));

  let authenticated = false;
  let accountLabel = '';
  let statusText = '未检测到';

  if (binPath) {
    const res = nodeEntry
      ? runQuickSync(nodeEntry.nodeExe, [nodeEntry.indexJs, 'status'], 4500)
      : runQuickSync(binPath, ['status'], 4500);
    const out = `${res.stdout}\n${res.stderr}`;
    const m = out.match(/Logged in as\s+([^\r\n]+)/i);
    if (m && m[1]) {
      authenticated = true;
      accountLabel = m[1].trim();
      statusText = `已登录 ${accountLabel}`;
    } else if (/logged in/i.test(out) || Boolean(process.env.CURSOR_API_KEY)) {
      authenticated = true;
      statusText = '已登录可用';
    } else {
      statusText = '已安装，未登录（终端运行 agent login）';
    }
  }

  return {
    id: 'cursor',
    name: 'Cursor Agent CLI',
    shortName: 'Cursor CLI',
    planLabel: 'Cursor Pro / Ultra 套餐',
    installed: Boolean(binPath),
    authenticated,
    statusText,
    accountLabel,
    binaryPath: binPath,
    _nodeEntry: nodeEntry,
    capabilities: { text: true, vision: true, nativeVision: false },
    modelHint: '留空使用 Cursor 默认快速模型（如 auto / sonnet / gpt-5）'
  };
}

function detectClaude() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const binPath = IS_WIN
    ? (findInPath(['claude.exe', 'claude.cmd']) || firstExistingFile([
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(appData, 'npm', 'claude.cmd'),
        path.join(home, '.bun', 'bin', 'claude.exe')
      ]))
    : (findInPath(['claude']) || firstExistingFile([
        path.join(home, '.local', 'bin', 'claude'),
        '/usr/local/bin/claude'
      ]));

  const claudeJson = readJsonSafe(path.join(home, '.claude.json'));
  const credsJson = readJsonSafe(path.join(home, '.claude', '.credentials.json'));
  const hasAuth = Boolean(
    process.env.ANTHROPIC_API_KEY ||
    credsJson?.claudeAiOauth?.accessToken ||
    claudeJson?.oauthAccount?.emailAddress
  );
  const accountLabel = claudeJson?.oauthAccount?.emailAddress || '';

  let statusText = '未检测到';
  if (binPath) {
    statusText = hasAuth
      ? (accountLabel ? `已登录 ${accountLabel}` : '已登录 Claude 套餐')
      : '已安装，未登录（终端运行 claude login）';
  }

  return {
    id: 'claude',
    name: 'Claude Code CLI',
    shortName: 'Claude CLI',
    planLabel: 'Claude Pro / Max 套餐',
    installed: Boolean(binPath),
    authenticated: Boolean(binPath && hasAuth),
    statusText,
    accountLabel,
    binaryPath: binPath,
    capabilities: { text: true, vision: true, nativeVision: false },
    modelHint: '留空使用默认模型（如 sonnet / haiku）'
  };
}

function detectGeminiCli() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const binPath = IS_WIN
    ? (findInPath(['gemini.exe', 'gemini.cmd']) || firstExistingFile([
        path.join(appData, 'npm', 'gemini.cmd')
      ]))
    : findInPath(['gemini']);

  const oauthCreds = readJsonSafe(path.join(home, '.gemini', 'oauth_creds.json'));
  const hasAuth = Boolean(oauthCreds?.access_token || oauthCreds?.refresh_token || process.env.GEMINI_API_KEY);

  let statusText = '未检测到';
  if (binPath) {
    statusText = hasAuth ? '已登录 Google 账号' : '已安装，未登录（终端运行 gemini 登录）';
  } else if (hasAuth) {
    statusText = '检测到 Google OAuth 凭证，但未安装 gemini CLI';
  }

  return {
    id: 'gemini-cli',
    name: 'Google Gemini CLI',
    shortName: 'Gemini CLI',
    planLabel: 'Google AI 免费 / 订阅额度',
    installed: Boolean(binPath),
    authenticated: Boolean(binPath && hasAuth),
    statusText,
    accountLabel: hasAuth ? 'Google OAuth' : '',
    binaryPath: binPath,
    capabilities: { text: true, vision: true, nativeVision: false },
    modelHint: '留空使用默认模型（如 gemini-2.5-flash）'
  };
}

function detectAgy() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const binPath = IS_WIN
    ? (firstExistingFile([
        path.join(localAppData, 'agy', 'bin', 'agy.exe')
      ]) || findInPath(['agy.exe', 'agy.cmd']))
    : findInPath(['agy']);

  const agyDir = path.join(home, '.gemini', 'antigravity');
  const hasAgyState = dirExists(agyDir) && (
    fileExists(path.join(agyDir, 'user_settings.pb')) ||
    dirExists(path.join(agyDir, 'brain')) ||
    fileExists(path.join(home, '.gemini', 'oauth_creds.json'))
  );

  let statusText = '未检测到';
  if (binPath) {
    statusText = hasAgyState ? '已登录 Antigravity / Google AI' : '已安装，未确认登录状态';
  }

  return {
    id: 'agy',
    name: 'Antigravity CLI (agy)',
    shortName: 'Antigravity CLI',
    planLabel: 'Google AI Pro / Ultra 套餐',
    installed: Boolean(binPath),
    authenticated: Boolean(binPath && hasAgyState),
    statusText,
    accountLabel: hasAgyState ? 'Google AI' : '',
    binaryPath: binPath,
    capabilities: { text: true, vision: true, nativeVision: false },
    modelHint: '默认 gemini-4-carbon-low（可填 flash / neon / sonnet 等）'
  };
}

export function detectLocalAiProviders({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedDetection && (now - cachedDetectionAt) < DETECTION_TTL_MS) {
    return cachedDetection;
  }

  const list = [
    detectCodex(),
    detectCursor(),
    detectClaude(),
    detectGeminiCli(),
    detectAgy()
  ];

  cachedDetection = list;
  cachedDetectionAt = now;
  return list;
}

function sanitizeProviderForClient(p) {
  return {
    id: p.id,
    name: p.name,
    shortName: p.shortName,
    planLabel: p.planLabel,
    installed: p.installed,
    authenticated: p.authenticated,
    statusText: p.statusText,
    accountLabel: p.accountLabel || '',
    binaryPath: p.binaryPath || '',
    capabilities: p.capabilities,
    modelHint: p.modelHint || ''
  };
}

export function pickAutoCli(providers, { hasImage = false } = {}) {
  const ready = providers.filter(p => p.installed && p.authenticated);
  if (ready.length === 0) return null;

  // Prefer native vision + fast CLIs; for text-only, cursor & codex are fastest
  const order = hasImage
    ? ['codex', 'claude', 'gemini-cli', 'cursor', 'agy']
    : ['codex', 'cursor', 'claude', 'gemini-cli', 'agy'];

  for (const id of order) {
    const match = ready.find(p => p.id === id);
    if (match) return match;
  }
  return ready[0];
}

export function getAiRuntimeStatus({ forceDetect = false } = {}) {
  const cfg = loadAppConfig();
  const providers = detectLocalAiProviders({ force: forceDetect });
  const hasGeminiApiKey = Boolean(cfg.geminiApiKey || process.env.GEMINI_API_KEY);
  const hasGeminiBaseUrl = Boolean(cfg.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL);
  const geminiApiReady = hasGeminiApiKey || hasGeminiBaseUrl;

  const selected = VALID_AI_PROVIDERS.includes(cfg.aiProvider) ? cfg.aiProvider : 'auto';
  const autoCli = pickAutoCli(providers, { hasImage: false });

  let effectiveProvider = null;
  if (selected === 'gemini-api') {
    if (geminiApiReady) {
      effectiveProvider = {
        id: 'gemini-api',
        label: hasGeminiBaseUrl && !hasGeminiApiKey ? 'Gemini 自定义中转' : 'Gemini API Key',
        source: 'manual'
      };
    }
  } else if (SUPPORTED_CLI_IDS.includes(selected)) {
    const found = providers.find(p => p.id === selected);
    if (found && found.installed) {
      effectiveProvider = {
        id: found.id,
        label: `${found.shortName} · ${found.planLabel}`,
        authenticated: found.authenticated,
        source: 'manual'
      };
    }
  } else {
    // auto: prefer explicitly configured Gemini API key; otherwise use detected local AI CLI
    if (geminiApiReady) {
      effectiveProvider = {
        id: 'gemini-api',
        label: 'Gemini API Key (自动优先)',
        source: 'auto'
      };
    } else if (autoCli) {
      effectiveProvider = {
        id: autoCli.id,
        label: `${autoCli.shortName} · ${autoCli.planLabel} (自动检测)`,
        authenticated: true,
        source: 'auto'
      };
    }
  }

  return {
    aiProvider: selected,
    aiModel: cfg.aiModel || '',
    hasGeminiApiKey,
    geminiApiKeyPreview: maskApiKey(cfg.geminiApiKey || process.env.GEMINI_API_KEY || ''),
    geminiBaseUrl: cfg.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL || '',
    geminiApiReady,
    effectiveProvider,
    readyCliCount: providers.filter(p => p.installed && p.authenticated).length,
    detectedClis: providers.map(sanitizeProviderForClient)
  };
}

// ---------- Provider Execution Engines ----------

function attachmentExt(mimeType = 'image/jpeg', fileName = '') {
  const fromName = String(fileName || '').toLowerCase().match(/(\.[a-z0-9]{1,8})$/)?.[1];
  if (fromName) return fromName;
  const m = String(mimeType).toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('pdf')) return '.pdf';
  if (m.includes('csv')) return '.csv';
  if (m.includes('spreadsheetml')) return '.xlsx';
  if (m.includes('ms-excel')) return '.xls';
  if (m.includes('text/plain')) return '.txt';
  return '.jpg';
}

function normalizeAttachment({ imageBase64, mimeType, attachment }) {
  if (attachment && attachment.base64) {
    return {
      base64: attachment.base64,
      mimeType: attachment.mimeType || 'application/octet-stream',
      fileName: attachment.fileName || '',
      isImage: String(attachment.mimeType || '').toLowerCase().startsWith('image/')
    };
  }
  if (imageBase64) {
    return {
      base64: imageBase64,
      mimeType: mimeType || 'image/jpeg',
      fileName: '',
      isImage: true
    };
  }
  return null;
}

async function runViaGeminiApi({ systemPrompt, userPrompt, attachment, preferredGeminiModels, temperature, cfg, overrideModel }) {
  const apiKey = cfg.geminiApiKey || process.env.GEMINI_API_KEY || '';
  const baseUrl = cfg.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL || '';

  if (!apiKey && !baseUrl) {
    throw new Error('未配置 Gemini API Key 或中转地址');
  }

  const opts = {};
  if (apiKey) opts.apiKey = apiKey;
  if (baseUrl) opts.httpOptions = { baseUrl };

  const ai = new GoogleGenAI(opts);
  const customModel = String(overrideModel ?? cfg.aiModel ?? '').trim();
  const modelsToTry = customModel
    ? [customModel]
    : (Array.isArray(preferredGeminiModels) && preferredGeminiModels.length > 0
        ? preferredGeminiModels
        : ['gemini-flash-latest', 'gemini-3.8-flash']);

  const combinedText = `${systemPrompt}\n\n${userPrompt}`;
  const contents = attachment
    ? [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: attachment.mimeType || 'image/jpeg', data: attachment.base64 } },
          { text: combinedText }
        ]
      }]
    : combinedText;

  let lastErr = null;
  for (const modelName of modelsToTry) {
    try {
      const result = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          responseMimeType: 'application/json',
          temperature: temperature ?? 0.2
        }
      });
      const parsed = extractJsonFromText(result.text || '');
      return {
        data: parsed,
        provider: 'gemini-api',
        providerLabel: 'Gemini API',
        model: modelName
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Gemini API 调用失败：${lastErr?.message || String(lastErr)}`);
}

async function runViaCli({ cliInfo, systemPrompt, userPrompt, attachment, customModel }) {
  if (!cliInfo || !cliInfo.installed || !cliInfo.binaryPath) {
    throw new Error(`本机未检测到 ${cliInfo?.name || '目标 CLI'}`);
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subledger-ai-'));
  let filePath = '';
  try {
    if (attachment) {
      filePath = path.join(workDir, `input${attachmentExt(attachment.mimeType, attachment.fileName)}`);
      fs.writeFileSync(filePath, Buffer.from(attachment.base64, 'base64'));
    }

    const strictFooter = '重要要求：不要执行任何写操作，不要输出解释性文字或 Markdown 代码块，仅输出严格合法的单个 JSON 对象。';
    let fileInstruction = '';
    if (filePath) {
      if (attachment.isImage) {
        fileInstruction = cliInfo.id === 'codex'
          ? '请直接分析随本次消息附带的图片内容，并严格按要求提取 JSON。'
          : `请先读取并查看本地图片文件 "${filePath}" 的视觉内容，再严格按要求提取 JSON。`;
      } else {
        fileInstruction = `请读取并解析本地账单文件 "${filePath}"（原文件名：${attachment.fileName || path.basename(filePath)}）中的消费支出明细与金额，再严格按要求提取 JSON。`;
      }
    }

    const fullPrompt = [systemPrompt, userPrompt, fileInstruction, strictFooter]
      .filter(Boolean)
      .join('\n\n');

    let rawOutput = '';

    if (cliInfo.id === 'codex') {
      const outFile = path.join(workDir, 'output.txt');
      const args = [
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        '-s', 'read-only',
        '-c', 'model_reasoning_effort="low"',
        '-o', outFile
      ];
      if (customModel) args.push('-m', customModel);
      if (filePath && attachment.isImage) args.push('-i', filePath);
      args.push('-');

      const res = await spawnCommand({
        cmd: cliInfo.binaryPath,
        args,
        stdinText: fullPrompt,
        timeoutMs: 110_000,
        cwd: workDir
      });
      if (fileExists(outFile)) {
        rawOutput = fs.readFileSync(outFile, 'utf8');
      } else {
        rawOutput = res.stdout;
      }
      if (res.code !== 0 && !rawOutput.trim()) {
        throw new Error(res.stderr.trim() || res.stdout.trim() || `codex 退出码 ${res.code}`);
      }
    } else if (cliInfo.id === 'cursor') {
      const baseArgs = ['--print', '--output-format', 'text', '--mode', 'ask'];
      if (customModel) baseArgs.push('--model', customModel);

      const res = cliInfo._nodeEntry
        ? await spawnCommand({
            cmd: cliInfo._nodeEntry.nodeExe,
            args: [cliInfo._nodeEntry.indexJs, ...baseArgs],
            stdinText: fullPrompt,
            timeoutMs: 95_000,
            cwd: workDir
          })
        : await spawnCommand({
            cmd: cliInfo.binaryPath,
            args: baseArgs,
            stdinText: fullPrompt,
            timeoutMs: 95_000,
            cwd: workDir
          });

      rawOutput = res.stdout;
      if (res.code !== 0 && !rawOutput.trim()) {
        throw new Error(res.stderr.trim() || `cursor-agent 退出码 ${res.code}`);
      }
    } else if (cliInfo.id === 'claude') {
      const args = ['-p', '--output-format', 'text', '--no-session-persistence'];
      if (customModel) args.push('--model', customModel);
      if (filePath) args.push('--add-dir', workDir);

      const res = await spawnCommand({
        cmd: cliInfo.binaryPath,
        args,
        stdinText: fullPrompt,
        timeoutMs: 95_000,
        cwd: workDir
      });
      rawOutput = res.stdout;
      if (res.code !== 0 && !rawOutput.trim()) {
        throw new Error(res.stderr.trim() || `claude 退出码 ${res.code}`);
      }
    } else if (cliInfo.id === 'gemini-cli') {
      const args = ['-p', '', '--output-format', 'text'];
      if (customModel) args.push('--model', customModel);

      const res = await spawnCommand({
        cmd: cliInfo.binaryPath,
        args,
        stdinText: fullPrompt,
        timeoutMs: 95_000,
        cwd: workDir
      });
      rawOutput = res.stdout;
      if (res.code !== 0 && !rawOutput.trim()) {
        throw new Error(res.stderr.trim() || `gemini CLI 退出码 ${res.code}`);
      }
    } else if (cliInfo.id === 'agy') {
      const modelToUse = customModel || 'gemini-4-carbon-low';
      const args = [
        '--output-format', 'text',
        '--disable-slash-commands',
        '--effort', 'low',
        '--print-timeout', '120s',
        '--model', modelToUse
      ];
      if (filePath) args.push('--add-dir', workDir);
      args.push('-p', fullPrompt);

      const res = await spawnCommand({
        cmd: cliInfo.binaryPath,
        args,
        timeoutMs: 130_000,
        cwd: workDir
      });
      rawOutput = res.stdout;
      if (res.code !== 0 && !rawOutput.trim()) {
        throw new Error(res.stderr.trim() || `agy 退出码 ${res.code}`);
      }
    } else {
      throw new Error(`不支持的本地 CLI：${cliInfo.id}`);
    }

    const parsed = extractJsonFromText(rawOutput);
    return {
      data: parsed,
      provider: cliInfo.id,
      providerLabel: `${cliInfo.shortName} (${cliInfo.planLabel})`,
      model: customModel || 'CLI 默认'
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}

export async function runAiJsonTask({
  systemPrompt,
  userPrompt,
  imageBase64 = '',
  mimeType = 'image/jpeg',
  attachment = null,
  preferredGeminiModels = ['gemini-flash-latest', 'gemini-3.8-flash'],
  temperature = 0.2,
  overrideProvider = null,
  overrideModel = null
}) {
  const normalizedAttachment = normalizeAttachment({ imageBase64, mimeType, attachment });
  const cfg = loadAppConfig();
  const providers = detectLocalAiProviders();
  const selected = String(overrideProvider || cfg.aiProvider || 'auto').trim() || 'auto';
  const customModel = String(overrideModel ?? cfg.aiModel ?? '').trim();
  const geminiApiReady = Boolean(cfg.geminiApiKey || process.env.GEMINI_API_KEY || cfg.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL);

  // Explicit Gemini API
  if (selected === 'gemini-api') {
    if (!geminiApiReady) {
      const err = new Error('当前已选择「Gemini API Key」模式，但尚未填写密钥。请在右上角「设置与 AI」中填入 API Key 或切换为本机 AI CLI。');
      err.statusCode = 503;
      throw err;
    }
    return await runViaGeminiApi({
      systemPrompt,
      userPrompt,
      attachment: normalizedAttachment,
      preferredGeminiModels,
      temperature,
      cfg,
      overrideModel
    });
  }

  // Explicit local CLI
  if (SUPPORTED_CLI_IDS.includes(selected)) {
    const cliInfo = providers.find(p => p.id === selected);
    if (!cliInfo || !cliInfo.installed) {
      const err = new Error(`本机未检测到 ${cliInfo?.name || selected}，请在「设置与 AI」中重新检测并选择其他可用引擎。`);
      err.statusCode = 503;
      throw err;
    }
    return await runViaCli({
      cliInfo,
      systemPrompt,
      userPrompt,
      attachment: normalizedAttachment,
      customModel
    });
  }

  // Auto mode: Gemini API key if configured -> fallback to authenticated local CLIs in priority order
  const errors = [];

  if (geminiApiReady) {
    try {
      return await runViaGeminiApi({
        systemPrompt,
        userPrompt,
        attachment: normalizedAttachment,
        preferredGeminiModels,
        temperature,
        cfg,
        overrideModel
      });
    } catch (err) {
      errors.push(`Gemini API: ${err.message}`);
    }
  }

  const order = normalizedAttachment?.isImage
    ? ['codex', 'claude', 'gemini-cli', 'cursor', 'agy']
    : ['codex', 'cursor', 'claude', 'gemini-cli', 'agy'];

  const readyClis = order
    .map(id => providers.find(p => p.id === id))
    .filter(p => p && p.installed && p.authenticated);

  if (readyClis.length === 0 && !geminiApiReady) {
    const err = new Error('未检测到已登录的本机 AI CLI，且未配置 Gemini API Key。请点击右上角「设置与 AI」填入密钥或登录本机 AI 套餐 CLI。');
    err.statusCode = 503;
    throw err;
  }

  for (const cliInfo of readyClis) {
    try {
      return await runViaCli({
        cliInfo,
        systemPrompt,
        userPrompt,
        attachment: normalizedAttachment,
        customModel
      });
    } catch (err) {
      errors.push(`${cliInfo.shortName}: ${err.message}`);
    }
  }

  throw new Error(`所有可用 AI 引擎均调用失败：${errors.join('；')}`);
}

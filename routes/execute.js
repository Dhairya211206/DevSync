const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const authenticate = require('../middleware/authenticate');
const pool = require('../db/pool');

const router = express.Router();

const MAX_OUTPUT = 512 * 1024;
const DEFAULT_TIMEOUT_MS = parseInt(process.env.EXEC_TIMEOUT_MS || '10000', 10);
const SANDBOX_DIR = path.join(__dirname, '..', 'temp_sandbox');

console.log('⚡ [execute] Local child-process execution enabled');

const LANGUAGE_CONFIG = {
  javascript: { file: 'main.js' },
  python:     { file: 'main.py' },
  typescript: { file: 'main.ts' },
  java:       { file: 'Main.java' },
  cpp:        { file: 'main.cpp' },
  go:         { file: 'main.go' },
};

function getPythonCommand() {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function createSandboxDir() {
  if (!fs.existsSync(SANDBOX_DIR)) {
    fs.mkdirSync(SANDBOX_DIR, { recursive: true });
  }
  return fs.mkdtempSync(path.join(SANDBOX_DIR, 'ds-'));
}

function runCommand(command, args, options = {}) {
  const {
    cwd,
    stdin = '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    shell = false,
    env = {},
  } = options;

  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(command, args, {
      cwd,
      shell,
      windowsHide: true,
      env: { ...process.env, ...env },
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);

    const append = (chunk, target) => {
      const text = chunk.toString();
      if (target === 'out') {
        stdout += text;
        if (stdout.length > MAX_OUTPUT) {
          stdout = stdout.slice(0, MAX_OUTPUT) + '\n[output truncated]';
          try { child.kill('SIGKILL'); } catch (_) {}
        }
      } else {
        stderr += text;
        if (stderr.length > MAX_OUTPUT) {
          stderr = stderr.slice(0, MAX_OUTPUT) + '\n[stderr truncated]';
        }
      }
    };

    child.stdout?.on('data', (d) => append(d, 'out'));
    child.stderr?.on('data', (d) => append(d, 'err'));

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        output: stdout,
        error: err.code === 'ENOENT'
          ? `Runtime not found: ${command}. Install it and ensure it is on your PATH.`
          : err.message,
        time: Date.now() - start,
        method: 'local',
        sandboxed: false,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const elapsed = Date.now() - start;

      if (timedOut) {
        return resolve({
          output: stdout,
          error: `⏱ Time Limit Exceeded (>${Math.round(timeoutMs / 1000)}s)`,
          time: elapsed,
          method: 'local',
          sandboxed: false,
        });
      }

      let error = '';
      if (code !== 0) {
        error = stderr.trim() || `Process exited with code ${code}`;
      } else if (stderr.trim()) {
        error = stderr;
      }

      resolve({
        output: stdout,
        error,
        time: elapsed,
        method: 'local',
        sandboxed: false,
      });
    });
  });
}

async function executeJavascript(tmpDir, config, stdin, timeoutMs) {
  const file = path.join(tmpDir, config.file);
  return runCommand('node', [file], { cwd: tmpDir, stdin, timeoutMs });
}

async function executePython(tmpDir, config, stdin, timeoutMs) {
  const file = path.join(tmpDir, config.file);
  return runCommand(getPythonCommand(), [file], { cwd: tmpDir, stdin, timeoutMs });
}

async function executeTypescript(tmpDir, config, stdin, timeoutMs) {
  const file = config.file;
  return runCommand('npx', ['--yes', 'ts-node', file], {
    cwd: tmpDir,
    stdin,
    timeoutMs,
    shell: true,
  });
}

async function executeJava(tmpDir, config, stdin, timeoutMs) {
  const compile = await runCommand('javac', [config.file], {
    cwd: tmpDir,
    timeoutMs: Math.min(timeoutMs, 15000),
  });
  if (compile.error && !compile.output) return compile;

  return runCommand('java', ['Main'], { cwd: tmpDir, stdin, timeoutMs });
}

async function executeCpp(tmpDir, config, stdin, timeoutMs) {
  const outName = process.platform === 'win32' ? 'main.exe' : 'main';
  const compile = await runCommand('g++', ['-O2', '-o', outName, config.file], {
    cwd: tmpDir,
    timeoutMs: Math.min(timeoutMs, 15000),
  });
  if (compile.error && !compile.output) return compile;

  return runCommand(path.join(tmpDir, outName), [], { cwd: tmpDir, stdin, timeoutMs });
}

async function executeGo(tmpDir, config, stdin, timeoutMs) {
  return runCommand('go', ['run', config.file], { cwd: tmpDir, stdin, timeoutMs });
}

const LOCAL_EXECUTORS = {
  javascript: executeJavascript,
  python:     executePython,
  typescript: executeTypescript,
  java:       executeJava,
  cpp:        executeCpp,
  go:         executeGo,
};

async function executeLocally(code, language, stdin = '', timeoutMs = DEFAULT_TIMEOUT_MS) {
  const config = LANGUAGE_CONFIG[language];
  if (!config) throw new Error(`Unsupported language: ${language}`);

  const executor = LOCAL_EXECUTORS[language];
  if (!executor) throw new Error(`No local executor for: ${language}`);

  const tmpDir = createSandboxDir();

  try {
    fs.writeFileSync(path.join(tmpDir, config.file), code, 'utf8');
    return await executor(tmpDir, config, stdin || '', timeoutMs);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/* ─── POST /api/execute ─────────────────────────────────────────── */
router.post('/', authenticate, async (req, res) => {
  const { code, language, stdin, roomId } = req.body;

  if (!code || !code.trim()) {
    return res.status(400).json({ error: 'Code is required' });
  }
  if (code.length > 100_000) {
    return res.status(400).json({ error: 'Code too large (max 100KB)' });
  }

  const lang = (language || 'javascript').toLowerCase();
  if (!LANGUAGE_CONFIG[lang]) {
    return res.status(400).json({
      error: `Unsupported language: ${lang}. Supported: ${Object.keys(LANGUAGE_CONFIG).join(', ')}`,
    });
  }

  const startTime = Date.now();
  try {
    const result = await executeLocally(code, lang, stdin || '');
    const executionTime = result.time != null ? Math.round(result.time) : (Date.now() - startTime);

    if (roomId) {
      pool.query(
        `INSERT INTO code_history (room_id, user_id, code, language, output, has_error, exec_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          roomId,
          req.user.id,
          code,
          lang,
          result.output || result.error || '',
          !!result.error,
          executionTime,
        ]
      ).catch(err => console.error('[execute] Failed to save history:', err.message));
    }

    return res.json({
      output:        result.output || '',
      error:         result.error  || '',
      executionTime,
      sandboxed:     result.sandboxed,
      method:        result.method || 'local',
      language:      lang,
    });
  } catch (err) {
    console.error('Execute error:', err.message);
    return res.status(500).json({ error: 'Execution failed', details: err.message });
  }
});

module.exports = router;

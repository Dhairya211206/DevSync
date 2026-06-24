const express = require('express');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const util = require('util');
const authenticate = require('../middleware/authenticate');
const pool = require('../db/pool');

const execPromise = util.promisify(exec);
const router = express.Router();

// Auto-detect if Docker is available
let IS_DOCKER_AVAILABLE = false;
exec('docker ps', (err) => {
  if (!err) {
    IS_DOCKER_AVAILABLE = true;
    console.log('🐳 [execute] Local Docker daemon detected. Docker sandbox execution enabled.');
  } else {
    console.log('🐳 [execute] Local Docker daemon not detected. Using Judge0 CE / Native fallback.');
  }
});

/* ─── Judge0 Configuration ─────────────────────────────────────────
   Uses the free public Judge0 CE instance by default.
   Set JUDGE0_API_KEY in .env for RapidAPI-hosted Judge0 (higher limits).
 ────────────────────────────────────────────────────────────────────── */
const JUDGE0_HOST    = process.env.JUDGE0_HOST    || 'judge0-ce.p.rapidapi.com';
const JUDGE0_API_KEY = process.env.JUDGE0_API_KEY || null;

// Language IDs from Judge0 CE
const JUDGE0_LANG_IDS = {
  javascript: 63,  // Node.js 12.14.0
  python:     71,  // Python 3.8.1
  typescript: 74,  // TypeScript 3.7.4
  java:       62,  // Java (OpenJDK 13.0.1)
  cpp:        54,  // C++ (GCC 9.2.0)
  go:         60,  // Go 1.13.5
};

// Native executors — JS/Python/TS fallback when Judge0 is down
const NATIVE_EXECUTORS = {
  javascript: (file) => `node "${file}"`,
  python:     (file) => `python "${file}"`,
  typescript: (file) => `npx --yes ts-node "${file}"`,
};

const LANGUAGE_CONFIG = {
  javascript: { file: 'main.js' },
  python:     { file: 'main.py' },
  typescript: { file: 'main.ts' },
  java:       { file: 'Main.java' },
  cpp:        { file: 'main.cpp' },
  go:         { file: 'main.go' },
};

/* ─── Local Docker Sandbox Execution ────────────────────────────── */
async function executeWithDocker(code, language, stdin = '', timeoutSec = 10) {
  const config = LANGUAGE_CONFIG[language];
  if (!config) throw new Error(`Unsupported language for Docker: ${language}`);

  // Create temporary sandbox directory under backend root to guarantee write access
  const workspaceTempDir = path.join(__dirname, '..', 'temp_sandbox');
  if (!fs.existsSync(workspaceTempDir)) {
    fs.mkdirSync(workspaceTempDir, { recursive: true });
  }

  const tmpDir = fs.mkdtempSync(path.join(workspaceTempDir, 'ds-'));
  const hostPath = path.resolve(tmpDir);

  try {
    fs.writeFileSync(path.join(tmpDir, config.file), code, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'input.txt'), stdin || '', 'utf8');

    const DOCKER_CONFIGS = {
      javascript: { image: 'node:18-alpine', run: 'node main.js' },
      python:     { image: 'python:3.10-alpine', run: 'python main.py' },
      typescript: { image: 'node:18-alpine', run: 'npx -y ts-node main.ts' },
      java:       { image: 'openjdk:17-alpine', run: 'javac Main.java && java Main' },
      cpp:        { image: 'gcc:13', run: 'g++ -O3 -o main main.cpp && ./main' },
      go:         { image: 'golang:1.20-alpine', run: 'go run main.go' },
    };

    const dockerCfg = DOCKER_CONFIGS[language];
    if (!dockerCfg) throw new Error(`No Docker config for: ${language}`);

    let dockerVolume = hostPath;
    if (os.platform() === 'win32') {
      // Translate C:\path\to\dir to //c/path/to/dir for Docker volume syntax
      dockerVolume = hostPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (match, drive) => `//${drive.toLowerCase()}`);
    }

    const runCmd = `timeout ${timeoutSec} ${dockerCfg.run} < input.txt`;
    const dockerCmd = `docker run --rm --memory="128m" --cpus="0.5" --network=none -v "${dockerVolume}:/sandbox:ro" -w /sandbox ${dockerCfg.image} sh -c "${runCmd}"`;

    const startTime = Date.now();
    const { stdout, stderr } = await execPromise(dockerCmd, { maxBuffer: 2 * 1024 * 1024 });
    const elapsed = Date.now() - startTime;

    return {
      output: stdout || '',
      error: stderr || '',
      time: elapsed,
      sandboxed: true,
      method: 'docker',
    };
  } catch (err) {
    const hasStderr = err.stderr || '';
    const hasStdout = err.stdout || '';
    const isTimeout = err.message && (err.message.includes('timeout') || err.code === 124);
    let errorText = hasStderr || err.message;
    if (isTimeout) {
      errorText = `⏱ Time Limit Exceeded (>${timeoutSec}s)`;
    }

    return {
      output: hasStdout,
      error: errorText,
      time: null,
      sandboxed: true,
      method: 'docker',
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/* ─── Judge0 execution ──────────────────────────────────────────── */
async function executeWithJudge0(code, language, stdin = '', timeoutSec = 10) {
  const langId = JUDGE0_LANG_IDS[language];
  if (!langId) throw new Error(`Unsupported language for Judge0: ${language}`);

  const body = {
    source_code:     Buffer.from(code).toString('base64'),
    language_id:     langId,
    stdin:           Buffer.from(stdin || '').toString('base64'),
    cpu_time_limit:  timeoutSec,
    wall_time_limit: timeoutSec + 5,
    memory_limit:    128000,
    base64_encoded:  true,
  };

  const useRapid = !!JUDGE0_API_KEY;
  const baseUrl  = useRapid ? `https://${JUDGE0_HOST}` : 'https://ce.judge0.com';

  const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  if (useRapid) {
    headers['X-RapidAPI-Key']  = JUDGE0_API_KEY;
    headers['X-RapidAPI-Host'] = JUDGE0_HOST;
  }

  const url = `${baseUrl}/submissions?base64_encoded=true&wait=true&fields=status,stdout,stderr,compile_output,time,memory`;
  const resp = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) }, 30000);

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Judge0 error (${resp.status}): ${text.slice(0, 200)}`);
  }

  const result = await resp.json();
  const decode = (b64) => b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';

  const stdout  = decode(result.stdout);
  const stderr  = decode(result.stderr);
  const compile = decode(result.compile_output);
  const statusId = result.status?.id;

  let error = '';
  if (statusId === 5)      error = `⏱ Time Limit Exceeded (>${timeoutSec}s)`;
  else if (statusId === 6) error = compile || stderr || 'Compilation error';
  else if (compile)        error = compile;
  else if (stderr)         error = stderr;

  return {
    output:    stdout,
    error,
    time:      result.time ? parseFloat(result.time) * 1000 : null,
    memory:    result.memory,
    sandboxed: true,
  };
}

/* ─── Native fallback (JS/Python/TS only) ──────────────────────── */
function executeNative(code, language, stdin = '', timeout = 10000) {
  return new Promise((resolve) => {
    const config = LANGUAGE_CONFIG[language] || LANGUAGE_CONFIG.javascript;
    let tmpDir;
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-'));
      fs.writeFileSync(path.join(tmpDir, config.file), code, 'utf8');
    } catch (e) {
      return resolve({ output: '', error: 'Failed to write temp file: ' + e.message, sandboxed: false });
    }

    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} };
    const nativeBuilder = NATIVE_EXECUTORS[language];
    if (!nativeBuilder) {
      cleanup();
      return resolve({ output: '', error: 'Native execution not supported for ' + language, sandboxed: false });
    }

    const cmd = nativeBuilder(path.join(tmpDir, config.file));
    const child = exec(cmd, { timeout, maxBuffer: 2 * 1024 * 1024, cwd: tmpDir }, (err, stdout, stderr) => {
      cleanup();
      if (err && !stdout) return resolve({ output: '', error: stderr || err.message, sandboxed: false });
      resolve({ output: stdout || '', error: stderr || '', sandboxed: false });
    });

    if (stdin && child.stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(id));
}

async function executeCode(code, language, stdin = '', timeout = 10000) {
  const timeoutSec = Math.max(2, Math.floor(timeout / 1000));

  // 1. Try local Docker sandbox if available
  if (IS_DOCKER_AVAILABLE) {
    try {
      return await executeWithDocker(code, language, stdin, timeoutSec);
    } catch (dockerErr) {
      console.warn('[execute] Local Docker sandbox run failed:', dockerErr.message);
    }
  }

  // 2. Try Judge0 cloud sandbox
  try {
    return await executeWithJudge0(code, language, stdin, timeoutSec);
  } catch (judge0Err) {
    console.warn('[execute] Judge0 unavailable:', judge0Err.message);

    // 3. Try Native fallback
    if (NATIVE_EXECUTORS[language]) {
      console.log('[execute] Falling back to native executor for', language);
      return await executeNative(code, language, stdin, timeout);
    }

    return {
      output: '',
      error: [
        `⚠ Code execution sandbox is temporarily unavailable.`,
        ``,
        `For ${language}, we require either:`,
        `  • A running local Docker daemon (automatically detected)`,
        `  • A Judge0 API endpoint connected`,
        ``,
        `Details:`,
        `  • Docker detected: ${IS_DOCKER_AVAILABLE ? 'Yes (execution failed)' : 'No'}`,
        `  • Judge0 status: ${judge0Err.message}`,
      ].join('\n'),
      sandboxed: false,
    };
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
    const result = await executeCode(code, lang, stdin || '');
    const executionTime = result.time != null ? Math.round(result.time) : (Date.now() - startTime);

    // Save to code_history if user is in a room
    // This is how users can go back to any previous run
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
      language:      lang,
    });
  } catch (err) {
    console.error('Execute error:', err.message);
    return res.status(500).json({ error: 'Execution failed', details: err.message });
  }
});

module.exports = router;

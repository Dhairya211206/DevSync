/**
 * VolatileShell — Benchmark Script
 * Measures: (1) Sync Latency  (2) Debounce Write Reduction
 *
 * Usage:
 *   node bench_sync.js              — Run with debounce ON  (default)
 *   node bench_sync.js --no-debounce — Compare with debounce OFF
 */

const { io } = require('socket.io-client');
const SERVER = 'http://localhost:5000';

// ── Helpers ──────────────────────────────────────────────────────
async function api(path, method = 'GET', body = null, token = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${SERVER}${path}`, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (${res.status}): ${text.substring(0, 150)}`);
  }
}

async function registerUser(label) {
  const rand = Math.floor(Math.random() * 99999);
  const username = `${label}_${rand}`;
  const email = `${username}@bench.local`;
  const password = 'bench_pass_123456';

  const data = await api('/api/auth/register', 'POST', { username, email, password });
  if (!data.accessToken) throw new Error(`Register failed: ${JSON.stringify(data)}`);
  return { token: data.accessToken, user: data.user, username };
}

async function createRoom(token, name) {
  const data = await api('/api/rooms', 'POST', { name }, token);
  const room = data.room || data;
  if (!room.id) throw new Error(`Create room failed: ${JSON.stringify(data)}`);
  return room;
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const s = io(SERVER, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (err) => reject(new Error('Socket connect failed: ' + err.message)));
    setTimeout(() => reject(new Error('Socket connection timeout')), 5000);
  });
}

function joinRoom(socket, roomId) {
  return new Promise((resolve) => {
    socket.emit('join_room', { roomId });
    socket.once('room_state', (state) => resolve(state));
    setTimeout(() => resolve(null), 3000);
  });
}

// ── Main Benchmark ───────────────────────────────────────────────
async function runBenchmark() {
  const mode = process.argv.includes('--no-debounce') ? 'NO DEBOUNCE' : 'DEBOUNCE ON';
  const TOTAL_KEYSTROKES = 100;
  const KEYSTROKE_INTERVAL_MS = 50; // ~20 chars/sec (fast typing)
  const DURATION_APPROX = (TOTAL_KEYSTROKES * KEYSTROKE_INTERVAL_MS / 1000).toFixed(1);

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  VolatileShell Benchmark — Mode: ${mode}`);
  console.log(`  ${TOTAL_KEYSTROKES} keystrokes at ${KEYSTROKE_INTERVAL_MS}ms intervals (~${DURATION_APPROX}s)`);
  console.log(`${'═'.repeat(60)}\n`);

  // Step 1: Register two test users
  console.log('🔐 Registering test users...');
  const userA = await registerUser('bench_sender');
  const userB = await registerUser('bench_receiver');
  console.log(`   Sender:   ${userA.username}`);
  console.log(`   Receiver: ${userB.username}`);

  // Step 2: Create a test room
  console.log('\n🏠 Creating benchmark room...');
  const room = await createRoom(userA.token, `Benchmark ${Date.now()}`);
  console.log(`   Room: ${room.name} (${room.id})`);

  // Step 3: Connect two sockets
  console.log('\n🔌 Connecting sockets...');
  const socketA = await connectSocket(userA.token);
  const socketB = await connectSocket(userB.token);
  console.log(`   Sender socket:   ${socketA.id}`);
  console.log(`   Receiver socket: ${socketB.id}`);

  // Step 4: Join the room
  console.log('\n📥 Joining room...');
  await joinRoom(socketA, room.id);
  await joinRoom(socketB, room.id);
  console.log('   Both clients joined.');

  // Step 5: Set up latency measurement on receiver
  const latencies = [];
  socketB.on('code_update', ({ _sentAt }) => {
    if (_sentAt) {
      latencies.push(Date.now() - _sentAt);
    }
  });

  // Step 6: Simulate typing
  console.log(`\n⌨️  Simulating ${TOTAL_KEYSTROKES} keystrokes...`);
  let code = '// Benchmark test\n';
  let version = 1;
  const startTime = Date.now();

  await new Promise((resolve) => {
    let count = 0;
    const interval = setInterval(() => {
      count++;
      code += String.fromCharCode(97 + (count % 26));
      if (count % 40 === 0) code += '\n';
      version++;

      socketA.emit('code_change', {
        roomId: room.id,
        code,
        version,
        _sentAt: Date.now(),
      });

      if (count >= TOTAL_KEYSTROKES) {
        clearInterval(interval);
        resolve();
      }
    }, KEYSTROKE_INTERVAL_MS);
  });

  const elapsed = Date.now() - startTime;
  console.log(`   Done — ${TOTAL_KEYSTROKES} keystrokes in ${(elapsed / 1000).toFixed(1)}s`);

  // Wait for debounce timer + trailing events
  console.log('   ⏳ Waiting 6s for debounce timer to fire...');
  await new Promise((r) => setTimeout(r, 6000));

  // Step 7: Print Results
  console.log(`\n${'─'.repeat(60)}`);
  console.log('  📊 RESULTS');
  console.log(`${'─'.repeat(60)}\n`);

  if (latencies.length > 0) {
    latencies.sort((a, b) => a - b);
    const avg = (latencies.reduce((s, v) => s + v, 0) / latencies.length).toFixed(1);
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const p99 = latencies[Math.floor(latencies.length * 0.99)];

    console.log('  📡 SYNC LATENCY');
    console.log(`     Events received:  ${latencies.length} / ${TOTAL_KEYSTROKES}`);
    console.log(`     Min latency:      ${latencies[0]}ms`);
    console.log(`     Avg latency:      ${avg}ms`);
    console.log(`     P50 (median):     ${p50}ms`);
    console.log(`     P95:              ${p95}ms`);
    console.log(`     P99:              ${p99}ms`);
    console.log(`     Max latency:      ${latencies[latencies.length - 1]}ms`);
  } else {
    console.log('  ❌ No latency data received.');
  }

  console.log('');
  console.log('  💾 DEBOUNCE WRITE REDUCTION');
  console.log(`     Mode:             ${mode}`);
  console.log(`     Keystrokes sent:  ${TOTAL_KEYSTROKES} in ${(elapsed / 1000).toFixed(1)}s`);
  console.log(`     👉 Check SERVER TERMINAL for "[BENCH] PostgreSQL writes" logs`);

  console.log(`\n${'═'.repeat(60)}\n`);

  socketA.disconnect();
  socketB.disconnect();
  process.exit(0);
}

runBenchmark().catch((err) => {
  console.error('\n❌ Benchmark failed:', err.message);
  process.exit(1);
});

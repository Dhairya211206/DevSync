require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { verifyAccessToken } = require('./utils/jwt');
const pool = require('./db/pool');
const redis = require('./utils/redis');


// ─── App Setup ──────────────────────────────────────────────────
const SERVER_START = Date.now(); // track uptime
const app = express();
const server = http.createServer(app);

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:5000',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:5173',
  process.env.FRONTEND_URL,
].filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      origin.startsWith('http://localhost') ||
      origin.startsWith('http://127.0.0.1') ||
      origin === process.env.FRONTEND_URL
    ) return callback(null, true);
    callback(new Error('CORS policy violation'));
  },
  credentials: true,
};

// ─── Socket.io ──────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: allowedOrigins, methods: ['GET', 'POST'], credentials: true },
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Bind Socket.io adapter to Redis if configured
const adapter = redis.getSocketAdapter();
if (adapter) {
  io.adapter(adapter);
  console.log('📡 WebSocket: Socket.io Redis adapter bound');
}


// ─── Middleware ──────────────────────────────────────────────────
app.use(helmet({
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc:  ["'self'"],
      scriptSrc:   ["'self'", "'unsafe-inline'", "'unsafe-eval'",
                    "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc:    ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com"],
      fontSrc:     ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
      imgSrc:      ["'self'", "data:", "blob:"],
      connectSrc:  ["'self'",
                    "ws://localhost:*", "wss://localhost:*",
                    "ws://127.0.0.1:*", "wss://127.0.0.1:*",
                    "http://localhost:*", "http://127.0.0.1:*",
                    "https://cdnjs.cloudflare.com",
                    ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL.replace('https://', 'wss://').replace('http://', 'ws://'), process.env.FRONTEND_URL] : [])],
      workerSrc:   ["'self'", "blob:"],
    },
  },
}));
app.use(cors(corsOptions));
app.use(express.json({ limit: '2mb' }));
app.use(morgan('dev'));

// ─── Rate Limiting ────────────────────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: { error: 'Too many auth attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const executeLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 15,
  message: { error: 'Too many execution requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const aiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  message: { error: 'Too many AI requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─── Static Frontend ─────────────────────────────────────────────
app.use('/vs', express.static(path.join(__dirname, 'node_modules', 'monaco-editor', 'min', 'vs')));
app.use(express.static(path.join(__dirname, 'public')));

// ─── API Routes ──────────────────────────────────────────────────
app.use('/api/auth',    authLimiter,    require('./routes/auth'));
app.use('/api/rooms',                  require('./routes/rooms'));
app.use('/api/execute', executeLimiter, require('./routes/execute'));
app.use('/api/ai',      aiLimiter,      require('./routes/ai'));

// ─── Health check — rich operational data ────────────────────────
// Useful for monitoring and the System Status modal in the UI
app.get('/api/health', async (req, res) => {
  const uptimeSec = Math.floor((Date.now() - SERVER_START) / 1000);
  const uptimeStr = `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`;

  try {
    const dbStart = Date.now();
    const result = await pool.query('SELECT NOW() as time, COUNT(*) FROM rooms');
    const dbLatencyMs = Date.now() - dbStart;
    const totalRooms = parseInt(result.rows[0].count);

    // Fetch realtime stats from redis helper
    const activeRooms = await redis.getActiveRoomCount();
    const onlineUsers = await redis.getOnlineUserCount();

    res.json({
      status: 'ok',
      uptime: uptimeStr,
      db: {
        status: 'connected',
        latencyMs: dbLatencyMs,
        totalRooms,
      },
      redis: {
        enabled: redis.isRedisEnabled(),
        status: redis.isRedisEnabled() ? 'connected' : 'disabled',
      },
      realtime: {
        activeRooms,
        onlineUsers,
        socketConnections: io.engine.clientsCount,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({
      status: 'error',
      db: { status: 'disconnected', error: err.message },
      redis: {
        enabled: redis.isRedisEnabled(),
        status: redis.isRedisEnabled() ? 'connected' : 'disabled',
      },
      uptime: uptimeStr,
      timestamp: new Date().toISOString(),
    });
  }
});

// SPA fallback (must be last route)
app.get('/{*path}', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  res.sendFile(indexPath, (err) => {
    if (err) res.status(200).send('VolatileShell API Server Running');
  });
});

// ─── Global Error Middleware ──────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled API Error:', err.stack || err.message);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal Server Error',
  });
});

// ─── Socket.io: Real-Time Collaboration ────────────────────────
// Active auto-save timers per room (node local)
const saveTimers = new Map(); // roomId -> Timeout

// ─── [BENCH] Benchmarking Instrumentation ─────────────────────────
// Toggle: set to true to bypass debounce and write on EVERY code_change
const BENCH_NO_DEBOUNCE = false; // [BENCH] flip to true for no-debounce test
let _benchWriteCount = 0;        // [BENCH] total PG writes since last log
if (process.env.NODE_ENV !== 'test') {
  const benchInterval = setInterval(() => {
    if (_benchWriteCount > 0) {
      console.log(`[BENCH] PostgreSQL writes in last 10s: ${_benchWriteCount}`);
      _benchWriteCount = 0;
    }
  }, 10000); // [BENCH] log every 10 seconds
  if (benchInterval.unref) benchInterval.unref();
}
// ─── End [BENCH] ──────────────────────────────────────────────────


// Socket auth middleware
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('Authentication required'));
  try {
    const decoded = verifyAccessToken(token);
    socket.user = decoded;
    next();
  } catch (err) {
    next(new Error('Invalid or expired token'));
  }
});

io.on('connection', (socket) => {
  console.log(`🔌 Socket connected: ${socket.user?.username} (${socket.id})`);

  // ── Join Room ──
  socket.on('join_room', async ({ roomId }) => {
    if (!roomId) return socket.emit('error', { message: 'Room ID is required' });

    try {
      const result = await pool.query(
        'SELECT id, name, code_snapshot, language FROM rooms WHERE id = $1',
        [roomId]
      );

      if (!result.rows[0]) {
        return socket.emit('error', { message: 'Room not found' });
      }

      const room = result.rows[0];

      // Leave any previous room
      if (socket.currentRoom && socket.currentRoom !== roomId) {
        await leaveRoom(socket);
      }

      socket.join(roomId);

      // Initialize room in cache if not exists
      const roomExists = await redis.hasRoom(roomId);
      if (!roomExists) {
        await redis.setRoomState(roomId, {
          code: room.code_snapshot || '',
          language: room.language || 'javascript',
          version: 0,
          wbHistory: [],
        });
      }

      const participantInfo = {
        userId:   socket.user.id,
        username: socket.user.username,
        socketId: socket.id,
        cursor:   null,
        joinedAt: new Date().toISOString(),
      };

      await redis.addParticipant(roomId, socket.id, participantInfo);
      socket.currentRoom = roomId;

      // Track in DB (upsert)
      await pool.query(
        'INSERT INTO room_participants (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [roomId, socket.user.id]
      );

      // Fetch state and active participants
      const roomState = await redis.getRoomState(roomId);
      const participants = await redis.getParticipants(roomId);

      // Send current state to joining user
      socket.emit('room_state', {
        roomId,
        code:         roomState.code,
        language:     roomState.language,
        version:      roomState.version || 0,
        participants,
        wbHistory:    roomState.wbHistory || [],
      });

      // Notify others
      socket.to(roomId).emit('user_joined', {
        userId:   socket.user.id,
        username: socket.user.username,
        socketId: socket.id,
      });

      console.log(`👥 ${socket.user.username} joined room ${roomId} (${participants.length} total)`);
    } catch (err) {
      console.error('Join room error:', err.message);
      socket.emit('error', { message: 'Failed to join room' });
    }
  });

  // ── Code Change ──
  socket.on('code_change', async ({ roomId, code, version, _sentAt }) => { // [BENCH] added _sentAt
    if (!roomId) return;
    try {
      const roomState = await redis.getRoomState(roomId);
      if (!roomState) return;

      // If client's version is older than server's version, we reject it and force a resync
      if (version !== undefined && version < (roomState.version || 0)) {
        socket.emit('code_update', {
          code:      roomState.code,
          version:   roomState.version || 0,
          forceSync: true,
          senderId:  'server'
        });
        return;
      }

      roomState.code = code;
      roomState.version = Math.max((roomState.version || 0) + 1, version || 0);
      roomState.lastChange = Date.now();

      await redis.setRoomState(roomId, roomState);
      await redis.scheduleAutoSave(roomId);

      socket.to(roomId).emit('code_update', {
        code,
        version:  roomState.version,
        senderId: socket.id,
        _sentAt,  // [BENCH] pass through for client-side latency measurement
      });

      // [BENCH] ── No-debounce mode: write immediately on every change ──
      if (BENCH_NO_DEBOUNCE) {
        try {
          await pool.query('UPDATE rooms SET code_snapshot = $1, updated_at = NOW() WHERE id = $2', [code, roomId]);
          await redis.clearPendingAutoSave(roomId);
          _benchWriteCount++; // [BENCH]
        } catch (err) {
          console.error('Auto-save error:', err.message);
        }
      } else {
        // Debounced auto-save: schedule a save 3s after last change
        if (saveTimers.has(roomId)) {
          clearTimeout(saveTimers.get(roomId));
        }
        const timer = setTimeout(async () => {
          saveTimers.delete(roomId);
          try {
            const currentRoom = await redis.getRoomState(roomId);
            if (currentRoom && currentRoom.code !== undefined) {
              await pool.query('UPDATE rooms SET code_snapshot = $1, updated_at = NOW() WHERE id = $2', [currentRoom.code, roomId]);
              await redis.clearPendingAutoSave(roomId);
              _benchWriteCount++; // [BENCH]
            }
          } catch (err) {
            console.error('Auto-save error:', err.message);
          }
        }, 3000);
        saveTimers.set(roomId, timer);
      }
    } catch (err) {
      console.error('Code change error:', err.message);
    }
  });

  // ── Language Change ──
  socket.on('language_change', async ({ roomId, language }) => {
    if (!roomId) return;
    try {
      const roomState = await redis.getRoomState(roomId);
      if (!roomState) return;
      roomState.language = language;
      await redis.setRoomState(roomId, roomState);

      socket.to(roomId).emit('language_update', { language, senderId: socket.id });
      await pool.query('UPDATE rooms SET language = $1, updated_at = NOW() WHERE id = $2', [language, roomId])
        .catch(() => {});
    } catch (err) {
      console.error('Language change error:', err.message);
    }
  });

  // ── Cursor Position ──
  socket.on('cursor_move', ({ roomId, position, username }) => {
    if (!roomId) return;
    socket.to(roomId).emit('cursor_update', {
      socketId: socket.id,
      username: username || socket.user.username,
      position,
    });
  });

  // ── Chat Message ──
  socket.on('chat_message', ({ roomId, message }) => {
    if (!roomId || !message?.trim()) return;
    io.to(roomId).emit('new_message', {
      userId:    socket.user.id,
      username:  socket.user.username,
      message:   message.trim().slice(0, 500),
      timestamp: new Date().toISOString(),
    });
  });

  // ── Whiteboard Draw ──
  socket.on('wb_draw', async ({ roomId, x0, y0, x1, y1, color, size }) => {
    if (!roomId) return;
    try {
      const roomState = await redis.getRoomState(roomId);
      if (!roomState) return;
      if (!roomState.wbHistory) roomState.wbHistory = [];
      roomState.wbHistory.push({ x0, y0, x1, y1, color, size });
      await redis.setRoomState(roomId, roomState);
      socket.to(roomId).emit('wb_draw_update', { x0, y0, x1, y1, color, size });
    } catch (err) {
      console.error('Whiteboard draw error:', err.message);
    }
  });

  // ── Whiteboard Clear ──
  socket.on('wb_clear', async ({ roomId }) => {
    if (!roomId) return;
    try {
      const roomState = await redis.getRoomState(roomId);
      if (!roomState) return;
      roomState.wbHistory = [];
      await redis.setRoomState(roomId, roomState);
      socket.to(roomId).emit('wb_clear_update');
    } catch (err) {
      console.error('Whiteboard clear error:', err.message);
    }
  });

  // ── Leave Room explicitly ──
  socket.on('leave_room', () => leaveRoom(socket));

  // ── Disconnect ──
  socket.on('disconnect', (reason) => {
    console.log(`🔌 Disconnected: ${socket.user?.username} (${reason})`);
    leaveRoom(socket);
  });
});

async function leaveRoom(socket) {
  const roomId = socket.currentRoom;
  if (!roomId) return;

  try {
    const hasActiveRoom = await redis.hasRoom(roomId);
    if (hasActiveRoom) {
      const roomState = await redis.getRoomState(roomId);
      const remainingCount = await redis.removeParticipant(roomId, socket.id);

      socket.to(roomId).emit('user_left', {
        userId:   socket.user.id,
        username: socket.user.username,
        socketId: socket.id,
      });

      // Save final snapshot if code is present
      if (roomState && roomState.code !== undefined) {
        if (saveTimers.has(roomId)) {
          clearTimeout(saveTimers.get(roomId));
          saveTimers.delete(roomId);
        }
        await pool.query('UPDATE rooms SET code_snapshot = $1, updated_at = NOW() WHERE id = $2', [roomState.code, roomId])
          .catch(() => {});
        await redis.clearPendingAutoSave(roomId);
      }

      if (remainingCount === 0) {
        await redis.deleteRoom(roomId);
      }
    }
  } catch (err) {
    console.error('Leave room error:', err.message);
  }

  socket.leave(roomId);
  socket.currentRoom = null;
}

// ─── Start Server ────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, async () => {
    console.log(`\n🚀 VolatileShell Server running on http://localhost:${PORT}`);

    // Connect to Redis (falls back to local memory if URL is invalid or server is down)
    await redis.connectRedis();

    try {
      await pool.query('SELECT NOW()');
      console.log('✅ Supabase PostgreSQL connected\n');
    } catch (err) {
      console.error('❌ Database connection failed:', err.message);
      console.log('⚠️  Server will continue but DB features will fail\n');
    }
  });
}

module.exports = { app, io, server };
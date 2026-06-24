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

  // Count active rooms and total online users
  let activeRooms = 0;
  let onlineUsers = 0;
  for (const [, room] of activeRooms_map) {
    activeRooms++;
    onlineUsers += room.participants.size;
  }

  try {
    const dbStart = Date.now();
    const result = await pool.query('SELECT NOW() as time, COUNT(*) FROM rooms');
    const dbLatencyMs = Date.now() - dbStart;
    const totalRooms = parseInt(result.rows[0].count);

    res.json({
      status: 'ok',
      uptime: uptimeStr,
      db: {
        status: 'connected',
        latencyMs: dbLatencyMs,
        totalRooms,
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
      uptime: uptimeStr,
      timestamp: new Date().toISOString(),
    });
  }
});

// SPA fallback (must be last route)
app.get('/{*path}', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  res.sendFile(indexPath, (err) => {
    if (err) res.status(200).send('DevSync API Server Running');
  });
});

// ─── Socket.io: Real-Time Collaboration ────────────────────────
// Active rooms: Map<roomId, { participants: Map<socketId, userInfo>, code: string, language: string }>
const activeRooms = new Map();
// Alias so the health endpoint can reference it (named activeRooms_map)
const activeRooms_map = activeRooms;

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

      // Initialize room in memory if not exists
      if (!activeRooms.has(roomId)) {
        activeRooms.set(roomId, {
          code: room.code_snapshot || '',
          language: room.language || 'javascript',
          participants: new Map(),
          version: 0,
        });
      }

      const roomState = activeRooms.get(roomId);
      roomState.participants.set(socket.id, {
        userId:   socket.user.id,
        username: socket.user.username,
        socketId: socket.id,
        cursor:   null,
        joinedAt: new Date().toISOString(),
      });
      socket.currentRoom = roomId;

      // Track in DB (upsert)
      await pool.query(
        'INSERT INTO room_participants (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [roomId, socket.user.id]
      );

      // Send current state to joining user
      socket.emit('room_state', {
        roomId,
        code:         roomState.code,
        language:     roomState.language,
        version:      roomState.version || 0,
        participants: Array.from(roomState.participants.values()),
        wbHistory:    roomState.wbHistory || [],
      });

      // Notify others
      socket.to(roomId).emit('user_joined', {
        userId:   socket.user.id,
        username: socket.user.username,
        socketId: socket.id,
      });

      console.log(`👥 ${socket.user.username} joined room ${roomId} (${roomState.participants.size} total)`);
    } catch (err) {
      console.error('Join room error:', err.message);
      socket.emit('error', { message: 'Failed to join room' });
    }
  });

  // ── Code Change ──
  socket.on('code_change', ({ roomId, code, version }) => {
    if (!roomId || !activeRooms.has(roomId)) return;
    const roomState = activeRooms.get(roomId);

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

    socket.to(roomId).emit('code_update', {
      code,
      version:  roomState.version,
      senderId: socket.id
    });

    // Debounced auto-save: schedule a save 3s after last change
    clearTimeout(roomState._saveTimer);
    roomState._saveTimer = setTimeout(() => {
      pool.query('UPDATE rooms SET code_snapshot = $1, updated_at = NOW() WHERE id = $2', [code, roomId])
        .catch(err => console.error('Auto-save error:', err.message));
    }, 3000);
  });

  // ── Language Change ──
  socket.on('language_change', ({ roomId, language }) => {
    if (!roomId || !activeRooms.has(roomId)) return;
    const roomState = activeRooms.get(roomId);
    roomState.language = language;
    socket.to(roomId).emit('language_update', { language, senderId: socket.id });
    pool.query('UPDATE rooms SET language = $1, updated_at = NOW() WHERE id = $2', [language, roomId])
      .catch(() => {});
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
  socket.on('wb_draw', ({ roomId, x0, y0, x1, y1, color, size }) => {
    if (!roomId || !activeRooms.has(roomId)) return;
    const roomState = activeRooms.get(roomId);
    if (!roomState.wbHistory) roomState.wbHistory = [];
    roomState.wbHistory.push({ x0, y0, x1, y1, color, size });
    socket.to(roomId).emit('wb_draw_update', { x0, y0, x1, y1, color, size });
  });

  // ── Whiteboard Clear ──
  socket.on('wb_clear', ({ roomId }) => {
    if (!roomId || !activeRooms.has(roomId)) return;
    const roomState = activeRooms.get(roomId);
    roomState.wbHistory = [];
    socket.to(roomId).emit('wb_clear_update');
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

  if (activeRooms.has(roomId)) {
    const roomState = activeRooms.get(roomId);
    roomState.participants.delete(socket.id);

    socket.to(roomId).emit('user_left', {
      userId:   socket.user.id,
      username: socket.user.username,
      socketId: socket.id,
    });

    // Save final snapshot
    if (roomState.code !== undefined) {
      clearTimeout(roomState._saveTimer);
      pool.query('UPDATE rooms SET code_snapshot = $1, updated_at = NOW() WHERE id = $2', [roomState.code, roomId])
        .catch(() => {});
    }

    if (roomState.participants.size === 0) {
      activeRooms.delete(roomId);
    }
  }

  socket.leave(roomId);
  socket.currentRoom = null;
}

// ─── Start Server ────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
server.listen(PORT, async () => {
  console.log(`\n🚀 DevSync Server running on http://localhost:${PORT}`);
  console.log(`📡 WebSocket: Socket.io ready`);

  try {
    await pool.query('SELECT NOW()');
    console.log('✅ Supabase PostgreSQL connected\n');
  } catch (err) {
    console.error('❌ Database connection failed:', err.message);
    console.log('⚠️  Server will continue but DB features will fail\n');
  }
});

module.exports = { app, io }; // trigger nodemon restart
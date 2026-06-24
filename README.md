# DevSync — Real-Time Collaborative IDE

> A full-stack collaborative coding platform where developers can write, run, and review code together in real-time — like Google Docs, but for code.

[![Node.js](https://img.shields.io/badge/Node.js-20-green)](https://nodejs.org)
[![Socket.io](https://img.shields.io/badge/Socket.io-4.x-black)](https://socket.io)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Supabase-blue)](https://supabase.com)
[![Judge0](https://img.shields.io/badge/Execution-Judge0_CE-orange)](https://judge0.com)

---

## What is DevSync?

DevSync started as an idea when I was frustrated that online compilers don't let you collaborate with a teammate in real-time. I built it from scratch over about 3 months as a personal project to learn full-stack development, WebSockets, and how to integrate third-party APIs.

**Core idea:** Multiple people can join the same "room", see each other's cursors, write code together, run it in a secure sandbox, and get AI feedback — all without any lag.

---

## Screenshots

> Live demo: *(coming soon — looking for a free hosting option that supports WebSockets)*

### Dashboard
![Dashboard — room list with search and stats](https://via.placeholder.com/900x500/080810/a5b4fc?text=Dashboard+Screenshot)

### Workspace
![Editor with collaborative cursors, chat, and output panel](https://via.placeholder.com/900x500/080810/6ee7b7?text=Workspace+Screenshot)

---

## Features

| Feature | Description |
|---|---|
| 🔐 **Auth** | Register/login with email + password, JWT access tokens, refresh token rotation |
| 🏠 **Rooms** | Create public or private rooms with language presets, search and filter |
| ⚡ **Real-Time Sync** | Sub-50ms code sync via Socket.io — everyone sees every keystroke |
| 👥 **Collaborative Cursors** | Each user gets a unique color cursor visible to everyone in the room |
| 💬 **Room Chat** | Built-in chat panel inside each room — no need to leave the editor |
| 🛡️ **Code Execution** | Run code in Judge0 sandboxed containers (6 languages supported) |
| 🤖 **AI Code Review** | Powered by Gemini 2.0 Flash with local fallback static analysis |
| 📜 **Run History** | Every run is saved — click any past run to restore the code |
| 🔗 **Invite Links** | Generate secure time-limited invite tokens for private rooms |
| 💾 **Auto-Save** | Code snapshots saved to database automatically 3 seconds after typing stops |

### Supported Languages
JavaScript · Python · TypeScript · Java · C++ · Go

---

## System Architecture

```
┌─────────────────────────────────────────────────────────┐
│                     Browser Client                       │
│  Monaco Editor  ·  Socket.io Client  ·  Vanilla JS      │
└──────────┬──────────────────────────┬───────────────────┘
           │ HTTP (REST API)           │ WebSocket
           ▼                          ▼
┌─────────────────────────────────────────────────────────┐
│                   Node.js + Express                      │
│                                                         │
│  /api/auth      — register, login, refresh tokens       │
│  /api/rooms     — CRUD, invite system, run history      │
│  /api/execute   — code execution via Judge0             │
│  /api/ai        — Gemini AI review + local fallback     │
│  /api/health    — uptime, DB latency, active rooms      │
│                                                         │
│  Socket.io Server                                       │
│  ├─ join_room       (sync state to new participant)     │
│  ├─ code_change     (broadcast edits, debounced save)   │
│  ├─ cursor_move     (real-time cursor positions)        │
│  ├─ chat_message    (broadcast to room)                 │
│  └─ language_change (sync language selection)           │
└──────────┬──────────────────────────┬───────────────────┘
           │                          │
           ▼                          ▼
┌──────────────────┐       ┌──────────────────────────────┐
│  Supabase        │       │  Judge0 CE API               │
│  PostgreSQL      │       │  (sandboxed execution)        │
│                  │       │                              │
│  users           │       │  C++, Python, JS, Java,      │
│  rooms           │       │  TypeScript, Go              │
│  room_parts      │       └──────────────────────────────┘
│  code_history    │
│  room_invites    │       ┌──────────────────────────────┐
│  refresh_tokens  │       │  Gemini 2.0 Flash API        │
└──────────────────┘       │  (AI code review)            │
                           └──────────────────────────────┘
```

**Key design decisions:**
- In-memory `Map` for active room state (fast reads) + PostgreSQL for persistence. If the server restarts, rooms reload from DB.
- Socket.io rooms map 1:1 to DB rooms — same UUID used for both
- Judge0 → native executor fallback chain means JS/Python still works even if Judge0 is down
- Gemini → local static analyzer fallback — AI review always gives something useful

---

## Tech Stack

**Backend:**
- Node.js + Express 5
- Socket.io 4 (WebSockets)
- PostgreSQL via Supabase (hosted)
- JWT (jsonwebtoken) — access + refresh token auth
- bcryptjs — password hashing
- helmet + express-rate-limit — basic security

**Frontend:**
- Vanilla JavaScript (no framework — learned a lot about DOM manipulation)
- Monaco Editor (same as VS Code)
- Socket.io client

**External APIs:**
- [Judge0 CE](https://judge0.com) — code execution sandbox
- [Gemini API](https://aistudio.google.com) — AI code review

---

## Getting Started

### Prerequisites
- Node.js 18+
- A [Supabase](https://supabase.com) project (free tier works)
- Optional: [Gemini API key](https://aistudio.google.com/app/apikey) (free)

### 1. Clone and install

```bash
git clone https://github.com/yourusername/devsync.git
cd devsync
npm install
```

### 2. Set up environment

```bash
cp .env.example .env
```

Fill in `.env`:

```env
DATABASE_URL=postgresql://postgres:<password>@db.<project>.supabase.co:5432/postgres
JWT_SECRET=your_long_random_secret_here
JWT_REFRESH_SECRET=another_different_long_secret
GEMINI_API_KEY=your_gemini_key_here   # optional
PORT=5000
```

### 3. Run database migrations

```bash
npm run migrate
```

This creates all the tables: users, rooms, room_participants, refresh_tokens, code_history, room_invites.

### 4. Start the dev server

```bash
npm run dev
```

Open `http://localhost:5000` — register an account and you're in.

---

### Docker (optional)

```bash
# Copy env file
cp .env.example .env
# Fill in .env, then:
docker compose up --build
```

---

## API Reference

### Auth
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/register` | Create account |
| POST | `/api/auth/login` | Login |
| POST | `/api/auth/refresh` | Refresh access token |
| POST | `/api/auth/logout` | Logout (invalidate refresh token) |
| GET | `/api/auth/me` | Get current user |

### Rooms
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/rooms` | List public rooms |
| GET | `/api/rooms/mine` | My rooms |
| POST | `/api/rooms` | Create room |
| GET | `/api/rooms/:id` | Get room details |
| PATCH | `/api/rooms/:id` | Update room (owner only) |
| DELETE | `/api/rooms/:id` | Delete room (owner only) |
| PATCH | `/api/rooms/:id/snapshot` | Save code snapshot |
| GET | `/api/rooms/:id/history` | Get run history |
| POST | `/api/rooms/:id/invites` | Generate invite link |
| GET | `/api/rooms/join/:token` | Join via invite token |

### Execute & AI
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/execute` | Run code (Judge0 sandbox) |
| POST | `/api/ai/review` | AI code review (Gemini) |

### Health
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/health` | Server status, DB latency, active rooms |

---

## Socket.io Events

```
Client → Server:
  join_room      { roomId }
  code_change    { roomId, code }
  cursor_move    { roomId, position, username }
  chat_message   { roomId, message }
  language_change { roomId, language }
  leave_room     {}

Server → Client:
  room_state     { code, language, participants }   ← sent on join
  code_update    { code, senderId }
  cursor_update  { socketId, username, position }
  new_message    { username, message, timestamp }
  language_update { language }
  user_joined    { userId, username }
  user_left      { userId, username }
  error          { message }
```

---

## What I Learned Building This

- **WebSockets** are trickier than they look — handling disconnects, room cleanup, and broadcasting to the right people took a lot of debugging
- **Race conditions** — if two users type at exactly the same time, the last write wins (simple LWW). Real collaborative editors use Operational Transform (like Google Docs) — that's way more complex, something to explore next
- **JWT refresh tokens** — I wanted to understand auth properly so I implemented rotation from scratch rather than using a library
- **Judge0 API** — learned how code sandboxing actually works and why you can't just `exec()` user code on your server
- **Vanilla JS** — building a complex UI without React forced me to really understand the DOM, event delegation, and state management

---

## Known Limitations / Future Ideas

- [ ] No Operational Transform — last write wins for concurrent edits (known trade-off)
- [ ] No video/voice chat
- [ ] Judge0 free tier has rate limits — gets slow with many users
- [ ] Mobile layout needs work
- [ ] Would like to add GitHub OAuth login
- [ ] Want to add a file tree panel for multi-file projects

---

## Project Structure

```
devsync/
├── server.js              # Express app + Socket.io setup
├── routes/
│   ├── auth.js            # Register, login, refresh, logout
│   ├── rooms.js           # Room CRUD, invites, history
│   ├── execute.js         # Code execution via Judge0
│   └── ai.js              # Gemini AI review + fallback
├── middleware/
│   └── authenticate.js    # JWT auth middleware
├── db/
│   ├── pool.js            # PostgreSQL connection pool
│   ├── migrate.js         # Schema setup script
│   └── schema.sql         # Table definitions
├── public/
│   ├── index.html         # Single-page app shell
│   ├── app.js             # Dashboard + room management logic
│   ├── editor.js          # Monaco editor + socket sync
│   └── styles.css         # All styles
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

---

## License

MIT — feel free to use this for learning or inspiration.

---

*Built by [Dhairya](https://github.com/yourusername) — 2nd year CS student. Feedback welcome!*

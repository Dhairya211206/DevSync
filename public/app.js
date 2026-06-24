'use strict';
/* ═══════════════════════════════════════════════════════════════
   DevSync — Core (Auth + API + Rooms + UI)
   ═══════════════════════════════════════════════════════════════ */

const API = '';  // same-origin (served from Express)
let TOKEN   = localStorage.getItem('ds_tok') || null;
let REFRESH = localStorage.getItem('ds_ref') || null;
let ME      = null;
try {
  const raw = localStorage.getItem('ds_me');
  ME = raw ? JSON.parse(raw) : null;
} catch {
  localStorage.removeItem('ds_me');
}
if (TOKEN === 'null' || TOKEN === 'undefined') TOKEN = null;
if (REFRESH === 'null' || REFRESH === 'undefined') REFRESH = null;

let _sessionCheckController = null;
let _appEntered = false;
let _loginGraceUntil = 0;

// Expose state globally on window for other scripts (e.g. editor.js)
Object.defineProperty(window, 'TOKEN', {
  get: () => TOKEN,
  set: (val) => { TOKEN = val; }
});
Object.defineProperty(window, 'REFRESH', {
  get: () => REFRESH,
  set: (val) => { REFRESH = val; }
});
Object.defineProperty(window, 'ME', {
  get: () => ME,
  set: (val) => { ME = val; }
});

/* ═══ Helpers ═══════════════════════════════════════════════════ */
const $ = id => document.getElementById(id);
const esc = s => String(s || '')
  .replace(/&/g,'&amp;')
  .replace(/</g,'&lt;')
  .replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;')
  .replace(/'/g,'&#39;');

// Consistent avatar colors derived from username
const AVATAR_COLORS = ['#6366f1','#8b5cf6','#06b6d4','#10b981','#f59e0b','#ef4444','#ec4899'];
const hueColor = name => {
  let h = 0;
  for (const c of String(name || '?')) h = (h * 31 + c.charCodeAt(0)) % AVATAR_COLORS.length;
  return AVATAR_COLORS[Math.abs(h)];
};
window.hueColor = hueColor;

/* ── Button loading state ── */
function setBtn(id, loading) {
  const b = $(id);
  if (!b) return;
  const lbl = b.querySelector('.btn-label');
  const sp  = b.querySelector('.btn-spin');
  if (lbl) lbl.style.display = loading ? 'none' : '';
  if (sp)  sp.classList.toggle('hidden', !loading);
  b.disabled = loading;
}

/* ── Error display ── */
function showErr(id, msg) {
  const e = $(id);
  if (!e) return;
  e.textContent = msg;
  e.classList.remove('hidden');
}
function hideErr(id) {
  const e = $(id);
  if (e) e.classList.add('hidden');
}

/* ── Toast notifications ── */
function toast(msg, type = 'info', duration = 3500) {
  const z = $('toastZone');
  const d = document.createElement('div');
  d.className = `toast ${type}`;
  d.innerHTML = `<div class="t-dot"></div><span>${esc(msg)}</span>`;
  z.appendChild(d);
  setTimeout(() => {
    d.style.transition = 'opacity .35s, transform .35s';
    d.style.opacity = '0';
    d.style.transform = 'translateX(110%)';
    setTimeout(() => d.remove(), 380);
  }, duration);
}

/* ═══ API Helper ═════════════════════════════════════════════════ */
async function api(path, opts = {}) {
  opts.headers = { 'Content-Type': 'application/json', ...opts.headers };
  if (TOKEN) opts.headers['Authorization'] = 'Bearer ' + TOKEN;

  let r = await fetch('/api' + path, opts);

  // Auto-refresh on 401
  if (r.status === 401 && REFRESH) {
    const t = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: REFRESH }),
    });

    if (t.ok) {
      const d = await t.json();
      TOKEN = d.accessToken;
      localStorage.setItem('ds_tok', TOKEN);
      opts.headers['Authorization'] = 'Bearer ' + TOKEN;
      r = await fetch('/api' + path, opts);
    } else if (Date.now() < _loginGraceUntil || opts.skipAutoLogout) {
      return null;
    } else {
      doLogout();
      return null;
    }
  }
  return r;
}
window.api = api;
window.toast = toast;

/* ═══ AUTH ═══════════════════════════════════════════════════════ */
function switchTab(tab) {
  const isLogin = tab === 'login';
  $('loginForm').classList.toggle('hidden', !isLogin);
  $('registerForm').classList.toggle('hidden', isLogin);
  $('tabLogin').classList.toggle('active', isLogin);
  $('tabRegister').classList.toggle('active', !isLogin);
  hideErr('loginError');
  hideErr('registerError');
}
window.switchTab = switchTab;

async function handleLogin(e) {
  e.preventDefault();
  hideErr('loginError');
  cancelSessionCheck();

  const email    = $('loginEmail').value.trim();
  const password = $('loginPassword').value;

  if (!email || !password) {
    showErr('loginError', 'Email and password are required');
    return;
  }

  setBtn('loginBtn', true);
  try {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const d = await r.json();
    if (!r.ok) {
      showErr('loginError', d.error || 'Login failed');
      return;
    }
    saveSession(d);
    enterApp();
  } catch {
    showErr('loginError', 'Cannot reach server. Please check your connection.');
  } finally {
    setBtn('loginBtn', false);
  }
}

async function handleRegister(e) {
  e.preventDefault();
  hideErr('registerError');
  cancelSessionCheck();

  const username = $('regUsername').value.trim();
  const email    = $('regEmail').value.trim();
  const password = $('regPassword').value;

  if (!username || username.length < 3) {
    showErr('registerError', 'Username must be at least 3 characters');
    return;
  }
  if (!/^[a-zA-Z0-9_]+$/.test(username)) {
    showErr('registerError', 'Username can only contain letters, numbers, and underscores');
    return;
  }
  if (!email || !/\S+@\S+\.\S+/.test(email)) {
    showErr('registerError', 'Please enter a valid email address');
    return;
  }
  if (!password || password.length < 6) {
    showErr('registerError', 'Password must be at least 6 characters');
    return;
  }

  setBtn('registerBtn', true);
  try {
    const r = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email, password }),
    });
    const d = await r.json();
    if (!r.ok) {
      showErr('registerError', d.error || 'Registration failed');
      return;
    }
    saveSession(d);
    enterApp();
    toast('Welcome to DevSync, ' + d.user.username + '! 🎉', 'success');
  } catch {
    showErr('registerError', 'Cannot reach server. Please check your connection.');
  } finally {
    setBtn('registerBtn', false);
  }
}

function saveSession(d) {
  TOKEN   = d.accessToken;
  REFRESH = d.refreshToken;
  ME      = d.user;
  localStorage.setItem('ds_tok', TOKEN);
  localStorage.setItem('ds_ref', REFRESH);
  localStorage.setItem('ds_me', JSON.stringify(ME));
  _loginGraceUntil = Date.now() + 20000;
}

function cancelSessionCheck() {
  if (_sessionCheckController) {
    _sessionCheckController.abort();
    _sessionCheckController = null;
  }
}

function hasStoredSession() {
  return !!(TOKEN && REFRESH && ME && ME.id);
}

function clearStoredSession() {
  localStorage.removeItem('ds_tok');
  localStorage.removeItem('ds_ref');
  localStorage.removeItem('ds_me');
  TOKEN = null;
  REFRESH = null;
  ME = null;
}

function doLogout() {
  cancelSessionCheck();
  _appEntered = false;
  _loginGraceUntil = 0;
  if (REFRESH) {
    fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: REFRESH }),
    }).catch(() => {});
  }
  localStorage.clear();
  TOKEN = null; REFRESH = null; ME = null;

  if (window._socket) {
    window._socket.disconnect();
    window._socket = null;
  }

  $('app').classList.add('hidden');
  $('authOverlay').classList.remove('hidden');
  startCanvas();

  // Reset forms
  $('loginForm').reset();
  $('registerForm').reset();
  hideErr('loginError');
  hideErr('registerError');
  switchTab('login');
}

function enterApp() {
  if (!ME?.username) return;
  _appEntered = true;
  cancelSessionCheck();

  $('loadingScreen').classList.add('hidden');
  $('authOverlay').classList.add('hidden');
  $('app').classList.remove('hidden');

  const av = $('navAvatar');
  if (av) {
    av.textContent = ME.username[0].toUpperCase();
    av.style.background = ME.avatar_color || hueColor(ME.username);
  }
  const navUser = $('navUser');
  if (navUser) navUser.textContent = ME.username;

  // Update welcome name on dashboard
  const wn = $('welcomeName');
  if (wn) wn.textContent = ME.username;

  showDashboard();

  // Auto-join pending room or invite (from invite link)
  if (window._pendingRoomId) {
    const id = window._pendingRoomId;
    window._pendingRoomId = null;
    history.replaceState({}, '', '/');
    setTimeout(() => enterRoom(id, 'Invited Room'), 700);
  } else if (window._pendingInvite) {
    const token = window._pendingInvite;
    window._pendingInvite = null;
    history.replaceState({}, '', '/');
    setTimeout(() => joinViaInvite(token), 700);
  }
}

/* ═══ DASHBOARD ═══════════════════════════════════════════════════ */
let roomFilter = 'public';

function showDashboard() {
  $('dashboard').classList.remove('hidden');
  $('workspace').classList.add('hidden');
  $('breadcrumb').classList.add('hidden');

  if (window._socket) {
    window._socket.emit('leave_room');
    if (typeof window.resetRoomConnection === 'function') {
      window.resetRoomConnection();
    } else {
      window._socket.disconnect();
      window._socket = null;
    }
  }
  window._currentRoom = null;
  loadRooms();
}

async function loadRooms() {
  const g = $('roomsGrid');
  g.innerHTML = '<div class="grid-loading"><div class="spin-ring lg"></div><p>Loading rooms...</p></div>';

  try {
    const r = await api(roomFilter === 'mine' ? '/rooms/mine' : '/rooms', { skipAutoLogout: true });
    if (!r) {
      g.innerHTML = `<div class="empty-state">
        <p>Could not load rooms</p>
        <span>Your session may have expired, or the server is busy. Try again.</span>
        <button class="btn-primary-sm" style="margin-top:14px" onclick="loadRooms()">Retry</button>
      </div>`;
      return;
    }
    const d = await r.json();
    const rooms = Array.isArray(d.rooms) ? d.rooms : [];
    $('roomCount').textContent = rooms.length;

    // Store rooms for client-side search
    window._allRooms = rooms;

    if (!rooms.length) {
      const msg = roomFilter === 'mine' ? 'Create your first room to get started' : 'No public rooms yet — create one!';
      g.innerHTML = `<div class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--indigo-lt);margin-bottom:12px;"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
        <p>No rooms found</p>
        <span>${msg}</span>
      </div>`;
      return;
    }

    renderRoomGrid(rooms);

    // Apply existing search filter if any
    const searchVal = $('roomSearch')?.value?.trim().toLowerCase();
    if (searchVal) filterRoomsBySearch(searchVal);
  } catch {
    g.innerHTML = `<div class="empty-state">
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--red);margin-bottom:12px;"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
      <p>Failed to load rooms</p>
      <span>Check your connection and try again</span>
      <button class="btn-primary-sm" style="margin-top:14px" onclick="loadRooms()">Retry</button>
    </div>`;
  }
}
window.loadRooms = loadRooms;

function renderRoomGrid(rooms) {
  const g = $('roomsGrid');
  if (!rooms.length) {
    const msg = roomFilter === 'mine' ? 'No rooms match your search' : 'No rooms match your search';
    g.innerHTML = `<div class="empty-state">
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);margin-bottom:12px;"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      <p>No results</p>
      <span>${msg}</span>
    </div>`;
    return;
  }
  g.innerHTML = rooms.map(renderRoomCard).join('');
  g.querySelectorAll('.room-card').forEach(c => {
    c.addEventListener('click', ev => {
      if (ev.target.closest('.rc-del')) return;
      enterRoom(c.dataset.id, c.dataset.name);
    });
    const del = c.querySelector('.rc-del');
    if (del) del.addEventListener('click', (ev) => { ev.stopPropagation(); deleteRoom(c.dataset.id, c.dataset.name); });
  });
}

function filterRoomsBySearch(query) {
  const rooms = window._allRooms || [];
  if (!query) { renderRoomGrid(rooms); return; }
  const filtered = rooms.filter(r =>
    (r.name || '').toLowerCase().includes(query) ||
    (r.description || '').toLowerCase().includes(query) ||
    (r.language || '').toLowerCase().includes(query) ||
    (r.owner_name || '').toLowerCase().includes(query)
  );
  renderRoomGrid(filtered);
}

function renderRoomCard(r) {
  const init    = (r.owner_name || '?')[0].toUpperCase();
  const isOwner = ME && r.owner_id === ME.id;
  const langColor = {
    javascript: '#f7df1e', python: '#3776ab', typescript: '#3178c6',
    java: '#f89820', cpp: '#659ad2', go: '#00add8',
  }[r.language] || 'var(--cyan)';

  const ago = timeAgo(r.updated_at);

  return `<div class="room-card" data-id="${r.id}" data-name="${esc(r.name)}" tabindex="0" role="button" aria-label="Enter room ${esc(r.name)}">
    <div class="rc-top">
      <div class="rc-name">${esc(r.name)}</div>
      <span class="rc-lang" style="color:${langColor};border-color:${langColor}33;background:${langColor}10">${esc(r.language)}</span>
    </div>
    <div class="rc-desc">${esc(r.description || 'No description')}</div>
    <div class="rc-foot">
      <div class="rc-owner">
        <div class="rc-avatar" style="background:${r.owner_color || hueColor(r.owner_name)}">${init}</div>
        ${esc(r.owner_name || 'Unknown')}${isOwner ? ' <span class="you-badge">(you)</span>' : ''}
      </div>
      <div class="rc-meta">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
        ${r.participant_count || 0}
        <span class="rc-time">${ago}</span>
        ${isOwner ? `<button class="rc-del" title="Delete room" aria-label="Delete room">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
        </button>` : ''}
      </div>
    </div>
  </div>`;
}

function timeAgo(dateStr) {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

async function deleteRoom(id, name) {
  if (!confirm(`Delete room "${name}"?\nThis cannot be undone.`)) return;
  const r = await api('/rooms/' + id, { method: 'DELETE' });
  if (!r) return;
  if (r.ok) {
    toast('Room deleted', 'info');
    loadRooms();
  } else {
    const d = await r.json();
    toast(d.error || 'Could not delete room', 'error');
  }
}

/* ═══ MODALS ═══════════════════════════════════════════════════ */
function openModal() {
  $('modalOverlay').classList.remove('hidden');
  setTimeout(() => $('newRoomName').focus(), 80);
}
function closeModal() {
  $('modalOverlay').classList.add('hidden');
  $('createRoomForm').reset();
  hideErr('createRoomErr');
}

function openJoinModal() {
  $('joinModalOverlay').classList.remove('hidden');
  setTimeout(() => $('joinRoomId').focus(), 80);
}
function closeJoinModal() {
  $('joinModalOverlay').classList.add('hidden');
  $('joinRoomId').value = '';
  hideErr('joinRoomErr');
}

async function handleCreateRoom(e) {
  e.preventDefault();
  hideErr('createRoomErr');

  const name   = $('newRoomName').value.trim();
  const desc   = $('newRoomDesc').value.trim();
  const lang   = $('newRoomLang').value;
  const pub    = $('newRoomPublic').checked;

  if (!name) { showErr('createRoomErr', 'Room name is required'); return; }

  setBtn('createRoomSubmit', true);
  try {
    const r = await api('/rooms', {
      method: 'POST',
      body: JSON.stringify({ name, description: desc, language: lang, is_public: pub }),
    });
    if (!r) return;
    const d = await r.json();
    if (!r.ok) { showErr('createRoomErr', d.error || 'Failed to create room'); return; }
    closeModal();
    toast('Room created! 🎉', 'success');
    enterRoom(d.room.id, d.room.name);
  } catch {
    showErr('createRoomErr', 'Cannot reach server');
  } finally {
    setBtn('createRoomSubmit', false);
  }
}

async function handleJoinRoom() {
  hideErr('joinRoomErr');
  let input = $('joinRoomId').value.trim();
  if (!input) { showErr('joinRoomErr', 'Please enter a Room ID'); return; }

  // Extract UUID from a full URL if pasted
  const uuidMatch = input.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) input = uuidMatch[0];

  setBtn('joinRoomSubmit', true);
  try {
    const r = await api('/rooms/' + input);
    if (!r) return;
    const d = await r.json();
    if (!r.ok) { showErr('joinRoomErr', d.error || 'Room not found'); return; }
    closeJoinModal();
    enterRoom(d.room.id, d.room.name);
  } catch {
    showErr('joinRoomErr', 'Cannot reach server');
  } finally {
    setBtn('joinRoomSubmit', false);
  }
}

/* ═══ ENTER ROOM ════════════════════════════════════════════════ */
function syncAuthFromStorage() {
  const t = localStorage.getItem('ds_tok');
  const r = localStorage.getItem('ds_ref');
  if (t && t !== 'null' && t !== 'undefined') {
    TOKEN = t;
    window.TOKEN = t;
  }
  if (r && r !== 'null' && r !== 'undefined') {
    REFRESH = r;
    window.REFRESH = r;
  }
}

async function enterRoom(id, name) {
  const r = await api('/rooms/' + id);
  if (!r) { toast('Session expired — please log in again', 'error'); return; }
  const d = await r.json();
  if (!r.ok) { toast(d.error || 'Room not found', 'error'); return; }

  syncAuthFromStorage();
  window._currentRoom = d.room;

  $('dashboard').classList.add('hidden');
  $('workspace').classList.remove('hidden');
  $('breadcrumb').classList.remove('hidden');
  $('crumbRoom').textContent = name;
  $('languageSelect').value = d.room.language || 'javascript';

  // Update room ID display in sidebar
  const short = id.split('-')[0];
  const roomIdEl = $('roomIdShort');
  if (roomIdEl) roomIdEl.textContent = short + '...';

  const startEditor = window.initEditor;
  if (typeof startEditor !== 'function') {
    toast('Editor failed to load — hard refresh the page (Ctrl+Shift+R)', 'error');
    if (typeof window.setSyncState === 'function') window.setSyncState('dead');
    return;
  }
  if (typeof window.setSyncState === 'function') window.setSyncState('connecting');
  startEditor(d.room);
}

/* ═══ COPY HELPERS ══════════════════════════════════════════════ */
async function copyToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMsg || 'Copied!', 'success');
  } catch {
    // Fallback for non-HTTPS
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(successMsg || 'Copied!', 'success');
  }
}

// Generate a real invite token and copy the link
async function copyRoomLink() {
  const room = window._currentRoom;
  if (!room) return;

  try {
    const r = await api('/rooms/' + room.id + '/invites', {
      method: 'POST',
      body: JSON.stringify({ expiresInHours: 24, maxUses: 10 }),
    });
    if (!r) return;
    const d = await r.json();
    if (!r.ok) {
      // Fallback: copy plain room ID link
      copyToClipboard(`${location.origin}/?room=${room.id}`, 'Room link copied (no invite token)!');
      return;
    }
    copyToClipboard(d.inviteUrl, '🔗 Invite link copied! Valid 24h.');
  } catch {
    // Fallback on any error
    copyToClipboard(`${location.origin}/?room=${room.id}`, 'Room link copied!');
  }
}

function copyRoomId() {
  const room = window._currentRoom;
  if (!room) return;
  copyToClipboard(room.id, 'Room ID copied!');
}

/* ═══ AUTH CANVAS ANIMATION ════════════════════════════════════ */
function startCanvas() {
  const canvas = $('authCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  function resize() {
    canvas.width  = window.innerWidth;
    canvas.height = window.innerHeight;
  }
  resize();
  window.addEventListener('resize', resize);

  const orbs = [
    { x: 0.15, y: 0.2,  r: 300, c: '99,102,241', spd: 0.3, t: 0 },
    { x: 0.85, y: 0.8,  r: 250, c: '139,92,246', spd: 0.5, t: 2 },
    { x: 0.5,  y: 0.5,  r: 200, c: '6,182,212',  spd: 0.4, t: 4 },
  ];

  let rafId;
  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    orbs.forEach(o => {
      o.t += 0.008;
      const x = o.x * canvas.width;
      const y = o.y * canvas.height + Math.sin(o.t * o.spd) * 50;
      const g = ctx.createRadialGradient(x, y, 0, x, y, o.r);
      g.addColorStop(0, `rgba(${o.c},.16)`);
      g.addColorStop(1, `rgba(${o.c},0)`);
      ctx.beginPath();
      ctx.arc(x, y, o.r, 0, Math.PI * 2);
      ctx.fillStyle = g;
      ctx.fill();
    });
    rafId = requestAnimationFrame(draw);
  }
  draw();

  // Stop animation when auth overlay hidden
  const obs = new MutationObserver(() => {
    if ($('authOverlay').classList.contains('hidden')) {
      cancelAnimationFrame(rafId);
      obs.disconnect();
    }
  });
  obs.observe($('authOverlay'), { attributes: true });
}

/* ─── Status modal helpers ─── */
function openStatusModal() {
  $('statusModalOverlay').classList.remove('hidden');
  checkSystemStatus();
}

function closeStatusModal() {
  $('statusModalOverlay').classList.add('hidden');
}

async function checkSystemStatus() {
  const setStatus = (id, state, text) => {
    const el = $(id);
    if (!el) return;
    el.className = 'status-value ' + state;
    el.textContent = text;
  };

  // Reset all to loading
  ['statusDb','statusApi','statusSocket','statusAi','statusJudge'].forEach(id =>
    setStatus(id, 'loading', 'Checking...')
  );

  // Check API health (now returns rich data)
  try {
    const start = Date.now();
    const r = await fetch('/api/health');
    const d = await r.json();
    const elapsed = Date.now() - start;

    if (r.ok && d.status === 'ok') {
      setStatus('statusApi', 'ok', `Online (${elapsed}ms round-trip)`);
      setStatus('statusDb', 'ok',
        `Connected · ${d.db?.latencyMs ?? '?'}ms · ${d.db?.totalRooms ?? '?'} rooms`);

      const sockets = d.realtime?.socketConnections ?? '?';
      const online  = d.realtime?.onlineUsers ?? '?';
      setStatus('statusSocket', 'ok', `${sockets} sockets · ${online} users online`);
    } else {
      setStatus('statusApi', 'error', 'Server Error');
      setStatus('statusDb', 'error', d.db?.error || 'Disconnected');
      setStatus('statusSocket', 'error', 'Unknown');
    }
  } catch {
    setStatus('statusApi', 'error', 'Offline ✗');
    setStatus('statusDb', 'error', 'Offline ✗');
    setStatus('statusSocket', 'error', 'Offline ✗');
  }

  // Check AI
  if (!TOKEN) {
    setStatus('statusAi', 'loading', 'Sign in to check');
    setStatus('statusJudge', 'loading', 'Sign in to check');
    return;
  }

  // Check AI review endpoint
  try {
    const r = await api('/ai/review', {
      method: 'POST',
      body: JSON.stringify({ code: 'console.log("hi")', language: 'javascript' })
    });
    if (r && r.ok) {
      const d = await r.json();
      setStatus('statusAi', d?.review?.demo ? 'loading' : 'ok',
        d?.review?.demo ? 'Demo Mode (no Gemini key)' : 'Gemini API ✓');
    } else {
      setStatus('statusAi', 'error', 'Error');
    }
  } catch {
    setStatus('statusAi', 'error', 'Offline ✗');
  }

  // Check code execution
  try {
    const r = await api('/execute', {
      method: 'POST',
      body: JSON.stringify({ code: 'console.log(42)', language: 'javascript' })
    });
    if (r && r.ok) {
      const d = await r.json();
      setStatus('statusJudge', d.sandboxed ? 'ok' : 'loading',
        d.sandboxed ? `Judge0 CE ✓ (${d.executionTime}ms)` : `Native fallback (${d.executionTime}ms)`);
    } else {
      setStatus('statusJudge', 'error', 'Error');
    }
  } catch {
    setStatus('statusJudge', 'error', 'Offline ✗');
  }
}

/* ─── Docs modal helpers ─── */
function openDocsModal() {
  $('docsModalOverlay').classList.remove('hidden');
}

function closeDocsModal() {
  $('docsModalOverlay').classList.add('hidden');
}

window.openStatusModal = openStatusModal;
window.openDocsModal = openDocsModal;

function showAuthOverlay(pendingRoom, pendingInvite) {
  if (_appEntered) return;
  $('loadingScreen')?.classList.add('hidden');
  $('authOverlay')?.classList.remove('hidden');
  $('app')?.classList.add('hidden');
  startCanvas();
  if (pendingInvite) {
    window._pendingInvite = pendingInvite;
    toast('Sign in to join the invited room', 'info');
  } else if (pendingRoom) {
    window._pendingRoomId = pendingRoom;
    toast('Sign in to join the shared room', 'info');
  }
}

function initAuthUI() {
  const overlay = $('authOverlay');
  if (overlay) {
    overlay.addEventListener('click', (e) => {
      if (e.target.closest('#tabLogin')) { e.preventDefault(); switchTab('login'); }
      if (e.target.closest('#tabRegister')) { e.preventDefault(); switchTab('register'); }
    });
  }

  $('tabLogin')?.addEventListener('click', (e) => { e.preventDefault(); switchTab('login'); });
  $('tabRegister')?.addEventListener('click', (e) => { e.preventDefault(); switchTab('register'); });
  $('loginForm')?.addEventListener('submit', handleLogin);
  $('registerForm')?.addEventListener('submit', handleRegister);
  $('logoutBtn')?.addEventListener('click', doLogout);

  $('toggleLoginPw')?.addEventListener('click', () => {
    const i = $('loginPassword');
    if (!i) return;
    i.type = i.type === 'password' ? 'text' : 'password';
    const svg = $('toggleLoginPw')?.querySelector('svg');
    if (svg) svg.style.opacity = i.type === 'text' ? '0.5' : '1';
  });
  $('toggleRegPw')?.addEventListener('click', () => {
    const i = $('regPassword');
    if (!i) return;
    i.type = i.type === 'password' ? 'text' : 'password';
    const svg = $('toggleRegPw')?.querySelector('svg');
    if (svg) svg.style.opacity = i.type === 'text' ? '0.5' : '1';
  });
}

function restoreSession(urlRoom, urlInvite) {
  if (!hasStoredSession()) {
    showAuthOverlay(urlRoom, urlInvite);
    return;
  }

  cancelSessionCheck();
  _sessionCheckController = new AbortController();
  const controller = _sessionCheckController;
  const fetchTimeout = setTimeout(() => controller.abort(), 15000);

  fetch('/api/auth/me', {
    headers: { Authorization: 'Bearer ' + TOKEN },
    signal: controller.signal,
  })
    .then(async (r) => {
      clearTimeout(fetchTimeout);
      if (_appEntered) return;

      if (r.ok) {
        const d = await r.json();
        ME = d.user;
        localStorage.setItem('ds_me', JSON.stringify(ME));
        enterApp();
        if (urlInvite) {
          history.replaceState({}, '', '/');
          setTimeout(() => joinViaInvite(urlInvite), 600);
        } else if (urlRoom) {
          history.replaceState({}, '', '/');
          setTimeout(() => enterRoom(urlRoom, 'Shared Room'), 500);
        }
        return;
      }

      if (r.status === 401 && REFRESH) {
        const t = await fetch('/api/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: REFRESH }),
        });
        if (_appEntered) return;
        if (t.ok) {
          const td = await t.json();
          TOKEN = td.accessToken;
          localStorage.setItem('ds_tok', TOKEN);
          enterApp();
          if (urlInvite) {
            history.replaceState({}, '', '/');
            setTimeout(() => joinViaInvite(urlInvite), 600);
          } else if (urlRoom) {
            history.replaceState({}, '', '/');
            setTimeout(() => enterRoom(urlRoom, 'Shared Room'), 500);
          }
          return;
        }
      }

      clearStoredSession();
      showAuthOverlay(urlRoom, urlInvite);
    })
    .catch((err) => {
      clearTimeout(fetchTimeout);
      if (_appEntered) return;
      console.warn('Session check failed:', err.name || err.message);
      showAuthOverlay(urlRoom, urlInvite);
    });
}

window.handleLogin = handleLogin;
window.handleRegister = handleRegister;

/* ═══ BOOT ══════════════════════════════════════════════════════ */
function bootDevSync() {
  try {

  if (window.__emergencyTimer) {
    clearTimeout(window.__emergencyTimer);
    window.__emergencyTimer = null;
  }

  // Unblock the UI immediately — loading screen was blocking all auth clicks
  $('loadingScreen')?.classList.add('hidden');
  initAuthUI();

  /* -- Dashboard events -- */
  $('createRoomBtn')?.addEventListener('click',  openModal);
  $('heroCreateBtn')?.addEventListener('click',  openModal);
  $('heroJoinBtn')?.addEventListener('click',    openJoinModal);
  $('refreshRoomsBtn')?.addEventListener('click', loadRooms);
  $('backToRooms')?.addEventListener('click',    showDashboard);

  // Nav filter buttons
  $('navPublicBtn')?.addEventListener('click', () => {
    roomFilter = 'public';
    $('navPublicBtn').classList.add('active');
    $('navMineBtn').classList.remove('active');
    $('tabPublicRooms').classList.add('active');
    $('tabMyRooms').classList.remove('active');
    loadRooms();
  });
  $('navMineBtn')?.addEventListener('click', () => {
    roomFilter = 'mine';
    $('navMineBtn').classList.add('active');
    $('navPublicBtn').classList.remove('active');
    $('tabMyRooms').classList.add('active');
    $('tabPublicRooms').classList.remove('active');
    loadRooms();
  });

  $('tabPublicRooms')?.addEventListener('click', () => {
    roomFilter = 'public';
    $('tabPublicRooms').classList.add('active');
    $('tabMyRooms').classList.remove('active');
    $('navPublicBtn')?.classList.add('active');
    $('navMineBtn')?.classList.remove('active');
    loadRooms();
  });
  $('tabMyRooms')?.addEventListener('click', () => {
    roomFilter = 'mine';
    $('tabMyRooms').classList.add('active');
    $('tabPublicRooms').classList.remove('active');
    $('navMineBtn')?.classList.add('active');
    $('navPublicBtn')?.classList.remove('active');
    loadRooms();
  });

  // Room search - live filter
  $('roomSearch')?.addEventListener('input', function() {
    const query = this.value.trim().toLowerCase();
    filterRoomsBySearch(query);
  });
  $('roomSearch')?.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.target.value = ''; filterRoomsBySearch(''); }
  });

  /* ── Create room modal ── */
  $('closeModal')?.addEventListener('click',   closeModal);
  $('cancelModal')?.addEventListener('click',  closeModal);
  $('modalOverlay')?.addEventListener('click', e => { if (e.target === $('modalOverlay')) closeModal(); });
  $('createRoomForm')?.addEventListener('submit', handleCreateRoom);

  /* ── Join by ID modal ── */
  $('closeJoinModal')?.addEventListener('click',   closeJoinModal);
  $('cancelJoinModal')?.addEventListener('click',  closeJoinModal);
  $('joinModalOverlay')?.addEventListener('click', e => { if (e.target === $('joinModalOverlay')) closeJoinModal(); });
  $('joinRoomSubmit')?.addEventListener('click',   handleJoinRoom);
  $('joinRoomId')?.addEventListener('keydown',     e => { if (e.key === 'Enter') handleJoinRoom(); });

  /* ── Copy buttons ── */
  $('copyRoomLinkBtn')?.addEventListener('click', copyRoomLink);
  $('copyRoomIdBtn')?.addEventListener('click',   copyRoomId);

  /* ── Close modals on Escape ── */
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeModal();
      closeJoinModal();
      closeStatusModal();
      closeDocsModal();
    }
  });

  /* ── Status & Docs Modals ── */
  $('navStatusBtn')?.addEventListener('click', openStatusModal);
  $('navDocsBtn')?.addEventListener('click', openDocsModal);

  $('closeStatusModal')?.addEventListener('click', closeStatusModal);
  $('closeStatusModalBtn')?.addEventListener('click', closeStatusModal);
  $('statusModalOverlay')?.addEventListener('click', e => { if (e.target === $('statusModalOverlay')) closeStatusModal(); });
  $('refreshStatusBtn')?.addEventListener('click', checkSystemStatus);

  $('closeDocsModal')?.addEventListener('click', closeDocsModal);
  $('closeDocsModalBtn')?.addEventListener('click', closeDocsModal);
  $('docsModalOverlay')?.addEventListener('click', e => { if (e.target === $('docsModalOverlay')) closeDocsModal(); });

  /* ── Quick Sandbox ── */
  async function handleQuickSandbox() {
    const btn = $('quickSandboxBtn');
    if (btn) btn.disabled = true;

    const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const name = `Sandbox (${ME?.username || 'Guest'}) ${ts}`;
    const desc = `Instant sandbox playground.`;

    try {
      const r = await api('/rooms', {
        method: 'POST',
        body: JSON.stringify({ name, description: desc, language: 'javascript', is_public: true }),
      });
      if (!r) return;
      const d = await r.json();
      if (!r.ok) { toast(d.error || 'Failed to create sandbox', 'error'); return; }
      toast('Sandbox ready! 🚀', 'success');
      enterRoom(d.room.id, d.room.name);
    } catch (e) {
      toast('Cannot reach server', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('quickSandboxBtn')?.addEventListener('click', handleQuickSandbox);

  /* ── Guest Demo Mode ── */
  async function handleGuestDemo() {
    const btn = $('guestDemoBtn');
    const navBtn = $('guestDemoBtnLp');
    
    const setDemoBtnLoading = (loading) => {
      if (btn) {
        btn.disabled = loading;
        btn.innerHTML = loading 
          ? '<div class="spin" style="width:14px;height:14px;margin-right:8px;border-width:2px"></div>Launching...'
          : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg> Try Live Demo →`;
      }
      if (navBtn) navBtn.disabled = loading;
    };

    setDemoBtnLoading(true);
    toast('Provisioning guest environment... ⚡', 'info');

    try {
      const rand = Math.floor(Math.random() * 90000) + 10000;
      const username = `Guest_${rand}`;
      const email = `guest_${rand}@devsync.local`;
      const password = `guest_pass_${rand}_secure`;

      const regResp = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password }),
      });

      const regData = await regResp.json();
      if (!regResp.ok) {
        toast(regData.error || 'Failed to initialize demo', 'error');
        setDemoBtnLoading(false);
        return;
      }

      saveSession(regData);
      enterApp();
      toast(`Welcome, ${username}! (Guest Account) 🎉`, 'success');

      toast('Creating temporary playground... 🚀', 'success');
      const roomResp = await api('/rooms', {
        method: 'POST',
        body: JSON.stringify({
          name: `${username}'s Workspace ⚡`,
          description: `Temporary workspace for ${username}. Share the link to code together!`,
          language: 'javascript',
          is_public: true
        }),
      });

      const roomData = await roomResp.json();
      if (!roomResp.ok) {
        toast(roomData.error || 'Failed to allocate demo room', 'error');
        return;
      }

      enterRoom(roomData.room.id, roomData.room.name);
    } catch (err) {
      console.error('Guest demo error:', err);
      toast('Demo service temporarily unavailable', 'error');
    } finally {
      setDemoBtnLoading(false);
    }
  }

  $('guestDemoBtn')?.addEventListener('click', handleGuestDemo);
  $('guestDemoBtnLp')?.addEventListener('click', handleGuestDemo);

  /* ── Room card keyboard nav ── */
  $('roomsGrid')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList.contains('room-card')) {
      enterRoom(e.target.dataset.id, e.target.dataset.name);
    }
  });

  /* ── Check for ?invite= or ?room= in URL ── */
  const urlParams  = new URLSearchParams(location.search);
  const urlRoom    = urlParams.get('room');
  const urlInvite  = urlParams.get('invite');

  /* ── Boot sequence ── */
  console.log('DevSync boot:', hasStoredSession() ? 'restoring session' : 'showing login');

  if (hasStoredSession()) {
    showAuthOverlay(urlRoom, urlInvite);
    restoreSession(urlRoom, urlInvite);
  } else {
    showAuthOverlay(urlRoom, urlInvite);
  }

  } catch (err) {
    console.error('CRITICAL RUNTIME ERROR during boot:', err);
    $('loadingScreen')?.classList.add('hidden');
    showAuthOverlay();
    const errDiv = document.createElement('div');
    errDiv.style = 'position:fixed;top:10px;left:10px;right:10px;background:rgba(255,0,0,0.9);color:white;padding:20px;z-index:99999;border-radius:8px;font-family:monospace;font-size:14px;white-space:pre-wrap;box-shadow:0 0 20px black;';
    errDiv.textContent = 'CRITICAL INITIALIZATION ERROR:\n' + err.stack;
    document.body.appendChild(errDiv);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootDevSync);
} else {
  bootDevSync();
}

/* ═══ INVITE SYSTEM ═════════════════════════════════════════════ */
// Join a room via an invite token (the ?invite=TOKEN URL param)
async function joinViaInvite(token) {
  try {
    const r = await api('/rooms/join/' + token);
    if (!r) return;
    const d = await r.json();
    if (r.ok) {
      toast(`Joined "${d.roomName}" via invite link! 🎉`, 'success');
      enterRoom(d.roomId, d.roomName);
    } else {
      toast(d.error || 'Invite link is invalid or expired', 'error');
    }
  } catch {
    toast('Could not process invite link', 'error');
  }
}

// Handle pending invite after login
const _origEnterApp = typeof enterApp !== 'undefined' ? enterApp : null;
Object.defineProperty(window, '_pendingInvite', {
  set(val) {
    this.__pendingInvite = val;
  },
  get() {
    return this.__pendingInvite;
  }
});

/* ═══ HISTORY PANEL ═════════════════════════════════════════════ */
// Opens the run history for the current room — lets users jump back to any past run
async function openHistoryPanel() {
  const room = window._currentRoom;
  if (!room) { toast('Enter a room first', 'info'); return; }

  // Show history in the bottom panel
  const panel = $('bottomPanel');
  panel.classList.remove('hidden');

  // Switch to AI tab area and repurpose it for history
  $('bpOutputTab').classList.remove('active');
  $('bpAiTab').classList.remove('active');
  $('bpOutputContent').classList.add('hidden');
  $('bpAiContent').classList.add('hidden');

  // Create/show history tab
  let histTab = $('bpHistoryTab');
  let histContent = $('bpHistoryContent');

  if (!histTab) {
    // Create the tab dynamically
    histTab = document.createElement('button');
    histTab.id = 'bpHistoryTab';
    histTab.className = 'bp-tab';
    histTab.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg> History`;
    $('bpOutputTab').parentNode.insertBefore(histTab, $('bpAiTab').nextSibling);
    histTab.addEventListener('click', openHistoryPanel);

    histContent = document.createElement('div');
    histContent.id = 'bpHistoryContent';
    histContent.className = 'bp-body';
    panel.appendChild(histContent);
  }

  histTab.classList.add('active');
  histContent.classList.remove('hidden');
  histContent.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted)"><div class="spin-ring" style="margin:0 auto 12px"></div><p>Loading history...</p></div>';

  try {
    const r = await api('/rooms/' + room.id + '/history');
    if (!r) return;
    const d = await r.json();
    renderHistory(histContent, d.history || []);
  } catch {
    histContent.innerHTML = '<p style="padding:20px;color:var(--muted)">Failed to load history.</p>';
  }
}

function renderHistory(container, history) {
  if (!history.length) {
    container.innerHTML = `
      <div style="padding:30px;text-align:center">
        <div style="font-size:28px;margin-bottom:12px">📜</div>
        <p style="color:var(--muted);font-size:13px">No runs yet. Hit Run Code to start!</p>
      </div>`;
    return;
  }

  container.innerHTML = `
    <div style="padding:10px 14px 6px;font-size:10px;font-weight:700;color:var(--dim);text-transform:uppercase;letter-spacing:.1em">
      Run History (last ${history.length} runs)
    </div>
    <div style="display:flex;flex-direction:column;gap:6px;padding:0 14px 14px">
      ${history.map((h, i) => `
        <div style="
          background:rgba(255,255,255,.025);
          border:1px solid rgba(255,255,255,.06);
          border-left:3px solid ${h.has_error ? 'var(--red)' : 'var(--green)'};
          border-radius:0 8px 8px 0;
          padding:10px 14px;
          cursor:pointer;
          transition:background .15s;
        " onclick="restoreFromHistory(${i})" title="Click to restore this code">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
            <span style="font-size:11px;font-weight:600;color:${h.has_error ? 'var(--red)' : 'var(--green)'}">
              ${h.has_error ? '✗ Error' : '✓ OK'}
            </span>
            <span style="font-size:10px;color:var(--dim)">${timeAgo(h.created_at)}</span>
          </div>
          <div style="font-size:11px;color:var(--muted);display:flex;gap:10px">
            <span>🌐 ${esc(h.language)}</span>
            ${h.exec_time ? `<span>⏱ ${h.exec_time}ms</span>` : ''}
            <span>👤 ${esc(h.run_by)}</span>
          </div>
          <pre style="font-family:'JetBrains Mono',monospace;font-size:11px;color:var(--dim);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%">${esc((h.code || '').split('\n').slice(0,2).join(' ↵ '))}</pre>
        </div>
      `).join('')}
    </div>`;

  // Store history data for restore
  window._roomHistory = history;
}

function restoreFromHistory(index) {
  const h = window._roomHistory?.[index];
  if (!h) return;
  if (!confirm(`Restore code from ${timeAgo(h.created_at)}? This will replace the current editor content.`)) return;
  if (typeof window._monacoEditor !== 'undefined' && window._monacoEditor) {
    window._monacoEditor.setValue(h.code || '');
    toast('Code restored from history ✓', 'success');
    // Close history panel and go back to output
    $('bpHistoryTab')?.classList.remove('active');
    $('bpHistoryContent')?.classList.add('hidden');
    $('bpOutputTab').classList.add('active');
    $('bpOutputContent').classList.remove('hidden');
  } else {
    toast('Editor not ready yet', 'error');
  }
}

window.openHistoryPanel  = openHistoryPanel;
window.restoreFromHistory = restoreFromHistory;
window.joinViaInvite     = joinViaInvite;

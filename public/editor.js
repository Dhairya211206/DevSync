/* ═══════════════════════════════════════════════════════════════
   DevSync — Editor + Socket + AI + Real-time collaboration
   ═══════════════════════════════════════════════════════════════ */
(function () {
'use strict';

const esc = s => String(s || '')
  .replace(/&/g,'&amp;')
  .replace(/</g,'&lt;')
  .replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;')
  .replace(/'/g,'&#39;');

/* ── Starter code per language ── */
const STARTERS = {
  javascript: `// DevSync — JavaScript\nfunction greet(name) {\n  return \`Hello, \${name}! Let's build together.\`;\n}\nconsole.log(greet("World"));\n`,
  python:     `# DevSync — Python\ndef greet(name):\n    return f"Hello, {name}! Let's build together."\n\nprint(greet("World"))\n`,
  typescript: `// DevSync — TypeScript\ninterface Greeter {\n  name: string;\n}\n\nfunction greet({ name }: Greeter): string {\n  return \`Hello, \${name}!\`;\n}\n\nconsole.log(greet({ name: "World" }));\n`,
  java:       `// DevSync — Java\npublic class Main {\n  public static void main(String[] args) {\n    System.out.println("Hello, World!");\n  }\n}\n`,
  cpp:        `// DevSync — C++\n#include <iostream>\nusing namespace std;\n\nint main() {\n  cout << "Hello, World!" << endl;\n  return 0;\n}\n`,
  go:         `// DevSync — Go\npackage main\n\nimport "fmt"\n\nfunc main() {\n  fmt.Println("Hello, World!")\n}\n`,
};

let _editor      = null;
let _remoteFlag  = false;  // true when applying remote changes (suppress local emit)
let _uiWired     = false;  // prevent double event listener binding
let _participants = new Map(); // socketId -> userInfo (live view)

// Whiteboard variables
let _wbDrawing = false;
let _wbColor = '#818cf8';
let _wbSize = 2;
let _wbLastX = 0;
let _wbLastY = 0;
let _wbCanvas = null;
let _wbCtx = null;
let _pendingRoomState = null;
let _socketRoomId = null;

function getAuthToken() {
  return window.TOKEN || localStorage.getItem('ds_tok') || null;
}

function getRefreshToken() {
  return window.REFRESH || localStorage.getItem('ds_ref') || null;
}

function notify(msg, type) {
  if (typeof window.toast === 'function') window.toast(msg, type);
  else if (typeof toast === 'function') toast(msg, type);
}

function applyRoomState(state) {
  if (!state) return;
  const { code, language, version, participants, wbHistory } = state;

  clearAllRemoteCursors();
  if (window._currentRoom) {
    window._currentRoom.version = version || 0;
    window._currentRoom.wbHistory = wbHistory || [];
  }

  if (_editor && code !== undefined) {
    _remoteFlag = true;
    _editor.setValue(code);
    _editor.setScrollPosition({ scrollTop: 0 });
    _remoteFlag = false;
  }

  if (language) {
    const sel = document.getElementById('languageSelect');
    if (sel) sel.value = language;
    setEditorLang(language);
  }

  _participants.clear();
  (participants || []).forEach(p => _participants.set(p.socketId, p));
  renderParticipants([..._participants.values()]);

  if (_wbCanvas && _wbCtx && wbHistory) {
    redrawWbHistory(wbHistory);
  }

  setSyncState('live');
}

/* ═══ initEditor — called when entering a room ═══════════════ */
function initEditor(room) {
  if (!room?.id) return;

  setSyncState('connecting');
  _uiWired = false;
  wireEditorUI();

  // Connect socket immediately — don't wait for Monaco (can take several seconds)
  connectSocket(room.id);

  // Reset panel state
  const bp = document.getElementById('bottomPanel');
  if (bp) bp.classList.add('hidden');
  const sp = document.getElementById('stdinPanel');
  if (sp) sp.classList.add('hidden');

  if (typeof require === 'undefined') {
    setSyncState('dead');
    notify('Code editor failed to load — refresh the page', 'error');
    return;
  }

  setSyncState('loading');

  require.config({
    paths: { vs: '/vs' },
  });

  require(['vs/editor/editor.main'], () => {
    /* ── Theme (only define once) ── */
    if (!window._dsThemeDefined) {
      monaco.editor.defineTheme('ds-dark', {
        base: 'vs-dark', inherit: true, rules: [],
        colors: {
          'editor.background':                '#07070f',
          'editor.lineHighlightBackground':   '#13132a',
          'editorLineNumber.foreground':       '#2d3748',
          'editorLineNumber.activeForeground': '#6366f1',
          'editor.selectionBackground':        '#6366f128',
          'editorCursor.foreground':           '#6366f1',
          'editorIndentGuide.background1':     '#1e1e35',
          'editorIndentGuide.activeBackground1': '#3d3d6b',
        },
      });
      window._dsThemeDefined = true;
    }

    const container = document.getElementById('monacoContainer');
    if (!container) return;

    // Dispose previous editor instance
    if (_editor) {
      _editor.dispose();
      _editor = null;
    }
    // Clear any old content in container
    container.innerHTML = '';

    _editor = monaco.editor.create(container, {
      value:               room.code_snapshot || STARTERS[room.language] || STARTERS.javascript,
      language:            room.language || 'javascript',
      theme:               'ds-dark',
      fontSize:            14,
      fontFamily:          "'JetBrains Mono', Consolas, 'Courier New', monospace",
      fontLigatures:       true,
      minimap:             { enabled: false },
      scrollBeyondLastLine: false,
      automaticLayout:     true,
      padding:             { top: 16, bottom: 16 },
      lineNumbers:         'on',
      renderLineHighlight: 'gutter',
      cursorBlinking:      'smooth',
      cursorSmoothCaretAnimation: 'on',
      smoothScrolling:     true,
      wordWrap:            'on',
      tabSize:             2,
      insertSpaces:        true,
      formatOnPaste:       true,
      bracketPairColorization: { enabled: true },
      suggest:             { showStatusBar: true },
      quickSuggestions:    { other: true, comments: true, strings: true },
      occurrencesHighlight: 'multiFile',
      guides:              { bracketPairs: 'active' },
    });

    // Expose editor globally so history restore (app.js) can call setValue()
    window._monacoEditor = _editor;

    /* ── Local code changes → broadcast ── */
    _editor.onDidChangeModelContent(() => {
      if (_remoteFlag || !window._socket || !window._currentRoom) return;

      // Increment local room version
      if (window._currentRoom.version === undefined) {
        window._currentRoom.version = 0;
      }
      window._currentRoom.version++;

      window._socket.emit('code_change', {
        roomId:  window._currentRoom.id,
        code:    _editor.getValue(),
        version: window._currentRoom.version,
      });
      setSyncState('sync');
      clearTimeout(window._syncT);
      window._syncT = setTimeout(() => setSyncState('live'), 900);
    });

    /* ── Cursor changes → broadcast ── */
    _editor.onDidChangeCursorPosition(ev => {
      if (!window._socket || !window._currentRoom || !window.ME) return;
      window._socket.emit('cursor_move', {
        roomId:   window._currentRoom.id,
        username: window.ME.username,
        position: ev.position,
      });
    });

    /* ── Keyboard shortcuts ── */
    _editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveSnapshot);
    _editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, runCode);

    if (_pendingRoomState) {
      applyRoomState(_pendingRoomState);
      _pendingRoomState = null;
    }
  }, (err) => {
    console.error('Monaco failed to load:', err);
    setSyncState('dead');
    notify('Code editor failed to load — refresh the page', 'error');
  });
}

/* ═══ Language switching ═════════════════════════════════════ */
function setEditorLang(lang) {
  if (!_editor) return;
  const model = _editor.getModel();
  if (model) monaco.editor.setModelLanguage(model, lang);
}

/* ─── Collaborative Cursor Management ─── */
let _cursorDecorations = new Map(); // socketId -> decorationIds[]

function updateRemoteCursor(socketId, username, position) {
  if (!_editor || !position) return;

  // Clear previous decoration if exists
  let oldDecs = _cursorDecorations.get(socketId) || [];

  const range = new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column);
  const cleanId = socketId.replace(/[^a-zA-Z0-9]/g, '');
  const color = window.hueColor ? window.hueColor(username) : '#6366f1';

  // Inject a small style block to dynamically color-code this specific user's cursor
  const styleId = `style-cursor-${cleanId}`;
  let styleEl = document.getElementById(styleId);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = styleId;
    styleEl.innerHTML = `
      .remote-cursor-${cleanId} { border-left: 2px solid ${color} !important; margin-left: -1px; }
      .remote-cursor-tooltip-${cleanId} { background: ${color} !important; }
    `;
    document.head.appendChild(styleEl);
  }

  const decs = _editor.deltaDecorations(oldDecs, [
    {
      range: range,
      options: {
        className: `remote-cursor-line remote-cursor-${cleanId}`,
        hoverMessage: { value: `${username}'s cursor` }
      }
    },
    {
      range: range,
      options: {
        after: {
          content: `\u200B${username}`,
          inlineClassName: `remote-cursor-tooltip remote-cursor-tooltip-${cleanId}`,
        }
      }
    }
  ]);

  _cursorDecorations.set(socketId, decs);
}

function removeRemoteCursor(socketId) {
  let decs = _cursorDecorations.get(socketId);
  if (decs && _editor) {
    _editor.deltaDecorations(decs, []);
  }
  _cursorDecorations.delete(socketId);

  const cleanId = socketId.replace(/[^a-zA-Z0-9]/g, '');
  const styleEl = document.getElementById(`style-cursor-${cleanId}`);
  if (styleEl) styleEl.remove();
}

function clearAllRemoteCursors() {
  if (_cursorDecorations) {
    _cursorDecorations.forEach((decs, socketId) => {
      if (_editor) _editor.deltaDecorations(decs, []);
      const cleanId = socketId.replace(/[^a-zA-Z0-9]/g, '');
      const el = document.getElementById(`style-cursor-${cleanId}`);
      if (el) el.remove();
    });
    _cursorDecorations.clear();
  }
}

/* ─── Smart Diff-Patch for Monaco Editor (Google Docs style) ─── */
function applySmartEdits(editor, newText) {
  const model = editor.getModel();
  if (!model) return;
  const oldText = model.getValue();
  if (oldText === newText) return;

  // Find common prefix
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText[start] === newText[start]) {
    start++;
  }

  // Find common suffix
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  const replacedText = newText.slice(start, newEnd);
  const rangeStart = model.getPositionAt(start);
  const rangeEnd = model.getPositionAt(oldEnd);
  const range = new monaco.Range(
    rangeStart.lineNumber,
    rangeStart.column,
    rangeEnd.lineNumber,
    rangeEnd.column
  );

  // Apply target diff operation, keeping cursor, selections, and undo-history intact
  _remoteFlag = true;
  const selection = editor.getSelection();
  model.pushEditOperations(
    editor.getSelections(),
    [{ range: range, text: replacedText, forceMoveMarkers: true }],
    () => null
  );
  if (selection) editor.setSelection(selection);
  _remoteFlag = false;
}

/* ═══ Socket.io connection ══════════════════════════════════ */
let _connectWatchdog = null;
let _socketHandlersAttached = false;

function attachSocketHandlers(s, roomId) {
  if (_socketHandlersAttached) return;
  _socketHandlersAttached = true;

  s.on('reconnect', (attempt) => {
    setSyncState('live');
    if (_socketRoomId) s.emit('join_room', { roomId: _socketRoomId });
    notify('Reconnected ✓', 'success');
    console.log('Reconnected after', attempt, 'attempts');
  });

  s.on('reconnect_attempt', () => setSyncState('sync'));

  s.on('reconnect_failed', () => {
    setSyncState('dead');
    notify('Could not reconnect — please refresh the page', 'error');
  });

  s.on('room_state', (state) => {
    if (_editor) applyRoomState(state);
    else {
      _pendingRoomState = state;
      setSyncState('live');
    }
  });

  s.on('code_update', ({ code, version, forceSync, senderId }) => {
    if (!_editor) return;
    if (senderId === s.id && !forceSync) return;
    if (window._currentRoom && version !== undefined) {
      window._currentRoom.version = version;
    }
    applySmartEdits(_editor, code);
    if (forceSync) notify('Merged concurrent edits ✓', 'info');
  });

  s.on('language_update', ({ language, senderId }) => {
    if (senderId === s.id) return;
    const sel = document.getElementById('languageSelect');
    if (sel) sel.value = language;
    setEditorLang(language);
    notify('Language changed to ' + language, 'info');
  });

  s.on('user_joined', ({ userId, username, socketId }) => {
    _participants.set(socketId, { userId, username, socketId });
    renderParticipants([..._participants.values()]);
    notify(`${username} joined the room`, 'info');
  });

  s.on('user_left', ({ username, socketId }) => {
    _participants.delete(socketId);
    renderParticipants([..._participants.values()]);
    removeRemoteCursor(socketId);
    notify(`${username} left the room`, 'info');
  });

  s.on('new_message', ({ username, message, timestamp }) => {
    appendChat(username, message, timestamp);
  });

  s.on('cursor_update', ({ socketId, username, position }) => {
    updateRemoteCursor(socketId, username, position);
  });

  s.on('error', ({ message }) => notify('Server: ' + message, 'error'));
}

async function tryRefreshSocketAuth(s) {
  const refresh = getRefreshToken();
  if (!refresh) return false;
  try {
    const t = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refresh }),
    });
    if (!t.ok) return false;
    const td = await t.json();
    window.TOKEN = td.accessToken;
    localStorage.setItem('ds_tok', td.accessToken);
    s.auth = { token: td.accessToken };
    return true;
  } catch (e) {
    console.error('Token refresh failed:', e);
    return false;
  }
}

function connectSocket(roomId) {
  if (!roomId) return;

  clearTimeout(_connectWatchdog);

  if (window._socket && _socketRoomId === roomId && window._socket.connected) {
    setSyncState('live');
    window._socket.emit('join_room', { roomId });
    return;
  }

  if (window._socket) {
    window._socket.removeAllListeners();
    window._socket.disconnect();
    window._socket = null;
    _socketHandlersAttached = false;
  }

  _socketRoomId = roomId;
  setSyncState('connecting');

  const token = getAuthToken();
  if (!token) {
    setSyncState('dead');
    notify('Not authenticated — please log in again', 'error');
    return;
  }

  if (typeof io === 'undefined') {
    setSyncState('dead');
    notify('Realtime engine failed to load — refresh the page', 'error');
    return;
  }

  window._socket = io(window.location.origin, {
    auth: { token },
    reconnection: true,
    reconnectionAttempts: 12,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 8000,
    timeout: 15000,
    transports: ['polling', 'websocket'],
  });

  const s = window._socket;
  attachSocketHandlers(s, roomId);

  s.on('connect', () => {
    clearTimeout(_connectWatchdog);
    setSyncState('live');
    s.emit('join_room', { roomId });
    console.log('✅ Socket connected:', s.id);
  });

  s.on('connect_error', async err => {
    console.warn('Socket connect_error:', err.message);
    const authMsg = err.message && /auth|token|expired|required/i.test(err.message);
    if (authMsg) {
      const refreshed = await tryRefreshSocketAuth(s);
      if (refreshed) {
        notify('Reconnecting with refreshed token...', 'info');
        s.connect();
        return;
      }
      setSyncState('dead');
      notify('Authentication failed — please log in again', 'error');
      return;
    }
    setSyncState('sync');
  });

  s.on('disconnect', reason => {
    clearAllRemoteCursors();
    if (reason === 'io client disconnect') return;
    setSyncState('dead');
    console.log('Socket disconnected:', reason);
  });

  _connectWatchdog = setTimeout(() => {
    if (s.connected) {
      setSyncState('live');
      return;
    }
    setSyncState('dead');
    notify('Could not connect to live editor — check your network and refresh', 'error');
  }, 22000);

  if (s.connected) {
    clearTimeout(_connectWatchdog);
    setSyncState('live');
    s.emit('join_room', { roomId });
  }
}

function resetRoomConnection() {
  _pendingRoomState = null;
  _socketRoomId = null;
  _socketHandlersAttached = false;
  clearTimeout(_connectWatchdog);
  if (window._socket) {
    window._socket.removeAllListeners();
    window._socket.disconnect();
    window._socket = null;
  }
}
window.resetRoomConnection = resetRoomConnection;
window.initEditor = initEditor;

/* ═══ Sync indicator ════════════════════════════════════════ */
function setSyncState(state) {
  const dot = document.getElementById('syncDot');
  const lbl = document.getElementById('syncLabel');
  if (!dot || !lbl) return;
  const map = {
    live: ['live', 'Live'],
    sync: ['sync', 'Syncing...'],
    dead: ['dead', 'Disconnected'],
    connecting: ['sync', 'Connecting...'],
    loading: ['sync', 'Loading editor...'],
  };
  const [cls, txt] = map[state] || map.dead;
  dot.className = 'sync-dot' + (cls ? ' ' + cls : '');
  lbl.textContent = txt;
}
window.setSyncState = setSyncState;

/* ═══ Participants list ════════════════════════════════════ */
function renderParticipants(list) {
  const el = document.getElementById('participantsList');
  if (!el) return;

  if (!list.length) {
    el.innerHTML = '<div style="font-size:12px;color:var(--dim);padding:4px 8px">No one else here yet</div>';
    return;
  }

  el.innerHTML = list.map(p => `
    <div class="p-item" title="${esc(p.username)}">
      <div class="p-av" style="background:${(window.hueColor || (() => '#6366f1'))(p.username)}">${p.username[0].toUpperCase()}</div>
      <span class="p-name">${esc(p.username)}${window.ME && p.userId === window.ME.id ? ' <span class="you-badge-sm">(you)</span>' : ''}</span>
      <div class="p-dot"></div>
    </div>`).join('');
}

/* ═══ Chat ══════════════════════════════════════════════════ */
function appendChat(username, message, timestamp) {
  const el = document.getElementById('chatMessages');
  if (!el) return;

  const t = timestamp
    ? new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';

  const isMe = window.ME && username === window.ME.username;
  const d = document.createElement('div');
  d.className = 'chat-msg' + (isMe ? ' chat-msg-me' : '');
  d.innerHTML = `
    <div class="chat-msg-who" style="color:${(window.hueColor || (() => '#6366f1'))(username)}">
      ${esc(username)}<span class="chat-msg-time">${t}</span>
    </div>
    <div class="chat-msg-txt">${esc(message)}</div>`;
  el.appendChild(d);
  el.scrollTop = el.scrollHeight;
}

function sendChat() {
  const inp = document.getElementById('chatInput');
  if (!inp) return;
  const msg = inp.value.trim();
  if (!msg || !window._socket || !window._currentRoom) return;
  window._socket.emit('chat_message', { roomId: window._currentRoom.id, message: msg });
  inp.value = '';
}

/* ═══ Run Code ══════════════════════════════════════════════ */
async function runCode() {
  if (!_editor) return;

  const btn = document.getElementById('runBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<div class="spin" style="width:12px;height:12px;margin-right:5px"></div>Running...';
  }

  openPanel('output');
  const pre    = document.getElementById('outputPre');
  const meta   = document.getElementById('outputMeta');
  const acts   = document.getElementById('outputActions');
  if (pre)  { pre.className = 'out-pre'; pre.textContent = '⏳ Executing...'; }
  if (meta) meta.classList.add('hidden');
  if (acts) acts.classList.add('hidden');

  const lang  = document.getElementById('languageSelect')?.value || 'javascript';
  const stdin = document.getElementById('stdinInput')?.value || '';

  try {
    const r = await window.api('/execute', {
      method: 'POST',
      body: JSON.stringify({
        code:     _editor.getValue(),
        language: lang,
        stdin,
        roomId:   window._currentRoom?.id,  // used by server to save to code_history
      }),
    });

    if (!r) {
      if (pre) { pre.className = 'out-pre err'; pre.textContent = 'Session expired. Please log in again.'; }
      return;
    }

    const d = await r.json();

    if (meta) {
      meta.classList.remove('hidden');
      const sandboxBadge = d.sandboxed
        ? '<span class="ok">🛡 Judge0 sandbox</span>'
        : '<span class="warn">⚠ No sandbox (native)</span>';
      const statusBadge = (d.error && !d.output)
        ? `<span class="er">✗ Error</span>`
        : `<span class="ok">✓ Success</span>`;
      meta.innerHTML = `${statusBadge}<span>${d.executionTime || 0}ms</span><span class="mono">${lang}</span>${sandboxBadge}`;
    }

    if (pre) {
      const hasOutput = d.output && d.output.trim();
      const hasError  = d.error  && d.error.trim();

      const aiDebugBtn = document.getElementById('aiDebugBtn');
      if (hasError) {
        if (aiDebugBtn) {
          aiDebugBtn.classList.remove('hidden');
          aiDebugBtn.onclick = () => debugErrorWithAI(_editor.getValue(), lang, d.error);
        }
      } else {
        if (aiDebugBtn) aiDebugBtn.classList.add('hidden');
      }

      if (!hasOutput && hasError) {
        pre.className = 'out-pre err';
        pre.textContent = d.error;
      } else {
        pre.className = 'out-pre';
        pre.textContent = hasOutput
          ? (d.output + (hasError ? '\n\n[stderr]\n' + d.error : ''))
          : '(no output)';
      }

      // Show copy/clear actions once there's content
      if (acts && (hasOutput || hasError)) acts.classList.remove('hidden');
    }
  } catch (err) {
    if (pre) { pre.className = 'out-pre err'; pre.textContent = 'Network error: ' + err.message; }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg> Run Code <span class="tb-kbd">Ctrl+↵</span>`;
    }
  }
}

/* ═══ Copy Output ════════════════════════════════════════════ */
function copyOutput() {
  const pre = document.getElementById('outputPre');
  if (!pre) return;
  const text = pre.textContent;
  if (!text || text.startsWith('//')) return;
  navigator.clipboard.writeText(text).then(() => {
    toast('Output copied!', 'success');
    const btn = document.getElementById('copyOutputBtn');
    if (btn) {
      const orig = btn.innerHTML;
      btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg> Copied!`;
      setTimeout(() => { btn.innerHTML = orig; }, 1500);
    }
  }).catch(() => toast('Copy failed', 'error'));
}

/* ═══ Clear Output ═══════════════════════════════════════════ */
function clearOutput() {
  const pre  = document.getElementById('outputPre');
  const meta = document.getElementById('outputMeta');
  const acts = document.getElementById('outputActions');
  const aiDebugBtn = document.getElementById('aiDebugBtn');
  if (pre)  { pre.className = 'out-pre'; pre.textContent = '// Output will appear here when you run your code'; }
  if (meta) meta.classList.add('hidden');
  if (acts) acts.classList.add('hidden');
  if (aiDebugBtn) aiDebugBtn.classList.add('hidden');
}

/* ═══ AI Review ═════════════════════════════════════════════ */
async function runAI() {
  if (!_editor) return;

  const btn = document.getElementById('aiBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<div class="spin" style="width:12px;height:12px;margin-right:5px"></div>Analyzing...';
  }

  openPanel('ai');
  const content = document.getElementById('aiReviewContent');
  if (content) {
    content.innerHTML = '<div class="ai-placeholder"><div style="font-size:2rem">⚙️</div><p>Gemini is reviewing your code...</p></div>';
  }

  const lang = document.getElementById('languageSelect')?.value || 'javascript';

  try {
    const r = await window.api('/ai/review', {
      method: 'POST',
      body: JSON.stringify({ code: _editor.getValue(), language: lang }),
    });

    if (!r) {
      if (content) content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">Session expired. Please log in again.</p></div>`;
      return;
    }

    const d = await r.json();

    if (!r.ok) {
      const hint = d.hint ? `<p style="font-size:12px;margin-top:8px;color:var(--dim)">${esc(d.hint)}</p>` : '';
      if (content) {
        content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">${esc(d.error || 'AI review failed')}</p>${hint}</div>`;
      }
      return;
    }

    if (d.review) renderAI(d.review);
  } catch (err) {
    if (content) content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">Network error: ${esc(err.message)}</p></div>`;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> AI Review`;
    }
  }
}

async function debugErrorWithAI(code, language, errorMsg) {
  openPanel('ai');
  const content = document.getElementById('aiReviewContent');
  if (content) {
    content.innerHTML = `
      <div class="ai-placeholder">
        <div class="spin" style="width:20px;height:20px;color:var(--purple-lt);margin-bottom:10px"></div>
        <p>Gemini is diagnosing your compilation/runtime error...</p>
      </div>`;
  }

  try {
    const r = await window.api('/ai/review', {
      method: 'POST',
      body: JSON.stringify({
        code: code,
        language: language,
        context: "The code executed but failed with this specific error:\n" + errorMsg + "\nFocus your review on diagnosing this issue, detailing where it occurred (line number if possible), and specifying how to resolve it."
      }),
    });

    if (!r) {
      if (content) content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">Session expired. Please log in again.</p></div>`;
      return;
    }

    const d = await r.json();

    if (!r.ok) {
      if (content) {
        content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">${esc(d.error || 'AI diagnostics failed')}</p></div>`;
      }
      return;
    }

    if (d.review) renderAI(d.review);
  } catch (err) {
    if (content) content.innerHTML = `<div class="ai-placeholder"><p style="color:var(--red)">Network error: ${esc(err.message)}</p></div>`;
  }
}

function renderAI(rv) {
  const sc = rv.overall_score || 0;
  const scCol = sc >= 8 ? 'var(--green)' : sc >= 5 ? 'var(--amber)' : 'var(--red)';
  const sevCol = { critical: 'var(--red)', major: 'var(--amber)', minor: 'var(--cyan)', info: 'var(--indigo)' };

  const issues = (rv.issues || []).map(i => `
    <div class="ai-issue ${i.severity || 'info'}">
      <div class="ai-issue-hdr">
        <span class="ai-sev" style="color:${sevCol[i.severity] || 'var(--dim)'}">${esc(i.severity || 'info')}</span>
        <span class="ai-type">${esc(i.type || '')}</span>
        ${i.line ? `<span class="ai-loc">line ${i.line}</span>` : ''}
      </div>
      <div class="ai-desc">${esc(i.description || '')}</div>
      ${i.fix ? `<div class="ai-fix">💡 ${esc(i.fix)}</div>` : ''}
    </div>`).join('');

  const strengths = (rv.strengths || []).map(s =>
    `<div class="ai-strength">${esc(s)}</div>`).join('');

  const optimized = rv.optimized_snippet
    ? `<div class="ai-section" style="margin-top:10px">Optimized Snippet</div>
       <pre class="ai-snippet">${esc(rv.optimized_snippet)}</pre>`
    : '';

  const demoBanner = rv.demo
    ? `<div class="ai-demo-banner">
        <span>💡 <strong>Demo Mode:</strong> Running local static analysis. Set <code>GEMINI_API_KEY</code> in <code>.env</code> for real Gemini AI review.</span>
       </div>`
    : '';

  document.getElementById('aiReviewContent').innerHTML = `
    ${demoBanner}
    <div class="ai-top">
      <div class="ai-score" style="color:${scCol};background:${scCol}18;border-color:${scCol}40">★ ${sc}/10</div>
      ${rv.complexity ? `<div class="ai-complexity">⏱ ${esc(rv.complexity)}</div>` : ''}
    </div>
    <div class="ai-summary">${esc(rv.summary || '')}</div>
    ${issues
      ? `<div class="ai-section">Issues (${(rv.issues || []).length})</div><div class="ai-issues">${issues}</div>`
      : '<div style="color:var(--green);font-size:13px;margin-top:6px">✓ No issues found</div>'
    }
    ${strengths ? `<div class="ai-section" style="margin-top:10px">Strengths</div><div class="ai-strengths">${strengths}</div>` : ''}
    ${optimized}`;
}

/* ═══ Save snapshot ══════════════════════════════════════════ */
async function saveSnapshot() {
  if (!_editor || !window._currentRoom) return;
  const btn = document.getElementById('saveBtn');
  if (btn) { btn.disabled = true; }
  try {
    const r = await window.api('/rooms/' + window._currentRoom.id + '/snapshot', {
      method: 'PATCH',
      body: JSON.stringify({ code: _editor.getValue() }),
    });
    if (r?.ok) toast('Saved ✓', 'success');
    else toast('Save failed', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ── Starter formatting parser fallback ── */
function basicFormatter(code, lang) {
  const lines = code.split('\n');
  let indent = 0;
  const tab = '  '; // 2 spaces
  const result = [];
  
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) {
      result.push('');
      continue;
    }
    
    // Check if line starts with closing tokens
    const startsWithClose = /^[}\]\)]/.test(line);
    if (startsWithClose) {
      indent = Math.max(0, indent - 1);
    }
    
    // Apply indent
    result.push(tab.repeat(indent) + line);
    
    // Count opening vs closing braces
    const openBraces = (line.match(/\{/g) || []).length;
    const closeBraces = (line.match(/\}/g) || []).length;
    const openBrackets = (line.match(/\[/g) || []).length;
    const closeBrackets = (line.match(/\]/g) || []).length;
    const openParens = (line.match(/\(/g) || []).length;
    const closeParens = (line.match(/\)/g) || []).length;
    
    indent += (openBraces - closeBraces) + (openBrackets - closeBrackets) + (openParens - closeParens);
    
    if (lang === 'python' && line.endsWith(':')) {
      indent++;
    }
    
    indent = Math.max(0, indent);
  }
  
  return result.join('\n');
}

function runBasicFormatter() {
  const val = _editor.getValue();
  const lang = document.getElementById('languageSelect')?.value || 'javascript';
  try {
    const formatted = basicFormatter(val, lang);
    _editor.setValue(formatted);
    toast('Formatted (Local Fallback) ✓', 'success');
  } catch (e) {
    toast('Format failed', 'error');
  }
}

/* ═══ Format code ═══════════════════════════════════════════ */
function formatCode() {
  if (!_editor) return;
  const action = _editor.getAction('editor.action.formatDocument');
  if (action) {
    action.run().then(() => {
      toast('Formatted ✓', 'success');
    }).catch(() => {
      runBasicFormatter();
    });
  } else {
    runBasicFormatter();
  }
}

/* ═══ Bottom Panel ══════════════════════════════════════════ */
function openPanel(tab) {
  document.getElementById('bottomPanel').classList.remove('hidden');
  switchPanel(tab);
  if (_editor) _editor.layout();
}

function switchPanel(tab) {
  const isOut = tab === 'output';
  document.getElementById('bpOutputContent').classList.toggle('hidden', !isOut);
  document.getElementById('bpAiContent').classList.toggle('hidden', isOut);
  document.getElementById('bpOutputTab').classList.toggle('active', isOut);
  document.getElementById('bpAiTab').classList.toggle('active', !isOut);

  // If history tab/content exists, make sure they are deactivated and hidden
  const histTab = document.getElementById('bpHistoryTab');
  const histContent = document.getElementById('bpHistoryContent');
  if (histTab) histTab.classList.remove('active');
  if (histContent) histContent.classList.add('hidden');

  // Show/hide output actions
  const acts = document.getElementById('outputActions');
  if (acts) {
    const pre = document.getElementById('outputPre');
    const hasContent = pre && pre.textContent && !pre.textContent.startsWith('//') && !pre.textContent.startsWith('⏳');
    acts.classList.toggle('hidden', !isOut || !hasContent);
  }
}

/* ═══ Resizable bottom panel ════════════════════════════════ */
function initResizablePanel() {
  const handle = document.getElementById('bpResizeHandle');
  const panel  = document.getElementById('bottomPanel');
  if (!handle || !panel) return;

  let startY, startH;

  handle.addEventListener('mousedown', e => {
    startY = e.clientY;
    startH = panel.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';

    function onMove(e) {
      const delta = startY - e.clientY;
      const newH = Math.min(Math.max(startH + delta, 100), window.innerHeight * 0.7);
      panel.style.height = newH + 'px';
      document.documentElement.style.setProperty('--bp', newH + 'px');
      if (_editor) _editor.layout();
    }

    function onUp() {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

/* ═══ Wire UI — only once per editor session ════════════════ */
function wireEditorUI() {
  if (_uiWired) return;
  _uiWired = true;

  const get = id => document.getElementById(id);

  get('runBtn')?.addEventListener('click', runCode);
  get('aiBtn')?.addEventListener('click', runAI);
  get('saveBtn')?.addEventListener('click', saveSnapshot);
  get('formatBtn')?.addEventListener('click', formatCode);

  // Stdin toggle
  get('stdinToggleBtn')?.addEventListener('click', () => {
    const panel = get('stdinPanel');
    if (!panel) return;
    const isHidden = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !isHidden);
    const btn = get('stdinToggleBtn');
    if (btn) btn.classList.toggle('active', isHidden);
    if (_editor) _editor.layout();
  });

  // Stdin clear
  get('stdinClearBtn')?.addEventListener('click', () => {
    const ta = get('stdinInput');
    if (ta) ta.value = '';
  });

  // Output copy & clear
  get('copyOutputBtn')?.addEventListener('click', copyOutput);
  get('clearOutputBtn')?.addEventListener('click', clearOutput);

  get('bpOutputTab')?.addEventListener('click', () => switchPanel('output'));
  get('bpAiTab')?.addEventListener('click',     () => switchPanel('ai'));
  get('bpClose')?.addEventListener('click', () => {
    get('bottomPanel').classList.add('hidden');
    if (_editor) _editor.layout();
  });

  get('chatSendBtn')?.addEventListener('click', sendChat);
  get('chatInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
  });

  get('languageSelect')?.addEventListener('change', function () {
    setEditorLang(this.value);
    if (window._socket && window._currentRoom) {
      window._socket.emit('language_change', {
        roomId:   window._currentRoom.id,
        language: this.value,
      });
    }
  });

  initResizablePanel();
}

/* ════════════════ Collaborative Whiteboard Functions ════════════════ */
function getEventCoords(e) {
  if (!_wbCanvas) return { x: 0, y: 0 };
  const rect = _wbCanvas.getBoundingClientRect();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  
  // Normalize to a percentage of canvas dimensions (0..1)
  const x = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  const y = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  return { x, y };
}

function startDrawing(e) {
  _wbDrawing = true;
  const coords = getEventCoords(e);
  _wbLastX = coords.x;
  _wbLastY = coords.y;
}

function draw(e) {
  if (!_wbDrawing) return;
  const coords = getEventCoords(e);
  const currentX = coords.x;
  const currentY = coords.y;
  
  localDrawLine(_wbLastX, _wbLastY, currentX, currentY, _wbColor, _wbSize, true);
  
  _wbLastX = currentX;
  _wbLastY = currentY;
}

function stopDrawing() {
  _wbDrawing = false;
}

function localDrawLine(x0, y0, x1, y1, color, size, isLocalEmit = false) {
  if (!_wbCanvas || !_wbCtx) return;
  
  const w = _wbCanvas.width;
  const h = _wbCanvas.height;
  
  _wbCtx.beginPath();
  _wbCtx.moveTo(x0 * w, y0 * h);
  _wbCtx.lineTo(x1 * w, y1 * h);
  _wbCtx.strokeStyle = color || '#818cf8';
  _wbCtx.lineWidth = size || 2;
  _wbCtx.lineCap = 'round';
  _wbCtx.lineJoin = 'round';
  _wbCtx.stroke();
  
  if (isLocalEmit && window._socket && window._currentRoom) {
    window._socket.emit('wb_draw', {
      roomId: window._currentRoom.id,
      x0, y0, x1, y1,
      color, size
    });
    // Store in local wbHistory as well
    if (!window._currentRoom.wbHistory) window._currentRoom.wbHistory = [];
    window._currentRoom.wbHistory.push({ x0, y0, x1, y1, color, size });
  }
}

function clearWbLocal() {
  if (!_wbCanvas || !_wbCtx) return;
  _wbCtx.clearRect(0, 0, _wbCanvas.width, _wbCanvas.height);
  if (window._currentRoom) {
    window._currentRoom.wbHistory = [];
  }
}

function clearWbGlobal() {
  clearWbLocal();
  if (window._socket && window._currentRoom) {
    window._socket.emit('wb_clear', { roomId: window._currentRoom.id });
  }
}

function redrawWbHistory(history) {
  if (!_wbCanvas || !_wbCtx || !history) return;
  _wbCtx.clearRect(0, 0, _wbCanvas.width, _wbCanvas.height);
  history.forEach(item => {
    localDrawLine(item.x0, item.y0, item.x1, item.y1, item.color, item.size, false);
  });
}

function resizeWbCanvas() {
  if (!_wbCanvas || !_wbCtx) return;
  const rect = _wbCanvas.parentNode.getBoundingClientRect();
  _wbCanvas.width = rect.width;
  _wbCanvas.height = rect.height;
  
  if (window._currentRoom && window._currentRoom.wbHistory) {
    redrawWbHistory(window._currentRoom.wbHistory);
  }
}

function initWhiteboard() {
  if (_wbCanvas) return; // already initialized
  
  _wbCanvas = document.getElementById('whiteboardCanvas');
  if (!_wbCanvas) return;
  
  _wbCtx = _wbCanvas.getContext('2d');
  
  // Set up brush variables matching markup defaults
  const colorInput = document.getElementById('wbColor');
  if (colorInput) {
    _wbColor = colorInput.value;
    colorInput.addEventListener('change', (e) => {
      _wbColor = e.target.value;
    });
  }
  
  // Brush size buttons styling and handler
  const btnSm = document.getElementById('wbPenSm');
  const btnMd = document.getElementById('wbPenMd');
  const btnLg = document.getElementById('wbPenLg');
  const toolBtns = [btnSm, btnMd, btnLg];
  
  function setActiveBrushBtn(activeBtn, size) {
    _wbSize = size;
    toolBtns.forEach(btn => {
      if (btn) {
        btn.classList.remove('active');
        btn.style.color = 'var(--muted)';
      }
    });
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.style.color = 'var(--text)';
    }
  }
  
  if (btnSm) {
    btnSm.addEventListener('click', () => setActiveBrushBtn(btnSm, 2));
  }
  if (btnMd) {
    btnMd.addEventListener('click', () => setActiveBrushBtn(btnMd, 6));
  }
  if (btnLg) {
    btnLg.addEventListener('click', () => setActiveBrushBtn(btnLg, 12));
  }
  
  // Clear board
  const clearBtn = document.getElementById('wbClearBtn');
  if (clearBtn) {
    clearBtn.addEventListener('click', clearWbGlobal);
  }
  
  // Draw event listeners
  _wbCanvas.addEventListener('mousedown', startDrawing);
  _wbCanvas.addEventListener('mousemove', draw);
  _wbCanvas.addEventListener('mouseup', stopDrawing);
  _wbCanvas.addEventListener('mouseleave', stopDrawing);
  
  // Touch support
  _wbCanvas.addEventListener('touchstart', (e) => {
    e.preventDefault();
    startDrawing(e);
  }, { passive: false });
  
  _wbCanvas.addEventListener('touchmove', (e) => {
    e.preventDefault();
    draw(e);
  }, { passive: false });
  
  _wbCanvas.addEventListener('touchend', stopDrawing);
  
  // Window resize
  window.addEventListener('resize', resizeWbCanvas);
  
  // Initial size match
  resizeWbCanvas();
}

function toggleWhiteboard() {
  const monacoBox = document.getElementById('monacoContainer');
  const wbBox = document.getElementById('whiteboardContainer');
  const toggleBtn = document.getElementById('toggleWbBtn');
  if (!monacoBox || !wbBox) return;
  
  const isWbHidden = wbBox.classList.contains('hidden');
  if (isWbHidden) {
    monacoBox.classList.add('hidden');
    wbBox.classList.remove('hidden');
    if (toggleBtn) {
      toggleBtn.classList.add('active');
      toggleBtn.style.borderColor = 'var(--purple-lt)';
      toggleBtn.style.background = 'rgba(168, 85, 247, 0.15)';
      toggleBtn.style.color = 'var(--text)';
    }
    initWhiteboard();
    resizeWbCanvas();
  } else {
    wbBox.classList.add('hidden');
    monacoBox.classList.remove('hidden');
    if (toggleBtn) {
      toggleBtn.classList.remove('active');
      toggleBtn.style.borderColor = 'rgba(168, 85, 247, 0.35)';
      toggleBtn.style.background = 'rgba(168, 85, 247, 0.05)';
      toggleBtn.style.color = 'var(--purple-lt)';
    }
    if (_editor) _editor.layout();
  }
}

})();

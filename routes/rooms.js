const express = require('express');
const pool = require('../db/pool');
const authenticate = require('../middleware/authenticate');
const crypto = require('crypto');

const router = express.Router();

// ─── POST /api/rooms — Create a new room ───────────────────────────
router.post('/', authenticate, async (req, res) => {
  const { name, description, language, is_public } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Room name is required' });
  }
  if (name.trim().length > 100) {
    return res.status(400).json({ error: 'Room name too long (max 100 chars)' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO rooms (name, description, owner_id, language, is_public)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name.trim(), (description || '').trim(), req.user.id, language || 'javascript', is_public !== false]
    );
    const room = result.rows[0];

    // Also add owner as participant
    await pool.query(
      `INSERT INTO room_participants (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [room.id, req.user.id]
    );

    res.status(201).json({ room });
  } catch (err) {
    console.error('Create room error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/rooms — List public rooms + user's rooms ────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.*,
              u.username AS owner_name,
              u.avatar_color AS owner_color,
              COUNT(DISTINCT rp.user_id) AS participant_count
       FROM rooms r
       LEFT JOIN users u ON u.id = r.owner_id
       LEFT JOIN room_participants rp ON rp.room_id = r.id
       WHERE r.is_public = true OR r.owner_id = $1
       GROUP BY r.id, u.username, u.avatar_color
       ORDER BY r.updated_at DESC
       LIMIT 50`,
      [req.user.id]
    );
    res.json({ rooms: result.rows });
  } catch (err) {
    console.error('List rooms error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/rooms/mine — Rooms the user owns or has joined ──────
router.get('/mine', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT r.*,
              u.username AS owner_name,
              u.avatar_color AS owner_color,
              COUNT(DISTINCT rp2.user_id) AS participant_count
       FROM rooms r
       LEFT JOIN users u ON u.id = r.owner_id
       LEFT JOIN room_participants rp  ON rp.room_id = r.id  AND rp.user_id = $1
       LEFT JOIN room_participants rp2 ON rp2.room_id = r.id
       WHERE r.owner_id = $1 OR rp.user_id = $1
       GROUP BY r.id, u.username, u.avatar_color
       ORDER BY r.updated_at DESC`,
      [req.user.id]
    );
    res.json({ rooms: result.rows });
  } catch (err) {
    console.error('My rooms error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/rooms/:id/history — Fetch execution history ─────────
// Returns last 20 runs for this room so users can jump back to any version
router.get('/:id/history', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ch.id, ch.code, ch.language, ch.output, ch.has_error,
              ch.exec_time, ch.created_at,
              u.username AS run_by, u.avatar_color
       FROM code_history ch
       JOIN users u ON u.id = ch.user_id
       WHERE ch.room_id = $1
       ORDER BY ch.created_at DESC
       LIMIT 20`,
      [req.params.id]
    );
    res.json({ history: result.rows });
  } catch (err) {
    console.error('History fetch error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── POST /api/rooms/:id/invites — Generate an invite token ───────
// Creates a time-limited, use-limited invite link for sharing rooms
router.post('/:id/invites', authenticate, async (req, res) => {
  const { expiresInHours = 24, maxUses = 10 } = req.body;

  try {
    // Check user is owner or participant
    const roomCheck = await pool.query(
      `SELECT r.id, r.name, r.is_public FROM rooms r
       LEFT JOIN room_participants rp ON rp.room_id = r.id AND rp.user_id = $2
       WHERE r.id = $1 AND (r.owner_id = $2 OR rp.user_id = $2)`,
      [req.params.id, req.user.id]
    );
    if (!roomCheck.rows[0]) {
      return res.status(403).json({ error: 'You must be in this room to generate an invite' });
    }

    // Generate a secure random token
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);

    await pool.query(
      `INSERT INTO room_invites (room_id, token, created_by, expires_at, max_uses)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.params.id, token, req.user.id, expiresAt, Math.min(100, Math.max(1, maxUses))]
    );

    res.json({
      token,
      inviteUrl: `${process.env.FRONTEND_URL || `http://localhost:${process.env.PORT || 5000}`}/?invite=${token}`,
      expiresAt,
      maxUses,
    });
  } catch (err) {
    console.error('Invite create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/rooms/join/:token — Validate & use an invite token ──
router.get('/join/:token', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ri.*, r.name AS room_name, r.language, r.is_public
       FROM room_invites ri
       JOIN rooms r ON r.id = ri.room_id
       WHERE ri.token = $1
         AND ri.expires_at > NOW()
         AND ri.use_count < ri.max_uses`,
      [req.params.token]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Invite link is invalid or has expired' });
    }

    const invite = result.rows[0];

    // Add user as participant
    await pool.query(
      `INSERT INTO room_participants (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [invite.room_id, req.user.id]
    );

    // Increment use count
    await pool.query(
      `UPDATE room_invites SET use_count = use_count + 1 WHERE id = $1`,
      [invite.id]
    );

    res.json({
      roomId: invite.room_id,
      roomName: invite.room_name,
      language: invite.language,
    });
  } catch (err) {
    console.error('Invite join error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /api/rooms/:id — Get single room ─────────────────────────
router.get('/:id', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.*, u.username AS owner_name, u.avatar_color AS owner_color
       FROM rooms r LEFT JOIN users u ON u.id = r.owner_id
       WHERE r.id = $1`,
      [req.params.id]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Room not found' });
    }

    const room = result.rows[0];

    // Private room: only owner or participants
    if (!room.is_public && room.owner_id !== req.user.id) {
      const partCheck = await pool.query(
        'SELECT 1 FROM room_participants WHERE room_id = $1 AND user_id = $2',
        [room.id, req.user.id]
      );
      if (!partCheck.rows[0]) {
        return res.status(403).json({ error: 'This room is private. You need an invite link.' });
      }
    }

    const participants = await pool.query(
      `SELECT u.id, u.username, u.avatar_color, rp.joined_at
       FROM room_participants rp
       JOIN users u ON u.id = rp.user_id
       WHERE rp.room_id = $1
       ORDER BY rp.joined_at ASC`,
      [req.params.id]
    );

    res.json({ room, participants: participants.rows });
  } catch (err) {
    console.error('Get room error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── PATCH /api/rooms/:id/snapshot — Save code snapshot ──────────
router.patch('/:id/snapshot', authenticate, async (req, res) => {
  const { code } = req.body;
  if (code === undefined) return res.status(400).json({ error: 'Code is required' });

  try {
    const result = await pool.query(
      `UPDATE rooms SET code_snapshot = $1, updated_at = NOW()
       WHERE id = $2 AND (owner_id = $3 OR EXISTS (
         SELECT 1 FROM room_participants WHERE room_id = $2 AND user_id = $3
       )) RETURNING id`,
      [code, req.params.id, req.user.id]
    );

    if (!result.rows[0]) {
      return res.status(403).json({ error: 'Not authorized or room not found' });
    }

    res.json({ message: 'Snapshot saved', roomId: req.params.id });
  } catch (err) {
    console.error('Snapshot save error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── PATCH /api/rooms/:id — Update room settings (owner only) ─────
router.patch('/:id', authenticate, async (req, res) => {
  const { name, description, is_public, language } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Room name is required' });

  try {
    const result = await pool.query(
      `UPDATE rooms SET name=$1, description=$2, is_public=$3, language=$4, updated_at=NOW()
       WHERE id=$5 AND owner_id=$6 RETURNING *`,
      [name.trim(), (description || '').trim(), is_public !== false, language || 'javascript', req.params.id, req.user.id]
    );
    if (!result.rows[0]) return res.status(403).json({ error: 'Not authorized or room not found' });
    res.json({ room: result.rows[0] });
  } catch (err) {
    console.error('Update room error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── DELETE /api/rooms/:id — Delete room (owner only) ────────────
router.delete('/:id', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM rooms WHERE id=$1 AND owner_id=$2 RETURNING id',
      [req.params.id, req.user.id]
    );
    if (!result.rows[0]) return res.status(403).json({ error: 'Not authorized or room not found' });
    res.json({ message: 'Room deleted' });
  } catch (err) {
    console.error('Delete room error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;

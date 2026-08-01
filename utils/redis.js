const { createClient } = require('redis');

const REDIS_URL = process.env.REDIS_URL;
let isRedisEnabled = false;
let pubClient = null;
let subClient = null;

// Local fallback in-memory stores if Redis is not configured or fails to connect
const localRooms = new Map(); // roomId -> { code, language, version, wbHistory }
const localParticipants = new Map(); // roomId -> Map<socketId, userInfo>
const localPendingSaves = new Set(); // roomId set for fallback pending auto-saves

if (REDIS_URL) {
  try {
    pubClient = createClient({ url: REDIS_URL });
    subClient = pubClient.duplicate();
    isRedisEnabled = true;

    pubClient.on('error', (err) => console.error('Redis Pub Client Error:', err.message));
    subClient.on('error', (err) => console.error('Redis Sub Client Error:', err.message));
  } catch (err) {
    console.error('⚠️ Redis configuration failed:', err.message);
    isRedisEnabled = false;
  }
} else {
  console.log('ℹ️ REDIS_URL not configured. Running in local memory fallback mode.');
}

/**
 * Initialize connection to Redis
 * @returns {Promise<boolean>} True if connected, false if running in fallback mode
 */
async function connectRedis() {
  if (!isRedisEnabled || !pubClient || !subClient) {
    return false;
  }
  try {
    await Promise.all([
      pubClient.connect(),
      subClient.connect()
    ]);
    console.log('✅ Redis connected successfully (Pub/Sub & Cache)');
    return true;
  } catch (err) {
    console.error('❌ Redis connection failed, falling back to local memory:', err.message);
    isRedisEnabled = false;
    pubClient = null;
    subClient = null;
    return false;
  }
}

/**
 * Get the Socket.io adapter creator using our clients if enabled
 * @returns {Function|null} The Socket.io Redis adapter creator, or null if disabled
 */
function getSocketAdapter() {
  if (!isRedisEnabled || !pubClient || !subClient) return null;
  const { createAdapter } = require('@socket.io/redis-adapter');
  return createAdapter(pubClient, subClient);
}

/**
 * Check if a room exists in the active rooms cache
 * @param {string} roomId
 * @returns {Promise<boolean>}
 */
async function hasRoom(roomId) {
  if (isRedisEnabled && pubClient) {
    const exists = await pubClient.exists(`room:state:${roomId}`);
    return exists === 1;
  }
  return localRooms.has(roomId);
}

/**
 * Get active room state (code, language, version, whiteboard history)
 * @param {string} roomId
 * @returns {Promise<object|null>}
 */
async function getRoomState(roomId) {
  if (isRedisEnabled && pubClient) {
    const raw = await pubClient.get(`room:state:${roomId}`);
    return raw ? JSON.parse(raw) : null;
  }
  return localRooms.get(roomId) || null;
}

/**
 * Write active room state
 * @param {string} roomId
 * @param {object} state
 * @returns {Promise<void>}
 */
async function setRoomState(roomId, state) {
  if (isRedisEnabled && pubClient) {
    // 24 hour TTL to prevent orphaned data leaks
    await pubClient.set(`room:state:${roomId}`, JSON.stringify(state), { EX: 86400 });
    await pubClient.sAdd('active_rooms', roomId);
  } else {
    localRooms.set(roomId, state);
  }
}

/**
 * Delete a room's state and active participant lists completely
 * @param {string} roomId
 * @returns {Promise<void>}
 */
async function deleteRoom(roomId) {
  if (isRedisEnabled && pubClient) {
    await Promise.all([
      pubClient.del(`room:state:${roomId}`),
      pubClient.del(`room:participants:${roomId}`),
      pubClient.sRem('active_rooms', roomId)
    ]);
  } else {
    localRooms.delete(roomId);
    localParticipants.delete(roomId);
  }
}

/**
 * Add a participant to an active room
 * @param {string} roomId
 * @param {string} socketId
 * @param {object} userInfo
 * @returns {Promise<void>}
 */
async function addParticipant(roomId, socketId, userInfo) {
  if (isRedisEnabled && pubClient) {
    const key = `room:participants:${roomId}`;
    await pubClient.hSet(key, socketId, JSON.stringify(userInfo));
    await pubClient.expire(key, 86400); // refresh 24h expiration
  } else {
    if (!localParticipants.has(roomId)) {
      localParticipants.set(roomId, new Map());
    }
    localParticipants.get(roomId).set(socketId, userInfo);
  }
}

/**
 * Remove a participant from an active room
 * @param {string} roomId
 * @param {string} socketId
 * @returns {Promise<number>} Remaining participant count in the room
 */
async function removeParticipant(roomId, socketId) {
  if (isRedisEnabled && pubClient) {
    const key = `room:participants:${roomId}`;
    await pubClient.hDel(key, socketId);
    return await pubClient.hLen(key);
  }
  
  const participantsMap = localParticipants.get(roomId);
  if (participantsMap) {
    participantsMap.delete(socketId);
    return participantsMap.size;
  }
  return 0;
}

/**
 * Get all active participants in a room
 * @param {string} roomId
 * @returns {Promise<Array>} List of participant user info objects
 */
async function getParticipants(roomId) {
  if (isRedisEnabled && pubClient) {
    const hashValues = await pubClient.hVals(`room:participants:${roomId}`);
    return hashValues.map((val) => JSON.parse(val));
  }
  
  const participantsMap = localParticipants.get(roomId);
  return participantsMap ? Array.from(participantsMap.values()) : [];
}

/**
 * Get total number of active rooms
 * @returns {Promise<number>}
 */
async function getActiveRoomCount() {
  if (isRedisEnabled && pubClient) {
    return await pubClient.sCard('active_rooms');
  }
  return localRooms.size;
}

/**
 * Get total number of active users across all rooms
 * @returns {Promise<number>}
 */
async function getOnlineUserCount() {
  if (isRedisEnabled && pubClient) {
    let total = 0;
    const roomIds = await pubClient.sMembers('active_rooms');
    for (const rId of roomIds) {
      total += await pubClient.hLen(`room:participants:${rId}`);
    }
    return total;
  }

  let total = 0;
  for (const [, participantsMap] of localParticipants) {
    total += participantsMap.size;
  }
  return total;
}

/**
 * Schedule a room for auto-saving to PostgreSQL
 * @param {string} roomId
 * @returns {Promise<void>}
 */
async function scheduleAutoSave(roomId) {
  if (isRedisEnabled && pubClient) {
    await pubClient.sAdd('pending_autosaves', roomId);
  } else {
    localPendingSaves.add(roomId);
  }
}

/**
 * Clear a room from pending auto-saves once persisted
 * @param {string} roomId
 * @returns {Promise<void>}
 */
async function clearPendingAutoSave(roomId) {
  if (isRedisEnabled && pubClient) {
    await pubClient.sRem('pending_autosaves', roomId);
  } else {
    localPendingSaves.delete(roomId);
  }
}

/**
 * Get all rooms with pending auto-saves
 * @returns {Promise<string[]>}
 */
async function getPendingAutoSaves() {
  if (isRedisEnabled && pubClient) {
    return await pubClient.sMembers('pending_autosaves');
  }
  return Array.from(localPendingSaves);
}

module.exports = {
  isRedisEnabled: () => isRedisEnabled,
  connectRedis,
  getSocketAdapter,
  hasRoom,
  getRoomState,
  setRoomState,
  deleteRoom,
  addParticipant,
  removeParticipant,
  getParticipants,
  getActiveRoomCount,
  getOnlineUserCount,
  scheduleAutoSave,
  clearPendingAutoSave,
  getPendingAutoSaves,
};


require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

/**
 * The existing DB has old column names:
 *   rooms.room_name  → we need rooms.name
 *   rooms.current_code → we need rooms.code_snapshot
 *   users.id is integer → we need UUID
 *
 * Strategy: Add the NEW columns the app expects alongside the old ones,
 * copy data over, then the app will use the new columns.
 * We also need to add the 'language' column to rooms.
 */
const steps = [
  // ─── ROOMS: add missing columns ───
  `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS name VARCHAR(200)`,
  `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS language VARCHAR(50) DEFAULT 'javascript'`,
  // Copy old room_name → name
  `UPDATE rooms SET name = room_name WHERE name IS NULL AND room_name IS NOT NULL`,
  // Set default name for any still-null
  `UPDATE rooms SET name = 'Untitled Room' WHERE name IS NULL`,
  // Copy old current_code → code_snapshot
  `UPDATE rooms SET code_snapshot = current_code WHERE code_snapshot IS NULL OR code_snapshot = '' AND current_code IS NOT NULL`,

  // ─── USERS: change id to UUID ───
  // We can't easily change the type of the PK. Instead we'll add a uuid column
  // and use a sequence. Actually easiest: just add a uuid_id column
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS uuid_id UUID DEFAULT gen_random_uuid()`,
  // Create unique index on uuid_id
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uuid ON users(uuid_id)`,
  // Update uuid_id for any rows that have null
  `UPDATE users SET uuid_id = gen_random_uuid() WHERE uuid_id IS NULL`,

  // ─── ROOMS: fix owner_id to accept integer (cast) ───
  // owner_id is UUID type but users.id is integer
  // Change owner_id to text to store the integer ID
  // Actually easier: add integer owner column
  `ALTER TABLE rooms ADD COLUMN IF NOT EXISTS owner_int_id INTEGER`,
  // Copy UUID owner_id if it was set (likely null)
  // Don't copy since format mismatch

  // ─── Add missing indexes ───
  `CREATE INDEX IF NOT EXISTS idx_rooms_name ON rooms(name)`,
  `CREATE INDEX IF NOT EXISTS idx_rooms_lang ON rooms(language)`,
];

async function fix() {
  console.log('🔧 Aligning database schema with application...\n');

  for (const sql of steps) {
    const preview = sql.trim().replace(/\s+/g, ' ').slice(0, 80);
    try {
      await pool.query(sql);
      console.log(`  ✅ ${preview}`);
    } catch(e) {
      // Skip "already exists" errors
      if (e.message.includes('already exists') || e.message.includes('duplicate')) {
        console.log(`  ⏭ (already exists) ${preview}`);
      } else {
        console.error(`  ❌ ${preview}\n     ${e.message}`);
      }
    }
  }

  console.log('\n📊 Final rooms schema:');
  const rooms = await pool.query(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_name = 'rooms' AND table_schema = 'public'
    ORDER BY ordinal_position
  `);
  rooms.rows.forEach(r => console.log(`  rooms.${r.column_name} (${r.data_type})`));

  console.log('\n📊 Final users schema:');
  const users = await pool.query(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_name = 'users' AND table_schema = 'public'
    ORDER BY ordinal_position
  `);
  users.rows.forEach(r => console.log(`  users.${r.column_name} (${r.data_type})`));

  await pool.end();
  console.log('\n✅ Schema alignment complete!');
}

fix().catch(e => { console.error('FATAL:', e.message); process.exit(1); });

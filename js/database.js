/**
 * Database Module - LibSQL / Turso (with local SQLite file fallback)
 *
 * Uses TURSO_DATABASE_URL + TURSO_AUTH_TOKEN when deployed (e.g. Render Free),
 * and falls back to a local SQLite file (DB_PATH or ./database.sqlite) for local dev/tests.
 */

const { createClient } = require('@libsql/client');
const path = require('path');
const { pathToFileURL } = require('url');
const bcrypt = require('bcryptjs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../database.sqlite');
const TURSO_DATABASE_URL = (process.env.TURSO_DATABASE_URL || '')
  .trim()
  .replace(/^turso:\/\//i, 'libsql://');
const TURSO_AUTH_TOKEN = (process.env.TURSO_AUTH_TOKEN || '').trim();

const connectionUrl = TURSO_DATABASE_URL || pathToFileURL(path.resolve(DB_PATH)).href;

const client = createClient(
  TURSO_DATABASE_URL
    ? {
        url: connectionUrl,
        authToken: TURSO_AUTH_TOKEN || undefined
      }
    : {
        url: connectionUrl
      }
);

function toPlainRow(row, columns) {
  if (!row) return undefined;
  const obj = {};
  for (const col of columns) {
    const val = row[col];
    obj[col] = typeof val === 'bigint' ? Number(val) : val;
  }
  return obj;
}

async function queryOne(sql, args = []) {
  const res = await client.execute({ sql, args });
  if (!res.rows || res.rows.length === 0) return undefined;
  return toPlainRow(res.rows[0], res.columns);
}

async function queryAll(sql, args = []) {
  const res = await client.execute({ sql, args });
  return (res.rows || []).map((row) => toPlainRow(row, res.columns));
}

async function executeWrite(sql, args = []) {
  const res = await client.execute({ sql, args });
  return {
    lastID: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    changes: Number(res.rowsAffected || 0)
  };
}

async function initializeTables() {
  try {
    if (!TURSO_DATABASE_URL) {
      await client.execute('PRAGMA foreign_keys = ON');
    }
  } catch (_) {}

  await client.batch(
    [
      `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        plan TEXT DEFAULT 'free',
        credits REAL DEFAULT 0,
        lifetime_access INTEGER DEFAULT 0,
        trial_ends_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        plan TEXT NOT NULL,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        transaction_code TEXT,
        transaction_ref TEXT,
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        verified_at DATETIME,
        FOREIGN KEY (user_id) REFERENCES users (id)
      )`,
      `CREATE TABLE IF NOT EXISTS barcode_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        barcode_type TEXT NOT NULL,
        cost REAL NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id)
      )`,
      `CREATE TABLE IF NOT EXISTS password_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at DATETIME NOT NULL,
        used INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id)
      )`
    ],
    'write'
  );

  // Idempotent migration for existing databases missing trial_ends_at
  try {
    await client.execute('ALTER TABLE users ADD COLUMN trial_ends_at DATETIME');
  } catch (_) {}

  console.log(
    TURSO_DATABASE_URL
      ? `Connected to Turso database (${TURSO_DATABASE_URL})`
      : `Connected to local SQLite database (${DB_PATH})`
  );
}

const dbReady = initializeTables().catch((err) => {
  console.error('Database initialization failed:', err);
  throw err;
});

const BARCODE_COSTS = {
  regular: 1,
  dl_pdf417: 2,
  encoding: 0.97
};

function getBarcodeCost(barcodeType) {
  return BARCODE_COSTS[barcodeType] || BARCODE_COSTS.regular;
}

const TRIAL_DAYS = 7;

function formatUtcSqliteDatetime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function isTrialActive(user) {
  if (!user || !user.trial_ends_at) return false;
  const raw = String(user.trial_ends_at).trim();
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  const expiresMs = Date.parse(iso);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}

const User = {
  create: async (name, email, password) => {
    const normalizedEmail = String(email).trim().toLowerCase();
    const trimmedName = String(name).trim();
    const hashedPassword = bcrypt.hashSync(password, 10);
    const trialEndsAt = formatUtcSqliteDatetime(new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000));

    const { lastID } = await executeWrite(
      'INSERT INTO users (name, email, password, trial_ends_at) VALUES (?, ?, ?, ?)',
      [trimmedName, normalizedEmail, hashedPassword, trialEndsAt]
    );

    return {
      id: lastID,
      name: trimmedName,
      email: normalizedEmail,
      plan: 'free',
      credits: 0,
      lifetime_access: 0,
      trial_ends_at: trialEndsAt
    };
  },

  findByEmail: async (email) => {
    const normalizedEmail = String(email).trim().toLowerCase();
    return queryOne('SELECT * FROM users WHERE LOWER(email) = ?', [normalizedEmail]);
  },

  findById: async (id) => {
    return queryOne('SELECT * FROM users WHERE id = ?', [id]);
  },

  verifyPassword: (password, hashedPassword) => {
    return bcrypt.compareSync(password, hashedPassword);
  },

  updatePassword: async (userId, newPassword) => {
    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    const { changes } = await executeWrite(
      'UPDATE users SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [hashedPassword, userId]
    );
    return changes > 0;
  },

  updatePlan: async (userId, plan, lifetimeAccess = 0) => {
    const { changes } = await executeWrite(
      'UPDATE users SET plan = ?, lifetime_access = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [plan, lifetimeAccess, userId]
    );
    return changes;
  },

  activateTrial: async (userId) => {
    const user = await User.findById(userId);
    if (!user) return null;

    if (user.lifetime_access === 1 || isTrialActive(user)) {
      return { status: 'already_active', user };
    }

    if (user.trial_ends_at) {
      return { status: 'already_used', user };
    }

    const trialEndsAt = formatUtcSqliteDatetime(new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000));
    await executeWrite(
      "UPDATE users SET plan = 'free', trial_ends_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [trialEndsAt, userId]
    );
    const updatedUser = await User.findById(userId);
    return { status: 'activated', user: updatedUser };
  },

  addCredits: async (userId, amount) => {
    const { changes } = await executeWrite(
      "UPDATE users SET credits = ROUND(credits + ?, 2), plan = CASE WHEN plan = 'free' THEN 'per-service' ELSE plan END, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [amount, userId]
    );
    return changes;
  },

  deductCredits: async (userId, amount) => {
    const { changes } = await executeWrite(
      'UPDATE users SET credits = ROUND(credits - ?, 2), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credits >= ?',
      [amount, userId, amount]
    );
    return changes > 0;
  },

  canGenerateBarcode: async (userId, barcodeType, count = 1) => {
    const user = await User.findById(userId);
    if (!user) {
      return {
        canGenerate: false,
        credits: 0,
        lifetimeAccess: false,
        trialActive: false,
        trialEndsAt: null,
        requiredCredits: 0
      };
    }
    const trialActive = isTrialActive(user);
    if (user.lifetime_access === 1 || trialActive) {
      return {
        canGenerate: true,
        credits: user.credits,
        lifetimeAccess: user.lifetime_access === 1,
        trialActive,
        trialEndsAt: user.trial_ends_at || null,
        requiredCredits: 0
      };
    }
    const unitCost = getBarcodeCost(barcodeType);
    const requiredCredits = Math.round(unitCost * count * 100) / 100;
    return {
      canGenerate: user.credits >= requiredCredits,
      credits: user.credits,
      lifetimeAccess: false,
      trialActive: false,
      trialEndsAt: user.trial_ends_at || null,
      requiredCredits
    };
  },

  recordUsage: async (userId, barcodeType, cost) => {
    const { lastID } = await executeWrite(
      'INSERT INTO barcode_usage (user_id, barcode_type, cost) VALUES (?, ?, ?)',
      [userId, barcodeType, cost]
    );
    return lastID;
  }
};

const Payment = {
  create: async (userId, plan, amount, paymentMethod, transactionCode = null, transactionRef = null) => {
    const { lastID } = await executeWrite(
      'INSERT INTO payments (user_id, plan, amount, payment_method, transaction_code, transaction_ref) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, plan, amount, paymentMethod, transactionCode, transactionRef]
    );

    return {
      id: lastID,
      user_id: userId,
      userId,
      plan,
      amount,
      payment_method: paymentMethod,
      paymentMethod,
      transaction_code: transactionCode,
      transactionCode,
      transaction_ref: transactionRef,
      transactionRef,
      status: 'pending'
    };
  },

  findById: async (paymentId) => {
    return queryOne('SELECT * FROM payments WHERE id = ?', [paymentId]);
  },

  findByRef: async (transactionRef) => {
    return queryOne('SELECT * FROM payments WHERE transaction_ref = ?', [transactionRef]);
  },

  findByTransactionCode: async (transactionCode) => {
    return queryOne('SELECT * FROM payments WHERE UPPER(transaction_code) = UPPER(?)', [transactionCode]);
  },

  updateRef: async (paymentId, transactionRef) => {
    const { changes } = await executeWrite(
      'UPDATE payments SET transaction_ref = ? WHERE id = ?',
      [transactionRef, paymentId]
    );
    return changes > 0;
  },

  verifyIfPending: async (paymentId) => {
    const { changes } = await executeWrite(
      "UPDATE payments SET status = 'verified', verified_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'verified'",
      [paymentId]
    );
    return changes === 1;
  },

  verify: (paymentId) => {
    return Payment.verifyIfPending(paymentId);
  },

  getUserPayments: async (userId) => {
    return queryAll('SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC', [userId]);
  }
};

const PasswordReset = {
  create: async (userId, tokenHash, expiresAt) => {
    const { lastID } = await executeWrite(
      'INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
      [userId, tokenHash, expiresAt]
    );
    return { id: lastID };
  },

  findValid: async (tokenHash) => {
    return queryOne(
      'SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > CURRENT_TIMESTAMP',
      [tokenHash]
    );
  },

  markUsed: async (id) => {
    const { changes } = await executeWrite('UPDATE password_resets SET used = 1 WHERE id = ?', [id]);
    return changes > 0;
  }
};

module.exports = {
  db: client,
  dbReady,
  User,
  Payment,
  PasswordReset,
  BARCODE_COSTS,
  getBarcodeCost,
  isTrialActive
};

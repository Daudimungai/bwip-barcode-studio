require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const {
  dbReady,
  User,
  Payment,
  PasswordReset,
  BARCODE_COSTS,
  getBarcodeCost,
  isTrialActive
} = require('./js/database');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DEFAULT_JWT_SECRET = 'your-secret-key-change-in-production';
const JWT_SECRET = process.env.JWT_SECRET || DEFAULT_JWT_SECRET;

if (IS_PRODUCTION && (!process.env.JWT_SECRET || JWT_SECRET === DEFAULT_JWT_SECRET)) {
  throw new Error('FATAL: JWT_SECRET must be set to a strong secret in production.');
}
if (!process.env.JWT_SECRET || JWT_SECRET === DEFAULT_JWT_SECRET) {
  console.warn('WARNING: Using default development JWT_SECRET. Set JWT_SECRET in .env before deploying.');
}

const PAYSTACK_PUBLIC_KEY = process.env.PAYSTACK_PUBLIC_KEY || '';
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const FRONTEND_URL = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');

// Server-authoritative pricing catalog (KES)
const PLANS = {
  lifetime: {
    id: 'lifetime',
    name: 'Lifetime Access',
    type: 'One-time payment',
    amountKes: 4500,
    credits: 0,
    lifetimeAccess: true
  },
  basic: {
    id: 'basic',
    name: 'Basic Pack (3 Credits)',
    type: 'Pay Per Service',
    amountKes: 450,
    credits: 3,
    lifetimeAccess: false
  },
  credits_5: {
    id: 'credits_5',
    name: 'Starter Pack (5 Credits)',
    type: 'Pay Per Service',
    amountKes: 750,
    credits: 5,
    lifetimeAccess: false
  },
  credits_15: {
    id: 'credits_15',
    name: 'Standard Pack (15 Credits)',
    type: 'Pay Per Service',
    amountKes: 2250,
    credits: 15,
    lifetimeAccess: false
  },
  credits_30: {
    id: 'credits_30',
    name: 'Pro Pack (30 Credits)',
    type: 'Pay Per Service',
    amountKes: 4000,
    credits: 30,
    lifetimeAccess: false
  }
};

app.disable('x-powered-by');

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (IS_PRODUCTION && (req.secure || req.headers['x-forwarded-proto'] === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// CORS configuration (supports comma-separated CORS_ORIGIN for split GitHub Pages + API hosting)
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors((req, callback) => {
    const origin = req.header('Origin');
    const host = req.get('host');
    const sameOrigin =
      origin && host && (origin === `https://${host}` || origin === `http://${host}`);

    if (!origin || sameOrigin || allowedOrigins.includes(origin) || (!IS_PRODUCTION && allowedOrigins.length === 0)) {
      return callback(null, {
        origin: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization']
      });
    }
    return callback(new Error('Not allowed by CORS'));
  })
);

// Lightweight in-memory rate limiter for auth & payment endpoints
function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  if (cleanup.unref) cleanup.unref();

  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({ error: message });
    }
    next();
  };
}

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many authentication attempts. Please try again in 15 minutes.'
});

const paymentRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: 'Too many payment requests. Please wait a few minutes and try again.'
});

app.use('/api/auth/login', authRateLimiter);
app.use('/api/auth/signup', authRateLimiter);
app.use('/api/auth/forgot-password', authRateLimiter);
app.use('/api/auth/reset-password', authRateLimiter);
app.use('/api/mpesa/verify', paymentRateLimiter);
app.use('/api/payment/paystack/initialize', paymentRateLimiter);
app.use('/api/payment/paystack/verify', paymentRateLimiter);

// Capture raw body for Paystack webhook HMAC-SHA512 signature verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);

// Ensure database schema is ready before serving API requests
app.use('/api', async (_req, _res, next) => {
  try {
    await dbReady;
    next();
  } catch (err) {
    next(err);
  }
});

// Authentication middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
};

// Block sensitive backend, database, config, and dotfile paths from static serving
const BLOCKED_STATIC_PATTERNS = [
  /(^|\/)\./i,
  /^\/(server\.js|package(-lock)?\.json|test-aamva-export\.js|git)$/i,
  /^\/js\/database\.js$/i,
  /\.(sqlite|sqlite3|db|log|md|env)(\?.*)?$/i
];

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (BLOCKED_STATIC_PATTERNS.some((re) => re.test(req.path))) {
    return res.status(404).send('Not found');
  }
  next();
});

// Serve static files with no-cache headers for instant updates
const staticOptions = {
  dotfiles: 'deny',
  etag: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
};
app.use(express.static(path.join(__dirname), staticOptions));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/bwip-js/dist'), staticOptions));

// M-Pesa Configuration
const MPESA_CONFIG = {
  consumerKey: process.env.MPESA_CONSUMER_KEY || '',
  consumerSecret: process.env.MPESA_CONSUMER_SECRET || '',
  passkey: process.env.MPESA_PASSKEY || '',
  shortcode: process.env.MPESA_SHORTCODE || '174379',
  environment: process.env.MPESA_ENV === 'production' ? 'production' : 'sandbox',
  sandbox: {
    auth: 'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
    stkPush: 'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
    transactionStatus: 'https://sandbox.safaricom.co.ke/mpesa/transactionstatus/v1/query'
  },
  production: {
    auth: 'https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
    stkPush: 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
    transactionStatus: 'https://api.safaricom.co.ke/mpesa/transactionstatus/v1/query'
  }
};

function isPlaceholderValue(val) {
  return !val || /^your_.*_here$/i.test(String(val).trim());
}

function isMpesaConfigured() {
  return (
    !isPlaceholderValue(MPESA_CONFIG.consumerKey) &&
    !isPlaceholderValue(MPESA_CONFIG.consumerSecret) &&
    !isPlaceholderValue(MPESA_CONFIG.passkey)
  );
}

async function getMpesaAccessToken() {
  const auth = Buffer.from(`${MPESA_CONFIG.consumerKey}:${MPESA_CONFIG.consumerSecret}`).toString('base64');
  const response = await fetch(MPESA_CONFIG[MPESA_CONFIG.environment].auth, {
    method: 'GET',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error('Failed to get M-Pesa access token');
  }

  const data = await response.json();
  return data.access_token;
}

async function queryMpesaTransactionStatus({ transactionCode, paybill, account, phone }) {
  const accessToken = await getMpesaAccessToken();
  const timestamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const password = Buffer.from(`${paybill}${MPESA_CONFIG.passkey}${timestamp}`).toString('base64');

  const response = await fetch(MPESA_CONFIG[MPESA_CONFIG.environment].transactionStatus, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      BusinessShortCode: paybill,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      TransactionID: transactionCode,
      PartyA: phone || '',
      AccountReference: account || '',
      IdentifierType: '4'
    })
  });

  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

function getFrontendBase(req) {
  return FRONTEND_URL || `${req.protocol}://${req.get('host')}`;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function serializeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    plan: user.plan,
    credits: user.credits,
    lifetime_access: user.lifetime_access,
    trial_active: isTrialActive(user),
    trial_ends_at: user.trial_ends_at || null
  };
}

function resolvePlan(planId) {
  if (!planId || !Object.prototype.hasOwnProperty.call(PLANS, planId)) {
    return null;
  }
  return PLANS[planId];
}

function parseBarcodeCount(rawCount) {
  if (rawCount === undefined || rawCount === null) return 1;
  const parsed = Number(rawCount);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
    return null;
  }
  return parsed;
}

/**
 * Grant plan or credits to user for a newly verified payment.
 * Uses Payment.verifyIfPending() to guarantee idempotency across webhook, verify, and callback.
 */
async function fulfillVerifiedPayment(payment) {
  const planConfig = resolvePlan(payment.plan);
  if (!planConfig) {
    throw new Error(`Unknown plan on payment ${payment.id}: ${payment.plan}`);
  }

  const newlyVerified = await Payment.verifyIfPending(payment.id);
  if (!newlyVerified) {
    return { fulfilled: false, alreadyVerified: true };
  }

  if (planConfig.lifetimeAccess) {
    await User.updatePlan(payment.user_id, 'lifetime', 1);
  } else {
    await User.addCredits(payment.user_id, planConfig.credits);
  }

  return { fulfilled: true, alreadyVerified: false };
}

/**
 * Validate Paystack transaction payload against the local payment record and fulfill idempotently.
 */
async function fulfillPaystackTransaction(txData, expectedUserId = null) {
  if (!txData || txData.status !== 'success') {
    return { ok: false, status: 400, error: 'Payment not successful' };
  }

  if (txData.currency && txData.currency.toUpperCase() !== 'KES') {
    return { ok: false, status: 400, error: 'Invalid payment currency' };
  }

  const metadata = txData.metadata || {};
  let payment = null;

  if (metadata.payment_id) {
    payment = await Payment.findById(metadata.payment_id);
  }
  if (!payment && txData.reference) {
    payment = await Payment.findByRef(txData.reference);
  }

  if (!payment) {
    return { ok: false, status: 404, error: 'Payment record not found' };
  }

  if (expectedUserId !== null && payment.user_id !== expectedUserId) {
    return { ok: false, status: 403, error: 'Payment does not belong to authenticated user' };
  }

  const planConfig = resolvePlan(payment.plan);
  if (!planConfig) {
    return { ok: false, status: 400, error: 'Invalid payment plan' };
  }

  const expectedSubunits = planConfig.amountKes * 100;
  if (Number(txData.amount) < expectedSubunits) {
    return { ok: false, status: 400, error: 'Paid amount is less than required plan price' };
  }

  const result = await fulfillVerifiedPayment(payment);
  return { ok: true, payment, ...result };
}

// ==================== PUBLIC CONFIG & HEALTH ====================

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => {
  res.json({
    paystackPublicKey: PAYSTACK_PUBLIC_KEY,
    currency: 'KES',
    plans: PLANS,
    barcodeCosts: BARCODE_COSTS,
    mpesaAutomated: isMpesaConfigured()
  });
});

// ==================== M-PESA VERIFICATION API ====================

app.post('/api/mpesa/verify', authenticateToken, async (req, res) => {
  try {
    const { transactionCode, paybill, account, phone } = req.body;

    if (!transactionCode || !paybill) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: transactionCode and paybill'
      });
    }

    if (!isMpesaConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'M-Pesa Daraja API credentials are not configured on the server.'
      });
    }

    const result = await queryMpesaTransactionStatus({
      transactionCode: String(transactionCode).trim().toUpperCase(),
      paybill: String(paybill).trim(),
      account,
      phone
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        error: result.data.errorMessage || 'Failed to query transaction status',
        details: result.data
      });
    }

    const data = result.data;
    if (data.ResponseCode === '0') {
      const params = data.Result?.ResultParameters?.ResultParameter || [];
      return res.json({
        success: true,
        transactionCode,
        amount: params.find((p) => p.Key === 'Amount')?.Value || 'N/A',
        phone: params.find((p) => p.Key === 'ReceiverPartyPublicName')?.Value || phone,
        date:
          params.find((p) => p.Key === 'TransactionCompletedDateTime')?.Value ||
          new Date().toISOString(),
        status: 'Completed',
        details: data
      });
    }

    return res.json({
      success: false,
      error: data.ResultDesc || 'Transaction not found or invalid',
      details: data
    });
  } catch (error) {
    console.error('M-Pesa verification error:', error);
    return res.status(500).json({
      success: false,
      error: 'Internal server error during verification'
    });
  }
});

// ==================== AUTHENTICATION API ====================

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const existingUser = await User.findByEmail(normalizedEmail);
    if (existingUser) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    const user = await User.create(name, normalizedEmail, password);

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    return res.json({
      success: true,
      token,
      user: serializeUser(user)
    });
  } catch (error) {
    console.error('Signup error:', error);
    return res.status(500).json({ error: 'Failed to create account' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findByEmail(String(email).trim().toLowerCase());
    if (!user || !User.verifyPassword(password, user.password)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    return res.json({
      success: true,
      token,
      user: serializeUser(user)
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }

    const user = await User.findByEmail(email);
    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');

      await PasswordReset.create(user.id, tokenHash, expiresAt);

      if (!IS_PRODUCTION) {
        console.log(`[DEV] Password reset token generated for user ${user.id}: ${rawToken}`);
      }
    }

    return res.json({
      success: true,
      message: 'If an account with that email exists, password reset instructions have been processed.'
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    return res.status(500).json({ error: 'Failed to process request' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({ error: 'Reset token and new password are required' });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const tokenHash = crypto.createHash('sha256').update(String(token).trim()).digest('hex');
    const resetRecord = await PasswordReset.findValid(tokenHash);

    if (!resetRecord) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    await User.updatePassword(resetRecord.user_id, password);
    await PasswordReset.markUsed(resetRecord.id);

    return res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Reset password error:', error);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json(serializeUser(user));
  } catch (error) {
    console.error('Get user error:', error);
    return res.status(500).json({ error: 'Failed to get user data' });
  }
});

app.post('/api/auth/claim-trial', authenticateToken, async (req, res) => {
  try {
    const result = await User.activateTrial(req.user.id);
    if (!result) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (result.status === 'already_used') {
      return res.status(400).json({
        error: 'Free trial has already been used for this account.',
        user: serializeUser(result.user)
      });
    }

    return res.json({
      success: true,
      status: result.status,
      user: serializeUser(result.user)
    });
  } catch (error) {
    console.error('Claim trial error:', error);
    return res.status(500).json({ error: 'Failed to activate free plan' });
  }
});

// ==================== PAYMENT API ====================

// M-Pesa Payment (Never auto-approves without real Daraja confirmation)
app.post('/api/payment/mpesa', authenticateToken, async (req, res) => {
  try {
    const { plan, phone, transactionCode } = req.body;
    const planConfig = resolvePlan(plan);

    if (!planConfig) {
      return res.status(400).json({ error: 'Invalid plan selected' });
    }

    if (!phone || !transactionCode) {
      return res.status(400).json({ error: 'Phone number and transaction code are required' });
    }

    const normalizedCode = String(transactionCode).trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(normalizedCode)) {
      return res.status(400).json({
        error: 'Invalid M-Pesa transaction code format (must be 10 alphanumeric characters)'
      });
    }

    const existing = await Payment.findByTransactionCode(normalizedCode);
    if (existing) {
      return res.status(409).json({ error: 'This M-Pesa transaction code has already been submitted' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const reference = `MPESA-${user.id}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const payment = await Payment.create(
      user.id,
      planConfig.id,
      planConfig.amountKes,
      'mpesa',
      normalizedCode,
      reference
    );

    if (isMpesaConfigured()) {
      try {
        const verification = await queryMpesaTransactionStatus({
          transactionCode: normalizedCode,
          paybill: MPESA_CONFIG.shortcode,
          phone: String(phone).trim()
        });

        if (verification.ok && verification.data.ResponseCode === '0') {
          const params = verification.data.Result?.ResultParameters?.ResultParameter || [];
          const paidAmount = Number(params.find((p) => p.Key === 'Amount')?.Value || 0);
          if (paidAmount >= planConfig.amountKes) {
            await fulfillVerifiedPayment(payment);
            return res.json({
              success: true,
              status: 'verified',
              message: 'M-Pesa payment verified and account credited.',
              payment: await Payment.findById(payment.id)
            });
          }
        }
      } catch (darajaErr) {
        console.warn('Daraja verification check failed, keeping payment pending:', darajaErr.message);
      }
    }

    return res.status(202).json({
      success: true,
      status: 'pending',
      message: 'M-Pesa transaction submitted for verification. Credits will be added once confirmed.',
      payment
    });
  } catch (error) {
    console.error('M-Pesa payment error:', error);
    return res.status(500).json({ error: 'Payment processing failed' });
  }
});

// Bank Transfer Payment (always pending manual verification)
app.post('/api/payment/bank', authenticateToken, async (req, res) => {
  try {
    const { plan, bankName, transactionRef } = req.body;
    const planConfig = resolvePlan(plan);

    if (!planConfig) {
      return res.status(400).json({ error: 'Invalid plan selected' });
    }

    if (!bankName || !transactionRef) {
      return res.status(400).json({ error: 'Bank name and transaction reference are required' });
    }

    const normalizedRef = String(transactionRef).trim();
    const existing = await Payment.findByRef(normalizedRef);
    if (existing) {
      return res.status(409).json({ error: 'This bank transfer reference has already been submitted' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const payment = await Payment.create(
      user.id,
      planConfig.id,
      planConfig.amountKes,
      'bank',
      String(bankName).trim(),
      normalizedRef
    );

    return res.status(202).json({
      success: true,
      status: 'pending',
      message: 'Bank transfer submitted for verification',
      payment
    });
  } catch (error) {
    console.error('Bank payment error:', error);
    return res.status(500).json({ error: 'Payment processing failed' });
  }
});

// Get user payments
app.get('/api/payments', authenticateToken, async (req, res) => {
  try {
    const payments = await Payment.getUserPayments(req.user.id);
    return res.json(payments);
  } catch (error) {
    console.error('Get payments error:', error);
    return res.status(500).json({ error: 'Failed to get payments' });
  }
});

// Paystack Payment - Initialize Transaction (Server-authoritative amount & reference)
app.post('/api/payment/paystack/initialize', authenticateToken, async (req, res) => {
  try {
    const { plan, channel = 'card' } = req.body;
    const planConfig = resolvePlan(plan);

    if (!planConfig) {
      return res.status(400).json({ error: 'Invalid plan selected' });
    }

    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ error: 'Paystack secret key not configured' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const amountKes = planConfig.amountKes;
    const amountInSubunits = amountKes * 100;

    const payment = await Payment.create(
      user.id,
      planConfig.id,
      amountKes,
      channel === 'mobile_money' || channel === 'mpesa' ? 'mpesa' : 'card',
      null,
      null
    );

    const reference = `BWIP-${payment.id}-${crypto.randomBytes(4).toString('hex')}`;
    await Payment.updateRef(payment.id, reference);

    let paystackChannels;
    if (channel === 'mpesa' || channel === 'mobile_money') {
      paystackChannels = ['mobile_money'];
    } else if (channel === 'card') {
      paystackChannels = ['card'];
    } else {
      paystackChannels = ['card', 'mobile_money'];
    }

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email: user.email,
        amount: amountInSubunits,
        currency: 'KES',
        reference,
        callback_url: `${req.protocol}://${req.get('host')}/payment/callback`,
        channels: paystackChannels,
        metadata: {
          payment_id: payment.id,
          user_id: user.id,
          plan: planConfig.id
        }
      })
    });

    const data = await response.json();

    if (!response.ok || !data.status) {
      console.error('Paystack API error:', data);
      return res.status(502).json({ error: data.message || 'Paystack API error' });
    }

    return res.json({
      success: true,
      authorization_url: data.data.authorization_url,
      reference,
      access_code: data.data.access_code,
      payment_id: payment.id,
      amount: amountKes,
      currency: 'KES'
    });
  } catch (error) {
    console.error('Paystack initialization error:', error);
    return res.status(500).json({ error: 'Failed to initialize payment' });
  }
});

// Paystack Webhook - Verify Signature & Fulfill Idempotently
app.post('/api/payment/paystack/webhook', async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ error: 'Paystack secret key not configured' });
    }

    const signature = req.headers['x-paystack-signature'];
    if (!signature || typeof signature !== 'string') {
      return res.status(401).json({ error: 'Missing Paystack signature' });
    }

    const expectedHex = crypto
      .createHmac('sha512', PAYSTACK_SECRET_KEY)
      .update(req.rawBody || Buffer.from(JSON.stringify(req.body)))
      .digest('hex');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expectedHex, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ error: 'Invalid Paystack signature' });
    }

    const event = req.body;
    if (event.event === 'charge.success' && event.data) {
      const result = await fulfillPaystackTransaction(event.data);
      if (!result.ok) {
        console.warn('Paystack webhook rejected payload:', result.error);
      } else {
        console.log(`Paystack webhook processed: ${event.data.reference} (fulfilled=${result.fulfilled})`);
      }
    }

    return res.json({ received: true });
  } catch (error) {
    console.error('Paystack webhook error:', error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Verify Paystack Transaction (Authenticated & Idempotent)
app.post('/api/payment/paystack/verify', authenticateToken, async (req, res) => {
  try {
    const { reference } = req.body;

    if (!reference) {
      return res.status(400).json({ error: 'Reference is required' });
    }

    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ error: 'Paystack secret key not configured' });
    }

    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const verification = await response.json();

    if (!response.ok || !verification.status) {
      console.error('Paystack verification error:', verification);
      return res.status(400).json({ error: verification.message || 'Verification failed' });
    }

    const result = await fulfillPaystackTransaction(verification.data, req.user.id);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    const updatedUser = await User.findById(req.user.id);
    return res.json({
      success: true,
      message: result.alreadyVerified ? 'Payment already verified' : 'Payment verified successfully',
      alreadyVerified: result.alreadyVerified,
      user: serializeUser(updatedUser)
    });
  } catch (error) {
    console.error('Paystack verification error:', error);
    return res.status(500).json({ error: 'Failed to verify payment' });
  }
});

// ==================== BARCODE CREDITS API ====================

app.post('/api/barcode/check-credits', authenticateToken, async (req, res) => {
  try {
    const { barcodeType = 'regular', count = 1 } = req.body;
    const parsedCount = parseBarcodeCount(count);
    if (parsedCount === null) {
      return res.status(400).json({ error: 'Invalid barcode count (must be integer 1..500)' });
    }

    const check = await User.canGenerateBarcode(req.user.id, barcodeType, parsedCount);
    return res.json({
      canGenerate: check.canGenerate,
      credits: check.credits,
      lifetime_access: check.lifetimeAccess,
      trial_active: check.trialActive,
      trial_ends_at: check.trialEndsAt,
      requiredCredits: check.requiredCredits
    });
  } catch (error) {
    console.error('Check credits error:', error);
    return res.status(500).json({ error: 'Failed to check credits' });
  }
});

app.post('/api/barcode/deduct-credits', authenticateToken, async (req, res) => {
  try {
    const { barcodeType = 'regular', count = 1 } = req.body;
    const parsedCount = parseBarcodeCount(count);
    if (parsedCount === null) {
      return res.status(400).json({ error: 'Invalid barcode count (must be integer 1..500)' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.lifetime_access === 1 || isTrialActive(user)) {
      await User.recordUsage(user.id, `${barcodeType}${parsedCount > 1 ? `x${parsedCount}` : ''}`, 0);
      return res.json({
        success: true,
        lifetime_access: user.lifetime_access === 1,
        trial_active: isTrialActive(user),
        trial_ends_at: user.trial_ends_at || null,
        deductedCredits: 0,
        remainingCredits: user.credits
      });
    }

    const unitCost = getBarcodeCost(barcodeType);
    const totalCost = Math.round(unitCost * parsedCount * 100) / 100;

    const deducted = await User.deductCredits(user.id, totalCost);
    if (!deducted) {
      return res.status(402).json({
        error: 'Insufficient credits',
        requiredCredits: totalCost,
        credits: user.credits
      });
    }

    await User.recordUsage(
      user.id,
      `${barcodeType}${parsedCount > 1 ? `x${parsedCount}` : ''}`,
      totalCost
    );
    const updatedUser = await User.findById(user.id);

    return res.json({
      success: true,
      lifetime_access: false,
      deductedCredits: totalCost,
      remainingCredits: updatedUser ? updatedUser.credits : 0
    });
  } catch (error) {
    console.error('Deduct credits error:', error);
    return res.status(500).json({ error: 'Failed to deduct credits' });
  }
});

// ==================== HTML ROUTES & TRANSACTIONS ====================

app.get('/auth.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'auth.html'));
});

app.get('/forgot-password.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'forgot-password.html'));
});

app.get('/pricing.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'pricing.html'));
});

app.get('/payment.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'payment.html'));
});

app.get('/transactions.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'transactions.html'));
});

app.get('/api/transactions', authenticateToken, async (req, res) => {
  try {
    const transactions = await Payment.getUserPayments(req.user.id);
    return res.json({ success: true, transactions });
  } catch (error) {
    console.error('Get transactions error:', error);
    return res.status(500).json({ error: 'Failed to load transactions' });
  }
});

// Paystack callback handler
app.get('/payment/callback', async (req, res) => {
  const frontendBase = getFrontendBase(req);
  const { reference } = req.query;

  if (!reference) {
    return res.redirect(`${frontendBase}/payment.html?error=No+reference+provided`);
  }

  try {
    if (!PAYSTACK_SECRET_KEY) {
      return res.redirect(`${frontendBase}/payment.html?error=Paystack+not+configured`);
    }

    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(String(reference))}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const verification = await response.json();
    if (!response.ok || !verification.status) {
      return res.redirect(`${frontendBase}/payment.html?error=Payment+verification+failed`);
    }

    const result = await fulfillPaystackTransaction(verification.data);
    if (result.ok) {
      return res.redirect(`${frontendBase}/index.html?payment=success`);
    }

    return res.redirect(
      `${frontendBase}/payment.html?error=${encodeURIComponent(result.error || 'Payment verification failed')}`
    );
  } catch (error) {
    console.error('Paystack callback error:', error);
    return res.redirect(`${frontendBase}/payment.html?error=Callback+processing+failed`);
  }
});

// Route all other requests to index.html
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

if (require.main === module) {
  dbReady.then(() => {
    app.listen(PORT, () => {
      console.log(`====================================================`);
      console.log(`BarCraft server running on http://localhost:${PORT}`);
      console.log(`====================================================`);
    });
  });
}

module.exports = { app, PLANS, dbReady };

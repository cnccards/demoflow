/**
 * DemoFlow — Express API Server
 * Runs on Render, connects to Neon PostgreSQL
 */

'use strict';

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { neon } = require('@neondatabase/serverless');
const Stripe = require('stripe');
const path = require('path');
const crypto = require('crypto');

const app = express();
// Behind Render's proxy, req.ip is the proxy without this, so every visitor
// would share one rate-limit bucket.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// ── Rate limiting ───────────────────────────────────────────────────────────
// Deliberately dependency-free and in-process: the service runs with
// WEB_CONCURRENCY=1, so one map is the whole picture. If it is ever scaled to
// several instances these become per-instance limits and should move to the
// database or a shared cache.
const _buckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of _buckets) if (b.reset < now) _buckets.delete(k);
}, 60_000).unref?.();

function rateLimit({ max, windowMs, keyOn = 'ip', message = 'Too many requests. Please wait a moment.' }) {
  return (req, res, next) => {
    const extra = keyOn === 'ip+body-email'
      ? ':' + String(req.body?.email || '').toLowerCase().slice(0, 80)
      : '';
    const key = `${req.method} ${req.route?.path || req.path}:${req.ip}${extra}`;
    const now = Date.now();
    let b = _buckets.get(key);
    if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; _buckets.set(key, b); }
    b.n += 1;
    if (b.n > max) {
      const secs = Math.max(1, Math.ceil((b.reset - now) / 1000));
      res.set('Retry-After', String(secs));
      return res.status(429).json({ error: message, retryAfter: secs });
    }
    next();
  };
}

// Password guessing: slow enough to stop a script, loose enough for a person
// who genuinely cannot remember which address they signed up with.
const loginLimit  = rateLimit({ max: 10, windowMs: 15 * 60_000, keyOn: 'ip+body-email',
  message: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
// Anything a stranger on the internet can POST without signing in.
const publicLimit = rateLimit({ max: 30, windowMs: 60_000 });
// Endpoints that send email or create records on our side.
const contactLimit = rateLimit({ max: 6, windowMs: 10 * 60_000,
  message: 'That has been sent. Please wait a few minutes before sending another.' });

// ── DB ────────────────────────────────────────────────────────────────────────────
const sql = neon(process.env.DATABASE_URL);

// ── STRIPE ───────────────────────────────────────────────────────────────────────
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2023-10-16' });

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────────
app.use(cors());

// Raw body needed for Stripe webhook BEFORE json parser
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));

app.use(express.json());

// Every HTML entry point is a single file that changes on each deploy. Without
// an explicit Cache-Control, sendFile sets only ETag and Last-Modified, and
// browsers then apply heuristic freshness and serve the old page for hours
// without asking. That is why a deploy could look like it had not landed.
// no-cache still allows the ETag revalidation, so an unchanged file costs a 304.
function sendHtml(res, filePath, onErr) {
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(filePath, onErr);
}

// Serve share / room / hub / embed pages before static middleware
app.get('/share/:token', (req, res) => {
  const p = path.join(__dirname, 'public', 'share', 'index.html');
  // Never fall through to the SPA here — that would bounce the prospect to a login page.
  sendHtml(res, p, (err) => {
    if (err) {
      console.error('share page missing at', p, err.message);
      res.status(500).type('html').send(
        '<body style="font-family:system-ui;background:#06091A;color:#E8EDF8;padding:60px;text-align:center">' +
        '<h2>This demo link can\'t be opened</h2>' +
        '<p style="color:#6B7280">The share page is not deployed at public/share/index.html.</p></body>'
      );
    }
  });
});
app.get('/room/:token', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'room', 'index.html'));
});
app.get('/hub/:slug', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'hub', 'index.html'));
});
app.get('/embed/demo/:token', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'embed', 'demo.html'));
});
app.get('/embed/tour/:id', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'embed', 'tour.html'));
});

// ── INTERACTIVE DEMO TOUR ─────────────────────────────────────────────────────────────
app.get('/tour', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'demoflow-tour.html'));
});

// ========== MARKETING HOMEPAGE ==========
app.get('/', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'home', 'index.html'));
});

// Login + App shell
app.get('/login', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'login.html'));
});
// Printed on boot and served at /api/version, so "is the new build actually
// live?" is a question with an answer rather than a guess.
const BUILD_STAMP = '2026-12-05.13:45';
const BOOT_AT = new Date().toISOString();
app.get('/api/version', (req, res) => res.json({ build: BUILD_STAMP, startedAt: BOOT_AT }));

app.get('/app', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    // Pages must revalidate; fingerprint-free assets can still be cached briefly.
    if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache, must-revalidate');
  },
}));

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET || 'dev-secret-change-me');
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// ── HELPERS ───────────────────────────────────────────────────────────────────────────
function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// Returns { ok, error } rather than throwing, so callers can tell the user
// whether the email actually went out instead of failing silently.
// Viewer-supplied text goes into email HTML. A question containing a quote or
// an angle bracket used to break the markup around it.
function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function sendEmail({ to, subject, html }) {
  // A board with no creator row yields no rep address. Saying so beats
  // sending Resend a null recipient and logging its 422 as a real failure.
  if (!to) {
    console.warn('sendEmail: no recipient address, skipping:', subject);
    return { ok: false, error: 'No recipient address' };
  }
  if (!process.env.RESEND_API_KEY) {
    const error = 'RESEND_API_KEY is not set on the server, so no email was sent.';
    console.warn(error, to, subject);
    return { ok: false, error };
  }
  if (!process.env.FROM_EMAIL) {
    console.warn('FROM_EMAIL is not set — falling back to onboarding@resend.dev');
  }
  const from = `DemoFlow <${process.env.FROM_EMAIL || 'onboarding@resend.dev'}>`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const error = `Resend rejected the email (${res.status}): ${body.slice(0, 300)}`;
      console.error(error);
      return { ok: false, error };
    }
    return { ok: true };
  } catch (e) {
    const error = 'Could not reach Resend: ' + (e.message || String(e));
    console.error(error);
    return { ok: false, error };
  }
}

function boardEmailHtml({ recipientName, prospectOrg, shareUrl }) {
  const firstName = recipientName?.split(' ')[0] || 'there';
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#0a0a12;font-family:-apple-system,sans-serif;color:#f0f0ff">
<div style="max-width:520px;margin:0 auto;padding:40px 20px">
  <div style="text-align:center;margin-bottom:32px">
    <div style="display:inline-flex;align-items:center;gap:10px;background:#111118;border:1px solid #1c1c2e;border-radius:12px;padding:10px 18px">
      <span style="width:26px;height:26px;border-radius:6px;background:#6C63FF;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff">▶</span>
      <span style="font-weight:800;font-size:16px">DemoFlow</span>
    </div>
  </div>
  <div style="background:#111118;border:1px solid #1c1c2e;border-radius:18px;overflow:hidden">
    <div style="background:linear-gradient(135deg,#1a1a2e,#111118);padding:32px;text-align:center">
      <div style="font-size:28px;margin-bottom:12px">🎬</div>
      <div style="font-size:22px;font-weight:800;margin-bottom:8px">Your ${prospectOrg} Demo is Ready</div>
      <div style="color:#9ca3af;font-size:14px;line-height:1.6">Hi ${firstName}, your personalized demo experience is waiting.</div>
    </div>
    <div style="padding:24px 32px">
      <div style="background:#13131c;border:1px solid #1c1c2e;border-radius:12px;padding:16px 20px;margin-bottom:20px">
        <div style="font-size:11px;color:#6b7280;margin-bottom:8px;text-transform:uppercase;letter-spacing:.08em">What's inside</div>
        <div style="font-size:13px;color:#d1d5db;line-height:2">🎯 Videos personalized to your role<br>💬 AI assistant for live questions<br>📊 ROI calculator for your team<br>↗ Easy sharing with colleagues</div>
      </div>
      <a href="${shareUrl}" style="display:block;background:#6C63FF;color:#fff;text-decoration:none;text-align:center;padding:16px;border-radius:12px;font-weight:700;font-size:15px">Watch My Personalized Demo →</a>
      <div style="margin-top:12px;text-align:center;font-size:11px;color:#4b5563">Or: <a href="${shareUrl}" style="color:#6C63FF">${shareUrl}</a></div>
    </div>
  </div>
</div></body></html>`;
}

// ═══════════════════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/auth/signup', (req, res) => handleSignup(req, res));

app.post('/api/auth/login', loginLimit, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });

  try {
    const [user] = await sql`SELECT u.*, m.org_id, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = ${email.toLowerCase()} LIMIT 1`;
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

    // An account has to be approved before it can be used. Administrators are
    // always let through, so the review queue can never lock everybody out.
    await ensureAccountColumns().catch(() => {});
    const [org] = await sql`SELECT status, tier, name FROM organizations WHERE id = ${user.org_id}`.catch(() => []);
    const status = (org && org.status) || 'active';
    if (status !== 'active' && !isSuperAdmin(user.email)) {
      const message = status === 'pending'
        ? 'Your account is still being reviewed. We will email you the moment it is approved.'
        : status === 'declined'
          ? 'This account was not approved. Reply to the email we sent if you think that is wrong.'
          : 'This account is suspended. Get in touch and we will sort it out.';
      return res.status(403).json({ error: message, status });
    }

    const token = jwt.sign({ userId: user.id, orgId: user.org_id, email: user.email, role: user.role }, process.env.JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.json({ token, userId: user.id, orgId: user.org_id, email: user.email,
      fullName: user.full_name, role: user.role,
      tier: (org && org.tier) || 'full', isAdmin: isSuperAdmin(user.email),
      user: { id: user.id, email: user.email, full_name: user.full_name } });
  } catch (err) {
    console.error('login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/reset-password', contactLimit, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  res.json({ message: 'If that email exists, a reset link has been sent.' });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    await ensureProfileColumns().catch(() => {});
    const [user] = await sql`
      SELECT u.id, u.email, u.full_name, u.avatar_url, u.job_title, m.org_id, m.role
      FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = ${req.user.userId} LIMIT 1`
      .catch(async () => await sql`
        SELECT u.id, u.email, u.full_name, m.org_id, m.role
        FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = ${req.user.userId} LIMIT 1`);
    if (!user) return res.status(404).json({ error: 'User not found' });
    await ensureAccountColumns().catch(() => {});
    const [org] = await sql`SELECT * FROM organizations WHERE id = ${user.org_id}`;
    res.json({
      user: { ...user, isAdmin: isSuperAdmin(user.email) },
      org,
      tier: (org && org.tier) || 'full',
      status: (org && org.status) || 'active',
      isAdmin: isSuperAdmin(user.email),
      sandboxTabs: SANDBOX_TABS,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ORGANIZATION
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/org', requireAuth, async (req, res) => {
  try {
    const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.user.orgId}`;
    res.json(org);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load org' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// BOARDS
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/boards', requireAuth, async (req, res) => {
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    const boards = await sql`
      SELECT b.*, bs.views, bs.recipient_count, bs.last_activity_at,
             r.name as recipient_name, r.email as recipient_email
      FROM boards b
      LEFT JOIN board_summary bs ON bs.id = b.id
      LEFT JOIN LATERAL (SELECT name, email FROM recipients WHERE board_id = b.id LIMIT 1) r ON true
      WHERE b.org_id = ${req.user.orgId}
        -- Website visitors each get their own board. Listing them here would
        -- bury the real boards after a hundred visits, so they are counted on
        -- the published demo they came from instead.
        AND b.template_id IS NULL
      ORDER BY COALESCE(bs.last_activity_at, b.created_at) DESC`;

    // How many people have been through each published website demo.
    const visitorCounts = await sql`
      SELECT template_id::text AS tid, COUNT(*)::int AS n
      FROM boards WHERE org_id::text = ${String(req.user.orgId)} AND template_id IS NOT NULL
      GROUP BY template_id`.catch(() => []);
    const byTemplate = {};
    for (const r of visitorCounts) byTemplate[r.tid] = r.n;
    for (const b of boards) b.website_visitors = byTemplate[String(b.id)] || 0;

    // Attach each board's best engagement score + stakeholder count.
    await ensureViewerTables().catch(() => {});
    const ids = boards.map(b => String(b.id));
    if (ids.length) {
      const watch = await sql`
        SELECT board_id, viewer_id, video_id, MAX(seconds) AS seconds
        FROM watch_events WHERE board_id = ANY(${ids})
        GROUP BY board_id, viewer_id, video_id`.catch(() => []);
      const durations = await sql`
        SELECT bv.board_id, SUM(v.duration)::int AS total FROM videos v
        JOIN board_videos bv ON bv.video_id::text = v.id::text
        WHERE bv.board_id::text = ANY(${ids}) GROUP BY bv.board_id`.catch(() => []);
      const viewers = await sql`
        SELECT board_id, COUNT(*)::int AS n FROM board_viewers
        WHERE board_id = ANY(${ids}) GROUP BY board_id`.catch(() => []);
      // board_summary is a legacy table that may hold nothing for these boards,
      // so count the opens we logged ourselves and use whichever is higher.
      const opens = await sql`
        SELECT board_id::text AS board_id, COUNT(*)::int AS n,
               MAX(created_at) AS last_at
        FROM board_view_log WHERE board_id::text = ANY(${ids})
        GROUP BY board_id`.catch(() => []);
      const tourStats = await boardTourStats(ids).catch(() => ({}));
      boards.forEach(b => {
        const bid = String(b.id);
        const avail = (durations.find(d => String(d.board_id) === bid) || {}).total || 0;
        const mine = watch.filter(w => w.board_id === bid);
        const byViewer = {};
        mine.forEach(w => {
          byViewer[w.viewer_id] = (byViewer[w.viewer_id] || 0) + (Number(w.seconds) || 0);
        });
        const scores = Object.values(byViewer).map(secs => engagementScore(secs, avail));
        b.engagement = scores.length ? Math.max(...scores) : 0;
        b.engagement_band = engagementBand(b.engagement);
        b.stakeholders = (viewers.find(v => v.board_id === bid) || {}).n || 0;
        // Whichever source knows about more opens wins; the summary table is
        // often empty for boards this app created.
        const logged = (opens.find(o => o.board_id === bid) || {}).n || 0;
        b.views = Math.max(Number(b.views) || 0, logged, b.stakeholders);
        // A tour explored end to end is engagement, even with no video watched.
        const tourPct = (tourStats[bid] || {}).pct || 0;
        if (tourPct > b.engagement) {
          b.engagement = tourPct;
          b.engagement_band = engagementBand(tourPct);
        }
        b.tour = tourStats[bid] || null;
        if (!b.last_activity_at) {
          b.last_activity_at = (opens.find(o => o.board_id === bid) || {}).last_at || null;
        }
      });
    }
    res.json(boards);
  } catch (err) {
    console.error('boards error:', err);
    res.status(500).json({ error: 'Failed to load boards' });
  }
});

// ── AI: suggest a personalised intro message ─────────────────────────────────
// Uses Anthropic when ANTHROPIC_API_KEY is set; otherwise composes the message
// locally so the button works with no extra setup.
function composeIntro({ prospectOrg, recipientName, recipientRole, demoTitle }) {
  const who = (recipientName || '').trim().split(/\s+/)[0] || 'there';
  const org = (prospectOrg || 'your team').trim();
  const role = (recipientRole || '').trim().toLowerCase();
  const focusByRole = [
    [/(cfo|financ|account|controller)/, 'what it does to cost and reporting time'],
    [/(cto|cio|engineer|developer|technical|it|security)/, 'how it fits your stack and what the security review needs'],
    [/(ceo|cco|cmo|cpo|cxo|founder|president|owner|coo|chief|vp|head of)/, 'the before-and-after on your current process'],
    [/(sales|revenue|cro|account exec)/, 'the pipeline and follow-up side'],
    [/(ops|operation|claims|manager|director)/, 'the day-to-day workflow your team runs today'],
    [/(legal|counsel|attorney|paralegal)/, 'the case and document side'],
  ];
  const hit = focusByRole.find(([re]) => re.test(role));
  const focus = hit ? hit[1] : 'the parts that map to how ' + org + ' works today';
  const title = (demoTitle || '').trim();
  const titleLine = title ? `I\u2019ve put together "${title}" for you` : `I\u2019ve put together a short walkthrough for you`;
  return [
    `Hi ${who},`,
    '',
    `${titleLine} \u2014 it\u2019s built around ${org} rather than a generic product tour, so it leads with ${focus}.`,
    '',
    `Each clip is short and you can skip anything that isn\u2019t relevant. If something raises a question, leave it on the video and I\u2019ll answer it there before we speak.`,
    '',
    `Worth a look before our call so we can spend that time on your specifics.`,
  ].join('\n');
}

app.post('/api/ai/suggest-intro', requireAuth, async (req, res) => {
  const { prospectOrg, recipientName, recipientRole, demoTitle } = req.body || {};
  if (!prospectOrg) return res.status(400).json({ error: 'prospectOrg required' });
  const fallback = composeIntro({ prospectOrg, recipientName, recipientRole, demoTitle });

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.json({ suggestion: fallback, source: 'template' });
  }
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
        max_tokens: 400,
        messages: [{
          role: 'user',
          content: `Write a short intro message from a salesperson sending a personalised video demo.

Recipient: ${recipientName || 'unknown'}
Their role: ${recipientRole || 'unknown'}
Their company: ${prospectOrg}
Demo title: ${demoTitle || 'personalised demo'}

Rules:
- 4 sentences maximum, warm and plain-spoken, no hype or jargon.
- Make no claims about customers, results, logos or statistics. Nothing invented.
- Say what is in the demo and why it is relevant to this role.
- Output only the message body. No subject line, no sign-off, no preamble.`,
        }],
      }),
    });
    if (!r.ok) {
      console.error('Anthropic error', r.status, await r.text().catch(() => ''));
      return res.json({ suggestion: fallback, source: 'template' });
    }
    const d = await r.json();
    const text = (d.content || []).map(b => b.text || '').join('').trim();
    res.json({ suggestion: text || fallback, source: text ? 'ai' : 'template' });
  } catch (err) {
    console.error('suggest-intro error:', err);
    res.json({ suggestion: fallback, source: 'template' });
  }
});

// Ensure the board tables have what the inserts below need.

// Schema migrations are idempotent, but they were re-running on every call —
// and the leadership and pipeline views call them once per deal. Twenty-five
// deals meant roughly a thousand round trips before any real work began. They
// now run once per process; a deploy restarts the process, so a new column
// still lands on the next boot.
const _migrations = {};
function runOnce(key, fn) {
  if (!_migrations[key]) {
    _migrations[key] = fn().catch(err => { delete _migrations[key]; throw err; });
  }
  return _migrations[key];
}

async function ensureBoardTables() {
  return runOnce('ensureBoardTables', async () => {
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS share_token TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS personalized_intro TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS first_view_notified TIMESTAMPTZ`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS no_view_notified TIMESTAMPTZ`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS booking_url TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS tour_id UUID`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS prospect_logo_url TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS intro_video_url TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS resources JSONB DEFAULT '[]'::jsonb`.catch(() => {});
  // A board is private by default. Putting one on a public website is an
  // explicit choice, so the embed route serves only boards flagged here.
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS public_embed BOOLEAN DEFAULT FALSE`.catch(() => {});
  // Where a view came from, so a website view is distinguishable from a view
  // of a demo link sent to a named prospect.
  await sql`ALTER TABLE watch_events ADD COLUMN IF NOT EXISTS source TEXT`.catch(() => {});
  await sql`ALTER TABLE board_viewers ADD COLUMN IF NOT EXISTS company TEXT`.catch(() => {});
  // A website visitor gets their own board, cut from the published one. This
  // records which published demo it came from, so the copies can be grouped
  // and kept out of the main board list.
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS template_id UUID`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS boards_template_idx ON boards (template_id)`.catch(() => {});
  // board_videos is stored as TEXT on both id columns on purpose. The videos and
  // boards tables predate this file and their id columns are not guaranteed to be
  // UUID — a UUID link table silently rejects every insert when they aren't.
  // TEXT + an explicit ::text cast on each join works for either schema.
  await sql`CREATE TABLE IF NOT EXISTS board_videos (
    board_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    sort_order INT DEFAULT 0
  )`.catch(() => {});
  await sql`ALTER TABLE board_videos ADD COLUMN IF NOT EXISTS sort_order INT DEFAULT 0`.catch(() => {});
  // Convert a pre-existing UUID table. Lossless, and a no-op once already TEXT.
  await sql`ALTER TABLE board_videos ALTER COLUMN board_id TYPE TEXT USING board_id::text`.catch(() => {});
  await sql`ALTER TABLE board_videos ALTER COLUMN video_id TYPE TEXT USING video_id::text`.catch(() => {});
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS board_videos_board_video_uniq
            ON board_videos (board_id, video_id)`.catch(() => {});
  await sql`ALTER TABLE recipients ADD COLUMN IF NOT EXISTS ratings JSONB DEFAULT '{}'::jsonb`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS recipients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id UUID NOT NULL,
    name TEXT, email TEXT, role TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`ALTER TABLE recipients ADD COLUMN IF NOT EXISTS ratings JSONB DEFAULT '{}'::jsonb`.catch(() => {});
  // Backfill any board left without a share token by an earlier version.
  await sql`UPDATE boards SET share_token = encode(gen_random_bytes(12),'hex')
            WHERE share_token IS NULL OR share_token = ''`.catch(() => {});
  });
}

app.post('/api/boards', requireAuth, async (req, res) => {
  const { title, prospectOrg, prospectColor, videoIds, demoPackage, recipientName, recipientEmail, recipientRole, personalizedIntro, resources, introVideoUrl, expiresAt, prospectLogoUrl, tourId, publicEmbed } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });

  const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.user.orgId}`;
  if (org && org.plan === 'inactive') return res.status(403).json({ error: 'Subscription required. Please upgrade.' });

  try {
    await ensureBoardTables();
    // A tour id arrives from the client, so confirm it is this org's tour
    // before storing it. Otherwise a board could point at another company's
    // tour, and the share page renders whatever tour_id it finds.
    let safeTourId = null;
    if (tourId) {
      const [t] = await sql`
        SELECT id FROM tours
        WHERE id::text = ${String(tourId)} AND org_id::text = ${String(req.user.orgId)}`.catch(() => []);
      if (!t) return res.status(400).json({ error: 'That tour was not found in your library' });
      safeTourId = String(tourId);
    }
    const boardId = uuidv4();
    const resourcesJson = JSON.stringify(resources || []);
    const { prospectLogoUrl } = req.body;
    // Generate the share token here rather than relying on a column default —
    // without it every share link becomes /share/null.
    const shareToken = crypto.randomBytes(12).toString('hex');
    const [board] = await sql`
      INSERT INTO boards (id, org_id, created_by, title, demo_package, prospect_org, prospect_color, prospect_logo_url, resources, intro_video_url, expires_at, share_token, personalized_intro, tour_id)
      VALUES (${boardId}, ${req.user.orgId}, ${req.user.userId}, ${title}, ${demoPackage || ''}, ${prospectOrg}, ${prospectColor || '#6C63FF'}, ${prospectLogoUrl || null}, ${resourcesJson}::jsonb, ${introVideoUrl || null}, ${expiresAt || null}, ${shareToken}, ${personalizedIntro || null}, ${safeTourId})
      RETURNING *
    `;
    if (!board.share_token) board.share_token = shareToken;

    // Link the selected videos. Failures used to be swallowed, which produced
    // boards with no videos and no explanation.
    let linked = 0;
    const linkErrors = [];
    if (videoIds && videoIds.length > 0) {
      for (let i = 0; i < videoIds.length; i++) {
        const e = await linkBoardVideo(boardId, videoIds[i], i);
        if (e) linkErrors.push(e); else linked++;
      }
      if (linked === 0 && videoIds.length > 0) {
        console.error('create board: no videos linked.', linkErrors[0]);
        return res.status(500).json({ error: 'Board saved but no videos could be attached: ' + (linkErrors[0] || 'unknown') });
      }
    }

    let recipient = null;
    let emailResult = null;
    // A website demo is published at creation: there is no recipient to email,
    // and the point of making it is the embed code.
    if (publicEmbed === true) {
      await sql`UPDATE boards SET public_embed = TRUE
                WHERE id::text = ${String(boardId)} AND org_id::text = ${String(req.user.orgId)}`
        .catch(e => console.error('publish on create failed:', e.message));
      board.public_embed = true;
    }

    if (recipientEmail) {
      const [rec] = await sql`
        INSERT INTO recipients (board_id, name, email, role)
        VALUES (${boardId}, ${recipientName || ''}, ${recipientEmail}, ${recipientRole || ''})
        RETURNING *
      `;
      recipient = rec;

      const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
      // Awaited so the rep is told when the email didn't go out.
      emailResult = await sendEmail({
        to: recipientEmail,
        subject: `Your ${prospectOrg} personalized demo is ready`,
        html: boardEmailHtml({ recipientName: recipientName || 'there', prospectOrg, shareUrl }),
      });
    }

    await seedPartnerPlan(boardId).catch(e => console.error('plan seed failed:', e.message));

    res.json({
      board, recipient,
      emailSent: emailResult ? emailResult.ok : false,
      emailError: emailResult && !emailResult.ok ? emailResult.error : null,
      videosLinked: linked,
    });
  } catch (err) {
    console.error('create board error:', err);
    res.status(500).json({ error: 'Failed to create board' });
  }
});

// ── RESEND follow-up email to prospect ───────────────────────────────────────
// Attach one video to a board. Falls back to a bare insert when the table is an
// older one without sort_order, and reports the real reason when both fail.
async function linkBoardVideo(boardId, videoId, order) {
  const b = String(boardId), v = String(videoId);
  try {
    await sql`INSERT INTO board_videos (board_id, video_id, sort_order)
              VALUES (${b}, ${v}, ${order})`;
    return null;
  } catch (e1) {
    try {
      // Older table with no sort_order column.
      await sql`INSERT INTO board_videos (board_id, video_id) VALUES (${b}, ${v})`;
      return null;
    } catch (e2) {
      return `${e2.message || String(e2)} (first attempt: ${e1.message || String(e1)})`;
    }
  }
}

// ── GET one board (detail modal + edit prefill) ──────────────────────────────
// This route was missing entirely: the detail modal fetched it, got the SPA's
// HTML from the catch-all, and res.json() threw — so the modal span forever.

// A watch_events row stores which 5% slices of a video were played as a
// 20-character bitmap. One viewer may have several sessions, so their slices
// are OR-ed together: watching 0-30% once and 80-90% later means both.
const HEAT_SLICES = 20;
function mergeSegments(segList) {
  const out = new Array(HEAT_SLICES).fill(0);
  if (!segList) return out;
  for (const part of String(segList).split(',')) {
    if (!/^[01]{20}$/.test(part)) continue;
    for (let i = 0; i < HEAT_SLICES; i++) if (part[i] === '1') out[i] = 1;
  }
  return out;
}

// Older rows predate segment tracking. Filled-to-furthest is the only thing
// their data supports, and it is flagged so the UI can say so rather than
// implying a precision that is not there.
function approxSegments(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  return Array.from({ length: HEAT_SLICES }, (_, i) => (p >= (i + 1) * (100 / HEAT_SLICES) ? 1 : 0));
}

// ── Watch aggregates for the board modal ────────────────────────────────────
// These used to be hardcoded empty arrays, so the engagement bars rendered
// but never filled. watch_events holds the raw rows; this turns them into the
// three shapes the modal reads.
async function boardWatchStats(boardId) {
  const bid = String(boardId);
  const empty = { perVideo: {}, perRecipient: {}, timeline: [] };
  try {
    await ensureViewerTables();

    // One row per viewer per video: how far they got, and how many separate
    // plays. NULL viewer_id groups together as a single anonymous viewer,
    // which is the honest reading of an unidentified watcher.
    const perVideoRows = await sql`
      WITH per_viewer AS (
        SELECT video_id, viewer_id,
               MAX(pct)::int AS max_pct,
               MAX(seconds)::int AS max_secs,
               COUNT(DISTINCT COALESCE(session_key, id::text))::int AS plays
        FROM watch_events
        WHERE board_id = ${bid}
        GROUP BY video_id, viewer_id
      )
      SELECT video_id,
             COUNT(*)::int AS watched,
             COALESCE(ROUND(AVG(max_pct)), 0)::int AS avg_pct,
             COALESCE(SUM(max_secs), 0)::int AS total_secs,
             COUNT(*) FILTER (WHERE plays > 1)::int AS rewatched
      FROM per_viewer
      GROUP BY video_id`.catch(e => {
        console.error('perVideo watch stats failed:', e.message);
        return [];
      });

    const perVideo = {};
    for (const r of perVideoRows) {
      perVideo[String(r.video_id)] = {
        watched: r.watched || 0,
        avg: r.avg_pct || 0,
        rewatched: r.rewatched || 0,
        seconds: r.total_secs || 0,
      };
    }

    // Recipients are the people the rep added; viewers are whoever actually
    // opened the link. Email is the only thing that joins them.
    const perRecipientRows = await sql`
      SELECT r.id::text AS recipient_id,
             w.video_id::text AS video_id,
             MAX(w.pct)::int AS max_pct,
             MAX(w.seconds)::int AS max_secs
      FROM recipients r
      JOIN board_viewers bv
        ON LOWER(COALESCE(bv.email, '')) = LOWER(COALESCE(r.email, ''))
       AND bv.board_id::text = ${bid}
       AND COALESCE(r.email, '') <> ''
      JOIN watch_events w ON w.viewer_id = bv.id AND w.board_id = ${bid}
      WHERE r.board_id::text = ${bid}
      GROUP BY r.id, w.video_id`.catch(e => {
        console.error('perRecipient watch stats failed:', e.message);
        return [];
      });

    const perRecipient = {};
    for (const r of perRecipientRows) {
      (perRecipient[r.recipient_id] = perRecipient[r.recipient_id] || [])
        .push({ videoId: r.video_id, maxPct: r.max_pct || 0, seconds: r.max_secs || 0 });
    }

    // A real timeline: who watched what, when, and how far.
    const timelineRows = await sql`
      SELECT w.created_at, w.pct, w.seconds, w.video_id::text AS video_id,
             v.title AS video_title,
             bv.name AS viewer_name, bv.email AS viewer_email
      FROM watch_events w
      LEFT JOIN board_viewers bv ON bv.id = w.viewer_id
      LEFT JOIN videos v ON v.id::text = w.video_id::text
      WHERE w.board_id = ${bid}
      ORDER BY w.created_at DESC
      LIMIT 60`.catch(e => {
        console.error('watch timeline failed:', e.message);
        return [];
      });

    const timeline = timelineRows.map(r => ({
      type: 'play',
      recipientName: r.viewer_name || r.viewer_email || 'Anonymous viewer',
      videoTitle: r.video_title || 'Demo',
      pct: r.pct || 0,
      seconds: r.seconds || 0,
      time: r.created_at,
    }));

    return { perVideo, perRecipient, timeline };
  } catch (err) {
    console.error('boardWatchStats error:', err);
    return empty;
  }
}

app.get('/api/boards/:id', requireAuth, async (req, res) => {
  try {
    await ensureBoardTables();
    const [board] = await sql`
      SELECT * FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const recipients = await sql`
      SELECT * FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC`.catch(() => []);
    const videos = await sql`
      SELECT v.* FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(board.id)}`
      .catch((e) => { console.error('board detail: video lookup failed:', e.message); return []; });
    const viewLog = await sql`
      SELECT viewer_ip, created_at FROM board_view_log
      WHERE board_id = ${board.id} ORDER BY created_at DESC LIMIT 100`.catch(() => []);

    // Real watch aggregates. These were hardcoded empty, which is why the
    // engagement bars rendered but never filled.
    const watch = await boardWatchStats(board.id);
    const tourStats = await boardTourStats([String(board.id)]).catch(() => ({}));
    let tourInfo = null;
    if (board.tour_id) {
      const [t] = await sql`SELECT id, title FROM tours WHERE id = ${board.tour_id}`.catch(() => []);
      const [cnt] = await sql`
        SELECT COUNT(*)::int AS n FROM tour_steps WHERE tour_id = ${board.tour_id}`.catch(() => [{ n: 0 }]);
      tourInfo = {
        id: board.tour_id, title: (t && t.title) || 'Product tour',
        totalSteps: (cnt && cnt.n) || 0,
        ...(tourStats[String(board.id)] || { sessions: 0, completed: 0, stepsSeen: 0, pct: 0 }),
      };
    }

    // A viewer who opened the link but watched nothing still counts as a
    // view, so the page-open log is folded in after the watch rows.
    const openEvents = viewLog.map(v => ({
      type: 'open', recipientName: 'Viewer', videoTitle: board.title || 'Demo',
      pct: 0, time: v.created_at,
    }));
    const timeline = watch.timeline.concat(openEvents)
      .sort((a, b) => new Date(b.time) - new Date(a.time))
      .slice(0, 60);

    res.json({
      board,
      tour: tourInfo,
      recipients: recipients.map(r => ({
        ...r,
        ratings: r.ratings || {},
        videoStats: watch.perRecipient[String(r.id)] || [],
      })),
      videos: videos.map(v => {
        const st = watch.perVideo[String(v.id)] || { watched: 0, avg: 0, rewatched: 0, seconds: 0 };
        return { ...v, watched: st.watched, avg: st.avg, rewatched: st.rewatched, watchSeconds: st.seconds };
      }),
      events: timeline,
      timeline,
    });
  } catch (err) {
    console.error('GET /api/boards/:id error:', err);
    res.status(500).json({ error: 'Failed to load board: ' + (err.message || String(err)) });
  }
});

// ── DIAGNOSTIC: what does the database actually look like? ───────────────────
// Diagnose a board whose videos are not showing. The previous version took any
// board id with no ownership check and also returned the database schema and
// global row counts to any signed-in user; both are gone, and it now answers
// only for a board belonging to the caller's organization.
app.get('/api/debug/board-videos/:id', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const out = { boardId: req.params.id };
    out.rows_for_this_board = await sql`
      SELECT board_id, video_id, sort_order FROM board_videos
      WHERE board_id::text = ${String(req.params.id)}`.catch(() => []);
    out.videos_in_your_library = (await sql`
      SELECT COUNT(*)::int AS c FROM videos WHERE org_id::text = ${String(req.user.orgId)}`
      .catch(() => [{ c: 0 }]))[0].c;
    out.joined_videos = await sql`
      SELECT v.id, v.title FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(req.params.id)}
        AND v.org_id::text = ${String(req.user.orgId)}
      ORDER BY bv.sort_order`.catch(() => []);
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: 'Diagnostic failed' });
  }
});

// ── EDIT an existing board ───────────────────────────────────────────────────
app.patch('/api/boards/:id', requireAuth, async (req, res) => {
  const { title, prospectOrg, prospectColor, personalizedIntro, expiresAt,
          videoIds, resources, introVideoUrl, prospectLogoUrl, bookingUrl, tourId } = req.body || {};
  try {
    await ensureBoardTables();
    const [existing] = await sql`
      SELECT * FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!existing) return res.status(404).json({ error: 'Board not found' });

    // Only overwrite what was actually sent; undefined leaves the value alone.
    const pick = (next, cur) => (next === undefined ? cur : next);
    // jsonb comes back from the driver already parsed, so re-serialise either way.
    const resourcesJson = JSON.stringify(
      resources === undefined ? (existing.resources || []) : (resources || [])
    );
    // Same ownership check as create: a tour id from the client is not trusted.
    let nextTourId = existing.tour_id;
    if (tourId !== undefined) {
      if (!tourId) nextTourId = null;
      else {
        const [t] = await sql`
          SELECT id FROM tours
          WHERE id::text = ${String(tourId)} AND org_id::text = ${String(req.user.orgId)}`.catch(() => []);
        if (!t) return res.status(400).json({ error: 'That tour was not found in your library' });
        nextTourId = String(tourId);
      }
    }
    const [board] = await sql`
      UPDATE boards SET
        title              = ${pick(title, existing.title)},
        prospect_org       = ${pick(prospectOrg, existing.prospect_org)},
        prospect_color     = ${pick(prospectColor, existing.prospect_color)},
        personalized_intro = ${pick(personalizedIntro, existing.personalized_intro)},
        intro_video_url    = ${pick(introVideoUrl, existing.intro_video_url)},
        prospect_logo_url  = ${pick(prospectLogoUrl, existing.prospect_logo_url)},
        booking_url        = ${pick(bookingUrl, existing.booking_url)},
        tour_id            = ${nextTourId},
        expires_at         = ${expiresAt === undefined ? existing.expires_at : (expiresAt || null)},
        resources          = ${resourcesJson}::jsonb
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *`;

    // Replace the video set only when the caller sent one.
    let linked = null;
    if (Array.isArray(videoIds)) {
      await sql`DELETE FROM board_videos WHERE board_id::text = ${String(req.params.id)}`;
      linked = 0;
      const linkErrors = [];
      for (let i = 0; i < videoIds.length; i++) {
        const e = await linkBoardVideo(req.params.id, videoIds[i], i);
        if (e) linkErrors.push(e); else linked++;
      }
      if (videoIds.length > 0 && linked === 0) {
        console.error('PATCH board: no videos linked.', linkErrors[0]);
        return res.status(500).json({
          error: 'Board updated but videos could not be attached — ' + (linkErrors[0] || 'unknown reason'),
        });
      }
    }
    res.json({ board, videosLinked: linked });
  } catch (err) {
    console.error('PATCH /api/boards/:id error:', err);
    res.status(500).json({ error: 'Failed to update board: ' + (err.message || String(err)) });
  }
});

app.post('/api/boards/:id/resend', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`
      SELECT b.*, u.full_name as rep_name
      FROM boards b
      LEFT JOIN users u ON u.id::text = b.created_by::text
      WHERE b.id = ${req.params.id} AND b.org_id = ${req.user.orgId}
    `;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const [recipient] = await sql`
      SELECT * FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1
    `.catch(() => [null]);

    if (!recipient?.email) return res.status(400).json({ error: 'No recipient email on file' });

    const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;

    await sendEmail({
      to: recipient.email,
      subject: `Quick follow-up: your demo from ${board.rep_name || 'your rep'}`,
      html: `<div style="font-family:sans-serif;padding:32px 24px;background:#0a0a12;color:#f0f0ff;max-width:520px;margin:0 auto;border-radius:16px">
        <h2 style="margin:0 0 12px;font-size:18px">Just checking in 👋</h2>
        <p style="color:#9ca3af;font-size:14px;margin:0 0 24px">
          Wanted to make sure you had a chance to look at the demo I sent over. It's still live whenever you're ready.
        </p>
        <a href="${shareUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px 20px;border-radius:10px;font-weight:700;font-size:14px;margin-bottom:24px">
          View Your Demo →
        </a>
        <p style="color:#4b5563;font-size:12px;margin:0">Questions? Just reply to this email — happy to help.</p>
      </div>`
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('resend error:', err);
    res.status(500).json({ error: 'Failed to send email' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ROOMS (stub — prevents 404 crashing the dashboard)
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/rooms', requireAuth, async (req, res) => {
  try {
    // There is no rooms table and never has been; the Deal Rooms screen is not
    // reachable from the sidebar. Returning the empty list directly avoids a
    // failed query on every dashboard load.
    res.json([]);
  } catch (err) {
    res.json([]);
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// VIDEOS
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/videos', requireAuth, async (req, res) => {
  try {
    const videos = await sql`
      SELECT * FROM videos WHERE org_id = ${req.user.orgId} ORDER BY created_at DESC
    `;
    res.json(videos);
  } catch (err) {
    console.error('GET /api/videos error:', err);
    res.status(500).json({ error: 'Failed to load videos' });
  }
});

// Generate Cloudinary upload signature
app.post('/api/videos/sign', requireAuth, (req, res) => {
  const timestamp = Math.round(Date.now() / 1000);
  const folder = `demoflow/${req.user.orgId}`;
  const toSign = `folder=${folder}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`;
  const signature = crypto.createHash('sha256').update(toSign).digest('hex');
  res.json({
    signature,
    timestamp,
    folder,
    apiKey: process.env.CLOUDINARY_API_KEY,
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
  });
});

// Save video metadata after Cloudinary upload
// Make sure the videos table has every column the insert below needs.
// The table predates this file, so older deployments may be missing columns.
async function ensureVideosTable() {
  return runOnce('ensureVideosTable', async () => {
  await sql`CREATE TABLE IF NOT EXISTS videos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID,
    title TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS org_id UUID`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS title TEXT`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS cloudinary_id TEXT`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS url TEXT`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS thumbnail_url TEXT`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS duration INT DEFAULT 0`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS size BIGINT DEFAULT 0`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS created_by UUID`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS tag TEXT DEFAULT 'other'`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS important BOOLEAN DEFAULT false`.catch(() => {});
  // Folders for the video library. org_id is TEXT-compared everywhere below so
  // this works whether organizations.id is a uuid or a slug.
  await sql`CREATE TABLE IF NOT EXISTS video_folders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS video_folders_org_idx ON video_folders (org_id)`.catch(() => {});
  // Two folders of the same name in one org is a filing mistake, not a feature.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS video_folders_org_name_uniq
            ON video_folders (org_id, lower(name))`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS folder_id UUID`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS videos_folder_idx ON videos (folder_id)`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS chapters TEXT DEFAULT '[]'`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS avg_watch_seconds INT DEFAULT 0`.catch(() => {});
  });
}

app.post('/api/videos', requireAuth, async (req, res) => {
  const { title, cloudinaryId, url, thumbnailUrl, duration, size } = req.body;
  if (!title || !url) return res.status(400).json({ error: 'title and url required' });
  try {
    await ensureVideosTable();
    const [video] = await sql`
      INSERT INTO videos (org_id, title, cloudinary_id, url, thumbnail_url, duration, size, created_by, created_at)
      VALUES (${req.user.orgId}, ${title}, ${cloudinaryId || null}, ${url}, ${thumbnailUrl || null},
              ${duration || 0}, ${size || 0}, ${req.user.userId}, NOW())
      RETURNING *
    `;
    if (!video || !video.id) {
      console.error('POST /api/videos: insert returned no row');
      return res.status(500).json({ error: 'Database did not return the saved video' });
    }
    res.json(video);
  } catch (err) {
    console.error('POST /api/videos error:', err);
    // Surface the real reason so the cause is visible in the UI, not just the logs.
    res.status(500).json({ error: 'Failed to save video: ' + (err.message || String(err)) });
  }
});

// Update video tag/folder
app.patch('/api/videos/:id/chapters', requireAuth, async (req, res) => {
  const { chapters } = req.body;
  try {
    await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS chapters TEXT DEFAULT '[]'`.catch(()=>{});
    const [video] = await sql`
      UPDATE videos SET chapters = ${JSON.stringify(chapters || [])}
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *
    `;
    res.json(video || { ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to update chapters' });
  }
});

app.patch('/api/videos/:id/tag', requireAuth, async (req, res) => {
  const { tag, important } = req.body;
  try {
    await ensureVideosTable();
    // `important` arrived in the body all along and was dropped on the floor,
    // so the Key star flipped in the UI and reverted on the next load. It
    // decides whether the viewer is offered Request Pricing, so it matters.
    const [video] = await sql`
      UPDATE videos SET
        tag = COALESCE(${tag === undefined ? null : String(tag)}, tag),
        important = COALESCE(${important === undefined ? null : !!important}, important)
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}
      RETURNING *
    `;
    if (!video) return res.status(404).json({ error: 'Video not found' });
    res.json(video);
  } catch (err) {
    console.error('video tag update failed:', err);
    res.status(500).json({ error: 'Failed to update video' });
  }
});

// ── Video folders ───────────────────────────────────────────────────────────
app.get('/api/folders', requireAuth, async (req, res) => {
  try {
    await ensureVideosTable();
    const rows = await sql`
      SELECT f.id, f.name, f.sort_order, f.created_at,
             COUNT(v.id)::int AS video_count
      FROM video_folders f
      LEFT JOIN videos v ON v.folder_id::text = f.id::text
      WHERE f.org_id::text = ${String(req.user.orgId)}
      GROUP BY f.id, f.name, f.sort_order, f.created_at
      ORDER BY f.sort_order ASC, lower(f.name) ASC`;
    res.json(rows);
  } catch (err) {
    console.error('folders read failed:', err);
    res.json([]);
  }
});

app.post('/api/folders', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'A folder needs a name' });
  try {
    await ensureVideosTable();
    const [folder] = await sql`
      INSERT INTO video_folders (org_id, name)
      VALUES (${String(req.user.orgId)}, ${name})
      RETURNING id, name, sort_order, created_at, 0 AS video_count`;
    res.json(folder);
  } catch (err) {
    if (String(err.message || '').includes('video_folders_org_name_uniq')) {
      return res.status(409).json({ error: 'You already have a folder with that name' });
    }
    console.error('folder create failed:', err);
    res.status(500).json({ error: 'Could not create that folder' });
  }
});

app.patch('/api/folders/:id', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'A folder needs a name' });
  try {
    const [folder] = await sql`
      UPDATE video_folders SET name = ${name}
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}
      RETURNING id, name, sort_order, created_at`;
    if (!folder) return res.status(404).json({ error: 'Folder not found' });
    res.json(folder);
  } catch (err) {
    if (String(err.message || '').includes('video_folders_org_name_uniq')) {
      return res.status(409).json({ error: 'You already have a folder with that name' });
    }
    res.status(500).json({ error: 'Could not rename that folder' });
  }
});

// Deleting a folder files its videos back to Unfiled. Nobody expects deleting
// a folder to delete the videos inside it.
app.delete('/api/folders/:id', requireAuth, async (req, res) => {
  try {
    const [folder] = await sql`
      SELECT id FROM video_folders
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}`;
    if (!folder) return res.status(404).json({ error: 'Folder not found' });
    await sql`UPDATE videos SET folder_id = NULL
              WHERE folder_id::text = ${String(req.params.id)}
                AND org_id::text = ${String(req.user.orgId)}`.catch(() => {});
    await sql`DELETE FROM video_folders
              WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('folder delete failed:', err);
    res.status(500).json({ error: 'Could not delete that folder' });
  }
});

// Move a video into a folder, or out of all of them with folderId = null.
app.patch('/api/videos/:id/folder', requireAuth, async (req, res) => {
  const folderId = req.body?.folderId ? String(req.body.folderId) : null;
  try {
    await ensureVideosTable();
    if (folderId) {
      const [folder] = await sql`
        SELECT id FROM video_folders
        WHERE id::text = ${folderId} AND org_id::text = ${String(req.user.orgId)}`;
      if (!folder) return res.status(404).json({ error: 'Folder not found' });
    }
    const [video] = await sql`
      UPDATE videos SET folder_id = ${folderId}
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}
      RETURNING *`;
    if (!video) return res.status(404).json({ error: 'Video not found' });
    res.json(video);
  } catch (err) {
    console.error('video move failed:', err);
    res.status(500).json({ error: 'Could not move that video' });
  }
});

// Delete video
app.delete('/api/videos/:id', requireAuth, async (req, res) => {
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    await sql`DELETE FROM videos WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete video' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SHARE — public board viewer
// ═══════════════════════════════════════════════════════════════════════════════

// Every /api/share/:token route belongs to one prospect's board. A published
// website demo is a template whose token is printed in the iframe on a public
// page, so it must not reach any of them: visitors act on the private board cut
// for them at the gate, never on the template. Registered before the routes
// below so it guards all of them rather than each needing its own check.
const _templateTokens = new Map();   // token -> {isTemplate, at}
app.use('/api/share/:token', async (req, res, next) => {
  const token = req.params.token;
  if (!token) return next();
  const hit = _templateTokens.get(token);
  const now = Date.now();
  if (hit && now - hit.at < 60_000) {
    return hit.isTemplate ? res.status(404).json({ error: 'Demo not found' }) : next();
  }
  try {
    const [b] = await sql`SELECT public_embed FROM boards WHERE share_token = ${token}`;
    const isTemplate = !!(b && b.public_embed === true);
    _templateTokens.set(token, { isTemplate, at: now });
    if (_templateTokens.size > 5000) _templateTokens.clear();
    if (isTemplate) return res.status(404).json({ error: 'Demo not found' });
  } catch (err) {
    // A lookup failure must not take the demo down for a real prospect.
    console.error('share token guard failed:', err.message);
  }
  next();
});

app.get('/api/share/:token', async (req, res) => {
  try {
    // The share page is often the first thing hit after a deploy, so run the
    // schema migration here too — otherwise board_videos is never converted.
    await ensureBoardTables().catch(() => {});
    // LEFT JOIN, and type-agnostic: an inner join here meant a board whose
    // organization row was missing returned "Demo not found" and the share
    // link was simply dead. The org name is decoration; the demo is not.
    const [board] = await sql`
      SELECT b.*, o.name as org_name
      FROM boards b
      LEFT JOIN organizations o ON o.id::text = b.org_id::text
      WHERE b.share_token = ${req.params.token}
    `;

    if (!board) return res.status(404).json({ error: 'Demo not found' });

    // No ORDER BY on a board_videos column: the table's shape varies by age and
    // a missing column here throws, which the catch would turn into "no videos".
    let videos = await sql`
      SELECT v.*, bv.sort_order AS _ord FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(board.id)}
    `.catch(async () => await sql`
      SELECT v.* FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(board.id)}
    `.catch((e) => { console.error('share: video lookup failed:', e.message); return []; }));
    videos = (videos || []).sort((a, b) => (a._ord ?? 0) - (b._ord ?? 0));

    const [recipient] = await sql`
      SELECT * FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1
    `.catch(() => [null]);

    // Include the attached tour so the prospect can step through it inline.
    let tour = null;
    if (board.tour_id) {
      const [t] = await sql`
        SELECT id, title FROM tours
        WHERE id::text = ${String(board.tour_id)} AND org_id::text = ${String(board.org_id)}`.catch(() => [null]);
      if (t) {
        const steps = await sql`
          SELECT id, image_url, title, description, hotspots FROM tour_steps
          WHERE tour_id = ${t.id} ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
        tour = { ...t, steps };
      }
    }
    // Viewer context: their own picks, their own score, and who else is here.
    await ensureViewerTables().catch(() => {});
    const viewerKey = req.query.vk || null;
    const fwd = req.query.fwd || null;
    const viewer = viewerKey ? await resolveViewer(board.id, { viewerKey, fwd }) : null;

    // If the champion curated a subset for this person, show only that.
    let curatedBy = null;
    if (fwd) {
      const [f] = await sql`SELECT * FROM board_forwards WHERE forward_token = ${fwd}`.catch(() => []);
      if (f) {
        curatedBy = { name: f.forwarded_by_email || null, note: f.note || null, role: f.role || null };
        const picked = Array.isArray(f.video_ids) ? f.video_ids.map(String) : [];
        if (picked.length) {
          const subset = videos.filter(v => picked.includes(String(v.id)));
          if (subset.length) videos = subset;
        }
      }
    }

    let ratings = (recipient && recipient.ratings) || {};
    let engagement = { score: 0, band: engagementBand(0) };
    if (viewer) {
      const own = await sql`SELECT video_id, signal FROM viewer_ratings WHERE viewer_id = ${viewer.id}`.catch(() => []);
      if (own.length) {
        ratings = {};
        own.forEach(r => { ratings[r.video_id] = r.signal; });
      } else if (viewer.source === 'forward') {
        ratings = {};   // a forwarded colleague starts with their own blank slate
      }
      const rows = await sql`
        SELECT video_id, MAX(seconds) AS seconds FROM watch_events
        WHERE board_id = ${String(board.id)} AND viewer_id = ${viewer.id} GROUP BY video_id`.catch(() => []);
      const watched = rows.reduce((t, r) => t + (Number(r.seconds) || 0), 0);
      const available = videos.reduce((t, v) => t + (Number(v.duration) || 0), 0);
      const score = engagementScore(watched, available);
      engagement = { score, watched, available, band: engagementBand(score) };
    }

    // Committee: who has been brought in, who has engaged, which roles are missing.
    const viewers = await sql`
      SELECT id, name, email, role, source, first_seen, last_seen FROM board_viewers
      WHERE board_id = ${String(board.id)} ORDER BY first_seen ASC`.catch(() => []);
    const forwards = await sql`
      SELECT forwarded_to_email, role, viewed_at, created_at FROM board_forwards
      WHERE board_id = ${board.id} ORDER BY created_at ASC`.catch(() => []);
    const watchRows = await boardWatchByViewer(board.id);
    const availableAll = videos.reduce((t, v) => t + (Number(v.duration) || 0), 0);
    const committee = viewers.map(v => {
      const secs = watchRows.filter(w => w.viewer_id === v.id)
                            .reduce((t, w) => t + (Number(w.seconds) || 0), 0);
      const sc = engagementScore(secs, availableAll);
      return { id: v.id, name: v.name, email: v.email, role: v.role, source: v.source,
               score: sc, band: engagementBand(sc), you: viewer ? v.id === viewer.id : false };
    });

    // ── The journey: every demo in this deal, so the prospect can move
    // between them and knows what is coming next. A standalone board
    // returns an empty journey and the page simply doesn't show the rail.
    let journey = [];
    let upNext = null;
    try {
      await ensureDealTables();
      if (board.deal_id) {
        const sibs = await sql`
          SELECT id, title, prospect_org, share_token, deal_order
          FROM boards WHERE deal_id = ${board.deal_id}
            AND share_token IS NOT NULL AND share_token <> ''
            AND (expires_at IS NULL OR expires_at > NOW())
          ORDER BY deal_order, created_at`;
        const sibIds = sibs.map(b => String(b.id));
        // How much of each sibling this viewer has already watched.
        let seen = {};
        if (viewer && sibIds.length) {
          const rows = await sql`
            SELECT board_id::text AS board_id, SUM(seconds)::int AS secs
            FROM watch_events WHERE viewer_id = ${viewer.id} AND board_id::text = ANY(${sibIds})
            GROUP BY board_id`.catch(() => []);
          rows.forEach(r => { seen[r.board_id] = r.secs; });
        }
        const counts = sibIds.length ? await sql`
          SELECT bv.board_id::text AS board_id, COUNT(*)::int AS n,
                 COALESCE(SUM(v.duration), 0)::int AS secs
          FROM board_videos bv JOIN videos v ON bv.video_id::text = v.id::text
          WHERE bv.board_id::text = ANY(${sibIds}) GROUP BY bv.board_id`.catch(() => []) : [];
        const byBoard = {};
        counts.forEach(c => { byBoard[c.board_id] = c; });
        journey = sibs.map(b => {
          const id = String(b.id);
          const meta = byBoard[id] || { n: 0, secs: 0 };
          const watched = seen[id] || 0;
          return {
            token: b.share_token,
            title: b.title || b.prospect_org || 'Demo',
            videoCount: meta.n,
            duration: meta.secs,
            watchedPct: meta.secs ? Math.min(100, Math.round((watched / meta.secs) * 100)) : 0,
            current: b.share_token === req.params.token,
          };
        });
        const here = journey.findIndex(j => j.current);
        // Up next: the following demo, or the first one they haven't finished.
        if (here > -1 && journey[here + 1]) upNext = journey[here + 1];
        else upNext = journey.find(j => !j.current && j.watchedPct < 90) || null;
      }
    } catch (e) { console.error('journey lookup failed (non-fatal):', e.message); }

    const host = await boardHost(board);
    const dp = await domainPolicy(board).catch(() => ({ on: false, allowed: [] }));
    const sharing = { domainLock: !!dp.on, allowed: dp.allowed || [] };

    res.json({
      sharing,
      board, videos, tour, recipient: recipient || {}, ratings,
      engagement, committee, curatedBy, journey, upNext, host,
      invited: forwards.map(f => ({ email: f.forwarded_to_email, role: f.role, viewed: !!f.viewed_at })),
      viewerId: viewer ? viewer.id : null,
    });
  } catch (err) {
    console.error('share load error:', err);
    res.status(500).json({ error: 'Failed to load demo' });
  }
});

// A buyer opening the security review or the pricing sheet is a stronger
// signal than another video view, so it goes on the timeline like one.
app.post('/api/share/:token/resource-open', async (req, res) => {
  res.json({ ok: true }); // never make the buyer wait on our bookkeeping
  try {
    const { title, type, viewerKey } = req.body || {};
    const [board] = await sql`SELECT id, deal_id, title FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return;
    await ensureViewerTables().catch(() => {});
    const viewer = viewerKey ? await resolveViewer(board.id, { viewerKey }).catch(() => null) : null;
    const who = viewer && (viewer.name || viewer.email) ? (viewer.name || viewer.email) : 'Someone';
    await logActivity({
      boardId: board.id, dealId: board.deal_id || null, kind: 'resource_opened',
      title: `${who} opened ${title || 'a resource'}`,
      body: `${type === 'pdf' ? 'PDF' : 'Link'} on "${board.title}"`,
      payload: { title: title || '', type: type || 'link' },
    }).catch(() => {});
  } catch (err) {
    console.error('resource open log failed:', err.message);
  }
});

// ── FIRST-VIEW NOTIFICATION ────────────────────────────────────────────────────────────
app.post('/api/share/:token/view', async (req, res) => {
  res.json({ ok: true }); // respond immediately so the page isn't blocked

  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b
      LEFT JOIN users u ON u.id::text = b.created_by::text
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return;

    // Views used to go into board_events, falling back to an UPDATE on
    // board_summary — a row the app never inserts, so the UPDATE matched
    // nothing and every board read "—" forever. board_view_log below is the
    // reliable record; this keeps the legacy tables in step where they exist.
    await sql`
      INSERT INTO board_events (board_id, event_type, created_at)
      VALUES (${board.id}, 'view', NOW())`.catch(() => {});
    await sql`
      INSERT INTO board_summary (id, views, last_activity_at)
      VALUES (${board.id}, 1, NOW())
      ON CONFLICT (id) DO UPDATE SET
        views = COALESCE(board_summary.views, 0) + 1,
        last_activity_at = NOW()`.catch(() => {});

    // Track unique viewer IPs for champion detection
    const viewerIp = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';
    await sql`CREATE TABLE IF NOT EXISTS board_view_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID, viewer_ip TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(()=>{});
    await sql`INSERT INTO board_view_log (board_id, viewer_ip, created_at) VALUES (${board.id}, ${viewerIp}, NOW())`.catch(()=>{});

    // Champion detection: if 2+ unique IPs, the demo was shared internally
    const uniqueIps = await sql`SELECT COUNT(DISTINCT viewer_ip) as cnt FROM board_view_log WHERE board_id = ${board.id}`.catch(()=>[{cnt:0}]);
    const uniqueCount = parseInt(uniqueIps[0]?.cnt || 0);
    if (uniqueCount === 2) {
      // Second unique viewer = champion shared it internally
      const champUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
      sendEmail({
        to: board.rep_email,
        subject: `🏆 ${board.prospect_org} shared your demo internally — ${uniqueCount} people have now viewed it`,
        html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
          <div style="font-size:32px;text-align:center;margin-bottom:12px">🏆</div>
          <h2 style="text-align:center;margin:0 0 8px">Your demo is spreading!</h2>
          <p style="color:#9ca3af;text-align:center;margin:0 0 24px">Someone at ${board.prospect_org||'the company'} shared your demo with a colleague. ${uniqueCount} unique people have now viewed it.</p>
          <p style="color:#9ca3af;text-align:center;font-size:13px">This is a strong buying signal. Consider sending them a champion kit — talking points, one-pager, or pricing.</p>
          <a href="${champUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700;margin-top:20px">View Their Demo →</a>
        </div>`
      }).catch(()=>{});
    }

    // Re-watch alert: if this board was already first-view notified (meaning it has prior views), notify rep
    if (board.first_view_notified) {
      const totalViews = await sql`SELECT COUNT(*) as cnt FROM board_view_log WHERE board_id = ${board.id}`.catch(()=>[{cnt:0}]);
      const viewCount = parseInt(totalViews[0]?.cnt || 0);
      if (viewCount === 2) { // exactly 2 means this is the first re-watch
        sendEmail({
          to: board.rep_email,
          subject: `⚡ ${board.prospect_org||'Your prospect'} just re-watched your demo — great time to reach out`,
          html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
            <div style="font-size:32px;text-align:center;margin-bottom:12px">⚡</div>
            <h2 style="text-align:center;margin:0 0 8px">Demo re-watched!</h2>
            <p style="color:#9ca3af;text-align:center;margin:0 0 20px">${board.prospect_org||'Your prospect'} just watched "${board.title||'your demo'}" again. Second views are the strongest buying signal.</p>
            <a href="${process.env.APP_URL||'https://demoflow.onrender.com'}/app" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700">Open Dashboard →</a>
          </div>`
        }).catch(()=>{});
      }
      return; // already sent first-view email
    }

    // Only email rep on FIRST view ever
    if (board.first_view_notified) return;

    // Atomic update: only one request wins the race
    const updated = await sql`
      UPDATE boards SET first_view_notified = NOW()
      WHERE id = ${board.id} AND first_view_notified IS NULL
      RETURNING id
    `.catch(() => []);

    if (!updated.length) return; // another request already sent the email

    const [recipient] = await sql`
      SELECT * FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1
    `.catch(() => [null]);

    const viewerName = recipient?.name || recipient?.email || 'Someone';
    const company = board.prospect_org || '';
    const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
    const dashUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/app`;

    await sendEmail({
      to: board.rep_email, // always notify the rep who created the board
      subject: `🎉 ${viewerName} just opened their demo${company ? ' — ' + company : ''}`,
      html: `<div style="font-family:sans-serif;padding:32px 24px;background:#0a0a12;color:#f0f0ff;max-width:520px;margin:0 auto;border-radius:16px">
        <div style="font-size:36px;text-align:center;margin-bottom:16px">🎉</div>
        <h2 style="margin:0 0 6px;font-size:20px;text-align:center">Demo just opened!</h2>
        <p style="color:#9ca3af;text-align:center;margin:0 0 28px;font-size:14px">
          Now's a great time to follow up while it's top of mind.
        </p>

        <div style="background:#111118;border:1px solid #1c1c2e;border-radius:12px;padding:20px 24px;margin-bottom:20px">
          <table style="width:100%;border-collapse:collapse;font-size:14px">
            <tr><td style="color:#6b7280;padding:5px 0;width:90px">Who</td>
                <td style="color:#f0f0ff;font-weight:600">${viewerName}${recipient?.email ? ' &lt;' + recipient.email + '&gt;' : ''}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0">Company</td>
                <td style="color:#f0f0ff">${company || '—'}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0">Demo</td>
                <td style="color:#f0f0ff">${board.title || 'Untitled'}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0">Time</td>
                <td style="color:#f0f0ff">${new Date().toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET</td></tr>
          </table>
        </div>

        <div style="display:flex;gap:12px;margin-bottom:24px">
          <a href="${shareUrl}" style="flex:1;display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700;font-size:14px">
            View Their Demo →
          </a>
          <a href="${dashUrl}" style="flex:1;display:block;background:#111118;border:1px solid #1c1c2e;color:#f0f0ff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:600;font-size:14px">
            Open Dashboard
          </a>
        </div>

        <p style="color:#4b5563;font-size:11px;text-align:center;margin:0">
          You'll only receive this once per demo. No-view follow-ups send 48h after if the demo goes unopened.
        </p>
      </div>`
    }).catch(err => console.error('first-view email error:', err));

  } catch (err) {
    console.error('view tracking error:', err);
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TOUR LEADS — gated demo gate captures
// ═══════════════════════════════════════════════════════════════════════════════

async function ensureLeadTable() {
  return runOnce('ensureLeadTable', async () => {
    await sql`CREATE TABLE IF NOT EXISTS tour_leads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT, email TEXT NOT NULL, company TEXT,
      source TEXT DEFAULT 'tour_gate',
      board_id UUID,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    // Without this every organization's leads list showed everyone's leads.
    await sql`ALTER TABLE tour_leads ADD COLUMN IF NOT EXISTS org_id TEXT`.catch(() => {});
    await sql`ALTER TABLE tour_leads ADD COLUMN IF NOT EXISTS board_id UUID`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS tour_leads_org_idx ON tour_leads (org_id)`.catch(() => {});
    // Backfill from the board each lead created, where there is one.
    await sql`UPDATE tour_leads l SET org_id = b.org_id::text
              FROM boards b WHERE b.id::text = l.board_id::text AND l.org_id IS NULL`.catch(() => {});
  });
}

// ══════════════════════════════════════════════════════════════════════════════
//  WEBSITE DEMO EMBED
//  A customer puts one of their demos on their own site. Visitors watch it
//  there, and the watching lands in the same Demolytics as a demo they sent.
// ══════════════════════════════════════════════════════════════════════════════

// Public, and deliberately thin: no recipient list, no personalised intro, no
// attached resources. Only what a stranger on a marketing page should see, and
// only for a board whose owner explicitly switched embedding on.
app.get('/api/public/demo/:token', async (req, res) => {
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`
      SELECT id, title, prospect_color, public_embed, booking_url, expires_at, org_id
      FROM boards WHERE share_token = ${req.params.token}`.catch(() => []);
    if (!board || board.public_embed !== true) {
      return res.status(404).json({ error: 'This demo is not available' });
    }
    if (board.expires_at && new Date(board.expires_at) < new Date()) {
      return res.status(410).json({ error: 'This demo has expired' });
    }
    const videos = await sql`
      SELECT v.id, v.title, v.url, v.thumbnail_url, v.duration
      FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(board.id)}
      ORDER BY bv.sort_order ASC`.catch(() => []);
    res.json({
      title: board.title,
      accent: board.prospect_color || '#7C3AED',
      bookingUrl: board.booking_url || '',
      videos,
    });
  } catch (err) {
    console.error('public demo error:', err);
    res.status(500).json({ error: 'Could not load this demo' });
  }
});

// Everything published to a website, with what came back from it.
app.get('/api/website-demos', requireAuth, async (req, res) => {
  try {
    await ensureBoardTables();
    const base = shareBase(req);
    const demos = await sql`
      SELECT id, title, share_token, created_at, prospect_color
      FROM boards
      WHERE org_id::text = ${String(req.user.orgId)} AND public_embed = TRUE
      ORDER BY created_at DESC`.catch(() => []);
    if (!demos.length) return res.json([]);

    const ids = demos.map(d => String(d.id));
    // One visitor is one child board, so the counts come from there.
    const stats = await sql`
      SELECT c.template_id::text AS tid,
             COUNT(DISTINCT c.id)::int AS visitors,
             MAX(bv.last_seen) AS last_visit,
             COUNT(DISTINCT bv.email) FILTER (WHERE bv.email IS NOT NULL)::int AS people
      FROM boards c
      LEFT JOIN board_viewers bv ON bv.board_id::text = c.id::text
      WHERE c.template_id::text = ANY(${ids}) AND c.org_id::text = ${String(req.user.orgId)}
      GROUP BY c.template_id`.catch(() => []);
    const watch = await sql`
      SELECT c.template_id::text AS tid,
             COALESCE(ROUND(AVG(w.pct)), 0)::int AS avg_pct,
             COALESCE(SUM(w.seconds), 0)::int AS total_secs
      FROM boards c
      JOIN watch_events w ON w.board_id::text = c.id::text
      WHERE c.template_id::text = ANY(${ids}) AND c.org_id::text = ${String(req.user.orgId)}
      GROUP BY c.template_id`.catch(() => []);

    const byId = {};
    for (const r of stats) byId[r.tid] = { ...(byId[r.tid] || {}), ...r };
    for (const r of watch) byId[r.tid] = { ...(byId[r.tid] || {}), ...r };

    res.json(demos.map(d => {
      const st = byId[String(d.id)] || {};
      return {
        id: d.id, title: d.title, createdAt: d.created_at, accent: d.prospect_color,
        visitors: st.visitors || 0,
        people: st.people || 0,
        avgPct: st.avg_pct || 0,
        totalSecs: st.total_secs || 0,
        lastVisit: st.last_visit || null,
        url: `${base}/embed/demo/${d.share_token}`,
        snippet: `<iframe src="${base}/embed/demo/${d.share_token}" width="100%" height="640" `
               + `style="border:0;border-radius:14px" loading="lazy" allowfullscreen `
               + `title="Product demo"></iframe>`,
      };
    }));
  } catch (err) {
    console.error('website demos failed:', err);
    res.json([]);
  }
});

// Who has been through one of them.
app.get('/api/website-demos/:id/visitors', requireAuth, async (req, res) => {
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const rows = await sql`
      SELECT c.id AS board_id, c.created_at,
             bv.name, bv.email, bv.role, bv.company, bv.last_seen,
             COALESCE(ROUND(AVG(w.pct)), 0)::int AS avg_pct,
             COALESCE(SUM(w.seconds), 0)::int AS secs,
             COUNT(DISTINCT w.video_id)::int AS videos_watched
      FROM boards c
      LEFT JOIN board_viewers bv ON bv.board_id::text = c.id::text
      LEFT JOIN watch_events w ON w.board_id::text = c.id::text
      WHERE c.template_id::text = ${String(req.params.id)}
        AND c.org_id::text = ${String(req.user.orgId)}
      GROUP BY c.id, c.created_at, bv.name, bv.email, bv.role, bv.company, bv.last_seen
      ORDER BY c.created_at DESC
      LIMIT 300`.catch(() => []);
    res.json(rows);
  } catch (err) {
    console.error('website demo visitors failed:', err);
    res.json([]);
  }
});

// The gate on a website demo. A visitor identifies themselves before watching,
// which is the whole point: the customer gets a named lead and per-person
// Demolytics rather than an anonymous view count. The board's domain lock is
// not applied — that exists to keep a private prospect board inside one
// company, and this page is deliberately open to the public.
app.post('/api/public/demo/:token/enter', contactLimit, async (req, res) => {
  const { viewerKey, name, email, role, company } = req.body || {};
  if (!viewerKey) return res.status(400).json({ error: 'viewerKey required' });
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email))) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Your name is required' });
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`
      SELECT id, org_id, title, public_embed FROM boards WHERE share_token = ${req.params.token}`
      .catch(() => []);
    if (!board || board.public_embed !== true) return res.status(404).json({ error: 'Not available' });

    await ensureViewerTables();
    const clean = {
      name: String(name).trim().slice(0, 120),
      email: String(email).toLowerCase().trim().slice(0, 160),
      role: String(role || '').trim().slice(0, 120),
      company: String(company || '').trim().slice(0, 120),
    };

    // Every visitor gets their own board, cut from the published one. Sharing
    // one board would put each visitor's ratings, questions and identity
    // alongside everyone else's, and the published token is printed in the
    // iframe on the customer's own page for anyone to copy. A private board
    // per person makes cross-visitor exposure impossible by construction.
    const childId = uuidv4();
    const childToken = crypto.randomBytes(12).toString('hex');
    const [child] = await sql`
      INSERT INTO boards (id, org_id, created_by, title, demo_package, prospect_org,
                          prospect_color, prospect_logo_url, resources, share_token,
                          tour_id, deal_id, booking_url, template_id, public_embed)
      SELECT ${childId}, b.org_id, b.created_by,
             ${clean.company ? clean.company + ' \u2014 ' + board.title : board.title},
             b.demo_package, ${clean.company || board.prospect_org},
             b.prospect_color, b.prospect_logo_url, b.resources, ${childToken},
             b.tour_id, b.deal_id, b.booking_url, b.id, FALSE
      FROM boards b WHERE b.id = ${String(board.id)}
      RETURNING *`;
    if (!child) return res.status(500).json({ error: 'Could not start the demo' });

    await sql`
      INSERT INTO board_videos (board_id, video_id, sort_order)
      SELECT ${childId}, bv.video_id, bv.sort_order
      FROM board_videos bv WHERE bv.board_id::text = ${String(board.id)}`
      .catch(e => console.error('child board videos:', e.message));

    await sql`
      INSERT INTO recipients (board_id, name, email, role)
      VALUES (${childId}, ${clean.name}, ${clean.email}, ${clean.role})`.catch(() => {});

    // The viewer belongs to their own board, so nobody else is ever on it.
    const viewer = await resolveViewer(childId, {
      viewerKey: String(viewerKey), name: clean.name, email: clean.email, role: clean.role,
    });
    if (viewer) {
      await sql`UPDATE board_viewers SET company = COALESCE(${clean.company || null}, company),
                  source = COALESCE(source, 'website')
                WHERE id = ${viewer.id}`.catch(() => {});
    }

    await ensureLeadTable();
    await sql`
      INSERT INTO tour_leads (name, email, company, source, board_id, org_id)
      VALUES (${clean.name}, ${clean.email}, ${clean.company}, 'website_demo',
              ${childId}, ${String(board.org_id)})
      ON CONFLICT DO NOTHING`.catch(e => console.error('website lead insert:', e.message));

    await logActivity({
      orgId: board.org_id, boardId: childId, kind: 'website_lead',
      title: `${clean.name} opened your website demo`,
      body: [clean.role, clean.company].filter(Boolean).join(' · ') || clean.email,
      payload: { email: clean.email, company: clean.company, role: clean.role },
    }).catch(() => {});

    // The embed switches to this token: from here the visitor only ever reads
    // and writes their own board.
    res.json({ ok: true, token: childToken, viewerId: viewer ? viewer.id : null, name: clean.name });
  } catch (err) {
    console.error('website demo enter failed:', err);
    res.status(500).json({ error: 'Could not start the demo' });
  }
});

// A visitor who leaves an address on a public page is a lead, not a gated
// prospect, so the board's domain lock does not apply here.
app.post('/api/public/demo/:token/lead', contactLimit, async (req, res) => {
  const { name, email, company } = req.body || {};
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email))) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`
      SELECT id, org_id, title, public_embed, created_by FROM boards
      WHERE share_token = ${req.params.token}`.catch(() => []);
    if (!board || board.public_embed !== true) return res.status(404).json({ error: 'Not available' });
    await ensureLeadTable();
    await sql`
      INSERT INTO tour_leads (name, email, company, source, board_id, org_id)
      VALUES (${String(name || '').slice(0, 120)}, ${String(email).toLowerCase()},
              ${String(company || '').slice(0, 120)}, 'website_demo',
              ${String(board.id)}, ${String(board.org_id)})
      ON CONFLICT DO NOTHING`;
    await logActivity({
      orgId: board.org_id, boardId: board.id, kind: 'website_lead',
      title: `${name || email} watched your website demo`,
      body: `Left their details on "${board.title}".`,
      payload: { email: String(email).toLowerCase(), company: company || '' },
    }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('website lead failed:', err);
    res.status(500).json({ error: 'Could not save that' });
  }
});

// The snippet the customer pastes into their site.
app.get('/api/boards/:id/embed', requireAuth, async (req, res) => {
  try {
    // boards.template_id / public_embed are added by this migration. Without it a cold
    // process queries a column that does not exist yet and the route 500s.
    await ensureBoardTables().catch(() => {});
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const [board] = await sql`
      SELECT share_token, public_embed FROM boards
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}`;
    if (!board) return res.status(404).json(DENY);
    const base = shareBase(req);
    res.json({
      enabled: board.public_embed === true,
      url: `${base}/embed/demo/${board.share_token}`,
      snippet: `<iframe src="${base}/embed/demo/${board.share_token}" width="100%" height="640" `
             + `style="border:0;border-radius:14px" loading="lazy" allowfullscreen `
             + `title="Product demo"></iframe>`,
    });
  } catch (err) {
    console.error('board embed snippet failed:', err);
    res.status(500).json({ error: 'Failed' });
  }
});

app.patch('/api/boards/:id/embed', requireAuth, async (req, res) => {
  const enabled = req.body?.enabled === true;
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureBoardTables();
    const [board] = await sql`
      UPDATE boards SET public_embed = ${enabled}
      WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}
      RETURNING share_token, public_embed`;
    if (!board) return res.status(404).json(DENY);
    const base = shareBase(req);
    res.json({
      enabled: board.public_embed === true,
      url: `${base}/embed/demo/${board.share_token}`,
      snippet: `<iframe src="${base}/embed/demo/${board.share_token}" width="100%" height="640" `
             + `style="border:0;border-radius:14px" loading="lazy" allowfullscreen `
             + `title="Product demo"></iframe>`,
    });
  } catch (err) {
    console.error('board embed toggle failed:', err);
    res.status(500).json({ error: 'Failed' });
  }
});

app.post('/api/tour-leads', contactLimit, async (req, res) => {
  const { name, email, company, source } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  try {
    await ensureLeadTable();

    const boardId = uuidv4();
    const prospectOrg = company || (email.split('@')[1] || 'your company');
    const boardTitle = `${name || email} — ${prospectOrg}`;

    // This gate is on our own marketing site, so the lead belongs to one
    // specific organization. Picking whichever org sorted first by id was
    // right with a single tenant and silently wrong with two, so the target
    // is explicit now and the fallback announces itself.
    const marketingOrg = process.env.MARKETING_ORG_ID || null;
    if (!marketingOrg) console.warn('MARKETING_ORG_ID not set; using the oldest owner org for this lead.');
    const [ownerOrg] = await sql`SELECT o.id as org_id, u.id as user_id, u.email as rep_email, u.full_name as rep_name
      FROM organizations o
      JOIN memberships m ON m.org_id = o.id
      JOIN users u ON u.id = m.user_id
      WHERE m.role = 'owner'
        AND (${marketingOrg}::text IS NULL OR o.id::text = ${marketingOrg}::text)
      ORDER BY o.id ASC
      LIMIT 1
    `.catch(() => [null]);

    await sql`
      INSERT INTO tour_leads (name, email, company, source, org_id)
      VALUES (${name||''}, ${email.toLowerCase()}, ${company||''}, ${source||'tour_gate'},
              ${ownerOrg ? String(ownerOrg.org_id) : null})
      ON CONFLICT DO NOTHING
    `.catch(e => console.error('lead insert failed:', e.message));

    let shareUrl = null;
    if (ownerOrg) {
      const [board] = await sql`
        INSERT INTO boards (id, org_id, created_by, title, prospect_org, prospect_color, resources)
        VALUES (${boardId}, ${ownerOrg.org_id}, ${ownerOrg.user_id}, ${boardTitle}, ${prospectOrg}, '#7C3AED', '[]'::jsonb)
        RETURNING *
      `;

      await sql`
        INSERT INTO recipients (board_id, name, email, role)
        VALUES (${boardId}, ${name||''}, ${email.toLowerCase()}, 'Prospect')
      `.catch(()=>{});

      shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;

      await sql`UPDATE tour_leads SET board_id = ${boardId} WHERE email = ${email.toLowerCase()}`.catch(()=>{});

      sendEmail({
        to: email,
        subject: `Your DemoFlow experience is ready`,
        html: boardEmailHtml({ recipientName: name || 'there', prospectOrg, shareUrl }),
      }).catch(err => console.error('Prospect email error:', err));

      sendEmail({
        to: ownerOrg.rep_email,
        subject: `🎬 New tour lead + board created: ${name||email}${company?' ('+company+')':''}`,
        html: `<div style="font-family:sans-serif;padding:24px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:500px">
          <h2 style="margin:0 0 16px">New Tour Lead 🎬</h2>
          <p><strong>Name:</strong> ${name||'—'}</p>
          <p><strong>Email:</strong> ${email}</p>
          <p><strong>Company:</strong> ${company||'—'}</p>
          <p style="margin-top:16px">A DemoBoard was automatically created and sent to them.</p>
          <div style="margin-top:20px"><a href="${shareUrl}" style="background:#7C3AED;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700;display:inline-block">View Their DemoBoard →</a></div>
        </div>`
      }).catch(()=>{});
    }

    res.json({ ok: true, shareUrl });
  } catch (err) {
    console.error('tour-leads error:', err);
    res.json({ ok: true });
  }
});

app.get('/api/tour-leads', requireAuth, async (req, res) => {
  try {
    await ensureLeadTable();
    // This used to select every row in the table, so each org saw every other
    // org's captured leads. Rows predating org_id are matched through the
    // board they created; anything still unattributed stays hidden.
    const leads = await sql`
      SELECT l.* FROM tour_leads l
      LEFT JOIN boards b ON b.id::text = l.board_id::text
      WHERE l.org_id::text = ${String(req.user.orgId)}
         OR (l.org_id IS NULL AND b.org_id::text = ${String(req.user.orgId)})
      ORDER BY l.created_at DESC LIMIT 500`;
    res.json(leads);
  } catch (err) {
    console.error('tour-leads read failed:', err);
    res.status(500).json({ error: 'Failed to load leads' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// NO-VIEW NOTIFICATIONS — alert rep if prospect hasn't opened board in 48h
// ═══════════════════════════════════════════════════════════════════════════════

async function checkUnviewedBoards() {
  if (!process.env.RESEND_API_KEY) return;
  try {
    const unviewed = await sql`
      SELECT b.id, b.title, b.prospect_org, b.share_token, b.created_at,
             r.name as rec_name, r.email as rec_email,
             u.email as rep_email, u.full_name as rep_name,
             COALESCE(bs.views, 0) as views
      FROM boards b
      JOIN recipients r ON r.board_id = b.id
      LEFT JOIN users u ON u.id::text = b.created_by::text
      LEFT JOIN board_summary bs ON bs.id = b.id
      WHERE b.created_at < NOW() - INTERVAL '48 hours'
        AND b.created_at > NOW() - INTERVAL '72 hours'
        AND COALESCE(bs.views, 0) = 0
        AND b.no_view_notified IS NULL
    `.catch(() => []);

    for (const board of unviewed) {
      const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
      await sendEmail({
        to: board.rep_email,
        subject: `👀 ${board.rec_name||board.rec_email} hasn't viewed their demo yet`,
        html: `<div style="font-family:sans-serif;padding:24px;background:#0a0a12;color:#f0f0ff;border-radius:12px">
          <h2 style="margin:0 0 8px">Follow-up reminder 👀</h2>
          <p style="color:#9ca3af;margin-bottom:20px">${board.rec_name||board.rec_email} from ${board.prospect_org} hasn't opened their DemoBoard yet.</p>
          <p><strong>Board:</strong> ${board.title}</p>
          <p><strong>Sent to:</strong> ${board.rec_email}</p>
          <p><strong>Sent:</strong> ${new Date(board.created_at).toLocaleDateString()}</p>
          <div style="margin-top:20px">
            <a href="${shareUrl}" style="background:#7C3AED;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700;display:inline-block">View Their DemoBoard →</a>
          </div>
          <p style="color:#6b7280;font-size:11px;margin-top:16px">Consider sending them a quick follow-up. This is a one-time reminder.</p>
        </div>`
      }).catch(err => console.error('no-view email error:', err));

      await sql`UPDATE boards SET no_view_notified = NOW() WHERE id = ${board.id}`.catch(()=>{});
    }

    if (unviewed.length > 0) console.log(`No-view notifications sent for ${unviewed.length} boards`);
  } catch (err) {
    console.error('checkUnviewedBoards error:', err);
  }
}

// Run no-view check every hour
setInterval(checkUnviewedBoards, 60 * 60 * 1000);
// Also run once at startup (after 5 min delay to let server settle)
setTimeout(checkUnviewedBoards, 5 * 60 * 1000);


// ═══════════════════════════════════════════════════════════════════════════════
// BOARD Q&A — prospects ask questions, reps answer from dashboard
// ═══════════════════════════════════════════════════════════════════════════════

// ── Watch time tracking ──
app.post('/api/share/:token/watch', async (req, res) => {
  try {
    const { videoId, seconds, duration, viewerKey, fwd, sessionKey, segments, source } = req.body || {};
    const src = source === 'embed' ? 'embed' : null;
    if (!videoId) return res.json({ ok: true });
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.json({ ok: true });

    await ensureViewerTables();
    const viewer = await resolveViewer(board.id, { viewerKey, fwd });
    const secs = Math.max(0, Math.round(Number(seconds) || 0));
    const dur = Math.max(0, Math.round(Number(duration) || 0));
    const pct = dur > 0 ? Math.max(0, Math.min(100, Math.round((secs / dur) * 100))) : 0;
    // Only ever a 20-char string of 0/1. The client sends its running total,
    // so the newest value is always a superset of the previous one.
    const segs = (typeof segments === 'string' && /^[01]{20}$/.test(segments)) ? segments : null;

    // Progress pings for one play collapse into a single row, keeping the
    // furthest point reached. A client that sends no sessionKey still works,
    // it just writes a row per ping as before.
    if (sessionKey) {
      const ok = await sql`
        INSERT INTO watch_events (board_id, viewer_id, video_id, seconds, duration, pct, session_key, segments, source, updated_at)
        VALUES (${String(board.id)}, ${viewer ? viewer.id : null}, ${String(videoId)},
                ${secs}, ${dur}, ${pct}, ${String(sessionKey)}, ${segs}, ${src}, NOW())
        ON CONFLICT (board_id, video_id, session_key)
          WHERE session_key IS NOT NULL
        DO UPDATE SET
          seconds   = GREATEST(watch_events.seconds, EXCLUDED.seconds),
          pct       = GREATEST(watch_events.pct, EXCLUDED.pct),
          duration  = GREATEST(watch_events.duration, EXCLUDED.duration),
          viewer_id = COALESCE(watch_events.viewer_id, EXCLUDED.viewer_id),
          source    = COALESCE(watch_events.source, EXCLUDED.source),
          segments  = CASE
            WHEN EXCLUDED.segments IS NULL THEN watch_events.segments
            WHEN watch_events.segments IS NULL THEN EXCLUDED.segments
            WHEN watch_events.segments ~ '^[01]{20}$' AND EXCLUDED.segments ~ '^[01]{20}$'
              THEN (watch_events.segments::bit(20) | EXCLUDED.segments::bit(20))::text
            ELSE EXCLUDED.segments
          END,
          updated_at = NOW()`
        .then(() => true)
        .catch((e) => { console.error('watch upsert failed:', e.message); return false; });
      if (!ok) {
        await sql`INSERT INTO watch_events (board_id, viewer_id, video_id, seconds, duration, pct)
                  VALUES (${String(board.id)}, ${viewer ? viewer.id : null}, ${String(videoId)}, ${secs}, ${dur}, ${pct})`
          .catch((e) => console.error('watch insert fallback failed:', e.message));
      }
    } else {
      await sql`INSERT INTO watch_events (board_id, viewer_id, video_id, seconds, duration, pct)
                VALUES (${String(board.id)}, ${viewer ? viewer.id : null}, ${String(videoId)}, ${secs}, ${dur}, ${pct})`
        .catch((e) => console.error('watch insert failed:', e.message));
    }

    // Hand the viewer's own score back so the meter can update live.
    let score = 0, watched = 0, available = 0;
    if (viewer) {
      const rows = await sql`
        SELECT video_id, MAX(seconds) AS seconds FROM watch_events
        WHERE board_id = ${String(board.id)} AND viewer_id = ${viewer.id}
        GROUP BY video_id`.catch(() => []);
      watched = rows.reduce((t, r) => t + (Number(r.seconds) || 0), 0);
      const vids = await sql`
        SELECT v.duration FROM videos v JOIN board_videos bv ON bv.video_id::text = v.id::text
        WHERE bv.board_id::text = ${String(board.id)}`.catch(() => []);
      available = vids.reduce((t, v) => t + (Number(v.duration) || 0), 0);
      score = engagementScore(watched, available);
    }
    res.json({ ok: true, score, watched, available, band: engagementBand(score) });
  } catch (e) {
    console.error('watch track error', e);
    res.json({ ok: true });
  }
});

// ── EMAIL DIAGNOSTICS ─────────────────────────────────────────────────────────
// Email failures are almost always configuration, which the server can see and
// the developer cannot. These two routes answer "is it set up?" definitively.
app.get('/api/debug/email', requireAuth, async (req, res) => {
  const key = process.env.RESEND_API_KEY || '';
  const from = process.env.FROM_EMAIL || '';
  const out = {
    resendKeySet: !!key,
    resendKeyLooksValid: /^re_[A-Za-z0-9_-]{10,}$/.test(key),
    resendKeyPreview: key ? key.slice(0, 6) + '…' + key.slice(-4) : null,
    fromEmailSet: !!from,
    fromEmail: from || 'onboarding@resend.dev (fallback)',
    fromDomain: from.includes('@') ? from.split('@')[1] : 'resend.dev',
    usingFallbackSender: !from,
    appUrl: process.env.APP_URL || 'https://demoflow.onrender.com (fallback)',
    appUrlSet: !!process.env.APP_URL,
  };

  // Ask Resend which domains are actually verified on this account.
  if (key) {
    try {
      const r = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (r.ok) {
        const d = await r.json();
        out.verifiedDomains = (d.data || []).map(x => ({ name: x.name, status: x.status }));
        if (from.includes('@')) {
          const dom = from.split('@')[1];
          const match = (d.data || []).find(x => x.name === dom);
          out.fromDomainVerified = match ? match.status === 'verified' : false;
        }
      } else {
        out.resendApiError = `Resend rejected the key (${r.status}). It may be revoked or wrong.`;
      }
    } catch (e) {
      out.resendApiError = 'Could not reach Resend: ' + (e.message || String(e));
    }
  }

  // Plain-language verdict.
  const problems = [];
  if (!out.resendKeySet) problems.push('RESEND_API_KEY is not set — no email can be sent.');
  else if (!out.resendKeyLooksValid) problems.push('RESEND_API_KEY is set but does not look like a Resend key (they start with re_).');
  if (out.resendApiError) problems.push(out.resendApiError);
  if (out.fromDomainVerified === false) {
    problems.push(`FROM_EMAIL uses @${out.fromDomain}, which is not verified in Resend. Resend will reject every send.`);
  }
  if (!out.appUrlSet) problems.push('APP_URL is not set — links fall back to demoflow.onrender.com.');
  out.ok = problems.length === 0;
  out.problems = problems;
  res.json(out);
});

app.post('/api/debug/email/test', requireAuth, async (req, res) => {
  const to = (req.body && req.body.to) || req.user.email;
  if (!to) return res.status(400).json({ error: 'No address to send to' });
  const result = await sendEmail({
    to,
    subject: 'DemoFlow test email',
    html: `<div style="font-family:system-ui;max-width:520px;margin:0 auto;padding:24px">
      <h2 style="color:#6C63FF;margin:0 0 12px">Email is working</h2>
      <p style="color:#374151;line-height:1.6">If you are reading this, DemoFlow can send mail. Board and forward emails will go out normally.</p>
      <p style="color:#9ca3af;font-size:12px">Sent ${new Date().toISOString()}</p>
    </div>`,
  });
  res.json({ to, ...result });
});

// ── ALIGNMENT MAP ──────────────────────────────────────────────────────────────
// Every stakeholder's traffic lights for one board, side by side, so the rep can
// see where the buying committee agrees, splits, or hasn't shown up at all.
const alignmentHandler = async (req, res) => {
  try {
    await ensureViewerTables();
    const [board] = await sql`SELECT * FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const videos = await sql`
      SELECT v.id, v.title, v.duration FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(board.id)}`.catch(() => []);
    const viewers = await sql`
      SELECT * FROM board_viewers WHERE board_id = ${String(board.id)} ORDER BY first_seen ASC`.catch(() => []);
    const ratings = await sql`
      SELECT vr.viewer_id, vr.video_id, vr.signal FROM viewer_ratings vr
      JOIN board_viewers bv ON bv.id = vr.viewer_id
      WHERE bv.board_id = ${String(board.id)}`.catch(() => []);
    const watch = await boardWatchByViewer(board.id);
    const available = videos.reduce((t, v) => t + (Number(v.duration) || 0), 0);

    const people = viewers.map(v => {
      const secs = watch.filter(w => w.viewer_id === v.id).reduce((t, w) => t + (Number(w.seconds) || 0), 0);
      const score = engagementScore(secs, available);
      const mine = {};
      ratings.filter(r => r.viewer_id === v.id).forEach(r => { mine[r.video_id] = r.signal; });
      return {
        id: v.id, name: v.name, email: v.email, role: v.role, source: v.source,
        score, band: engagementBand(score), ratings: mine,
        ratedCount: Object.keys(mine).length,
      };
    });

    // Per video: where does the committee agree, and where does it split?
    const rows = videos.map(v => {
      const signals = people.map(p => p.ratings[String(v.id)]).filter(Boolean);
      const g = signals.filter(x => x === 'green').length;
      const y = signals.filter(x => x === 'yellow').length;
      const r = signals.filter(x => x === 'red').length;
      let verdict = 'no-signal';
      if (signals.length) {
        if (g && r) verdict = 'split';
        else if (g && g === signals.length) verdict = 'agreed-important';
        else if (r && r === signals.length) verdict = 'agreed-irrelevant';
        else verdict = 'mixed';
      }
      return { videoId: v.id, title: v.title, green: g, yellow: y, red: r, verdict };
    });

    const roles = ['boss', 'it', 'finance', 'colleague'];
    const present = new Set(people.map(p => p.role).filter(Boolean));
    res.json({
      board: { id: board.id, title: board.title, prospect_org: board.prospect_org },
      videos, people, rows,
      missingRoles: roles.filter(r => !present.has(r)),
      splits: rows.filter(x => x.verdict === 'split').length,
    });
  } catch (err) {
    console.error('alignment error:', err);
    res.status(500).json({ error: 'Failed to read the committee: ' + (err.message || String(err)) });
  }
};

app.get('/api/boards/:id/alignment', requireAuth, alignmentHandler);
// The old path, so a tab left open on the previous build keeps working.
app.get('/api/boards/:id/consensus', requireAuth, alignmentHandler);


// ── SIGNAL LIBRARY ────────────────────────────────────────────────────────────
// What actually lands, aggregated across every board this org has ever sent.
app.get('/api/analytics/signal-library', requireAuth, async (req, res) => {
  try {
    await ensureViewerTables();
    const videos = await sql`SELECT id, title, tag, duration FROM videos WHERE org_id = ${req.user.orgId}`.catch(() => []);
    const boards = await sql`SELECT id FROM boards WHERE org_id = ${req.user.orgId}`.catch(() => []);
    const boardIds = boards.map(b => String(b.id));
    if (!videos.length || !boardIds.length) return res.json({ videos: [], byRole: [], totals: {} });

    const ratings = await sql`
      SELECT vr.video_id, vr.signal, bv.role FROM viewer_ratings vr
      JOIN board_viewers bv ON bv.id = vr.viewer_id
      WHERE bv.board_id = ANY(${boardIds})`.catch(() => []);
    const watch = await sql`
      SELECT video_id, AVG(pct)::int AS avg_pct, COUNT(*)::int AS plays
      FROM watch_events WHERE board_id = ANY(${boardIds}) GROUP BY video_id`.catch(() => []);

    const rows = videos.map(v => {
      const id = String(v.id);
      const mine = ratings.filter(r => String(r.video_id) === id);
      const g = mine.filter(r => r.signal === 'green').length;
      const y = mine.filter(r => r.signal === 'yellow').length;
      const red = mine.filter(r => r.signal === 'red').length;
      const total = mine.length;
      const w = watch.find(x => String(x.video_id) === id);
      return {
        id: v.id, title: v.title, tag: v.tag || 'other',
        green: g, yellow: y, red: red, rated: total,
        greenRate: total ? Math.round((g / total) * 100) : null,
        skipRate: total ? Math.round((red / total) * 100) : null,
        avgWatchPct: w ? w.avg_pct : null,
        plays: w ? w.plays : 0,
      };
    }).sort((a, b) => (b.greenRate ?? -1) - (a.greenRate ?? -1));

    // Same thing cut by who was doing the rating.
    const roles = [...new Set(ratings.map(r => r.role).filter(Boolean))];
    const byRole = roles.map(role => {
      const mine = ratings.filter(r => r.role === role);
      const counts = {};
      mine.forEach(r => {
        const k = String(r.video_id);
        counts[k] = counts[k] || { green: 0, total: 0 };
        counts[k].total++;
        if (r.signal === 'green') counts[k].green++;
      });
      const ranked = Object.entries(counts)
        .map(([vid, c]) => ({
          videoId: vid,
          title: (videos.find(v => String(v.id) === vid) || {}).title || 'Unknown',
          greenRate: c.total ? Math.round((c.green / c.total) * 100) : 0,
          rated: c.total,
        }))
        .sort((a, b) => b.greenRate - a.greenRate);
      return { role, top: ranked.slice(0, 3), bottom: ranked.slice(-3).reverse() };
    });

    res.json({
      videos: rows, byRole,
      totals: {
        ratedVideos: rows.filter(r => r.rated > 0).length,
        totalRatings: ratings.length,
        boards: boardIds.length,
      },
    });
  } catch (err) {
    console.error('signal library error:', err);
    res.status(500).json({ error: 'Failed to build signal library: ' + (err.message || String(err)) });
  }
});

// ── BUYER GROUPS (the panel existed; this endpoint never did) ─────────────────
app.get('/api/analytics/buyer-group', requireAuth, async (req, res) => {
  try {
    await ensureViewerTables();
    const boards = await sql`
      SELECT id, title, prospect_org FROM boards WHERE org_id = ${req.user.orgId}
      ORDER BY created_at DESC LIMIT 50`.catch(() => []);
    if (!boards.length) return res.json({ buyerGroups: [], summary: { totalStakeholders: 0, totalOrganic: 0, avgDiscoveryRate: 0 } });
    const ids = boards.map(b => String(b.id));

    const viewers = await sql`SELECT * FROM board_viewers WHERE board_id = ANY(${ids})`.catch(() => []);
    const watch = await sql`
      SELECT board_id, viewer_id, video_id, MAX(seconds) AS seconds
      FROM watch_events WHERE board_id = ANY(${ids})
      GROUP BY board_id, viewer_id, video_id`.catch(() => []);
    const durations = await sql`
      SELECT bv.board_id, SUM(v.duration)::int AS total FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ANY(${ids}) GROUP BY bv.board_id`.catch(() => []);

    const buyerGroups = boards.map(b => {
      const bid = String(b.id);
      const mine = viewers.filter(v => v.board_id === bid);
      const avail = (durations.find(d => String(d.board_id) === bid) || {}).total || 0;
      const members = mine.map(v => {
        const secs = watch.filter(w => w.viewer_id === v.id).reduce((t, w) => t + (Number(w.seconds) || 0), 0);
        const score = engagementScore(secs, avail);
        return { id: v.id, name: v.name, email: v.email, role: v.role, source: v.source,
                 score, band: engagementBand(score), lastSeen: v.last_seen };
      });
      const organic = members.filter(m => m.source === 'forward').length;
      return {
        boardId: b.id, title: b.title, prospectOrg: b.prospect_org,
        members, stakeholders: members.length, organic,
        discoveryRate: members.length ? Math.round((organic / members.length) * 100) : 0,
        engaged: members.filter(m => m.score >= 35).length,
      };
    }).filter(g => g.stakeholders > 0);

    const totalStakeholders = buyerGroups.reduce((t, g) => t + g.stakeholders, 0);
    const totalOrganic = buyerGroups.reduce((t, g) => t + g.organic, 0);
    res.json({
      buyerGroups,
      summary: {
        totalStakeholders, totalOrganic,
        avgDiscoveryRate: totalStakeholders ? Math.round((totalOrganic / totalStakeholders) * 100) : 0,
      },
    });
  } catch (err) {
    console.error('buyer-group error:', err);
    res.status(500).json({ error: 'Failed to build buyer groups: ' + (err.message || String(err)) });
  }
});

// ── TOURS ─────────────────────────────────────────────────────────────────────
// The client has always called these routes; they were never implemented.
async function ensureTourTables() {
  return runOnce('ensureTourTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS tours (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID,
    title TEXT,
    created_by UUID,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS tour_steps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tour_id UUID,
    image_url TEXT,
    title TEXT DEFAULT '',
    description TEXT DEFAULT '',
    hotspots JSONB DEFAULT '[]'::jsonb,
    sort_order INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS hotspots JSONB DEFAULT '[]'::jsonb`.catch(() => {});
  await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS sort_order INT DEFAULT 0`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS tour_id UUID`.catch(() => {});
  });
}

app.get('/api/tours', requireAuth, async (req, res) => {
  try {
    await ensureTourTables();
    const tours = await sql`
      SELECT t.*, (SELECT COUNT(*)::int FROM tour_steps s WHERE s.tour_id = t.id) AS step_count
      FROM tours t WHERE t.org_id = ${req.user.orgId}
      ORDER BY t.created_at DESC`;
    res.json(tours);
  } catch (err) {
    console.error('GET /api/tours error:', err);
    res.status(500).json({ error: 'Failed to load tours: ' + (err.message || String(err)) });
  }
});

app.post('/api/tours', requireAuth, async (req, res) => {
  const { title } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    await ensureTourTables();
    const [tour] = await sql`
      INSERT INTO tours (org_id, title, created_by) VALUES (${req.user.orgId}, ${title}, ${req.user.userId})
      RETURNING *`;
    res.json({ ...tour, step_count: 0, steps: [] });
  } catch (err) {
    console.error('POST /api/tours error:', err);
    res.status(500).json({ error: 'Failed to create tour: ' + (err.message || String(err)) });
  }
});

app.get('/api/tours/:id', requireAuth, async (req, res) => {
  try {
    await ensureTourTables();
    const [tour] = await sql`SELECT * FROM tours WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Tour not found' });
    const steps = await sql`
      SELECT * FROM tour_steps WHERE tour_id = ${tour.id}
      ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
    res.json({ ...tour, steps, step_count: steps.length });
  } catch (err) {
    console.error('GET /api/tours/:id error:', err);
    res.status(500).json({ error: 'Failed to load tour: ' + (err.message || String(err)) });
  }
});

app.delete('/api/tours/:id', requireAuth, async (req, res) => {
  try {
    await ensureTourTables();
    await sql`DELETE FROM tour_steps WHERE tour_id = ${req.params.id}`.catch(() => {});
    await sql`DELETE FROM tours WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    await sql`UPDATE boards SET tour_id = NULL WHERE tour_id = ${req.params.id}`.catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/tours/:id error:', err);
    res.status(500).json({ error: 'Failed to delete tour' });
  }
});

// Cloudinary signature for tour screenshots (images, not video).
app.post('/api/tours/sign-image', requireAuth, (req, res) => {
  const timestamp = Math.round(Date.now() / 1000);
  const folder = `demoflow/${req.user.orgId}/tours`;
  const toSign = `folder=${folder}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`;
  const signature = crypto.createHash('sha256').update(toSign).digest('hex');
  res.json({
    signature, timestamp, folder,
    apiKey: process.env.CLOUDINARY_API_KEY,
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
  });
});

app.post('/api/tours/:id/steps', requireAuth, async (req, res) => {
  const { imageUrl, title, description, hotspots, stepType, prompt, choices, persona } = req.body || {};
  const type = STEP_TYPES.includes(stepType) ? stepType : 'screen';
  // Only a screen needs a picture; a question, a gate or an ending does not.
  if (type === 'screen' && !imageUrl) return res.status(400).json({ error: 'imageUrl required' });
  try {
    await ensureTour2Tables();
    const [tour] = await sql`SELECT id FROM tours WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Tour not found' });
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM tour_steps WHERE tour_id = ${tour.id}`;
    const [step] = await sql`
      INSERT INTO tour_steps (tour_id, image_url, title, description, hotspots, sort_order,
                              step_type, prompt, choices, persona)
      VALUES (${tour.id}, ${imageUrl || ''}, ${title || ''}, ${description || ''},
              ${JSON.stringify(hotspots || [])}::jsonb, ${next},
              ${type}, ${prompt || ''}, ${JSON.stringify(choices || [])}::jsonb, ${persona || ''})
      RETURNING *`;
    res.json(step);
  } catch (err) {
    console.error('POST tour step error:', err);
    res.status(500).json({ error: 'Failed to add step: ' + (err.message || String(err)) });
  }
});

app.patch('/api/tours/:id/steps/:stepId', requireAuth, async (req, res) => {
  const { title, description, hotspots, stepType, prompt, choices, persona, nextStepId, sortOrder } = req.body || {};
  try {
    if (!(await ownsTour(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureTour2Tables();
    const [existing] = await sql`SELECT * FROM tour_steps WHERE id = ${req.params.stepId} AND tour_id = ${req.params.id}`;
    if (!existing) return res.status(404).json({ error: 'Step not found' });
    const [step] = await sql`
      UPDATE tour_steps SET
        title        = ${title === undefined ? existing.title : title},
        description  = ${description === undefined ? existing.description : description},
        hotspots     = ${JSON.stringify(hotspots === undefined ? (existing.hotspots || []) : (hotspots || []))}::jsonb,
        step_type    = ${stepType === undefined ? (existing.step_type || 'screen') : (STEP_TYPES.includes(stepType) ? stepType : 'screen')},
        prompt       = ${prompt === undefined ? (existing.prompt || '') : prompt},
        choices      = ${JSON.stringify(choices === undefined ? (existing.choices || []) : (choices || []))}::jsonb,
        persona      = ${persona === undefined ? (existing.persona || '') : persona},
        next_step_id = ${nextStepId === undefined ? existing.next_step_id : (nextStepId || null)},
        sort_order   = ${sortOrder === undefined ? existing.sort_order : Number(sortOrder)}
      WHERE id = ${req.params.stepId} AND tour_id = ${req.params.id}
      RETURNING *`;
    res.json(step);
  } catch (err) {
    console.error('PATCH tour step error:', err);
    res.status(500).json({ error: 'Failed to update step: ' + (err.message || String(err)) });
  }
});

app.delete('/api/tours/:id/steps/:stepId', requireAuth, async (req, res) => {
  try {
    if (!(await ownsTour(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await sql`DELETE FROM tour_steps WHERE id = ${req.params.stepId} AND tour_id = ${req.params.id}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE tour step error:', err);
    res.status(500).json({ error: 'Failed to delete step' });
  }
});

// Writes a caption for a screenshot. Uses Anthropic when a key is present.
app.post('/api/tours/:id/steps/:stepId/ai-describe', requireAuth, async (req, res) => {
  try {
    if (!(await ownsTour(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureTourTables();
    const [step] = await sql`SELECT * FROM tour_steps WHERE id = ${req.params.stepId} AND tour_id = ${req.params.id}`;
    if (!step) return res.status(404).json({ error: 'Step not found' });
    const [tour] = await sql`SELECT title FROM tours WHERE id = ${req.params.id}`;

    let title = step.title || 'This step';
    let description = step.description;
    if (process.env.ANTHROPIC_API_KEY && step.image_url) {
      try {
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
            max_tokens: 300,
            messages: [{
              role: 'user',
              content: [
                { type: 'image', source: { type: 'url', url: step.image_url } },
                { type: 'text', text: `This is one screen in a product tour called "${(tour && tour.title) || 'Product tour'}". Write a short step title (under 6 words) and one sentence describing what the user does on this screen. Return JSON only: {"title":"...","description":"..."} — no other text, and claim nothing you cannot see in the image.` },
              ],
            }],
          }),
        });
        if (r.ok) {
          const d = await r.json();
          const text = (d.content || []).map(b => b.text || '').join('').trim();
          const m = text.match(/\{[\s\S]*\}/);
          if (m) {
            const parsed = JSON.parse(m[0]);
            if (parsed.title) title = parsed.title;
            if (parsed.description) description = parsed.description;
          }
        } else {
          console.error('ai-describe Anthropic error', r.status);
        }
      } catch (e) { console.error('ai-describe failed:', e.message); }
    }
    if (!description) {
      return res.status(400).json({ error: 'Set ANTHROPIC_API_KEY on the server to auto-describe steps.' });
    }
    const [updated] = await sql`
      UPDATE tour_steps SET title = ${title}, description = ${description}
      WHERE id = ${req.params.stepId} RETURNING *`;
    res.json(updated);
  } catch (err) {
    console.error('ai-describe error:', err);
    res.status(500).json({ error: 'Failed to describe step: ' + (err.message || String(err)) });
  }
});

app.get('/api/tours/:id/embed', requireAuth, async (req, res) => {
  // Only hand out a snippet for a tour this organization owns, and use the
  // request host rather than a hardcoded fallback domain.
  const [tour] = await sql`
    SELECT id FROM tours
    WHERE id::text = ${String(req.params.id)} AND org_id::text = ${String(req.user.orgId)}`
    .catch(() => []);
  if (!tour) return res.status(404).json(DENY);
  const base = shareBase(req);
  res.json({
    snippet: `<iframe src="${base}/embed/tour/${req.params.id}" width="100%" height="620" style="border:0;border-radius:12px" loading="lazy"></iframe>`,
    url: `${base}/embed/tour/${req.params.id}`,
  });
});

// Public read for the prospect-facing share page.
app.get('/api/public/tours/:id', async (req, res) => {
  try {
    await ensureTourTables();
    const [tour] = await sql`SELECT id, title FROM tours WHERE id = ${req.params.id}`;
    if (!tour) return res.status(404).json({ error: 'Tour not found' });
    const steps = await sql`
      SELECT id, image_url, title, description, hotspots FROM tour_steps
      WHERE tour_id = ${tour.id} ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
    res.json({ ...tour, steps });
  } catch (err) {
    console.error('public tour error:', err);
    res.status(500).json({ error: 'Failed to load tour' });
  }
});

// ── PARTNER PLAN ──────────────────────────────────────────────────────────────
// The deal checklist the rep and the champion run together. Nested, and either
// side can tick items, add notes, or add steps of their own.
async function ensurePlanTables() {
  return runOnce('ensurePlanTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS partner_plan (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id TEXT NOT NULL,
    parent_id UUID,
    title TEXT NOT NULL,
    note TEXT DEFAULT '',
    status TEXT DEFAULT 'todo',
    owner TEXT DEFAULT 'both',
    due_date DATE,
    sort_order INT DEFAULT 0,
    added_by TEXT DEFAULT 'rep',
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS partner_plan_board_idx ON partner_plan (board_id)`.catch(() => {});
  });
}

// The standard enterprise path to signature. Seeded per board, then edited.
const PARTNER_PLAN_TEMPLATE = [
  { t: 'Schedule 15-minute weekly meeting', o: 'both' },
  { t: 'Identify use case & agreed problem statement', o: 'both',
    k: [{ t: 'Problems we solve', f: true }] },
  { t: 'Share demo resources with the team', o: 'buyer' },
  { t: 'Meet with key stakeholders', o: 'both' },
  { t: 'Identify compelling event / decision timeline', o: 'both', k: [
      { t: 'Mutually agreed signature date', f: true },
      { t: 'Need to solve the problem by a set date' },
      { t: 'Sales kick-off / company kick-off / onsite' },
      { t: 'Corporate initiative timeline' },
      { t: 'Fiscal quarter or year end' },
      { t: 'Aligns with budget cycle' },
  ] },
  { t: 'Integration requirements', o: 'buyer' },
  { t: 'Collaborate on business case', o: 'both' },
  { t: 'Scope potential users for proposal', o: 'both' },
  { t: 'Deliver business case, ROI and proposal to exec team', o: 'buyer' },
  { t: 'Introduce implementation process & CSM', o: 'rep' },
  { t: 'Procurement process', o: 'buyer', k: [
      { t: 'Legal review \u2014 MSA' },
      { t: 'Legal review \u2014 DPA' },
      { t: 'InfoSec review \u2014 questionnaire' },
      { t: 'InfoSec review \u2014 SOC 2 (MNDA required)' },
      { t: 'InfoSec review \u2014 privacy & GDPR' },
      { t: 'InfoSec review \u2014 integrations' },
      { t: 'Admin \u2014 new vendor setup' },
      { t: 'Admin \u2014 PO raised' },
      { t: 'Admin \u2014 procurement contact', f: true },
  ] },
  { t: 'Budget', o: 'buyer', k: [
      { t: 'Determine budget centre', f: true },
      { t: 'Submitted for budget approval' },
      { t: 'Budget approved' },
  ] },
  { t: 'Sign agreement', o: 'both', k: [
      { t: 'MSA signed' },
      { t: 'DPA signed' },
      { t: 'SOW signed' },
  ] },
];

async function seedPartnerPlan(boardId) {
  await ensurePlanTables();
  const bid = String(boardId);
  const [existing] = await sql`SELECT COUNT(*)::int AS c FROM partner_plan WHERE board_id = ${bid}`;
  if (existing && existing.c > 0) return false;   // never overwrite an edited plan
  let order = 0;
  for (const step of PARTNER_PLAN_TEMPLATE) {
    const [parent] = await sql`
      INSERT INTO partner_plan (board_id, title, owner, sort_order, added_by)
      VALUES (${bid}, ${step.t}, ${step.o || 'both'}, ${order++}, 'template')
      RETURNING id`;
    let sub = 0;
    for (const child of (step.k || [])) {
      await sql`
        INSERT INTO partner_plan (board_id, parent_id, title, owner, sort_order, added_by, status)
        VALUES (${bid}, ${parent.id}, ${child.t}, ${step.o || 'both'}, ${sub++}, 'template',
                ${child.f ? 'field' : 'todo'})`.catch(() => {});
    }
  }
  return true;
}

function nestPlan(rows) {
  const byId = {};
  rows.forEach(r => { byId[r.id] = { ...r, children: [] }; });
  const roots = [];
  rows.forEach(r => {
    if (r.parent_id && byId[r.parent_id]) byId[r.parent_id].children.push(byId[r.id]);
    else roots.push(byId[r.id]);
  });
  const sort = a => { a.sort((x, y) => (x.sort_order - y.sort_order)); a.forEach(n => sort(n.children)); };
  sort(roots);
  return roots;
}

function planProgress(rows) {
  const actionable = rows.filter(r => r.status !== 'field' && r.status !== 'na');
  const done = actionable.filter(r => r.status === 'done').length;
  return { done, total: actionable.length,
           pct: actionable.length ? Math.round((done / actionable.length) * 100) : 0 };
}

async function loadPlan(boardId) {
  await ensurePlanTables();
  const rows = await sql`
    SELECT * FROM partner_plan WHERE board_id = ${String(boardId)}
    ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
  return { items: nestPlan(rows), progress: planProgress(rows), count: rows.length };
}

// ── rep side ──
app.get('/api/boards/:id/plan', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT id FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    res.json(await loadPlan(await planKeyFor(board.id)));
  } catch (err) {
    console.error('plan load error:', err);
    res.status(500).json({ error: 'Failed to load plan: ' + (err.message || String(err)) });
  }
});

app.post('/api/boards/:id/plan/seed', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT id FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    const key = await planKeyFor(board.id);
    const seeded = await seedPartnerPlan(key);
    res.json({ seeded, ...(await loadPlan(key)) });
  } catch (err) {
    console.error('plan seed error:', err);
    res.status(500).json({ error: 'Failed to create plan: ' + (err.message || String(err)) });
  }
});

app.post('/api/boards/:id/plan', requireAuth, async (req, res) => {
  const { title, parentId, owner, dueDate, note } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    await ensurePlanTables();
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const planKey = await planKeyFor(req.params.id);
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM partner_plan
      WHERE board_id = ${planKey}
        AND parent_id IS NOT DISTINCT FROM ${parentId || null}`;
    const [item] = await sql`
      INSERT INTO partner_plan (board_id, parent_id, title, owner, due_date, note, sort_order, added_by)
      VALUES (${planKey}, ${parentId || null}, ${title}, ${owner || 'both'},
              ${dueDate || null}, ${note || ''}, ${next}, 'rep')
      RETURNING *`;
    res.json(item);
  } catch (err) {
    console.error('plan add error:', err);
    res.status(500).json({ error: 'Failed to add step: ' + (err.message || String(err)) });
  }
});

async function patchPlanItem(id, body) {
  const { status, note, dueDate, owner, title } = body || {};
  const [existing] = await sql`SELECT * FROM partner_plan WHERE id = ${id}`;
  if (!existing) return null;
  const [item] = await sql`
    UPDATE partner_plan SET
      status   = ${status === undefined ? existing.status : status},
      note     = ${note === undefined ? existing.note : note},
      due_date = ${dueDate === undefined ? existing.due_date : (dueDate || null)},
      owner    = ${owner === undefined ? existing.owner : owner},
      title    = ${title === undefined ? existing.title : title},
      completed_at = ${status === 'done' ? new Date().toISOString() : (status === undefined ? existing.completed_at : null)}
    WHERE id = ${id} RETURNING *`;
  return item;
}

app.patch('/api/boards/:id/plan/:itemId', requireAuth, async (req, res) => {
  try {
    if (!(await ownsPlanItem(req.user.orgId, req.params.itemId))) return res.status(404).json(DENY);
    const item = await patchPlanItem(req.params.itemId, req.body);
    if (!item) return res.status(404).json({ error: 'Step not found' });
    res.json(item);
  } catch (err) {
    console.error('plan patch error:', err);
    res.status(500).json({ error: 'Failed to update step: ' + (err.message || String(err)) });
  }
});

app.delete('/api/boards/:id/plan/:itemId', requireAuth, async (req, res) => {
  try {
    if (!(await ownsPlanItem(req.user.orgId, req.params.itemId))) return res.status(404).json(DENY);
    const key = await planKeyFor(req.params.id);
    // Scope the child delete too: parent_id alone reaches into any organisation.
    await sql`DELETE FROM partner_plan WHERE parent_id = ${req.params.itemId} AND board_id = ${key}`.catch(() => {});
    await sql`DELETE FROM partner_plan WHERE id = ${req.params.itemId} AND board_id = ${key}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove step' });
  }
});

// ── buyer side: the champion owns this too ──
app.get('/api/share/:token/plan', async (req, res) => {
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    res.json(await loadPlan(await planKeyFor(board.id)));
  } catch (err) {
    console.error('share plan error:', err);
    res.status(500).json({ error: 'Failed to load plan' });
  }
});

app.patch('/api/share/:token/plan/:itemId', async (req, res) => {
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    const [owned] = await sql`
      SELECT id, title FROM partner_plan WHERE id = ${req.params.itemId} AND board_id = ${await planKeyFor(board.id)}`;
    if (!owned) return res.status(404).json({ error: 'Step not found' });
    // The buyer may tick and annotate, not retitle or reassign.
    const item = await patchPlanItem(req.params.itemId, {
      status: req.body && req.body.status,
      note: req.body && req.body.note,
    });
    // The champion moving the plan is the signal the rep most wants in the CRM.
    if (item && req.body && req.body.status) {
      await logActivity({ boardId: board.id, kind: 'plan_' + (req.body.status === 'done' ? 'completed' : 'reopened'),
        title: `Champion ${req.body.status === 'done' ? 'completed' : 'reopened'}: ${owned.title}`,
        body: item.note || '', payload: { step: owned.title, status: req.body.status } });
    }
    res.json(item);
  } catch (err) {
    console.error('share plan patch error:', err);
    res.status(500).json({ error: 'Failed to update step' });
  }
});

app.post('/api/share/:token/plan', async (req, res) => {
  const { title, parentId } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    await ensurePlanTables();
    const planKey = await planKeyFor(board.id);
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM partner_plan
      WHERE board_id = ${planKey} AND parent_id IS NOT DISTINCT FROM ${parentId || null}`;
    const [item] = await sql`
      INSERT INTO partner_plan (board_id, parent_id, title, owner, sort_order, added_by)
      VALUES (${planKey}, ${parentId || null}, ${title}, 'buyer', ${next}, 'buyer')
      RETURNING *`;
    await logActivity({ boardId: board.id, kind: 'plan_added',
      title: `Champion added a step: ${title}`, payload: { step: title } });
    res.json(item);
  } catch (err) {
    console.error('share plan add error:', err);
    res.status(500).json({ error: 'Failed to add step: ' + (err.message || String(err)) });
  }
});

// ── PER-VIEWER TRACKING ───────────────────────────────────────────────────────
// Everything below (engagement meter, alignment map, signal library, buyer
// groups) needs to know WHO did WHAT. Ratings used to be stored once per board
// and watch time was a single global number per video, so neither was possible.
async function ensureViewerTables() {
  return runOnce('ensureViewerTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS board_viewers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id TEXT NOT NULL,
    viewer_key TEXT NOT NULL,
    name TEXT,
    email TEXT,
    role TEXT,
    source TEXT DEFAULT 'direct',
    forwarded_by TEXT,
    first_seen TIMESTAMPTZ DEFAULT NOW(),
    last_seen TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS board_viewers_key_uniq
            ON board_viewers (board_id, viewer_key)`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS viewer_ratings (
    viewer_id UUID NOT NULL,
    video_id TEXT NOT NULL,
    signal TEXT NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS viewer_ratings_uniq
            ON viewer_ratings (viewer_id, video_id)`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS watch_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id TEXT NOT NULL,
    viewer_id UUID,
    video_id TEXT NOT NULL,
    seconds INT DEFAULT 0,
    duration INT DEFAULT 0,
    pct INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS watch_events_board_idx ON watch_events (board_id)`.catch(() => {});
  // One row per play session. Without this, reporting progress every few
  // seconds would insert dozens of rows per view and make a single continuous
  // watch look like dozens of rewatches.
  await sql`ALTER TABLE watch_events ADD COLUMN IF NOT EXISTS session_key TEXT`.catch(() => {});
  // A 20-character bitmap of which 5% slices of the video were actually
  // played. Without it a "heatmap" can only be drawn as filled-up-to-furthest,
  // which hides the skipping it exists to reveal.
  await sql`ALTER TABLE watch_events ADD COLUMN IF NOT EXISTS segments TEXT`.catch(() => {});
  await sql`ALTER TABLE watch_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`.catch(() => {});
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS watch_events_session_uniq
            ON watch_events (board_id, video_id, session_key)
            WHERE session_key IS NOT NULL`.catch(() => {});
  // This has to be created before it is altered. It wasn't, so on a fresh
  // database both ALTERs failed, the forward endpoint then created the table
  // without these two columns, and every forward insert failed silently.
  await sql`CREATE TABLE IF NOT EXISTS board_forwards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id UUID NOT NULL,
    forwarded_by_email TEXT,
    forwarded_to_email TEXT NOT NULL,
    role TEXT,
    note TEXT,
    forward_token TEXT,
    video_ids JSONB DEFAULT '[]'::jsonb,
    viewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`ALTER TABLE board_forwards ADD COLUMN IF NOT EXISTS forward_token TEXT`.catch(() => {});
  await sql`ALTER TABLE board_forwards ADD COLUMN IF NOT EXISTS video_ids JSONB DEFAULT '[]'::jsonb`.catch(() => {});
  // Where the share came from: gmail, outlook, sms or api.
  await sql`ALTER TABLE board_forwards ADD COLUMN IF NOT EXISTS source TEXT`.catch(() => {});
  });
}

// Resolve (or create) the viewer behind a request. viewerKey is a random id the
// share page keeps in localStorage; fwd is the token from a forwarded link.
async function resolveViewer(boardId, { viewerKey, fwd, name, email, role }) {
  if (!viewerKey) return null;
  await ensureViewerTables();
  const bid = String(boardId);

  let fwdRow = null;
  if (fwd) {
    const [f] = await sql`SELECT * FROM board_forwards WHERE forward_token = ${fwd}`.catch(() => []);
    if (f) {
      fwdRow = f;
      // First open of a forwarded link — stamp it so the rep sees it landed.
      if (!f.viewed_at) {
        await sql`UPDATE board_forwards SET viewed_at = NOW() WHERE id = ${f.id}`.catch(() => {});
      }
    }
  }

  const [existing] = await sql`
    SELECT * FROM board_viewers WHERE board_id = ${bid} AND viewer_key = ${viewerKey}`.catch(() => []);
  if (existing) {
    await sql`UPDATE board_viewers SET last_seen = NOW(),
      name  = COALESCE(${name || null}, name),
      email = COALESCE(${email || null}, email),
      role  = COALESCE(${role || null}, role)
      WHERE id = ${existing.id}`.catch(() => {});
    return existing;
  }

  const [created] = await sql`
    INSERT INTO board_viewers (board_id, viewer_key, name, email, role, source, forwarded_by)
    VALUES (${bid}, ${viewerKey},
            ${name || (fwdRow ? null : null)},
            ${email || (fwdRow ? fwdRow.forwarded_to_email : null)},
            ${role || (fwdRow ? fwdRow.role : null)},
            ${fwdRow ? 'forward' : 'direct'},
            ${fwdRow ? fwdRow.forwarded_by_email : null})
    RETURNING *`.catch(() => []);
  return created || null;
}

// Engagement = how much of the board this viewer actually watched, 0-100.
// Deliberately simple so the number is explainable to a rep and to a buyer.
function engagementScore(watchedSeconds, availableSeconds) {
  if (!availableSeconds || availableSeconds <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((watchedSeconds / availableSeconds) * 100)));
}

// Cold starts red and warms toward green, so a row that needs attention looks
// like it needs attention rather than looking merely absent.
function engagementBand(score) {
  if (score >= 70) return { label: 'Highly engaged', color: '#22c55e' };
  if (score >= 45) return { label: 'Engaged',        color: '#a3e635' };
  if (score >= 20) return { label: 'Warming up',     color: '#f59e0b' };
  if (score > 0)   return { label: 'Just started',   color: '#f97316' };
  return { label: 'Not opened',   color: '#ef4444' };
}

// Per-viewer watch totals for a board: best pct seen per video, summed.
async function boardWatchByViewer(boardId) {
  return await sql`
    SELECT viewer_id, video_id, MAX(seconds) AS seconds, MAX(pct) AS pct
    FROM watch_events WHERE board_id = ${String(boardId)}
    GROUP BY viewer_id, video_id`.catch(() => []);
}

// ── IDENTIFY: who is watching (the welcome step) ──────────────────────────────
app.post('/api/share/:token/identify', publicLimit, async (req, res) => {
  try {
    const { viewerKey, fwd, name, email, role, claimViewerId } = req.body || {};
    if (!viewerKey) return res.status(400).json({ error: 'viewerKey required' });
    const [board] = await sql`SELECT * FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Demo not found' });
    await ensureViewerTables();

    // Someone typing their own address into "I'm new here" is the other way
    // into a demo, so the same rule applies. A colleague who arrived through a
    // forward was already checked when that forward was sent.
    if (email && !fwd) {
      const policy = await domainPolicy(board);
      const verdict = domainAllows(policy, email);
      if (!verdict.ok) {
        await logActivity({ boardId: board.id, kind: 'access_blocked',
          title: `Access from outside ${policy.anchor || 'the company'} blocked`,
          body: `${email} tried to open this demo.`,
          payload: { email, domain: verdict.domain || '' } }).catch(() => {});
        return res.status(403).json({ error: verdict.error, blocked: true, allowed: policy.allowed });
      }
    }

    // "That's me" — claim an existing person on this board rather than duplicating them.
    if (claimViewerId) {
      const [existing] = await sql`
        SELECT * FROM board_viewers WHERE id = ${claimViewerId} AND board_id = ${String(board.id)}`.catch(() => []);
      if (existing) {
        await sql`UPDATE board_viewers SET viewer_key = ${viewerKey}, last_seen = NOW()
                  WHERE id = ${existing.id}`.catch(() => {});
        return res.json({ ok: true, viewer: { ...existing, viewer_key: viewerKey } });
      }
    }

    const viewer = await resolveViewer(board.id, { viewerKey, fwd, name, email, role });
    if (viewer && (name || email || role)) {
      await sql`UPDATE board_viewers SET
        name  = COALESCE(${name || null}, name),
        email = COALESCE(${email || null}, email),
        role  = COALESCE(${role || null}, role),
        last_seen = NOW()
        WHERE id = ${viewer.id}`.catch(() => {});
    }
    // A new name on the demo is a new stakeholder for the CRM.
    if (viewer && (name || email)) {
      await logActivity({ boardId: board.id, kind: 'stakeholder',
        title: `New viewer: ${name || email}`,
        body: [role ? `Role: ${role}` : '', email || ''].filter(Boolean).join(' · '),
        payload: { name: name || '', email: email || '', role: role || '', source: viewer.source || '' } });
    }
    res.json({ ok: true, viewer });
  } catch (err) {
    console.error('identify error:', err);
    res.status(500).json({ error: 'Failed to record viewer: ' + (err.message || String(err)) });
  }
});

// ── TRAFFIC LIGHTS: prospect marks each video green / yellow / red ───────────
app.post('/api/share/:token/ratings', async (req, res) => {
  try {
    const { ratings, viewerKey, fwd } = req.body || {};
    if (!ratings || typeof ratings !== 'object') {
      return res.status(400).json({ error: 'ratings object required' });
    }
    const clean = {};
    for (const [videoId, signal] of Object.entries(ratings)) {
      if (['green', 'yellow', 'red'].includes(signal)) clean[String(videoId)] = signal;
    }
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Demo not found' });

    const viewer = await resolveViewer(board.id, { viewerKey, fwd });
    if (viewer) {
      // Replace this viewer's picks only — never anyone else's.
      await sql`DELETE FROM viewer_ratings WHERE viewer_id = ${viewer.id}`.catch(() => {});
      for (const [videoId, signal] of Object.entries(clean)) {
        await sql`INSERT INTO viewer_ratings (viewer_id, video_id, signal)
                  VALUES (${viewer.id}, ${videoId}, ${signal})`.catch(() => {});
      }
    }
    // Keep the legacy board-level copy in step for the first/primary recipient.
    const [recipient] = await sql`
      SELECT id FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1`.catch(() => []);
    if (recipient && (!viewer || viewer.source !== 'forward')) {
      await sql`UPDATE recipients SET ratings = ${JSON.stringify(clean)}::jsonb WHERE id = ${recipient.id}`.catch(() => {});
    }
    const greens = Object.entries(clean).filter(([, s]) => s === 'green').length;
    const reds = Object.entries(clean).filter(([, s]) => s === 'red').length;
    if (Object.keys(clean).length) {
      await logActivity({ boardId: board.id, kind: 'priorities',
        title: 'Buyer set their priorities',
        body: `${greens} must-see, ${reds} not relevant, out of ${Object.keys(clean).length} rated.`,
        payload: { ratings: clean, greens, reds } });
    }
    res.json({ ok: true, saved: Object.keys(clean).length });
  } catch (err) {
    console.error('ratings save error:', err);
    res.status(500).json({ error: 'Failed to save ratings: ' + (err.message || String(err)) });
  }
});

// ── FORWARD (internal sharing) ──
app.post('/api/share/:token/forward', contactLimit, async (req, res) => {
  // Validate before answering. The old version replied "ok" immediately, so a
  // rejected or failed forward still looked like a success to the sender.
  const { email, role, note, videoIds, fromName, fromEmail } = req.body || {};
  if (!email) return res.status(400).json({ error: 'An email address is needed' });

  let board;
  try {
    await ensureViewerTables().catch(() => {});
    const [b] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name, o.name as org_name
      FROM boards b
      LEFT JOIN users u ON u.id::text = b.created_by::text
      LEFT JOIN organizations o ON o.id::text = b.org_id::text
      WHERE b.share_token = ${req.params.token}
    `;
    if (!b) return res.status(404).json({ error: 'Demo not found' });
    board = b;

    // The domain rule, enforced here rather than hinted at in the UI.
    const policy = await domainPolicy(board);
    const verdict = domainAllows(policy, email);
    if (!verdict.ok) {
      await logActivity({ boardId: board.id, kind: 'share_blocked',
        title: `Share outside ${policy.anchor || 'the company'} blocked`,
        body: `${fromEmail || 'Someone'} tried to forward this to ${email}.`,
        payload: { to: email, from: fromEmail || '', domain: verdict.domain || '' } }).catch(() => {});
      return res.status(403).json({ error: verdict.error, blocked: true, allowed: policy.allowed });
    }
  } catch (err) {
    console.error('forward validation error:', err);
    return res.status(500).json({ error: 'Could not send that right now' });
  }

  res.json({ ok: true });   // accepted — the email itself goes out behind this

  try {
    const forwardToken = crypto.randomBytes(9).toString('hex');

    // The table and its columns are owned by ensureViewerTables, called above.
    await sql`INSERT INTO board_forwards (board_id, forwarded_by_email, forwarded_to_email, role, note, forward_token, video_ids)
      VALUES (${board.id}, ${fromEmail || null}, ${email}, ${role || null}, ${note || null},
              ${forwardToken}, ${JSON.stringify(Array.isArray(videoIds) ? videoIds : [])}::jsonb)
    `.catch(async (e) => {
      console.error('forward insert failed:', e.message);
      // Last resort so the share is never lost, even on an odd legacy table.
      await sql`INSERT INTO board_forwards (board_id, forwarded_by_email, forwarded_to_email, role, note)
                VALUES (${board.id}, ${fromEmail || null}, ${email}, ${role || null}, ${note || null})`
        .catch(e2 => console.error('forward fallback insert failed too:', e2.message));
    });

    // Carries the forward token so we know who this is and what they were sent.
    const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}?fwd=${forwardToken}`;
    const roleLabel = {boss:'your boss',it:'your IT / Security team',finance:'your finance team',colleague:'a colleague'}[role] || 'a colleague';
    const senderName = fromName || board.recipient_name || 'Your colleague';
    const noteHtml = note ? `<p style="background:#f9f9f9;border-left:3px solid #6C63FF;padding:10px 14px;border-radius:0 8px 8px 0;font-style:italic;">${note}</p>` : '';

    // Email the forwarded-to person
    await sendEmail({
      to: email,
      subject: `${senderName} shared a demo with you`,
      html: `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto;">
          <h2 style="color:#6C63FF;">👋 You've been invited to watch a demo</h2>
          <p><strong>${senderName}</strong> thought you should see this — ${roleLabel === 'a colleague' ? "they'd love your input before moving forward" : `they're sharing it with ${roleLabel}`}.</p>
          ${noteHtml}
          <div style="margin:24px 0;">
            <a href="${shareUrl}" style="background:#6C63FF;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px;">Watch the Demo →</a>
          </div>
          <p style="color:#6b7280;font-size:12px;">Takes about 10 minutes. No login required.</p>
        </div>`
    }).catch(()=>{});

    // Notify the rep
    await sendEmail({
      to: board.rep_email,
      subject: `🔗 ${senderName || 'Your prospect'} just shared your demo internally`,
      html: `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto;">
          <h2 style="color:#6C63FF;">🏆 Your demo is spreading</h2>
          <p><strong>${board.prospect_org || board.title}</strong> — your demo was just forwarded to <strong>${email}</strong>${role ? ` (${roleLabel})` : ''}.</p>
          ${note ? `<p>They added a note: <em>"${note}"</em></p>` : ''}
          <p style="color:#6b7280;">This is a great buying signal — consider reaching out to ${email} directly.</p>
        </div>`
    }).catch(()=>{});

  } catch (e) { console.error('forward error', e); }
});

// Get forwards for a board (for dashboard analytics)
app.get('/api/boards/:id/forwards', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    // This handler used to re-declare board_forwards itself, without the
    // forward_token, video_ids and source columns the rest of the code writes.
    // On a fresh database it won the race and created the short table.
    await ensureViewerTables();
    const rows = await sql`
      SELECT * FROM board_forwards WHERE board_id::text = ${String(req.params.id)} ORDER BY created_at DESC
    `.catch(e => { console.error('forwards read failed:', e.message); return []; });
    res.json(rows);
  } catch (e) {
    console.error('forwards error:', e);
    res.json([]);
  }
});

// board_qa used to be created inside both QA handlers, so every question
// request paid for a CREATE TABLE round trip.
async function ensureQaTable() {
  return runOnce('ensureQaTable', async () => {
    await sql`CREATE TABLE IF NOT EXISTS board_qa (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id TEXT NOT NULL, question TEXT NOT NULL,
      asker_name TEXT, asker_email TEXT,
      answer TEXT, answered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    // So the rep can tell which member of the buying group asked.
    await sql`ALTER TABLE board_qa ADD COLUMN IF NOT EXISTS viewer_id UUID`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS board_qa_board_idx ON board_qa (board_id)`.catch(() => {});
  });
}

// The rep's view. This was wide open: anyone holding a board id could read
// every question along with the asker's email address.
app.get('/api/boards/:id/qa', requireAuth, async (req, res) => {
  try {
    await ensureQaTable();
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const qs = await sql`
      SELECT q.*, bv.name AS viewer_name, bv.email AS viewer_email
      FROM board_qa q
      LEFT JOIN board_viewers bv ON bv.id = q.viewer_id
      WHERE q.board_id::text = ${String(req.params.id)}
      ORDER BY q.created_at ASC`.catch(() => []);
    res.json(qs);
  } catch (err) {
    console.error('board qa read error:', err);
    res.json([]);
  }
});

// The prospect's view, reached by share token rather than board id, and
// without anyone's email address in it.
app.get('/api/share/:token/qa', async (req, res) => {
  try {
    await ensureQaTable();
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.json([]);
    const qs = await sql`
      SELECT id, question, asker_name, answer, answered_at, created_at
      FROM board_qa WHERE board_id::text = ${String(board.id)}
      ORDER BY created_at ASC`.catch(() => []);
    res.json(qs);
  } catch (err) {
    console.error('share qa read error:', err);
    res.json([]);
  }
});

app.post('/api/share/:token/qa', publicLimit, async (req, res) => {
  const { question, askerName, askerEmail, viewerKey } = req.body;
  if (!question) return res.status(400).json({ error: 'question required' });
  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b LEFT JOIN users u ON u.id::text = b.created_by::text
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return res.status(404).json({ error: 'Not found' });

    await ensureQaTable();
    const asker = viewerKey
      ? await resolveViewer(board.id, { viewerKey, name: askerName, email: askerEmail }).catch(() => null)
      : null;

    const [qa] = await sql`
      INSERT INTO board_qa (board_id, question, asker_name, asker_email, viewer_id)
      VALUES (${board.id}, ${question}, ${askerName||''}, ${askerEmail||''}, ${asker ? asker.id : null})
      RETURNING *
    `;

    const dashUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/app`;
    sendEmail({
      to: board.rep_email,
      subject: `❓ ${String(askerName||askerEmail||'Your prospect').replace(/[\r\n]+/g,' ').slice(0,80)} asked a question about "${board.title}"`,
      html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
        <div style="font-size:28px;text-align:center;margin-bottom:12px">❓</div>
        <h2 style="margin:0 0 16px;text-align:center">New question on your demo</h2>
        <div style="background:#111118;border:1px solid #1c1c2e;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          <div style="font-size:11px;color:#6b7280;margin-bottom:6px;text-transform:uppercase">From ${esc(askerName)}${askerEmail?' &lt;'+esc(askerEmail)+'&gt;':''}</div>
          <div style="font-size:15px;color:#f0f0ff;line-height:1.5">"${esc(question)}"</div>
        </div>
        <a href="${dashUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700">Answer in Dashboard →</a>
      </div>`
    }).catch(()=>{});

    res.json(qa);
  } catch (err) {
    console.error('qa error:', err);
    res.status(500).json({ error: 'Failed to save question' });
  }
});

app.post('/api/boards/:id/qa/:qid/answer', requireAuth, async (req, res) => {
  const { answer } = req.body;
  if (!answer) return res.status(400).json({ error: 'answer required' });
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const [qa] = await sql`
      UPDATE board_qa SET answer = ${answer}, answered_at = NOW()
      WHERE id::text = ${String(req.params.qid)} AND board_id::text = ${String(req.params.id)}
      RETURNING *, (SELECT share_token FROM boards WHERE id::text = ${String(req.params.id)}) as share_token
    `;
    // Email the prospect their answer
    if (qa?.asker_email) {
      const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${qa.share_token}`;
      sendEmail({
        to: qa.asker_email,
        subject: `Your question was answered ✅`,
        html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
          <h2 style="margin:0 0 16px">Your question was answered</h2>
          <div style="background:#111118;border:1px solid #1c1c2e;border-radius:10px;padding:16px 20px;margin-bottom:12px">
            <div style="font-size:11px;color:#6b7280;margin-bottom:4px">Your question</div>
            <div style="color:#9ca3af;font-size:13px">"${esc(qa.question)}"</div>
          </div>
          <div style="background:#1a2e1a;border:1px solid #2d4a2d;border-radius:10px;padding:16px 20px;margin-bottom:20px">
            <div style="font-size:11px;color:#6b7280;margin-bottom:4px">Answer</div>
            <div style="color:#f0f0ff;font-size:14px;line-height:1.6">${esc(answer)}</div>
          </div>
          <a href="${shareUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700">Go back to your demo →</a>
        </div>`
      }).catch(()=>{});
    }
    res.json(qa);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save answer' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// MUTUAL ACTION PLAN (MAP)
// ═══════════════════════════════════════════════════════════════════════════════

async function ensureBoardMapTable() {
  return runOnce('ensureBoardMapTable', async () => {
    await sql`CREATE TABLE IF NOT EXISTS board_map (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL, title TEXT NOT NULL,
      owner TEXT DEFAULT 'both', due_date DATE,
      done BOOLEAN DEFAULT false, sort_order INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS board_map_board_idx ON board_map (board_id)`.catch(() => {});
  });
}

// This route had no requireAuth but read req.user.orgId, so req.user was
// undefined, the handler threw, and the catch returned an empty list every
// time. Items could be added and never appeared.
app.get('/api/boards/:id/map', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureBoardMapTable();
    const items = await sql`
      SELECT * FROM board_map WHERE board_id::text = ${String(req.params.id)}
      ORDER BY sort_order ASC, created_at ASC`;
    res.json(items);
  } catch (err) {
    console.error('board map read failed:', err);
    res.json([]);
  }
});

app.post('/api/boards/:id/map', requireAuth, async (req, res) => {
  const { title, owner, dueDate } = req.body;
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const [item] = await sql`
      INSERT INTO board_map (board_id, title, owner, due_date)
      VALUES (${req.params.id}, ${title}, ${owner||'both'}, ${dueDate||null})
      RETURNING *
    `;
    res.json(item);
  } catch (err) { res.status(500).json({ error: 'Failed to add MAP item' }); }
});

app.patch('/api/boards/:id/map/:mid', async (req, res) => {
  const { done, title } = req.body;
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const updates = [];
    if (done !== undefined) updates.push(sql`done = ${done}`);
    if (title !== undefined) updates.push(sql`title = ${title}`);
    const [item] = await sql`UPDATE board_map SET done = ${done??false}
      WHERE id = ${req.params.mid} AND board_id = ${req.params.id} RETURNING *`;
    res.json(item);
  } catch (err) { res.status(500).json({ error: 'Failed to update MAP item' }); }
});

app.delete('/api/boards/:id/map/:mid', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await sql`DELETE FROM board_map WHERE id = ${req.params.mid} AND board_id = ${req.params.id}`;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete MAP item' }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// BOARD EXPIRY
// ═══════════════════════════════════════════════════════════════════════════════

app.patch('/api/boards/:id/expiry', requireAuth, async (req, res) => {
  const { expiresAt } = req.body; // ISO date string or null
  try {
    const [board] = await sql`
      UPDATE boards SET expires_at = ${expiresAt||null}
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *
    `;
    res.json(board);
  } catch (err) { res.status(500).json({ error: 'Failed to set expiry' }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRICING REQUEST — prospect requests pricing at end of key video
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/share/:token/pricing-request', contactLimit, async (req, res) => {
  const { askerName, askerEmail, message } = req.body;
  res.json({ ok: true });
  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b LEFT JOIN users u ON u.id::text = b.created_by::text
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return;
    const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
    const dashUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/app`;
    await sendEmail({
      to: board.rep_email,
      subject: `💰 ${String(askerName||askerEmail||'Your prospect').replace(/[\r\n]+/g,' ').slice(0,80)} requested pricing for "${board.title}"`,
      html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
        <div style="font-size:36px;text-align:center;margin-bottom:12px">💰</div>
        <h2 style="margin:0 0 6px;text-align:center">Pricing requested!</h2>
        <p style="color:#9ca3af;text-align:center;margin:0 0 24px">Hot lead — reach out now.</p>
        <div style="background:#111118;border:1px solid #1c1c2e;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          <p><strong>Who:</strong> ${askerName?esc(askerName):'—'} ${askerEmail?'&lt;'+esc(askerEmail)+'&gt;':''}</p>
          <p><strong>Board:</strong> ${board.title}</p>
          <p><strong>Company:</strong> ${board.prospect_org||'—'}</p>
          ${message?`<p><strong>Message:</strong> "${esc(message)}"</p>`:''}
        </div>
        <a href="${dashUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700">Open Dashboard →</a>
      </div>`
    }).catch(()=>{});
  } catch (err) { console.error('pricing-request error:', err); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEMO REQUEST PAGE — self-serve, auto-creates and sends a board
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/demo-request', contactLimit, async (req, res) => {
  const { name, email, company, role, message } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  try {
    // Same as the tour gate: this is our own marketing site, so route it to a
    // named organization rather than whichever one happens to sort first.
    const marketingOrg = process.env.MARKETING_ORG_ID || null;
    if (!marketingOrg) console.warn('MARKETING_ORG_ID not set; using the oldest owner org for this demo request.');
    const [ownerOrg] = await sql`
      SELECT o.id as org_id, u.id as user_id, u.email as rep_email, u.full_name as rep_name
      FROM organizations o JOIN memberships m ON m.org_id = o.id JOIN users u ON u.id = m.user_id
      WHERE m.role = 'owner'
        AND (${marketingOrg}::text IS NULL OR o.id::text = ${marketingOrg}::text)
      ORDER BY o.id ASC LIMIT 1
    `.catch(() => [null]);

    let shareUrl = null;
    if (ownerOrg) {
      const boardId = uuidv4();
      const prospectOrg = company || email.split('@')[1] || 'your company';
      const [board] = await sql`
        INSERT INTO boards (id, org_id, created_by, title, prospect_org, prospect_color, resources)
        VALUES (${boardId}, ${ownerOrg.org_id}, ${ownerOrg.user_id},
                ${name||email} || ' — Demo Request', ${prospectOrg}, '#7C3AED', '[]'::jsonb)
        RETURNING *
      `;
      await sql`INSERT INTO recipients (board_id, name, email, role) VALUES (${boardId}, ${name||''}, ${email.toLowerCase()}, ${role||'Prospect'})`.catch(()=>{});
      shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;

      sendEmail({ to: email, subject: `Your demo is ready 🎬`, html: boardEmailHtml({ recipientName: name||'there', prospectOrg, shareUrl }) }).catch(()=>{});
      sendEmail({
        to: ownerOrg.rep_email,
        subject: `🎯 New demo request: ${name||email}${company?' at '+company:''}`,
        html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
          <h2>New Demo Request 🎯</h2>
          <p><strong>Name:</strong> ${name||'—'}</p><p><strong>Email:</strong> ${email}</p>
          <p><strong>Company:</strong> ${company||'—'}</p><p><strong>Role:</strong> ${role||'—'}</p>
          ${message?`<p><strong>Message:</strong> "${esc(message)}"</p>`:''}
          <p>A DemoBoard was automatically sent to them.</p>
          <a href="${shareUrl}" style="background:#7C3AED;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700;display:inline-block;margin-top:12px">View Their Board →</a>
        </div>`
      }).catch(()=>{});
    }
    res.json({ ok: true, shareUrl });
  } catch (err) {
    console.error('demo-request error:', err);
    res.json({ ok: true });
  }
});

// ── SETTINGS / ORG CONFIG ─────────────────────────────────────────────────────────────
// Integrations (Slack webhook, email notification prefs)
app.get('/api/integrations', requireAuth, async (req, res) => {
  try {
    await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'`.catch(()=>{});
    const [org] = await sql`SELECT settings FROM organizations WHERE id = ${req.user.orgId}`;
    res.json(org?.settings || {});
  } catch (e) { res.status(500).json({ error: 'Failed to load integrations' }); }
});

app.patch('/api/integrations', requireAuth, async (req, res) => {
  try {
    await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'`.catch(()=>{});
    const patch = req.body;
    const [org] = await sql`SELECT settings FROM organizations WHERE id = ${req.user.orgId}`;
    const merged = { ...(org?.settings || {}), ...patch };
    await sql`UPDATE organizations SET settings = ${JSON.stringify(merged)}::jsonb WHERE id = ${req.user.orgId}`;
    res.json(merged);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to save integrations' }); }
});

app.get('/api/org/settings', requireAuth, async (req, res) => {
  try {
    const [org] = await sql`SELECT settings FROM organizations WHERE id = ${req.user.orgId}`;
    res.json(org?.settings || {});
  } catch (e) { res.status(500).json({ error: 'Failed to load settings' }); }
});

app.patch('/api/org/settings', requireAuth, async (req, res) => {
  try {
    await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'`.catch(()=>{});
    const patch = req.body; // partial update
    const [org] = await sql`SELECT settings FROM organizations WHERE id = ${req.user.orgId}`;
    const merged = { ...(org?.settings || {}), ...patch };
    await sql`UPDATE organizations SET settings = ${JSON.stringify(merged)}::jsonb WHERE id = ${req.user.orgId}`;
    res.json({ ok: true, settings: merged });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to save settings' }); }
});

// Unmatched /api routes must return JSON. Falling through to the SPA's HTML
// makes res.json() throw on the client, which hides the real problem.

// ══════════════════════════════════════════════════════════════════════════════
//  DEALS / JOURNEY / CRM SYNC
//  A deal groups several demo boards into one journey. The Partner Plan, the
//  notes and the engagement roll up to the deal, so the rep works in one place
//  and every change queues an activity for the CRM.
// ══════════════════════════════════════════════════════════════════════════════

const DEAL_STAGES = ['discovery', 'demo', 'evaluation', 'business_case', 'procurement', 'closed_won', 'closed_lost'];

async function ensureDealTables() {
  return runOnce('ensureDealTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS deals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id TEXT,
    name TEXT NOT NULL,
    account TEXT DEFAULT '',
    stage TEXT DEFAULT 'discovery',
    amount NUMERIC,
    close_date DATE,
    next_step TEXT DEFAULT '',
    crm_provider TEXT,
    crm_id TEXT,
    crm_synced_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS deals_org_idx ON deals (org_id)`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS deal_id UUID`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS deal_order INT DEFAULT 0`.catch(() => {});

  await sql`CREATE TABLE IF NOT EXISTS deal_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deal_id UUID NOT NULL,
    board_id TEXT,
    author TEXT DEFAULT '',
    body TEXT NOT NULL,
    kind TEXT DEFAULT 'note',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS deal_notes_deal_idx ON deal_notes (deal_id)`.catch(() => {});

  // CRM-agnostic by design. We never speak a vendor's dialect: a connection is
  // either a webhook (any CRM, via Zapier/Make/n8n or your own endpoint) or a
  // plain REST target whose URLs, auth header and field names you supply.
  // The presets in the UI only prefill these same generic fields.
  await sql`CREATE TABLE IF NOT EXISTS crm_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id TEXT,
    label TEXT DEFAULT '',
    mode TEXT DEFAULT 'webhook',
    webhook_url TEXT,
    base_url TEXT,
    deal_path TEXT,
    activity_path TEXT,
    auth_header TEXT DEFAULT 'Authorization',
    auth_value TEXT,
    field_map JSONB DEFAULT '{}'::jsonb,
    active BOOLEAN DEFAULT TRUE,
    last_sync_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  // Written out one by one: the driver takes tagged templates only, and an
  // older connections table from a previous deploy must still pick these up.
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS label TEXT DEFAULT ''`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS mode TEXT DEFAULT 'webhook'`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS webhook_url TEXT`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS base_url TEXT`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS deal_path TEXT`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS activity_path TEXT`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS auth_header TEXT DEFAULT 'Authorization'`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS auth_value TEXT`.catch(() => {});
  await sql`ALTER TABLE crm_connections ADD COLUMN IF NOT EXISTS field_map JSONB DEFAULT '{}'::jsonb`.catch(() => {});
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS crm_connections_org_uniq ON crm_connections (org_id)`.catch(() => {});

  await sql`CREATE TABLE IF NOT EXISTS crm_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id TEXT,
    deal_id UUID,
    board_id TEXT,
    kind TEXT NOT NULL,
    title TEXT DEFAULT '',
    body TEXT DEFAULT '',
    payload JSONB DEFAULT '{}'::jsonb,
    status TEXT DEFAULT 'pending',
    attempts INT DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    synced_at TIMESTAMPTZ
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS crm_events_pending_idx ON crm_events (org_id, status)`.catch(() => {});
  });
}

// The Partner Plan belongs to the deal when the board is part of one, so every
// board in a journey shows the same plan. A standalone board keeps its own.
async function planKeyFor(boardId) {
  if (!boardId) return String(boardId);
  try {
    await ensureDealTables();
    const [b] = await sql`SELECT deal_id FROM boards WHERE id::text = ${String(boardId)}`;
    if (b && b.deal_id) return String(b.deal_id);
  } catch { /* boards.deal_id may not exist yet on a cold database */ }
  return String(boardId);
}

// Queue an activity for the CRM. Never throws: a sync problem must not break
// the action the rep or the buyer just took.
async function logActivity({ orgId, dealId, boardId, kind, title, body, payload }) {
  try {
    await ensureDealTables();
    let did = dealId || null;
    if (!did && boardId) {
      const [b] = await sql`SELECT deal_id FROM boards WHERE id::text = ${String(boardId)}`;
      did = b && b.deal_id ? b.deal_id : null;
    }
    let org = orgId || null;
    if (!org && did) {
      const [d] = await sql`SELECT org_id FROM deals WHERE id = ${did}`;
      org = d ? d.org_id : null;
    }
    await sql`
      INSERT INTO crm_events (org_id, deal_id, board_id, kind, title, body, payload)
      VALUES (${org}, ${did}, ${boardId ? String(boardId) : null}, ${kind},
              ${title || ''}, ${body || ''}, ${JSON.stringify(payload || {})}::jsonb)`;
    if (did) await sql`UPDATE deals SET updated_at = NOW() WHERE id = ${did}`.catch(() => {});
  } catch (err) {
    console.error('logActivity failed (non-fatal):', err.message);
  }
}

async function dealBoards(dealId) {
  const rows = await sql`
    SELECT id, title, prospect_org, share_token, deal_order, created_at, expires_at
    FROM boards WHERE deal_id = ${dealId}
    ORDER BY deal_order, created_at`.catch(() => []);
  return rows;
}

// Engagement across every board in the journey, not just the one being viewed.
async function dealEngagement(dealId) {
  const boards = await dealBoards(dealId);
  if (!boards.length) return { score: 0, band: engagementBand(0), viewers: 0, boards: 0 };
  const ids = boards.map(b => String(b.id));
  const [agg] = await sql`
    SELECT COALESCE(SUM(w.seconds), 0)::int AS watched,
           COUNT(DISTINCT w.viewer_id)::int AS viewers
    FROM watch_events w WHERE w.board_id::text = ANY(${ids})`.catch(() => [{ watched: 0, viewers: 0 }]);
  const [avail] = await sql`
    SELECT COALESCE(SUM(v.duration), 0)::int AS total
    FROM board_videos bv JOIN videos v ON bv.video_id::text = v.id::text
    WHERE bv.board_id::text = ANY(${ids})`.catch(() => [{ total: 0 }]);
  const watched = (agg && agg.watched) || 0;
  const total = (avail && avail.total) || 0;
  const score = engagementScore(watched, total);
  return { score, band: engagementBand(score), viewers: (agg && agg.viewers) || 0, boards: boards.length };
}

// ── DEAL ENDPOINTS ──────────────────────────────────────────────────────────

app.get('/api/deals', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const deals = await sql`
      SELECT d.*, (SELECT COUNT(*)::int FROM boards b WHERE b.deal_id = d.id) AS board_count
      FROM deals d WHERE d.org_id = ${req.user.orgId}
      ORDER BY d.updated_at DESC`;
    await ensureDealStepTables();
    const out = [];
    for (const d of deals) {
      const planRows = await sql`SELECT status FROM partner_plan WHERE board_id = ${String(d.id)}`.catch(() => []);
      const bp = await buyerPlan(d.id).catch(() => null);
      out.push({
        ...d, plan: planProgress(planRows), engagement: await dealEngagement(d.id),
        buyerPlan: bp ? { done: bp.done, doing: bp.doing, total: bp.total, pct: bp.pct,
                          current: bp.current, signatureDate: bp.signatureDate } : null,
      });
    }
    res.json(out);
  } catch (err) {
    console.error('deals list error:', err);
    res.status(500).json({ error: 'Failed to load deals: ' + (err.message || String(err)) });
  }
});

app.post('/api/deals', requireAuth, async (req, res) => {
  const { name, account, stage, amount, closeDate, nextStep } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    await ensureDealTables();
    await ensureRoiTables();
    const [deal] = await sql`
      INSERT INTO deals (org_id, owner_id, name, account, stage, amount, close_date, next_step)
      VALUES (${req.user.orgId}, ${req.user.userId || null}, ${name}, ${account || ''}, ${stage || 'discovery'},
              ${amount || null}, ${closeDate || null}, ${nextStep || ''})
      RETURNING *`;
    await seedPartnerPlan(String(deal.id)).catch(e => console.error('deal plan seed failed:', e.message));
    await logActivity({ orgId: req.user.orgId, dealId: deal.id, kind: 'deal_created',
      title: `Deal created: ${name}`, body: `Stage: ${deal.stage}` });
    res.json(deal);
  } catch (err) {
    console.error('deal create error:', err);
    res.status(500).json({ error: 'Failed to create deal: ' + (err.message || String(err)) });
  }
});

app.get('/api/deals/:id', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const boards = await dealBoards(deal.id);
    const notes = await sql`
      SELECT * FROM deal_notes WHERE deal_id = ${deal.id}
      ORDER BY created_at DESC LIMIT 100`.catch(() => []);
    const pending = await sql`
      SELECT COUNT(*)::int AS c FROM crm_events
      WHERE deal_id = ${deal.id} AND status = 'pending'`.catch(() => [{ c: 0 }]);
    res.json({
      deal, boards, notes,
      plan: await loadPlan(String(deal.id)),
      engagement: await dealEngagement(deal.id),
      pendingSync: (pending[0] && pending[0].c) || 0,
    });
  } catch (err) {
    console.error('deal load error:', err);
    res.status(500).json({ error: 'Failed to load deal: ' + (err.message || String(err)) });
  }
});

app.patch('/api/deals/:id', requireAuth, async (req, res) => {
  const { name, account, stage, amount, closeDate, nextStep } = req.body || {};
  try {
    await ensureDealTables();
    const [before] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!before) return res.status(404).json({ error: 'Deal not found' });
    if (stage && !DEAL_STAGES.includes(stage)) return res.status(400).json({ error: 'Unknown stage' });
    const [deal] = await sql`
      UPDATE deals SET
        name       = COALESCE(${name === undefined ? null : name}, name),
        account    = COALESCE(${account === undefined ? null : account}, account),
        stage      = COALESCE(${stage === undefined ? null : stage}, stage),
        amount     = COALESCE(${amount === undefined ? null : amount}, amount),
        close_date = COALESCE(${closeDate === undefined ? null : closeDate}, close_date),
        next_step  = COALESCE(${nextStep === undefined ? null : nextStep}, next_step),
        updated_at = NOW()
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *`;
    if (stage && stage !== before.stage) {
      await logActivity({ orgId: req.user.orgId, dealId: deal.id, kind: 'stage_changed',
        title: `Stage: ${before.stage} → ${stage}`,
        body: `${deal.name} moved to ${stage}.`, payload: { from: before.stage, to: stage } });
    } else {
      await logActivity({ orgId: req.user.orgId, dealId: deal.id, kind: 'deal_updated',
        title: `Deal updated: ${deal.name}`,
        body: [nextStep ? `Next step: ${nextStep}` : '', amount ? `Amount: ${amount}` : ''].filter(Boolean).join(' · ') });
    }
    res.json(deal);
  } catch (err) {
    console.error('deal update error:', err);
    res.status(500).json({ error: 'Failed to update deal: ' + (err.message || String(err)) });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//  BUYER ENABLEMENT PLAN
//  The buyer's steps, not the seller's pipeline stage. A deal can sit in
//  "Evaluation" for weeks while the buyer has quietly finished requirements
//  and stalled on consensus; this is the view that shows which.
// ══════════════════════════════════════════════════════════════════════════════
const BUYER_STEPS = [
  { key: 'weekly_meeting', label: 'Schedule 15 minute weekly meeting' },
  { key: 'use_case', label: 'Identify use case & agreed problem statement',
    notePrompt: 'Problems we solve' },
  { key: 'share_resources', label: 'Share demo resources with the team' },
  { key: 'stakeholders', label: 'Meet with key stakeholders' },
  { key: 'compelling_event', label: 'Identify compelling event — decision timeline',
    datePrompt: 'Mutually agreed signature date',
    choicePrompt: 'Compelling event',
    choices: ['Need to solve the problem by a date', 'Sales or company kick-off / onsite',
              'Corporate initiative timeline', 'Fiscal quarter or year end',
              'Aligns with budget cycle', 'End of quarter', 'Other'] },
  { key: 'integration_reqs', label: 'Integration requirements' },
  { key: 'business_case', label: 'Collaborate on business case' },
  { key: 'scope_users', label: 'Scope potential users for proposal' },
  { key: 'deliver_case', label: 'Deliver business case, ROI and proposal to exec team' },
  { key: 'implementation', label: 'Introduce implementation process & CSM' },
  { key: 'procurement', label: 'Procurement process', children: [
    { key: 'legal_msa', label: 'Legal review — MSA' },
    { key: 'legal_dpa', label: 'Legal review — DPA' },
    { key: 'infosec_questionnaire', label: 'Information security — questionnaire' },
    { key: 'infosec_soc2', label: 'Information security — SOC 2 (MNDA required)' },
    { key: 'infosec_privacy', label: 'Information security — privacy & GDPR' },
    { key: 'infosec_integrations', label: 'Information security — integrations' },
    { key: 'admin_vendor', label: 'Admin — new vendor setup' },
    { key: 'admin_po', label: 'Admin — PO' },
    { key: 'admin_contact', label: 'Admin — procurement contact' },
  ] },
  { key: 'budget', label: 'Budget', children: [
    { key: 'budget_center', label: 'Determine budget center' },
    { key: 'budget_submitted', label: 'Submitted for budget approval' },
    { key: 'budget_approved', label: 'Budget approved' },
  ] },
  { key: 'sign', label: 'Sign agreement', children: [
    { key: 'sign_msa', label: 'Signature — MSA' },
    { key: 'sign_dpa', label: 'Signature — DPA' },
    { key: 'sign_sow', label: 'Signature — SOW' },
  ] },
];
const STEP_STATUSES = ['todo', 'doing', 'done'];
// Only the things a person actually ticks count toward progress. A parent row
// with children is a heading, so counting it too would weight those sections
// twice over.
const BUYER_LEAF_KEYS = BUYER_STEPS.flatMap(s => s.children ? s.children.map(c => c.key) : [s.key]);
const BUYER_STEP_LABEL = (() => {
  const m = {};
  for (const s of BUYER_STEPS) {
    m[s.key] = s.label;
    for (const c of (s.children || [])) m[c.key] = c.label;
  }
  return m;
})();
const BUYER_STEP_KEYS = new Set(Object.keys(BUYER_STEP_LABEL));

async function ensureDealStepTables() {
  return runOnce('ensureDealStepTables', async () => {
    await sql`CREATE TABLE IF NOT EXISTS deal_steps (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      step_key TEXT NOT NULL,
      status TEXT DEFAULT 'todo',
      note TEXT,
      due_date DATE,
      choice TEXT,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS deal_steps_deal_key_uniq
              ON deal_steps (deal_id, step_key)`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS deal_steps_org_idx ON deal_steps (org_id)`.catch(() => {});
    // A rep who disagrees with a suggestion should not be asked again.
    await sql`ALTER TABLE deal_steps ADD COLUMN IF NOT EXISTS signal_dismissed BOOLEAN DEFAULT false`.catch(() => {});
  });
}

// Rows for one deal, keyed by step, plus the progress leadership reads.
async function buyerPlan(dealId) {
  const rows = await sql`
    SELECT step_key, status, note, due_date, choice, completed_at, signal_dismissed
    FROM deal_steps WHERE deal_id::text = ${String(dealId)}`.catch(() => []);
  const byKey = {};
  for (const r of rows) byKey[r.step_key] = r;
  const done = BUYER_LEAF_KEYS.filter(k => byKey[k] && byKey[k].status === 'done').length;
  const doing = BUYER_LEAF_KEYS.filter(k => byKey[k] && byKey[k].status === 'doing').length;
  const total = BUYER_LEAF_KEYS.length;
  // The furthest section with anything started tells leadership where the
  // buyer actually is, which is not always where the rep says the deal is.
  let current = null;
  for (const s of BUYER_STEPS) {
    const keys = s.children ? s.children.map(c => c.key) : [s.key];
    const touched = keys.some(k => byKey[k] && byKey[k].status !== 'todo');
    const complete = keys.every(k => byKey[k] && byKey[k].status === 'done');
    if (touched && !complete) { current = s.label; break; }
    if (touched && complete) current = s.label;
  }
  const signatureDate = byKey.compelling_event ? byKey.compelling_event.due_date : null;
  const compellingEvent = byKey.compelling_event ? byKey.compelling_event.choice : null;
  return {
    steps: byKey, done, doing, total,
    pct: total ? Math.round((done / total) * 100) : 0,
    current, signatureDate, compellingEvent,
  };
}

// What the buyer has already done, read off the engagement we record anyway.
// These are suggestions with their evidence attached, never ticks: a rep
// confirms them. Inferring a step and silently marking it done would put
// words in the buyer's mouth, which is the opposite of the point.
// A suggestion is only worth showing while the step is untouched and the rep
// has not already waved it away.
function liveSignals(signals, rows) {
  const out = {};
  for (const [key, sig] of Object.entries(signals || {})) {
    const row = rows[key];
    if (row && row.status && row.status !== 'todo') continue;
    if (row && row.signal_dismissed) continue;
    out[key] = sig;
  }
  return out;
}

async function buyerStepSignals(dealId) {
  const out = {};
  try {
    const boards = await dealBoards(dealId);
    if (!boards.length) return out;
    const ids = boards.map(b => String(b.id));

    // 1. Resources shared — a board went out to someone.
    const [rec] = await sql`
      SELECT COUNT(*)::int AS n FROM recipients WHERE board_id::text = ANY(${ids})`.catch(() => [{ n: 0 }]);
    if (rec && rec.n > 0) {
      out.share_resources = {
        suggest: 'done',
        why: `${boards.length} demo${boards.length === 1 ? '' : 's'} sent to ${rec.n} recipient${rec.n === 1 ? '' : 's'}.`,
      };
    }

    // 2. Stakeholders engaged — more than one named person actually watched.
    const viewers = await sql`
      SELECT DISTINCT COALESCE(NULLIF(bv.name,''), bv.email) AS who
      FROM board_viewers bv
      JOIN watch_events w ON w.viewer_id::text = bv.id::text
      WHERE bv.board_id::text = ANY(${ids}) AND COALESCE(bv.name, bv.email) IS NOT NULL
      LIMIT 8`.catch(() => []);
    const names = viewers.map(v => v.who).filter(Boolean);
    const [fwd] = await sql`
      SELECT COUNT(*)::int AS n FROM board_forwards
      WHERE board_id::text = ANY(${ids})`.catch(() => [{ n: 0 }]);
    if (names.length >= 2) {
      out.stakeholders = {
        suggest: 'done',
        why: `${names.length} people have watched: ${names.slice(0, 4).join(', ')}${names.length > 4 ? '…' : ''}.`
             + (fwd && fwd.n ? ` The demo was forwarded ${fwd.n} time${fwd.n === 1 ? '' : 's'}.` : ''),
      };
    } else if (names.length === 1) {
      out.stakeholders = {
        suggest: 'doing',
        why: `Only ${names[0]} has watched so far — this deal is single-threaded.`,
      };
    }

    // 3. Business case — the ROI model has been filled in with real numbers.
    const [roiRow] = await sql`SELECT * FROM deal_roi WHERE deal_id::text = ${String(dealId)}`.catch(() => []);
    if (roiRow) {
      // computeRoi sets `complete` once the inputs add up to a real case.
      const roi = computeRoi(roiRow, null);
      if (roi && roi.complete && roi.annualBenefit > 0) {
        out.business_case = {
          suggest: 'done',
          why: `An ROI model is built: ${roi.annualBenefit.toLocaleString()} a year`
               + (roi.paybackMonths ? `, payback ${roi.paybackMonths} months.` : '.'),
        };
      } else if (roi && roi.annualBenefit > 0) {
        out.business_case = {
          suggest: 'doing',
          why: `An ROI model is started but not complete.`,
        };
      }
    }
  } catch (err) {
    console.error('buyer signals failed:', err);
  }
  return out;
}

// The template on its own, so the panel can show what the plan looks like
// before the first deal exists. An empty screen explains nothing.
app.get('/api/buyer-steps/template', requireAuth, (req, res) => {
  res.json({ template: BUYER_STEPS, total: BUYER_LEAF_KEYS.length });
});

app.get('/api/deals/:id/steps', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    await ensureDealStepTables();
    if (!(await ownsDeal(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const plan = await buyerPlan(req.params.id);
    const signals = await buyerStepSignals(req.params.id);
    res.json({ template: BUYER_STEPS, ...plan, signals: liveSignals(signals, plan.steps) });
  } catch (err) {
    console.error('buyer plan read failed:', err);
    res.status(500).json({ error: 'Could not load the buyer plan' });
  }
});

app.patch('/api/deals/:id/steps/:key', requireAuth, async (req, res) => {
  const key = String(req.params.key);
  const { status, note, dueDate, choice, dismissSignal } = req.body || {};
  if (!BUYER_STEP_KEYS.has(key)) return res.status(400).json({ error: 'Unknown step' });
  if (status !== undefined && !STEP_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Unknown status' });
  }
  try {
    await ensureDealTables();
    await ensureDealStepTables();
    if (!(await ownsDeal(req.user.orgId, req.params.id))) return res.status(404).json(DENY);

    const [before] = await sql`
      SELECT status FROM deal_steps
      WHERE deal_id::text = ${String(req.params.id)} AND step_key = ${key}`.catch(() => []);

    await sql`
      INSERT INTO deal_steps (org_id, deal_id, step_key, status, note, due_date, choice,
                              signal_dismissed, completed_at, updated_at)
      VALUES (${String(req.user.orgId)}, ${String(req.params.id)}, ${key},
              ${status || 'todo'}, ${note === undefined ? null : note},
              ${dueDate || null}, ${choice === undefined ? null : choice},
              ${dismissSignal === true},
              ${status === 'done' ? new Date().toISOString() : null}, NOW())
      ON CONFLICT (deal_id, step_key) DO UPDATE SET
        signal_dismissed = COALESCE(${dismissSignal === undefined ? null : !!dismissSignal}, deal_steps.signal_dismissed),
        status     = COALESCE(${status === undefined ? null : status}, deal_steps.status),
        note       = COALESCE(${note === undefined ? null : note}, deal_steps.note),
        due_date   = COALESCE(${dueDate === undefined ? null : (dueDate || null)}, deal_steps.due_date),
        choice     = COALESCE(${choice === undefined ? null : choice}, deal_steps.choice),
        completed_at = CASE WHEN ${status === undefined ? null : status} = 'done'
                            THEN COALESCE(deal_steps.completed_at, NOW())
                            WHEN ${status === undefined ? null : status} IS NULL THEN deal_steps.completed_at
                            ELSE NULL END,
        updated_at = NOW()`;

    const plan = await buyerPlan(req.params.id);
    // Leadership reads the activity feed, so a step moving is worth recording.
    if (status && (!before || before.status !== status)) {
      const verb = status === 'done' ? 'completed' : status === 'doing' ? 'started' : 'reopened';
      await logActivity({
        orgId: req.user.orgId, dealId: req.params.id, kind: 'buyer_step',
        title: `Buyer step ${verb}: ${BUYER_STEP_LABEL[key]}`,
        body: `${plan.done} of ${plan.total} steps complete.`,
        payload: { key, status, pct: plan.pct },
      }).catch(() => {});
    }
    const signals = await buyerStepSignals(req.params.id);
    res.json({ template: BUYER_STEPS, ...plan, signals: liveSignals(signals, plan.steps) });
  } catch (err) {
    console.error('buyer step update failed:', err);
    res.status(500).json({ error: 'Could not save that step' });
  }
});

app.delete('/api/deals/:id', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    await sql`UPDATE boards SET deal_id = NULL WHERE deal_id = ${deal.id}`.catch(() => {});
    await sql`DELETE FROM deal_steps WHERE deal_id::text = ${String(deal.id)}
              AND org_id::text = ${String(req.user.orgId)}`.catch(() => {});
    await sql`DELETE FROM deals WHERE id = ${deal.id}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('deal delete error:', err);
    res.status(500).json({ error: 'Failed to remove deal: ' + (err.message || String(err)) });
  }
});

// Attach a board to a deal (pass dealId null to detach). Creates the deal when
// given a name instead, so "Create New Demo" can open a journey in one step.
app.post('/api/boards/:id/deal', requireAuth, async (req, res) => {
  const { dealId, newDealName, account } = req.body || {};
  try {
    await ensureDealTables();
    const [board] = await sql`SELECT id, title, prospect_org FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    let did = dealId || null;
    if (!did && newDealName) {
      await ensureRoiTables();
      const [d] = await sql`
        INSERT INTO deals (org_id, owner_id, name, account)
        VALUES (${req.user.orgId}, ${req.user.userId || null}, ${newDealName}, ${account || board.prospect_org || ''})
        RETURNING *`;
      did = d.id;
      await seedPartnerPlan(String(did)).catch(() => {});
      await logActivity({ orgId: req.user.orgId, dealId: did, kind: 'deal_created', title: `Deal created: ${newDealName}` });
    }
    if (did) {
      const [{ next }] = await sql`
        SELECT COALESCE(MAX(deal_order), -1) + 1 AS next FROM boards WHERE deal_id = ${did}`;
      await sql`UPDATE boards SET deal_id = ${did}, deal_order = ${next} WHERE id = ${board.id}`;
      await seedPartnerPlan(String(did)).catch(() => {});
      await logActivity({ orgId: req.user.orgId, dealId: did, boardId: board.id, kind: 'board_added',
        title: `Demo added to journey: ${board.title}` });
    } else {
      await sql`UPDATE boards SET deal_id = NULL WHERE id = ${board.id}`;
    }
    res.json({ ok: true, dealId: did });
  } catch (err) {
    console.error('board deal link error:', err);
    res.status(500).json({ error: 'Failed to link demo: ' + (err.message || String(err)) });
  }
});

app.patch('/api/deals/:id/order', requireAuth, async (req, res) => {
  const { boardIds } = req.body || {};
  if (!Array.isArray(boardIds)) return res.status(400).json({ error: 'boardIds array required' });
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    for (let i = 0; i < boardIds.length; i++) {
      await sql`UPDATE boards SET deal_order = ${i} WHERE id::text = ${String(boardIds[i])} AND deal_id = ${deal.id}`.catch(() => {});
    }
    res.json({ ok: true, boards: await dealBoards(deal.id) });
  } catch (err) {
    console.error('deal reorder error:', err);
    res.status(500).json({ error: 'Failed to reorder: ' + (err.message || String(err)) });
  }
});

// ── NOTES ───────────────────────────────────────────────────────────────────

app.post('/api/deals/:id/notes', requireAuth, async (req, res) => {
  const { body, boardId, kind } = req.body || {};
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'body required' });
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const author = req.user.email || req.user.name || '';
    const [note] = await sql`
      INSERT INTO deal_notes (deal_id, board_id, author, body, kind)
      VALUES (${deal.id}, ${boardId ? String(boardId) : null}, ${author}, ${String(body).trim()}, ${kind || 'note'})
      RETURNING *`;
    await logActivity({ orgId: req.user.orgId, dealId: deal.id, boardId, kind: 'note',
      title: `Note on ${deal.name}`, body: String(body).trim(), payload: { author } });
    res.json(note);
  } catch (err) {
    console.error('note add error:', err);
    res.status(500).json({ error: 'Failed to save note: ' + (err.message || String(err)) });
  }
});

app.delete('/api/deals/:id/notes/:noteId', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    await sql`DELETE FROM deal_notes WHERE id = ${req.params.noteId} AND deal_id = ${deal.id}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('note delete error:', err);
    res.status(500).json({ error: 'Failed to remove note: ' + (err.message || String(err)) });
  }
});


// ── Partner Plan at deal level (same rows, addressed by deal) ───────────────
app.get('/api/deals/:id/plan', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    res.json(await loadPlan(String(deal.id)));
  } catch (err) {
    res.status(500).json({ error: 'Failed to load plan: ' + (err.message || String(err)) });
  }
});

app.post('/api/deals/:id/plan/seed', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const seeded = await seedPartnerPlan(String(deal.id));
    res.json({ seeded, ...(await loadPlan(String(deal.id))) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create plan: ' + (err.message || String(err)) });
  }
});

app.post('/api/deals/:id/plan', requireAuth, async (req, res) => {
  const { title, parentId, owner, dueDate, note } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id, name FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const key = String(deal.id);
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM partner_plan
      WHERE board_id = ${key} AND parent_id IS NOT DISTINCT FROM ${parentId || null}`;
    const [item] = await sql`
      INSERT INTO partner_plan (board_id, parent_id, title, owner, due_date, note, sort_order, added_by)
      VALUES (${key}, ${parentId || null}, ${title}, ${owner || 'both'}, ${dueDate || null},
              ${note || ''}, ${next}, 'rep')
      RETURNING *`;
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add step: ' + (err.message || String(err)) });
  }
});

app.patch('/api/deals/:id/plan/:itemId', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id, name FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const [before] = await sql`
      SELECT title, status FROM partner_plan
      WHERE id = ${req.params.itemId} AND board_id = ${String(deal.id)}`.catch(() => []);
    if (!before) return res.status(404).json(DENY);
    const item = await patchPlanItem(req.params.itemId, req.body);
    if (!item) return res.status(404).json({ error: 'Step not found' });
    if (before && req.body && req.body.status && req.body.status !== before.status) {
      await logActivity({ orgId: req.user.orgId, dealId: deal.id, kind: 'plan_' + (req.body.status === 'done' ? 'completed' : 'reopened'),
        title: `${req.body.status === 'done' ? 'Completed' : 'Reopened'}: ${before.title}`,
        body: `${deal.name} partner plan.`, payload: { step: before.title, status: req.body.status } });
    }
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update step: ' + (err.message || String(err)) });
  }
});

app.delete('/api/deals/:id/plan/:itemId', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    await sql`DELETE FROM partner_plan
              WHERE parent_id = ${req.params.itemId} AND board_id = ${String(deal.id)}`.catch(() => {});
    await sql`DELETE FROM partner_plan WHERE id = ${req.params.itemId} AND board_id = ${String(deal.id)}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove step' });
  }
});

// ── CRM SYNC (vendor-neutral) ───────────────────────────────────────────────
// Everything leaves here in one canonical shape. A connection either posts that
// shape to a webhook, or maps it onto your CRM's own field names and PUTs/POSTs
// it to a REST endpoint you supply. Nothing in this file knows what a HubSpot
// or a Salesforce is, so a new CRM is configuration, not code.

// The canonical record. These keys are what a field map's left-hand side uses.
const CRM_DEAL_FIELDS = ['name', 'account', 'stage', 'amount', 'close_date', 'next_step',
                         'plan_progress', 'plan_done', 'plan_total', 'engagement_score',
                         'engagement_label', 'viewers', 'demo_count', 'demo_links', 'deal_url',
                         'roi_annual_benefit', 'roi_pct', 'roi_payback_months'];
const CRM_ACTIVITY_FIELDS = ['kind', 'title', 'body', 'occurred_at', 'deal_name', 'deal_crm_id', 'board_title'];

// Presets only prefill the generic fields above. They are hints in the UI, not
// code paths, and the user can edit or ignore every one of them.
const CRM_PRESETS = {
  webhook:    { label: 'Webhook / Zapier / Make', mode: 'webhook' },
  hubspot:    { label: 'HubSpot', mode: 'rest', base_url: 'https://api.hubapi.com',
                deal_path: '/crm/v3/objects/deals', activity_path: '/crm/v3/objects/notes',
                auth_header: 'Authorization',
                field_map: { name: 'dealname', amount: 'amount', stage: 'dealstage',
                             close_date: 'closedate', next_step: 'notes_next_step' } },
  salesforce: { label: 'Salesforce', mode: 'rest',
                deal_path: '/services/data/v60.0/sobjects/Opportunity',
                activity_path: '/services/data/v60.0/sobjects/Task',
                auth_header: 'Authorization',
                field_map: { name: 'Name', amount: 'Amount', stage: 'StageName',
                             close_date: 'CloseDate', next_step: 'NextStep' } },
  pipedrive:  { label: 'Pipedrive', mode: 'rest', base_url: 'https://api.pipedrive.com',
                deal_path: '/v1/deals', activity_path: '/v1/notes',
                field_map: { name: 'title', amount: 'value', stage: 'stage_id' } },
};

async function crmConnection(orgId) {
  await ensureDealTables();
  const [c] = await sql`SELECT * FROM crm_connections WHERE org_id = ${orgId}`.catch(() => []);
  return c || null;
}

// Build the canonical deal record that every destination starts from.
async function crmDealRecord(deal) {
  const boards = await dealBoards(deal.id);
  const planRows = await sql`SELECT status FROM partner_plan WHERE board_id = ${String(deal.id)}`.catch(() => []);
  const prog = planProgress(planRows);
  const eng = await dealEngagement(deal.id);
  const roi = await loadRoi(deal.id, deal.amount).catch(() => null);
  const base = process.env.APP_URL || 'https://demoflow.onrender.com';
  return {
    name: deal.name,
    account: deal.account || '',
    stage: deal.stage || '',
    amount: deal.amount === null || deal.amount === undefined ? null : Number(deal.amount),
    close_date: deal.close_date ? String(deal.close_date).slice(0, 10) : null,
    next_step: deal.next_step || '',
    plan_progress: prog.pct,
    plan_done: prog.done,
    plan_total: prog.total,
    engagement_score: eng.score,
    engagement_label: eng.band && eng.band.label ? eng.band.label : '',
    viewers: eng.viewers,
    demo_count: boards.length,
    demo_links: boards.map(b => `${base}/share/${b.share_token}`).join('\n'),
    deal_url: `${base}/app#deal-${deal.id}`,
    roi_annual_benefit: roi && roi.complete ? roi.annualBenefit : null,
    roi_pct: roi && roi.complete ? roi.roiPct : null,
    roi_payback_months: roi && roi.complete ? roi.paybackMonths : null,
  };
}

// Apply the user's field map. Unmapped keys pass through under their own name,
// so a webhook receives the full canonical record whether or not a map is set.
function applyFieldMap(record, map, allowed) {
  if (!map || !Object.keys(map).length) return { ...record };
  const out = {};
  for (const key of Object.keys(record)) {
    if (allowed && !allowed.includes(key)) continue;
    const target = map[key];
    if (target === '' || target === null) continue;      // explicitly dropped
    out[target || key] = record[key];
  }
  return out;
}

async function crmPost(url, headers, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await r.text().catch(() => '');
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 300)}` };
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON is fine */ }
    return { ok: true, json };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'Timed out after 12s' : (err.message || String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

function crmHeaders(conn) {
  const h = {};
  if (conn.auth_value) h[conn.auth_header || 'Authorization'] = conn.auth_value;
  return h;
}

// Push one queued activity. Returns {ok, error}.
async function crmPushEvent(conn, ev, dealCache) {
  const map = conn.field_map || {};
  let deal = null;
  if (ev.deal_id) {
    if (dealCache && dealCache[ev.deal_id]) deal = dealCache[ev.deal_id];
    else {
      const [d] = await sql`SELECT * FROM deals WHERE id = ${ev.deal_id}`.catch(() => []);
      deal = d || null;
      if (deal && dealCache) dealCache[ev.deal_id] = deal;
    }
  }
  const dealRecord = deal ? await crmDealRecord(deal) : null;
  const activity = {
    kind: ev.kind,
    title: ev.title || '',
    body: ev.body || '',
    occurred_at: ev.created_at ? new Date(ev.created_at).toISOString() : new Date().toISOString(),
    deal_name: deal ? deal.name : '',
    deal_crm_id: deal && deal.crm_id ? deal.crm_id : '',
    board_title: (ev.payload && ev.payload.board_title) || '',
  };

  if (conn.mode === 'webhook' || !conn.base_url) {
    if (!conn.webhook_url) return { ok: false, error: 'No webhook URL configured' };
    // The whole canonical record goes out, unmapped: the receiving automation
    // decides what to do with it.
    return crmPost(conn.webhook_url, crmHeaders(conn), {
      source: 'demoflow',
      event: ev.kind,
      activity,
      deal: dealRecord,
      deal_id: ev.deal_id || null,
      board_id: ev.board_id || null,
      raw: ev.payload || {},
    });
  }

  // REST mode: deal upsert first (so the CRM always has current pipeline), then
  // the activity, if an activity path is configured.
  const base = String(conn.base_url).replace(/\/+$/, '');
  if (dealRecord && conn.deal_path) {
    const body = applyFieldMap(dealRecord, map, CRM_DEAL_FIELDS);
    const r = await crmPost(base + conn.deal_path, crmHeaders(conn),
      map && Object.keys(map).length ? { properties: body, ...body } : body);
    if (!r.ok) return r;
    // Remember the id the CRM gave us, under whichever common key it used.
    const id = r.json && (r.json.id || r.json.dealId || (r.json.data && r.json.data.id));
    if (id && deal && !deal.crm_id) {
      await sql`UPDATE deals SET crm_id = ${String(id)}, crm_provider = ${conn.label || 'crm'}, crm_synced_at = NOW()
                WHERE id = ${deal.id}`.catch(() => {});
      deal.crm_id = String(id);
    }
  }
  if (conn.activity_path) {
    const body = applyFieldMap(activity, map, CRM_ACTIVITY_FIELDS);
    const r = await crmPost(base + conn.activity_path, crmHeaders(conn),
      map && Object.keys(map).length ? { properties: body, ...body } : body);
    if (!r.ok) return r;
  }
  return { ok: true };
}

// ── CRM ENDPOINTS ───────────────────────────────────────────────────────────

app.get('/api/crm/connection', requireAuth, async (req, res) => {
  try {
    const c = await crmConnection(req.user.orgId);
    const [pending] = await sql`
      SELECT COUNT(*)::int AS c FROM crm_events
      WHERE org_id = ${req.user.orgId} AND status = 'pending'`.catch(() => [{ c: 0 }]);
    res.json({
      connection: c ? { ...c, auth_value: c.auth_value ? '••••••••' : '' } : null,
      presets: CRM_PRESETS,
      dealFields: CRM_DEAL_FIELDS,
      activityFields: CRM_ACTIVITY_FIELDS,
      pending: (pending && pending.c) || 0,
    });
  } catch (err) {
    console.error('crm connection error:', err);
    res.status(500).json({ error: 'Failed to load CRM settings: ' + (err.message || String(err)) });
  }
});

app.post('/api/crm/connection', requireAuth, async (req, res) => {
  const { label, mode, webhookUrl, baseUrl, dealPath, activityPath, authHeader, authValue, fieldMap, active } = req.body || {};
  try {
    await ensureDealTables();
    const existing = await crmConnection(req.user.orgId);
    // A masked secret means "leave it alone".
    const secret = (authValue && authValue !== '••••••••') ? authValue : (existing ? existing.auth_value : null);
    if (existing) {
      const [c] = await sql`
        UPDATE crm_connections SET
          label = ${label || ''}, mode = ${mode || 'webhook'},
          webhook_url = ${webhookUrl || null}, base_url = ${baseUrl || null},
          deal_path = ${dealPath || null}, activity_path = ${activityPath || null},
          auth_header = ${authHeader || 'Authorization'}, auth_value = ${secret},
          field_map = ${JSON.stringify(fieldMap || {})}::jsonb,
          active = ${active === undefined ? true : !!active}
        WHERE org_id = ${req.user.orgId} RETURNING *`;
      return res.json({ ...c, auth_value: c.auth_value ? '••••••••' : '' });
    }
    const [c] = await sql`
      INSERT INTO crm_connections (org_id, label, mode, webhook_url, base_url, deal_path,
                                   activity_path, auth_header, auth_value, field_map, active)
      VALUES (${req.user.orgId}, ${label || ''}, ${mode || 'webhook'}, ${webhookUrl || null},
              ${baseUrl || null}, ${dealPath || null}, ${activityPath || null},
              ${authHeader || 'Authorization'}, ${secret}, ${JSON.stringify(fieldMap || {})}::jsonb,
              ${active === undefined ? true : !!active})
      RETURNING *`;
    res.json({ ...c, auth_value: c.auth_value ? '••••••••' : '' });
  } catch (err) {
    console.error('crm save error:', err);
    res.status(500).json({ error: 'Failed to save CRM settings: ' + (err.message || String(err)) });
  }
});

app.delete('/api/crm/connection', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    await sql`DELETE FROM crm_connections WHERE org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to disconnect: ' + (err.message || String(err)) });
  }
});

// Send one sample activity so the rep can confirm the wiring before trusting it.
app.post('/api/crm/test', requireAuth, async (req, res) => {
  try {
    const conn = await crmConnection(req.user.orgId);
    if (!conn) return res.status(400).json({ error: 'No CRM connection saved yet' });
    const [deal] = await sql`SELECT * FROM deals WHERE org_id = ${req.user.orgId} ORDER BY updated_at DESC LIMIT 1`.catch(() => []);
    const fake = {
      kind: 'test', title: 'DemoFlow test activity',
      body: 'If you can see this in your CRM, the connection works.',
      deal_id: deal ? deal.id : null, board_id: null, payload: {}, created_at: new Date(),
    };
    const r = await crmPushEvent(conn, fake, {});
    await sql`UPDATE crm_connections SET last_sync_at = NOW(), last_error = ${r.ok ? null : r.error}
              WHERE org_id = ${req.user.orgId}`.catch(() => {});
    res.json(r);
  } catch (err) {
    console.error('crm test error:', err);
    res.status(500).json({ error: 'Test failed: ' + (err.message || String(err)) });
  }
});

// Drain the queue. Safe to call repeatedly; failures stay pending and retry.
app.post('/api/crm/sync', requireAuth, async (req, res) => {
  try {
    const conn = await crmConnection(req.user.orgId);
    if (!conn || !conn.active) return res.status(400).json({ error: 'No active CRM connection' });
    const events = await sql`
      SELECT * FROM crm_events
      WHERE org_id = ${req.user.orgId} AND status = 'pending' AND attempts < 5
      ORDER BY created_at LIMIT 50`;
    let sent = 0, failed = 0, lastError = null;
    const cache = {};
    for (const ev of events) {
      const r = await crmPushEvent(conn, ev, cache);
      if (r.ok) {
        sent++;
        await sql`UPDATE crm_events SET status = 'sent', synced_at = NOW(), last_error = NULL WHERE id = ${ev.id}`.catch(() => {});
      } else {
        failed++; lastError = r.error;
        await sql`UPDATE crm_events SET attempts = attempts + 1, last_error = ${r.error} WHERE id = ${ev.id}`.catch(() => {});
      }
    }
    await sql`UPDATE crm_connections SET last_sync_at = NOW(), last_error = ${lastError}
              WHERE org_id = ${req.user.orgId}`.catch(() => {});
    res.json({ sent, failed, lastError, processed: events.length });
  } catch (err) {
    console.error('crm sync error:', err);
    res.status(500).json({ error: 'Sync failed: ' + (err.message || String(err)) });
  }
});

app.get('/api/crm/events', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const rows = await sql`
      SELECT e.*, d.name AS deal_name FROM crm_events e
      LEFT JOIN deals d ON d.id = e.deal_id
      WHERE e.org_id = ${req.user.orgId}
      ORDER BY e.created_at DESC LIMIT 100`;
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load activity: ' + (err.message || String(err)) });
  }
});

// Works with no connection at all: paste it anywhere, or hand it to ops.
app.get('/api/deals/:id/export', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const record = await crmDealRecord(deal);
    const notes = await sql`SELECT created_at, author, body FROM deal_notes WHERE deal_id = ${deal.id} ORDER BY created_at`.catch(() => []);
    const plan = await loadPlan(String(deal.id));

    if ((req.query.format || 'json') === 'csv') {
      const esc = v => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
      const lines = ['field,value'];
      Object.keys(record).forEach(k => lines.push(`${esc(k)},${esc(record[k])}`));
      lines.push('', 'plan_step,status,owner,due_date');
      const walk = items => items.forEach(i => {
        lines.push([esc(i.title), esc(i.status), esc(i.owner), esc(i.due_date || '')].join(','));
        if (i.children) walk(i.children);
      });
      walk(plan.items || []);
      lines.push('', 'note_date,author,note');
      notes.forEach(n => lines.push([esc(new Date(n.created_at).toISOString()), esc(n.author), esc(n.body)].join(',')));
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${slugify(deal.name || 'deal')}.csv"`);
      return res.send(lines.join('\n'));
    }
    res.json({ deal: record, plan: plan.items, progress: plan.progress, notes });
  } catch (err) {
    console.error('deal export error:', err);
    res.status(500).json({ error: 'Export failed: ' + (err.message || String(err)) });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  BUYING COMMITTEE: ROLE COVERAGE, DEAL RISK, FOLLOW-UPS, BUSINESS CASE, DOCS
// ══════════════════════════════════════════════════════════════════════════════

// Enterprise deals need a cast, not a contact. These are the seats that have to
// be filled; `required` ones are the ones whose absence is a real risk flag.
// Order matters: the first pattern that matches a free-text job title wins, so
// the more specific functions are checked before the general ones.
const BUYER_ROLES = [
  { key: 'legal',       label: 'Legal',           required: true,
    match: ['general counsel', 'counsel', 'legal', 'contract', 'paralegal', 'privacy officer'] },
  { key: 'security',    label: 'Security / IT',   required: true,
    match: ['ciso', 'infosec', 'information security', 'security', 'compliance', 'it director',
            'it manager', 'cto', 'devops', 'architect', 'engineering', 'technical', ' it'] },
  { key: 'procurement', label: 'Procurement',     required: false,
    match: ['procurement', 'purchasing', 'sourcing', 'vendor management', 'buyer'] },
  { key: 'finance',     label: 'Finance',         required: true,
    match: ['cfo', 'finance', 'financial', 'controller', 'accounting', 'fp&a', 'treasurer'] },
  { key: 'champion',    label: 'Champion',        required: true,
    match: ['champion', 'sponsor', 'advocate', 'project lead', 'program manager'] },
  { key: 'economic',    label: 'Economic buyer',  required: true,
    match: ['ceo', 'coo', 'cro', 'chief', 'president', 'founder', 'owner', 'managing partner',
            'svp', 'evp', 'vp ', 'vice president', 'head of', 'executive', 'economic'] },
  { key: 'end_user',    label: 'End user',        required: false,
    match: ['user', 'operations', 'ops', 'analyst', 'associate', 'coordinator', 'admin', 'manager'] },
];
const ROLE_BY_KEY = {};
BUYER_ROLES.forEach(r => { ROLE_BY_KEY[r.key] = r; });

// Free-text job titles in, canonical seats out.
function normalizeRole(raw) {
  if (!raw) return 'other';
  const s = ' ' + String(raw).toLowerCase().trim() + ' ';
  if (ROLE_BY_KEY[String(raw).toLowerCase().trim()]) return String(raw).toLowerCase().trim();
  for (const role of BUYER_ROLES) {
    for (const m of role.match) {
      if (s.includes(m)) return role.key;
    }
  }
  return 'other';
}

// Who is in the room, which seats are filled, and which are still empty.
// Works for a single board or every board in a deal.
async function roleCoverage(boardIds) {
  const ids = (Array.isArray(boardIds) ? boardIds : [boardIds]).map(String).filter(Boolean);
  const empty = { roles: BUYER_ROLES.map(r => ({ ...r, people: [], engaged: false })),
                  people: [], missing: BUYER_ROLES.filter(r => r.required).map(r => r.key),
                  engagedCount: 0, requiredMet: 0, requiredTotal: BUYER_ROLES.filter(r => r.required).length };
  if (!ids.length) return empty;
  await ensureViewerTables().catch(() => {});

  const viewers = await sql`
    SELECT id, board_id::text AS board_id, name, email, role, source, first_seen, last_seen
    FROM board_viewers WHERE board_id::text = ANY(${ids})`.catch(() => []);
  const watch = await sql`
    SELECT viewer_id, SUM(seconds)::int AS secs FROM watch_events
    WHERE board_id::text = ANY(${ids}) GROUP BY viewer_id`.catch(() => []);
  const [avail] = await sql`
    SELECT COALESCE(SUM(v.duration), 0)::int AS total
    FROM board_videos bv JOIN videos v ON bv.video_id::text = v.id::text
    WHERE bv.board_id::text = ANY(${ids})`.catch(() => [{ total: 0 }]);
  // Invited but never showed up: still a named seat, just not an engaged one.
  const invited = await sql`
    SELECT forwarded_to_email AS email, role, viewed_at FROM board_forwards
    WHERE board_id::text = ANY(${ids})`.catch(() => []);

  const secsBy = {};
  watch.forEach(w => { secsBy[w.viewer_id] = Number(w.secs) || 0; });
  const total = (avail && avail.total) || 0;

  const people = viewers.map(v => {
    const secs = secsBy[v.id] || 0;
    const score = engagementScore(secs, total);
    return {
      id: v.id, name: v.name || '', email: v.email || '', rawRole: v.role || '',
      role: normalizeRole(v.role), source: v.source || '', score,
      band: engagementBand(score), watched: secs,
      engaged: secs > 0, lastSeen: v.last_seen, status: secs > 0 ? 'engaged' : 'seen',
    };
  });
  // Anyone forwarded to who never created a viewer record at all.
  invited.forEach(i => {
    if (!i.email) return;
    if (people.some(p => p.email && p.email.toLowerCase() === String(i.email).toLowerCase())) return;
    people.push({ id: null, name: '', email: i.email, rawRole: i.role || '',
      role: normalizeRole(i.role), source: 'invited', score: 0, band: engagementBand(0),
      watched: 0, engaged: false, lastSeen: null, status: 'invited' });
  });

  const roles = BUYER_ROLES.map(r => {
    const mine = people.filter(p => p.role === r.key);
    return { key: r.key, label: r.label, required: r.required,
             people: mine, engaged: mine.some(p => p.engaged) };
  });
  const other = people.filter(p => p.role === 'other');
  if (other.length) roles.push({ key: 'other', label: 'Unclassified', required: false, people: other, engaged: other.some(p => p.engaged) });

  const required = roles.filter(r => r.required);
  return {
    roles, people,
    missing: required.filter(r => !r.engaged).map(r => r.key),
    engagedCount: people.filter(p => p.engaged).length,
    requiredMet: required.filter(r => r.engaged).length,
    requiredTotal: required.length,
  };
}

const daysSince = d => d ? Math.floor((Date.now() - new Date(d).getTime()) / 86400000) : null;
const daysUntil = d => d ? Math.ceil((new Date(d).getTime() - Date.now()) / 86400000) : null;

// Every flag is a fact with its evidence attached, never a hunch. A manager
// should be able to click one and see exactly what the buyer did or didn't do.
async function dealRisk(deal) {
  const boards = await dealBoards(deal.id);
  const ids = boards.map(b => String(b.id));
  const cov = await roleCoverage(ids);
  const planRows = await sql`
    SELECT title, status, note, completed_at, parent_id FROM partner_plan
    WHERE board_id = ${String(deal.id)}`.catch(() => []);
  const prog = planProgress(planRows);
  const [lastWatch] = ids.length ? await sql`
    SELECT MAX(created_at) AS at FROM watch_events WHERE board_id::text = ANY(${ids})`.catch(() => [{ at: null }])
    : [{ at: null }];
  const [lastDone] = await sql`
    SELECT MAX(completed_at) AS at FROM partner_plan
    WHERE board_id = ${String(deal.id)} AND status = 'done'`.catch(() => [{ at: null }]);

  const flags = [];
  const add = (key, severity, label, detail, evidence) => flags.push({ key, severity, label, detail, evidence });

  // 1. Single-threaded
  if (cov.engagedCount === 0) {
    add('no_engagement', 'high', 'Nobody has watched',
      'Not one person on the buying side has opened a demo yet.',
      `${cov.people.length} invited, 0 engaged`);
  } else if (cov.engagedCount < 3) {
    add('single_threaded', 'high', 'Single-threaded',
      `Only ${cov.engagedCount} ${cov.engagedCount === 1 ? 'person has' : 'people have'} engaged. Enterprise committees run far larger.`,
      cov.people.filter(p => p.engaged).map(p => p.name || p.email).join(', ') || '—');
  }

  // 2. No economic buyer
  const econ = cov.roles.find(r => r.key === 'economic');
  if (!econ || !econ.engaged) {
    add('no_economic_buyer', 'high', 'No economic buyer',
      'Nobody with budget authority has engaged with the demo.',
      econ && econ.people.length ? `${econ.people.length} identified but not engaged` : 'none identified');
  }

  // 3. Role gaps
  if (cov.missing.length) {
    const labels = cov.missing.map(k => (ROLE_BY_KEY[k] || {}).label || k);
    add('role_gaps', cov.missing.length > 2 ? 'high' : 'medium', 'Seats unfilled',
      `${labels.join(', ')} ${labels.length === 1 ? 'has' : 'have'} not engaged.`,
      `${cov.requiredMet} of ${cov.requiredTotal} required roles covered`);
  }

  // 4. No compelling event — the signature-date field in the partner plan
  const sigRow = planRows.find(r => /signature date/i.test(r.title || ''));
  if (!deal.close_date && (!sigRow || !String(sigRow.note || '').trim())) {
    add('no_compelling_event', 'high', 'No compelling event',
      'No close date on the deal and no mutually agreed signature date in the partner plan.',
      'both blank');
  }

  // 5. Partner plan stalled
  const stalledDays = daysSince(lastDone && lastDone.at);
  if (prog.total > 0 && prog.done === 0) {
    add('plan_untouched', 'medium', 'Plan untouched',
      'The partner plan exists but nothing has been ticked off.', `0 of ${prog.total} done`);
  } else if (stalledDays !== null && stalledDays >= 14) {
    add('plan_stalled', 'medium', 'Plan stalled',
      `No step completed in ${stalledDays} days.`, `${prog.done} of ${prog.total} done`);
  }

  // 6. Procurement not started with the clock running
  const until = daysUntil(deal.close_date);
  const procStarted = planRows.some(r => r.status === 'done' &&
    /(legal review|infosec|procurement|vendor setup|PO raised|MSA|DPA)/i.test(r.title || ''));
  if (until !== null && until <= 45 && until > 0 && !procStarted) {
    add('procurement_late', 'high', 'Procurement not started',
      `Close date is ${until} days out and no legal, security or procurement step is done.`,
      `close ${String(deal.close_date).slice(0, 10)}`);
  }

  // 7. Gone quiet
  const quiet = daysSince(lastWatch && lastWatch.at);
  if (quiet !== null && quiet >= 10) {
    add('gone_quiet', quiet >= 21 ? 'high' : 'medium', 'Gone quiet',
      `No demo activity for ${quiet} days.`, `last view ${new Date(lastWatch.at).toLocaleDateString()}`);
  }

  // 8. Close date already passed
  if (until !== null && until < 0 && !['closed_won', 'closed_lost'].includes(deal.stage)) {
    add('date_passed', 'high', 'Close date passed',
      `The close date went by ${Math.abs(until)} days ago and the deal is still open.`,
      String(deal.close_date).slice(0, 10));
  }

  // 9. No demos attached at all
  if (!boards.length) {
    add('no_demos', 'medium', 'No demos attached',
      'This deal has no demo boards, so there is no buyer signal to read.', '0 demos');
  }

  const weight = { high: 3, medium: 2, low: 1 };
  const score = flags.reduce((t, f) => t + (weight[f.severity] || 1), 0);
  const health = score === 0 ? 'healthy' : score <= 3 ? 'watch' : score <= 7 ? 'at_risk' : 'critical';
  return { flags, score, health, coverage: cov, plan: prog, boards: boards.length };
}

// ── 1 + 2. PIPELINE INSPECTION & ROLE COVERAGE ──────────────────────────────

app.get('/api/pipeline', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const deals = await sql`
      SELECT * FROM deals WHERE org_id = ${req.user.orgId}
        AND stage NOT IN ('closed_won', 'closed_lost')
      ORDER BY close_date NULLS LAST, updated_at DESC`;
    const rows = [];
    for (const d of deals) {
      const risk = await dealRisk(d);
      rows.push({
        id: d.id, name: d.name, account: d.account, stage: d.stage,
        amount: d.amount === null || d.amount === undefined ? null : Number(d.amount),
        close_date: d.close_date, next_step: d.next_step, updated_at: d.updated_at,
        health: risk.health, riskScore: risk.score, flags: risk.flags,
        engaged: risk.coverage.engagedCount,
        rolesMet: risk.coverage.requiredMet, rolesTotal: risk.coverage.requiredTotal,
        plan: risk.plan, demos: risk.boards,
      });
    }
    rows.sort((a, b) => b.riskScore - a.riskScore);
    const summary = {
      deals: rows.length,
      value: rows.reduce((t, r) => t + (r.amount || 0), 0),
      atRisk: rows.filter(r => r.health === 'at_risk' || r.health === 'critical').length,
      atRiskValue: rows.filter(r => r.health === 'at_risk' || r.health === 'critical')
                       .reduce((t, r) => t + (r.amount || 0), 0),
      singleThreaded: rows.filter(r => r.flags.some(f => f.key === 'single_threaded' || f.key === 'no_engagement')).length,
      noEconomicBuyer: rows.filter(r => r.flags.some(f => f.key === 'no_economic_buyer')).length,
      noCompellingEvent: rows.filter(r => r.flags.some(f => f.key === 'no_compelling_event')).length,
    };
    res.json({ deals: rows, summary });
  } catch (err) {
    console.error('pipeline error:', err);
    res.status(500).json({ error: 'Failed to load pipeline: ' + (err.message || String(err)) });
  }
});

app.get('/api/deals/:id/coverage', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const risk = await dealRisk(deal);
    res.json({ coverage: risk.coverage, flags: risk.flags, health: risk.health, riskScore: risk.score });
  } catch (err) {
    console.error('coverage error:', err);
    res.status(500).json({ error: 'Failed to load coverage: ' + (err.message || String(err)) });
  }
});

app.get('/api/boards/:id/coverage', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT id FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    res.json(await roleCoverage([board.id]));
  } catch (err) {
    res.status(500).json({ error: 'Failed to load coverage: ' + (err.message || String(err)) });
  }
});

// What the buyer sees: which seats are still empty on their own side.
app.get('/api/share/:token/coverage', async (req, res) => {
  try {
    const [board] = await sql`SELECT id, deal_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    await ensureDealTables();
    let ids = [String(board.id)];
    if (board.deal_id) {
      const sibs = await dealBoards(board.deal_id);
      if (sibs.length) ids = sibs.map(b => String(b.id));
    }
    const cov = await roleCoverage(ids);
    // Only the gaps, and only names — no engagement scores to the buyer side.
    res.json({
      roles: cov.roles.filter(r => r.required).map(r => ({
        key: r.key, label: r.label, engaged: r.engaged,
        people: r.people.map(p => ({ name: p.name, email: p.email, status: p.status })),
      })),
      missing: cov.missing.map(k => ({ key: k, label: (ROLE_BY_KEY[k] || {}).label || k })),
    });
  } catch (err) {
    console.error('share coverage error:', err);
    res.status(500).json({ error: 'Failed to load' });
  }
});

// ── 3. FOLLOW-UP DRAFTED FROM WHAT THE BUYER ACTUALLY DID ───────────────────

// Gather the facts first. The draft is only ever allowed to describe these.
async function followupContext(deal, boardIds) {
  const ids = boardIds.map(String);
  const cov = await roleCoverage(ids);
  const vids = ids.length ? await sql`
    SELECT DISTINCT v.id, v.title, v.duration FROM videos v
    JOIN board_videos bv ON bv.video_id::text = v.id::text
    WHERE bv.board_id::text = ANY(${ids})`.catch(() => []) : [];
  const ratings = ids.length ? await sql`
    SELECT r.video_id::text AS video_id, r.signal, bv2.name, bv2.email
    FROM viewer_ratings r JOIN board_viewers bv2 ON bv2.id = r.viewer_id
    WHERE bv2.board_id::text = ANY(${ids})`.catch(() => []) : [];
  const watch = ids.length ? await sql`
    SELECT video_id::text AS video_id, viewer_id, MAX(seconds)::int AS secs
    FROM watch_events WHERE board_id::text = ANY(${ids})
    GROUP BY video_id, viewer_id`.catch(() => []) : [];
  const questions = ids.length ? await sql`
    SELECT question, answer, asker_name, created_at FROM board_qa
    WHERE board_id::text = ANY(${ids}) ORDER BY created_at DESC LIMIT 20`.catch(() => []) : [];
  const planRows = deal ? await sql`
    SELECT title, status, owner, due_date FROM partner_plan
    WHERE board_id = ${String(deal.id)} AND parent_id IS NULL
    ORDER BY sort_order`.catch(() => []) : [];

  const byVideo = {};
  vids.forEach(v => { byVideo[String(v.id)] = { title: v.title, duration: v.duration, green: 0, red: 0, yellow: 0, viewers: 0, secs: 0 }; });
  ratings.forEach(r => { const b = byVideo[r.video_id]; if (b && b[r.signal] !== undefined) b[r.signal]++; });
  watch.forEach(w => { const b = byVideo[w.video_id]; if (b) { b.viewers++; b.secs += Number(w.secs) || 0; } });

  const list = Object.values(byVideo);
  return {
    mustSee: list.filter(v => v.green > 0).sort((a, b) => b.green - a.green).map(v => v.title),
    notRelevant: list.filter(v => v.red > 0 && v.green === 0).map(v => v.title),
    mostWatched: list.filter(v => v.secs > 0).sort((a, b) => b.secs - a.secs).slice(0, 3).map(v => v.title),
    unwatched: list.filter(v => v.viewers === 0).map(v => v.title),
    engaged: cov.people.filter(p => p.engaged).map(p => ({ name: p.name || p.email, role: (ROLE_BY_KEY[p.role] || {}).label || p.rawRole || '' })),
    missingRoles: cov.missing.map(k => (ROLE_BY_KEY[k] || {}).label || k),
    openQuestions: questions.filter(q => !q.answer).map(q => ({ q: q.question, who: q.asker_name || '' })),
    nextSteps: planRows.filter(p => p.status !== 'done' && p.status !== 'field').slice(0, 3)
                       .map(p => ({ title: p.title, owner: p.owner, due: p.due_date })),
  };
}

// A plain, honest draft from the facts above. Used as-is when there is no AI
// key, and as the fallback whenever the model call fails.
// "a", "b" and "c" reads like a person wrote it; a bare comma list does not.
function andList(items) {
  const a = items.map(t => `"${t}"`);
  if (a.length <= 1) return a[0] || '';
  return a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
}

function composeFollowup(ctx, deal, toName) {
  const L = [];
  L.push(`Hi ${toName || 'there'},`);
  L.push('');
  if (ctx.mustSee.length) {
    L.push(`Thanks for going through the demo. Your team flagged ${andList(ctx.mustSee.slice(0, 3))} as the ${ctx.mustSee.length === 1 ? 'piece' : 'pieces'} that matter most, so that is where I will focus from here.`);
  } else if (ctx.mostWatched.length) {
    L.push(`Thanks for going through the demo — I saw the time went mostly into ${andList(ctx.mostWatched.slice(0, 2))}.`);
  } else {
    L.push('Following up on the demo I sent over.');
  }
  if (ctx.notRelevant.length) {
    L.push('');
    L.push(`I will leave ${andList(ctx.notRelevant.slice(0, 3))} out of anything further — it sounds like ${ctx.notRelevant.length === 1 ? 'it is' : 'they are'} not relevant to you.`);
  }
  if (ctx.openQuestions.length) {
    L.push('');
    L.push('Open questions from your side:');
    ctx.openQuestions.slice(0, 4).forEach(q => L.push(`  • ${q.q}${q.who ? ` (${q.who})` : ''}`));
  }
  if (ctx.nextSteps.length) {
    L.push('');
    L.push('Next on our plan:');
    ctx.nextSteps.forEach(s => L.push(`  • ${s.title}${s.due ? ` — by ${String(s.due).slice(0, 10)}` : ''}`));
  }
  if (ctx.missingRoles.length) {
    L.push('');
    L.push(`Is it worth looping in ${ctx.missingRoles.slice(0, 3).join(', ')}? Happy to put together a short version aimed at what they care about.`);
  }
  L.push('');
  L.push('Let me know what would be most useful.');
  return L.join('\n');
}

async function draftFollowup(ctx, deal, toName) {
  const fallback = composeFollowup(ctx, deal, toName);
  if (!process.env.ANTHROPIC_API_KEY) return { draft: fallback, source: 'template' };
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
                 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
        max_tokens: 700,
        messages: [{ role: 'user', content:
`Write a short sales follow-up email using ONLY the facts below.

Recipient: ${toName || 'the champion'}
Deal: ${deal ? deal.name : ''}
They marked as must-see: ${ctx.mustSee.join(', ') || 'none'}
They marked as not relevant: ${ctx.notRelevant.join(', ') || 'none'}
Most watched: ${ctx.mostWatched.join(', ') || 'none'}
Never opened: ${ctx.unwatched.join(', ') || 'none'}
People engaged: ${ctx.engaged.map(e => `${e.name}${e.role ? ' (' + e.role + ')' : ''}`).join(', ') || 'none'}
Roles not yet involved: ${ctx.missingRoles.join(', ') || 'none'}
Unanswered questions: ${ctx.openQuestions.map(q => q.q).join(' | ') || 'none'}
Agreed next steps: ${ctx.nextSteps.map(s => s.title).join(' | ') || 'none'}

Rules:
- Use only the facts above. Invent nothing — no customers, results, logos, statistics or claims.
- Reference what they actually watched and flagged; that specificity is the point.
- Warm, plain-spoken, no hype. Under 180 words.
- If roles are missing, suggest looping them in, lightly, once.
- Output only the email body. No subject line, no sign-off block.` }],
      }),
    });
    if (!r.ok) return { draft: fallback, source: 'template', error: `AI ${r.status}` };
    const j = await r.json();
    const text = j && j.content && j.content[0] && j.content[0].text;
    return text ? { draft: text.trim(), source: 'ai' } : { draft: fallback, source: 'template' };
  } catch (err) {
    return { draft: fallback, source: 'template', error: err.message };
  }
}

app.post('/api/deals/:id/followup', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const boards = await dealBoards(deal.id);
    const ctx = await followupContext(deal, boards.map(b => b.id));
    const to = (req.body && req.body.to) || (ctx.engaged[0] && ctx.engaged[0].name) || '';
    const out = await draftFollowup(ctx, deal, to);
    res.json({ ...out, context: ctx, subject: `Following up — ${deal.name}` });
  } catch (err) {
    console.error('followup error:', err);
    res.status(500).json({ error: 'Failed to draft: ' + (err.message || String(err)) });
  }
});

app.post('/api/boards/:id/followup', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT id, title, deal_id FROM boards WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    await ensureDealTables();
    let deal = null;
    if (board.deal_id) { const [d] = await sql`SELECT * FROM deals WHERE id = ${board.deal_id}`.catch(() => []); deal = d || null; }
    const ctx = await followupContext(deal, [board.id]);
    const to = (req.body && req.body.to) || (ctx.engaged[0] && ctx.engaged[0].name) || '';
    const out = await draftFollowup(ctx, deal, to);
    res.json({ ...out, context: ctx, subject: `Following up — ${(deal && deal.name) || board.title}` });
  } catch (err) {
    console.error('board followup error:', err);
    res.status(500).json({ error: 'Failed to draft: ' + (err.message || String(err)) });
  }
});

// ── 4. THE CHAMPION'S INTERNAL CASE ─────────────────────────────────────────
// Built from the committee's own behaviour, so the champion is presenting
// their colleagues' views back to them rather than a vendor's pitch.

async function buildCase(deal, boardIds) {
  const ctx = await followupContext(deal, boardIds);
  const planRows = deal ? await sql`
    SELECT title, status, note, owner, due_date, parent_id FROM partner_plan
    WHERE board_id = ${String(deal.id)} ORDER BY sort_order`.catch(() => []) : [];
  const problem = planRows.find(r => /problems we solve/i.test(r.title || ''));
  const sigDate = planRows.find(r => /signature date/i.test(r.title || ''));
  const prog = planProgress(planRows);
  const cov = await roleCoverage(boardIds);

  const roi = deal ? await loadRoi(deal.id, deal.amount).catch(() => null) : null;

  return {
    title: deal ? deal.name : 'Business case',
    roi: roi && roi.complete ? roi : null,
    problem: (problem && String(problem.note || '').trim()) || '',
    priorities: ctx.mustSee,
    outOfScope: ctx.notRelevant,
    supporters: cov.people.filter(p => p.engaged).map(p => ({
      name: p.name || p.email, role: (ROLE_BY_KEY[p.role] || {}).label || p.rawRole || '', watched: p.watched })),
    notYetInvolved: ctx.missingRoles,
    openQuestions: ctx.openQuestions.map(q => q.q),
    timeline: (sigDate && String(sigDate.note || '').trim()) ||
              (deal && deal.close_date ? String(deal.close_date).slice(0, 10) : ''),
    nextSteps: ctx.nextSteps,
    progress: prog,
    amount: deal && deal.amount !== null && deal.amount !== undefined ? Number(deal.amount) : null,
  };
}

app.get('/api/deals/:id/case', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT * FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    const boards = await dealBoards(deal.id);
    res.json(await buildCase(deal, boards.map(b => b.id)));
  } catch (err) {
    console.error('case error:', err);
    res.status(500).json({ error: 'Failed to build the case: ' + (err.message || String(err)) });
  }
});

app.get('/api/share/:token/case', async (req, res) => {
  try {
    const [board] = await sql`SELECT id, title, deal_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    await ensureDealTables();
    let deal = null, ids = [String(board.id)];
    if (board.deal_id) {
      const [d] = await sql`SELECT * FROM deals WHERE id = ${board.deal_id}`.catch(() => []);
      deal = d || null;
      const sibs = await dealBoards(board.deal_id);
      if (sibs.length) ids = sibs.map(b => String(b.id));
    }
    const c = await buildCase(deal, ids);
    if (!deal) c.title = board.title || 'Business case';
    // deals.amount is the rep's internal forecast. The buyer-facing page never
    // displayed it, but it was sitting in the JSON of a page we hand to buyers.
    delete c.amount;
    res.json(c);
  } catch (err) {
    console.error('share case error:', err);
    res.status(500).json({ error: 'Failed to build the case' });
  }
});

// ── 5. PROCUREMENT & SECURITY PACK ──────────────────────────────────────────

const DOC_CATEGORIES = [
  { key: 'security',   label: 'Security' },
  { key: 'legal',      label: 'Legal & contracts' },
  { key: 'privacy',    label: 'Privacy & data' },
  { key: 'technical',  label: 'Technical & integration' },
  { key: 'commercial', label: 'Pricing & commercial' },
  { key: 'other',      label: 'Other' },
];

async function ensureDocTables() {
  return runOnce('ensureDocTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS trust_docs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id TEXT,
    category TEXT DEFAULT 'other',
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    url TEXT NOT NULL,
    gated BOOLEAN DEFAULT FALSE,
    sort_order INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS trust_docs_org_idx ON trust_docs (org_id)`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS doc_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id TEXT, doc_id UUID, viewer_email TEXT, viewer_name TEXT,
    body TEXT DEFAULT '', kind TEXT DEFAULT 'request',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE INDEX IF NOT EXISTS doc_requests_board_idx ON doc_requests (board_id)`.catch(() => {});
  });
}

app.get('/api/docs', requireAuth, async (req, res) => {
  try {
    await ensureDocTables();
    const docs = await sql`SELECT * FROM trust_docs WHERE org_id = ${req.user.orgId} ORDER BY category, sort_order, created_at`;
    // doc_requests has no org_id of its own, so scope it through the board it
    // belongs to. Read unscoped this returned every org's prospect names and
    // email addresses to whoever opened the Trust Pack tab.
    const requests = await sql`
      SELECT r.* FROM doc_requests r
      JOIN boards b ON b.id::text = r.board_id::text
      WHERE b.org_id::text = ${String(req.user.orgId)}
      ORDER BY r.created_at DESC LIMIT 50`.catch(() => []);
    res.json({ docs, categories: DOC_CATEGORIES, requests });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load documents: ' + (err.message || String(err)) });
  }
});

app.post('/api/docs', requireAuth, async (req, res) => {
  const { title, url, category, description, gated } = req.body || {};
  if (!title || !url) return res.status(400).json({ error: 'title and url required' });
  try {
    await ensureDocTables();
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM trust_docs
      WHERE org_id = ${req.user.orgId} AND category = ${category || 'other'}`;
    const [doc] = await sql`
      INSERT INTO trust_docs (org_id, category, title, description, url, gated, sort_order)
      VALUES (${req.user.orgId}, ${category || 'other'}, ${title}, ${description || ''},
              ${url}, ${!!gated}, ${next})
      RETURNING *`;
    res.json(doc);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add: ' + (err.message || String(err)) });
  }
});

app.patch('/api/docs/:id', requireAuth, async (req, res) => {
  const { title, url, category, description, gated } = req.body || {};
  try {
    await ensureDocTables();
    const [doc] = await sql`
      UPDATE trust_docs SET
        title = COALESCE(${title === undefined ? null : title}, title),
        url = COALESCE(${url === undefined ? null : url}, url),
        category = COALESCE(${category === undefined ? null : category}, category),
        description = COALESCE(${description === undefined ? null : description}, description),
        gated = COALESCE(${gated === undefined ? null : !!gated}, gated)
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId} RETURNING *`;
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(doc);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update: ' + (err.message || String(err)) });
  }
});

app.delete('/api/docs/:id', requireAuth, async (req, res) => {
  try {
    await ensureDocTables();
    await sql`DELETE FROM trust_docs WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove' });
  }
});

// Buyer side: pull the pack without waiting on the rep.
app.get('/api/share/:token/docs', async (req, res) => {
  try {
    const [board] = await sql`SELECT id, org_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    await ensureDocTables();
    const docs = await sql`
      SELECT id, category, title, description, url, gated FROM trust_docs
      WHERE org_id = ${board.org_id} ORDER BY category, sort_order, created_at`.catch(() => []);
    res.json({ docs, categories: DOC_CATEGORIES });
  } catch (err) {
    console.error('share docs error:', err);
    res.status(500).json({ error: 'Failed to load documents' });
  }
});

// Every open is a procurement signal the rep would otherwise never see.
app.post('/api/share/:token/docs/:docId/open', async (req, res) => {
  res.json({ ok: true });
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return;
    await ensureDocTables();
    const [doc] = await sql`SELECT title FROM trust_docs WHERE id = ${req.params.docId}`.catch(() => []);
    const { name, email } = req.body || {};
    await sql`INSERT INTO doc_requests (board_id, doc_id, viewer_email, viewer_name, kind, body)
              VALUES (${String(board.id)}, ${req.params.docId}, ${email || null}, ${name || null}, 'open', ${doc ? doc.title : ''})`.catch(() => {});
    await logActivity({ boardId: board.id, kind: 'doc_opened',
      title: `Document opened: ${doc ? doc.title : 'document'}`,
      body: [name, email].filter(Boolean).join(' · '), payload: { docId: req.params.docId } });
  } catch (err) {
    console.error('doc open log failed:', err.message);
  }
});

app.post('/api/share/:token/docs/request', contactLimit, async (req, res) => {
  const { body, name, email } = req.body || {};
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'Tell us what you need' });
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    await ensureDocTables();
    await sql`INSERT INTO doc_requests (board_id, viewer_email, viewer_name, kind, body)
              VALUES (${String(board.id)}, ${email || null}, ${name || null}, 'request', ${String(body).trim()})`;
    await logActivity({ boardId: board.id, kind: 'doc_requested',
      title: 'Document requested', body: String(body).trim(),
      payload: { name: name || '', email: email || '' } });
    res.json({ ok: true });
  } catch (err) {
    console.error('doc request error:', err);
    res.status(500).json({ error: 'Failed to send the request' });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  ROI AND LEADERSHIP REPORTING
// ══════════════════════════════════════════════════════════════════════════════

async function ensureRoiTables() {
  return runOnce('ensureRoiTables', async () => {
  await sql`CREATE TABLE IF NOT EXISTS deal_roi (
    deal_id UUID PRIMARY KEY,
    people NUMERIC DEFAULT 0,
    hours_per_week NUMERIC DEFAULT 0,
    hourly_cost NUMERIC DEFAULT 0,
    weeks_per_year NUMERIC DEFAULT 46,
    efficiency_gain NUMERIC DEFAULT 0,
    other_savings NUMERIC DEFAULT 0,
    other_savings_label TEXT DEFAULT '',
    tools_replaced NUMERIC DEFAULT 0,
    tools_replaced_label TEXT DEFAULT '',
    one_time_cost NUMERIC DEFAULT 0,
    annual_cost NUMERIC,
    notes TEXT DEFAULT '',
    updated_by TEXT DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`CREATE TABLE IF NOT EXISTS org_settings (
    org_id TEXT PRIMARY KEY,
    quota_amount NUMERIC,
    quota_period TEXT DEFAULT 'quarter',
    currency TEXT DEFAULT 'USD',
    coverage_target NUMERIC DEFAULT 3,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`.catch(() => {});
  await sql`ALTER TABLE deals ADD COLUMN IF NOT EXISTS owner_id UUID`.catch(() => {});
  });
}

const ROI_DEFAULTS = {
  people: 0, hours_per_week: 0, hourly_cost: 0, weeks_per_year: 46,
  efficiency_gain: 0, other_savings: 0, other_savings_label: '',
  tools_replaced: 0, tools_replaced_label: '', one_time_cost: 0,
  annual_cost: null, notes: '',
};

// Deliberately simple arithmetic, and every intermediate value is returned so
// the page can show its working. A CFO rejects an ROI number they cannot
// take apart, so nothing here is a black box.
function computeRoi(raw, dealAmount) {
  const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const i = { ...ROI_DEFAULTS, ...(raw || {}) };
  const people = n(i.people), hrs = n(i.hours_per_week), rate = n(i.hourly_cost);
  const weeks = n(i.weeks_per_year) || 46;
  // A gain may arrive as 0.3 or as 30; treat anything above 1 as a percentage.
  let gain = n(i.efficiency_gain);
  if (gain > 1) gain = gain / 100;
  gain = Math.max(0, Math.min(1, gain));

  const hoursPerYear = people * hrs * weeks;
  const labourCostToday = hoursPerYear * rate;
  const hoursSaved = hoursPerYear * gain;
  const labourSaving = labourCostToday * gain;
  const other = n(i.other_savings);
  const tools = n(i.tools_replaced);
  const annualBenefit = labourSaving + other + tools;

  const annualCost = i.annual_cost === null || i.annual_cost === undefined || i.annual_cost === ''
    ? n(dealAmount) : n(i.annual_cost);
  const oneTime = n(i.one_time_cost);

  const netYearOne = annualBenefit - annualCost - oneTime;
  const firstYearCost = annualCost + oneTime;
  const roiPct = firstYearCost > 0 ? Math.round((netYearOne / firstYearCost) * 100) : null;
  const monthlyBenefit = annualBenefit / 12;
  const paybackMonths = monthlyBenefit > 0 ? Math.round((firstYearCost / monthlyBenefit) * 10) / 10 : null;
  const threeYearNet = (annualBenefit * 3) - (annualCost * 3) - oneTime;

  const complete = annualBenefit > 0 && firstYearCost > 0;
  return {
    inputs: { ...i, annual_cost: annualCost },
    hoursPerYear: Math.round(hoursPerYear),
    hoursSaved: Math.round(hoursSaved),
    labourCostToday: Math.round(labourCostToday),
    labourSaving: Math.round(labourSaving),
    otherSavings: Math.round(other),
    toolsReplaced: Math.round(tools),
    annualBenefit: Math.round(annualBenefit),
    annualCost: Math.round(annualCost),
    oneTimeCost: Math.round(oneTime),
    firstYearCost: Math.round(firstYearCost),
    netYearOne: Math.round(netYearOne),
    threeYearNet: Math.round(threeYearNet),
    roiPct, paybackMonths, complete,
  };
}

async function loadRoi(dealId, dealAmount) {
  await ensureRoiTables();
  const [row] = await sql`SELECT * FROM deal_roi WHERE deal_id = ${dealId}`.catch(() => []);
  return computeRoi(row || null, dealAmount);
}

async function saveRoi(dealId, body, who) {
  await ensureRoiTables();
  const n = (v, d) => {
    if (v === undefined || v === null || v === '') return d;
    const x = Number(v); return Number.isFinite(x) ? x : d;
  };
  const v = {
    people: n(body.people, 0), hours: n(body.hoursPerWeek, 0), rate: n(body.hourlyCost, 0),
    weeks: n(body.weeksPerYear, 46), gain: n(body.efficiencyGain, 0),
    other: n(body.otherSavings, 0), otherLabel: body.otherSavingsLabel || '',
    tools: n(body.toolsReplaced, 0), toolsLabel: body.toolsReplacedLabel || '',
    oneTime: n(body.oneTimeCost, 0),
    annual: body.annualCost === '' || body.annualCost === null || body.annualCost === undefined
      ? null : n(body.annualCost, null),
    notes: body.notes || '',
  };
  await sql`
    INSERT INTO deal_roi (deal_id, people, hours_per_week, hourly_cost, weeks_per_year,
      efficiency_gain, other_savings, other_savings_label, tools_replaced, tools_replaced_label,
      one_time_cost, annual_cost, notes, updated_by, updated_at)
    VALUES (${dealId}, ${v.people}, ${v.hours}, ${v.rate}, ${v.weeks}, ${v.gain},
            ${v.other}, ${v.otherLabel}, ${v.tools}, ${v.toolsLabel}, ${v.oneTime},
            ${v.annual}, ${v.notes}, ${who || ''}, NOW())
    ON CONFLICT (deal_id) DO UPDATE SET
      people = EXCLUDED.people, hours_per_week = EXCLUDED.hours_per_week,
      hourly_cost = EXCLUDED.hourly_cost, weeks_per_year = EXCLUDED.weeks_per_year,
      efficiency_gain = EXCLUDED.efficiency_gain, other_savings = EXCLUDED.other_savings,
      other_savings_label = EXCLUDED.other_savings_label, tools_replaced = EXCLUDED.tools_replaced,
      tools_replaced_label = EXCLUDED.tools_replaced_label, one_time_cost = EXCLUDED.one_time_cost,
      annual_cost = EXCLUDED.annual_cost, notes = EXCLUDED.notes,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
}

app.get('/api/deals/:id/roi', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id, amount, name FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    res.json(await loadRoi(deal.id, deal.amount));
  } catch (err) {
    console.error('roi load error:', err);
    res.status(500).json({ error: 'Failed to load ROI: ' + (err.message || String(err)) });
  }
});

app.patch('/api/deals/:id/roi', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    const [deal] = await sql`SELECT id, amount, name FROM deals WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!deal) return res.status(404).json({ error: 'Deal not found' });
    await saveRoi(deal.id, req.body || {}, req.user.email || 'rep');
    const out = await loadRoi(deal.id, deal.amount);
    await logActivity({ orgId: req.user.orgId, dealId: deal.id, kind: 'roi_updated',
      title: `Business case updated: ${deal.name}`,
      body: out.complete ? `Annual benefit ${out.annualBenefit}, ROI ${out.roiPct}%, payback ${out.paybackMonths} months` : 'Inputs changed',
      payload: { annualBenefit: out.annualBenefit, roiPct: out.roiPct, paybackMonths: out.paybackMonths } });
    res.json(out);
  } catch (err) {
    console.error('roi save error:', err);
    res.status(500).json({ error: 'Failed to save ROI: ' + (err.message || String(err)) });
  }
});

// The champion can run the numbers on their own assumptions. That is the whole
// point — a business case the buyer built is one they will defend internally.
app.get('/api/share/:token/roi', async (req, res) => {
  try {
    const [board] = await sql`SELECT deal_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    if (!board.deal_id) return res.json({ available: false });
    await ensureDealTables();
    const [deal] = await sql`SELECT id, amount FROM deals WHERE id = ${board.deal_id}`.catch(() => []);
    if (!deal) return res.json({ available: false });
    res.json({ available: true, ...(await loadRoi(deal.id, deal.amount)) });
  } catch (err) {
    console.error('share roi error:', err);
    res.status(500).json({ error: 'Failed to load' });
  }
});

app.patch('/api/share/:token/roi', async (req, res) => {
  try {
    const [board] = await sql`SELECT id, deal_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board || !board.deal_id) return res.status(404).json({ error: 'Not found' });
    await ensureDealTables();
    const [deal] = await sql`SELECT id, amount, name FROM deals WHERE id = ${board.deal_id}`.catch(() => []);
    if (!deal) return res.status(404).json({ error: 'Not found' });
    const who = (req.body && (req.body.name || req.body.email)) || 'buyer';
    await saveRoi(deal.id, req.body || {}, who);
    const out = await loadRoi(deal.id, deal.amount);
    await logActivity({ boardId: board.id, dealId: deal.id, kind: 'roi_buyer_edit',
      title: 'Buyer adjusted the business case',
      body: out.complete ? `Their numbers: annual benefit ${out.annualBenefit}, ROI ${out.roiPct}%, payback ${out.paybackMonths} months` : 'Inputs changed',
      payload: { by: who, annualBenefit: out.annualBenefit, roiPct: out.roiPct } });
    res.json(out);
  } catch (err) {
    console.error('share roi save error:', err);
    res.status(500).json({ error: 'Failed to save' });
  }
});

// ── LEADERSHIP SETTINGS ─────────────────────────────────────────────────────

app.get('/api/settings/leadership', requireAuth, async (req, res) => {
  try {
    await ensureRoiTables();
    const [s] = await sql`SELECT * FROM org_settings WHERE org_id = ${req.user.orgId}`.catch(() => []);
    res.json(s || { org_id: req.user.orgId, quota_amount: null, quota_period: 'quarter',
                    currency: 'USD', coverage_target: 3 });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load settings: ' + (err.message || String(err)) });
  }
});

app.post('/api/settings/leadership', requireAuth, async (req, res) => {
  const { quotaAmount, quotaPeriod, currency, coverageTarget } = req.body || {};
  try {
    await ensureRoiTables();
    const amt = quotaAmount === '' || quotaAmount === null || quotaAmount === undefined ? null : Number(quotaAmount);
    const cov = Number(coverageTarget) > 0 ? Number(coverageTarget) : 3;
    const [s] = await sql`
      INSERT INTO org_settings (org_id, quota_amount, quota_period, currency, coverage_target, updated_at)
      VALUES (${req.user.orgId}, ${amt}, ${quotaPeriod || 'quarter'}, ${currency || 'USD'}, ${cov}, NOW())
      ON CONFLICT (org_id) DO UPDATE SET
        quota_amount = EXCLUDED.quota_amount, quota_period = EXCLUDED.quota_period,
        currency = EXCLUDED.currency, coverage_target = EXCLUDED.coverage_target, updated_at = NOW()
      RETURNING *`;
    res.json(s);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save settings: ' + (err.message || String(err)) });
  }
});

// ── LEADERSHIP DASHBOARD ────────────────────────────────────────────────────
// One pass over the org: pipeline, health, people, content and ROI. Every
// number here is derived from buyer behaviour or from deal records the rep
// edits in one place, so there is nothing to reconcile against the CRM.

app.get('/api/leadership', requireAuth, async (req, res) => {
  try {
    await ensureDealTables();
    await ensureRoiTables();
    await ensureViewerTables().catch(() => {});

    const [settings] = await sql`SELECT * FROM org_settings WHERE org_id = ${req.user.orgId}`.catch(() => []);
    const quota = settings && settings.quota_amount !== null ? Number(settings.quota_amount) : null;
    const coverageTarget = settings && settings.coverage_target ? Number(settings.coverage_target) : 3;

    const allDeals = await sql`SELECT * FROM deals WHERE org_id = ${req.user.orgId}`;
    const open = allDeals.filter(d => !['closed_won', 'closed_lost'].includes(d.stage));
    const won = allDeals.filter(d => d.stage === 'closed_won');
    const lost = allDeals.filter(d => d.stage === 'closed_lost');
    const amt = d => d.amount === null || d.amount === undefined ? 0 : Number(d.amount);

    // ── Pipeline by stage
    const byStage = DEAL_STAGES.filter(s => !s.startsWith('closed')).map(s => {
      const list = open.filter(d => d.stage === s);
      return { stage: s, count: list.length, value: list.reduce((t, d) => t + amt(d), 0) };
    });
    const openValue = open.reduce((t, d) => t + amt(d), 0);

    // ── Per-deal risk and ROI, gathered once and reused everywhere below
    await ensureDealStepTables();
    const detail = [];
    for (const d of open) {
      const risk = await dealRisk(d);
      const roi = await loadRoi(d.id, d.amount);
      const plan = await buyerPlan(d.id).catch(() => null);
      detail.push({ deal: d, risk, roi, plan });
    }

    const atRisk = detail.filter(x => x.risk.health === 'at_risk' || x.risk.health === 'critical');
    const singleThreaded = detail.filter(x => x.risk.flags.some(f => f.key === 'single_threaded' || f.key === 'no_engagement'));
    const noEcon = detail.filter(x => x.risk.flags.some(f => f.key === 'no_economic_buyer'));
    const noEvent = detail.filter(x => x.risk.flags.some(f => f.key === 'no_compelling_event'));
    const engagedCounts = detail.map(x => x.risk.coverage.engagedCount);
    const avgStakeholders = engagedCounts.length
      ? Math.round((engagedCounts.reduce((a, b) => a + b, 0) / engagedCounts.length) * 10) / 10 : 0;
    const rolesPct = detail.length
      ? Math.round(detail.reduce((t, x) => t + (x.risk.coverage.requiredTotal
          ? x.risk.coverage.requiredMet / x.risk.coverage.requiredTotal : 0), 0) / detail.length * 100)
      : 0;

    // ── ROI across the pipeline
    const withCase = detail.filter(x => x.roi.complete);
    const roiSummary = {
      dealsWithCase: withCase.length,
      pct: open.length ? Math.round((withCase.length / open.length) * 100) : 0,
      annualBenefit: withCase.reduce((t, x) => t + x.roi.annualBenefit, 0),
      medianRoiPct: (() => {
        const v = withCase.map(x => x.roi.roiPct).filter(x => x !== null).sort((a, b) => a - b);
        return v.length ? v[Math.floor(v.length / 2)] : null;
      })(),
      medianPayback: (() => {
        const v = withCase.map(x => x.roi.paybackMonths).filter(x => x !== null).sort((a, b) => a - b);
        return v.length ? v[Math.floor(v.length / 2)] : null;
      })(),
      valueWithCase: withCase.reduce((t, x) => t + amt(x.deal), 0),
    };

    // ── Won / lost
    const closedTotal = won.length + lost.length;
    const cycleDays = won.map(d => Math.max(0, Math.round(
      (new Date(d.updated_at).getTime() - new Date(d.created_at).getTime()) / 86400000)))
      .filter(x => x > 0).sort((a, b) => a - b);
    const outcomes = {
      won: won.length, lost: lost.length,
      wonValue: won.reduce((t, d) => t + amt(d), 0),
      winRate: closedTotal ? Math.round((won.length / closedTotal) * 100) : null,
      medianCycleDays: cycleDays.length ? cycleDays[Math.floor(cycleDays.length / 2)] : null,
    };

    // ── Reps: attributed by deal owner, falling back to who built the demos
    const members = await sql`
      SELECT u.id, u.email, u.full_name FROM users u
      JOIN memberships m ON m.user_id::text = u.id::text
      WHERE m.org_id::text = ${String(req.user.orgId)}`.catch(() => []);
    const boardOwners = await sql`
      SELECT deal_id, created_by, COUNT(*)::int AS n FROM boards
      WHERE org_id = ${req.user.orgId} AND deal_id IS NOT NULL
      GROUP BY deal_id, created_by`.catch(() => []);
    const ownerOfDeal = {};
    boardOwners.forEach(b => { if (!ownerOfDeal[b.deal_id]) ownerOfDeal[b.deal_id] = b.created_by; });

    const repMap = {};
    const repFor = id => {
      const key = id || 'unassigned';
      if (!repMap[key]) {
        const u = members.find(m => String(m.id) === String(id));
        repMap[key] = { id: key, name: (u && (u.full_name || u.email)) || 'Unassigned',
          deals: 0, pipeline: 0, won: 0, wonValue: 0, atRisk: 0, singleThreaded: 0,
          planPct: 0, _planN: 0, engaged: 0, withCase: 0 };
      }
      return repMap[key];
    };
    detail.forEach(x => {
      const r = repFor(x.deal.owner_id || ownerOfDeal[x.deal.id]);
      r.deals++; r.pipeline += amt(x.deal);
      if (x.risk.health === 'at_risk' || x.risk.health === 'critical') r.atRisk++;
      if (x.risk.flags.some(f => f.key === 'single_threaded' || f.key === 'no_engagement')) r.singleThreaded++;
      r.planPct += (x.risk.plan && x.risk.plan.pct) || 0; r._planN++;
      r.engaged += x.risk.coverage.engagedCount;
      if (x.roi.complete) r.withCase++;
    });
    won.forEach(d => { const r = repFor(d.owner_id || ownerOfDeal[d.id]); r.won++; r.wonValue += amt(d); });
    const reps = Object.values(repMap).map(r => ({
      ...r,
      planPct: r._planN ? Math.round(r.planPct / r._planN) : 0,
      avgStakeholders: r.deals ? Math.round((r.engaged / r.deals) * 10) / 10 : 0,
    })).sort((a, b) => (b.pipeline + b.wonValue) - (a.pipeline + a.wonValue));

    // ── Demos: what actually earns attention, and what gets flagged must-see
    const demoRows = await sql`
      SELECT v.id::text AS id, v.title,
             COUNT(DISTINCT w.viewer_id)::int AS viewers,
             COALESCE(SUM(w.seconds), 0)::int AS secs
      FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      JOIN boards b ON b.id::text = bv.board_id::text
      LEFT JOIN watch_events w ON w.video_id::text = v.id::text AND w.board_id::text = bv.board_id::text
      WHERE b.org_id = ${req.user.orgId}
      GROUP BY v.id, v.title`.catch(() => []);
    const signalRows = await sql`
      SELECT r.video_id::text AS id, r.signal, COUNT(*)::int AS n
      FROM viewer_ratings r
      JOIN board_viewers bvw ON bvw.id = r.viewer_id
      JOIN boards b ON b.id::text = bvw.board_id::text
      WHERE b.org_id = ${req.user.orgId}
      GROUP BY r.video_id, r.signal`.catch(() => []);
    const sigBy = {};
    signalRows.forEach(s => {
      sigBy[s.id] = sigBy[s.id] || { green: 0, yellow: 0, red: 0 };
      if (sigBy[s.id][s.signal] !== undefined) sigBy[s.id][s.signal] = s.n;
    });
    const demos = demoRows.map(d => {
      const s = sigBy[d.id] || { green: 0, yellow: 0, red: 0 };
      const rated = s.green + s.yellow + s.red;
      return { id: d.id, title: d.title, viewers: d.viewers, minutes: Math.round(d.secs / 60),
               green: s.green, red: s.red,
               greenPct: rated ? Math.round((s.green / rated) * 100) : null };
    }).sort((a, b) => b.minutes - a.minutes).slice(0, 10);

    // ── Needs attention: worst first, with the single clearest reason
    const attention = atRisk.sort((a, b) => b.risk.score - a.risk.score).slice(0, 8).map(x => ({
      id: x.deal.id, name: x.deal.name, amount: amt(x.deal), stage: x.deal.stage,
      health: x.risk.health, close_date: x.deal.close_date,
      reason: (x.risk.flags.find(f => f.severity === 'high') || x.risk.flags[0] || {}).label || '',
    }));

    res.json({
      settings: { quota, quotaPeriod: (settings && settings.quota_period) || 'quarter',
                  currency: (settings && settings.currency) || 'USD', coverageTarget },
      pipeline: {
        openValue, openCount: open.length, byStage,
        coverage: quota && quota > 0 ? Math.round((openValue / quota) * 100) / 100 : null,
        coverageTarget,
      },
      health: {
        atRisk: atRisk.length, atRiskValue: atRisk.reduce((t, x) => t + amt(x.deal), 0),
        singleThreaded: singleThreaded.length, noEconomicBuyer: noEcon.length,
        noCompellingEvent: noEvent.length, avgStakeholders, rolesPct,
      },
      // Where the buyer is, as opposed to where the rep says the deal is.
      // A deal can sit in Evaluation for weeks with procurement untouched.
      buyerPlan: {
        avgPct: detail.length
          ? Math.round(detail.reduce((t, x) => t + ((x.plan && x.plan.pct) || 0), 0) / detail.length) : 0,
        notStarted: detail.filter(x => !x.plan || x.plan.done + x.plan.doing === 0).length,
        noSignatureDate: detail.filter(x => !x.plan || !x.plan.signatureDate).length,
        inProcurement: detail.filter(x => x.plan && /procurement|budget|sign/i.test(x.plan.current || '')).length,
        deals: detail
          .map(x => ({
            id: x.deal.id, name: x.deal.name, account: x.deal.account,
            stage: x.deal.stage, amount: x.deal.amount,
            pct: (x.plan && x.plan.pct) || 0,
            done: (x.plan && x.plan.done) || 0,
            total: (x.plan && x.plan.total) || 0,
            current: (x.plan && x.plan.current) || null,
            signatureDate: (x.plan && x.plan.signatureDate) || null,
          }))
          .sort((a, b) => a.pct - b.pct),
      },
      outcomes, roi: roiSummary, reps, demos, attention,
    });
  } catch (err) {
    console.error('leadership error:', err);
    res.status(500).json({ error: 'Failed to build the dashboard: ' + (err.message || String(err)) });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  WHO IS SENDING THIS: the person behind the demo, not "your rep"
// ══════════════════════════════════════════════════════════════════════════════

async function ensureProfileColumns() {
  return runOnce('ensureProfileColumns', async () => {
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`.catch(() => {});
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT`.catch(() => {});
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`.catch(() => {});
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS calendar_url TEXT`.catch(() => {});
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT`.catch(() => {});
  });
}

app.get('/api/me/profile', requireAuth, async (req, res) => {
  try {
    await ensureProfileColumns();
    const [u] = await sql`
      SELECT id, email, full_name, avatar_url, job_title, phone, calendar_url, bio
      FROM users WHERE id = ${req.user.userId}`;
    if (!u) return res.status(404).json({ error: 'Profile not found' });
    res.json(u);
  } catch (err) {
    console.error('profile load error:', err);
    res.status(500).json({ error: 'Failed to load your profile: ' + (err.message || String(err)) });
  }
});

app.patch('/api/me/profile', requireAuth, async (req, res) => {
  const { fullName, avatarUrl, jobTitle, phone, calendarUrl, bio } = req.body || {};
  try {
    await ensureProfileColumns();
    const [u] = await sql`
      UPDATE users SET
        full_name    = COALESCE(${fullName === undefined ? null : fullName}, full_name),
        avatar_url   = COALESCE(${avatarUrl === undefined ? null : avatarUrl}, avatar_url),
        job_title    = COALESCE(${jobTitle === undefined ? null : jobTitle}, job_title),
        phone        = COALESCE(${phone === undefined ? null : phone}, phone),
        calendar_url = COALESCE(${calendarUrl === undefined ? null : calendarUrl}, calendar_url),
        bio          = COALESCE(${bio === undefined ? null : bio}, bio)
      WHERE id = ${req.user.userId}
      RETURNING id, email, full_name, avatar_url, job_title, phone, calendar_url, bio`;
    if (!u) return res.status(404).json({ error: 'Profile not found' });
    res.json(u);
  } catch (err) {
    console.error('profile save error:', err);
    res.status(500).json({ error: 'Failed to save your profile: ' + (err.message || String(err)) });
  }
});

// Clearing a field needs an explicit empty string, which COALESCE above would
// ignore, so removing the photo gets its own route.
app.delete('/api/me/profile/avatar', requireAuth, async (req, res) => {
  try {
    await ensureProfileColumns();
    await sql`UPDATE users SET avatar_url = NULL WHERE id = ${req.user.userId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove the photo' });
  }
});

// The host of a demo board: whoever built it. Only ever the public-facing
// fields — never the email unless they have given a way to be reached.
async function boardHost(board) {
  if (!board || !board.created_by) return null;
  try {
    await ensureProfileColumns();
    const [u] = await sql`
      SELECT full_name, email, avatar_url, job_title, calendar_url, bio
      FROM users WHERE id = ${board.created_by}`;
    if (!u) return null;
    const name = (u.full_name || '').trim();
    return {
      name: name || (u.email ? u.email.split('@')[0] : ''),
      firstName: (name ? name.split(/\s+/)[0] : (u.email ? u.email.split('@')[0] : '')) || '',
      email: u.email || '',
      avatarUrl: u.avatar_url || '',
      jobTitle: u.job_title || '',
      calendarUrl: u.calendar_url || '',
      bio: u.bio || '',
    };
  } catch (err) {
    console.error('host lookup failed (non-fatal):', err.message);
    return null;
  }
}


// ══════════════════════════════════════════════════════════════════════════════
//  ONBOARDING: trials are requested, reviewed, then approved
// ══════════════════════════════════════════════════════════════════════════════

// Set SUPER_ADMINS in the environment to change who can approve accounts.
// Kept as a default here so there is an administrator on the very first deploy.
const SUPER_ADMINS = (process.env.SUPER_ADMINS || 'matt@cclosed.com')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

function isSuperAdmin(email) {
  return !!email && SUPER_ADMINS.includes(String(email).toLowerCase());
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || !isSuperAdmin(req.user.email)) {
    return res.status(403).json({ error: 'Administrator access only' });
  }
  next();
}

// What a sandbox account can see. Everything else is hidden until the account
// is moved to the full tier — a trial should meet the demo product, not the
// whole revenue stack.
const SANDBOX_TABS = ['boards', 'videos', 'tours', 'profile'];

async function ensureAccountColumns() {
  return runOnce('ensureAccountColumns', async () => {
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS tier TEXT DEFAULT 'full'`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ DEFAULT NOW()`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS approved_by TEXT`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS decline_reason TEXT`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ`.catch(() => {});
  await sql`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS signup_note TEXT`.catch(() => {});
  // Everything that existed before this feature keeps working: no status means active.
  await sql`UPDATE organizations SET status = 'active' WHERE status IS NULL`.catch(() => {});
  await sql`UPDATE organizations SET tier = 'full' WHERE tier IS NULL`.catch(() => {});
  });
}

function accountEmailHtml({ name, orgName, appUrl, approved, reason }) {
  const base = 'font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;padding:28px;color:#111';
  if (approved) {
    return `<div style="${base}">
      <h2 style="margin:0 0 14px;font-size:20px">You're in, ${name || 'there'}.</h2>
      <p style="line-height:1.6;color:#333">Your account for <strong>${orgName}</strong> has been approved. You can sign in now.</p>
      <p style="margin:22px 0"><a href="${appUrl}/login.html" style="background:#2563EB;color:#fff;text-decoration:none;padding:11px 20px;border-radius:9px;font-weight:700;display:inline-block">Sign in</a></p>
      <p style="line-height:1.6;color:#666;font-size:13px">Start by uploading a video and building your first demo board.</p>
    </div>`;
  }
  return `<div style="${base}">
    <h2 style="margin:0 0 14px;font-size:20px">About your request</h2>
    <p style="line-height:1.6;color:#333">Thanks for your interest in an account for <strong>${orgName}</strong>. We're not able to approve it right now.</p>
    ${reason ? `<p style="line-height:1.6;color:#333">${reason}</p>` : ''}
    <p style="line-height:1.6;color:#666;font-size:13px">If you think this is a mistake, just reply to this email.</p>
  </div>`;
}

// A brand-new account should not open onto an empty screen. This seeds the
// shape of the product — a deal and a board with the partner plan on it — and
// nothing pretending to be real data.
async function seedSandbox(orgId, userId) {
  try {
    await ensureBoardTables().catch(() => {});
    await ensureDealTables().catch(() => {});
    const existing = await sql`SELECT id FROM boards WHERE org_id::text = ${String(orgId)} LIMIT 1`.catch(() => []);
    if (existing.length) return false;

    const [deal] = await sql`
      INSERT INTO deals (org_id, owner_id, name, account, stage, next_step)
      VALUES (${orgId}, ${userId || null}, 'Sample deal — rename or delete me', 'Sample Account',
              'discovery', 'Upload a video and build your first demo')
      RETURNING id`;
    await seedPartnerPlan(String(deal.id)).catch(() => {});

    const boardId = uuidv4();
    const shareToken = crypto.randomBytes(12).toString('hex');
    await sql`
      INSERT INTO boards (id, org_id, created_by, title, prospect_org, prospect_color,
                          share_token, personalized_intro, deal_id, deal_order)
      VALUES (${boardId}, ${orgId}, ${userId || null}, 'Your first demo board', 'Sample Account',
              '#2563EB', ${shareToken},
              ${'Hi there,\n\nThis is a sample board so you can see what your buyers will see. Upload a video, attach it here, and send it for real.'},
              ${deal.id}, 0)`;
    return true;
  } catch (err) {
    console.error('sandbox seed failed (non-fatal):', err.message);
    return false;
  }
}

// ── SIGN UP: creates a pending account, never a session ─────────────────────

async function handleSignup(req, res) {
  const { email, password, fullName, name, orgName, company, note } = req.body || {};
  const who = fullName || name || '';
  const org = orgName || company || (who ? `${who}'s team` : '');
  if (!email || !password || !org) {
    return res.status(400).json({ error: 'Email, password and a company name are all needed' });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: 'Password needs to be at least 8 characters' });
  }
  try {
    await ensureAccountColumns();
    const lower = String(email).toLowerCase().trim();
    const existing = await sql`SELECT id FROM users WHERE email = ${lower}`;
    if (existing.length > 0) return res.status(409).json({ error: 'That email is already registered' });

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = uuidv4();
    const orgId = uuidv4();
    const slug = slugify(org) + '-' + Math.random().toString(36).slice(2, 6);

    // An administrator signing up is approved on the spot — otherwise the very
    // first account would have nobody able to let it in.
    const auto = isSuperAdmin(lower);

    await sql`INSERT INTO users (id, email, password_hash, full_name)
              VALUES (${userId}, ${lower}, ${passwordHash}, ${who})`;
    await sql`INSERT INTO organizations (id, name, slug, plan, status, tier, requested_at, approved_at, signup_note)
              VALUES (${orgId}, ${org}, ${slug}, 'trial',
                      ${auto ? 'active' : 'pending'}, ${auto ? 'full' : 'sandbox'},
                      NOW(), ${auto ? new Date().toISOString() : null}, ${note || ''})`;
    await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${userId}, ${orgId}, 'owner')`;

    if (auto) {
      await seedSandbox(orgId, userId).catch(() => {});
      const token = jwt.sign({ userId, orgId, email: lower, role: 'owner' },
        process.env.JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
      return res.json({ token, userId, orgId, email: lower, fullName: who, orgName: org,
                        status: 'active', tier: 'full',
                        user: { id: userId, email: lower, full_name: who } });
    }

    // Tell the administrators there is someone waiting.
    const appUrl = process.env.APP_URL || 'https://demoflow.onrender.com';
    for (const admin of SUPER_ADMINS) {
      await sendEmail({
        to: admin,
        subject: `New trial request: ${org}`,
        html: `<div style="font-family:-apple-system,sans-serif;padding:24px;max-width:520px">
          <h2 style="font-size:18px;margin:0 0 12px">New trial request</h2>
          <p style="line-height:1.7;color:#333;margin:0 0 14px">
            <strong>${who || 'Someone'}</strong> (${lower}) asked for access for <strong>${org}</strong>.
            ${note ? `<br/><br/>They said: ${String(note).slice(0, 400)}` : ''}
          </p>
          <p><a href="${appUrl}/app" style="background:#2563EB;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700;display:inline-block">Review it</a></p>
        </div>`,
      }).catch(() => {});
    }

    res.json({ pending: true, status: 'pending',
      message: 'Thanks — your request is in. We review these by hand and will email you as soon as it is approved.' });
  } catch (err) {
    console.error('signup error:', err);
    res.status(500).json({ error: 'Could not create the account: ' + (err.message || String(err)) });
  }
}

app.post('/api/auth/register', handleSignup);

// ── ADMIN: review the queue ─────────────────────────────────────────────────

app.get('/api/admin/accounts', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    await ensureAccountColumns();
    const rows = await sql`
      SELECT o.id, o.name, o.slug, o.plan, o.status, o.tier, o.requested_at, o.approved_at,
             o.approved_by, o.decline_reason, o.signup_note, o.created_at,
             (SELECT COUNT(*)::int FROM memberships m WHERE m.org_id::text = o.id::text) AS members,
             (SELECT COUNT(*)::int FROM boards b WHERE b.org_id::text = o.id::text) AS boards
      FROM organizations o
      ORDER BY (o.status = 'pending') DESC, o.requested_at DESC NULLS LAST, o.created_at DESC
      LIMIT 200`.catch(async () => await sql`
      SELECT o.id, o.name, o.slug, o.plan, o.status, o.tier, o.requested_at, o.approved_at,
             o.approved_by, o.decline_reason, o.signup_note, o.created_at,
             0 AS members, 0 AS boards
      FROM organizations o ORDER BY o.created_at DESC LIMIT 200`);
    const out = [];
    for (const o of rows) {
      const [owner] = await sql`
        SELECT u.email, u.full_name FROM users u
        JOIN memberships m ON m.user_id::text = u.id::text
        WHERE m.org_id::text = ${String(o.id)} ORDER BY m.role = 'owner' DESC LIMIT 1`.catch(() => []);
      out.push({ ...o, ownerEmail: owner ? owner.email : '', ownerName: owner ? owner.full_name : '' });
    }
    res.json({ accounts: out, admins: SUPER_ADMINS, sandboxTabs: SANDBOX_TABS });
  } catch (err) {
    console.error('admin list error:', err);
    res.status(500).json({ error: 'Failed to load accounts: ' + (err.message || String(err)) });
  }
});

app.post('/api/admin/accounts/:orgId/approve', requireAuth, requireSuperAdmin, async (req, res) => {
  const { tier, trialDays } = req.body || {};
  try {
    await ensureAccountColumns();
    const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.params.orgId}`;
    if (!org) return res.status(404).json({ error: 'Account not found' });

    const days = Number(trialDays) > 0 ? Number(trialDays) : 30;
    const ends = new Date(Date.now() + days * 86400000).toISOString();
    const [updated] = await sql`
      UPDATE organizations SET status = 'active', tier = ${tier === 'full' ? 'full' : 'sandbox'},
        approved_at = NOW(), approved_by = ${req.user.email}, decline_reason = NULL,
        trial_ends_at = ${ends}
      WHERE id = ${org.id} RETURNING *`;

    const [owner] = await sql`
      SELECT u.id, u.email, u.full_name FROM users u
      JOIN memberships m ON m.user_id::text = u.id::text
      WHERE m.org_id::text = ${String(org.id)} ORDER BY m.role = 'owner' DESC LIMIT 1`.catch(() => []);
    await seedSandbox(org.id, owner ? owner.id : null).catch(() => {});

    let emailed = false;
    if (owner && owner.email) {
      const r = await sendEmail({
        to: owner.email,
        subject: `Your ${org.name} account is approved`,
        html: accountEmailHtml({ name: owner.full_name, orgName: org.name,
          appUrl: process.env.APP_URL || 'https://demoflow.onrender.com', approved: true }),
      }).catch(() => ({ ok: false }));
      emailed = !!(r && r.ok);
    }
    res.json({ ok: true, account: updated, emailed });
  } catch (err) {
    console.error('approve error:', err);
    res.status(500).json({ error: 'Failed to approve: ' + (err.message || String(err)) });
  }
});

app.post('/api/admin/accounts/:orgId/decline', requireAuth, requireSuperAdmin, async (req, res) => {
  const { reason } = req.body || {};
  try {
    await ensureAccountColumns();
    const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.params.orgId}`;
    if (!org) return res.status(404).json({ error: 'Account not found' });
    const [updated] = await sql`
      UPDATE organizations SET status = 'declined', decline_reason = ${reason || ''},
        approved_by = ${req.user.email}
      WHERE id = ${org.id} RETURNING *`;
    const [owner] = await sql`
      SELECT u.email, u.full_name FROM users u JOIN memberships m ON m.user_id::text = u.id::text
      WHERE m.org_id::text = ${String(org.id)} ORDER BY m.role = 'owner' DESC LIMIT 1`.catch(() => []);
    if (owner && owner.email) {
      await sendEmail({
        to: owner.email,
        subject: 'About your account request',
        html: accountEmailHtml({ name: owner.full_name, orgName: org.name, approved: false, reason }),
      }).catch(() => {});
    }
    res.json({ ok: true, account: updated });
  } catch (err) {
    console.error('decline error:', err);
    res.status(500).json({ error: 'Failed to decline: ' + (err.message || String(err)) });
  }
});

// Move an account between sandbox and full, or suspend it.
app.patch('/api/admin/accounts/:orgId', requireAuth, requireSuperAdmin, async (req, res) => {
  const { tier, status } = req.body || {};
  try {
    await ensureAccountColumns();
    if (tier && !['sandbox', 'full'].includes(tier)) return res.status(400).json({ error: 'Unknown tier' });
    if (status && !['active', 'pending', 'declined', 'suspended'].includes(status)) {
      return res.status(400).json({ error: 'Unknown status' });
    }
    const [updated] = await sql`
      UPDATE organizations SET
        tier = COALESCE(${tier === undefined ? null : tier}, tier),
        status = COALESCE(${status === undefined ? null : status}, status)
      WHERE id = ${req.params.orgId} RETURNING *`;
    if (!updated) return res.status(404).json({ error: 'Account not found' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update: ' + (err.message || String(err)) });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  TENANT ISOLATION
//  Every route that takes an id from the URL must prove that id belongs to the
//  caller's organisation before touching it. Without this, knowing a UUID is
//  the same as having permission, across organisations.
// ══════════════════════════════════════════════════════════════════════════════

// Both sides cast: these tables predate this file and their id types vary.
async function ownsBoard(orgId, boardId) {
  if (!orgId || !boardId) return false;
  const [b] = await sql`
    SELECT 1 AS ok FROM boards
    WHERE id::text = ${String(boardId)} AND org_id::text = ${String(orgId)}`.catch(() => []);
  return !!b;
}

async function ownsDeal(orgId, dealId) {
  if (!orgId || !dealId) return false;
  const [d] = await sql`
    SELECT 1 AS ok FROM deals
    WHERE id::text = ${String(dealId)} AND org_id::text = ${String(orgId)}`.catch(() => []);
  return !!d;
}

async function ownsTour(orgId, tourId) {
  if (!orgId || !tourId) return false;
  const [t] = await sql`
    SELECT 1 AS ok FROM tours
    WHERE id::text = ${String(tourId)} AND org_id::text = ${String(orgId)}`.catch(() => []);
  return !!t;
}

// partner_plan.board_id holds a board id for a standalone board, or a deal id
// once the board joins a journey. Either has to resolve inside the org.
async function planKeyInOrg(orgId, key) {
  if (!orgId || !key) return false;
  if (await ownsBoard(orgId, key)) return true;
  return ownsDeal(orgId, key);
}

async function ownsPlanItem(orgId, itemId) {
  if (!orgId || !itemId) return false;
  const [row] = await sql`SELECT board_id FROM partner_plan WHERE id = ${itemId}`.catch(() => []);
  if (!row) return false;
  return planKeyInOrg(orgId, row.board_id);
}

const DENY = { error: 'Not found' };   // never confirm that someone else's id exists


// ══════════════════════════════════════════════════════════════════════════════
//  DOMAIN LOCK: a demo sent to @gong.io stays inside @gong.io
// ══════════════════════════════════════════════════════════════════════════════

// Locking to a free mailbox provider would mean locking to nothing, so these
// never anchor a lock. A board sent to a gmail address stays open unless the
// rep names the domains by hand.
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'hotmail.com', 'hotmail.co.uk',
  'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
  'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de', 'mail.com', 'zoho.com',
  'yandex.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'qq.com', '163.com', '126.com',
]);

function emailDomain(email) {
  const m = String(email || '').trim().toLowerCase().match(/^[^@\s]+@([^@\s]+)$/);
  return m ? m[1] : '';
}

function isFreeDomain(d) { return FREE_EMAIL_DOMAINS.has(String(d || '').toLowerCase()); }

// gong.io and mail.gong.io are the same company; gong.io and notgong.io are not.
function domainMatches(candidate, allowed) {
  const c = String(candidate || '').toLowerCase();
  const a = String(allowed || '').toLowerCase();
  if (!c || !a) return false;
  return c === a || c.endsWith('.' + a);
}

async function ensureDomainColumns() {
  return runOnce('ensureDomainColumns', async () => {
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS domain_lock BOOLEAN`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS locked_domain TEXT`.catch(() => {});
  await sql`ALTER TABLE boards ADD COLUMN IF NOT EXISTS allowed_domains JSONB DEFAULT '[]'::jsonb`.catch(() => {});
  await sql`ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS domain_lock_default BOOLEAN DEFAULT TRUE`.catch(() => {});

  // A board with no explicit choice falls back to the org default, which is on.
  // Applying that to boards that already exist would start refusing forwards on
  // demos that are live right now, so those are pinned off exactly once. Boards
  // created from here on keep NULL and follow the org default.
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
    key TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())`.catch(() => {});
  const first = await sql`
    INSERT INTO schema_migrations (key) VALUES ('domain_lock_backfill_v1')
    ON CONFLICT (key) DO NOTHING RETURNING key`.catch(() => []);
  if (first && first.length) {
    const r = await sql`UPDATE boards SET domain_lock = FALSE WHERE domain_lock IS NULL`.catch(() => null);
    console.log('domain lock: existing boards left unlocked', r ? '' : '(backfill skipped)');
  }
  });
}

// Work out the policy for one board: is the lock on, and which domains pass.
// Returns { on, anchor, allowed[], reason } — `reason` explains an off state so
// the rep is never left wondering why nothing is being blocked.
async function domainPolicy(board) {
  await ensureDomainColumns();
  const extra = Array.isArray(board.allowed_domains)
    ? board.allowed_domains.map(d => String(d).toLowerCase().trim()).filter(Boolean)
    : [];

  // Org default applies when the board has made no explicit choice.
  let on = board.domain_lock;
  if (on === null || on === undefined) {
    const [s] = await sql`SELECT domain_lock_default FROM org_settings WHERE org_id::text = ${String(board.org_id)}`.catch(() => []);
    on = s && s.domain_lock_default !== null && s.domain_lock_default !== undefined ? !!s.domain_lock_default : true;
  }
  if (!on) return { on: false, anchor: '', allowed: extra, reason: 'turned off for this demo' };

  // The anchor is whatever was stored, else the first recipient's domain.
  let anchor = (board.locked_domain || '').toLowerCase().trim();
  if (!anchor) {
    const [r] = await sql`
      SELECT email FROM recipients WHERE board_id = ${board.id}
      ORDER BY created_at ASC LIMIT 1`.catch(() => []);
    anchor = emailDomain(r && r.email);
    if (anchor && !isFreeDomain(anchor)) {
      await sql`UPDATE boards SET locked_domain = ${anchor} WHERE id = ${board.id}`.catch(() => {});
    }
  }

  if (!anchor) return { on: false, anchor: '', allowed: extra, reason: 'no recipient to lock to yet' };
  if (isFreeDomain(anchor) && !extra.length) {
    return { on: false, anchor, allowed: extra, reason: `${anchor} is a personal email provider` };
  }
  const allowed = [...new Set([anchor, ...extra].filter(d => d && !isFreeDomain(d) || extra.includes(d)))];
  return { on: true, anchor, allowed, reason: '' };
}

// The one place that answers "may this address see this demo?".
function domainAllows(policy, email) {
  if (!policy || !policy.on) return { ok: true };
  const d = emailDomain(email);
  if (!d) return { ok: false, error: 'That does not look like an email address.' };
  const hit = policy.allowed.some(a => domainMatches(d, a));
  if (hit) return { ok: true };
  const list = policy.allowed.map(a => '@' + a).join(' or ');
  return { ok: false, domain: d,
    error: `This demo is limited to ${list} addresses. Ask ${'the person who sent it'} if someone outside needs access.` };
}

// Rep-side: read and change the policy for a board.
app.get('/api/boards/:id/domain-lock', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const [board] = await sql`SELECT * FROM boards WHERE id = ${req.params.id}`;
    const policy = await domainPolicy(board);
    res.json({ ...policy, explicit: board.domain_lock, extra: Array.isArray(board.allowed_domains) ? board.allowed_domains : [] });
  } catch (err) {
    console.error('domain lock read error:', err);
    res.status(500).json({ error: 'Failed to load the sharing rule: ' + (err.message || String(err)) });
  }
});

app.patch('/api/boards/:id/domain-lock', requireAuth, async (req, res) => {
  const { on, allowedDomains, lockedDomain } = req.body || {};
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureDomainColumns();
    const clean = Array.isArray(allowedDomains)
      ? [...new Set(allowedDomains.map(d => String(d).toLowerCase().replace(/^@/, '').trim()).filter(Boolean))]
      : null;
    await sql`
      UPDATE boards SET
        domain_lock = ${on === undefined ? null : (on === null ? null : !!on)},
        allowed_domains = COALESCE(${clean === null ? null : JSON.stringify(clean)}::jsonb, allowed_domains),
        locked_domain = COALESCE(${lockedDomain === undefined ? null : String(lockedDomain || '').toLowerCase().replace(/^@/, '').trim() || null}, locked_domain)
      WHERE id = ${req.params.id}`;
    const [board] = await sql`SELECT * FROM boards WHERE id = ${req.params.id}`;
    const policy = await domainPolicy(board);
    res.json({ ...policy, explicit: board.domain_lock, extra: Array.isArray(board.allowed_domains) ? board.allowed_domains : [] });
  } catch (err) {
    console.error('domain lock save error:', err);
    res.status(500).json({ error: 'Failed to save the sharing rule: ' + (err.message || String(err)) });
  }
});

// Org-wide default, so the policy is set once rather than per board.
app.patch('/api/settings/domain-lock', requireAuth, async (req, res) => {
  const { on } = req.body || {};
  try {
    await ensureRoiTables();
    await ensureDomainColumns();
    await sql`
      INSERT INTO org_settings (org_id, domain_lock_default, updated_at)
      VALUES (${req.user.orgId}, ${!!on}, NOW())
      ON CONFLICT (org_id) DO UPDATE SET domain_lock_default = EXCLUDED.domain_lock_default, updated_at = NOW()`;
    res.json({ ok: true, on: !!on });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save: ' + (err.message || String(err)) });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  THE FOUR PANELS THAT WERE CALLING ROUTES THAT DID NOT EXIST
// ══════════════════════════════════════════════════════════════════════════════

// ── Per-board demolytics: who watched what, in which order, how far ─────────
app.get('/api/boards/:id/demolytics', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureViewerTables().catch(() => {});
    const bid = String(req.params.id);

    const videos = await sql`
      SELECT v.id::text AS id, v.title, v.duration
      FROM videos v JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${bid}`.catch(() => []);
    const viewers = await sql`
      SELECT id, name, email, first_seen FROM board_viewers
      WHERE board_id::text = ${bid} ORDER BY first_seen ASC`.catch(() => []);
    const events = await sql`
      SELECT viewer_id, video_id::text AS video_id, MAX(seconds)::int AS seconds,
             MAX(pct)::int AS pct,
             COUNT(DISTINCT COALESCE(session_key, id::text))::int AS plays,
             MIN(created_at) AS started,
             STRING_AGG(segments, ',') FILTER (WHERE segments IS NOT NULL) AS seg_list
      FROM watch_events WHERE board_id::text = ${bid}
      GROUP BY viewer_id, video_id`.catch(() => []);

    const titleOf = {};
    videos.forEach(v => { titleOf[v.id] = v.title || 'Untitled'; });

    // One session per viewer: everything they have watched on this board.
    const sessions = viewers.map(vw => {
      const mine = events.filter(e => e.viewer_id === vw.id);
      const videoSessions = mine.map(e => {
        const dur = (videos.find(v => v.id === e.video_id) || {}).duration || 0;
        return {
          videoId: e.video_id, title: titleOf[e.video_id] || 'Untitled',
          watchDuration: e.seconds || 0, avgPct: e.pct || 0, maxPct: e.pct || 0,
          completed: (e.pct || 0) >= 90, rewatches: Math.max(0, (e.plays || 1) - 1),
          totalPlays: e.plays || 0, uniqueViewers: 1,
          // Which slices were really played, not filled-up-to-furthest.
          heatmap: (e.seg_list ? mergeSegments(e.seg_list) : approxSegments(e.pct))
            .map((bit, i) => ({
              pct: Math.round(i * (100 / HEAT_SLICES)),
              count: bit,
              intensity: bit,
            })),
          heatmapReal: !!e.seg_list,
          recipientStats: [{ name: vw.name || vw.email || 'Anonymous', pct: e.pct || 0 }],
        };
      });
      const avgPct = videoSessions.length
        ? Math.round(videoSessions.reduce((t, v) => t + v.avgPct, 0) / videoSessions.length) : 0;
      return {
        sessionId: vw.id, recipientId: vw.id,
        recipientName: vw.name || vw.email || 'Anonymous',
        startTime: vw.first_seen, totalVideosWatched: videoSessions.length,
        avgPct, videoSessions,
      };
    }).filter(s => s.totalVideosWatched > 0);

    // "Branch clicks" here means the order they moved between clips.
    const branchClicks = [];
    events.slice().sort((a, b) => new Date(a.started) - new Date(b.started)).forEach(e => {
      const vw = viewers.find(v => v.id === e.viewer_id);
      branchClicks.push({
        recipientName: (vw && (vw.name || vw.email)) || 'Anonymous',
        toVideoTitle: titleOf[e.video_id] || 'Untitled',
        time: e.started,
      });
    });

    // DemoDetail destructures board, videoAnalytics and summary as well.
    const [board] = await sql`
      SELECT id, title, prospect_org, share_token FROM boards WHERE id::text = ${bid}`.catch(() => []);
    const videoAnalytics = videos.map(v => {
      const mine = events.filter(e => e.video_id === v.id);
      const plays = mine.reduce((t, e) => t + (e.plays || 0), 0);
      // How many people played each slice. This is the number that shows a
      // drop-off: a cliff between slice 6 and 7 means everyone leaves there.
      const heat = new Array(HEAT_SLICES).fill(0);
      let anyReal = false;
      for (const e of mine) {
        if (e.seg_list) anyReal = true;
        const row = e.seg_list ? mergeSegments(e.seg_list) : approxSegments(e.pct);
        for (let i = 0; i < HEAT_SLICES; i++) heat[i] += row[i];
      }
      const peak = Math.max(1, ...heat);
      return {
        videoId: v.id, title: v.title || 'Untitled',
        totalPlays: plays, uniqueViewers: mine.length,
        rewatches: mine.reduce((t, e) => t + Math.max(0, (e.plays || 1) - 1), 0),
        avgPct: mine.length ? Math.round(mine.reduce((t, e) => t + (e.pct || 0), 0) / mine.length) : 0,
        watchDuration: mine.reduce((t, e) => t + (e.seconds || 0), 0),
        // HeatBar renders {pct, count, intensity}. Sending bare numbers made
        // every bar compute a height of NaN% and fall back to the minimum,
        // which is why the heatmap looked flat and uniformly faint.
        heatmap: heat.map((n, i) => ({
          pct: Math.round(i * (100 / HEAT_SLICES)),
          count: n,
          intensity: peak > 0 ? n / peak : 0,
        })),
        heatmapReal: anyReal,
        // The first slice nobody reached: where the demo loses the room.
        dropOffAt: (() => {
          if (!heat[0]) return null;
          for (let i = 1; i < HEAT_SLICES; i++) if (heat[i] < heat[i - 1]) return i * (100 / HEAT_SLICES);
          return null;
        })(),
      };
    }).sort((a, b) => b.totalPlays - a.totalPlays);

    const [qa] = await sql`
      SELECT COUNT(*)::int AS n FROM board_qa WHERE board_id::text = ${bid}`.catch(() => [{ n: 0 }]);
    const lastSeen = viewers.reduce((m, v) => {
      const t = v.first_seen ? new Date(v.first_seen).getTime() : 0;
      return t > m ? t : m;
    }, 0);

    // Was an empty array, so the Demolytics timeline never had anything in it.
    const dlWatch = await boardWatchStats(bid);
    res.json({
      board: board || { id: bid, title: '', prospect_org: '', share_token: '' },
      videoAnalytics,
      timeline: dlWatch.timeline,
      summary: {
        totalViews: events.reduce((t, e) => t + (e.plays || 0), 0),
        uniqueViewers: sessions.length,
        lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
        agentQuestions: (qa && qa.n) || 0,
        followupRequested: 0,
      },
      sessions, branchClicks: branchClicks.slice(-40),
    });
  } catch (err) {
    console.error('demolytics error:', err);
    res.status(500).json({ error: 'Failed to load demolytics: ' + (err.message || String(err)) });
  }
});

// Weekly activity on a board, for the sparkline.
app.get('/api/boards/:id/momentum', requireAuth, async (req, res) => {
  try {
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureViewerTables().catch(() => {});
    const rows = await sql`
      SELECT to_char(date_trunc('week', created_at), 'YYYY-MM-DD') AS week,
             COUNT(*)::int AS events
      FROM watch_events WHERE board_id::text = ${String(req.params.id)}
        AND created_at > NOW() - INTERVAL '12 weeks'
      GROUP BY 1 ORDER BY 1`.catch(() => []);
    res.json(rows);
  } catch (err) {
    console.error('momentum error:', err);
    res.json([]);   // a sparkline is decoration; never fail the page for it
  }
});

// A short read on where a board stands, from its own signals.
app.post('/api/ai/deal-summary', requireAuth, async (req, res) => {
  const { boardId } = req.body || {};
  try {
    if (!(await ownsBoard(req.user.orgId, boardId))) return res.status(404).json(DENY);
    const [board] = await sql`SELECT id, title, prospect_org, deal_id FROM boards WHERE id::text = ${String(boardId)}`;
    await ensureDealTables().catch(() => {});
    let deal = null;
    if (board.deal_id) { const [d] = await sql`SELECT * FROM deals WHERE id = ${board.deal_id}`.catch(() => []); deal = d || null; }
    const ctx = await followupContext(deal, [board.id]);
    const cov = await roleCoverage([String(board.id)]);

    const lines = [];
    lines.push(`${cov.engagedCount} ${cov.engagedCount === 1 ? 'person has' : 'people have'} engaged, covering ${cov.requiredMet} of ${cov.requiredTotal} required roles.`);
    if (ctx.mustSee.length) lines.push(`They flagged ${andList(ctx.mustSee.slice(0, 3))} as what matters most.`);
    if (ctx.notRelevant.length) lines.push(`${andList(ctx.notRelevant.slice(0, 2))} ${ctx.notRelevant.length === 1 ? 'was' : 'were'} marked not relevant.`);
    if (ctx.missingRoles.length) lines.push(`Still missing: ${ctx.missingRoles.join(', ')}.`);
    if (ctx.openQuestions.length) lines.push(`${ctx.openQuestions.length} question${ctx.openQuestions.length === 1 ? '' : 's'} unanswered.`);
    if (ctx.nextSteps.length) lines.push(`Next on the plan: ${ctx.nextSteps[0].title}.`);
    const fallback = lines.join(' ');

    if (!process.env.ANTHROPIC_API_KEY) return res.json({ summary: fallback, source: 'template' });
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
                   'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
          max_tokens: 300,
          messages: [{ role: 'user', content:
`Summarise where this deal stands, in three sentences, using ONLY these facts. Invent nothing.

Account: ${board.prospect_org || ''}
Engaged: ${ctx.engaged.map(e => `${e.name}${e.role ? ' (' + e.role + ')' : ''}`).join(', ') || 'nobody'}
Roles missing: ${ctx.missingRoles.join(', ') || 'none'}
Flagged important: ${ctx.mustSee.join(', ') || 'none'}
Flagged not relevant: ${ctx.notRelevant.join(', ') || 'none'}
Unanswered questions: ${ctx.openQuestions.map(q => q.q).join(' | ') || 'none'}
Next steps: ${ctx.nextSteps.map(s => s.title).join(' | ') || 'none'}

Plain, direct, no hype. Say what the rep should do next. Output only the summary.` }],
        }),
      });
      if (!r.ok) return res.json({ summary: fallback, source: 'template' });
      const j = await r.json();
      const text = j && j.content && j.content[0] && j.content[0].text;
      res.json({ summary: text ? text.trim() : fallback, source: text ? 'ai' : 'template' });
    } catch { res.json({ summary: fallback, source: 'template' }); }
  } catch (err) {
    console.error('deal summary error:', err);
    res.status(500).json({ error: 'Failed to build a summary: ' + (err.message || String(err)) });
  }
});

// ── Team performance: boards sent, views earned, engagement per rep ─────────
app.get('/api/analytics/team', requireAuth, async (req, res) => {
  try {
    await ensureViewerTables().catch(() => {});
    const boards = await sql`
      SELECT id::text AS id, created_by::text AS created_by FROM boards
      WHERE org_id::text = ${String(req.user.orgId)}`.catch(() => []);
    const members = await sql`
      SELECT u.id::text AS id, u.email, u.full_name FROM users u
      JOIN memberships m ON m.user_id::text = u.id::text
      WHERE m.org_id::text = ${String(req.user.orgId)}`.catch(() => []);
    const ids = boards.map(b => b.id);
    const viewers = ids.length ? await sql`
      SELECT board_id::text AS board_id, id FROM board_viewers
      WHERE board_id::text = ANY(${ids})`.catch(() => []) : [];
    const watch = ids.length ? await sql`
      SELECT board_id::text AS board_id, viewer_id, SUM(seconds)::int AS secs
      FROM watch_events WHERE board_id::text = ANY(${ids})
      GROUP BY board_id, viewer_id`.catch(() => []) : [];
    const avail = ids.length ? await sql`
      SELECT bv.board_id::text AS board_id, COALESCE(SUM(v.duration), 0)::int AS total
      FROM board_videos bv JOIN videos v ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ANY(${ids}) GROUP BY bv.board_id`.catch(() => []) : [];
    const availBy = {};
    avail.forEach(a => { availBy[a.board_id] = a.total; });

    const byRep = {};
    const rep = id => {
      const key = id || 'unassigned';
      if (!byRep[key]) {
        const u = members.find(m => m.id === key);
        byRep[key] = { repId: key, name: (u && (u.full_name || u.email)) || 'Unassigned',
          email: (u && u.email) || '', boardsSent: 0, totalViews: 0, uniqueViewers: 0,
          _scores: [] };
      }
      return byRep[key];
    };
    boards.forEach(b => {
      const r = rep(b.created_by);
      r.boardsSent++;
      const mine = viewers.filter(v => v.board_id === b.id);
      r.uniqueViewers += mine.length;
      const w = watch.filter(x => x.board_id === b.id);
      r.totalViews += w.length;
      const total = availBy[b.id] || 0;
      w.forEach(x => r._scores.push(engagementScore(Number(x.secs) || 0, total)));
    });
    const reps = Object.values(byRep).map(r => ({
      repId: r.repId, name: r.name, email: r.email,
      boardsSent: r.boardsSent, totalViews: r.totalViews, uniqueViewers: r.uniqueViewers,
      avgEngagement: r._scores.length
        ? Math.round(r._scores.reduce((a, b) => a + b, 0) / r._scores.length) : 0,
    })).sort((a, b) => b.avgEngagement - a.avgEngagement || b.boardsSent - a.boardsSent);

    res.json({ reps, totalBoards: boards.length,
      totalViews: reps.reduce((t, r) => t + r.totalViews, 0) });
  } catch (err) {
    console.error('team analytics error:', err);
    res.status(500).json({ error: 'Failed to load team performance: ' + (err.message || String(err)) });
  }
});

// ── Demo performance: which clips earn attention across every board ─────────
app.get('/api/analytics/demos', requireAuth, async (req, res) => {
  try {
    await ensureViewerTables().catch(() => {});
    const rows = await sql`
      SELECT v.id::text AS "videoId", v.title, v.duration,
             COUNT(w.*)::int AS "totalPlays",
             COUNT(DISTINCT w.viewer_id)::int AS "uniqueViewers",
             COALESCE(SUM(w.seconds), 0)::int AS "watchDuration",
             COALESCE(ROUND(AVG(NULLIF(w.pct, 0))), 0)::int AS "avgPct",
             COUNT(DISTINCT bv.board_id)::int AS "boardCount"
      FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      JOIN boards b ON b.id::text = bv.board_id::text
      LEFT JOIN watch_events w ON w.video_id::text = v.id::text
                              AND w.board_id::text = bv.board_id::text
      WHERE b.org_id::text = ${String(req.user.orgId)}
      GROUP BY v.id, v.title, v.duration
      ORDER BY "totalPlays" DESC, "watchDuration" DESC`.catch(() => []);

    // How each clip was rated, so a clip that is watched but always skipped is visible.
    const signals = await sql`
      SELECT r.video_id::text AS id, r.signal, COUNT(*)::int AS n
      FROM viewer_ratings r
      JOIN board_viewers bvw ON bvw.id = r.viewer_id
      JOIN boards b ON b.id::text = bvw.board_id::text
      WHERE b.org_id::text = ${String(req.user.orgId)}
      GROUP BY r.video_id, r.signal`.catch(() => []);
    const sigBy = {};
    signals.forEach(s => {
      sigBy[s.id] = sigBy[s.id] || { green: 0, yellow: 0, red: 0 };
      if (sigBy[s.id][s.signal] !== undefined) sigBy[s.id][s.signal] = s.n;
    });

    const demoStats = rows.map(r => {
      const s = sigBy[r.videoId] || { green: 0, yellow: 0, red: 0 };
      const rated = s.green + s.yellow + s.red;
      return { ...r, title: r.title || 'Untitled',
        completionRate: r.avgPct || 0,
        mustSee: s.green, notRelevant: s.red,
        mustSeePct: rated ? Math.round((s.green / rated) * 100) : null };
    });
    res.json({ demoStats,
      totalPlays: demoStats.reduce((t, d) => t + (d.totalPlays || 0), 0),
      totalVideos: demoStats.length });
  } catch (err) {
    console.error('demo analytics error:', err);
    res.status(500).json({ error: 'Failed to load demo performance: ' + (err.message || String(err)) });
  }
});

// ── API keys ────────────────────────────────────────────────────────────────
// The raw key is shown once and only its hash is stored, so a leaked database
// does not hand over working credentials.
async function ensureApiKeyTable() {
  return runOnce('ensureApiKeyTable', async () => {
    await sql`CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id TEXT NOT NULL,
      name TEXT DEFAULT '',
      key_hash TEXT NOT NULL,
      key_prefix TEXT DEFAULT '',
      active BOOLEAN DEFAULT TRUE,
      last_used_at TIMESTAMPTZ,
      created_by TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS api_keys_org_idx ON api_keys (org_id)`.catch(() => {});
  });
}

const hashKey = raw => crypto.createHash('sha256').update(String(raw)).digest('hex');

app.get('/api/v1/keys', requireAuth, async (req, res) => {
  try {
    await ensureApiKeyTable();
    await ensureApiKeyUserColumn();
    const keys = await sql`
      SELECT id, name, key_prefix, active, last_used_at, created_at,
             (user_id IS NOT NULL) AS rep_scoped
      FROM api_keys WHERE org_id::text = ${String(req.user.orgId)}
      ORDER BY created_at DESC`;
    res.json(keys);
  } catch (err) {
    console.error('api keys list error:', err);
    res.status(500).json({ error: 'Failed to load keys: ' + (err.message || String(err)) });
  }
});

app.post('/api/v1/keys', requireAuth, async (req, res) => {
  const { name } = req.body || {};
  try {
    await ensureApiKeyTable();
    await ensureApiKeyUserColumn();
    const raw = 'df_live_' + crypto.randomBytes(24).toString('hex');
    const [row] = await sql`
      INSERT INTO api_keys (org_id, name, key_hash, key_prefix, created_by, user_id)
      VALUES (${String(req.user.orgId)}, ${name || 'Untitled key'}, ${hashKey(raw)},
              ${raw.slice(0, 16)}, ${req.user.email || ''}, ${String(req.user.userId)})
      RETURNING id, name, key_prefix, active, created_at`;
    // The only time the raw key is ever returned.
    res.json({ ...row, key: raw });
  } catch (err) {
    console.error('api key create error:', err);
    res.status(500).json({ error: 'Failed to create the key: ' + (err.message || String(err)) });
  }
});

app.delete('/api/v1/keys/:id', requireAuth, async (req, res) => {
  try {
    await ensureApiKeyTable();
    await sql`DELETE FROM api_keys WHERE id = ${req.params.id} AND org_id::text = ${String(req.user.orgId)}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke the key' });
  }
});


// ══════════════════════════════════════════════════════════════════════════════
//  SELF-GUIDED DEMOS v2
//  A tour stops being a slideshow when it can ask who you are and change what
//  it shows you. Steps gain a type, a question step routes by answer, and every
//  step records a view so the drop-off is visible.
// ══════════════════════════════════════════════════════════════════════════════

const STEP_TYPES = ['screen', 'question', 'gate', 'end'];

async function ensureTour2Tables() {
  return runOnce('ensureTour2Tables', async () => {
    await ensureTourTables().catch(() => {});
    // Tour-level settings
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''`.catch(() => {});
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS accent TEXT DEFAULT '#2563EB'`.catch(() => {});
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS cta_label TEXT DEFAULT ''`.catch(() => {});
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS cta_url TEXT DEFAULT ''`.catch(() => {});
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS gate_after INT`.catch(() => {});
    await sql`ALTER TABLE tours ADD COLUMN IF NOT EXISTS published BOOLEAN DEFAULT TRUE`.catch(() => {});
    // Step-level: a type, and where to go next
    await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS step_type TEXT DEFAULT 'screen'`.catch(() => {});
    await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS prompt TEXT DEFAULT ''`.catch(() => {});
    await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS choices JSONB DEFAULT '[]'::jsonb`.catch(() => {});
    await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS next_step_id UUID`.catch(() => {});
    await sql`ALTER TABLE tour_steps ADD COLUMN IF NOT EXISTS persona TEXT DEFAULT ''`.catch(() => {});

    await sql`CREATE TABLE IF NOT EXISTS tour_sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tour_id UUID NOT NULL,
      session_key TEXT,
      persona TEXT DEFAULT '',
      email TEXT,
      name TEXT,
      company TEXT,
      board_id TEXT,
      steps_seen INT DEFAULT 0,
      completed BOOLEAN DEFAULT FALSE,
      cta_clicked BOOLEAN DEFAULT FALSE,
      referrer TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      last_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS tour_sessions_tour_idx ON tour_sessions (tour_id)`.catch(() => {});

    await sql`CREATE TABLE IF NOT EXISTS tour_step_views (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      session_id UUID NOT NULL,
      tour_id UUID NOT NULL,
      step_id UUID NOT NULL,
      dwell_ms INT DEFAULT 0,
      hotspot_clicks INT DEFAULT 0,
      answer TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS tour_step_views_tour_idx ON tour_step_views (tour_id)`.catch(() => {});
  });
}

// {{company}} and friends, filled from whatever context the link carries.
function fillTokens(text, ctx) {
  if (!text) return text;
  return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key) => {
    const v = ctx && ctx[key.toLowerCase()];
    return v === undefined || v === null || v === '' ? '' : String(v);
  });
}

async function loadTourFull(tourId) {
  await ensureTour2Tables();
  const [tour] = await sql`SELECT * FROM tours WHERE id = ${tourId}`.catch(() => []);
  if (!tour) return null;
  const steps = await sql`
    SELECT id, image_url, title, description, hotspots, sort_order,
           step_type, prompt, choices, next_step_id, persona
    FROM tour_steps WHERE tour_id = ${tourId}
    ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
  return { tour, steps };
}

// ── Public: what the viewer loads ───────────────────────────────────────────
app.get('/api/public/tours/:id/full', async (req, res) => {
  try {
    const t = await loadTourFull(req.params.id);
    if (!t || t.tour.published === false) return res.status(404).json({ error: 'Tour not found' });
    const ctx = { company: req.query.company || '', name: req.query.name || '', persona: req.query.persona || '' };
    res.json({
      tour: {
        id: t.tour.id, title: fillTokens(t.tour.title, ctx),
        description: fillTokens(t.tour.description, ctx),
        accent: t.tour.accent || '#2563EB',
        ctaLabel: t.tour.cta_label || '', ctaUrl: t.tour.cta_url || '',
        gateAfter: t.tour.gate_after === null || t.tour.gate_after === undefined ? null : Number(t.tour.gate_after),
      },
      steps: t.steps.map(s => ({
        id: s.id, type: STEP_TYPES.includes(s.step_type) ? s.step_type : 'screen',
        imageUrl: s.image_url || '',
        title: fillTokens(s.title, ctx), description: fillTokens(s.description, ctx),
        prompt: fillTokens(s.prompt, ctx),
        hotspots: Array.isArray(s.hotspots) ? s.hotspots : [],
        choices: Array.isArray(s.choices) ? s.choices : [],
        nextStepId: s.next_step_id, persona: s.persona || '',
        order: s.sort_order || 0,
      })),
    });
  } catch (err) {
    console.error('public tour error:', err);
    res.status(500).json({ error: 'Failed to load the tour' });
  }
});

// ── Public: a session, so drop-off can be measured ──────────────────────────
app.post('/api/public/tours/:id/session', async (req, res) => {
  const { sessionKey, boardId, referrer, company, name } = req.body || {};
  try {
    await ensureTour2Tables();
    const [existing] = sessionKey ? await sql`
      SELECT id FROM tour_sessions WHERE tour_id = ${req.params.id} AND session_key = ${sessionKey}
      LIMIT 1`.catch(() => []) : [];
    if (existing) {
      await sql`UPDATE tour_sessions SET last_at = NOW() WHERE id = ${existing.id}`.catch(() => {});
      return res.json({ sessionId: existing.id });
    }
    const [s] = await sql`
      INSERT INTO tour_sessions (tour_id, session_key, board_id, referrer, company, name)
      VALUES (${req.params.id}, ${sessionKey || null}, ${boardId || null},
              ${(referrer || '').slice(0, 300)}, ${company || null}, ${name || null})
      RETURNING id`;
    res.json({ sessionId: s.id });
  } catch (err) {
    console.error('tour session error:', err);
    res.json({ sessionId: null });   // never block the viewer on analytics
  }
});

app.post('/api/public/tours/:id/step', async (req, res) => {
  res.json({ ok: true });
  const { sessionId, stepId, dwellMs, hotspotClicks, answer, persona, completed } = req.body || {};
  if (!sessionId || !stepId) return;
  try {
    await ensureTour2Tables();
    await sql`
      INSERT INTO tour_step_views (session_id, tour_id, step_id, dwell_ms, hotspot_clicks, answer)
      VALUES (${sessionId}, ${req.params.id}, ${stepId}, ${Number(dwellMs) || 0},
              ${Number(hotspotClicks) || 0}, ${answer || null})`.catch(() => {});
    await sql`
      UPDATE tour_sessions SET
        steps_seen = steps_seen + 1,
        persona = COALESCE(NULLIF(${persona || ''}, ''), persona),
        completed = ${completed === true} OR completed,
        last_at = NOW()
      WHERE id = ${sessionId}`.catch(() => {});
  } catch (err) {
    console.error('tour step log failed:', err.message);
  }
});

// The gate: a name and an email in exchange for the rest of the tour.
app.post('/api/public/tours/:id/identify', async (req, res) => {
  const { sessionId, email, name, company } = req.body || {};
  if (!email || !String(email).includes('@')) return res.status(400).json({ error: 'A work email is needed' });
  try {
    await ensureTour2Tables();
    if (sessionId) {
      await sql`UPDATE tour_sessions SET email = ${email}, name = ${name || null},
                company = ${company || null}, last_at = NOW() WHERE id = ${sessionId}`.catch(() => {});
    }
    const [tour] = await sql`SELECT org_id, title FROM tours WHERE id = ${req.params.id}`.catch(() => []);
    // Feed the existing Tour Leads panel.
    await sql`CREATE TABLE IF NOT EXISTS tour_leads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, email TEXT NOT NULL,
      company TEXT, source TEXT DEFAULT 'tour_gate', created_at TIMESTAMPTZ DEFAULT NOW())`.catch(() => {});
    await sql`INSERT INTO tour_leads (name, email, company, source)
              VALUES (${name || ''}, ${email}, ${company || ''}, ${'tour:' + ((tour && tour.title) || req.params.id)})`.catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('tour identify error:', err);
    res.status(500).json({ error: 'Could not save that' });
  }
});

app.post('/api/public/tours/:id/cta', async (req, res) => {
  res.json({ ok: true });
  const { sessionId } = req.body || {};
  if (!sessionId) return;
  await ensureTour2Tables().catch(() => {});
  await sql`UPDATE tour_sessions SET cta_clicked = TRUE, last_at = NOW() WHERE id = ${sessionId}`.catch(() => {});
});

// ── Rep side: settings, step types, and the funnel ──────────────────────────
app.patch('/api/tours/:id', requireAuth, async (req, res) => {
  const { title, description, accent, ctaLabel, ctaUrl, gateAfter, published } = req.body || {};
  try {
    if (!(await ownsTour(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureTour2Tables();
    const [t] = await sql`
      UPDATE tours SET
        title       = COALESCE(${title === undefined ? null : title}, title),
        description = COALESCE(${description === undefined ? null : description}, description),
        accent      = COALESCE(${accent === undefined ? null : accent}, accent),
        cta_label   = COALESCE(${ctaLabel === undefined ? null : ctaLabel}, cta_label),
        cta_url     = COALESCE(${ctaUrl === undefined ? null : ctaUrl}, cta_url),
        gate_after  = ${gateAfter === undefined ? null : (gateAfter === null || gateAfter === '' ? null : Number(gateAfter))},
        published   = COALESCE(${published === undefined ? null : !!published}, published)
      WHERE id = ${req.params.id} RETURNING *`;
    res.json(t);
  } catch (err) {
    console.error('tour update error:', err);
    res.status(500).json({ error: 'Failed to save: ' + (err.message || String(err)) });
  }
});

// Where people stop. The whole point of measuring a self-guided demo.
app.get('/api/tours/:id/funnel', requireAuth, async (req, res) => {
  try {
    if (!(await ownsTour(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    await ensureTour2Tables();
    const steps = await sql`
      SELECT id, title, step_type, sort_order FROM tour_steps
      WHERE tour_id = ${req.params.id} ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
    const views = await sql`
      SELECT step_id, COUNT(DISTINCT session_id)::int AS viewers,
             COALESCE(ROUND(AVG(NULLIF(dwell_ms, 0))), 0)::int AS avg_dwell,
             COALESCE(SUM(hotspot_clicks), 0)::int AS clicks
      FROM tour_step_views WHERE tour_id = ${req.params.id}
      GROUP BY step_id`.catch(() => []);
    const [tot] = await sql`
      SELECT COUNT(*)::int AS sessions,
             COUNT(*) FILTER (WHERE completed)::int AS completed,
             COUNT(*) FILTER (WHERE email IS NOT NULL)::int AS identified,
             COUNT(*) FILTER (WHERE cta_clicked)::int AS cta
      FROM tour_sessions WHERE tour_id = ${req.params.id}`.catch(() => [{ sessions: 0, completed: 0, identified: 0, cta: 0 }]);
    const answers = await sql`
      SELECT answer, COUNT(*)::int AS n FROM tour_step_views
      WHERE tour_id = ${req.params.id} AND answer IS NOT NULL GROUP BY answer ORDER BY n DESC`.catch(() => []);

    const byStep = {};
    views.forEach(v => { byStep[v.step_id] = v; });
    const start = (tot && tot.sessions) || 0;
    let prev = start;
    const funnel = steps.map(s => {
      const v = byStep[s.id] || { viewers: 0, avg_dwell: 0, clicks: 0 };
      const dropFromPrev = prev > 0 ? Math.round(((prev - v.viewers) / prev) * 100) : 0;
      const row = {
        stepId: s.id, title: s.title || 'Untitled step', type: s.step_type || 'screen',
        viewers: v.viewers, avgDwellMs: v.avg_dwell, hotspotClicks: v.clicks,
        pctOfStart: start > 0 ? Math.round((v.viewers / start) * 100) : 0,
        dropFromPrev: Math.max(0, dropFromPrev),
      };
      prev = v.viewers || prev;
      return row;
    });
    res.json({ totals: tot || {}, funnel, answers });
  } catch (err) {
    console.error('tour funnel error:', err);
    res.status(500).json({ error: 'Failed to load the funnel: ' + (err.message || String(err)) });
  }
});


// ── Tours attached to a demo board were invisible ───────────────────────────
// The board renders its tour inline and the prospect steps through it, but
// nothing was recorded, so a board whose tour was fully explored still read as
// no activity. Steps now log against the same tables the standalone viewer
// uses, tagged with the board, so both paths report the same way.

app.post('/api/share/:token/tour-step', async (req, res) => {
  res.json({ ok: true });   // never make the prospect wait on analytics
  const { stepId, stepIndex, totalSteps, viewerKey, dwellMs, completed } = req.body || {};
  try {
    const [board] = await sql`SELECT id, tour_id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board || !board.tour_id) return;
    await ensureTour2Tables();

    const key = (viewerKey ? String(viewerKey) : 'anon') + ':' + String(board.id);
    const [existing] = await sql`
      SELECT id FROM tour_sessions WHERE tour_id = ${board.tour_id} AND session_key = ${key} LIMIT 1`.catch(() => []);
    let sessionId = existing && existing.id;
    if (!sessionId) {
      const [s] = await sql`
        INSERT INTO tour_sessions (tour_id, session_key, board_id, referrer)
        VALUES (${board.tour_id}, ${key}, ${String(board.id)}, 'demo board')
        RETURNING id`;
      sessionId = s && s.id;
    }
    if (!sessionId) return;

    if (stepId) {
      await sql`
        INSERT INTO tour_step_views (session_id, tour_id, step_id, dwell_ms)
        VALUES (${sessionId}, ${board.tour_id}, ${stepId}, ${Number(dwellMs) || 0})`.catch(() => {});
    }
    const done = completed === true ||
      (Number(totalSteps) > 0 && Number(stepIndex) >= Number(totalSteps) - 1);
    await sql`
      UPDATE tour_sessions SET steps_seen = steps_seen + 1,
        completed = ${!!done} OR completed, last_at = NOW()
      WHERE id = ${sessionId}`.catch(() => {});
    await logActivity({ boardId: board.id, kind: 'tour_step',
      title: done ? 'Finished the interactive tour' : 'Stepped through the interactive tour',
      payload: { stepIndex: Number(stepIndex) || 0, totalSteps: Number(totalSteps) || 0 } }).catch(() => {});
  } catch (err) {
    console.error('tour step log failed:', err.message);
  }
});

// How far the tour on each board has been explored.
async function boardTourStats(boardIds) {
  const ids = (Array.isArray(boardIds) ? boardIds : [boardIds]).map(String).filter(Boolean);
  if (!ids.length) return {};
  await ensureTour2Tables();
  const rows = await sql`
    SELECT s.board_id::text AS board_id, s.tour_id,
           COUNT(DISTINCT s.id)::int AS sessions,
           COUNT(*) FILTER (WHERE s.completed)::int AS completed,
           COALESCE(MAX(s.steps_seen), 0)::int AS best_steps,
           MAX(s.last_at) AS last_at
    FROM tour_sessions s
    WHERE s.board_id IS NOT NULL AND s.board_id::text = ANY(${ids})
    GROUP BY s.board_id, s.tour_id`.catch(() => []);
  if (!rows.length) return {};
  const tourIds = [...new Set(rows.map(r => String(r.tour_id)))];
  const counts = await sql`
    SELECT tour_id::text AS tour_id, COUNT(*)::int AS n FROM tour_steps
    WHERE tour_id::text = ANY(${tourIds}) GROUP BY tour_id`.catch(() => []);
  const totalBy = {};
  counts.forEach(c => { totalBy[c.tour_id] = c.n; });

  const out = {};
  rows.forEach(r => {
    const total = totalBy[String(r.tour_id)] || 0;
    const seen = Math.min(r.best_steps, total || r.best_steps);
    out[r.board_id] = {
      sessions: r.sessions, completed: r.completed,
      stepsSeen: seen, totalSteps: total,
      pct: total > 0 ? Math.min(100, Math.round((seen / total) * 100)) : (r.completed ? 100 : 0),
      lastAt: r.last_at,
    };
  });
  return out;
}


// ══════════════════════════════════════════════════════════════════════════════
//  EXTENSION API  —  what the Gmail and Outlook add-ins talk to
//  A rep composing an email should be able to drop in a demo without leaving
//  the window. The add-in holds an API key, not a password, so the rep can
//  revoke it without changing how they sign in.
// ══════════════════════════════════════════════════════════════════════════════

// api_keys predates this: it recorded only the creating org and the creator's
// email. An add-in has to act as one named rep, so the key needs a user.
async function ensureApiKeyUserColumn() {
  return runOnce('ensureApiKeyUserColumn', async () => {
    await sql`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id TEXT`.catch(() => {});
    await sql`CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys (key_hash)`.catch(() => {});
    // Keys minted before the column existed can still be matched by email.
    await sql`
      UPDATE api_keys k SET user_id = u.id::text
      FROM users u
      JOIN memberships m ON m.user_id::text = u.id::text
      WHERE k.user_id IS NULL
        AND COALESCE(k.created_by, '') <> ''
        AND LOWER(u.email) = LOWER(k.created_by)
        AND m.org_id::text = k.org_id::text`.catch(() => {});
  });
}

// Resolve a raw key to the rep it belongs to, or null. Returns the same shape
// requireAuth puts on req.user, so every ownership guard downstream is
// untouched and cannot tell the difference.
async function userFromKey(raw) {
  if (!raw || !String(raw).startsWith('df_live_')) return null;
  await ensureApiKeyTable();
  await ensureApiKeyUserColumn();
  const [key] = await sql`
    SELECT id, org_id, user_id FROM api_keys
    WHERE key_hash = ${hashKey(raw)} AND active = TRUE LIMIT 1`;
  if (!key || !key.user_id) return null;   // org-only keys cannot act as a rep
  // The membership join is what makes the key die when the rep leaves the org.
  const [u] = await sql`
    SELECT u.id, u.email, u.full_name, m.role, m.org_id
    FROM users u
    JOIN memberships m ON m.user_id::text = u.id::text
    WHERE u.id::text = ${String(key.user_id)}
      AND m.org_id::text = ${String(key.org_id)}
    LIMIT 1`;
  if (!u) return null;
  sql`UPDATE api_keys SET last_used_at = NOW() WHERE id = ${key.id}`.catch(() => {});
  return { userId: u.id, orgId: u.org_id, email: u.email,
           name: u.full_name || '', role: u.role, viaKey: true };
}

// Accepts a browser session OR an add-in key on the same header.
function requireAuthOrKey(req, res, next) {
  const header = req.headers.authorization || '';
  // X-Api-Key is accepted too, because that is the header the Open API panel
  // has been telling people to use.
  const raw = header.startsWith('Bearer ')
    ? header.slice(7)
    : (req.headers['x-api-key'] || null);
  if (!raw) return res.status(401).json({ error: 'No token' });
  if (raw.startsWith('df_live_')) {
    userFromKey(raw)
      .then(u => {
        if (!u) return res.status(401).json({ error: 'That key is not valid any more.' });
        req.user = u;
        next();
      })
      .catch(err => {
        console.error('key auth error:', err);
        res.status(401).json({ error: 'That key is not valid any more.' });
      });
    return;
  }
  try {
    req.user = jwt.verify(raw, process.env.JWT_SECRET || 'dev-secret-change-me');
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function shareBase(req) {
  // APP_URL is what the other 20 link-building sites already use. Reading it
  // here too means a rename sets one variable, not two, and the add-ins can
  // never mint links on a different domain from the emails.
  return process.env.PUBLIC_BASE_URL
    || process.env.APP_URL
    || `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.headers.host}`;
}

// Who is this key? Lets the add-in show the rep their own name and photo
// instead of asking them to trust an opaque text box.
app.get('/api/ext/me', requireAuthOrKey, async (req, res) => {
  try {
    await ensureProfileColumns().catch(() => {});
    const [u] = await sql`
      SELECT u.id, u.email, u.full_name, u.avatar_url, u.job_title
      FROM users u WHERE u.id::text = ${String(req.user.userId)} LIMIT 1`
      .catch(() => []);
    const [org] = await sql`
      SELECT name FROM organizations WHERE id::text = ${String(req.user.orgId)} LIMIT 1`;
    res.json({
      ok: true,
      name: (u && (u.full_name || u.email)) || req.user.email || 'there',
      email: (u && u.email) || req.user.email || '',
      title: (u && u.job_title) || '',
      avatarUrl: (u && u.avatar_url) || null,
      org: (org && org.name) || '',
      role: req.user.role || 'member'
    });
  } catch (err) {
    console.error('ext me error:', err);
    res.status(500).json({ error: 'Could not load your profile' });
  }
});

// Status for the Integrations page: has this rep connected the add-on, and is
// it actually being used? Reported from real rows rather than a tick box, so
// the card cannot claim a connection that does not exist.
app.get('/api/integrations/gmail', requireAuth, async (req, res) => {
  try {
    await ensureApiKeyTable();
    await ensureApiKeyUserColumn();
    const [keys] = await sql`
      SELECT COUNT(*)::int AS total,
             COUNT(last_used_at)::int AS used,
             MAX(last_used_at) AS last_used
      FROM api_keys
      WHERE org_id::text = ${String(req.user.orgId)}
        AND user_id::text = ${String(req.user.userId)}
        AND active = TRUE`;
    let sends = 0;
    try {
      await ensureViewerTables();
      const [s] = await sql`
        SELECT COUNT(*)::int AS c
        FROM board_forwards f
        JOIN boards b ON b.id::text = f.board_id::text
        WHERE b.org_id::text = ${String(req.user.orgId)}
          AND f.source IN ('gmail', 'zoho', 'outlook')
          AND f.created_at > NOW() - INTERVAL '30 days'`;
      sends = (s && s.c) || 0;
    } catch { sends = 0; }
    res.json({
      keys: (keys && keys.total) || 0,
      connected: !!(keys && keys.used > 0),
      lastUsedAt: (keys && keys.last_used) || null,
      sendsLast30: sends
    });
  } catch (err) {
    console.error('gmail integration status error:', err);
    res.status(500).json({ error: 'Could not read the add-on status' });
  }
});

// The rep's demoboards, newest first. `q` filters by title or prospect so a
// rep with 200 boards can still find one in a sidebar the size of a postcard.
app.get('/api/ext/boards', requireAuthOrKey, async (req, res) => {
  try {
    await ensureBoardTables().catch(() => {});
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 50);
    const rows = q
      ? await sql`
          SELECT b.id, b.title, b.prospect_org, b.share_token, b.created_at, b.domain_lock
          FROM boards b
          WHERE b.org_id::text = ${String(req.user.orgId)}
            AND (LOWER(COALESCE(b.title, '')) LIKE ${'%' + q + '%'}
              OR LOWER(COALESCE(b.prospect_org, '')) LIKE ${'%' + q + '%'})
          ORDER BY b.created_at DESC LIMIT ${limit}`
      : await sql`
          SELECT b.id, b.title, b.prospect_org, b.share_token, b.created_at, b.domain_lock
          FROM boards b
          WHERE b.org_id::text = ${String(req.user.orgId)}
          ORDER BY b.created_at DESC LIMIT ${limit}`;
    const base = shareBase(req);
    res.json(rows.map(b => ({
      id: b.id,
      title: b.title || 'Untitled demo',
      prospect: b.prospect_org || '',
      url: `${base}/share/${b.share_token}`,
      domainLock: !!b.domain_lock,
      createdAt: b.created_at
    })));
  } catch (err) {
    console.error('ext boards error:', err);
    res.status(500).json({ error: 'Could not load your demos' });
  }
});

// Called the moment the rep inserts a link. The recipient is optional: a rep
// often picks the demo before filling in the To field. When it is supplied the
// domain lock is enforced here, so a blocked send is caught before the email
// goes out rather than when the prospect clicks a dead link.
app.post('/api/ext/boards/:id/share', requireAuthOrKey, async (req, res) => {
  const { email, source } = req.body || {};
  const via = ['gmail', 'outlook', 'zoho', 'sms', 'api'].includes(String(source)) ? String(source) : 'api';
  try {
    await ensureViewerTables().catch(() => {});
    if (!(await ownsBoard(req.user.orgId, req.params.id))) return res.status(404).json(DENY);
    const [board] = await sql`SELECT * FROM boards WHERE id::text = ${String(req.params.id)}`;
    if (!board) return res.status(404).json(DENY);

    const base = shareBase(req);
    const url = `${base}/share/${board.share_token}`;

    if (email) {
      const policy = await domainPolicy(board).catch(() => ({ on: false, allowed: [] }));
      const verdict = domainAllows(policy, email);
      if (!verdict.ok) {
        await logActivity({ boardId: board.id, kind: 'share_blocked',
          title: `Share from ${via} blocked`,
          body: `${req.user.email || 'A rep'} tried to send this to ${email}.`,
          payload: { to: email, via, domain: verdict.domain || '' } }).catch(() => {});
        return res.status(403).json({ error: verdict.error, blocked: true, allowed: policy.allowed });
      }
    }

    // Recorded so the send shows up in demolytics and on the deal timeline
    // rather than looking like an anonymous link that appeared from nowhere.
    // The source column belongs to ensureViewerTables, awaited at the top of
    // this handler, which creates board_forwards before altering it.
    if (email) {
      await sql`
        INSERT INTO board_forwards (board_id, forwarded_by_email, forwarded_to_email, forward_token, source)
        VALUES (${board.id}, ${req.user.email || null}, ${email},
                ${crypto.randomBytes(9).toString('hex')}, ${via})`.catch(e => {
        console.error('ext share insert failed:', e.message);
      });
    }
    await logActivity({
      boardId: board.id, kind: 'share_sent',
      title: email ? `Demo sent to ${email} from ${via}` : `Demo link copied from ${via}`,
      body: `${req.user.name || req.user.email || 'A rep'} shared "${board.title || 'a demo'}".`,
      payload: { to: email || '', via, boardId: board.id }
    }).catch(() => {});

    res.json({ ok: true, url, title: board.title || 'Untitled demo', via });
  } catch (err) {
    console.error('ext share error:', err);
    res.status(500).json({ error: 'Could not prepare that link' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: `No such API route: ${req.method} ${req.originalUrl}` });
});

app.get('*', (req, res) => {
  sendHtml(res, path.join(__dirname, 'public', 'index.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────────────
console.log('DemoFlow server build', BUILD_STAMP, 'booted', BOOT_AT);
app.listen(PORT, () => {
  console.log(`DemoFlow running on port ${PORT}`);
  console.log(`APP_URL: ${process.env.APP_URL || 'http://localhost:' + PORT}`);
});

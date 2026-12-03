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
const PORT = process.env.PORT || 3000;

// ── DB ────────────────────────────────────────────────────────────────────────────
const sql = neon(process.env.DATABASE_URL);

// ── STRIPE ───────────────────────────────────────────────────────────────────────
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2023-10-16' });

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────────
app.use(cors());

// Raw body needed for Stripe webhook BEFORE json parser
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));

app.use(express.json());

// Serve share / room / hub / embed pages before static middleware
app.get('/share/:token', (req, res) => {
  const p = path.join(__dirname, 'public', 'share', 'index.html');
  // Never fall through to the SPA here — that would bounce the prospect to a login page.
  res.sendFile(p, (err) => {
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
  res.sendFile(path.join(__dirname, 'public', 'room', 'index.html'));
});
app.get('/hub/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'hub', 'index.html'));
});
app.get('/embed/tour/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'embed', 'tour.html'));
});

// ── INTERACTIVE DEMO TOUR ─────────────────────────────────────────────────────────────
app.get('/tour', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'demoflow-tour.html'));
});

// ========== MARKETING HOMEPAGE ==========
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home', 'index.html'));
});

// Login + App shell
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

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
async function sendEmail({ to, subject, html }) {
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

app.post('/api/auth/signup', async (req, res) => {
  const { email, password, fullName, orgName, plan = 'trial' } = req.body;
  if (!email || !password || !orgName) return res.status(400).json({ error: 'email, password, orgName required' });

  try {
    const existing = await sql`SELECT id FROM users WHERE email = ${email.toLowerCase()}`;
    if (existing.length > 0) return res.status(409).json({ error: 'Email already registered' });

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = uuidv4();
    const orgId = uuidv4();
    const slug = slugify(orgName) + '-' + Math.random().toString(36).slice(2, 6);

    await sql`INSERT INTO users (id, email, password_hash, full_name) VALUES (${userId}, ${email.toLowerCase()}, ${passwordHash}, ${fullName || ''})`;
    await sql`INSERT INTO organizations (id, name, slug, plan) VALUES (${orgId}, ${orgName}, ${slug}, ${plan})`;
    await sql`INSERT INTO memberships (user_id, org_id, role) VALUES (${userId}, ${orgId}, 'owner')`;

    const token = jwt.sign({ userId, orgId, email: email.toLowerCase(), role: 'owner' }, process.env.JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.json({ token, userId, orgId, email: email.toLowerCase(), fullName: fullName || '', orgName, plan });
  } catch (err) {
    console.error('signup error:', err);
    res.status(500).json({ error: 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });

  try {
    const [user] = await sql`SELECT u.*, m.org_id, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = ${email.toLowerCase()} LIMIT 1`;
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

    const token = jwt.sign({ userId: user.id, orgId: user.org_id, email: user.email, role: user.role }, process.env.JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.json({ token, userId: user.id, orgId: user.org_id, email: user.email, fullName: user.full_name, role: user.role });
  } catch (err) {
    console.error('login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  res.json({ message: 'If that email exists, a reset link has been sent.' });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const [user] = await sql`SELECT u.id, u.email, u.full_name, m.org_id, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = ${req.user.userId} LIMIT 1`;
    if (!user) return res.status(404).json({ error: 'User not found' });
    const [org] = await sql`SELECT * FROM organizations WHERE id = ${user.org_id}`;
    res.json({ user, org });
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
    const boards = await sql`
      SELECT b.*, bs.views, bs.recipient_count, bs.last_activity_at,
             r.name as recipient_name, r.email as recipient_email
      FROM boards b
      LEFT JOIN board_summary bs ON bs.id = b.id
      LEFT JOIN LATERAL (SELECT name, email FROM recipients WHERE board_id = b.id LIMIT 1) r ON true
      WHERE b.org_id = ${req.user.orgId}
      ORDER BY COALESCE(bs.last_activity_at, b.created_at) DESC`;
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
async function ensureBoardTables() {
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
}

app.post('/api/boards', requireAuth, async (req, res) => {
  const { title, prospectOrg, prospectColor, videoIds, demoPackage, recipientName, recipientEmail, recipientRole, personalizedIntro, resources, introVideoUrl, expiresAt, prospectLogoUrl, tourId } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });

  const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.user.orgId}`;
  if (org && org.plan === 'inactive') return res.status(403).json({ error: 'Subscription required. Please upgrade.' });

  try {
    await ensureBoardTables();
    const boardId = uuidv4();
    const resourcesJson = JSON.stringify(resources || []);
    const { prospectLogoUrl } = req.body;
    // Generate the share token here rather than relying on a column default —
    // without it every share link becomes /share/null.
    const shareToken = crypto.randomBytes(12).toString('hex');
    const [board] = await sql`
      INSERT INTO boards (id, org_id, created_by, title, demo_package, prospect_org, prospect_color, prospect_logo_url, resources, intro_video_url, expires_at, share_token, personalized_intro, tour_id)
      VALUES (${boardId}, ${req.user.orgId}, ${req.user.userId}, ${title}, ${demoPackage || ''}, ${prospectOrg}, ${prospectColor || '#6C63FF'}, ${prospectLogoUrl || null}, ${resourcesJson}::jsonb, ${introVideoUrl || null}, ${expiresAt || null}, ${shareToken}, ${personalizedIntro || null}, ${tourId || null})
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

    // Shape the detail modal expects. Per-video watch events aren't recorded
    // yet, so these come back empty rather than undefined.
    res.json({
      board,
      recipients: recipients.map(r => ({ ...r, ratings: r.ratings || {}, videoStats: [] })),
      videos,
      events: [],
      timeline: viewLog.map(v => ({
        type: 'play', recipientName: 'Viewer', videoTitle: board.title || 'Demo',
        pct: 0, time: v.created_at,
      })),
    });
  } catch (err) {
    console.error('GET /api/boards/:id error:', err);
    res.status(500).json({ error: 'Failed to load board: ' + (err.message || String(err)) });
  }
});

// ── DIAGNOSTIC: what does the database actually look like? ───────────────────
app.get('/api/debug/board-videos/:id', requireAuth, async (req, res) => {
  const out = { boardId: req.params.id };
  try {
    out.board_videos_columns = await sql`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'board_videos' ORDER BY ordinal_position`;
    out.videos_id_type = await sql`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'videos' AND column_name = 'id'`;
    out.rows_for_this_board = await sql`
      SELECT * FROM board_videos WHERE board_id::text = ${String(req.params.id)}`;
    out.total_board_videos_rows = (await sql`SELECT COUNT(*)::int AS c FROM board_videos`)[0].c;
    out.videos_in_library = (await sql`
      SELECT COUNT(*)::int AS c FROM videos WHERE org_id = ${req.user.orgId}`)[0].c;
    out.joined_videos = await sql`
      SELECT v.id, v.title FROM videos v
      JOIN board_videos bv ON bv.video_id::text = v.id::text
      WHERE bv.board_id::text = ${String(req.params.id)}`;

    // Try a real insert-and-rollback so the actual error surfaces.
    const [sample] = await sql`SELECT id FROM videos WHERE org_id = ${req.user.orgId} LIMIT 1`;
    if (sample) {
      const probeErr = await linkBoardVideo(req.params.id, sample.id, 999);
      out.test_insert = probeErr ? { ok: false, error: probeErr } : { ok: true };
      if (!probeErr) {
        await sql`DELETE FROM board_videos WHERE board_id = ${req.params.id} AND video_id::text = ${String(sample.id)} AND sort_order = 999`
          .catch(async () => {
            await sql`DELETE FROM board_videos WHERE board_id = ${req.params.id} AND video_id::text = ${String(sample.id)}`.catch(() => {});
          });
      }
    } else {
      out.test_insert = { ok: false, error: 'No videos in the library to test with' };
    }
    res.json(out);
  } catch (err) {
    out.fatal = err.message || String(err);
    res.status(500).json(out);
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
    const [board] = await sql`
      UPDATE boards SET
        title              = ${pick(title, existing.title)},
        prospect_org       = ${pick(prospectOrg, existing.prospect_org)},
        prospect_color     = ${pick(prospectColor, existing.prospect_color)},
        personalized_intro = ${pick(personalizedIntro, existing.personalized_intro)},
        intro_video_url    = ${pick(introVideoUrl, existing.intro_video_url)},
        prospect_logo_url  = ${pick(prospectLogoUrl, existing.prospect_logo_url)},
        booking_url        = ${pick(bookingUrl, existing.booking_url)},
        tour_id            = ${tourId === undefined ? existing.tour_id : (tourId || null)},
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
      JOIN users u ON u.id = b.created_by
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
    const rooms = await sql`
      SELECT * FROM rooms WHERE org_id = ${req.user.orgId} ORDER BY created_at DESC
    `.catch(() => []);
    res.json(rooms);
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
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS chapters TEXT DEFAULT '[]'`.catch(() => {});
  await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS avg_watch_seconds INT DEFAULT 0`.catch(() => {});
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
  const { tag } = req.body;
  try {
    await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS tag TEXT DEFAULT 'other'`.catch(() => {});
    const [video] = await sql`
      UPDATE videos SET tag = ${tag}
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *
    `;
    res.json(video || { ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update tag' });
  }
});

// Delete video
app.delete('/api/videos/:id', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM videos WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete video' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SHARE — public board viewer
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/share/:token', async (req, res) => {
  try {
    // The share page is often the first thing hit after a deploy, so run the
    // schema migration here too — otherwise board_videos is never converted.
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`
      SELECT b.*, o.name as org_name
      FROM boards b
      JOIN organizations o ON o.id = b.org_id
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
      const [t] = await sql`SELECT id, title FROM tours WHERE id = ${board.tour_id}`.catch(() => [null]);
      if (t) {
        const steps = await sql`
          SELECT id, image_url, title, description, hotspots FROM tour_steps
          WHERE tour_id = ${t.id} ORDER BY sort_order ASC, created_at ASC`.catch(() => []);
        tour = { ...t, steps };
      }
    }
    res.json({ board, videos, tour, recipient: recipient || {}, ratings: (recipient && recipient.ratings) || {} });
  } catch (err) {
    console.error('share load error:', err);
    res.status(500).json({ error: 'Failed to load demo' });
  }
});

// ── FIRST-VIEW NOTIFICATION ────────────────────────────────────────────────────────────
app.post('/api/share/:token/view', async (req, res) => {
  res.json({ ok: true }); // respond immediately so the page isn't blocked

  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b
      JOIN users u ON u.id = b.created_by
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return;

    // Increment view count
    await sql`
      INSERT INTO board_events (board_id, event_type, created_at)
      VALUES (${board.id}, 'view', NOW())
    `.catch(() => {
      sql`UPDATE board_summary SET views = COALESCE(views, 0) + 1, last_activity_at = NOW()
          WHERE id = ${board.id}`.catch(() => {});
    });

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

app.post('/api/tour-leads', async (req, res) => {
  const { name, email, company, source } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS tour_leads (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT, email TEXT NOT NULL, company TEXT,
        source TEXT DEFAULT 'tour_gate',
        board_id UUID,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `;

    await sql`
      INSERT INTO tour_leads (name, email, company, source)
      VALUES (${name||''}, ${email.toLowerCase()}, ${company||''}, ${source||'tour_gate'})
      ON CONFLICT DO NOTHING
    `;

    const boardId = uuidv4();
    const prospectOrg = company || (email.split('@')[1] || 'your company');
    const boardTitle = `${name || email} — ${prospectOrg}`;

    const [ownerOrg] = await sql`SELECT o.id as org_id, u.id as user_id, u.email as rep_email, u.full_name as rep_name
      FROM organizations o
      JOIN memberships m ON m.org_id = o.id
      JOIN users u ON u.id = m.user_id
      WHERE m.role = 'owner'
      ORDER BY o.id ASC
      LIMIT 1
    `.catch(() => [null]);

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

      await sql`ALTER TABLE tour_leads ADD COLUMN IF NOT EXISTS board_id UUID`.catch(() => {});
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
    await sql`CREATE TABLE IF NOT EXISTS tour_leads (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, email TEXT NOT NULL, company TEXT, source TEXT DEFAULT 'tour_gate', created_at TIMESTAMPTZ DEFAULT NOW())`;
    const leads = await sql`SELECT * FROM tour_leads ORDER BY created_at DESC LIMIT 500`;
    res.json(leads);
  } catch (err) {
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
      JOIN users u ON u.id = b.created_by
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
  res.json({ ok: true });
  try {
    const { videoId, seconds } = req.body;
    if (!videoId || !seconds) return;
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return;
    // Update avg_watch_seconds on the video
    await sql`ALTER TABLE videos ADD COLUMN IF NOT EXISTS avg_watch_seconds INT DEFAULT 0`.catch(()=>{});
    await sql`UPDATE videos SET avg_watch_seconds = ${Math.round(seconds)} WHERE id = ${videoId}`.catch(()=>{});
  } catch (e) { console.error('watch track error', e); }
});

// ── TOURS ─────────────────────────────────────────────────────────────────────
// The client has always called these routes; they were never implemented.
async function ensureTourTables() {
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
  const { imageUrl, title, description, hotspots } = req.body || {};
  if (!imageUrl) return res.status(400).json({ error: 'imageUrl required' });
  try {
    await ensureTourTables();
    const [tour] = await sql`SELECT id FROM tours WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Tour not found' });
    const [{ next }] = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM tour_steps WHERE tour_id = ${tour.id}`;
    const [step] = await sql`
      INSERT INTO tour_steps (tour_id, image_url, title, description, hotspots, sort_order)
      VALUES (${tour.id}, ${imageUrl}, ${title || ''}, ${description || ''},
              ${JSON.stringify(hotspots || [])}::jsonb, ${next})
      RETURNING *`;
    res.json(step);
  } catch (err) {
    console.error('POST tour step error:', err);
    res.status(500).json({ error: 'Failed to add step: ' + (err.message || String(err)) });
  }
});

app.patch('/api/tours/:id/steps/:stepId', requireAuth, async (req, res) => {
  const { title, description, hotspots } = req.body || {};
  try {
    await ensureTourTables();
    const [existing] = await sql`SELECT * FROM tour_steps WHERE id = ${req.params.stepId} AND tour_id = ${req.params.id}`;
    if (!existing) return res.status(404).json({ error: 'Step not found' });
    const [step] = await sql`
      UPDATE tour_steps SET
        title       = ${title === undefined ? existing.title : title},
        description = ${description === undefined ? existing.description : description},
        hotspots    = ${JSON.stringify(hotspots === undefined ? (existing.hotspots || []) : (hotspots || []))}::jsonb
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
  const base = process.env.APP_URL || 'https://demoflow.onrender.com';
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

// ── TRAFFIC LIGHTS: prospect marks each video green / yellow / red ───────────
app.post('/api/share/:token/ratings', async (req, res) => {
  try {
    const { ratings } = req.body || {};
    if (!ratings || typeof ratings !== 'object') {
      return res.status(400).json({ error: 'ratings object required' });
    }
    // Only keep the three valid signals.
    const clean = {};
    for (const [videoId, signal] of Object.entries(ratings)) {
      if (['green', 'yellow', 'red'].includes(signal)) clean[String(videoId)] = signal;
    }
    await ensureBoardTables().catch(() => {});
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Demo not found' });

    const [recipient] = await sql`
      SELECT id FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1`;
    if (recipient) {
      await sql`UPDATE recipients SET ratings = ${JSON.stringify(clean)}::jsonb WHERE id = ${recipient.id}`;
    } else {
      // Forwarded viewer with no recipient row — keep their picks against the board.
      await sql`INSERT INTO recipients (board_id, name, email, role, ratings)
                VALUES (${board.id}, 'Viewer', '', '', ${JSON.stringify(clean)}::jsonb)`.catch(() => {});
    }
    res.json({ ok: true, saved: Object.keys(clean).length });
  } catch (err) {
    console.error('ratings save error:', err);
    res.status(500).json({ error: 'Failed to save ratings: ' + (err.message || String(err)) });
  }
});

// ── FORWARD (internal sharing) ──
app.post('/api/share/:token/forward', async (req, res) => {
  res.json({ ok: true }); // respond immediately
  try {
    const { email, role, note } = req.body;
    if (!email) return;

    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name, o.name as org_name
      FROM boards b
      JOIN users u ON u.id = b.created_by
      JOIN organizations o ON o.id = b.org_id
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return;

    // Track the forward
    await sql`CREATE TABLE IF NOT EXISTS board_forwards (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL,
      forwarded_by_email TEXT,
      forwarded_to_email TEXT NOT NULL,
      role TEXT,
      note TEXT,
      viewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(()=>{});

    await sql`INSERT INTO board_forwards (board_id, forwarded_by_email, forwarded_to_email, role, note)
      VALUES (${board.id}, ${board.recipient_email || null}, ${email}, ${role || null}, ${note || null})
    `.catch(()=>{});

    const shareUrl = `${process.env.APP_URL || 'https://app.demoflow.io'}/share/${board.share_token}`;
    const roleLabel = {boss:'your boss',it:'your IT / Security team',finance:'your finance team',colleague:'a colleague'}[role] || 'a colleague';
    const senderName = board.recipient_name || 'Your colleague';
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
    await sql`CREATE TABLE IF NOT EXISTS board_forwards (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL,
      forwarded_by_email TEXT,
      forwarded_to_email TEXT NOT NULL,
      role TEXT,
      note TEXT,
      viewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`.catch(()=>{});
    const rows = await sql`
      SELECT * FROM board_forwards WHERE board_id = ${req.params.id} ORDER BY created_at DESC
    `;
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});

app.get('/api/boards/:id/qa', async (req, res) => {
  try {
    await sql`CREATE TABLE IF NOT EXISTS board_qa (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL, question TEXT NOT NULL,
      asker_name TEXT, asker_email TEXT,
      answer TEXT, answered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
    const qs = await sql`SELECT * FROM board_qa WHERE board_id = ${req.params.id} ORDER BY created_at ASC`;
    res.json(qs);
  } catch (err) { res.json([]); }
});

app.post('/api/share/:token/qa', async (req, res) => {
  const { question, askerName, askerEmail } = req.body;
  if (!question) return res.status(400).json({ error: 'question required' });
  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b JOIN users u ON u.id = b.created_by
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return res.status(404).json({ error: 'Not found' });

    await sql`CREATE TABLE IF NOT EXISTS board_qa (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL, question TEXT NOT NULL,
      asker_name TEXT, asker_email TEXT,
      answer TEXT, answered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;

    const [qa] = await sql`
      INSERT INTO board_qa (board_id, question, asker_name, asker_email)
      VALUES (${board.id}, ${question}, ${askerName||''}, ${askerEmail||''})
      RETURNING *
    `;

    const dashUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/app`;
    sendEmail({
      to: board.rep_email,
      subject: `❓ ${askerName||askerEmail||'Your prospect'} asked a question about "${board.title}"`,
      html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
        <div style="font-size:28px;text-align:center;margin-bottom:12px">❓</div>
        <h2 style="margin:0 0 16px;text-align:center">New question on your demo</h2>
        <div style="background:#111118;border:1px solid #1c1c2e;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          <div style="font-size:11px;color:#6b7280;margin-bottom:6px;text-transform:uppercase">From ${askerName||''}${askerEmail?' &lt;'+askerEmail+'&gt;':''}</div>
          <div style="font-size:15px;color:#f0f0ff;line-height:1.5">"${question}"</div>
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
    const [qa] = await sql`
      UPDATE board_qa SET answer = ${answer}, answered_at = NOW()
      WHERE id = ${req.params.qid} AND board_id = ${req.params.id}
      RETURNING *, (SELECT share_token FROM boards WHERE id = ${req.params.id}) as share_token,
                  (SELECT asker_email FROM board_qa WHERE id = ${req.params.qid}) as email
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
            <div style="color:#9ca3af;font-size:13px">"${qa.question}"</div>
          </div>
          <div style="background:#1a2e1a;border:1px solid #2d4a2d;border-radius:10px;padding:16px 20px;margin-bottom:20px">
            <div style="font-size:11px;color:#6b7280;margin-bottom:4px">Answer</div>
            <div style="color:#f0f0ff;font-size:14px;line-height:1.6">${answer}</div>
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

app.get('/api/boards/:id/map', async (req, res) => {
  try {
    await sql`CREATE TABLE IF NOT EXISTS board_map (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      board_id UUID NOT NULL, title TEXT NOT NULL,
      owner TEXT DEFAULT 'both', due_date DATE,
      done BOOLEAN DEFAULT false, sort_order INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
    const items = await sql`SELECT * FROM board_map WHERE board_id = ${req.params.id} ORDER BY sort_order ASC, created_at ASC`;
    res.json(items);
  } catch (err) { res.json([]); }
});

app.post('/api/boards/:id/map', requireAuth, async (req, res) => {
  const { title, owner, dueDate } = req.body;
  try {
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
    const updates = [];
    if (done !== undefined) updates.push(sql`done = ${done}`);
    if (title !== undefined) updates.push(sql`title = ${title}`);
    const [item] = await sql`UPDATE board_map SET done = ${done??false} WHERE id = ${req.params.mid} RETURNING *`;
    res.json(item);
  } catch (err) { res.status(500).json({ error: 'Failed to update MAP item' }); }
});

app.delete('/api/boards/:id/map/:mid', requireAuth, async (req, res) => {
  try {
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

app.post('/api/share/:token/pricing-request', async (req, res) => {
  const { askerName, askerEmail, message } = req.body;
  res.json({ ok: true });
  try {
    const [board] = await sql`
      SELECT b.*, u.email as rep_email, u.full_name as rep_name
      FROM boards b JOIN users u ON u.id = b.created_by
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return;
    const shareUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/share/${board.share_token}`;
    const dashUrl = `${process.env.APP_URL || 'https://demoflow.onrender.com'}/app`;
    await sendEmail({
      to: board.rep_email,
      subject: `💰 ${askerName||askerEmail||'Your prospect'} requested pricing for "${board.title}"`,
      html: `<div style="font-family:sans-serif;padding:28px;background:#0a0a12;color:#f0f0ff;border-radius:12px;max-width:520px">
        <div style="font-size:36px;text-align:center;margin-bottom:12px">💰</div>
        <h2 style="margin:0 0 6px;text-align:center">Pricing requested!</h2>
        <p style="color:#9ca3af;text-align:center;margin:0 0 24px">Hot lead — reach out now.</p>
        <div style="background:#111118;border:1px solid #1c1c2e;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          <p><strong>Who:</strong> ${askerName||'—'} ${askerEmail?'&lt;'+askerEmail+'&gt;':''}</p>
          <p><strong>Board:</strong> ${board.title}</p>
          <p><strong>Company:</strong> ${board.prospect_org||'—'}</p>
          ${message?`<p><strong>Message:</strong> "${message}"</p>`:''}
        </div>
        <a href="${dashUrl}" style="display:block;background:#7C3AED;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700">Open Dashboard →</a>
      </div>`
    }).catch(()=>{});
  } catch (err) { console.error('pricing-request error:', err); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEMO REQUEST PAGE — self-serve, auto-creates and sends a board
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/demo-request', async (req, res) => {
  const { name, email, company, role, message } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  try {
    const [ownerOrg] = await sql`
      SELECT o.id as org_id, u.id as user_id, u.email as rep_email, u.full_name as rep_name
      FROM organizations o JOIN memberships m ON m.org_id = o.id JOIN users u ON u.id = m.user_id
      WHERE m.role = 'owner' ORDER BY o.id ASC LIMIT 1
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
          ${message?`<p><strong>Message:</strong> "${message}"</p>`:''}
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
app.use('/api', (req, res) => {
  res.status(404).json({ error: `No such API route: ${req.method} ${req.originalUrl}` });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`DemoFlow running on port ${PORT}`);
  console.log(`APP_URL: ${process.env.APP_URL || 'http://localhost:' + PORT}`);
});

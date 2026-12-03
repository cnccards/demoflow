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
  res.sendFile(path.join(__dirname, 'public', 'share', 'index.html'));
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

async function sendEmail({ to, subject, html }) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not set — email skipped:', to, subject);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body: JSON.stringify({ from: `DemoFlow <${process.env.FROM_EMAIL || 'demos@demo.com'}>`, to: [to], subject, html }),
  });
  if (!res.ok) console.error('Resend error:', await res.text());
  return res;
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

app.post('/api/boards', requireAuth, async (req, res) => {
  const { title, prospectOrg, prospectColor, videoIds, demoPackage, recipientName, recipientEmail, recipientRole, personalizedIntro, resources, introVideoUrl } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });

  const [org] = await sql`SELECT * FROM organizations WHERE id = ${req.user.orgId}`;
  if (org && org.plan === 'inactive') return res.status(403).json({ error: 'Subscription required. Please upgrade.' });

  try {
    const boardId = uuidv4();
    const resourcesJson = JSON.stringify(resources || []);
    const { prospectLogoUrl } = req.body;
    const [board] = await sql`
      INSERT INTO boards (id, org_id, created_by, title, demo_package, prospect_org, prospect_color, prospect_logo_url, resources, intro_video_url)
      VALUES (${boardId}, ${req.user.orgId}, ${req.user.userId}, ${title}, ${demoPackage || ''}, ${prospectOrg}, ${prospectColor || '#6C63FF'}, ${prospectLogoUrl || null}, ${resourcesJson}::jsonb, ${introVideoUrl || null})
      RETURNING *
    `;

    if (videoIds && videoIds.length > 0) {
      for (const vid of videoIds) {
        await sql`INSERT INTO board_videos (board_id, video_id) VALUES (${boardId}, ${vid}) ON CONFLICT DO NOTHING`.catch(()=>{});
      }
    }

    let recipient = null;
    if (recipientEmail) {
      const [rec] = await sql`
        INSERT INTO recipients (board_id, name, email, role)
        VALUES (${boardId}, ${recipientName || ''}, ${recipientEmail}, ${recipientRole || ''})
        RETURNING *
      `;
      recipient = rec;

      const shareUrl = `${process.env.APP_URL || 'http://localhost:3000'}/share/${board.share_token}`;
      sendEmail({
        to: recipientEmail,
        subject: `Your ${prospectOrg} personalized demo is ready`,
        html: boardEmailHtml({ recipientName: recipientName || 'there', prospectOrg, shareUrl }),
      }).catch(err => console.error('Email send error:', err));
    }

    res.json({ board, recipient });
  } catch (err) {
    console.error('create board error:', err);
    res.status(500).json({ error: 'Failed to create board' });
  }
});

// ── RESEND follow-up email to prospect ───────────────────────────────────────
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
app.post('/api/videos', requireAuth, async (req, res) => {
  const { title, cloudinaryId, url, thumbnailUrl, duration, size } = req.body;
  if (!title || !url) return res.status(400).json({ error: 'title and url required' });
  try {
    const [video] = await sql`
      INSERT INTO videos (org_id, title, cloudinary_id, url, thumbnail_url, duration, size, created_by, created_at)
      VALUES (${req.user.orgId}, ${title}, ${cloudinaryId || null}, ${url}, ${thumbnailUrl || null},
              ${duration || 0}, ${size || 0}, ${req.user.userId}, NOW())
      RETURNING *
    `;
    res.json(video);
  } catch (err) {
    console.error('POST /api/videos error:', err);
    res.status(500).json({ error: 'Failed to save video' });
  }
});

// Update video tag/folder
app.patch('/api/videos/:id/tag', requireAuth, async (req, res) => {
  const { tag } = req.body;
  try {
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
    const [board] = await sql`
      SELECT b.*, o.name as org_name
      FROM boards b
      JOIN organizations o ON o.id = b.org_id
      WHERE b.share_token = ${req.params.token}
    `;
    if (!board) return res.status(404).json({ error: 'Demo not found' });

    const videos = await sql`
      SELECT v.* FROM videos v
      JOIN board_videos bv ON bv.video_id = v.id
      WHERE bv.board_id = ${board.id}
      ORDER BY bv.created_at ASC
    `.catch(() => []);

    const [recipient] = await sql`
      SELECT * FROM recipients WHERE board_id = ${board.id} ORDER BY created_at ASC LIMIT 1
    `.catch(() => [null]);

    res.json({ board, videos, recipient: recipient || {} });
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
      ORDER BY o.created_at ASC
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
      const shareUrl = `${process.env.APP_URL || 'http://localhost:3000'}/share/${board.share_token}`;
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

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`DemoFlow running on port ${PORT}`);
  console.log(`APP_URL: ${process.env.APP_URL || 'http://localhost:' + PORT}`);
});

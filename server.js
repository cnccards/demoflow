/**
 * DemoFlow — Express API Server
 * Runs on Render, connects to Neon PostgreSQL
 *
 * Environment variables (set in Render dashboard):
 *   DATABASE_URL          Neon connection string (postgres://...)
 *   JWT_SECRET            Random 64-char string (openssl rand -hex 32)
 *   ANTHROPIC_API_KEY     sk-ant-...
 *   STRIPE_SECRET_KEY     sk_live_... or sk_test_...
 *   STRIPE_WEBHOOK_SECRET whsec_...
 *   RESEND_API_KEY        re_...
 *   FROM_EMAIL            demos@yourdomain.com
 *   APP_URL               https://your-app.onrender.com
 *
 * Neon SQL (run once):
 *   ALTER TABLE boards ADD COLUMN IF NOT EXISTS intro_video_url TEXT;
 *   ALTER TABLE boards ADD COLUMN IF NOT EXISTS prospect_logo_url TEXT;
 *   ALTER TABLE boards ADD COLUMN IF NOT EXISTS resources JSONB DEFAULT '[]';
 *   ALTER TABLE video_events ADD COLUMN IF NOT EXISTS position_data JSONB;
 *   ALTER TABLE video_events ADD COLUMN IF NOT EXISTS watch_duration INTEGER;
 *   ALTER TABLE video_events ADD COLUMN IF NOT EXISTS session_id TEXT;
 *   ALTER TABLE organizations ADD COLUMN IF NOT EXISTS integrations JSONB DEFAULT '{}';
 *   CREATE TABLE IF NOT EXISTS stakeholders (
 *     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 *     board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
 *     name TEXT NOT NULL,
 *     title TEXT,
 *     role TEXT DEFAULT 'influencer',
 *     influence INTEGER DEFAULT 50,
 *     notes TEXT,
 *     linkedin_url TEXT,
 *     created_at TIMESTAMPTZ DEFAULT NOW()
 *   );
 *   CREATE TABLE IF NOT EXISTS meeting_notes (
 *     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 *     board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
 *     title TEXT,
 *     content TEXT,
 *     ai_analysis JSONB,
 *     source TEXT DEFAULT 'manual',
 *     created_at TIMESTAMPTZ DEFAULT NOW()
 *   );
 *   CREATE TABLE IF NOT EXISTS api_keys (
 *     id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 *     org_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
 *     name TEXT DEFAULT 'Default',
 *     key_hash TEXT UNIQUE NOT NULL,
 *     active BOOLEAN DEFAULT true,
 *     created_at TIMESTAMPTZ DEFAULT NOW()
 *   );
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

// ── DB ───────────────────────────────────────────────────────────────────────
const sql = neon(process.env.DATABASE_URL);

// ── STRIPE ───────────────────────────────────────────────────────────────────
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2023-10-16' });

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
app.use(cors());

// Raw body needed for Stripe webhook BEFORE json parser
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));

app.use(express.json());
// Serve share pages before static middleware so /share/:token isn't swallowed by index.html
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
// Marketing homepage — serve before static so / doesn't fall through to index.html (the app)
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home', 'index.html'));
});
// /login routes to the authenticated app shell
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
// /app also works as an entry point to the dashboard
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────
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

// ── HELPERS ───────────────────────────────────────────────────────────────────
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

// POST /api/auth/signup
app.post('/api/auth/signup', async (req, res) => {
  const { email, password, fullName, orgName, plan = 'trial' } = req.body;
  if (!email || !password || !orgName) return res.status(400).json({ error: 'email, password, orgName required' });

  try {
    // Check existing user
    const existing = await sql`SELECT id FROM users WHERE email = ${email.toLowerCase()}`;
    if (existing.length > 0) return res.status(409).json({ error: 'Email already registered' });

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = uuidv4();
    const orgId = uuidv4();
    const slug = slugify(orgName) + '-' + Math.random().toString(36).slice(2, 6);

    // Create user, org, membership in one go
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

// POST /api/auth/login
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

// POST /api/auth/reset-password (sends reset email — simplified: just logs token)
app.post('/api/auth/reset-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  // In production: generate a time-limited reset token, store it, send via Resend
  // For now: acknowledge and return (prevents user enumeration)
  res.json({ message: 'If that email exists, a reset link has been sent.' });
});

// GET /api/auth/me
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

// GET /api/org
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

// GET /api/boards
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

// POST /api/boards
app.post('/api/boards', requireAuth, async (req, res) => {
  const { title, prospectOrg, prospectColor, videoIds, demoPackage, recipientName, recipientEmail, recipientRole, personalizedIntro, resources, introVideoUrl } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });

  // Check subscription gate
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

    // Link videos to board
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

      // Send invitation email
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

// GET /api/boards/:id — full demolytics
app.get('/api/boards/:id', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT * FROM board_summary WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const recipients = await sql`SELECT * FROM recipients WHERE board_id = ${req.params.id} ORDER BY created_at`;
    const events = await sql`SELECT * FROM video_events WHERE board_id = ${req.params.id} ORDER BY created_at DESC`;

    // Board videos
    const videos = await sql`
      SELECT v.id, v.title, v.duration, v.url, v.thumbnail_url
      FROM videos v JOIN board_videos bv ON bv.video_id = v.id
      WHERE bv.board_id = ${req.params.id} ORDER BY bv.position
    `;

    // Per-recipient per-video stats
    const statsMap = {};
    events.forEach(e => {
      const k = `${e.recipient_id}_${e.video_id}`;
      if (!statsMap[k]) statsMap[k] = { maxPct: 0, plays: 0, events: [] };
      statsMap[k].maxPct = Math.max(statsMap[k].maxPct, e.pct_watched || 0);
      if (e.event_type === 'play') statsMap[k].plays++;
      statsMap[k].events.push({ type: e.event_type, pct: e.pct_watched, time: e.created_at });
    });

    // Traffic light interests per recipient
    const interests = await sql`SELECT recipient_id, topic, signal FROM interests WHERE recipient_id = ANY(${recipients.map(r=>r.id)})`;
    const ratingsMap = {};
    interests.forEach(i => {
      if (!ratingsMap[i.recipient_id]) ratingsMap[i.recipient_id] = {};
      ratingsMap[i.recipient_id][i.topic] = i.signal || 'green';
    });

    // Enrich recipients
    const enriched = recipients.map(r => ({
      ...r,
      ratings: ratingsMap[r.id] || {},
      videoStats: videos.map(v => ({
        videoId: v.id,
        title: v.title,
        ...(statsMap[`${r.id}_${v.id}`] || { maxPct: 0, plays: 0, events: [] })
      }))
    }));

    // Video-level aggregates
    const videoAgg = videos.map(v => {
      const rStats = recipients.map(r => statsMap[`${r.id}_${v.id}`] || { maxPct: 0, plays: 0 });
      const watched = rStats.filter(s => s.maxPct > 0).length;
      const avg = watched ? Math.round(rStats.reduce((a,s)=>a+s.maxPct,0)/recipients.length) : 0;
      const rewatched = rStats.filter(s => s.plays > 1).length;
      return { ...v, watched, avg, rewatched, totalPlays: rStats.reduce((a,s)=>a+s.plays,0) };
    });

    // Activity timeline (last 20 events)
    const timeline = events.slice(0, 20).map(e => ({
      type: e.event_type, pct: e.pct_watched, time: e.created_at,
      recipientName: recipients.find(r=>r.id===e.recipient_id)?.name||'Unknown',
      videoTitle: videos.find(v=>v.id===e.video_id)?.title||'Video'
    }));

    res.json({ board, recipients: enriched, events, videos: videoAgg, timeline });
  } catch (err) {
    console.error('analytics error:', err);
    res.status(500).json({ error: 'Failed to load board analytics' });
  }
});

// GET /api/boards/:id/demolytics — rich heatmap + engagement analytics
app.get('/api/boards/:id/demolytics', requireAuth, async (req, res) => {
  try {
    const [board] = await sql`SELECT b.*, u.full_name as rep_name FROM boards b JOIN users u ON u.id = b.created_by WHERE b.id = ${req.params.id} AND b.org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const recipients = await sql`SELECT * FROM recipients WHERE board_id = ${req.params.id} ORDER BY created_at`;
    const videos = await sql`
      SELECT v.id, v.title, v.duration, v.url, v.thumbnail_url
      FROM videos v JOIN board_videos bv ON bv.video_id = v.id
      WHERE bv.board_id = ${req.params.id} ORDER BY bv.position`;
    const events = await sql`SELECT * FROM video_events WHERE board_id = ${req.params.id} ORDER BY created_at`;

    // Per-video heatmap: 20 buckets (0–5%, 5–10%, ..., 95–100%)
    const BUCKETS = 20;
    const videoAnalytics = videos.map(v => {
      const vEvents = events.filter(e => e.video_id === v.id);
      const playEvents = vEvents.filter(e => e.event_type === 'play');
      const totalPlays = playEvents.length;
      const uniqueViewers = new Set(vEvents.map(e => e.recipient_id).filter(Boolean)).size;

      // Build heatmap from position_data arrays
      const buckets = Array(BUCKETS).fill(0);
      let posDataCount = 0;
      vEvents.forEach(e => {
        if (e.position_data && Array.isArray(e.position_data)) {
          posDataCount++;
          e.position_data.forEach(pct => {
            const idx = Math.min(Math.floor((pct / 100) * BUCKETS), BUCKETS - 1);
            buckets[idx]++;
          });
        }
      });
      // Fallback: use pct_watched milestones if no position data
      if (posDataCount === 0) {
        vEvents.forEach(e => {
          if (e.pct_watched > 0) {
            const fillTo = Math.min(Math.floor((e.pct_watched / 100) * BUCKETS), BUCKETS - 1);
            for (let i = 0; i <= fillTo; i++) buckets[i]++;
          }
        });
      }

      const maxBucket = Math.max(...buckets, 1);
      const heatmap = buckets.map((v, i) => ({ bucket: i, pct: (i * 100 / BUCKETS), count: v, intensity: v / maxBucket }));

      // Rewatch detection: sessions where same recipient played same video >1 time
      const sessionPlays = {};
      vEvents.filter(e => e.event_type === 'play').forEach(e => {
        const k = `${e.recipient_id}_${e.session_id || 'x'}`;
        sessionPlays[k] = (sessionPlays[k] || 0) + 1;
      });
      const rewatches = Object.values(sessionPlays).filter(c => c > 1).length;

      // Avg watch pct
      const completionPcts = vEvents.filter(e => e.event_type === 'progress' || e.event_type === 'complete').map(e => e.pct_watched || 0);
      const avgPct = completionPcts.length ? Math.round(completionPcts.reduce((a,b) => a+b, 0) / completionPcts.length) : 0;

      // Per-recipient engagement
      const recipientStats = recipients.map(r => {
        const rEvents = vEvents.filter(e => e.recipient_id === r.id);
        const rPlays = rEvents.filter(e => e.event_type === 'play').length;
        const rMax = Math.max(0, ...rEvents.map(e => e.pct_watched || 0));
        return { recipientId: r.id, name: r.name || r.email, plays: rPlays, maxPct: rMax };
      });

      return { videoId: v.id, title: v.title, duration: v.duration, thumbnail: v.thumbnail_url,
               totalPlays, uniqueViewers, rewatches, avgPct, heatmap, recipientStats };
    });

    // Activity timeline
    const timeline = events.slice(0, 30).map(e => ({
      type: e.event_type, pct: e.pct_watched, time: e.created_at,
      recipientName: recipients.find(r => r.id === e.recipient_id)?.name || 'Anonymous',
      videoTitle: videos.find(v => v.id === e.video_id)?.title || 'Video'
    }));

    // Per-session breakdown: group all events by session_id
    const sessionMap = {};
    events.forEach(e => {
      const sid = e.session_id || `nosession_${e.recipient_id}_${e.video_id}`;
      if (!sessionMap[sid]) {
        sessionMap[sid] = {
          sessionId: sid,
          recipientId: e.recipient_id,
          recipientName: recipients.find(r => r.id === e.recipient_id)?.name || recipients.find(r => r.id === e.recipient_id)?.email || 'Anonymous',
          startTime: e.created_at,
          events: []
        };
      }
      if (new Date(e.created_at) < new Date(sessionMap[sid].startTime)) sessionMap[sid].startTime = e.created_at;
      sessionMap[sid].events.push(e);
    });

    const sessions = Object.values(sessionMap).map(s => {
      // Per-video stats within this session
      const videoSessions = videos.map(v => {
        const vEvents = s.events.filter(e => e.video_id === v.id);
        if (!vEvents.length) return null;
        const maxPct = Math.max(0, ...vEvents.map(e => e.pct_watched || 0));
        const watchDuration = Math.max(0, ...vEvents.map(e => e.watch_duration || 0));
        const played = vEvents.some(e => e.event_type === 'play');
        const completed = vEvents.some(e => e.event_type === 'complete');
        // Build mini heatmap for this session
        const buckets = Array(20).fill(0);
        vEvents.forEach(e => {
          if (e.position_data && Array.isArray(e.position_data)) {
            e.position_data.forEach(pct => { buckets[Math.min(Math.floor((pct/100)*20),19)]++; });
          }
        });
        const maxB = Math.max(...buckets, 1);
        const heatmap = buckets.map((c,i) => ({ pct: i*5, count: c, intensity: c/maxB }));
        return { videoId: v.id, title: v.title, duration: v.duration, maxPct, watchDuration, played, completed, heatmap };
      }).filter(Boolean).filter(v => v.played);

      return {
        sessionId: s.sessionId,
        recipientId: s.recipientId,
        recipientName: s.recipientName,
        startTime: s.startTime,
        videoSessions,
        totalVideosWatched: videoSessions.length,
        avgPct: videoSessions.length ? Math.round(videoSessions.reduce((a,v) => a+v.maxPct, 0) / videoSessions.length) : 0
      };
    }).sort((a,b) => new Date(b.startTime) - new Date(a.startTime));

    // Branch click paths
    const branchClicks = events.filter(e => e.event_type === 'branch_click').map(e => ({
      toVideoId: e.video_id,
      toVideoTitle: videos.find(v => v.id === e.video_id)?.title || 'Unknown',
      recipientName: recipients.find(r => r.id === e.recipient_id)?.name || 'Anonymous',
      time: e.created_at
    }));

    // Summary stats
    const totalViews = events.filter(e => e.event_type === 'play').length;
    const uniqueViewers = new Set(events.map(e => e.recipient_id).filter(Boolean)).size;
    const lastSeen = [...events].sort((a,b) => new Date(b.created_at)-new Date(a.created_at))[0]?.created_at || null;
    const followupRequested = events.some(e => e.event_type === 'followup_request');
    const agentQuestions = events.filter(e => e.event_type === 'agent_question').length;

    res.json({ board, recipients, videoAnalytics, timeline, sessions, branchClicks, summary: { totalViews, uniqueViewers, lastSeen, followupRequested, agentQuestions } });
  } catch (err) {
    console.error('demolytics error:', err);
    res.status(500).json({ error: 'Failed to load demolytics' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// PUBLIC SHARE ROUTES (no auth — prospect-facing)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/share/:token — load board by share token
app.get('/api/share/:token', async (req, res) => {
  try {
    const [board] = await sql`
      SELECT b.id, b.title, b.prospect_org, b.prospect_color, b.share_token,
             b.resources, b.intro_video_url, b.prospect_logo_url, b.org_id,
             r.name as recipient_name, r.email as recipient_email, r.role as recipient_role
      FROM boards b
      LEFT JOIN recipients r ON r.board_id = b.id
      WHERE b.share_token = ${req.params.token}
      LIMIT 1
    `;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    // Get videos for this board
    const videos = await sql`
      SELECT v.id, v.title, v.url, v.thumbnail_url, v.duration
      FROM videos v
      JOIN board_videos bv ON bv.video_id = v.id
      WHERE bv.board_id = ${board.id}
      ORDER BY bv.position
    `;
    // Get org integrations (GTM only — don't expose secrets)
    const [org] = await sql`SELECT integrations FROM organizations WHERE id = ${board.org_id}`.catch(() => [{}]);
    const gtmId = org?.integrations?.gtmId || null;
    res.json({ ...board, videos, resources: board.resources || [], intro_video_url: board.intro_video_url || null, prospect_logo_url: board.prospect_logo_url || null, gtmId });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load board' });
  }
});

// POST /api/share/:token/identify — identify or find recipient
app.post('/api/share/:token/identify', async (req, res) => {
  const { name, email, role } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'name and email required' });

  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    // Upsert recipient
    let [recipient] = await sql`SELECT * FROM recipients WHERE board_id = ${board.id} AND email = ${email.toLowerCase()}`;
    if (recipient) {
      [recipient] = await sql`UPDATE recipients SET last_seen_at = NOW(), confirmed_identity = TRUE WHERE id = ${recipient.id} RETURNING *`;
    } else {
      [recipient] = await sql`
        INSERT INTO recipients (board_id, name, email, role, confirmed_identity, last_seen_at)
        VALUES (${board.id}, ${name}, ${email.toLowerCase()}, ${role || ''}, TRUE, NOW())
        RETURNING *
      `;
    }
    // Increment views
    await sql`UPDATE boards SET views = COALESCE(views, 0) + 1, last_activity_at = NOW() WHERE id = ${board.id}`;

    // Load interests
    const interests = await sql`SELECT topic FROM interests WHERE recipient_id = ${recipient.id}`;
    res.json({ recipient, interests: interests.map(i => i.topic) });
  } catch (err) {
    console.error('identify error:', err);
    res.status(500).json({ error: 'Failed to identify' });
  }
});

// POST /api/share/:token/interests — save traffic light ratings + interests
app.post('/api/share/:token/interests', async (req, res) => {
  const { recipientId, topics, ratings } = req.body;
  if (!recipientId) return res.status(400).json({ error: 'recipientId required' });

  try {
    // If full ratings object provided (video_id -> green/yellow/red), store each
    if (ratings && typeof ratings === 'object') {
      for (const [videoId, signal] of Object.entries(ratings)) {
        await sql`
          INSERT INTO interests (recipient_id, topic, signal)
          VALUES (${recipientId}, ${videoId}, ${signal})
          ON CONFLICT (recipient_id, topic) DO UPDATE SET signal = ${signal}
        `.catch(()=>{});
      }
    } else if (Array.isArray(topics)) {
      for (const topic of topics) {
        await sql`
          INSERT INTO interests (recipient_id, topic, signal)
          VALUES (${recipientId}, ${topic}, 'green')
          ON CONFLICT (recipient_id, topic) DO NOTHING
        `.catch(()=>{});
      }
    }
    res.json({ saved: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save interests' });
  }
});

// POST /api/share/:token/event — track video event
app.post('/api/share/:token/event', async (req, res) => {
  const { recipientId, videoId, eventType, pctWatched, positionData, watchDuration, sessionId } = req.body;

  try {
    const [board] = await sql`
      SELECT b.id, b.title, b.prospect_org, b.share_token,
             u.email as rep_email, u.full_name as rep_name
      FROM boards b
      JOIN users u ON u.id = b.created_by
      WHERE b.share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    if (videoId) {
      const posJson = positionData ? JSON.stringify(positionData) : null;
      await sql`
        INSERT INTO video_events (board_id, recipient_id, video_id, event_type, pct_watched, position_data, watch_duration, session_id)
        VALUES (${board.id}, ${recipientId || null}, ${videoId}, ${eventType}, ${pctWatched || 0},
                ${posJson ? sql`${posJson}::jsonb` : null}, ${watchDuration || null}, ${sessionId || null})
      `.catch(async () => {
        // Fallback if new columns not yet added
        await sql`INSERT INTO video_events (board_id, recipient_id, video_id, event_type, pct_watched)
          VALUES (${board.id}, ${recipientId || null}, ${videoId}, ${eventType}, ${pctWatched || 0})`;
      });
    }
    await sql`UPDATE boards SET last_activity_at = NOW() WHERE id = ${board.id}`;
    if (recipientId) await sql`UPDATE recipients SET last_seen_at = NOW() WHERE id = ${recipientId}`;

    // ── Rep notification emails ──
    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    const boardUrl = `${appUrl}/`;

    if (eventType === 'followup_request' && board.rep_email) {
      const [rec] = recipientId ? await sql`SELECT name, email FROM recipients WHERE id = ${recipientId}` : [null];
      sendEmail({
        to: board.rep_email,
        subject: `🔥 ${rec?.name || 'A prospect'} at ${board.prospect_org} wants follow-up`,
        html: `<div style="font-family:sans-serif;max-width:560px;margin:auto;padding:32px">
          <h2 style="margin:0 0 8px">🔥 Follow-up Requested</h2>
          <p style="color:#6B7280;margin:0 0 24px">${rec?.name || 'A prospect'} (${rec?.email || ''}) just finished watching <strong>${board.title}</strong> for <strong>${board.prospect_org}</strong> and clicked "Yes, reach out to me."</p>
          <a href="${boardUrl}" style="display:inline-block;background:#2563EB;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600">View Demolytics →</a>
          <p style="color:#9CA3AF;font-size:12px;margin-top:24px">DemoFlow · Strike while the iron is hot 🎯</p>
        </div>`
      }).catch(() => {});
    }

    if (eventType === 'play' && board.rep_email) {
      const [rec] = recipientId ? await sql`SELECT name, email FROM recipients WHERE id = ${recipientId}` : [null];
      // Check org notification preferences
      const [orgRow] = await sql`SELECT integrations FROM organizations WHERE id = (SELECT org_id FROM boards WHERE id = ${board.id})`.catch(() => [{}]);
      const notifyPrefs = orgRow?.integrations?.emailNotifications || {};
      // Determine if this is first-ever play for this board (or first by this recipient)
      const totalPlays = await sql`SELECT COUNT(*) as c FROM video_events WHERE board_id = ${board.id} AND event_type = 'play'`;
      const recipientPlays = recipientId ? await sql`SELECT COUNT(*) as c FROM video_events WHERE board_id = ${board.id} AND recipient_id = ${recipientId} AND event_type = 'play'` : [{c:'1'}];
      const isFirstEver = parseInt(totalPlays[0]?.c) <= 1;
      const isFirstByRecipient = parseInt(recipientPlays[0]?.c) <= 1;
      // Notify based on preferences: 'every' = every play, 'first_ever' = first open ever, 'first_recipient' (default) = first time each person views
      const shouldNotify = notifyPrefs.onView === 'every' || (notifyPrefs.onView === 'first_ever' && isFirstEver) || ((!notifyPrefs.onView || notifyPrefs.onView === 'first_recipient') && isFirstByRecipient);
      console.log(`[notify] shouldNotify=${shouldNotify} isFirstEver=${isFirstEver} isFirstByRecipient=${isFirstByRecipient} recipientId=${recipientId} rep=${board.rep_email}`);
      if (shouldNotify) {
        const timeStr = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        sendEmail({
          to: notifyPrefs.overrideEmail || board.rep_email,
          subject: `👀 ${rec?.name || 'Someone'} is watching your ${board.prospect_org} demo`,
          html: `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#06091A;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div style="max-width:520px;margin:0 auto;padding:32px 20px">
  <div style="background:#0A1020;border:1px solid #1A2D4A;border-radius:16px;padding:28px 32px">
    <div style="font-size:32px;margin-bottom:12px">👀</div>
    <h2 style="margin:0 0 6px;color:#E8EDF8;font-size:18px;font-weight:700">Demo just opened</h2>
    <p style="margin:0 0 20px;color:#6B7280;font-size:14px;line-height:1.5">
      <strong style="color:#E8EDF8">${rec?.name || 'A prospect'}</strong>${rec?.email ? ` (${rec.email})` : ''} opened<br/>
      <strong style="color:#E8EDF8">${board.title}</strong> for <strong style="color:#2563EB">${board.prospect_org}</strong><br/>
      <span style="font-size:12px">${timeStr}</span>
    </p>
    <a href="${boardUrl}" style="display:inline-block;background:#2563EB;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">View Demolytics →</a>
    <p style="margin:20px 0 0;color:#374151;font-size:11px">You're getting this because you have view notifications on. <a href="${boardUrl}" style="color:#2563EB">Change settings</a></p>
  </div>
</div></body></html>`
        }).catch(() => {});
      }
    }

    // ── Fire integrations (non-blocking) ──
    if (['play', 'complete', 'followup_request'].includes(eventType)) {
      (async () => {
        try {
          const integrations = await getOrgIntegrations(board.org_id);
          const appUrl = process.env.APP_URL || 'http://localhost:3000';
          const boardUrl = `${appUrl}/`;
          const [rec] = recipientId ? await sql`SELECT name, email FROM recipients WHERE id = ${recipientId}` : [null];
          const [vid] = videoId ? await sql`SELECT title FROM videos WHERE id = ${videoId}` : [null];
          const payload = {
            event: eventType,
            boardTitle: board.title,
            prospectOrg: board.prospect_org,
            recipientName: rec?.name || 'Anonymous',
            recipientEmail: rec?.email || '',
            videoTitle: vid?.title || '',
            pctWatched: pctWatched || 0,
            boardUrl,
            timestamp: new Date().toISOString(),
          };

          // Slack
          if (integrations.slackWebhookUrl && (eventType === 'complete' || eventType === 'followup_request')) {
            await fireSlack(integrations.slackWebhookUrl, { ...payload, pct: pctWatched || 0 });
          }
          // Also notify on first play if Slack is wired
          if (integrations.slackWebhookUrl && eventType === 'play' && integrations.slackOnPlay) {
            await fireSlack(integrations.slackWebhookUrl, { ...payload, pct: pctWatched || 0 });
          }

          // Outbound webhooks (Zapier-compatible)
          if (integrations.webhookUrls && integrations.webhookUrls.length) {
            await fireWebhooks(integrations.webhookUrls, payload);
          }

          // HubSpot
          if (integrations.hubspotApiKey && eventType === 'complete' && rec?.email) {
            await logHubSpotEngagement(integrations.hubspotApiKey, {
              recipientEmail: rec.email,
              recipientName: rec.name,
              boardTitle: board.title,
              videoTitle: vid?.title || '',
              prospectOrg: board.prospect_org,
              pct: pctWatched || 0,
              boardUrl,
            });
          }
        } catch (e) { console.error('Integration fire error:', e.message); }
      })();
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to track event' });
  }
});

// POST /api/share/:token/share — recipient shares with colleague
app.post('/api/share/:token/share', async (req, res) => {
  const { recipientId, sharedToEmail } = req.body;
  try {
    const [board] = await sql`SELECT id, prospect_org FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    await sql`INSERT INTO shares (board_id, shared_by_recipient_id, shared_to_email) VALUES (${board.id}, ${recipientId || null}, ${sharedToEmail})`;

    // Send invite email to colleague
    const shareUrl = `${process.env.APP_URL || 'http://localhost:3000'}/share/${req.params.token}`;
    sendEmail({
      to: sharedToEmail,
      subject: `${board.prospect_org} demo shared with you`,
      html: boardEmailHtml({ recipientName: 'there', prospectOrg: board.prospect_org, shareUrl }),
    }).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record share' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// AI — NATIVE CLAUDE INTEGRATION
// ═══════════════════════════════════════════════════════════════════════════════

// Core Claude caller — used by all AI endpoints
async function callClaude({ system, userMessage, maxTokens = 400, model = 'claude-haiku-4-5' }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null; // graceful degradation
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: userMessage }] }),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    console.error(`Claude API error ${response.status}:`, errText);
    throw new Error(`Claude ${response.status}`);
  }
  const data = await response.json();
  return data.content?.[0]?.text || null;
}

// POST /api/ai/chat — prospect-facing chat assistant on share page
app.post('/api/ai/chat', async (req, res) => {
  const { message, context } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });
  try {
    const system = `You are a helpful demo assistant embedded in a personalized product demo for ${context?.prospectOrg || 'a company'}.
You are chatting with ${context?.recipientName || 'a prospect'}${context?.recipientRole ? ` (${context.recipientRole})` : ''}.
Their interests: ${context?.interests?.join(', ') || 'general evaluation'}.
Be concise, warm, and helpful. Under 150 words. Never invent pricing or specs — say their rep will follow up.`;
    const reply = await callClaude({ system, userMessage: message, maxTokens: 300 });
    res.json({ reply: reply || "Great question! Your sales rep will follow up with details shortly.", aiEnabled: !!reply });
  } catch (err) {
    console.error('AI chat error:', err);
    res.json({ reply: 'Your sales rep will follow up on that shortly!' });
  }
});

// POST /api/ai/deal-summary — rep-facing: Claude analyses full engagement and writes deal summary
app.post('/api/ai/deal-summary', requireAuth, async (req, res) => {
  const { boardId } = req.body;
  if (!boardId) return res.status(400).json({ error: 'boardId required' });
  try {
    const [board] = await sql`SELECT b.*, u.name as rep_name FROM boards b JOIN users u ON u.id = b.created_by WHERE b.id = ${boardId} AND b.org_id = ${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    const recipients = await sql`SELECT * FROM recipients WHERE board_id = ${boardId}`;
    const events = await sql`SELECT * FROM video_events WHERE board_id = ${boardId} ORDER BY created_at DESC`;
    const interests = await sql`SELECT * FROM interests WHERE recipient_id = ANY(${recipients.map(r => r.id)})`;
    const videos = await sql`SELECT v.* FROM videos v JOIN board_videos bv ON bv.video_id = v.id WHERE bv.board_id = ${boardId}`;

    // Build engagement summary for Claude
    const totalWatches = events.filter(e => e.event_type === 'play').length;
    const completions = events.filter(e => e.event_type === 'complete').length;
    const followupReq = events.some(e => e.event_type === 'followup_request');
    const green = interests.filter(i => i.signal === 'green').map(i => videos.find(v => v.id === i.topic)?.title).filter(Boolean);
    const red = interests.filter(i => i.signal === 'red').map(i => videos.find(v => v.id === i.topic)?.title).filter(Boolean);
    const lastSeen = recipients.map(r => r.last_seen_at).filter(Boolean).sort().pop();

    const system = `You are an expert B2B sales AI assistant. Analyse engagement data and write a sharp, actionable deal summary for a sales rep. Be direct, specific, and concise.`;
    const userMessage = `Deal: ${board.prospect_org} — ${board.title}
Rep: ${board.rep_name}
Recipients: ${recipients.map(r => r.name || r.email).join(', ')}
Last seen: ${lastSeen ? new Date(lastSeen).toLocaleDateString() : 'not yet'}
Video plays: ${totalWatches}, completions: ${completions}
Marked very interested in: ${green.join(', ') || 'nothing yet'}
Marked not relevant: ${red.join(', ') || 'nothing'}
Requested follow-up: ${followupReq ? 'YES' : 'no'}

Write: 1) A 2-sentence deal status. 2) Who to call and what to say (1 sentence). 3) Best next action (1 sentence). Be specific to ${board.prospect_org}.`;

    const summary = await callClaude({ system, userMessage, maxTokens: 250, model: 'claude-haiku-4-5' });
    res.json({ summary: summary || null, aiEnabled: !!summary });
  } catch (err) {
    console.error('Deal summary error:', err);
    res.status(500).json({ error: 'Failed to generate summary' });
  }
});

// POST /api/ai/suggest-intro — suggest personalized intro message text for rep
app.post('/api/ai/suggest-intro', requireAuth, async (req, res) => {
  const { prospectOrg, recipientName, recipientRole, demoTitle } = req.body;
  try {
    const system = `You are a B2B sales coach. Write warm, personalized 2-sentence intro messages for video demos. Sound human, not corporate.`;
    const userMessage = `Write an intro message from a sales rep to ${recipientName || 'their contact'} at ${prospectOrg}${recipientRole ? ` (${recipientRole})` : ''} for a demo called "${demoTitle || `${prospectOrg} Demo`}". Keep it under 40 words. Start with "Hi ${recipientName?.split(' ')[0] || 'there'},"`;
    const suggestion = await callClaude({ system, userMessage, maxTokens: 100 });
    res.json({ suggestion: suggestion || null });
  } catch (err) {
    res.status(500).json({ error: 'Failed to suggest intro' });
  }
});

// ── STAKEHOLDERS (Org Chart) ──────────────────────────────────────────────────
app.get('/api/boards/:id/stakeholders', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM stakeholders WHERE board_id = ${req.params.id} ORDER BY created_at`;
    res.json(rows);
  } catch { res.status(500).json({ error: 'Failed' }); }
});

app.post('/api/boards/:id/stakeholders', requireAuth, async (req, res) => {
  const { name, title, role, influence, notes, linkedinUrl, reportsTo } = req.body;
  try {
    const [row] = await sql`
      INSERT INTO stakeholders (board_id, name, title, role, influence, notes, linkedin_url)
      VALUES (${req.params.id}, ${name}, ${title||null}, ${role||'influencer'}, ${influence||50}, ${notes||null}, ${linkedinUrl||null})
      RETURNING *`;
    res.json(row);
  } catch (err) { res.status(500).json({ error: 'Failed to add stakeholder' }); }
});

app.patch('/api/boards/:id/stakeholders/:sid', requireAuth, async (req, res) => {
  const { name, title, role, influence, notes, linkedinUrl } = req.body;
  try {
    const [row] = await sql`
      UPDATE stakeholders SET
        name=${name??sql`name`}, title=${title??sql`title`}, role=${role??sql`role`},
        influence=${influence??sql`influence`}, notes=${notes??sql`notes`}, linkedin_url=${linkedinUrl??sql`linkedin_url`}
      WHERE id=${req.params.sid} AND board_id=${req.params.id} RETURNING *`;
    res.json(row);
  } catch { res.status(500).json({ error: 'Failed' }); }
});

app.delete('/api/boards/:id/stakeholders/:sid', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM stakeholders WHERE id=${req.params.sid} AND board_id=${req.params.id}`;
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Failed' }); }
});

// ── MEETING NOTES ─────────────────────────────────────────────────────────────
app.get('/api/boards/:id/meetings', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM meeting_notes WHERE board_id = ${req.params.id} ORDER BY created_at DESC`;
    res.json(rows);
  } catch { res.status(500).json({ error: 'Failed' }); }
});

app.post('/api/boards/:id/meetings', requireAuth, async (req, res) => {
  const { title, content, source } = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });
  try {
    const [row] = await sql`
      INSERT INTO meeting_notes (board_id, title, content, source)
      VALUES (${req.params.id}, ${title||'Meeting Notes'}, ${content}, ${source||'manual'})
      RETURNING *`;
    // Kick off AI analysis async
    analyseAndSaveMeeting(row.id, content).catch(() => {});
    res.json(row);
  } catch { res.status(500).json({ error: 'Failed to save meeting' }); }
});

app.delete('/api/boards/:id/meetings/:mid', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM meeting_notes WHERE id=${req.params.mid} AND board_id=${req.params.id}`;
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Failed' }); }
});

// POST /api/share/:token/agent — Demo Agent (public, no auth)
// Prospect asks questions on the share page; Claude responds with product knowledge
app.post('/api/share/:token/agent', async (req, res) => {
  const { message, history = [], recipientId, sessionId } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });
  try {
    const [board] = await sql`
      SELECT b.id, b.title, b.prospect_org, b.org_id,
             u.full_name as rep_name, u.email as rep_email
      FROM boards b JOIN users u ON u.id = b.created_by
      WHERE b.share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    // Gather context: videos, meeting notes
    const videos = await sql`SELECT title, description FROM videos WHERE id IN (SELECT video_id FROM board_videos WHERE board_id = ${board.id}) ORDER BY sort_order`.catch(() => []);
    const meetings = await sql`SELECT title, ai_analysis FROM meeting_notes WHERE board_id = ${board.id} ORDER BY created_at DESC LIMIT 3`.catch(() => []);

    const videoList = videos.map(v => `- ${v.title}${v.description ? ': ' + v.description : ''}`).join('\n');
    const meetingContext = meetings.filter(m => m.ai_analysis).map(m => {
      const a = m.ai_analysis;
      return `Meeting: ${m.title}\n  Next steps: ${(a.nextSteps||[]).join(', ')}\n  Objections: ${(a.objections||[]).join(', ')}`;
    }).join('\n');

    const systemPrompt = `You are a friendly, knowledgeable Demo Agent for a sales demo sent to ${board.prospect_org}. You are helping the prospect understand the product being demonstrated.

Demo: "${board.title}"
Videos in this demo:
${videoList || '(demo videos)'}
${meetingContext ? '\nContext from previous meetings:\n' + meetingContext : ''}
Rep: ${board.rep_name}

Your role:
- Answer questions about the product being demoed clearly and concisely
- If asked something you don't know, say you'll flag it for ${board.rep_name} to follow up on
- Be helpful, warm, and brief — 2-4 sentences max per response
- If the prospect seems interested, encourage them to click "Request Follow-up" on the demo page
- Never make up specific pricing, contracts, or guarantees
- You are NOT a general AI assistant — stay focused on this demo and product`;

    const messages = [
      ...history.slice(-8).map(h => ({ role: h.role, content: h.content })),
      { role: 'user', content: message }
    ];

    const aiReply = await callClaude(systemPrompt, messages);

    // Log question as engagement event
    if (sessionId || recipientId) {
      await sql`INSERT INTO video_events (board_id, recipient_id, video_id, event_type, pct_watched, session_id)
        VALUES (${board.id}, ${recipientId || null}, NULL, 'agent_question', 0, ${sessionId || null})`.catch(() => {});
    }

    res.json({ reply: aiReply });
  } catch (err) {
    console.error('Demo agent error:', err.message);
    res.status(500).json({ error: 'Agent unavailable' });
  }
});

// POST /api/webhooks/meeting-notes — open webhook any tool can POST to (Granola, Fireflies, Otter, etc.)
// Accepts: { boardToken: "share_token", title, content, source }
// or query param: ?token=share_token
app.post('/api/webhooks/meeting-notes', async (req, res) => {
  const { boardToken, title, content, source, text, transcript, notes } = req.body;
  const token = boardToken || req.query.token;
  const rawContent = content || text || transcript || notes;
  if (!token || !rawContent) return res.status(400).json({ error: 'boardToken and content required' });
  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    const [row] = await sql`
      INSERT INTO meeting_notes (board_id, title, content, source)
      VALUES (${board.id}, ${title||'Meeting (via webhook)'}, ${rawContent}, ${source||'webhook'})
      RETURNING *`;
    analyseAndSaveMeeting(row.id, rawContent).catch(() => {});
    res.json({ ok: true, meetingId: row.id });
  } catch (err) { res.status(500).json({ error: 'Failed' }); }
});

async function analyseAndSaveMeeting(meetingId, content) {
  const system = `You are an expert B2B sales analyst. Analyse this meeting transcript/notes and extract structured insights. Return ONLY valid JSON with these exact keys:
{
  "sentiment": "positive|neutral|negative",
  "sentimentNote": "one sentence",
  "objections": ["array of specific objections raised"],
  "nextSteps": ["array of agreed next steps"],
  "risks": ["array of deal risks identified"],
  "championStrength": "strong|moderate|weak|unknown",
  "championNote": "one sentence about the champion's situation",
  "keyQuotes": ["up to 3 short key quotes from the prospect"],
  "dealStage": "discovery|evaluation|negotiation|closed_won|closed_lost|unknown"
}`;
  try {
    const raw = await callClaude({ system, userMessage: content.slice(0, 4000), maxTokens: 600 });
    if (!raw) return;
    const json = JSON.parse(raw.replace(/```json\n?|\n?```/g, '').trim());
    await sql`UPDATE meeting_notes SET ai_analysis = ${JSON.stringify(json)}::jsonb WHERE id = ${meetingId}`;
  } catch (e) { console.error('Meeting AI error:', e.message); }
}

// ── DEAL COACH ────────────────────────────────────────────────────────────────
app.post('/api/ai/deal-coach', requireAuth, async (req, res) => {
  const { boardId } = req.body;
  try {
    // Gather full deal context
    const [board] = await sql`SELECT b.*, u.name as rep_name FROM boards b JOIN users u ON u.id=b.created_by WHERE b.id=${boardId} AND b.org_id=${req.user.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    const stakeholders = await sql`SELECT * FROM stakeholders WHERE board_id=${boardId}`;
    const meetings = await sql`SELECT title, ai_analysis, created_at FROM meeting_notes WHERE board_id=${boardId} ORDER BY created_at DESC LIMIT 3`;
    const events = await sql`SELECT event_type, created_at, pct_watched FROM video_events WHERE board_id=${boardId} ORDER BY created_at DESC LIMIT 50`;
    const recipients = await sql`SELECT * FROM recipients WHERE board_id=${boardId}`;

    const totalViews = events.filter(e => e.event_type === 'play').length;
    const uniqueViewers = new Set(events.map(e => e.recipient_id).filter(Boolean)).size;
    const lastSeen = events[0]?.created_at;
    const daysSince = lastSeen ? Math.round((Date.now() - new Date(lastSeen)) / 86400000) : null;
    const followup = events.some(e => e.event_type === 'followup_request');
    const avgPct = events.filter(e => e.pct_watched > 0).reduce((s, e, _, a) => s + e.pct_watched / a.length, 0);

    const stakeholderSummary = stakeholders.map(s => `${s.name} (${s.title||'?'}, ${s.role})`).join(', ') || 'None added yet';
    const meetingSummary = meetings.map(m => {
      const a = m.ai_analysis;
      if (!a) return `Meeting: ${m.title}`;
      return `Meeting "${m.title}": sentiment=${a.sentiment}, risks=[${(a.risks||[]).join(', ')}], next steps=[${(a.nextSteps||[]).join(', ')}]`;
    }).join('\n') || 'No meetings logged yet';

    const system = `You are Coach Casey, an expert B2B sales coach. Analyse this deal and give the rep 3 specific, actionable recommendations for what to do next. Be direct, concrete, and specific to the data. Return ONLY valid JSON:
{
  "dealScore": number 0-100,
  "dealStage": "early|progressing|at_risk|hot|stalled",
  "summary": "one honest sentence about where this deal stands",
  "actions": [
    {"priority": "high|medium", "action": "specific thing to do", "why": "reason based on data", "how": "exact how-to"},
    {"priority": "high|medium", "action": "...", "why": "...", "how": "..."},
    {"priority": "medium", "action": "...", "why": "...", "how": "..."}
  ],
  "risk": "main risk to this deal closing",
  "momentum": "rising|flat|falling"
}`;

    const userMessage = `Deal: ${board.prospect_org} | Rep: ${board.rep_name}
Views: ${totalViews} | Unique viewers: ${uniqueViewers} | Last seen: ${daysSince !== null ? daysSince+'d ago' : 'never'} | Avg watch: ${Math.round(avgPct)}% | Follow-up requested: ${followup}
Stakeholders: ${stakeholderSummary}
Meetings:\n${meetingSummary}`;

    const raw = await callClaude({ system, userMessage, maxTokens: 700, model: 'claude-haiku-4-5' });
    if (!raw) return res.json({ error: 'AI unavailable' });
    const coaching = JSON.parse(raw.replace(/```json\n?|\n?```/g, '').trim());
    res.json(coaching);
  } catch (err) {
    console.error('Deal coach error:', err);
    res.status(500).json({ error: 'Failed to generate coaching' });
  }
});

// ── DEAL MOMENTUM (weekly trend) ─────────────────────────────────────────────
app.get('/api/boards/:id/momentum', requireAuth, async (req, res) => {
  try {
    const events = await sql`
      SELECT date_trunc('week', created_at) as week, COUNT(*) as events,
             COUNT(DISTINCT recipient_id) as viewers, AVG(NULLIF(pct_watched,0)) as avg_pct
      FROM video_events WHERE board_id = ${req.params.id}
      GROUP BY week ORDER BY week`;
    res.json(events);
  } catch { res.status(500).json({ error: 'Failed' }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ── INTEGRATIONS ─────────────────────────────────────────────────────────────

// GET /api/integrations — load org integration settings
app.get('/api/integrations', requireAuth, async (req, res) => {
  try {
    const [org] = await sql`SELECT integrations FROM organizations WHERE id = ${req.user.orgId}`;
    res.json(org?.integrations || {});
  } catch (err) {
    res.status(500).json({ error: 'Failed to load integrations' });
  }
});

// PATCH /api/integrations — save integration config
app.patch('/api/integrations', requireAuth, async (req, res) => {
  try {
    const current = await sql`SELECT integrations FROM organizations WHERE id = ${req.user.orgId}`;
    const existing = current[0]?.integrations || {};
    const merged = { ...existing, ...req.body };
    await sql`UPDATE organizations SET integrations = ${JSON.stringify(merged)}::jsonb WHERE id = ${req.user.orgId}`;
    res.json(merged);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save integrations' });
  }
});

// ── INTEGRATION HELPERS ───────────────────────────────────────────────────────

async function getOrgIntegrations(orgId) {
  try {
    const [org] = await sql`SELECT integrations FROM organizations WHERE id = ${orgId}`;
    return org?.integrations || {};
  } catch { return {}; }
}

async function fireSlack(webhookUrl, { boardTitle, prospectOrg, recipientName, videoTitle, eventType, pct, boardUrl }) {
  const emoji = eventType === 'complete' ? '✅' : eventType === 'followup_request' ? '🔥' : '👀';
  const action = eventType === 'complete' ? `finished watching *${videoTitle}*` :
    eventType === 'followup_request' ? `requested follow-up after *${videoTitle}*` :
    `started watching *${videoTitle}*`;
  const text = `${emoji} *${recipientName || 'A prospect'}* at *${prospectOrg}* ${action} (${pct}%)\n<${boardUrl}|View Demolytics →>`;
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch (e) { console.error('Slack webhook error:', e.message); }
}

async function fireWebhooks(webhooks, payload) {
  if (!webhooks || !webhooks.length) return;
  for (const url of webhooks) {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) { console.error('Webhook error:', url, e.message); }
  }
}

async function logHubSpotEngagement(apiKey, { recipientEmail, recipientName, boardTitle, videoTitle, prospectOrg, pct, boardUrl }) {
  if (!recipientEmail) return;
  try {
    // Search for or create contact
    const searchRes = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/search`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: recipientEmail }] }] }),
    });
    const searchData = await searchRes.json();
    let contactId = searchData.results?.[0]?.id;
    if (!contactId) {
      const createRes = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties: { email: recipientEmail, firstname: recipientName?.split(' ')[0] || '', lastname: recipientName?.split(' ').slice(1).join(' ') || '', company: prospectOrg } }),
      });
      const createData = await createRes.json();
      contactId = createData.id;
    }
    if (!contactId) return;
    // Log note/engagement
    await fetch(`https://api.hubapi.com/engagements/v1/engagements`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engagement: { active: true, type: 'NOTE', timestamp: Date.now() },
        associations: { contactIds: [contactId] },
        metadata: { body: `🎬 DemoFlow: ${recipientName || recipientEmail} watched "${videoTitle}" in "${boardTitle}" — ${pct}% watched. <a href="${boardUrl}">View full Demolytics</a>` },
      }),
    });
  } catch (e) { console.error('HubSpot error:', e.message); }
}

// OPEN API — v1 (API key auth for integrations)
// ═══════════════════════════════════════════════════════════════════════════════

// API key auth middleware
async function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.api_key;
  if (!key) return res.status(401).json({ error: 'API key required. Pass X-Api-Key header.' });
  try {
    const [row] = await sql`SELECT org_id FROM api_keys WHERE key_hash = ${crypto.createHash('sha256').update(key).digest('hex')} AND active = true`;
    if (!row) return res.status(401).json({ error: 'Invalid or inactive API key.' });
    req.orgId = row.org_id;
    next();
  } catch { res.status(500).json({ error: 'Auth error' }); }
}

// GET /api/v1/boards — list all boards for the org
app.get('/api/v1/boards', requireApiKey, async (req, res) => {
  try {
    const boards = await sql`
      SELECT b.id, b.title, b.prospect_org, b.share_token, b.created_at,
             bs.views, bs.recipient_count, bs.last_activity_at,
             r.name as recipient_name, r.email as recipient_email
      FROM boards b
      LEFT JOIN board_summary bs ON bs.id = b.id
      LEFT JOIN LATERAL (SELECT name, email FROM recipients WHERE board_id = b.id LIMIT 1) r ON true
      WHERE b.org_id = ${req.orgId}
      ORDER BY COALESCE(bs.last_activity_at, b.created_at) DESC`;
    res.json({ boards, count: boards.length });
  } catch (err) { res.status(500).json({ error: 'Failed to fetch boards' }); }
});

// GET /api/v1/boards/:id — board + demolytics
app.get('/api/v1/boards/:id', requireApiKey, async (req, res) => {
  try {
    const [board] = await sql`SELECT * FROM boards WHERE id = ${req.params.id} AND org_id = ${req.orgId}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });
    const recipients = await sql`SELECT * FROM recipients WHERE board_id = ${board.id}`;
    const events = await sql`SELECT * FROM video_events WHERE board_id = ${board.id}`;
    const videos = await sql`SELECT v.* FROM videos v JOIN board_videos bv ON bv.video_id = v.id WHERE bv.board_id = ${board.id} ORDER BY bv.position`;
    res.json({ board, recipients, videos, events, share_url: `${process.env.APP_URL}/share/${board.share_token}` });
  } catch (err) { res.status(500).json({ error: 'Failed to fetch board' }); }
});

// POST /api/v1/boards — create a board via API
app.post('/api/v1/boards', requireApiKey, async (req, res) => {
  const { title, prospectOrg, recipientName, recipientEmail, recipientRole, videoIds, resources } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });
  try {
    const boardId = uuidv4();
    const shareToken = uuidv4().replace(/-/g, '').slice(0, 24);
    const [board] = await sql`
      INSERT INTO boards (id, org_id, title, prospect_org, resources, share_token)
      VALUES (${boardId}, ${req.orgId}, ${title}, ${prospectOrg}, ${JSON.stringify(resources || [])}::jsonb, ${shareToken})
      RETURNING *`;
    if (videoIds?.length) {
      for (const vid of videoIds) await sql`INSERT INTO board_videos (board_id, video_id) VALUES (${boardId}, ${vid}) ON CONFLICT DO NOTHING`.catch(() => {});
    }
    let recipient = null;
    if (recipientEmail) {
      [recipient] = await sql`INSERT INTO recipients (board_id, name, email, role) VALUES (${boardId}, ${recipientName || ''}, ${recipientEmail}, ${recipientRole || ''}) RETURNING *`.catch(() => [null]);
    }
    res.json({ board, recipient, share_url: `${process.env.APP_URL}/share/${shareToken}` });
  } catch (err) { res.status(500).json({ error: 'Failed to create board' }); }
});

// POST /api/v1/keys — generate a new API key for the org (requires JWT auth)
app.post('/api/v1/keys', requireAuth, async (req, res) => {
  const { name } = req.body;
  try {
    const rawKey = `df_${uuidv4().replace(/-/g, '')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    await sql`INSERT INTO api_keys (org_id, name, key_hash) VALUES (${req.user.orgId}, ${name || 'Default'}, ${keyHash})`;
    // Return raw key ONCE — never stored again
    res.json({ key: rawKey, name: name || 'Default', note: 'Save this key — it cannot be shown again.' });
  } catch (err) { res.status(500).json({ error: 'Failed to generate key' }); }
});

// GET /api/v1/keys — list key names for the org (no raw keys ever returned)
app.get('/api/v1/keys', requireAuth, async (req, res) => {
  try {
    const keys = await sql`SELECT id, name, active, created_at FROM api_keys WHERE org_id = ${req.user.orgId} ORDER BY created_at DESC`;
    res.json({ keys });
  } catch (err) { res.status(500).json({ error: 'Failed to list keys' }); }
});

// DELETE /api/v1/keys/:id — revoke a key
app.delete('/api/v1/keys/:id', requireAuth, async (req, res) => {
  try {
    await sql`UPDATE api_keys SET active = false WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to revoke key' }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// STRIPE WEBHOOK
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/stripe/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET || '');
  } catch (err) {
    console.error('Stripe webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log('Stripe event:', event.type);

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const orgId = session.client_reference_id; // Set this in Stripe payment link settings
        const plan = session.metadata?.plan || 'starter';
        if (orgId) {
          await sql`UPDATE organizations SET stripe_customer_id = ${session.customer}, stripe_subscription_id = ${session.subscription}, stripe_status = 'active', plan = ${plan} WHERE id = ${orgId}`;
          console.log(`Org ${orgId} activated on ${plan}`);
        }
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        const plan = sub.items?.data?.[0]?.price?.metadata?.plan || 'starter';
        await sql`UPDATE organizations SET stripe_status = ${sub.status}, plan = ${sub.status === 'active' ? plan : 'inactive'} WHERE stripe_subscription_id = ${sub.id}`;
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        await sql`UPDATE organizations SET stripe_status = 'canceled', plan = 'inactive' WHERE stripe_subscription_id = ${sub.id}`;
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        await sql`UPDATE organizations SET stripe_status = 'past_due' WHERE stripe_customer_id = ${invoice.customer}`;
        break;
      }
    }
  } catch (err) {
    console.error('Stripe webhook handler error:', err);
  }

  res.json({ received: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEAL ROOMS — REP-FACING (authenticated)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/rooms — list org's deal rooms
app.get('/api/rooms', requireAuth, async (req, res) => {
  try {
    const rooms = await sql`
      SELECT dr.*,
        COUNT(DISTINCT rpi.id)::INT  AS proof_count,
        COUNT(DISTINCT api.id)::INT  AS action_items_total,
        COUNT(DISTINCT api.id) FILTER (WHERE api.completed = TRUE)::INT AS action_items_done,
        COUNT(DISTINCT rs.id)::INT   AS stakeholder_count
      FROM deal_rooms dr
      LEFT JOIN room_proof rpi   ON rpi.room_id  = dr.id
      LEFT JOIN action_plan_items api ON api.room_id = dr.id
      LEFT JOIN room_stakeholders rs  ON rs.room_id  = dr.id
      WHERE dr.org_id = ${req.user.orgId}
      GROUP BY dr.id
      ORDER BY dr.updated_at DESC
    `;
    res.json(rooms);
  } catch (err) {
    console.error('list rooms error:', err);
    res.status(500).json({ error: 'Failed to list rooms' });
  }
});

// POST /api/rooms — create deal room
app.post('/api/rooms', requireAuth, async (req, res) => {
  const { title, prospectOrg, championName, championEmail, championRole, dealValue, closeDate, boardId, accentColor } = req.body;
  if (!title || !prospectOrg) return res.status(400).json({ error: 'title and prospectOrg required' });

  try {
    const [room] = await sql`
      INSERT INTO deal_rooms (org_id, created_by, board_id, title, prospect_org, champion_name, champion_email, champion_role, deal_value, close_date, accent_color)
      VALUES (${req.user.orgId}, ${req.user.userId}, ${boardId || null}, ${title}, ${prospectOrg}, ${championName || null}, ${championEmail || null}, ${championRole || null}, ${dealValue || null}, ${closeDate || null}, ${accentColor || '#2563EB'})
      RETURNING *
    `;

    // Seed default action plan
    const defaults = [
      { title: 'Send security questionnaire', owner: 'rep', days: 3 },
      { title: 'Internal stakeholder alignment call', owner: 'champion', days: 7 },
      { title: 'Procurement / legal review', owner: 'champion', days: 14 },
      { title: 'Technical POC sign-off', owner: 'both', days: 21 },
      { title: 'Contract signatures', owner: 'both', days: 30 },
    ];
    for (let i = 0; i < defaults.length; i++) {
      const d = defaults[i];
      const dueDate = closeDate
        ? new Date(new Date(closeDate).getTime() - (30 - d.days) * 86400000).toISOString().split('T')[0]
        : null;
      await sql`
        INSERT INTO action_plan_items (room_id, title, owner, due_date, sort_order)
        VALUES (${room.id}, ${d.title}, ${d.owner}, ${dueDate}, ${i})
      `;
    }

    // Notify champion if email provided
    if (championEmail) {
      const roomUrl = `${process.env.APP_URL || 'http://localhost:3000'}/room/${room.share_token}`;
      sendEmail({
        to: championEmail,
        subject: `${title} — Your deal room is ready`,
        html: roomEmailHtml({ championName: championName || 'there', prospectOrg, roomUrl }),
      }).catch(() => {});
    }

    res.status(201).json(room);
  } catch (err) {
    console.error('create room error:', err);
    res.status(500).json({ error: 'Failed to create room' });
  }
});

// GET /api/rooms/:id — full room details
app.get('/api/rooms/:id', requireAuth, async (req, res) => {
  try {
    const [room] = await sql`SELECT * FROM deal_rooms WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    if (!room) return res.status(404).json({ error: 'Room not found' });

    const [proof, actionPlan, stakeholders, businessCase] = await Promise.all([
      sql`SELECT rp.*, sp.* FROM room_proof rp JOIN social_proof sp ON sp.id = rp.proof_id WHERE rp.room_id = ${room.id} ORDER BY rp.sort_order`,
      sql`SELECT * FROM action_plan_items WHERE room_id = ${room.id} ORDER BY sort_order`,
      sql`SELECT * FROM room_stakeholders WHERE room_id = ${room.id} ORDER BY created_at`,
      sql`SELECT * FROM business_case WHERE room_id = ${room.id}`,
    ]);

    res.json({ room, proof, actionPlan, stakeholders, businessCase: businessCase[0] || null });
  } catch (err) {
    console.error('get room error:', err);
    res.status(500).json({ error: 'Failed to get room' });
  }
});

// PUT /api/rooms/:id — update room
app.put('/api/rooms/:id', requireAuth, async (req, res) => {
  const { title, status, dealValue, closeDate, accentColor } = req.body;
  try {
    const [room] = await sql`
      UPDATE deal_rooms SET
        title = COALESCE(${title || null}, title),
        status = COALESCE(${status || null}, status),
        deal_value = COALESCE(${dealValue || null}, deal_value),
        close_date = COALESCE(${closeDate || null}, close_date),
        accent_color = COALESCE(${accentColor || null}, accent_color),
        updated_at = NOW()
      WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}
      RETURNING *
    `;
    res.json(room);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update room' });
  }
});

// ── SOCIAL PROOF LIBRARY ──────────────────────────────────────────────────────

app.get('/api/social-proof', requireAuth, async (req, res) => {
  try {
    const proof = await sql`SELECT * FROM social_proof WHERE org_id = ${req.user.orgId} ORDER BY created_at DESC`;
    res.json(proof);
  } catch (err) {
    res.status(500).json({ error: 'Failed to list proof' });
  }
});

app.post('/api/social-proof', requireAuth, async (req, res) => {
  const { type, title, content, company, authorName, authorRole, metric } = req.body;
  if (!type || !title) return res.status(400).json({ error: 'type and title required' });
  try {
    const [proof] = await sql`
      INSERT INTO social_proof (org_id, type, title, content, company, author_name, author_role, metric)
      VALUES (${req.user.orgId}, ${type}, ${title}, ${content||null}, ${company||null}, ${authorName||null}, ${authorRole||null}, ${metric||null})
      RETURNING *
    `;
    res.status(201).json(proof);
  } catch (err) {
    res.status(500).json({ error: 'Failed to create proof' });
  }
});

// POST /api/rooms/:id/proof — add proof to a room
app.post('/api/rooms/:id/proof', requireAuth, async (req, res) => {
  const { proofId } = req.body;
  try {
    await sql`INSERT INTO room_proof (room_id, proof_id) VALUES (${req.params.id}, ${proofId}) ON CONFLICT DO NOTHING`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add proof' });
  }
});

app.delete('/api/rooms/:id/proof/:proofId', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM room_proof WHERE room_id = ${req.params.id} AND proof_id = ${req.params.proofId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove proof' });
  }
});

// ── ACTION PLAN ───────────────────────────────────────────────────────────────

app.post('/api/rooms/:id/action-plan', requireAuth, async (req, res) => {
  const { title, owner, dueDate } = req.body;
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    const [item] = await sql`
      INSERT INTO action_plan_items (room_id, title, owner, due_date)
      VALUES (${req.params.id}, ${title}, ${owner||'rep'}, ${dueDate||null})
      RETURNING *
    `;
    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add action item' });
  }
});

app.put('/api/rooms/:id/action-plan/:itemId', requireAuth, async (req, res) => {
  const { completed, title, dueDate, owner } = req.body;
  try {
    const [item] = await sql`
      UPDATE action_plan_items SET
        completed    = COALESCE(${completed ?? null}, completed),
        completed_at = CASE WHEN ${completed ?? null} = TRUE THEN NOW() ELSE completed_at END,
        title        = COALESCE(${title||null}, title),
        due_date     = COALESCE(${dueDate||null}, due_date),
        owner        = COALESCE(${owner||null}, owner)
      WHERE id = ${req.params.itemId} AND room_id = ${req.params.id}
      RETURNING *
    `;
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update action item' });
  }
});

// ── BUSINESS CASE ─────────────────────────────────────────────────────────────

app.put('/api/rooms/:id/business-case', requireAuth, async (req, res) => {
  const { teamSize, demosPerMonth, currentCloseRate, targetCloseRate, avgDealValue, timePerDemoHours, hourlyRate, notes } = req.body;
  try {
    const [bc] = await sql`
      INSERT INTO business_case (room_id, team_size, demos_per_month, current_close_rate, target_close_rate, avg_deal_value, time_per_demo_hours, hourly_rate, notes)
      VALUES (${req.params.id}, ${teamSize||null}, ${demosPerMonth||null}, ${currentCloseRate||null}, ${targetCloseRate||null}, ${avgDealValue||null}, ${timePerDemoHours||null}, ${hourlyRate||75}, ${notes||null})
      ON CONFLICT (room_id) DO UPDATE SET
        team_size = EXCLUDED.team_size, demos_per_month = EXCLUDED.demos_per_month,
        current_close_rate = EXCLUDED.current_close_rate, target_close_rate = EXCLUDED.target_close_rate,
        avg_deal_value = EXCLUDED.avg_deal_value, time_per_demo_hours = EXCLUDED.time_per_demo_hours,
        hourly_rate = EXCLUDED.hourly_rate, notes = EXCLUDED.notes, updated_at = NOW()
      RETURNING *
    `;
    res.json(bc);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save business case' });
  }
});

// ── STAKEHOLDERS ──────────────────────────────────────────────────────────────

app.post('/api/rooms/:id/stakeholders', requireAuth, async (req, res) => {
  const { name, email, role, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const [s] = await sql`
      INSERT INTO room_stakeholders (room_id, name, email, role, notes)
      VALUES (${req.params.id}, ${name}, ${email||null}, ${role||null}, ${notes||null})
      RETURNING *
    `;
    res.status(201).json(s);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add stakeholder' });
  }
});

app.put('/api/rooms/:id/stakeholders/:sid', requireAuth, async (req, res) => {
  const { status, notes } = req.body;
  try {
    const [s] = await sql`
      UPDATE room_stakeholders SET status = COALESCE(${status||null}, status), notes = COALESCE(${notes||null}, notes)
      WHERE id = ${req.params.sid} AND room_id = ${req.params.id} RETURNING *
    `;
    res.json(s);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update stakeholder' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEAL ROOMS — CHAMPION-FACING (public, token-based)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/room-share/:token — load room for champion
app.get('/api/room-share/:token', async (req, res) => {
  try {
    const [room] = await sql`SELECT * FROM deal_rooms WHERE share_token = ${req.params.token}`;
    if (!room) return res.status(404).json({ error: 'Room not found' });

    const [proof, actionPlan, stakeholders, businessCase] = await Promise.all([
      sql`SELECT rp.*, sp.* FROM room_proof rp JOIN social_proof sp ON sp.id = rp.proof_id WHERE rp.room_id = ${room.id} ORDER BY rp.sort_order`,
      sql`SELECT * FROM action_plan_items WHERE room_id = ${room.id} ORDER BY sort_order`,
      sql`SELECT * FROM room_stakeholders WHERE room_id = ${room.id} ORDER BY created_at`,
      sql`SELECT * FROM business_case WHERE room_id = ${room.id}`,
    ]);

    res.json({ room, proof, actionPlan, stakeholders, businessCase: businessCase[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load room' });
  }
});

// POST /api/room-share/:token/view — track section view
app.post('/api/room-share/:token/view', async (req, res) => {
  const { viewerEmail, viewerName, section } = req.body;
  try {
    const [room] = await sql`SELECT id FROM deal_rooms WHERE share_token = ${req.params.token}`;
    if (!room) return res.status(404).json({ error: 'Room not found' });
    await sql`INSERT INTO room_views (room_id, viewer_email, viewer_name, section) VALUES (${room.id}, ${viewerEmail||null}, ${viewerName||null}, ${section||null})`;
    if (viewerEmail) {
      await sql`UPDATE room_stakeholders SET last_seen_at = NOW(), status = CASE WHEN status = 'pending' THEN 'viewed' ELSE status END WHERE room_id = ${room.id} AND email = ${viewerEmail}`;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record view' });
  }
});

// PUT /api/room-share/:token/action-plan/:itemId — champion marks item complete
app.put('/api/room-share/:token/action-plan/:itemId', async (req, res) => {
  const { completed } = req.body;
  try {
    const [room] = await sql`SELECT id FROM deal_rooms WHERE share_token = ${req.params.token}`;
    if (!room) return res.status(404).json({ error: 'Room not found' });
    const [item] = await sql`
      UPDATE action_plan_items SET completed = ${completed}, completed_at = CASE WHEN ${completed} THEN NOW() ELSE NULL END
      WHERE id = ${req.params.itemId} AND room_id = ${room.id} RETURNING *
    `;
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update item' });
  }
});

// ── EMAIL HELPER: Deal Room invite ─────────────────────────────────────────────
function roomEmailHtml({ championName, prospectOrg, roomUrl }) {
  const first = championName?.split(' ')[0] || 'there';
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#06091A;font-family:-apple-system,sans-serif;color:#E8EDF8">
<div style="max-width:520px;margin:0 auto;padding:40px 20px">
  <div style="margin-bottom:28px"><span style="font-weight:800;font-size:18px;color:#2563EB">▶</span><span style="font-weight:800;font-size:18px;margin-left:7px">DemoFlow</span></div>
  <h2 style="font-size:22px;font-weight:800;margin:0 0 12px">Your deal room is ready, ${first} 🚀</h2>
  <p style="color:#9CA3AF;line-height:1.7;margin:0 0 24px">We've put together everything you need to get ${prospectOrg} across the finish line — social proof, ROI data, and a mutual action plan your team can follow.</p>
  <a href="${roomUrl}" style="display:inline-block;padding:14px 28px;background:#2563EB;color:#fff;text-decoration:none;border-radius:10px;font-weight:700;font-size:15px">Open Your Deal Room →</a>
  <p style="color:#6B7280;font-size:11px;margin-top:28px">This room is private to you. Share the link with colleagues when you're ready.</p>
</div></body></html>`;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SPA FALLBACK — serve index.html for all non-API routes
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/share/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'share', 'index.html'));
});

// ═══════════════════════════════════════════════════════════════════════════════
// DEMO REQUEST (embed widget — public endpoint)
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/demo-request', async (req, res) => {
  const { name, email, company, role, source } = req.body;
  if (!name || !email || !company) return res.status(400).json({ error: 'name, email, company required' });

  try {
    // Store lead
    await sql`
      INSERT INTO demo_requests (name, email, company, role, source)
      VALUES (${name}, ${email}, ${company}, ${role||''}, ${source||''})
      ON CONFLICT (email) DO UPDATE SET company=${company}, role=${role||''}, updated_at=NOW()
    `;

    // Notify owner via email
    await sendEmail({
      to: process.env.OWNER_EMAIL || 'matt@cclosed.com',
      subject: `New Demo Request: ${name} from ${company}`,
      html: `<div style="font-family:sans-serif;padding:24px;max-width:480px">
        <h2 style="margin:0 0 16px">New demo request 🎉</h2>
        <p><strong>Name:</strong> ${name}</p>
        <p><strong>Email:</strong> ${email}</p>
        <p><strong>Company:</strong> ${company}</p>
        <p><strong>Role:</strong> ${role||'—'}</p>
        <p><strong>Source:</strong> ${source||'—'}</p>
        <a href="${process.env.APP_URL||'https://demoflow.onrender.com'}" style="display:inline-block;margin-top:16px;background:#2563EB;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700">Open DemoFlow to send their demo →</a>
      </div>`
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('demo-request error:', err);
    res.status(500).json({ error: 'Failed to save request' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// VIDEO LIBRARY ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/videos — list org videos
app.get('/api/videos', requireAuth, async (req, res) => {
  try {
    const videos = await sql`
      SELECT * FROM videos WHERE org_id = ${req.user.orgId} ORDER BY created_at DESC
    `;
    res.json(videos);
  } catch (err) {
    console.error('list videos error:', err);
    res.status(500).json({ error: 'Failed to list videos' });
  }
});

// POST /api/videos/sign — get Cloudinary signed upload params (video or raw/pdf)
app.post('/api/videos/sign', requireAuth, async (req, res) => {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    return res.status(500).json({ error: 'Cloudinary not configured' });
  }

  const resourceType = req.body.resourceType || 'video'; // 'video' or 'raw'
  const timestamp = Math.round(Date.now() / 1000);
  const folder = `demoflow/${req.user.orgId}/${resourceType === 'raw' ? 'pdfs' : 'videos'}`;
  const paramsToSign = `folder=${folder}&timestamp=${timestamp}`;
  const signature = crypto.createHash('sha1')
    .update(paramsToSign + apiSecret)
    .digest('hex');

  res.json({ timestamp, signature, apiKey, cloudName, folder, resourceType });
});

// POST /api/videos — save video metadata after Cloudinary upload
app.post('/api/videos', requireAuth, async (req, res) => {
  const { title, cloudinaryId, url, thumbnailUrl, duration, size } = req.body;
  if (!title || !cloudinaryId || !url) return res.status(400).json({ error: 'title, cloudinaryId, url required' });

  try {
    const id = uuidv4();
    const [video] = await sql`
      INSERT INTO videos (id, org_id, user_id, title, cloudinary_id, url, thumbnail_url, duration, size)
      VALUES (${id}, ${req.user.orgId}, ${req.user.userId}, ${title}, ${cloudinaryId}, ${url}, ${thumbnailUrl || null}, ${duration || 0}, ${size || 0})
      RETURNING *
    `;
    res.json(video);
  } catch (err) {
    console.error('save video error:', err);
    res.status(500).json({ error: 'Failed to save video' });
  }
});

// DELETE /api/videos/:id
app.delete('/api/videos/:id', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM videos WHERE id = ${req.params.id} AND org_id = ${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete video' });
  }
});

// PATCH /api/videos/:id — rename/update
app.patch('/api/videos/:id', requireAuth, async (req, res) => {
  const { title } = req.body;
  try {
    const [video] = await sql`
      UPDATE videos SET title = ${title} WHERE id = ${req.params.id} AND org_id = ${req.user.orgId} RETURNING *
    `;
    res.json(video);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update video' });
  }
});

// ── TEAM PERFORMANCE ANALYTICS ───────────────────────────────────────────────
// GET /api/analytics/team — per-rep stats across all boards
app.get('/api/analytics/team', requireAuth, async (req, res) => {
  try {
    const orgId = req.user.orgId;

    // Get all boards for this org with creator info
    const boards = await sql`
      SELECT b.id, b.title, b.prospect_org, b.created_at, b.created_by,
             u.name as creator_name, u.email as creator_email
      FROM boards b
      LEFT JOIN users u ON u.id = b.created_by
      WHERE b.org_id = ${orgId}
    `;

    // Get view counts per board
    const viewCounts = await sql`
      SELECT ve.board_id, COUNT(*) as total_views,
             COUNT(DISTINCT ve.recipient_id) as unique_viewers,
             AVG(NULLIF(ve.pct_watched,0)) as avg_pct
      FROM video_events ve
      JOIN boards b ON b.id = ve.board_id
      WHERE b.org_id = ${orgId}
      GROUP BY ve.board_id
    `;
    const viewMap = {};
    viewCounts.forEach(v => { viewMap[v.board_id] = v; });

    // Aggregate by rep
    const repMap = {};
    boards.forEach(b => {
      const repId = b.created_by || 'unknown';
      if (!repMap[repId]) {
        repMap[repId] = {
          repId,
          name: b.creator_name || b.creator_email || 'Unknown',
          email: b.creator_email || '',
          boardsSent: 0,
          totalViews: 0,
          uniqueViewers: 0,
          totalAvgPct: 0,
          boardCount: 0,
          lastActivity: null,
        };
      }
      const r = repMap[repId];
      r.boardsSent++;
      const vc = viewMap[b.id];
      if (vc) {
        r.totalViews += parseInt(vc.total_views) || 0;
        r.uniqueViewers += parseInt(vc.unique_viewers) || 0;
        r.totalAvgPct += parseFloat(vc.avg_pct) || 0;
        r.boardCount++;
      }
      if (!r.lastActivity || b.created_at > r.lastActivity) r.lastActivity = b.created_at;
    });

    const reps = Object.values(repMap).map(r => ({
      ...r,
      avgEngagement: r.boardCount > 0 ? Math.round(r.totalAvgPct / r.boardCount) : 0,
    })).sort((a, b) => b.totalViews - a.totalViews);

    res.json({ reps, totalBoards: boards.length });
  } catch (err) {
    console.error('team analytics error:', err);
    res.status(500).json({ error: 'Failed to load team analytics' });
  }
});

// ── DEMO PERFORMANCE ANALYTICS ───────────────────────────────────────────────
// GET /api/analytics/demos — per-video stats across all boards
app.get('/api/analytics/demos', requireAuth, async (req, res) => {
  try {
    const orgId = req.user.orgId;

    const videos = await sql`SELECT * FROM videos WHERE org_id = ${orgId} ORDER BY created_at DESC`;

    const stats = await sql`
      SELECT ve.video_id,
             COUNT(*) as total_plays,
             COUNT(DISTINCT ve.recipient_id) as unique_viewers,
             AVG(NULLIF(ve.pct_watched,0)) as avg_pct,
             COUNT(CASE WHEN ve.event_type='complete' THEN 1 END) as completions,
             COUNT(DISTINCT ve.board_id) as boards_used
      FROM video_events ve
      JOIN boards b ON b.id = ve.board_id
      WHERE b.org_id = ${orgId}
      GROUP BY ve.video_id
    `;
    const statsMap = {};
    stats.forEach(s => { statsMap[s.video_id] = s; });

    const demoStats = videos.map(v => {
      const s = statsMap[v.id] || {};
      const totalPlays = parseInt(s.total_plays) || 0;
      const completions = parseInt(s.completions) || 0;
      return {
        videoId: v.id,
        title: v.title,
        duration: v.duration,
        totalPlays,
        uniqueViewers: parseInt(s.unique_viewers) || 0,
        avgPct: s.avg_pct ? Math.round(parseFloat(s.avg_pct)) : 0,
        completionRate: totalPlays > 0 ? Math.round((completions / totalPlays) * 100) : 0,
        boardsUsed: parseInt(s.boards_used) || 0,
      };
    }).filter(v => v.totalPlays > 0).sort((a, b) => b.totalPlays - a.totalPlays);

    res.json({ demoStats });
  } catch (err) {
    console.error('demo analytics error:', err);
    res.status(500).json({ error: 'Failed to load demo analytics' });
  }
});

// ── BUYER GROUP + ORGANIC STAKEHOLDERS ───────────────────────────────────────
// GET /api/analytics/buyer-group — all stakeholders per board with engagement
app.get('/api/analytics/buyer-group', requireAuth, async (req, res) => {
  try {
    const orgId = req.user.orgId;

    const boards = await sql`
      SELECT b.id, b.title, b.prospect_org, b.prospect_color, b.share_token, b.created_at
      FROM boards b WHERE b.org_id = ${orgId} ORDER BY b.created_at DESC
    `;

    const recipients = await sql`
      SELECT r.* FROM recipients r
      JOIN boards b ON b.id = r.board_id
      WHERE b.org_id = ${orgId}
    `;

    const events = await sql`
      SELECT ve.recipient_id, ve.board_id, ve.video_id,
             MAX(ve.pct_watched) as max_pct,
             COUNT(*) as event_count,
             MIN(ve.created_at) as first_seen
      FROM video_events ve
      JOIN boards b ON b.id = ve.board_id
      WHERE b.org_id = ${orgId}
      GROUP BY ve.recipient_id, ve.board_id, ve.video_id
    `;

    const eventsByBoard = {};
    events.forEach(e => {
      if (!eventsByBoard[e.board_id]) eventsByBoard[e.board_id] = [];
      eventsByBoard[e.board_id].push(e);
    });

    const recipientsByBoard = {};
    recipients.forEach(r => {
      if (!recipientsByBoard[r.board_id]) recipientsByBoard[r.board_id] = [];
      recipientsByBoard[r.board_id].push(r);
    });

    const buyerGroups = boards.map(board => {
      const boardRecipients = recipientsByBoard[board.id] || [];
      const boardEvents = eventsByBoard[board.id] || [];

      // Find organic viewers (viewed but not in recipients list)
      const knownRecipientIds = new Set(boardRecipients.map(r => r.id));
      const viewerIds = new Set(boardEvents.map(e => e.recipient_id).filter(Boolean));
      const organicIds = [...viewerIds].filter(id => !knownRecipientIds.has(id));

      const stakeholders = boardRecipients.map(r => {
        const rEvents = boardEvents.filter(e => e.recipient_id === r.id);
        const videosWatched = [...new Set(rEvents.map(e => e.video_id))].length;
        const avgPct = rEvents.length > 0
          ? Math.round(rEvents.reduce((s, e) => s + parseFloat(e.max_pct || 0), 0) / rEvents.length)
          : 0;
        const firstSeen = rEvents.length > 0
          ? rEvents.reduce((min, e) => (!min || e.first_seen < min) ? e.first_seen : min, null)
          : null;
        return {
          id: r.id,
          name: r.name,
          email: r.email,
          isOrganic: false,
          videosWatched,
          avgPct,
          engagementScore: Math.round((videosWatched * 20 + avgPct) / 2),
          firstSeen,
        };
      }).filter(s => s.videosWatched > 0);

      // Add organic stakeholders
      organicIds.forEach(id => {
        const oEvents = boardEvents.filter(e => e.recipient_id === id);
        const videosWatched = [...new Set(oEvents.map(e => e.video_id))].length;
        const avgPct = oEvents.length > 0
          ? Math.round(oEvents.reduce((s, e) => s + parseFloat(e.max_pct || 0), 0) / oEvents.length)
          : 0;
        stakeholders.push({
          id,
          name: 'Organic Viewer',
          email: '',
          isOrganic: true,
          videosWatched,
          avgPct,
          engagementScore: Math.round((videosWatched * 20 + avgPct) / 2),
          firstSeen: oEvents.length > 0
            ? oEvents.reduce((min, e) => (!min || e.first_seen < min) ? e.first_seen : min, null)
            : null,
        });
      });

      stakeholders.sort((a, b) => b.engagementScore - a.engagementScore);

      const totalEngagement = stakeholders.length > 0
        ? Math.round(stakeholders.reduce((s, x) => s + x.engagementScore, 0) / stakeholders.length)
        : 0;

      return {
        boardId: board.id,
        boardTitle: board.title,
        prospectOrg: board.prospect_org,
        prospectColor: board.prospect_color,
        shareToken: board.share_token,
        createdAt: board.created_at,
        stakeholders,
        totalStakeholders: stakeholders.length,
        organicCount: organicIds.length,
        groupEngagement: totalEngagement,
        discoveryRate: boardRecipients.length > 0
          ? Math.round((organicIds.length / boardRecipients.length) * 100)
          : 0,
      };
    }).filter(bg => bg.totalStakeholders > 0);

    const totalOrganic = buyerGroups.reduce((s, bg) => s + bg.organicCount, 0);
    const totalStakeholders = buyerGroups.reduce((s, bg) => s + bg.totalStakeholders, 0);
    const avgDiscoveryRate = buyerGroups.length > 0
      ? Math.round(buyerGroups.reduce((s, bg) => s + bg.discoveryRate, 0) / buyerGroups.length)
      : 0;

    res.json({ buyerGroups, summary: { totalOrganic, totalStakeholders, avgDiscoveryRate } });
  } catch (err) {
    console.error('buyer group error:', err);
    res.status(500).json({ error: 'Failed to load buyer groups' });
  }
});

app.get('/room/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'room', 'index.html'));
});

// ── TOURS ─────────────────────────────────────────────────────────────────────
// SQL migration needed in Neon:
// CREATE TABLE IF NOT EXISTS tours (
//   id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
//   org_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
//   title TEXT NOT NULL,
//   created_by UUID REFERENCES users(id),
//   created_at TIMESTAMPTZ DEFAULT NOW()
// );
// CREATE TABLE IF NOT EXISTS tour_steps (
//   id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
//   tour_id UUID REFERENCES tours(id) ON DELETE CASCADE,
//   sort_order INTEGER DEFAULT 0,
//   image_url TEXT NOT NULL,
//   title TEXT,
//   description TEXT,
//   hotspots JSONB DEFAULT '[]',
//   created_at TIMESTAMPTZ DEFAULT NOW()
// );
// ALTER TABLE boards ADD COLUMN IF NOT EXISTS tour_id UUID REFERENCES tours(id);

// GET /api/tours
app.get('/api/tours', requireAuth, async (req, res) => {
  try {
    const tours = await sql`
      SELECT t.*,
        (SELECT COUNT(*) FROM tour_steps WHERE tour_id=t.id)::int AS step_count
      FROM tours t
      WHERE t.org_id=${req.user.orgId}
      ORDER BY t.created_at DESC
    `;
    res.json(tours);
  } catch (err) {
    console.error('list tours error:', err);
    res.status(500).json({ error: 'Failed to list tours' });
  }
});

// POST /api/tours
app.post('/api/tours', requireAuth, async (req, res) => {
  const { title } = req.body;
  if (!title) return res.status(400).json({ error: 'title required' });
  try {
    const id = uuidv4();
    const [tour] = await sql`
      INSERT INTO tours(id, org_id, title, created_by)
      VALUES(${id}, ${req.user.orgId}, ${title}, ${req.user.id})
      RETURNING *
    `;
    res.json({ ...tour, step_count: 0 });
  } catch (err) {
    console.error('create tour error:', err);
    res.status(500).json({ error: 'Failed to create tour' });
  }
});

// GET /api/tours/:id
app.get('/api/tours/:id', requireAuth, async (req, res) => {
  try {
    const [tour] = await sql`SELECT * FROM tours WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    const steps = await sql`SELECT * FROM tour_steps WHERE tour_id=${req.params.id} ORDER BY sort_order`;
    res.json({ ...tour, steps });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get tour' });
  }
});

// PATCH /api/tours/:id
app.patch('/api/tours/:id', requireAuth, async (req, res) => {
  const { title } = req.body;
  try {
    const [tour] = await sql`UPDATE tours SET title=${title} WHERE id=${req.params.id} AND org_id=${req.user.orgId} RETURNING *`;
    res.json(tour);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update tour' });
  }
});

// DELETE /api/tours/:id
app.delete('/api/tours/:id', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM tours WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete tour' });
  }
});

// POST /api/tours/:id/steps
app.post('/api/tours/:id/steps', requireAuth, async (req, res) => {
  const { imageUrl, title, description, hotspots } = req.body;
  if (!imageUrl) return res.status(400).json({ error: 'imageUrl required' });
  try {
    const [tour] = await sql`SELECT id FROM tours WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    const [maxRow] = await sql`SELECT COALESCE(MAX(sort_order),0) AS mx FROM tour_steps WHERE tour_id=${req.params.id}`;
    const sort = (maxRow?.mx || 0) + 1;
    const id = uuidv4();
    const [step] = await sql`
      INSERT INTO tour_steps(id, tour_id, sort_order, image_url, title, description, hotspots)
      VALUES(${id}, ${req.params.id}, ${sort}, ${imageUrl}, ${title||null}, ${description||null}, ${JSON.stringify(hotspots||[])})
      RETURNING *
    `;
    res.json(step);
  } catch (err) {
    console.error('add step error:', err);
    res.status(500).json({ error: 'Failed to add step' });
  }
});

// PATCH /api/tours/:tourId/steps/:stepId
app.patch('/api/tours/:tourId/steps/:stepId', requireAuth, async (req, res) => {
  const { title, description, hotspots, sort_order } = req.body;
  try {
    const [tour] = await sql`SELECT id FROM tours WHERE id=${req.params.tourId} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    const updates = [];
    if (title !== undefined) updates.push(`title='${title.replace(/'/g,"''")}'`);
    if (description !== undefined) updates.push(`description='${description.replace(/'/g,"''")}'`);
    if (hotspots !== undefined) updates.push(`hotspots='${JSON.stringify(hotspots).replace(/'/g,"''")}'`);
    if (sort_order !== undefined) updates.push(`sort_order=${parseInt(sort_order)}`);
    if (!updates.length) return res.json({ ok: true });
    const [step] = await sql`UPDATE tour_steps SET ${sql.unsafe(updates.join(','))} WHERE id=${req.params.stepId} AND tour_id=${req.params.tourId} RETURNING *`;
    res.json(step);
  } catch (err) {
    console.error('update step error:', err);
    res.status(500).json({ error: 'Failed to update step' });
  }
});

// DELETE /api/tours/:tourId/steps/:stepId
app.delete('/api/tours/:tourId/steps/:stepId', requireAuth, async (req, res) => {
  try {
    const [tour] = await sql`SELECT id FROM tours WHERE id=${req.params.tourId} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    await sql`DELETE FROM tour_steps WHERE id=${req.params.stepId} AND tour_id=${req.params.tourId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete step' });
  }
});

// GET /api/share/:token/tours — public endpoint for share page
app.get('/api/share/:token/tours', async (req, res) => {
  try {
    const [board] = await sql`SELECT * FROM boards WHERE share_token=${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    if (!board.tour_id) return res.json([]);
    const [tour] = await sql`SELECT * FROM tours WHERE id=${board.tour_id}`;
    if (!tour) return res.json([]);
    const steps = await sql`SELECT * FROM tour_steps WHERE tour_id=${tour.id} ORDER BY sort_order`;
    res.json([{ ...tour, steps }]);
  } catch (err) {
    console.error('public tours error:', err);
    res.status(500).json({ error: 'Failed to load tours' });
  }
});

// POST /api/share/:token/tour-lead — capture lead at tour end
app.post('/api/share/:token/tour-lead', async (req, res) => {
  try {
    const [board] = await sql`SELECT * FROM boards WHERE share_token=${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    const { name, email, company, tourId, sessionId } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });
    // Upsert as a recipient
    const existing = await sql`SELECT id FROM recipients WHERE board_id=${board.id} AND email=${email}`;
    if (!existing.length) {
      const id = uuidv4();
      await sql`INSERT INTO recipients(id,board_id,name,email,company) VALUES(${id},${board.id},${name||null},${email},${company||null})`;
    }
    // Log event
    await sql`INSERT INTO events(id,board_id,session_id,event_type,payload) VALUES(${uuidv4()},${board.id},${sessionId||null},'tour_lead_capture',${JSON.stringify({name,email,company,tourId})})`;
    res.json({ ok: true });
  } catch (err) {
    console.error('tour lead capture error:', err);
    res.status(500).json({ error: 'Failed to capture lead' });
  }
});

// POST /api/share/:token/tour-event — track tour interactions
app.post('/api/share/:token/tour-event', async (req, res) => {
  try {
    const [board] = await sql`SELECT * FROM boards WHERE share_token=${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Not found' });
    const { eventType, stepIndex, tourId, sessionId, recipientId } = req.body;
    await sql`
      INSERT INTO events(id, board_id, recipient_id, session_id, event_type, payload)
      VALUES(${uuidv4()}, ${board.id}, ${recipientId||null}, ${sessionId||null}, ${eventType}, ${JSON.stringify({stepIndex,tourId})})
    `;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to log tour event' });
  }
});

// PATCH /api/boards/:id/tour — attach/detach tour from board
app.patch('/api/boards/:id/tour', requireAuth, async (req, res) => {
  const { tourId } = req.body;
  try {
    await sql`UPDATE boards SET tour_id=${tourId||null} WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update board tour' });
  }
});

// POST /api/tours/:tourId/steps/:stepId/ai-describe — AI generate title+desc from image URL
app.post('/api/tours/:tourId/steps/:stepId/ai-describe', requireAuth, async (req, res) => {
  try {
    const [tour] = await sql`SELECT id FROM tours WHERE id=${req.params.tourId} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    const [step] = await sql`SELECT * FROM tour_steps WHERE id=${req.params.stepId} AND tour_id=${req.params.tourId}`;
    if (!step) return res.status(404).json({ error: 'Step not found' });
    const [tourRow] = await sql`SELECT title FROM tours WHERE id=${req.params.tourId}`;
    const system = `You are helping write concise, benefit-oriented labels for interactive product demo tours. Given a screenshot from a B2B SaaS product demo, generate:
1. A short step title (5-8 words, action-oriented, e.g. "Build your first automation in seconds")
2. A 1-2 sentence prospect-facing description that highlights the value or capability shown

The tour is titled: "${tourRow?.title || 'Product Demo'}".
Reply in JSON: {"title":"...","description":"..."}`;
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'AI not configured' });
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5', max_tokens: 200,
        system,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'url', url: step.image_url } },
          { type: 'text', text: 'Generate a title and description for this demo step.' }
        ]}]
      })
    });
    const data = await response.json();
    const text = data.content?.[0]?.text || '{}';
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { const m=text.match(/"title"\s*:\s*"([^"]+)"/); if(m)parsed.title=m[1]; const m2=text.match(/"description"\s*:\s*"([^"]+)"/); if(m2)parsed.description=m2[1]; }
    // Save back to step
    if (parsed.title || parsed.description) {
      await sql`UPDATE tour_steps SET title=${parsed.title||step.title}, description=${parsed.description||step.description} WHERE id=${step.id}`;
    }
    res.json({ title: parsed.title || '', description: parsed.description || '' });
  } catch (err) {
    console.error('ai-describe error:', err);
    res.status(500).json({ error: 'AI generation failed' });
  }
});

// ── DEMO HUB ──────────────────────────────────────────────────────────────────
// SQL migration needed:
// CREATE TABLE IF NOT EXISTS demo_hubs (
//   id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
//   org_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
//   slug TEXT UNIQUE NOT NULL,
//   title TEXT NOT NULL,
//   description TEXT,
//   logo_url TEXT,
//   accent_color TEXT DEFAULT '#6C63FF',
//   created_at TIMESTAMPTZ DEFAULT NOW()
// );
// CREATE TABLE IF NOT EXISTS hub_items (
//   id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
//   hub_id UUID REFERENCES demo_hubs(id) ON DELETE CASCADE,
//   tour_id UUID REFERENCES tours(id) ON DELETE CASCADE,
//   sort_order INTEGER DEFAULT 0,
//   label TEXT,
//   created_at TIMESTAMPTZ DEFAULT NOW()
// );

// GET /api/hub — list org hubs
app.get('/api/hub', requireAuth, async (req, res) => {
  try {
    const hubs = await sql`SELECT h.*, (SELECT COUNT(*) FROM hub_items WHERE hub_id=h.id)::int AS item_count FROM demo_hubs h WHERE org_id=${req.user.orgId} ORDER BY created_at DESC`;
    res.json(hubs);
  } catch (err) { res.status(500).json({ error: 'Failed to list hubs' }); }
});

// POST /api/hub
app.post('/api/hub', requireAuth, async (req, res) => {
  const { title, description, slug, logoUrl, accentColor } = req.body;
  if (!title || !slug) return res.status(400).json({ error: 'title and slug required' });
  const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60);
  try {
    const id = uuidv4();
    const [hub] = await sql`INSERT INTO demo_hubs(id,org_id,slug,title,description,logo_url,accent_color) VALUES(${id},${req.user.orgId},${cleanSlug},${title},${description||null},${logoUrl||null},${accentColor||'#6C63FF'}) RETURNING *`;
    res.json({ ...hub, item_count: 0 });
  } catch (err) {
    console.error('create hub error:', err);
    res.status(err.message?.includes('unique')||err.code==='23505' ? 409 : 500).json({ error: err.message?.includes('unique')||err.code==='23505' ? 'That URL is already taken' : 'Failed to create hub' });
  }
});

// GET /api/hub/:id
app.get('/api/hub/:id', requireAuth, async (req, res) => {
  try {
    const [hub] = await sql`SELECT * FROM demo_hubs WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    if (!hub) return res.status(404).json({ error: 'Not found' });
    const items = await sql`
      SELECT hi.*, t.title AS tour_title, (SELECT COUNT(*) FROM tour_steps WHERE tour_id=t.id)::int AS step_count
      FROM hub_items hi JOIN tours t ON t.id=hi.tour_id
      WHERE hi.hub_id=${hub.id} ORDER BY hi.sort_order
    `;
    res.json({ ...hub, items });
  } catch (err) { res.status(500).json({ error: 'Failed to get hub' }); }
});

// PATCH /api/hub/:id
app.patch('/api/hub/:id', requireAuth, async (req, res) => {
  const { title, description, logoUrl, accentColor } = req.body;
  try {
    const [hub] = await sql`UPDATE demo_hubs SET title=${title},description=${description||null},logo_url=${logoUrl||null},accent_color=${accentColor||'#6C63FF'} WHERE id=${req.params.id} AND org_id=${req.user.orgId} RETURNING *`;
    res.json(hub);
  } catch (err) { res.status(500).json({ error: 'Failed to update hub' }); }
});

// DELETE /api/hub/:id
app.delete('/api/hub/:id', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM demo_hubs WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete hub' }); }
});

// POST /api/hub/:id/items — add tour to hub
app.post('/api/hub/:id/items', requireAuth, async (req, res) => {
  const { tourId, label } = req.body;
  if (!tourId) return res.status(400).json({ error: 'tourId required' });
  try {
    const [hub] = await sql`SELECT id FROM demo_hubs WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    if (!hub) return res.status(404).json({ error: 'Not found' });
    const [mx] = await sql`SELECT COALESCE(MAX(sort_order),0) AS mx FROM hub_items WHERE hub_id=${req.params.id}`;
    const id = uuidv4();
    const [item] = await sql`INSERT INTO hub_items(id,hub_id,tour_id,sort_order,label) VALUES(${id},${req.params.id},${tourId},${(mx?.mx||0)+1},${label||null}) RETURNING *`;
    res.json(item);
  } catch (err) { res.status(500).json({ error: 'Failed to add item' }); }
});

// DELETE /api/hub/:hubId/items/:itemId
app.delete('/api/hub/:hubId/items/:itemId', requireAuth, async (req, res) => {
  try {
    await sql`DELETE FROM hub_items WHERE id=${req.params.itemId} AND hub_id=${req.params.hubId}`;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to remove item' }); }
});

// GET /api/public/hub/:slug — public endpoint
app.get('/api/public/hub/:slug', async (req, res) => {
  try {
    const [hub] = await sql`SELECT * FROM demo_hubs WHERE slug=${req.params.slug}`;
    if (!hub) return res.status(404).json({ error: 'Hub not found' });
    const items = await sql`
      SELECT hi.*, t.title AS tour_title, (SELECT COUNT(*) FROM tour_steps WHERE tour_id=t.id)::int AS step_count,
        (SELECT image_url FROM tour_steps WHERE tour_id=t.id ORDER BY sort_order LIMIT 1) AS preview_image
      FROM hub_items hi JOIN tours t ON t.id=hi.tour_id
      WHERE hi.hub_id=${hub.id} ORDER BY hi.sort_order
    `;
    res.json({ ...hub, items });
  } catch (err) { res.status(500).json({ error: 'Failed to load hub' }); }
});

// GET /api/tours/:id/embed-data — PUBLIC endpoint for iFrame embed viewer
app.get('/api/tours/:id/embed-data', async (req, res) => {
  try {
    const [tour] = await sql`SELECT id, title FROM tours WHERE id=${req.params.id}`;
    if (!tour) return res.status(404).json({ error: 'Tour not found' });
    const steps = await sql`SELECT id, sort_order, image_url, title, description, hotspots FROM tour_steps WHERE tour_id=${req.params.id} ORDER BY sort_order`;
    res.json({ ...tour, steps });
  } catch (err) { res.status(500).json({ error: 'Failed to load tour' }); }
});

// GET /api/tours/:id/embed — get embed snippet
app.get('/api/tours/:id/embed', requireAuth, async (req, res) => {
  try {
    const [tour] = await sql`SELECT * FROM tours WHERE id=${req.params.id} AND org_id=${req.user.orgId}`;
    if (!tour) return res.status(404).json({ error: 'Not found' });
    const appUrl = process.env.APP_URL || 'https://demoflow.onrender.com';
    const embedUrl = `${appUrl}/embed/tour/${req.params.id}`;
    const snippet = `<iframe src="${embedUrl}" width="100%" height="600" frameborder="0" allowfullscreen style="border-radius:12px;border:1px solid #1C1C2E;"></iframe>`;
    res.json({ embedUrl, snippet });
  } catch (err) { res.status(500).json({ error: 'Failed to get embed code' }); }
});

// POST /api/tours/sign-image — Cloudinary sign for tour screenshot upload
app.post('/api/tours/sign-image', requireAuth, async (req, res) => {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    return res.status(500).json({ error: 'Cloudinary not configured' });
  }
  const timestamp = Math.round(Date.now() / 1000);
  const folder = `demoflow/${req.user.orgId}/tours`;
  const paramsToSign = `folder=${folder}&timestamp=${timestamp}`;
  const signature = crypto.createHash('sha1').update(paramsToSign + apiSecret).digest('hex');
  res.json({ timestamp, signature, apiKey, cloudName, folder });
});

app.get('*', (req, res) => {
  // Redirect unauthenticated to login
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`DemoFlow running on port ${PORT}`);
  console.log(`APP_URL: ${process.env.APP_URL || 'http://localhost:' + PORT}`);
});

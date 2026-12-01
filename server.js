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
    const [board] = await sql`
      INSERT INTO boards (id, org_id, created_by, title, demo_package, prospect_org, prospect_color, resources, intro_video_url)
      VALUES (${boardId}, ${req.user.orgId}, ${req.user.userId}, ${title}, ${demoPackage || ''}, ${prospectOrg}, ${prospectColor || '#6C63FF'}, ${resourcesJson}::jsonb, ${introVideoUrl || null})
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

// ═══════════════════════════════════════════════════════════════════════════════
// PUBLIC SHARE ROUTES (no auth — prospect-facing)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/share/:token — load board by share token
app.get('/api/share/:token', async (req, res) => {
  try {
    const [board] = await sql`
      SELECT b.id, b.title, b.prospect_org, b.prospect_color, b.share_token,
             b.resources, b.intro_video_url,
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
    res.json({ ...board, videos, resources: board.resources || [], intro_video_url: board.intro_video_url || null });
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
  const { recipientId, videoId, eventType, pctWatched } = req.body;

  try {
    const [board] = await sql`SELECT id FROM boards WHERE share_token = ${req.params.token}`;
    if (!board) return res.status(404).json({ error: 'Board not found' });

    await sql`
      INSERT INTO video_events (board_id, recipient_id, video_id, event_type, pct_watched)
      VALUES (${board.id}, ${recipientId || null}, ${videoId}, ${eventType}, ${pctWatched || 0})
    `;
    // Update board last_activity
    await sql`UPDATE boards SET last_activity_at = NOW() WHERE id = ${board.id}`;
    // Update recipient last_seen
    if (recipientId) {
      await sql`UPDATE recipients SET last_seen_at = NOW() WHERE id = ${recipientId}`;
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
// AI PROXY
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/ai/chat', async (req, res) => {
  const { message, context } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });

  try {
    const systemPrompt = `You are a helpful product demo assistant for DemoFlow.
You are helping ${context?.recipientName || 'a prospect'}${context?.recipientRole ? ` (${context.recipientRole})` : ''} at ${context?.prospectOrg || 'their company'}.
Their main interests: ${context?.interests?.join(', ') || 'general evaluation'}.

Help them understand features, calculate ROI, and answer integration/security/compliance questions.
Be concise and friendly. Under 150 words unless detail is truly needed.
Never invent specific pricing or specs — say their sales rep will follow up.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY || '', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-20240307',
        max_tokens: 300,
        system: systemPrompt,
        messages: [{ role: 'user', content: message }],
      }),
    });

    if (!response.ok) throw new Error(`Anthropic ${response.status}`);
    const data = await response.json();
    res.json({ reply: data.content?.[0]?.text || 'Let me check on that.' });
  } catch (err) {
    console.error('AI proxy error:', err);
    res.json({ reply: 'Sorry, I had a connection issue. Please try again.' });
  }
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

app.get('/room/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'room', 'index.html'));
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

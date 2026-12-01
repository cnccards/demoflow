# DemoFlow — Setup Guide
## Stack: GitHub + Neon + Render

Get from zero to live in ~60 minutes.

---

## Project structure

```
demoflow/
├── server.js           ← Express API (auth, boards, analytics, AI, Stripe, email)
├── package.json        ← Dependencies
├── schema.sql          ← Neon DB schema (run once)
├── public/
│   ├── index.html      ← Main dashboard (React, talks to /api/*)
│   ├── login.html      ← Sign up / sign in
│   └── share/
│       └── index.html  ← Public buyer board (no login required)
└── SETUP.md            ← This file
```

---

## Step 1: Neon (PostgreSQL Database)

1. Go to [neon.tech](https://neon.tech) → Sign up → Create project
2. Name it `demoflow`, choose region close to your users
3. In the **SQL Editor**, paste the entire contents of `schema.sql` and run it
4. Go to **Dashboard** → copy the **Connection string** (starts with `postgres://...`)
   - This is your `DATABASE_URL`

That's it — Neon handles backups, scaling, and branching automatically.

---

## Step 2: Resend (Email — 3,000 free/month)

1. Go to [resend.com](https://resend.com) → Sign up
2. Add & verify your domain (follow DNS instructions), **or** use the test `onresend.dev` domain to start
3. API Keys → Create API Key → copy it → this is `RESEND_API_KEY`
4. Note the FROM email you'll use: e.g. `demos@yourdomain.com` → this is `FROM_EMAIL`

---

## Step 3: Stripe (Payments)

**3a. Create products**

Go to [dashboard.stripe.com](https://dashboard.stripe.com) → Products → Add product

**Starter — $49/mo:**
- Name: DemoFlow Starter
- Price: $49.00 / month recurring
- Metadata: `plan` = `starter`

**Pro — $149/mo:**
- Name: DemoFlow Pro
- Price: $149.00 / month recurring
- Metadata: `plan` = `pro`

**3b. Create Checkout Payment Links** (for each product)
- Product → "..." → Create payment link
- Under "Advanced" → Client reference ID: enable **"Pass client reference ID"** (this is how the webhook knows which org to activate)
- Copy the link URL for each plan

You won't need these links in `server.js` — they go directly to Stripe. After checkout completes, Stripe fires the webhook which activates the org.

**3c. Webhook** (configure AFTER you have your Render URL in Step 5)

---

## Step 4: GitHub

1. Create a new GitHub repo (private is fine)
2. Push all files:
```bash
git init
git add .
git commit -m "Initial DemoFlow SaaS"
git remote add origin https://github.com/YOUR_USERNAME/demoflow.git
git push -u origin main
```

---

## Step 5: Render (Hosting)

1. Go to [render.com](https://render.com) → New → **Web Service**
2. Connect your GitHub repo
3. Settings:
   - **Environment:** Node
   - **Build command:** `npm install`
   - **Start command:** `node server.js`
   - **Plan:** Free (note: free tier sleeps after 15 min idle; upgrade to Starter $7/mo for always-on)

4. **Environment Variables** — add these in Render → Environment:

| Key | Value |
|-----|-------|
| `DATABASE_URL` | Your Neon connection string |
| `JWT_SECRET` | Run `openssl rand -hex 32` and paste the output |
| `ANTHROPIC_API_KEY` | `sk-ant-...` from console.anthropic.com |
| `STRIPE_SECRET_KEY` | `sk_test_...` or `sk_live_...` from Stripe |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` (get in next step) |
| `RESEND_API_KEY` | `re_...` from Resend |
| `FROM_EMAIL` | `demos@yourdomain.com` |
| `APP_URL` | `https://your-app-name.onrender.com` |

5. Click **Deploy** — Render will install dependencies and start the server
6. Note your Render URL: `https://your-app-name.onrender.com`

---

## Step 6: Stripe Webhook (back to Stripe)

Now that you have your Render URL:

1. Stripe → Developers → Webhooks → Add endpoint
2. **Endpoint URL:** `https://your-app-name.onrender.com/api/stripe/webhook`
3. **Listen to events:**
   - `checkout.session.completed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.payment_failed`
4. Click Add endpoint → copy **Signing secret** (`whsec_...`)
5. Go back to Render → Environment → update `STRIPE_WEBHOOK_SECRET` with this value → Redeploy

---

## Step 7: Point your Stripe payment links to include org_id

When a user signs up for a trial and wants to upgrade, they'll click a Stripe payment link. The webhook uses `client_reference_id` to know which org to activate.

In your app, the upgrade flow should open:
```
https://buy.stripe.com/YOUR_LINK?client_reference_id=ORG_ID
```

You can build a simple upgrade button that hits the Render URL:
```
/login.html?upgrade=1
```

Or use Stripe's customer portal (simpler for subscription management):
- Stripe → Settings → Billing → Customer portal → Activate → copy the link

---

## Step 8: Test the full flow

1. Go to `https://your-app.onrender.com/login.html`
2. Click "Start free trial" → fill in your info → sign up
3. You should land on the dashboard
4. Click "+ New DemoBoard" → fill in a prospect → click "Send DemoBoard"
5. Check your email (or the recipient email you used) for the demo invitation
6. Click the link in the email → goes to `/share/TOKEN`
7. Fill in the identity gate → pick interests → watch the simulated videos
8. Go back to your dashboard → click ⊞ on the board → see the analytics

---

## Custom domain (optional)

1. Render → your service → Settings → Custom Domains → Add custom domain
2. Add a DNS CNAME record pointing to your Render URL
3. Update `APP_URL` environment variable to your custom domain
4. Update the Stripe webhook URL to your custom domain too

---

## Going to production (live payments)

1. Switch Stripe from test mode to live mode (toggle in Stripe dashboard)
2. Create new API keys and products in live mode
3. Create new webhook endpoint in live mode
4. Update Render env vars: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
5. Resend: verify your real sending domain if you haven't

---

## Scaling notes

- **Neon free tier:** 0.5 GB storage, 1 GB data transfer/month — plenty to start
- **Render free tier:** Sleeps after 15 min inactivity (cold start ~30s). Upgrade to Starter ($7/mo) for always-on
- **Resend free:** 3,000 emails/month → paid plans from $20/mo
- **Anthropic (Claude Haiku):** Very cheap — ~$0.00025 per 1K input tokens

---

## Troubleshooting

**"Cannot connect to database"** → Check `DATABASE_URL` in Render env vars. Neon connection strings include `?sslmode=require` — make sure it's there.

**Emails not sending** → Check `RESEND_API_KEY` and `FROM_EMAIL`. In Render logs: look for "Resend error" lines.

**Stripe webhook 400 error** → `STRIPE_WEBHOOK_SECRET` doesn't match. Regenerate from Stripe → update Render env.

**Share link returns 404** → Make sure Express is serving the `/share/:token` route correctly. Check Render logs.

**Render logs:** Render dashboard → your service → Logs (real-time streaming)

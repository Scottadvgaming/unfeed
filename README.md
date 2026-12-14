# Unfeed

Unfeed is a video-sharing platform with a plain chronological feed — no For
You page, no recommendation algorithm, no personalized ranking, no
autoplay-next, no infinite scroll. Newest first, that's it.

Features: sign-up / log-in, video uploads (up to 5 GB per video, chunked),
custom thumbnails, profiles (photo, banner, bio, accent color), comments
with channel moderators and bans, subscriptions with a subscriptions-only
feed, playlists (any user can playlist any video; public or private),
notifications, a Social tab (friend requests + direct messages, friends
only), reports with an admin dashboard, a public DMCA takedown /
counter-notice form (`#/dmca`, no account needed; requests land in the
admin panel at `#/admin/dmca`), and a $5/month Supporter tier with
monthly upload caps (3 GB/month free, 10 GB/month for Supporters).

This repo is the standalone, self-hostable version. One Node.js service
serves the API and the frontend; data lives in PostgreSQL; videos live in
Cloudflare R2 (S3-compatible object storage).

## What it costs to run live

| Piece | Cost |
| --- | --- |
| Render web service (Starter, always-on) | $7/month |
| Render Postgres (Basic-256mb, 0.1 CPU / 256 MB, 1 GB storage included; extra storage $0.30/GB/month) | $6/month |
| Cloudflare R2 storage | $0.015/GB/month after the first 10 GB free; **$0 for people watching videos** (egress is free) |
| Domain (e.g. `unfeed.tv`) | ~$30–40/year (`.tv`), ~$30–35/year (`.io`) |

**About $13/month + storage at launch.** 100 GB of videos stored is
about $1.35/month; 1 TB is about $15/month. Views cost nothing extra
because R2 doesn't charge for downloads. (R2's rate rises to $0.0185/GB for
new accounts from Jan 1, 2027 — check the Cloudflare pricing page when you
sign up.) The Postgres database itself holds only metadata (users, videos,
comments…), so it should stay inside its included 1 GB for a long time;
extra Postgres storage is $0.30/GB/month.

Supporter note: the $5/month Supporter tier is **disabled by default** in
this build (`SUPPORTER_ENABLED=false`) — nobody can activate it, everyone
is on the free 3 GB/month cap, and no Supporter badge is shown. It stays
off until real Stripe billing is wired. To re-enable: set
`SUPPORTER_ENABLED=true` in the environment (Render dashboard → Environment
for the web service, or `.env` locally) and redeploy — but only do that
once Stripe is actually connected; until then activation would still be
simulated and charge nobody. See "What still needs doing" below.

## Run it locally

Requirements: Node.js 22 or newer.

```bash
npm install
npm start
```

Then open http://localhost:3000 and create an account. **The first account
created is the admin** (it can open the Reports dashboard).

By default (no `DATABASE_URL` set) local development uses a SQLite file at
`./data/unfeed.db` and stores videos on local disk under `./data/media`.
That fallback is for local development only — it never runs in production.

To run locally against PostgreSQL instead, start a local Postgres and set:

```bash
DATABASE_URL=postgres://unfeed:unfeed_dev@localhost:5432/unfeed_dev npm start
```

Environment variables (see `.env.example` for the full list):

| Variable | What it does |
| --- | --- |
| `PORT` | Port to listen on (default 3000; Render sets it automatically) |
| `NODE_ENV` | `development` or `production` (production refuses to start without `DATABASE_URL`) |
| `DATABASE_URL` | PostgreSQL connection string |
| `STORAGE_DRIVER` | `local` or `r2` (default: `r2` if all `R2_*` vars are set, else `local`) |
| `STORAGE_LOCAL_DIR` | Local-disk media directory (default `./data/media`) |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | R2 API token credentials |
| `R2_BUCKET_NAME` | R2 bucket name |
| `R2_PUBLIC_URL` | Public base URL for playback, e.g. `https://pub-<id>.r2.dev` or `https://media.unfeed.tv` |

## Deploy it live (Render + R2 + a domain)

You need three accounts (all free to create; you only pay when things run):
a GitHub account, a Render account, and a Cloudflare account. Plus a domain
from any registrar (e.g. Porkbun or Namecheap) if you want a custom address.

### 1. Put the code on GitHub

```bash
git init
git add .
git commit -m "Unfeed"
git branch -M main
git remote add origin https://github.com/<your-username>/unfeed.git
git push -u origin main
```

### 2. Create the Cloudflare R2 bucket

1. In the Cloudflare dashboard, go to **R2** → **Create bucket**. Name it
   something like `unfeed-videos`. Leave the defaults.
2. Open the bucket → **Settings** → **Public access**: note the public
   `r2.dev` URL shown there (it looks like `https://pub-<id>.r2.dev`).
   That is your `R2_PUBLIC_URL` for now. (A custom domain like
   `media.unfeed.tv` can replace it later — see step 5.)
3. Still in R2, go to **Manage R2 API Tokens** → **Create API token**.
   Give it **Object Read & Write** permission, scoped to your bucket.
   Save the **Access Key ID**, **Secret Access Key**, and your **Account ID**
   (shown on the R2 overview page). These go into Render as secrets.
4. You do **not** need to configure CORS: browsers never talk to R2
   directly. Uploads go through the Unfeed server, and playback uses plain
   `<video>` tags pointed at the public URL.

### 3. Create the Render services

1. In Render, go to **New +** → **Blueprint** and point it at your GitHub
   repo. Render reads `render.yaml` and creates the web service (`unfeed`)
   and the Postgres database (`unfeed-db`).
2. When it asks for the secrets marked `sync: false`, fill them in:
   `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
   `R2_BUCKET_NAME`, `R2_PUBLIC_URL`.
3. Deploy. The first deploy takes a few minutes. `DATABASE_URL` is wired
   automatically from the database.
4. Open the service URL Render gives you (e.g.
   `https://unfeed-xxxx.onrender.com`) and create your account — **the
   first account is the admin**.

If the blueprint complains about plan names, create the services manually
instead: a **Web Service** (Node, build `npm install`, start `npm start`,
health check path `/api/health`, plan Starter $7/mo) and a **PostgreSQL**
database (plan Basic-256mb $6/mo — the cheapest paid Postgres tier; do not
use the `starter` plan name for the database, that name only applies to
web services), then set the same environment variables by
hand. `DATABASE_URL` is provided by Render on the database page.

### 4. Point a custom domain at it (optional)

1. Buy a domain (`unfeed.tv` and `unfeed.io` were available at last check).
2. In Render, open the web service → **Settings** → **Custom Domains** →
   add your domain. Render shows the DNS record to create.
3. At your registrar, add the record Render asks for (usually a `CNAME`
   pointing at your `onrender.com` address). DNS can take up to a day, but
   usually works within minutes.
4. Render issues the HTTPS certificate automatically.

Optional, for a cleaner video URL: in Cloudflare, add a custom domain to
the R2 bucket (R2 → your bucket → **Settings** → **Custom Domains**, e.g.
`media.unfeed.tv`), then set `R2_PUBLIC_URL` to
`https://media.unfeed.tv` in Render and redeploy. The `r2.dev` URL works
fine if you skip this.

### 5. After launch

- The first account you create is the admin: it sees **Reports** in the
  account menu and can review/resolve/dismiss reports and delete reported
  content.
- Supporter is disabled by default (`SUPPORTER_ENABLED=false`). To re-enable
  it once Stripe is wired, set `SUPPORTER_ENABLED=true` in the web service's
  environment variables on Render and redeploy — see "What still needs doing"
  below. Do not turn it on before Stripe is connected: activation is still
  simulated and charges nobody until then.
- Render's local disk is ephemeral: never use `STORAGE_DRIVER=local` in
  production — videos would vanish on redeploy. R2 is the durable store.
- Backups: Render Postgres Starter includes daily backups. R2 has no
  automatic backup — if you ever want one, copy the bucket to another
  bucket occasionally (the Cloudflare dashboard can do this).

## How the pieces fit

```
public/            Vanilla-JS single-page app (no build step)
server.js          Express entrypoint: API + static frontend + /media
src/db.js          Postgres pool (pg); SQLite fallback for local dev only
src/auth.js        bcrypt passwords, session tokens (30-day, httpOnly cookie)
src/storage.js     R2 (S3 API) or local-disk object storage
src/upload.js      Chunked-upload temp files + streaming assembly
src/routes/        One file per feature (auth, users, videos, uploads,
                   comments, subscriptions, notifications, social,
                   reports, supporter)
docs/API.md        The full API + schema contract this code implements
```

Key rules the code follows: salted password hashes only; session tokens
stored as SHA-256 hashes; every cap, quota, friend-only-message rule, and
moderation permission is enforced on the server; all queries are
parameterized; deleting a video never refunds that month's upload usage;
each account counts as at most one view per video.

## What still needs doing (not in this repo)

- **Real payments (Stripe):** Supporter activation is disabled by default
  (`SUPPORTER_ENABLED=false`) and, even when enabled, simulated — it charges
  nobody. To charge $5/month for real you need a Stripe account, a Stripe
  product/price, and a checkout webhook that flips `is_supporter` on — the
  schema already has the fields (`is_supporter`, `supporter_until`,
  `supporter_cancelled`). Only set `SUPPORTER_ENABLED=true` once that
  webhook is in place.
- **Accounts/credentials:** your own GitHub, Render, Cloudflare, and
  domain-registrar accounts (nothing here creates them or spends money).
- **Email (optional):** there is no password-reset email yet. If you want
  one later, add an email provider and a reset-token flow.

## Troubleshooting

- `Failed to start Unfeed: DATABASE_URL ...` in production → set
  `DATABASE_URL` (Render wires it automatically from the blueprint; if you
  created services manually, copy it from the database page).
- `STORAGE_DRIVER=r2 requires ...` → one of the `R2_*` variables is missing
  in Render's environment settings.
- Uploads fail with `monthly_cap_exceeded` → the account hit its monthly
  cap (3 GB free / 10 GB Supporter). It resets on the 1st of next month.
- Videos don't play after deploying → check `R2_PUBLIC_URL` is the bucket's
  public URL and the bucket allows public access.
- The site loads but log-in doesn't stick → the session cookie is
  `SameSite=Lax` and Secure in production; make sure you're visiting over
  HTTPS (Render provides it automatically).

# Transcribe — Audio Transcription Web App

Self-hosted on your DigitalOcean droplet. Uploads (incl. multi-GB files) survive connection drops via TUS resumable uploads. Audio plays back synced to the transcript — click any word, audio jumps there.

## Stack

- **Frontend**: single-page HTML/JS (vanilla, no build step)
- **Backend**: Supabase (Storage, Postgres, Auth, Realtime)
- **Transcription**: Deepgram Nova-3
- **Worker**: Node.js on your droplet, polls Supabase, processes jobs
- **Web server**: nginx + Let's Encrypt (free auto-SSL via sslip.io)

## Features

- Resumable uploads (handles 1–2 GB files cleanly even with flaky WiFi)
- Folders to organize transcripts
- Search across all transcripts (filename, content, tags, notes)
- In-document search with prev/next navigation + highlighting
- Synced audio playback — click word → audio plays from there, karaoke highlight
- Tags, notes, custom titles
- .txt / .srt / .json downloads
- Auto-deletes audio 48h after transcription (transcripts kept forever)
- Smart chunking — files over 200 MB get split with ffmpeg, processed in parallel

---

## Setup

### 1. Run the SQL schema (once)

Open Supabase Dashboard → **SQL Editor** → **New Query** → paste contents of `supabase/schema.sql` → **Run**.

### 2. Push this repo to GitHub

```bash
cd transcribe-deploy
git init
git add .
git commit -m "initial"
git branch -M main
git remote add origin git@github.com:YOU/transcribe-deploy.git
git push -u origin main
```

The `.gitignore` makes sure your secrets (`worker/.env` and `frontend/config.js`) never get committed.

### 3. On your droplet — clone, configure, deploy

SSH into your DigitalOcean droplet:
```bash
ssh root@178.128.158.148
```

Clone the repo:
```bash
cd /root
git clone https://github.com/YOU/transcribe-deploy.git
cd transcribe-deploy
```

(Or if private: use `git clone git@github.com:YOU/transcribe-deploy.git` after setting up an SSH deploy key.)

Create the secret files on the server (these are NOT in the repo):

```bash
# Worker secrets
cp worker/.env.example worker/.env
nano worker/.env
```

Fill in:
```env
SUPABASE_URL=https://YOUR_PROJECT.supabase.co
SUPABASE_SERVICE_ROLE_KEY=sb_secret_...
DEEPGRAM_API_KEY=...
STORAGE_BUCKET=transcribe
```

```bash
# Frontend config
cp frontend/config.example.js frontend/config.js
nano frontend/config.js
```

Fill in:
```js
window.SUPABASE_URL      = "https://YOUR_PROJECT.supabase.co";
window.SUPABASE_ANON_KEY = "sb_publishable_...";
window.STORAGE_BUCKET    = "transcribe";
```

Then run the deploy:
```bash
bash scripts/deploy.sh
```

Takes 3–5 minutes. When it finishes you'll see:
```
DEPLOYMENT COMPLETE
Open in your browser: https://178-128-158-148.sslip.io:8443
```

### 4. Sign up & start using

Open the URL → sign up with any email/password. Drop an audio file. Watch it process.

> If your Supabase requires email confirmation, either click the email link or disable it in **Supabase → Authentication → Providers → Email** (toggle off "Confirm email").

---

## Updating Code Later

After making changes locally and pushing to GitHub:

```bash
ssh root@178.128.158.148
cd /root/transcribe-deploy
git pull
sudo bash scripts/update.sh
```

If you change `package.json` it auto-runs `npm install`. If you only changed frontend or worker JS, it just copies and restarts services.

To rotate keys: edit `worker/.env` or `frontend/config.js` directly on the server, then:
```bash
sudo bash scripts/update.sh --env
```

---

## File Layout

```
transcribe-deploy/
├── README.md
├── .gitignore                  ← keeps secrets out of git
├── supabase/
│   └── schema.sql              ← run once in Supabase SQL Editor
├── frontend/
│   ├── index.html              ← the web app
│   └── config.example.js       ← template (real config.js is gitignored)
├── worker/
│   ├── worker.js               ← main pipeline
│   ├── audio-utils.js          ← ffmpeg helpers
│   ├── transcribe.js           ← Deepgram client
│   ├── package.json
│   └── .env.example            ← template (real .env is gitignored)
├── nginx/
│   ├── transcribe.conf         ← final HTTPS config (port 8443)
│   └── transcribe-bootstrap.conf
└── scripts/
    ├── deploy.sh               ← initial install
    ├── update.sh               ← redeploy after code changes
    └── transcribe-worker.service
```

---

## Architecture

```
Browser  ────TUS chunks (6MB)────▶  Supabase Storage
   │                                       │
   │ Sign in, list jobs, view              │
   ▼                                       │
Supabase Postgres + Realtime               │
   ▲                                       │
   │ Poll every 5s                         │
   │                                       ▼
Worker (your droplet)  ───────▶  Deepgram API
                                       │
                                       ▼
                                  Transcript
                                       │
                                       ▼
                                Supabase Postgres → Browser via Realtime
```

The droplet **never sees the upload bytes**. The browser uploads directly to Supabase Storage in 6 MB chunks. The worker only fetches small audio chunks via signed URL when transcribing. So even a $6/mo droplet handles this easily.

---

## How Big Files Survive Connection Drops

A 2 GB upload takes 15–60 minutes on most connections. During that time, all of these can break a naive upload:
- Browser tab loses focus → throttled
- Phone screen turns off
- WiFi flickers for 1 second
- ISP times out idle connections after 5 min
- nginx/Cloudflare default timeout is 100s

**Solution**: TUS protocol. The file is sliced into 6 MB chunks. Each chunk is its own HTTPS request that takes 5–30 seconds. If one fails, only that chunk retries — already-uploaded chunks are saved server-side.

Net result: drop your WiFi mid-upload, switch from cellular to WiFi, close your laptop and reopen — the upload continues from where it left off.

---

## Configuration Knobs

In `worker/.env`:

| Variable | Default | What |
|---|---|---|
| `JOB_CONCURRENCY` | 2 | Different jobs processed in parallel |
| `CHUNK_CONCURRENCY` | 4 | Chunks of one job sent to Deepgram in parallel |
| `CHUNK_SECONDS` | 600 | Length of each chunk (10 min) |
| `SINGLE_SHOT_LIMIT_MB` | 200 | Files smaller than this skip ffmpeg chunking |
| `DELETE_AUDIO_AFTER_HOURS` | 48 | Auto-cleanup window for audio files |
| `POLL_INTERVAL_MS` | 5000 | How often worker checks for new jobs |

Edit, then `sudo systemctl restart transcribe-worker`.

---

## Operating

| What | Command |
|---|---|
| Worker logs (live) | `journalctl -u transcribe-worker -f` |
| Worker status | `systemctl status transcribe-worker` |
| Restart worker | `sudo systemctl restart transcribe-worker` |
| Nginx logs | `journalctl -u nginx -f` |
| Reload nginx | `sudo systemctl reload nginx` |
| Cert renewal status | `systemctl status certbot.timer` |

---

## Cost

- **DigitalOcean droplet**: $6/mo (1 GB RAM is plenty — droplet doesn't process audio)
- **Supabase Pro**: $25/mo (100 GB storage + 250 GB egress)
- **Deepgram**: $200 free credit ≈ 770 hours, then ~$0.26/hour

For 1000 hours of audio: **$31–91/mo total**.

---

## Troubleshooting

**`certbot failed`** — Port 80 must be open from the internet. Test from another machine:
```bash
curl -I http://178-128-158-148.sslip.io
```
If no response, check DigitalOcean's cloud firewall (separate from `ufw`).

**`Storage policy denied` on upload** — Re-run `supabase/schema.sql`. Idempotent.

**Worker says `ffmpeg not found`** — `apt install -y ffmpeg && systemctl restart transcribe-worker`

**Upload starts but worker never picks up the job** — Check `journalctl -u transcribe-worker -n 50` for auth errors. Most likely `SUPABASE_SERVICE_ROLE_KEY` is wrong in `.env`.

**Need to rotate keys** — Edit `worker/.env` and `frontend/config.js` on the server (or push new templates and re-create them), then `sudo bash scripts/update.sh --env`.

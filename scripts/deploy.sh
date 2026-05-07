#!/usr/bin/env bash
# ============================================================================
# DEPLOY.SH — Complete one-shot deployment for Transcribe
# Run on a fresh Ubuntu 22.04 / 24.04 DigitalOcean droplet as root.
#
# Usage:
#   1. Upload this whole transcribe-deploy/ folder to the droplet:
#        scp -r transcribe-deploy/ root@178.128.158.148:/root/
#   2. SSH in:
#        ssh root@178.128.158.148
#   3. Run:
#        cd /root/transcribe-deploy && bash scripts/deploy.sh
#
# What it does:
#   1. Installs Node 20, ffmpeg, nginx, certbot
#   2. Creates 'transcribe' user and /opt/transcribe layout
#   3. Copies frontend → /var/www/transcribe
#   4. Copies worker  → /opt/transcribe/worker
#   5. Runs `npm install` in worker
#   6. Sets up nginx (HTTP first, then upgrades to HTTPS)
#   7. Gets free Let's Encrypt SSL cert via sslip.io domain
#   8. Installs worker as systemd service
#   9. Verifies everything is running
# ============================================================================

set -euo pipefail

# Colors
G='\033[0;32m'; Y='\033[1;33m'; R='\033[0;31m'; B='\033[0;34m'; N='\033[0m'
say()  { echo -e "${B}▸${N} $*"; }
ok()   { echo -e "${G}✓${N} $*"; }
warn() { echo -e "${Y}⚠${N} $*"; }
die()  { echo -e "${R}✗${N} $*" >&2; exit 1; }

# Check root
if [[ $EUID -ne 0 ]]; then
    die "Run as root: sudo bash scripts/deploy.sh"
fi

# Configuration
DOMAIN="178-128-158-148.sslip.io"
LE_EMAIL="admin@${DOMAIN}"   # Let's Encrypt registration email; can be anything

# Resolve absolute path of this deploy folder
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &> /dev/null && pwd)"
DEPLOY_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

[[ -d "$DEPLOY_DIR/frontend" ]] || die "Cannot find $DEPLOY_DIR/frontend — run from inside the transcribe-deploy folder"
[[ -d "$DEPLOY_DIR/worker"   ]] || die "Cannot find $DEPLOY_DIR/worker"

# --- Check that secret files exist (they're gitignored) -------
if [[ ! -f "$DEPLOY_DIR/worker/.env" ]]; then
    cat >&2 <<EOF
${R}✗${N} Missing: $DEPLOY_DIR/worker/.env

The .env file holds your Supabase + Deepgram secrets and is gitignored.
Create it now:

  cd $DEPLOY_DIR/worker
  cp .env.example .env
  nano .env       # paste your real keys

Then re-run this script.
EOF
    exit 1
fi

if [[ ! -f "$DEPLOY_DIR/frontend/config.js" ]]; then
    cat >&2 <<EOF
${R}✗${N} Missing: $DEPLOY_DIR/frontend/config.js

The frontend config holds your Supabase URL + publishable key.
Create it now:

  cd $DEPLOY_DIR/frontend
  cp config.example.js config.js
  nano config.js       # paste your real values

Then re-run this script.
EOF
    exit 1
fi

echo
echo "════════════════════════════════════════════════════════════════"
echo "  TRANSCRIBE DEPLOYMENT"
echo "  Domain:  https://${DOMAIN}:8443"
echo "  Source:  ${DEPLOY_DIR}"
echo "════════════════════════════════════════════════════════════════"
echo

# ----------------------------------------------------------------------------
# 1. SYSTEM PACKAGES
# ----------------------------------------------------------------------------
say "Updating apt and installing system packages..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
    curl ca-certificates gnupg \
    ffmpeg \
    nginx \
    certbot python3-certbot-nginx \
    ufw

# Node.js 20 via NodeSource
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
    say "Installing Node.js 20..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
    apt-get install -y -qq nodejs
fi
ok "Node $(node -v), npm $(npm -v), ffmpeg $(ffmpeg -version | head -1 | awk '{print $3}')"

# ----------------------------------------------------------------------------
# 2. FIREWALL — open 80 (HTTP redirect + ACME), 8443 (HTTPS), 22 (SSH)
# ----------------------------------------------------------------------------
say "Configuring firewall..."
ufw --force reset >/dev/null
ufw default deny incoming  >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp   >/dev/null  # SSH
ufw allow 80/tcp   >/dev/null  # HTTP (cert renewal + redirect)
ufw allow 8443/tcp >/dev/null  # HTTPS (transcribe app)
ufw --force enable >/dev/null
ok "Firewall: 22, 80, 8443 open"

# ----------------------------------------------------------------------------
# 3. CREATE USER + DIRECTORIES
# ----------------------------------------------------------------------------
say "Creating 'transcribe' user and directory layout..."
if ! id -u transcribe &>/dev/null; then
    useradd --system --create-home --shell /bin/bash transcribe
fi

mkdir -p /opt/transcribe/worker
mkdir -p /var/www/transcribe
mkdir -p /var/www/certbot   # for ACME challenges

# ----------------------------------------------------------------------------
# 4. COPY FRONTEND
# ----------------------------------------------------------------------------
say "Installing frontend → /var/www/transcribe..."
cp -f "$DEPLOY_DIR/frontend/index.html" /var/www/transcribe/
cp -f "$DEPLOY_DIR/frontend/config.js"  /var/www/transcribe/
chown -R www-data:www-data /var/www/transcribe
chmod -R a+r /var/www/transcribe
ok "Frontend installed"

# ----------------------------------------------------------------------------
# 5. COPY WORKER + INSTALL DEPS
# ----------------------------------------------------------------------------
say "Installing worker → /opt/transcribe/worker..."
cp -f "$DEPLOY_DIR/worker/worker.js"     /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/audio-utils.js" /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/transcribe.js" /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/package.json"  /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/.env"          /opt/transcribe/worker/

chown -R transcribe:transcribe /opt/transcribe
chmod 600 /opt/transcribe/worker/.env

say "Running npm install (this takes ~30s)..."
cd /opt/transcribe/worker
sudo -u transcribe npm install --silent --omit=dev 2>&1 | tail -5
cd "$DEPLOY_DIR"
ok "Worker dependencies installed"

# Quick sanity check that worker.js loads without runtime errors
say "Smoke-testing worker boot..."
if ! sudo -u transcribe bash -c 'cd /opt/transcribe/worker && timeout 3 node worker.js' 2>&1 | head -10 | grep -qE "starting|ffmpeg"; then
    warn "Worker did not produce expected boot output — check logs after install"
else
    ok "Worker boots OK"
fi

# ----------------------------------------------------------------------------
# 6. NGINX — start with bootstrap (no SSL) for certbot
# ----------------------------------------------------------------------------
say "Setting up nginx (bootstrap config for cert challenge)..."

# Disable default site
rm -f /etc/nginx/sites-enabled/default

# Install bootstrap config first — needed because certbot validates via HTTP
cp -f "$DEPLOY_DIR/nginx/transcribe-bootstrap.conf" /etc/nginx/sites-available/transcribe.conf
ln -sf /etc/nginx/sites-available/transcribe.conf /etc/nginx/sites-enabled/transcribe.conf

nginx -t >/dev/null 2>&1 || die "Nginx bootstrap config failed validation"
systemctl restart nginx
systemctl enable nginx
ok "Nginx running (HTTP bootstrap mode)"

# ----------------------------------------------------------------------------
# 7. SSL CERT via Let's Encrypt + sslip.io
# ----------------------------------------------------------------------------
say "Requesting SSL cert from Let's Encrypt for ${DOMAIN}..."

if [[ -f /etc/letsencrypt/live/${DOMAIN}/fullchain.pem ]]; then
    ok "SSL cert already exists, skipping issuance"
else
    certbot certonly \
        --webroot -w /var/www/certbot \
        --non-interactive --agree-tos \
        --email "${LE_EMAIL}" \
        -d "${DOMAIN}" \
        --no-eff-email \
        || die "Certbot failed. Check that port 80 is reachable from the internet (try curl -I http://${DOMAIN})"
    ok "SSL cert issued"
fi

# ----------------------------------------------------------------------------
# 8. NGINX FINAL — switch to full HTTPS config
# ----------------------------------------------------------------------------
say "Switching nginx to full HTTPS config (port 8443)..."
cp -f "$DEPLOY_DIR/nginx/transcribe.conf" /etc/nginx/sites-available/transcribe.conf
nginx -t >/dev/null 2>&1 || die "Final nginx config failed validation"
systemctl reload nginx
ok "Nginx serving HTTPS on port 8443"

# Auto-renewal cron (certbot's default systemd timer handles this)
systemctl enable --now certbot.timer >/dev/null 2>&1 || true

# ----------------------------------------------------------------------------
# 9. WORKER SYSTEMD SERVICE
# ----------------------------------------------------------------------------
say "Installing worker as systemd service..."
cp -f "$DEPLOY_DIR/scripts/transcribe-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable transcribe-worker >/dev/null
systemctl restart transcribe-worker
sleep 2
if systemctl is-active --quiet transcribe-worker; then
    ok "Worker service running"
else
    warn "Worker service didn't start cleanly. Check: journalctl -u transcribe-worker -n 50"
fi

# ----------------------------------------------------------------------------
# 10. SUMMARY
# ----------------------------------------------------------------------------
echo
echo "════════════════════════════════════════════════════════════════"
echo -e "  ${G}DEPLOYMENT COMPLETE${N}"
echo "════════════════════════════════════════════════════════════════"
echo
echo "  Open in your browser:"
echo -e "  ${G}https://${DOMAIN}:8443${N}"
echo
echo "  Useful commands:"
echo "    Worker logs:    journalctl -u transcribe-worker -f"
echo "    Worker status:  systemctl status transcribe-worker"
echo "    Restart worker: systemctl restart transcribe-worker"
echo "    Nginx logs:     journalctl -u nginx -f"
echo "    Reload nginx:   systemctl reload nginx"
echo
echo "  IMPORTANT: Before first use, run the SQL schema in your"
echo "  Supabase dashboard:"
echo "    Dashboard → SQL Editor → New Query → paste contents of"
echo "    supabase/schema.sql → Run"
echo
echo "════════════════════════════════════════════════════════════════"

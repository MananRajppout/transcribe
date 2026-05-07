#!/usr/bin/env bash
# ============================================================================
# UPDATE.SH — Push code changes to a deployed Transcribe install
# Run on the droplet after pulling new code into the deploy folder.
# ============================================================================

set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "Run as root: sudo bash scripts/update.sh"; exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &> /dev/null && pwd)"
DEPLOY_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "▸ Updating frontend..."
cp -f "$DEPLOY_DIR/frontend/index.html" /var/www/transcribe/
cp -f "$DEPLOY_DIR/frontend/config.js"  /var/www/transcribe/
chown -R www-data:www-data /var/www/transcribe

echo "▸ Updating worker..."
cp -f "$DEPLOY_DIR/worker/worker.js"      /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/audio-utils.js" /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/transcribe.js"  /opt/transcribe/worker/
cp -f "$DEPLOY_DIR/worker/package.json"   /opt/transcribe/worker/

# .env only updated if explicitly requested
if [[ "${1:-}" == "--env" ]]; then
    echo "▸ Updating .env (--env passed)..."
    cp -f "$DEPLOY_DIR/worker/.env" /opt/transcribe/worker/
    chmod 600 /opt/transcribe/worker/.env
fi

chown -R transcribe:transcribe /opt/transcribe

# Re-run npm install only if package.json changed
if ! diff -q "$DEPLOY_DIR/worker/package.json" /opt/transcribe/worker/package.json.installed >/dev/null 2>&1; then
    echo "▸ package.json changed, running npm install..."
    cd /opt/transcribe/worker
    sudo -u transcribe npm install --silent --omit=dev 2>&1 | tail -3
    cp -f /opt/transcribe/worker/package.json /opt/transcribe/worker/package.json.installed
    cd "$DEPLOY_DIR"
fi

echo "▸ Restarting services..."
systemctl restart transcribe-worker
systemctl reload nginx

sleep 2
if systemctl is-active --quiet transcribe-worker; then
    echo "✓ Update complete. Worker running."
else
    echo "⚠ Worker not running. Check: journalctl -u transcribe-worker -n 50"
    exit 1
fi

#!/usr/bin/env bash
set -euo pipefail

require_var() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "missing required environment variable: $name" >&2
    exit 1
  fi
}

require_var STAGING_SSH_HOST
require_var STAGING_SSH_USER
require_var STAGING_APP_DIR
require_var STAGING_SERVICE_NAME

STAGING_SSH_PORT="${STAGING_SSH_PORT:-22}"
SSH_KEY_PATH="${SSH_KEY_PATH:-$HOME/.ssh/staging_deploy_key}"
STAGING_SSH_KNOWN_HOSTS="${STAGING_SSH_KNOWN_HOSTS:-}"
RELEASE_NAME="${RELEASE_NAME:-staging-release.tgz}"
TMP_ARCHIVE="/tmp/$RELEASE_NAME"

mkdir -p "$(dirname "$SSH_KEY_PATH")"
chmod 700 "$(dirname "$SSH_KEY_PATH")"

if [[ -n "${STAGING_SSH_PRIVATE_KEY:-}" ]]; then
  printf '%s\n' "$STAGING_SSH_PRIVATE_KEY" > "$SSH_KEY_PATH"
  chmod 600 "$SSH_KEY_PATH"
fi

SSH_OPTS=(
  -p "$STAGING_SSH_PORT"
  -i "$SSH_KEY_PATH"
  -o IdentitiesOnly=yes
)

if [[ -n "$STAGING_SSH_KNOWN_HOSTS" ]]; then
  KNOWN_HOSTS_FILE="$(mktemp)"
  printf '%s\n' "$STAGING_SSH_KNOWN_HOSTS" > "$KNOWN_HOSTS_FILE"
  chmod 600 "$KNOWN_HOSTS_FILE"
  SSH_OPTS+=(-o UserKnownHostsFile="$KNOWN_HOSTS_FILE" -o StrictHostKeyChecking=yes)
else
  SSH_OPTS+=(-o StrictHostKeyChecking=no)
fi

cleanup() {
  rm -f "$TMP_ARCHIVE"
  if [[ -n "${KNOWN_HOSTS_FILE:-}" ]]; then
    rm -f "$KNOWN_HOSTS_FILE"
  fi
}
trap cleanup EXIT

git archive --format=tar.gz --output="$TMP_ARCHIVE" HEAD

REMOTE_TARGET="${STAGING_SSH_USER}@${STAGING_SSH_HOST}"
scp "${SSH_OPTS[@]}" "$TMP_ARCHIVE" "$REMOTE_TARGET:/tmp/$RELEASE_NAME"

ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" /bin/bash <<EOF
set -euo pipefail

APP_DIR="$STAGING_APP_DIR"
SERVICE_NAME="$STAGING_SERVICE_NAME"
RELEASE_ARCHIVE="/tmp/$RELEASE_NAME"

mkdir -p "\$APP_DIR"
mkdir -p "\$APP_DIR/.deploy-tmp"
tar -xzf "\$RELEASE_ARCHIVE" -C "\$APP_DIR/.deploy-tmp"

find "\$APP_DIR" -mindepth 1 -maxdepth 1 \
  ! -name '.env' \
  ! -name 'inboxes.db' \
  ! -name 'node_modules' \
  ! -name '.deploy-tmp' \
  -exec rm -rf {} +

cp -a "\$APP_DIR/.deploy-tmp/." "\$APP_DIR/"
rm -rf "\$APP_DIR/.deploy-tmp" "\$RELEASE_ARCHIVE"

cd "\$APP_DIR"
npm ci --omit=dev
systemctl restart "\$SERVICE_NAME"
systemctl status "\$SERVICE_NAME" --no-pager
EOF

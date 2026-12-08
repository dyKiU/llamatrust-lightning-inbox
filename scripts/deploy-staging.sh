#!/usr/bin/env bash
set -euo pipefail
umask 077

require_var() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "missing required environment variable: $name" >&2
    exit 1
  fi
}

require_var DEPLOY_SSH_HOST
require_var DEPLOY_SSH_USER
require_var DEPLOY_APP_DIR
require_var DEPLOY_SERVICE_NAME
require_var DEPLOY_SSH_KNOWN_HOSTS

DEPLOY_SSH_PORT="${DEPLOY_SSH_PORT:-22}"
SSH_KEY_PATH="${SSH_KEY_PATH:-$HOME/.ssh/staging_deploy_key}"
DEPLOY_SSH_KNOWN_HOSTS="${DEPLOY_SSH_KNOWN_HOSTS:-}"
RELEASE_NAME="${RELEASE_NAME:-staging-release.tgz}"
# Node binary the service runs with; native modules (better-sqlite3) must be built for it.
DEPLOY_NODE_BIN="${DEPLOY_NODE_BIN:-node}"
# These values are interpolated into the remote shell; reject shell metacharacters.
[[ "$DEPLOY_SSH_PORT" =~ ^[0-9]+$ ]] && (( DEPLOY_SSH_PORT > 0 && DEPLOY_SSH_PORT < 65536 )) || { echo 'invalid deploy port' >&2; exit 1; }
[[ "$DEPLOY_SSH_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || { echo 'invalid deploy host' >&2; exit 1; }
[[ "$DEPLOY_SSH_USER" =~ ^[A-Za-z0-9_-]+$ ]] || { echo 'invalid deploy user' >&2; exit 1; }
[[ "$DEPLOY_APP_DIR" =~ ^/[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+$ && "$DEPLOY_APP_DIR" != *..* ]] || { echo 'invalid deploy directory' >&2; exit 1; }
[[ "$DEPLOY_SERVICE_NAME" =~ ^[A-Za-z0-9_.@-]+$ ]] || { echo 'invalid service name' >&2; exit 1; }
[[ "$DEPLOY_NODE_BIN" =~ ^(node|/[A-Za-z0-9_./-]+)$ && "$DEPLOY_NODE_BIN" != *..* ]] || { echo 'invalid node binary' >&2; exit 1; }
[[ "$RELEASE_NAME" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo 'invalid release name' >&2; exit 1; }
ARCHIVE_DIR="$(mktemp -d)"
TMP_ARCHIVE="$ARCHIVE_DIR/$RELEASE_NAME"

mkdir -p "$(dirname "$SSH_KEY_PATH")"
chmod 700 "$(dirname "$SSH_KEY_PATH")"

if [[ -n "${DEPLOY_SSH_PRIVATE_KEY:-}" ]]; then
  printf '%s\n' "$DEPLOY_SSH_PRIVATE_KEY" > "$SSH_KEY_PATH"
  chmod 600 "$SSH_KEY_PATH"
fi

SSH_OPTS=(
  -o "Port=$DEPLOY_SSH_PORT"
  -i "$SSH_KEY_PATH"
  -o IdentitiesOnly=yes
)

if [[ -n "$DEPLOY_SSH_KNOWN_HOSTS" ]]; then
  KNOWN_HOSTS_FILE="$(mktemp)"
  printf '%s\n' "$DEPLOY_SSH_KNOWN_HOSTS" > "$KNOWN_HOSTS_FILE"
  chmod 600 "$KNOWN_HOSTS_FILE"
  SSH_OPTS+=(-o UserKnownHostsFile="$KNOWN_HOSTS_FILE" -o StrictHostKeyChecking=yes)
fi

cleanup() {
  rm -f "$TMP_ARCHIVE"
  rmdir "$ARCHIVE_DIR"
  if [[ -n "${KNOWN_HOSTS_FILE:-}" ]]; then
    rm -f "$KNOWN_HOSTS_FILE"
  fi
}
trap cleanup EXIT

git archive --format=tar.gz --output="$TMP_ARCHIVE" HEAD

REMOTE_TARGET="${DEPLOY_SSH_USER}@${DEPLOY_SSH_HOST}"
scp "${SSH_OPTS[@]}" "$TMP_ARCHIVE" "$REMOTE_TARGET:/tmp/$RELEASE_NAME"

ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" /bin/bash <<EOF
set -euo pipefail

APP_DIR="$DEPLOY_APP_DIR"
SERVICE_NAME="$DEPLOY_SERVICE_NAME"
RELEASE_ARCHIVE="/tmp/$RELEASE_NAME"
NODE_BIN="\$(command -v "$DEPLOY_NODE_BIN")"
NPM_CLI="\$(readlink -f "\$(command -v npm)")"

mkdir -p "\$APP_DIR"
mkdir -p "\$APP_DIR/.deploy-tmp"
tar -xzf "\$RELEASE_ARCHIVE" -C "\$APP_DIR/.deploy-tmp"

systemctl stop "\$SERVICE_NAME"

find "\$APP_DIR" -mindepth 1 -maxdepth 1 \
  ! -name '.env*' \
  ! -name '*.db*' \
  ! -name '*.sqlite*' \
  ! -name 'node_modules' \
  ! -name '.deploy-tmp' \
  -exec rm -rf {} +

cp -a "\$APP_DIR/.deploy-tmp/." "\$APP_DIR/"
rm -rf "\$APP_DIR/.deploy-tmp" "\$RELEASE_ARCHIVE"

cd "\$APP_DIR"
# Run npm under the service's Node so native addons match its ABI.
NODE_SHIM="\$(mktemp -d)"
ln -s "\$NODE_BIN" "\$NODE_SHIM/node"
PATH="\$NODE_SHIM:\$PATH" "\$NODE_BIN" "\$NPM_CLI" ci --omit=dev
rm -rf "\$NODE_SHIM"
systemctl restart "\$SERVICE_NAME"
systemctl status "\$SERVICE_NAME" --no-pager
EOF

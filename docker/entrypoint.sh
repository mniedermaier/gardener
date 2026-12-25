#!/bin/sh
# Starts nginx and the backend. The container starts as root only for what needs
# it: nginx binds port 80 (its workers run as the user "nginx"), the data volume
# is handed to the app user, and secret files the app user cannot read are
# copied for it into memory. The backend then runs as APP_USER (uid 1000).
set -eu

APP_USER=node
APP_DIR=/app
DATA_ROOT=/app/data
SECRETS_DIR=/dev/shm/gardener-secrets
DB_PATH=${DB_PATH:-$DATA_ROOT/gardener.db}

log() { echo "gardener: $*"; }
fail() { echo "gardener: $*" >&2; exit 64; }

if [ "$(id -u)" != "0" ]; then
  fail "the container must start as root (no --user / user:). It runs the backend as $APP_USER (uid 1000) by itself and needs root only to bind port 80 and to hand over the data volume."
fi

# --- Data volume ----------------------------------------------------------------------------
# Volumes written by images before the backend dropped root belong to root. Hand the
# data directory and the database files to the app user. Only a real directory or a
# regular file with one link: never a symlink (chown would follow it, e.g. to
# /etc/shadow) and never a hard link to a file elsewhere.
own() {
  path=$1
  if [ -L "$path" ]; then log "not handing over $path: it is a symlink"; return 0; fi
  [ -e "$path" ] || return 0
  if [ -f "$path" ]; then
    if [ "$(stat -c %h "$path")" != "1" ]; then log "not handing over $path: it has more than one hard link"; return 0; fi
  elif [ ! -d "$path" ]; then
    log "not handing over $path: not a regular file or directory"; return 0
  fi
  [ "$(stat -c %U "$path")" = "$APP_USER" ] && return 0
  log "handing $path to $APP_USER (was $(stat -c %U:%G "$path"))"
  chown -h "$APP_USER:$APP_USER" "$path"
}

# A directory the entrypoint may hand over: DATA_ROOT or below, or a volume mounted
# elsewhere for the database (a mount point outside the system directories).
allowed_dir() {
  case "$1" in
    "$DATA_ROOT"|"$DATA_ROOT"/*) return 0 ;;
    /|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/etc|/etc/*|/run|/run/*|/usr|/usr/*|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/var|/var/*|/root|/root/*|/tmp|/tmp/*|/home|/home/*|/opt|/opt/*|"$APP_DIR"|"$APP_DIR"/*) return 1 ;;
  esac
  awk -v d="$1" '$2 == d { found = 1 } END { exit !found }' /proc/mounts
}

hand_over_data() {
  case "$DB_PATH" in :memory:|"") return 0 ;; esac
  own "$DATA_ROOT"
  dir=$(dirname "$DB_PATH")
  case "$dir" in /*) ;; *) dir="$APP_DIR/$dir" ;; esac   # Node resolves it against WORKDIR /app
  if [ ! -e "$dir" ]; then
    # Created as the app user, and only below DATA_ROOT without . or .. components.
    case "$dir/" in
      */./*|*/../*) ;;
      "$DATA_ROOT"/*) su-exec "$APP_USER" mkdir -p "$dir" ;;
    esac
  fi
  if [ ! -d "$dir" ]; then
    log "the directory of DB_PATH ($dir) does not exist: create it on a volume and give it to uid 1000"
    return 0
  fi
  real=$(readlink -f "$dir")
  if ! allowed_dir "$real"; then
    log "not handing over $real (DB_PATH=$DB_PATH): only $DATA_ROOT or a volume mounted for the database is changed. If the backend cannot write there, chown that directory and its database files to 1000:1000 yourself."
    return 0
  fi
  own "$real"
  base=$(basename "$DB_PATH")
  for suffix in "" -wal -shm -journal; do own "$real/$base$suffix"; done
}

# --- Secret files ---------------------------------------------------------------------------
# Docker secrets keep the owner and mode of the host file (README: chmod 600), so the
# app user may not be able to read them. Those are copied to a tmpfs only it can read
# (never onto the container's disk) and the variable points there.

# Whether the app user could have placed or redirected PATH: the path, any symlink on the
# way to the file (Kubernetes: file -> ..data/file, ..data -> ..2026_…), the directories
# they are written in (as named and as they physically are, with all ancestors) is owned
# by uid 1000, writable for it, or world-writable (sticky or not). Then root must not copy
# it for the app user, or a planted symlink would hand it a file only root may read.
# Returns 0 if so, 1 if not, 2 for a chain longer than 40 links.
unsafe_entry() {
  [ -e "$1" ] || [ -L "$1" ] || return 1
  [ "$(stat -c %u "$1")" = "1000" ] && return 0
  if [ -d "$1" ] && [ ! -L "$1" ]; then
    case "$(stat -c %a "$1")" in *2|*3|*6|*7) return 0 ;; esac
    su-exec "$APP_USER" test -w "$1" && return 0
  fi
  return 1
}
unsafe_ancestors() {
  p=$1
  while :; do
    unsafe_entry "$p" && return 0
    [ "$p" = "/" ] && return 1
    p=$(dirname "$p")
  done
}
planted_by_app_user() {
  hop=$1
  hops=0
  while :; do
    unsafe_ancestors "$hop" && return 0
    physical=$(readlink -f "$(dirname "$hop")" 2>/dev/null || true)
    [ -n "$physical" ] || return 2
    unsafe_ancestors "$physical" && return 0
    [ -L "$hop" ] || return 1
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || return 2
    target=$(readlink "$hop")
    case "$target" in /*) hop=$target ;; *) hop="$(dirname "$hop")/$target" ;; esac
  done
}

copy_secrets() {
  rm -rf "$SECRETS_DIR"
  copied=0
  for name in HA_TOKEN_FILE MQTT_PASSWORD_FILE MQTT_CA_FILE MQTT_CERT_FILE MQTT_KEY_FILE; do
    eval "path=\${$name:-}"
    [ -n "$path" ] || continue
    real=$(readlink -f "$path" 2>/dev/null || true)
    if [ -z "$real" ] && [ -L "$path" ]; then fail "$name: $path is a symlink loop or too long a chain."; fi
    [ -n "$real" ] && [ -e "$real" ] || fail "$name: $path does not exist."
    # Never a file on the data volume: the app user writes there.
    case "$real" in
      "$DATA_ROOT"|"$DATA_ROOT"/*) fail "$name: $path lies on the data volume ($DATA_ROOT); keep secrets outside it, e.g. as a Docker secret in /run/secrets." ;;
    esac
    [ -f "$real" ] || fail "$name: $path is not a file."
    [ -r "$real" ] || fail "$name: $path cannot be read, not even by root."
    # Readable for the app user as it is: nothing to copy, nothing to check.
    su-exec "$APP_USER" test -r "$real" && continue
    planted=0; planted_by_app_user "$path" || planted=$?
    [ "$planted" = "2" ] && fail "$name: $path is a symlink loop or too long a chain."
    if [ "$planted" = "0" ]; then
      fail "$name: $path or a directory or symlink on its way is owned by or writable for uid 1000 (or world-writable), so the backend could have placed it; it is not copied. Mount the secret from a root-owned location (e.g. /run/secrets)."
    fi
    if [ "$(stat -f -c %T /dev/shm 2>/dev/null || true)" != "tmpfs" ]; then
      fail "$name: $path is not readable by uid 1000, and /dev/shm is no tmpfs to copy it to. Make the file readable by uid 1000 (e.g. chown 1000 on the host)."
    fi
    # Created with their final modes, then given away: no CAP_FOWNER needed (cap_drop ALL).
    # Strict mkdir (no -p, no "exists" shortcut): a directory someone else created
    # after the rm -rf above (shared IPC namespace) makes the start fail instead.
    if [ "$copied" = "0" ]; then
      mkdir -m 700 "$SECRETS_DIR" || fail "$name: could not create $SECRETS_DIR (it exists already?)"
    fi
    (umask 077; cp "$real" "$SECRETS_DIR/$name")
    chown "$APP_USER:$APP_USER" "$SECRETS_DIR/$name"
    copied=1
    export "$name=$SECRETS_DIR/$name"
    log "$name: copied into memory ($SECRETS_DIR) for $APP_USER"
  done
  # The directory last: once it is the app user's, root without CAP_DAC_OVERRIDE could not write into it.
  if [ "$copied" = "1" ]; then chown "$APP_USER:$APP_USER" "$SECRETS_DIR"; fi
}

hand_over_data
copy_secrets
nginx
# su-exec replaces this shell: Node stays PID 1 and receives SIGTERM on `docker stop`.
exec su-exec "$APP_USER" "$@"

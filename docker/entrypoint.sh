#!/bin/sh
# Starts nginx and the backend. The container starts as root only for what needs
# it: nginx binds port 80 (its workers run as the user "nginx"), the data volume
# is handed to the app user, and secret files the app user cannot read are
# copied for it. The backend then runs as APP_USER (uid 1000), never as root.
set -eu

APP_USER=node
DB_PATH=${DB_PATH:-/app/data/gardener.db}

if [ "$(id -u)" != "0" ]; then
  # Started with --user: nothing to hand over; nginx needs a port it may bind.
  nginx
  exec "$@"
fi

# Volumes created before the backend dropped root belong to root. Hand the data
# directory and the database files to the app user; a no-op once they are its.
# Not recursive: the directory holds only the database (media live inside it).
own() {
  [ -e "$1" ] || return 0
  [ "$(stat -c %U "$1")" = "$APP_USER" ] && return 0
  echo "gardener: handing $1 to $APP_USER (was $(stat -c %U:%G "$1"))"
  chown "$APP_USER:$APP_USER" "$1"
}
case "$DB_PATH" in
  :memory:|"") ;;
  *)
    data_dir=$(dirname "$DB_PATH")
    mkdir -p "$data_dir"
    if [ "$data_dir" = "/" ]; then
      echo "gardener: DB_PATH=$DB_PATH lies in /, which is not handed over; use a directory of its own" >&2
    else
      own "$data_dir"
    fi
    for f in "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm" "$DB_PATH-journal"; do own "$f"; done
    ;;
esac

# Docker secrets keep the owner and mode of the host file (README: chmod 600), so
# the app user may not be able to read them. Copy those into a directory only it
# can read and point the variable there.
secrets_dir=/run/gardener-secrets
rm -rf "$secrets_dir"
for name in HA_TOKEN_FILE MQTT_PASSWORD_FILE MQTT_CA_FILE MQTT_CERT_FILE MQTT_KEY_FILE; do
  eval "path=\${$name:-}"
  # Missing or unreadable even for root: leave it, the backend names the variable.
  [ -n "$path" ] && [ -r "$path" ] || continue
  su-exec "$APP_USER" test -r "$path" && continue
  install -d -m 700 -o "$APP_USER" -g "$APP_USER" "$secrets_dir"
  install -m 600 -o "$APP_USER" -g "$APP_USER" "$path" "$secrets_dir/$name"
  export "$name=$secrets_dir/$name"
done

nginx
# su-exec replaces this shell: Node stays PID 1 and receives SIGTERM on `docker stop`.
exec su-exec "$APP_USER" "$@"

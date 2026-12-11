#!/bin/sh
# Brings the server to the newest Ladder AI:  sudo sh /opt/ladder/deploy/update.sh
# Takes a backup first. Tasks that are running when it restarts are stopped, and say so in the app.
set -eu
[ "$(id -u)" = 0 ] || { echo "Run this with sudo." >&2; exit 1; }
/usr/local/sbin/ladder-backup
git -C /opt/ladder pull -q --ff-only
(cd /opt/ladder && pnpm install --frozen-lockfile --silent >/dev/null && pnpm build >/dev/null)
install -m 644 /opt/ladder/deploy/ladder.service /etc/systemd/system/ladder.service
install -m 755 /opt/ladder/deploy/backup.sh /usr/local/sbin/ladder-backup
systemctl daemon-reload
systemctl restart ladder
sleep 3
systemctl is-active --quiet ladder && echo "Updated to $(ladder --version) and running." || { echo "It did not start. See: journalctl -u ladder -n 30" >&2; exit 1; }

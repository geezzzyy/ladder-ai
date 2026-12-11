#!/bin/sh
# Copies everyone's accounts and work to /var/backups/ladder, once a night (see ladder-backup.timer).
# The accounts file holds what people have paid for, so it is copied the way SQLite says is safe
# while the service is running, never with a plain cp.
set -eu
FROM=/home/ladder/.ladder
TO=/var/backups/ladder
DAY="$(date +%F)"
[ -f "$FROM/people.db" ] || { echo "No accounts yet; nothing to back up."; exit 0; }
umask 077
mkdir -p "$TO"
sqlite3 "$FROM/people.db" ".backup '$TO/people-$DAY.db'"
# A copy that cannot be read back is not a backup.
[ "$(sqlite3 "$TO/people-$DAY.db" 'PRAGMA integrity_check;')" = ok ] || { echo "The copy of the accounts file failed its check." >&2; exit 1; }
# Published sites are copies of saved versions, so they could be published again; they are kept so that
# putting a backup back also puts the sites back.
SITES=""; [ -d "$FROM/sites" ] && SITES=sites
tar -czf "$TO/work-$DAY.tar.gz" -C "$FROM" --exclude='people/*/workspaces' --exclude='people/*/run' --exclude='people/*/catalog.json' people config.json $SITES 2>/dev/null || [ $? = 1 ]
find "$TO" -name 'people-*.db' -mtime +14 -delete
find "$TO" -name 'work-*.tar.gz' -mtime +14 -delete
# Somewhere other than this machine, if one has been named.
if [ -s /etc/ladder-backup-target ]; then rsync -a --delete "$TO/" "$(cat /etc/ladder-backup-target)/"; fi
echo "Backed up to $TO ($DAY)."

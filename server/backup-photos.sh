#!/bin/sh
# Nightly copy of the photos and their index to another machine (or disk).
# Example cron (as root):  30 3 * * *  /opt/aerogps-api/backup-photos.sh user@backup-host:/backups/aerogps
set -e
DEST=${1:?usage: backup-photos.sh user@host:/path  (or a local path)}
SRC=/var/lib/aerogps
sqlite3 "$SRC/photos.db" ".backup '$SRC/photos-backup.db'"    # consistent copy of the index
rsync -a --delete "$SRC/photos/" "$DEST/photos/"
rsync -a "$SRC/photos-backup.db" "$DEST/photos.db"
if [ -f "$SRC/wall.sqlite" ]; then                               # main page photo wall
  sqlite3 "$SRC/wall.sqlite" ".backup '$SRC/wall-backup.sqlite'"
  rsync -a "$SRC/wall-backup.sqlite" "$DEST/wall.sqlite"
fi

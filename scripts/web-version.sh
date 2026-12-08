#!/bin/sh
# Stamps a new version on the website's script URLs (trips.html and the imports between
# js/*.js), so browsers load the new files after an upload instead of old cached copies.
# Run before uploading website/ (or let it be: the stamp only changes when you run it).
set -e
cd "$(dirname "$0")/../website"
V=${1:-$(date +%Y%m%d%H%M)}
for f in js/*.js; do
  sed -i.bak -E "s#(from \"\./[a-z0-9-]+\.js)(\?v=[0-9a-z]+)?\"#\1?v=$V\"#g" "$f" && rm -f "$f.bak"
done
sed -i.bak -E "s#(src=\"js/trips\.js)(\?v=[0-9a-z]+)?\"#\1?v=$V\"#" trips.html && rm -f trips.html.bak
echo "Website script version: $V"

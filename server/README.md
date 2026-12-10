# AeroGPS import service

Small Python (FastAPI) service behind `https://aerogps.site/api/`, used by the website's
**Import from Google Maps**:

- `POST /api/import/resolve` – expands a Google Maps short link (`maps.app.goo.gl/…`; only
  Google hosts are contacted) and returns the places and travel mode of the directions.
- `POST /api/import/route` – the route from [OpenRouteService](https://openrouteservice.org)
  (geometry with elevation, distance, duration, per-step durations).
- `GET /api/health`

- `POST /api/photos` (multipart `file`) – stores a photo: checks it is a real image (JPEG,
  PNG, WebP, HEIC; max 30 MB, no decompression bombs), turns it upright, removes all metadata,
  saves a 2048 px JPEG and a 400 px thumbnail, and returns their URLs with the time and GPS
  position read from the original. Per-user quota (2 GB by default).
- `POST /api/photos/delete` `{ids}`, `POST /api/photos/delete-all`, `POST /api/photos/usage`.

Photos are files under `/var/lib/aerogps/photos/` with random 22-character names, served by
Apache from `/photos/`; an SQLite index (`photos.db`) records the owner of each photo.

Requests need the Firebase ID token of a signed-in user; each user may make `RATE_LIMIT`
requests per hour. The routing key stays on the server.

## Install (Debian/Ubuntu with Apache)

```sh
# 1. Code and virtualenv
sudo mkdir -p /opt/aerogps-api && sudo cp app.py photos.py requirements.txt /opt/aerogps-api/
cd /opt/aerogps-api
sudo python3 -m venv venv && sudo venv/bin/pip install -r requirements.txt

# 2. Configuration: free key at https://account.heigit.org (OpenRouteService is run by HeiGIT)
sudo cp env.example .env && sudo nano .env && sudo chmod 600 .env && sudo chown www-data .env

# 3. Service
sudo cp aerogps-api.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aerogps-api
curl -s http://127.0.0.1:8085/api/health      # {"ok":true,"routing":true}

# 4. Apache: add the lines of apache-aerogps-api.conf to the aerogps.site HTTPS VirtualHost
sudo a2enmod proxy proxy_http headers && sudo systemctl reload apache2
curl -s https://aerogps.site/api/health
```

Update: copy the new `app.py` and `photos.py` to `/opt/aerogps-api/`, run
`sudo venv/bin/pip install -r requirements.txt` there if it changed, and
`sudo systemctl restart aerogps-api`.

### Backups

Photos are only on this server. Copy them every night, e.g. with `backup-photos.sh`
(rsync of the photos plus a consistent copy of the index):

```sh
sudo apt install sqlite3 rsync ffmpeg      # ffmpeg: short videos (converted to 720p MP4)
sudo cp backup-photos.sh /opt/aerogps-api/
# root's crontab (sudo crontab -e):
30 3 * * *  /opt/aerogps-api/backup-photos.sh user@backup-host:/backups/aerogps
```

Local run: `ORS_API_KEY=… ALLOWED_ORIGINS=http://localhost:8000 uvicorn app:app --port 8085`.


## Music for journey videos

`POST /api/video/music` (multipart: `video`, `music`, `duration`) adds a music track (AAC) to a journey video made in the browser, for browsers that can't encode AAC (iPhones, Chrome on Linux). ffmpeg loops/cuts and fades the music; the files are deleted after the answer is sent. Signed-in users are limited per account, others per IP (`MUSIC_RATE_LIMIT`, default 30 per hour).

## Main page photo wall

`server/wall.py`. Owners choose "Show on the main page" for a photo (with the name and place to show); it waits
for an admin's approval, except an admin's own photos, which go up at once. `GET /api/wall` (public, cached 60 s)
lists the approved ones for `index.html`; admins review on My trips → **Wall**. Set `ADMIN_UIDS` in `.env`
(your Firebase user id: Firebase console → Authentication → Users → User UID). Stored in `wall.sqlite` next to
`photos.db` — include it in backups.

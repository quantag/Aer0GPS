# AeroGPS

iOS app with three tabs:

- **Data**: live GPS position, accelerometer and compass, plus a scrollable log of
  every location/heading callback iOS delivers (all fields) and synthesized NMEA
  `$GPGGA` / `$GPRMC` lines.
- **Map**: a fully offline world map (no network, no tiles) with your position,
  accuracy circle, direction arrow and flown track.
- **Trips**: record flights and drives, keep every trip, see statistics, view each
  route on the map and export a travel logbook.

## What "low level" means on iOS

iOS does **not** expose raw GNSS data (no NMEA stream from the chip, no satellite
count / SNR, no pseudoranges — that exists only on Android). The lowest level you
can get is every `CLLocation` and `CLHeading` object CoreLocation emits, with every
field it carries. That is exactly what this app logs:

```
15:19:04.123 LOC  #42 fix=2026-10-22T13:19:04.001Z age=0.12s lat=59.9139012 lon=10.7522345 hAcc=4.8m alt=11.9m ellAlt=51.2m vAcc=3.1m spd=0.00m/s spdAcc=0.52 crs=-1.0° crsAcc=-1.0 floor=- sim=0 acc=0
15:19:04.124 $GPGGA,131904.00,5954.8341,N,01045.1341,E,1,,,11.9,M,39.3,M,,*5C
15:19:04.124 $GPRMC,131904.00,A,5954.8341,N,01045.1341,E,0.00,,221026,,,A*6B
15:19:05.210 HDG  mag=187.3° true=190.9° acc=15.0° field(uT) x=-12.3 y=21.7 z=-39.0
```

- Negative accuracy (`hAcc`, `vAcc`, `spdAcc`, `crsAcc`) or `-1` course/speed means
  the field is invalid for that fix.
- `alt` is height above mean sea level; `ellAlt` is WGS-84 ellipsoid height.
- `sim=1` means the fix was simulated by software; `acc=1` means it came from an
  external accessory (e.g. a Bluetooth GPS).
- The NMEA sentences are generated from the CLLocation values (satellite count and
  HDOP are left empty because iOS doesn't provide them). Turn them off with the
  NMEA button if you only want the raw lines.

## Build and run

This folder is a complete Xcode project. Nothing to configure except signing.

1. Double-click `AeroGPS.xcodeproj`.
2. In the Project navigator click the blue **AeroGPS** project icon → select
   the **AeroGPS** target → **Signing & Capabilities** tab → set **Team** to
   your Apple ID. (If the Team menu is empty: Xcode → Settings → Accounts → +,
   sign in, then come back. A free Apple ID / "Personal Team" is enough.)
   If Xcode complains the bundle identifier is taken, change
   `com.ogray.aerogps` to anything unique on the same tab.
3. Connect your iPhone by cable, unlock it, tap **Trust**.
4. In the toolbar's device menu pick your iPhone (not a simulator) and press
   **Run** (⌘R).
5. First time only, the phone asks for **Developer Mode**
   (Settings → Privacy & Security → Developer Mode → on, restart) and to trust
   the developer app (Settings → General → VPN & Device Management). Run again.
6. In the app, allow location with **Precise: On**.

With a free Apple ID the installed app expires after 7 days; just run it from
Xcode again.

The Simulator can fake a location (Features → Location) but has no
accelerometer or compass, so use a real device.

Project facts: SwiftUI, Swift 5 language mode, deployment target iOS 16.0,
`Info.plist` is generated from build settings (the location permission string is
`INFOPLIST_KEY_NSLocationWhenInUseUsageDescription` in the target's Build
Settings). The accelerometer via `CMMotionManager` needs no motion permission key.

## Using it on a plane

- GPS keeps working in Airplane Mode — only the cellular/Wi-Fi/Bluetooth radios are
  switched off. Location Services stays on.
- Hold the phone against the window. The fuselage blocks most of the sky.
- Without a data connection there is no assistance data, so the first fix can take
  several minutes (cold start). Getting a fix on the ground before boarding helps.
- Expect `spd` around 220–260 m/s at cruise and `alt` around 10–12 km.
  `activityType = .airborne` is set so CoreLocation does not discard those as
  implausible.
- The compass (magnetometer) inside a metal fuselage will be unreliable; the `acc`
  (accuracy) value shows how much to trust it. `true` heading needs a GPS fix.
- The accelerometer reports in g including gravity, so `|a|` ≈ 1.0 at rest and
  varies with turbulence.
- The screen is kept awake while the app is in front. Use the share button
  (top-right of the controls row) to export the log as text.

## Screen lock, background and GPS gaps

The app has the **Location updates** background mode, so GPS, compass, the log
and the track keep running when the screen locks or you switch apps. While it is
in the background iOS shows a blue location pill in the status bar.

Without it, iOS suspends the app as soon as the screen locks: no fixes, no
compass, nothing is logged. When the app comes back, CoreLocation first hands
over old cached fixes (large `age=`) with `locationUnknown` errors, and the GPS
chip then needs time to find satellites again through the window.

Extra log lines that explain gaps:

- `APP  active / resign active / background / will enter foreground`
- `APP  screen locked / screen unlocked`, `low power mode=…`, `thermal state=…`
- `GAP  no location callbacks for Ns` — iOS sent nothing for that long
- `WARN no fresh fix for Ns` — callbacks may arrive, but only stale fixes
- `APP  watchdog: restarted location updates` — after 60 s with no fresh fix,
  then at most every 5 min, **only while the app is on screen**. In the background
  the watchdog only logs: with When-In-Use permission, stopping location updates
  there would end the app's background session and iOS would suspend it (this used
  to end recordings with the screen locked). On iOS 17+ the app also holds a
  `CLBackgroundActivitySession`.
- `ERR  code=0 locationUnknown` — no fix right now; CoreLocation keeps trying

Persistent event log: every line except `LOC`, NMEA and `HDG` is also written to
`Application Support/Logs/events.log` (trimmed at 2 MB), plus a `BEAT` line every
60 s with app state, fix count, battery and thermal state. On launch the Data tab
shows the previous run's last events as `PREV` lines, so if the app was killed you
can see when, and in which state. Share it with the share menu → "Share event log".
iOS's own reasons for terminations (memory / CPU limit, crash, …) arrive later via
MetricKit and are logged as `EXIT` / `CRASH` / `CPU` lines.

Swiping the app away in the app switcher ends recording; iOS can also end a
background app under heavy memory pressure. A recording trip resumes on next launch.

Running GPS continuously with the screen off uses battery; a 2-hour flight
typically costs 10–20 %.

App Store note: in review notes, explain that background location is used to
keep recording the flight track while the screen is locked.

## Map tab

The map is drawn from `worldmap.bin` (1.1 MB, bundled in the app), made from
[Natural Earth](https://www.naturalearthdata.com) 1:50m land, lakes, country
borders and ~1,250 cities. Natural Earth is public domain. It works anywhere,
including in Airplane Mode, because nothing is downloaded.

- Drag to pan, pinch or double-tap to zoom, the location button re-centres and
  follows you again.
- Blue dot = position (grey if the last fix is older than 10 s), faint circle =
  horizontal accuracy, arrow = GPS course when moving faster than 1 m/s,
  otherwise compass heading.
- Yellow line = flown track: fixes better than 150 m accuracy, one point per 10 m
  moved, up to 50,000 points. The trash button clears it.
- Lat/lon grid lines with labels, scale bar in km and nautical miles, and a top
  panel with position (degrees + decimal minutes), ground speed in knots and
  km/h, track, altitude in ft and m.
- 1:50m coastlines are accurate to roughly 1 km: good for following a flight,
  not for street-level navigation. Zoom beyond ~10 still works for the position
  and track, but the coastline will look coarse.

`worldmap.bin` format (little-endian; coordinates pre-projected to Web Mercator
unit space, x and y in 0...1): `"WMAP"`, u32 version=1, u32 layerCount=6, then
layers land/land-coarse/lakes/lakes-coarse/borders/borders-coarse as
`u32 shapes { u32 rings { u32 n, n × (f32 x, f32 y) } }`, then
`u32 cities { f32 x, f32 y, u8 scalerank, u8 len, UTF-8 name }`.

## Trips tab

Six trip types: **Airplane**, **Car**, **Train**, **Bike**, **Walk** and **Ship**. Pick the
type in the grid above **Start trip** (the last choice is remembered); it can be changed
later in the trip's details.

- **Start trip** starts recording immediately; details can be added later.
  **New trip with details…** lets you enter details first.
- **Airplane**: From / To are airports (IATA or ICAO code, or search by city), plus
  flight number, airline, aircraft, seat and notes. Speeds in kt, altitudes in ft.
- **All other types** (Car, Bus, Train, Bike, Walk, Ship): the route is optional free text,
  plus vehicle / train / bike / ship (not for walks) and notes. No airport detection.
  Statistics: travel time (moving faster than 5 km/h; 3.6 km/h for bikes, 1.4 km/h
  for walks), stopped time, distance, max and average speed, max / min altitude, total
  ascent / descent. Speeds in km/h, altitudes in m. The map marks the start and end
  of the track.
- The list can be filtered by type (All plus each type you have trips of); totals follow the filter.
- **Notes**: while recording, the Note / Fueling / Food buttons add a note with the
  current time and GPS position (the latest fix, or the last recorded point if the
  fix is older than a minute). Notes can also be added to a finished trip (no
  position) and edited or deleted at any time from the trip screen.
  - *Generic*: any text.
  - *Fueling*: fuel type, amount (litres, or kWh for Electric), total price and
    currency; price per litre is calculated.
  - *Food*: what you ate, price and currency.
  Notes appear on the trip map (⛽ 🍴 📝), and the trip screen totals fuel and food
  costs (per currency). The last used currency and fuel type are remembered.
  Exports: GPX waypoints, a notes CSV (per trip and in the full export), and the
  text summary. The trip's own free text is now called "Comment".
- **Airports are detected automatically**: the departure is the airport nearest
  (within 10 km) to the start of the takeoff roll, the arrival the one nearest to
  the end of the landing roll. A code you typed is never replaced, except with
  **Detect airports from track** on the trip screen.
- "Airborne" means sustained ground speed above 35 m/s (68 kt). Flight time is from
  the first to the last moment at that speed. If recording started or stopped in
  the air, the value is marked *partial*.
- Statistics per trip: flight time, recorded time, distance flown, great-circle
  route distance, max and average ground speed, max altitude, max climb / descent
  rate, number of fixes and longest GPS gap. The list shows totals for all trips
  (air time, distance, airports and countries, highest, fastest, longest).
- Tap a trip to see its route on the offline map (recorded track in yellow,
  great-circle route dashed, departure green, arrival red), plus an altitude /
  speed profile. The map has a full-screen mode.
- Export: one trip as GPX, CSV (every fix) or a text summary; the share button in
  the list exports the whole logbook as CSV (one row per trip, with a `type`
  column; flight-only columns are empty for drives) plus one GPX with all tracks.
- Trips saved before trip types existed load as Airplane trips. Statistics are
  versioned: trips with statistics from an older version are recomputed from
  their saved track in the background on launch.
- **Complete GPX** (first option in a trip's share menu; "Complete GPX for every trip"
  in the Trips list) puts everything about a trip in one file: the track with speed,
  course and GPS accuracy per point, all trip details and statistics, and every note
  (notes with a position are waypoints). Any GPX app shows the track and the note
  pins; AeroGPS data sits in `<extensions>` under the namespace
  `https://quantag-it.com/xmlns/aerogps/1` (see `CompleteGPX.swift`), so the file can
  be imported back without loss. Photos will travel in a ZIP next to it.
- Recording keeps at most one point per second (about 3 MB for a 10-hour flight),
  skips stale fixes, and writes to disk every 10 s. If the app is killed while
  recording, the trip continues recording after the next launch.

Storage: `Application Support/Trips/<uuid>/trip.json` (details + cached
statistics) and `points.csv` (`t,lat,lon,alt,hAcc,vAcc,spd,spdAcc,crs` per line).
Included in device backups.

Airports: `airports.tsv` (~7,950 airports with an IATA code, 630 KB) is built from
[airportsdata](https://github.com/mborsetti/airportsdata) (MIT). Columns: IATA,
ICAO, name, city, country, lat, lon, time zone. Takeoff and landing times are shown
in the airport's local time.

## Profile tab and cloud backup (optional)

Signing in is optional; without it the app works exactly as before. Signed in with
**Apple** or **Google** (Firebase Authentication), trips are backed up to Firestore and
restored on any phone where the same account signs in.

- The Profile tab shows the account (name, email, photo, provider, member since), the
  backup status, **Sync now**, **Sign out** (trips stay on the phone) and **Delete
  account** (asks to sign in once more, deletes all cloud data, revokes the Apple /
  Google grant, deletes the account; trips on the phone are kept).
- Sync runs after sign-in, when the app comes to the foreground, a few seconds after a
  trip is stopped or edited, and on **Sync now**. The newer copy of a trip wins; a trip
  being recorded is uploaded when stopped; a trip deleted on one device is deleted on
  the others. Signed in, all trips on this phone are backed up to that account.
- Firestore layout: `users/{uid}/trips/{tripId}` holds the trip (details, statistics,
  notes) and `…/chunks/{n}` its track, 4,000 fixes per document. Access is limited to
  the owner by [`firestore.rules`](firestore.rules).
- Sign in with Apple is offered next to Google because App Review guideline 4.8
  requires an equivalent privacy-friendly login whenever a social login is used.

### Cloud backup setup

Without these steps the app builds and runs, and the Profile tab says cloud sign-in
isn't set up.

1. **Firebase project** — in the [Firebase console](https://console.firebase.google.com)
   create a project and add an iOS app with bundle ID `com.ogray.aerogps`. Download
   `GoogleService-Info.plist` and drag it into the `AeroGPS` group in Xcode (tick the
   AeroGPS target).
2. **Authentication → Sign-in method** — enable **Google** and **Apple**.
3. **Firestore Database** — create a database (production mode, a region near your
   users, e.g. `eur3`), then paste [`firestore.rules`](firestore.rules) into the **Rules**
   tab and publish.
4. **Google URL scheme** — the URL scheme in `AeroGPS/Info.plist` must equal the
   `REVERSED_CLIENT_ID` in `GoogleService-Info.plist` (already set for the `aer0gps`
   project; update both if you switch to another Firebase project).
5. **Sign in with Apple** — the capability is in `AeroGPS/AeroGPS.entitlements`; with
   automatic signing Xcode enables it for the App ID (Signing & Capabilities shows it).
6. **Packages** — Xcode resolves Firebase (13.x) and GoogleSignIn (10.x) on first open
   (File → Packages → Resolve Package Versions if needed). Both require iOS 15+.
7. **App Store Connect** — update App Privacy: name and email (account), precise
   location (trips) and other user content (notes), all linked to the user and used
   for app functionality only.

`GoogleService-Info.plist` identifies your Firebase project. It is not a secret, but if
this repository is public you may prefer to keep it out of git.

## Website (aerogps.site)

The site is in [`website/`](website): static files, uploaded as they are to the web root of
aerogps.site (any web server; HTTPS is required for sign-in).

| Page | |
|---|---|
| `index.html` | landing page with a **Log in** button |
| `support.html` | support and FAQ (was `aerogps-support.html`) |
| `privacy.html` | privacy policy (was `aerogps-privacy.html`) |
| `trips.html` + `js/` | **My trips**: the user's trips, as in the app |

Small pages with the old names (`aerogps.html`, `aerogps-support.html`,
`aerogps-privacy.html`) forward to the new ones, so old links keep working.

**My trips** signs in with Apple or Google (the same account as in the app, Firebase JS
SDK 13.4 from gstatic), reads `users/{uid}/trips` and the track chunks (read only, same
[`firestore.rules`](firestore.rules)), and shows the list with filters and totals, and per
trip the map (Leaflet + OpenStreetMap, airports, the great-circle route, note pins), the
same statistics, route, notes, costs and details as the app, an altitude / speed chart
linked to the map, and **Complete GPX** download (byte-identical to the app's export).
**Share → Create link** makes a public link `trips.html#/s/<shareId>` for one trip
(20 random characters; `shares/{shareId}` + `users/{uid}/shared/{tripId}`, see
[`firestore.rules`](firestore.rules)); **Stop sharing** deletes both documents and the link stops
working. Shared trips can't be listed or found, only opened with the link. A **journey** is shared the same way
(same link format): the link shows the journey and all its trips, including trips added later;
`users/{uid}/publicTrips/{tripId}` marks the trips readable through a shared journey.
**Journeys** (tab next to Trips) group trips, e.g. all flights, drives and train rides of
one holiday: create a journey, add trips to it (on the journey page or on a trip's page),
and see the totals (distance, travel time, days, by type), all tracks on one map, the
timeline with stays in between, records, countries and costs. **▶ Play** on a journey page (also on shared links) plays a short animated story of the
journey: a cartoon vehicle travels each trip's real track on the map, stays drop a pin,
and it ends with the totals (`js/player.js`, about 40 s). In the player, **⤓ Video** renders it to an MP4
(1080×1920, 30 fps, H.264 via WebCodecs + vendored `mp4-muxer`, in the browser, nothing
uploaded) to download or, on phones, share to TikTok/Instagram via the share sheet;
**🔗 Link** shares the journey and gives a link `#/s/<id>/play` that opens straight into
the animation. A trip belongs to at most
one journey. Stored in `users/{uid}/journeys/{id}` as `{name, comment, tripIds, created,
updatedAt}`, separate from the trips, so the app's sync never touches them.
Without signing in, Complete GPX files (or any GPX track) can be opened from disk; they
are read in the browser and not uploaded. `js/model.js` is the web port of the trip
model and formats; `data/airports.json` is generated from `AeroGPS/airports.tsv`.

**Import from Google Maps** (Trips tab, signed in): paste a Google Maps directions link
(`maps.app.goo.gl/…`), choose the type, date, departure time and (optionally) duration; the
trip is created with a simulated GPS track in the app's format (`users/{uid}/trips`, chunks)
and marked `imported`, so it syncs to the app and works in journeys and the animation.
Car, bus, bike and walk follow the road route from OpenRouteService (per-step speeds,
elevation); flights fly the great circle between the nearest airports (taxi, climb, cruise,
descent); train and ship go in straight lines between the places. Link reading and routing
run in the small Python service in [`server/`](server) behind `/api` (see its README); the
Import button appears only when `/api/health` reports the service with routing.

**Edit** on the page of an *imported* trip (recorded trips are edited in the app) changes the type, route, flight
details or vehicle and comment in the trip's own JSON (unknown fields are kept) with a new
`updatedAt`; **Reverse** mirrors the track (same start time), swaps from/to and the notes'
times and recomputes the statistics; **Delete** writes the app's deletion marker
`{deleted, updatedAt}`, deletes the chunks and takes the trip out of its journey and shares
(`js/editor.js`). The app takes the newer cloud copy at
its next sync and, since the start/end changed, downloads the reversed track too.

**Photos** (trip page, signed in): **Add photos** uploads the originals to the photo service
(`server/photos.py`, files on our server at `/photos/`, nothing in Firebase Storage); each
photo is placed by its own GPS position or, failing that, by its time on the track (photos
with only a local time are read in the trip's starting time zone). The record
`users/{uid}/trips/{tripId}/photos/{id}` holds URL, thumbnail, time, position, how it was
placed and the caption; shared trips and journeys can read their photos (`firestore.rules`).
Photo strip, map pins, viewer with caption and delete; the journey page shows the photos of
all its trips (`js/photos.js`). In the journey animation and video (**📷 Photos** switch in the
player, on when there are photos), the vehicle stops where each photo was taken (by its time on
the track, else its position) and the photo pops up as a polaroid with caption and time; at
most 14 photos, ~2.3 s each.

**Before uploading** a changed website, run `scripts/web-version.sh`: it stamps a new
version on the script URLs (`trips.html` and the imports between `js/*.js`), so browsers
load the new files instead of old cached copies.

### Website setup

1. **Web app config** — the Firebase web app's `apiKey` and `appId` are in
   [`website/js/firebase-config.js`](website/js/firebase-config.js) (Firebase console →
   Project settings → Your apps → Web). They identify the project and are not secrets.
2. **Upload** — copy the contents of `website/` to the web root, e.g.
   `rsync -av --delete website/ user@server:/path/to/aerogps.site/`.
   Test locally with `cd website && python3 -m http.server` (open GPX files works;
   sign-in on localhost needs `localhost` in Authorized domains).
3. **Authorized domains** — Firebase → Authentication → Settings → Authorized domains:
   add `aerogps.site` (and `www.aerogps.site` if used).
4. **Apple on the web** — Sign in with Apple on a website needs a **Services ID**
   (Apple Developer → Identifiers → Services IDs, e.g. `com.ogray.aerogps.web`) with Sign
   in with Apple enabled, domain `aer0gps.firebaseapp.com` and return URL
   `https://aer0gps.firebaseapp.com/__/auth/handler`; plus a Sign in with Apple **key**.
   Enter the Services ID, Team ID, key ID and private key in Firebase → Authentication →
   Sign-in method → Apple. The app keeps working with its bundle ID.
5. **Firestore rules** — after changing [`firestore.rules`](firestore.rules), paste it into
   Firebase → Firestore Database → Rules and publish (sharing needs the current rules).
6. **App Store Connect** — support URL `https://aerogps.site/support.html`, privacy
   policy URL `https://aerogps.site/privacy.html`.

`firebase.json` / `.firebaserc` are only needed to host the site on Firebase Hosting
instead (`firebase deploy --only hosting`) or to deploy the Firestore rules with the
Firebase CLI.

## Tuning

In `SensorManager.init()`:

- `headingFilter = 3` — degrees of change needed before a new `HDG` line.
  Set to `kCLHeadingFilterNone` for every update (very chatty).
- `maxLines = 4000` — log ring-buffer size.
- `accelerometerUpdateInterval = 1/10` — accelerometer refresh rate for the card.

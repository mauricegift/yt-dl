# yt-dl

A cookie-free YouTube video downloader API in Node.js. No yt-dlp, no Google
account, no cookies needed for ordinary public videos.

It talks to YouTube's Innertube API directly, downloads the video and audio
through your own server, and muxes them into one MP4 with ffmpeg.

Download links are backed by tokens cached in **MongoDB** with a
**short expiry** (15 minutes by default, `TOKEN_TTL_MINUTES`), so links
keep working across server restarts. You can
host MongoDB locally on the same machine/VPS, or use a cloud MongoDB URI
(MongoDB Atlas) — see [MongoDB token cache](#mongodb-token-cache).

## Live testing site

A public instance run by the creator is available for testing:

**https://yt.gifted.co.ke**

Open it in a browser: paste a YouTube link, preview the video/audio in the
page, and download. The same page also contains the API documentation.
Or use the API directly:

Try it:

```sh
# Health check
curl "https://yt.gifted.co.ke/health"

# Get download links for a video
curl "https://yt.gifted.co.ke/api/dl?url=https://www.youtube.com/watch?v=aqz-KE-bpKQ&quality=720"
```

The response groups the links under `results`: `streaming.videoUrl` /
`streaming.audioUrl` play inline in the browser, while `download.videoUrl` /
`download.audioUrl` (the same links with `?download=true` appended) download
the file immediately when opened.
**Tokens expire 15 minutes after they are created** (default;
`TOKEN_TTL_MINUTES` changes it) — if a link returns
`410 token expired`, call `/api/dl` again for fresh links. Please use the
testing site lightly; for regular use, self-host your own instance.

## Project structure

```
yt-dl/
├── index.js            # entry point (node index.js)
├── public/
│   └── index.html      # frontend + API documentation (served at GET /)
├── lib/
│   ├── engine.js       # Innertube/HLS download engine
│   ├── helpers.js      # small shared helpers
│   ├── tokenStore.js   # MongoDB download-token cache (TTL, default 15 min)
│   ├── routes.js       # Express routes (/health, /api/dl, /api/file/...)
│   ├── rateLimit.js    # per-IP rate limit for /api/dl (RPM env, default 20/min)
│   ├── server.js       # Express server setup
│   └── cookies.txt.example
├── package.json
├── Dockerfile
├── LICENSE             # MIT License
└── README.md
```

## How it works

1. It first tries the **VISIONOS** client (Apple Vision Pro) with an anonymous
   `visitorData` session. That client returns an HLS manifest whose segments
   download in full, so yt-dl fetches the video segments and the separate
   audio rendition, then joins them with ffmpeg.
2. If HLS is unavailable, it falls back to other Innertube clients
   (ANDROID_VR, ANDROID, WEB_EMBEDDED, TV embedded, IOS). Note that direct
   stream URLs from those clients are quota-capped by YouTube at about 10% of
   the file without a platform PO token, so the HLS route is the one that
   gives complete downloads.
3. Before accepting a route, it probes it (for HLS, the last segment must
   download), so failures show up in the logs instead of mid-download.

Verified on a Linux VPS (December 2026): full 720p downloads with audio,
including a 10.5 minute video (163 MB) and a music video, each in a few
seconds.

## Requirements

- Node.js 18 or newer
- ffmpeg on your `PATH` (`ffmpeg -version` should work)

On Termux:

```sh
pkg update && pkg upgrade
pkg install nodejs ffmpeg
```

## Install and run

```sh
git clone https://github.com/mauricegift/yt-dl.git
cd yt-dl
npm install
node index.js
```

The server listens on port 3000. Open:

```
http://localhost:3000/health
```

You should see `{"creator":"Gifted Tech","results":{"ok":true,...}}`.

### Options (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Address to bind. Use `127.0.0.1` to keep it private to the machine |
| `CREATOR_NAME` | `Gifted Tech` | Value of the `creator` field in every JSON response. Set your own name when self-hosting; empty/unset keeps the default |
| `TOKEN_TTL_MINUTES` | `15` | Download-token lifetime in minutes (1–1440). Invalid values log a warning and fall back to `15`. Google stream URLs expire in ~1 hour, so longer TTLs rely on the server re-resolving the video when a link is opened |
| `VISIONOS_RETRIES` | `5` | How many times the default VISIONOS route is retried, with a fresh visitor session each time, before falling back to other clients |
| `CLIENT_RETRIES` | `3` | How many full tries each fallback client gets (fetch errors, blocked responses and failed probes all retry) after the VISIONOS route is exhausted |
| `PROXY_POOL` | `1` | When YouTube bot-checks the server IP, VISIONOS retries rotate through a free proxy pool. Set `0` to disable |
| `PROXY_POOL_URL` | `https://proxies.gifted.co.ke/files/http.json` | Proxy list for rotation, refreshed every 5 minutes. JSON `{"proxies":["ip:port"]}` or plain `ip:port` lines |
| `TIMEZONE` | `Africa/Nairobi` | IANA timezone used for the human-readable `tokenExpiresAt` timestamp |
| `YTS_RETRIES` | `4` | Attempts for `/api/yts` search when a search comes back empty or errors |
| `RPM` | `20` | Per-IP rate limit for `GET /api/dl`: requests per minute per client IP. `RPM=0` disables rate limiting; invalid/negative values log a warning and fall back to `20`. Only `/api/dl` is limited — `/api/file` streaming/download links, `/health` and the frontend are not |
| `AUDIO_FORMAT` | `M4A` | Default audio format: `M4A` (original AAC, fast, no conversion) or `MP3` (converted on the server, wider player compatibility). Case-insensitive; an invalid value logs a warning and falls back to `M4A`. A per-request `audioFormat` parameter overrides it |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/yt-dl` | MongoDB connection for the download-token cache. Local MongoDB or a cloud Atlas URI |
| `POT_PROVIDER_URL` | `http://127.0.0.1:4416` | Optional bgutil PO token provider, only used for the `/health` status check |
| `YOUTUBE_COOKIES_FILE` | _(none)_ | Optional `cookies.txt` fallback, only tried if cookie-free requests are blocked |
| `YOUTUBE_COOKIE_HEADER` | _(none)_ | Optional raw `Cookie` header fallback |
| `INNERTUBE_API_KEY` | _(YouTube's public web-client key)_ | Optional override for the Innertube API key. The built-in default is YouTube's public web-client key — embedded in YouTube's own pages, it only identifies the client, is not tied to any Google account, and is not a secret |

Example, private to the machine:

```sh
HOST=127.0.0.1 PORT=3000 node index.js
```

## Usage

### Get download links

```
GET /api/dl?url=<youtube-url>&quality=<height>
```

- `url` (required): a YouTube watch URL, a `youtu.be` link, or a video ID.
- `quality` (optional): maximum video height, default `720`. The frontend
  offers `240`, `480`, `720`, `1080` and `2160` (4K); other numeric heights
  are also accepted. The highest available quality at or below the value is
  picked (if a video has nothing at or below it, the lowest above is used),
  and `results.video.quality` / `results.hls.height` report the actual height
  served. Note: the VISIONOS HLS route currently offers at most **1080p**
  (verified on 4K/8K videos),   so `quality=2160` returns 1080p where available
  rather than true 4K. The response also lists
  `results.availableQualities`: the ascending quality labels this video can
  actually be served at, e.g. `["240p", "480p", "720p", "1080p"]`, derived
  from the HLS master playlist's variant heights (capped at 1080p on that
  route, so `2160p` is never advertised there) or, on the direct-format
  fallback route, from the available format heights. Clients can use it to
  build a quality picker; pass any listed height back as `quality`.
- `audioQuality` (optional): `128`, `192` or `320` (kbps). When set, the
  audio download is re-encoded at exactly that bitrate, and
  `results.audio.quality` reports it (with `sourceQuality` showing what
  YouTube provides). When omitted, M4A is the best source audio untouched
  (stream copy). Honest note: YouTube's source audio is typically
  ~128–160 kbps AAC/Opus, so `192`/`320` give a larger file matching the
  requested bitrate, not better sound.
- `audioFormat` (optional): `m4a` or `mp3` (case-insensitive). Default is
  the server's `AUDIO_FORMAT` environment variable, itself defaulting to
  `M4A`; the per-request parameter wins over the environment.
  `results.audio.format` reports the format served. **M4A** is the original
  AAC audio — best quality, no conversion, fast. **MP3** plays on more
  devices/players but is transcoded on the server with ffmpeg
  (libmp3lame) at `audioQuality` kbps, or — if `audioQuality` is
  omitted — at the source audio bitrate clamped to 64–128 kbps, so the
  MP3 comes out about the same size as the M4A instead of inflated.
  `results.audio.quality` reports the effective bitrate used. Conversion
  time (measured on the live server, 8 vCPU): a 4:28 song converted in ~4 s and a 10:35 video in ~9 s (ffmpeg time only; fetching the audio from YouTube adds a few seconds more), and a synthetic 60-minute file took ~53 s — roughly 65x realtime, so about a minute of conversion per hour of audio. The built file
  is cached until the token expires, so previewing and then downloading
  does not convert twice. **Recommendation: for videos longer than about
  20 minutes, keep M4A** — the download is fast because no conversion
  happens, while converting long audio (e.g. 1 hour) from M4A to MP3 takes
  about a minute. For songs and short clips MP3 conversion is only a few
  seconds. M4A is the default for this reason.

Example:

```sh
curl "http://localhost:3000/api/dl?url=https://www.youtube.com/watch?v=aqz-KE-bpKQ&quality=720"
```

Response:

```json
{
  "creator": "Gifted Tech",
  "results": {
    "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
    "thumbnail": "https://i.ytimg.com/vi/aqz-KE-bpKQ/maxresdefault.jpg",
    "author": "Blender",
    "duration": "10:35",
    "durationSeconds": 635,
    "clientUsed": "VISIONOS",
    "usedCookies": false,
    "probe": { "ok": true, "segments": 123, "detail": "..." },
    "hls": { "height": 720, "codecs": "avc1.4D4020,mp4a.40.2", "segments": 123 },
    "availableQualities": ["144p", "240p", "360p", "480p", "720p", "1080p"],
    "video": { "quality": "720p", "format": "mp4", "size": "155.5 MB", "sizeBytes": 163000000, "sizeEstimated": true, "itag": 298 },
    "audio": { "quality": "131kbps", "format": "m4a", "size": "9.8 MB", "sizeBytes": 10271496, "itag": 140 },
    "streaming": {
      "videoUrl": "http://localhost:3000/api/file/<token>/video",
      "audioUrl": "http://localhost:3000/api/file/<token>/audio"
    },
    "download": {
      "videoUrl": "http://localhost:3000/api/file/<token>/video?download=true",
      "audioUrl": "http://localhost:3000/api/file/<token>/audio?download=true"
    },
    "tokenExpiresAt": "2026-12-19 16:45:00 EAT",
    "timezone": "Africa/Nairobi",
    "tokenExpiresInMinutes": 15
  }
}
```

Every JSON response carries a `creator` field (`"Gifted Tech"` by default;
set `CREATOR_NAME` to change it when self-hosting). Successful
responses put their data under `results`; error responses keep a top-level
`error` field, e.g. `{"creator":"Gifted Tech","error":"token expired"}`.

The links use whatever hostname or IP you used to reach the API, so if you
open it through your server's IP or domain, the links match. **Links expire
15 minutes after they are created** by default (`tokenExpiresAt` /
`tokenExpiresInMinutes` in the response, with `tokenExpiresAt` shown in the `TIMEZONE` env zone (default `Africa/Nairobi`); set `TOKEN_TTL_MINUTES` to change
the lifetime);
after that the API returns `410 {"creator":"Gifted Tech","error":"token expired"}` and you simply
call `/api/dl` again for fresh links. The underlying Google stream links
expire in about an hour, which is why the token lifetime is kept shorter.

### Search: `GET /api/yts?q=<query>`

YouTube search (also accepts `?query=`), returning the first 20 results
with `id`, `title`, `url`, `thumbnail`, `duration` (`"10:35"`),
`durationSeconds`, `views` and `channel`. Empty or failed searches are
retried automatically (`YTS_RETRIES`, default 4 attempts); the response
reports `attempts` and `count`.

```bash
curl "https://yt.gifted.co.ke/api/yts?q=big+buck+bunny"
```

### Rate limiting

`GET /api/dl` is rate-limited per client IP: **20 requests per minute**
by default, adjustable with the `RPM` environment variable (for example
`RPM=60`). `RPM=0` disables the limit; invalid values fall back to `20`
with a warning in the log. Behind a reverse proxy on the same machine
(Nginx), the real client IP is taken from `X-Forwarded-For`
(`trust proxy: loopback`), so each visitor gets their own bucket.

Only `/api/dl` is limited. The `/api/file/...` streaming and download
links are not (browser preview and seeking make many Range requests),
and neither are `/health` or the frontend.

Responses from `/api/dl` carry `X-RateLimit-Limit`,
`X-RateLimit-Remaining` and `X-RateLimit-Reset` (epoch seconds)
headers. Over the limit you get HTTP `429` with a `Retry-After` header
and a JSON body in the usual shape:

```json
{
  "creator": "Gifted Tech",
  "error": "rate limit exceeded: max 20 requests per minute per IP, retry in 42 seconds",
  "retryAfterSeconds": 42
}
```

Counts are kept in memory (sliding 60-second window per IP) and reset
when the process restarts. `/health` reports the active limit as
`results.rpmLimit` (`0` means disabled).

### Download the file

The links come in two groups:

- `streaming.videoUrl` / `streaming.audioUrl` — served **inline**, so they
  play/preview directly in a browser (Range requests are supported for
  seeking). The video is the complete MP4 **with sound** (video + audio
  muxed); there is no muted video-only download. The audio is M4A by
  default, or MP3 if `audioFormat=mp3` was requested (see above).
- `download.videoUrl` / `download.audioUrl` — the same links with
  `?download=true` appended. Opening one starts the file download
  immediately, with the video title as the filename. (`?download=1` also
  works, for older clients.)

```sh
curl -o video.mp4 "http://localhost:3000/api/file/<token>/video?download=true"
```

The built file is cached on the server until the token expires, so
previewing and then downloading does not build it twice.

### Web frontend

`GET /` serves a responsive frontend (`public/index.html`, no build step, no
external assets): paste a YouTube URL, pick video quality, audio quality and audio
format (M4A/MP3), preview the
video and audio in the browser, and download either one. On mobile the header
collapses into a slide-in side menu. The page also contains the API
documentation and self-hosting notes. It is served by the same Express app,
so any deployment gets it automatically.

### Health check

```
GET /health
```

Returns `{"creator":"Gifted Tech","results":{"ok":true,...}}` plus the
status of the optional PO token provider and the token store in use
(`"tokenStore":"mongodb"` or `"memory"`, inside `results`).

## MongoDB token cache

Every `/api/dl` call creates a download token. The token (video ID, title,
quality, and the resolved stream/HLS URLs) is stored in MongoDB in the
`download_tokens` collection with a TTL index on `expiresAt`, so MongoDB
deletes it automatically once the token lifetime is up — **15 minutes** by
default, configurable with the `TOKEN_TTL_MINUTES` environment variable
(1–1440; invalid values warn and fall back to 15). Storing tokens in
the database means download links keep working even if the yt-dl server
restarts within that window. Note the underlying Google stream URLs expire
in about an hour, so a TTL longer than that relies on the re-resolve path
below when a link is opened late. If the stored Google URLs go stale
before the token expires, the server re-resolves them from the stored
video ID once before giving up.

Set the connection with the `MONGODB_URI` environment variable. You have
two options:

### Option A: Host MongoDB locally (same machine/VPS)

With Docker (bound to localhost only, so it is not exposed to the
internet, with a named volume so data persists):

```sh
docker run --name yt-dl-mongo -d --restart unless-stopped \
  -p 127.0.0.1:27017:27017 -v yt-dl-mongo-data:/data/db mongo:7
```

Or install MongoDB from your distro's packages / the official MongoDB
repositories and run it as a service. Either way, yt-dl connects via
localhost by default, so no configuration is needed:

```sh
MONGODB_URI=mongodb://127.0.0.1:27017/yt-dl node index.js
```

### Option B: Cloud MongoDB (MongoDB Atlas)

1. Create a free cluster at [mongodb.com](https://www.mongodb.com)
   (MongoDB Atlas).
2. Create a database user and allow your server's IP address in the
   cluster's Network Access settings.
3. Copy the connection string Atlas gives you and use it as
   `MONGODB_URI`:

```sh
MONGODB_URI="mongodb+srv://<username>:<password>@<cluster>.mongodb.net/yt-dl?retryWrites=true&w=majority" node index.js
```

Keep the real URI (it contains your password) out of git — put it in your
environment, a systemd unit, or an uncommitted `.env` file. See
`.env.example` for a template.

### If MongoDB is down

yt-dl still works: it logs a clear warning
(`WARNING: MongoDB unreachable ... falling back to in-memory tokens`) and
keeps tokens in memory instead. The only downside is that download links
stop working if the server restarts before they expire. Check
`GET /health` — `"tokenStore"` tells you which store is active.

## Optional: cookies.txt

yt-dl works cookie-free for ordinary public videos, and the public testing
site above runs **without** cookies. If you self-host and age-restricted
(restricted) videos are failing, you can add/upload your `cookies.txt` to
fix that: give the engine a signed-in session as follows:

1. Create a **throwaway Google account** — not the account you use for your
   main activities. Never use your main account for this.
2. Install the **Get cookies.txt LOCALLY** browser extension
   ([Chrome Web Store](https://chromewebstore.google.com/detail/get-cookiestxt-locally/cclelndahbckbenkjhflpdbgdldlbecc?hl=en) ·
   [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/get-cookies-txt-locally/)).
   Use the LOCALLY version, which exports locally and never sends your
   cookies anywhere.
3. Sign in to [youtube.com](https://www.youtube.com) with the throwaway
   account, open the extension, choose **Netscape** format, and export the
   cookies for `youtube.com`.
4. Save the exported file as **`lib/cookies.txt`** — inside the `lib/`
   folder, next to `engine.js` (see `lib/cookies.txt.example`). Restart
   the server; the log will say how many cookies were loaded (values are
   never logged).
5. **After exporting, log out and do not operate/use that Google account
   again.** Session rotation and account activity change the session and
   invalidate the exported cookies, so the account must stay untouched for
   the cookies to keep working.

Safety rules:

- **Never share or commit `cookies.txt`** — it is a login session, as
  sensitive as a password. It is listed in `.gitignore` and
  `.dockerignore` so it is not committed or baked into a Docker image by
  accident.
- Docker users: mount it at runtime instead of copying it into the image,
  e.g. `-v "$PWD/lib/cookies.txt:/app/lib/cookies.txt:ro"`.
- Alternatively, point `YOUTUBE_COOKIES_FILE` at a cookies file elsewhere,
  or set `YOUTUBE_COOKIE_HEADER` directly.
- If downloads start failing with sign-in errors, the cookies have likely
  expired or been rotated — export a fresh file from a new throwaway
  account.

## Optional: PO token provider

Not required for the HLS route. If you want one running for experiments with
Web-client requests, the bgutil provider works well:

```sh
docker run --name bgutil-provider -d --restart unless-stopped \
  -p 127.0.0.1:4416:4416 brainicism/bgutil-ytdlp-pot-provider
curl http://127.0.0.1:4416/ping
```

Note: PO tokens are platform-bound. A Web PO token does not unlock Android or
iOS stream URLs.

## Run as a service (systemd)

```ini
[Unit]
Description=yt-dl video downloader API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/path/to/yt-dl
Environment=HOST=127.0.0.1
Environment=PORT=3000
Environment=MONGODB_URI=mongodb://127.0.0.1:27017/yt-dl
ExecStart=/usr/bin/env node index.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```sh
sudo cp yt-dl.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now yt-dl
journalctl -u yt-dl -f
```

## Hosting / deployment

yt-dl is a normal Node.js server, so it can run anywhere Node 18+ and
ffmpeg are available. Two things to plan for wherever you host it:

- **ffmpeg must be installed.** Hosts that only run `npm install` and
  `node index.js` without ffmpeg will fail at the mux step. The included
  `Dockerfile` already installs it, so Docker-based hosts are the easiest.
- **Bandwidth and disk.** Every download passes through your server, and the
  mux step writes a temporary file roughly the size of the video. Give the
  machine enough disk and bandwidth, and expect YouTube to flag IPs that
  download a lot.

### Option 1: Your own VPS (recommended)

On Ubuntu/Debian:

```sh
sudo apt update
sudo apt install -y nodejs npm ffmpeg git
git clone https://github.com/mauricegift/yt-dl.git
cd yt-dl
npm install --omit=dev
HOST=127.0.0.1 PORT=3000 node index.js
```

Then keep it running with the systemd unit above. To reach it from outside,
put a reverse proxy with HTTPS and authentication in front of it, for
example Nginx:

```nginx
server {
    listen 443 ssl;
    server_name dl.example.com;

    # ssl_certificate / ssl_certificate_key lines here (e.g. from certbot)

    location / {
        auth_basic "yt-dl";
        auth_basic_user_file /etc/nginx/.htpasswd;
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Downloads can take a while
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
    }
}
```

Create the password file with `sudo htpasswd -c /etc/nginx/.htpasswd yourname`
(from the `apache2-utils` package). Download links are built from the `Host`
header, so they will use your domain automatically.

### Option 2: Docker (any host)

```sh
docker build -t yt-dl .
docker run -d --name yt-dl --restart unless-stopped \
  -p 127.0.0.1:3000:3000 yt-dl
curl http://127.0.0.1:3000/health
```

Binding to `127.0.0.1` keeps it private to the machine; put the reverse
proxy above in front if you need outside access. For the token cache, pass
`-e MONGODB_URI=...` pointing at a local MongoDB container (see
[MongoDB token cache](#mongodb-token-cache)) or a cloud Atlas URI; without
a reachable MongoDB it falls back to in-memory tokens. To also run the optional
PO token provider, add the bgutil container from the section above and pass
`-e POT_PROVIDER_URL=http://host.docker.internal:4416` (or run both on the
same Docker network).

### Option 3: PaaS (Render, Railway, Fly.io, etc.)

Use the included `Dockerfile` as the deploy method, since it provides
ffmpeg. Set these environment variables on the platform:

```
HOST=0.0.0.0
PORT=<the port the platform gives you, often injected automatically>
MONGODB_URI=<cloud MongoDB Atlas URI, so tokens survive restarts>
```

Notes for PaaS hosting:

- The platform must allow long-running HTTP responses; a mux download holds
  the request open while segments download and ffmpeg runs. Platforms with
  short request timeouts will cut large downloads off.
- Free tiers usually have too little bandwidth, disk, and CPU for this.
- Datacenter IPs are more likely to be flagged by YouTube than a home
  connection. If a host gets bot-blocked, try another region/host, or use
  the optional `lib/cookies.txt` with a throwaway account (see below).
- Add authentication before sharing the URL. A public, open downloader
  will be abused and can get the host/IP banned.

### Updating

```sh
cd yt-dl
git pull
npm install --omit=dev
sudo systemctl restart yt-dl   # or: docker build -t yt-dl . && docker restart yt-dl
```

## Limitations

- Made-for-kids, live, and private videos may fail. Age-gated videos need
  the optional `lib/cookies.txt` (see above). Ordinary public videos are
  the target and need no cookies.
- YouTube changes its clients from time to time. If downloads start failing,
  check the server logs first: every client attempt and probe result is
  logged, with the network error code.
- Only download videos you have the right to download.

## Security

Do not expose this API to the public internet without authentication. Anyone
who can reach it can make your server download videos, which uses your
bandwidth and can get your IP flagged. Bind to `127.0.0.1` or put it behind
your own auth/reverse proxy.

One thing that is *not* a secret: the Innertube API key in
`lib/engine.js`. It is YouTube's public web-client key, embedded in
YouTube's own web pages and sent to every visitor's browser. It only
identifies the client, is not tied to any Google account, and cannot be
used to access anyone's account — that is why it is safe in source. Set
`INNERTUBE_API_KEY` if you want to override it anyway.

Never share your Google password or session cookies with anyone. If you use
the optional `lib/cookies.txt`, use a throwaway account, keep the file on
your own machine only, and after exporting log out and do not use that
account again (see [Optional: cookies.txt](#optional-cookiestxt)). It is
listed in `.gitignore` and `.dockerignore` so it is not committed or baked
into an image by accident.

## License

[MIT](LICENSE) © 2026 Gifted Tech. You are free to use, copy, modify and
distribute this software, including commercially, as long as the copyright
and permission notice stay in the copies. It comes with no warranty.

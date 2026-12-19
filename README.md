# yt-dl

A cookie-free YouTube video downloader API in Node.js. No yt-dlp, no Google
account, no cookies needed for ordinary public videos.

It talks to YouTube's Innertube API directly, downloads the video and audio
through your own server, and muxes them into one MP4 with ffmpeg.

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
node yt.js
```

The server listens on port 3000. Open:

```
http://localhost:3000/health
```

You should see `{"ok":true,...}`.

### Options (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Address to bind. Use `127.0.0.1` to keep it private to the machine |
| `POT_PROVIDER_URL` | `http://127.0.0.1:4416` | Optional bgutil PO token provider, only used for the `/health` status check |
| `YOUTUBE_COOKIES_FILE` | _(none)_ | Optional `cookies.txt` fallback, only tried if cookie-free requests are blocked |
| `YOUTUBE_COOKIE_HEADER` | _(none)_ | Optional raw `Cookie` header fallback |

Example, private to the machine:

```sh
HOST=127.0.0.1 PORT=3000 node yt.js
```

## Usage

### Get download links

```
GET /api/dl?url=<youtube-url>&quality=<height>
```

- `url` (required): a YouTube watch URL, a `youtu.be` link, or a video ID.
- `quality` (optional): maximum video height, default `720`. Use `360`,
  `480`, `720`, `1080`, and so on. The highest available quality at or below
  the value is picked.

Example:

```sh
curl "http://localhost:3000/api/dl?url=https://www.youtube.com/watch?v=aqz-KE-bpKQ&quality=720"
```

Response:

```json
{
  "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
  "author": "Blender",
  "duration": 635,
  "clientUsed": "VISIONOS",
  "usedCookies": false,
  "hls": { "height": 720, "codecs": "avc1.4D4020,mp4a.40.2", "segments": 123 },
  "downloadUrl": "http://localhost:3000/api/file/<token>/mux",
  "videoUrl": "http://localhost:3000/api/file/<token>/video",
  "audioUrl": "http://localhost:3000/api/file/<token>/audio"
}
```

The links use whatever hostname or IP you used to reach the API, so if you
open it through your server's IP or domain, the links match. Links expire
after 1 hour.

### Download the file

- `downloadUrl` — the complete MP4 with video and audio. This is the one you
  normally want.
- `videoUrl` — video only.
- `audioUrl` — audio only (M4A).

```sh
curl -o video.mp4 "http://localhost:3000/api/file/<token>/mux"
```

Or just open `downloadUrl` in a browser.

### Health check

```
GET /health
```

Returns `{"ok":true}` plus the status of the optional PO token provider.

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
ExecStart=/usr/bin/env node yt.js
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
  `node yt.js` without ffmpeg will fail at the mux step. The included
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
HOST=127.0.0.1 PORT=3000 node yt.js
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
proxy above in front if you need outside access. To also run the optional
PO token provider, add the bgutil container from the section above and pass
`-e POT_PROVIDER_URL=http://host.docker.internal:4416` (or run both on the
same Docker network).

### Option 3: PaaS (Render, Railway, Fly.io, etc.)

Use the included `Dockerfile` as the deploy method, since it provides
ffmpeg. Set these environment variables on the platform:

```
HOST=0.0.0.0
PORT=<the port the platform gives you, often injected automatically>
```

Notes for PaaS hosting:

- The platform must allow long-running HTTP responses; a mux download holds
  the request open while segments download and ffmpeg runs. Platforms with
  short request timeouts will cut large downloads off.
- Free tiers usually have too little bandwidth, disk, and CPU for this.
- Datacenter IPs are more likely to be flagged by YouTube than a home
  connection. If a host gets bot-blocked, try another region/host, or use
  the optional cookies fallback with a spare account.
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

- Made-for-kids, live, private, and age-gated videos may fail. Ordinary
  public videos are the target.
- YouTube changes its clients from time to time. If downloads start failing,
  check the server logs first: every client attempt and probe result is
  logged, with the network error code.
- Only download videos you have the right to download.

## Security

Do not expose this API to the public internet without authentication. Anyone
who can reach it can make your server download videos, which uses your
bandwidth and can get your IP flagged. Bind to `127.0.0.1` or put it behind
your own auth/reverse proxy.

Never share your Google password or session cookies with anyone. If you use
the optional cookies fallback, use a spare account and keep `cookies.txt` on
your own machine only. It is listed in `.gitignore` so it is not committed
by accident.

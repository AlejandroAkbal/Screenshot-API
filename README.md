<p align='center'>
<img
  src='.github/art/icon.svg'
  alt='Icon' height='100'/>
</p>

<h1 align='center'>
    Screenshot API
</h1>

A fast, self-hosted API to capture clean website previews with built-in ad, tracker, cookie-banner, and popup blocking.

### Architecture

A lean [Fastify](https://fastify.dev/) server wrapping [microlinkhq/browserless](https://github.com/microlinkhq/browserless):

- **Warm shared Chromium** with isolated per-request incognito contexts and automatic zero-downtime browser recycling.
- **Built-in ad, tracker, cookie-banner, and popup blocking** via `@ghostery/adblocker-puppeteer` (EasyList, EasyPrivacy, Annoyances, HaGeZi Multi Pro), `@duckduckgo/autoconsent`, and overlay dismissal.
- **In-flight request deduplication** (identical concurrent requests share a single capture) and **bounded concurrency** to keep memory predictable.
- **SSRF and DNS-rebinding protection** via a built-in IP-pinning local proxy that blocks loopback, private, link-local, CGNAT, and internal targets across initial URLs, redirects, and subrequests.

### Endpoints

#### `GET /v1/status`

Returns `{ "status": "ok" }` with `Cache-Control: no-store`.

#### `GET /v1/capture`

| Parameter | Type | Default | Range / Values | Description |
| --- | --- | --- | --- | --- |
| `url` | string | required | `http://` or `https://` | Public website URL to capture |
| `width` | integer | `1024` | `1`–`4096` | Viewport width in pixels |
| `height` | integer | `768` | `1`–`4096` | Viewport height in pixels |
| `scale` | integer | `1` | `1`–`2` | Device scale factor |
| `timeout` | integer | `15` | `1`–`60` | Timeout in seconds |
| `delay` | integer | `0` | `0`–`5` | Extra delay after load in seconds |
| `mime_type` | string | `webp` | `jpeg`, `png`, `webp` | Output image format |
| `quality` | number | `0.8` | `0`–`1` | Image quality (lossy formats only) |

### Configuration

Copy `.env.example` to `.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP bind host |
| `ALLOWED_HOSTS` | `localhost` | Comma-separated CORS allowed origins |
| `MAX_CONCURRENCY` | `4` | Maximum simultaneous Chromium tabs (`1`–`16`) |
| `MAX_REQUESTS_PER_BROWSER` | `100` | Captures before warm-swapping Chromium (`10`–`10000`) |
| `CACHE_CONTROL` | `public, max-age=43200, s-maxage=604800, stale-while-revalidate=86400` | `Cache-Control` header on successful captures |
| `PUPPETEER_EXECUTABLE_PATH` | system Chromium | Path to Chromium binary |

### Docker & Automatic Updates (Watchtower)

Prebuilt images are published to GitHub Container Registry on every push to `main` and rebuilt weekly to refresh Chromium and adblock lists:

```bash
docker run -d --init \
  --name screenshot-api \
  -p 3000:3000 \
  ghcr.io/alejandroakbal/screenshot-api:latest
```

Or build locally:

```bash
docker build -t screenshot-api .
docker run --init -p 3000:3000 screenshot-api
```

### Development

Install dependencies and either download Puppeteer's Chrome binary or point `PUPPETEER_EXECUTABLE_PATH` to a local Chromium installation before running the live rendering tests or starting the server:

```bash
pnpm install
pnpm exec puppeteer browsers install chrome
# Or use system Chromium instead: export PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm start
```

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/art/icon-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/art/icon-light.svg" />
    <img src=".github/art/icon-light.svg" alt="Screenshot API logo" width="72" height="72" />
  </picture>
</p>

<h1 align="center">Screenshot API</h1>

<p align="center">
  Self-hosted website screenshot API in Docker (<code>ghcr.io/alejandroakbal/screenshot-api:latest</code>). Captures clean PNG, JPEG, and WebP previews 1.3x to 2.4x faster than cold-browser setups, with built-in ad blocking, automatic cookie-banner opt-out, warm Chromium pooling, and SSRF protection.
</p>

<p align="center">
  <a href="https://github.com/AlejandroAkbal/Screenshot-API/actions/workflows/ci-and-docker.yml">
    <img src="https://github.com/AlejandroAkbal/Screenshot-API/actions/workflows/ci-and-docker.yml/badge.svg" alt="CI and Docker status" />
  </a>
  <a href="https://github.com/users/AlejandroAkbal/packages/container/package/screenshot-api">
    <img src="https://img.shields.io/badge/ghcr.io-screenshot--api-2496ED?logo=docker&logoColor=white" alt="GitHub Container Registry image" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/AlejandroAkbal/Screenshot-API" alt="AGPL-3.0 License" />
  </a>
  <a href="package.json">
    <img src="https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white" alt="Node.js 24 or newer" />
  </a>
</p>

## Clean captures out of the box

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/art/before-after-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset=".github/art/before-after-light.png" />
    <img
      src=".github/art/before-after-light.png"
      alt="Side-by-side comparison of raw headless Chromium showing cookie consent modals and display ads versus clean website screenshots from Screenshot API on OneTrust and The Guardian"
      width="800"
    />
  </picture>
</p>

Both columns above were captured with the same Debian Chromium binary at `1024x640` (`scale=2`). Raw headless Chromium captures dimmed consent modals, floating privacy icons, and empty ad slots. Screenshot API removes them automatically before taking the screenshot.

## Quick start with Docker

Start the container with `--init` so zombie Chromium child processes are reaped cleanly:

```bash
docker run -d --init \
  --name screenshot-api \
  -p 3000:3000 \
  ghcr.io/alejandroakbal/screenshot-api:latest
```

Capture your first screenshot:

```bash
curl -fsS \
  "http://localhost:3000/v1/capture?url=https%3A%2F%2Fexample.com&width=1200&height=630&mime_type=webp" \
  -o preview.webp
```

### Docker Compose and automatic updates

Prebuilt images publish to GitHub Container Registry on every push to `main` and rebuild every Monday at `04:00 UTC` to pick up Debian Chromium security updates for Watchtower or similar updaters:

```yaml
services:
  screenshot-api:
    image: ghcr.io/alejandroakbal/screenshot-api:latest
    init: true
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      ALLOWED_HOSTS: "*"
      MAX_CONCURRENCY: "4"
      MAX_REQUESTS_PER_BROWSER: "100"
```

Or build from source:

```bash
docker build -t screenshot-api .
docker run --init -p 3000:3000 screenshot-api
```

## Self-hosted alternative to ScreenshotOne, Urlbox, Microlink, and Browserless

Most clean-preview features (ad blocking, cookie-banner opt-out, warm browser pooling, and SSRF protection) are either billed per render in hosted SaaS APIs or restricted to paid enterprise tiers.

| Tool | License / Pricing | Self-hosted Docker | Ad & tracker blocking | Cookie-banner opt-out | Warm browser pool | Built-in SSRF proxy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Screenshot API** | AGPL-3.0 (free) | Yes (`ghcr.io`) | Built-in (default on) | Built-in (default on) | Yes + request dedup | Yes (IP-pinning proxy) |
| **ScreenshotOne** | Paid SaaS (~$17+/mo) | No (cloud only) | Yes | Yes | Managed cloud | Managed cloud |
| **Urlbox** | Paid SaaS (~$19+/mo) | No (cloud only) | Yes (higher tiers) | Yes (higher tiers) | Managed cloud | Managed cloud |
| **Microlink API** | Freemium SaaS | No (OSS libs only) | Yes | Yes | Managed cloud | Managed cloud |
| **Browserless v2 (OSS)** | SSPL-1.0 / Commercial | Yes | Yes (`blockAds`) | Cloud / Enterprise only | Yes (general CDP) | Manual config |

**Honest tradeoff:** Paid cloud services include managed residential proxy rotation and anti-bot challenge solving. Choose a managed SaaS if you need to screenshot bot-walled sites at scale. Choose Screenshot API if you want fast, embed-safe, clean website previews on your own server with no per-screenshot fees.

## Benchmarks: warm Chromium pool vs. cold browser

Controlled A/B HTTP benchmarks comparing the previous cold-per-request NestJS/Puppeteer version against the current Fastify 5 + `microlinkhq/browserless` architecture, using the same Chromium 156 binary (median of 5 interleaved rounds):

| Workload | Cold browser (v1) | Screenshot API (v2) | Speedup |
| :--- | :--- | :--- | :--- |
| `installpwa.com` (`1200x630` JPEG) | 1,407 ms | 682 ms | 2.06x faster |
| `onetrust.com` (`1024x768` WebP) | 2,782 ms (banner kept) | 1,165 ms (banner removed) | 2.39x faster |
| `theguardian.com` (`1024x768` WebP) | 1,578 ms | 1,254 ms | 1.26x faster |
| 6 identical simultaneous requests | 3,051 ms | 1,341 ms | 2.28x faster (1 shared render) |
| Private IP target (`169.254.169.254`) | Allowed | 1.4 ms (`400`, `no-store`) | Blocked before launch |

Process-tree memory measured 870 MB RSS after 25 consecutive captures.

How the pool keeps latency low and memory bounded:

- **Warm shared Chromium:** One persistent Chromium process serves isolated per-request incognito contexts instead of cold-booting a browser on every call.
- **In-flight request deduplication:** Identical concurrent requests for the same normalized capture parameters share one render and receive the same image bytes.
- **Bounded concurrency:** `p-limit` caps active tabs at `MAX_CONCURRENCY` (default `4`, configurable up to `16`), so vertical scaling is a single environment variable change.
- **Zero-downtime recycling:** After `MAX_REQUESTS_PER_BROWSER` captures (default `100`), the pool warms a fresh Chromium process in the background, routes new requests to it, and closes the old process once active tabs finish. Crashed contexts retry once automatically.

## API reference

### `GET /v1/capture`

Captures a public webpage and returns the raw image binary (`Content-Disposition: inline`, cross-origin embed-safe headers). Unknown query parameters are rejected with `400`.

| Parameter | Type | Default | Range / Values | Description |
| :--- | :--- | :--- | :--- | :--- |
| `url` | string | required | `http://` or `https://` (max 2048 chars) | Public website URL to capture |
| `width` | integer | `1024` | `1` to `4096` | Viewport width in pixels |
| `height` | integer | `768` | `1` to `4096` | Viewport height in pixels |
| `scale` | integer | `1` | `1` to `2` | Device scale factor (`2` for Retina) |
| `timeout` | integer | `15` | `1` to `60` | Navigation timeout in seconds |
| `delay` | integer | `0` | `0` to `5` | Extra wait after page load in seconds |
| `mime_type` | string | `webp` | `jpeg`, `png`, `webp` | Output image format |
| `quality` | number | `0.8` | `0` to `1` | Compression quality (`jpeg` and `webp` only) |

#### Embed in HTML or Open Graph tags

Successful captures ship with embed-safe headers (`crossOriginResourcePolicy: false`) and CDN caching defaults (`public, max-age=43200, s-maxage=604800, stale-while-revalidate=86400`), so you can place a CDN like Cloudflare in front and link directly from web pages or social cards:

```html
<img
  src="https://your-screenshot-host.example/v1/capture?url=https%3A%2F%2Fexample.com&width=1200&height=630&mime_type=webp"
  alt="Website preview"
  width="1200"
  height="630"
  loading="lazy"
/>
```

#### Error responses

Error responses return JSON (`{ "statusCode", "error", "message" }`) with `Cache-Control: no-store` so failed captures and upstream error pages are never cached by a CDN:

| HTTP status | Error name | Cause |
| :--- | :--- | :--- |
| `400` | `ValidationError` / `SsrfError` | Invalid query parameter, unknown field, or disallowed private/internal target |
| `502` | `UpstreamHttpError` / `UpstreamNavigationError` | Target returned HTTP `>= 400` (or non-renderable `204`/`205`) or failed DNS/navigation |
| `504` | `CaptureTimeoutError` | Main navigation timed out before the page committed (if the document already committed with a renderable status, the capture may still return `200` with stalled subresources omitted) |
| `500` | `InternalServerError` | Unexpected capture failure |

### `GET /v1/status`

Healthcheck endpoint for Docker and reverse proxies. Returns `{ "status": "ok" }` with `Cache-Control: no-store`.

### `GET /robots.txt`

Serves `User-agent: * / Disallow: /` to stop search crawlers from triggering renders on your public endpoint.

## Ad blocking, cookie-banner opt-out, and popup dismissal

Powered by [microlinkhq/browserless](https://github.com/microlinkhq/browserless), every capture runs three cleanup layers automatically with no client flags required:

1. **Network and cosmetic ad blocking:** Uses a precompiled `@ghostery/adblocker-puppeteer` filter engine to block ad networks, trackers, and cosmetic annoyances before they download or inflate layout height.
2. **Automatic cookie-banner opt-out:** Injects `@duckduckgo/autoconsent` rules in an isolated world to reject or dismiss GDPR and CCPA consent dialogs automatically.
3. **Overlay dismissal:** Clears leftover floating banners, modals, and backdrop overlays that obscure page content.

## Security: SSRF and DNS-rebinding protection

Running a headless browser against untrusted URLs creates a Server-Side Request Forgery (SSRF) risk if the browser can reach internal services or cloud metadata endpoints.

Screenshot API routes all Chromium traffic through an internal IP-pinning proxy (`src/ssrf.ts`) backed by `PublicDnsResolver` and `ipaddr.js`:

- Validates every target hostname and resolved IP before opening a browser context and again on every HTTP redirect and subresource request.
- Blocks non-unicast IPv4 and IPv6 ranges: loopback (`127.0.0.0/8`, `::1`), RFC 1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local and cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), and multicast/reserved space.
- Blocks internal hostnames and suffixes (`localhost`, `metadata`, `metadata.google.internal`, `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, `.corp`).
- Connects directly to the validated IP address at the socket layer to prevent DNS-rebinding attacks between validation and fetch.

## Configuration

Copy `.env.example` to `.env` for local runs, or pass environment variables to Docker:

| Variable | Default | Range / Format | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | `3000` | `1` to `65535` | HTTP listen port |
| `HOST` | `0.0.0.0` | IP or hostname | HTTP bind address |
| `ALLOWED_HOSTS` | `localhost` | Comma-separated origins or `*` | CORS allowed origins |
| `MAX_CONCURRENCY` | `4` | `1` to `16` | Maximum simultaneous Chromium tabs |
| `MAX_REQUESTS_PER_BROWSER` | `100` | `10` to `10000` | Captures before warm-swapping Chromium |
| `CACHE_CONTROL` | `public, max-age=43200, s-maxage=604800, stale-while-revalidate=86400` | HTTP header string | `Cache-Control` header on `200` captures |
| `PUPPETEER_EXECUTABLE_PATH` | Unset locally (Puppeteer Chrome); `/usr/bin/chromium` in Docker | File path | Path to Chromium binary |

## Development

Requires Node.js `>=24` and `pnpm`. Install dependencies and either download Puppeteer's Chrome binary or point `PUPPETEER_EXECUTABLE_PATH` to a local Chromium binary before running the test suite:

```bash
pnpm install
pnpm exec puppeteer browsers install chrome
# Or use system Chromium: export PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm start
```

## Known limits

- **Strict anti-bot walls:** Standard headless Chromium does not bypass interactive anti-bot challenges such as Cloudflare Turnstile. Sites gated behind hard bot challenges will return the challenge screen or a `502`/`504` error.
- **Public pages only:** The API captures unauthenticated public HTTP/HTTPS pages. Logged-in sessions, custom cookies, and form automation are outside scope.
- **Viewport captures:** `GET /v1/capture` captures the requested `width` x `height` viewport rather than stitched full-page scrolling screenshots.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE).

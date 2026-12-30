import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'

function hasImageMagic(buf: Buffer, type: 'webp' | 'jpeg' | 'png'): boolean {
  if (buf.length < 100) return false
  if (type === 'webp') {
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  }
  if (type === 'jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8
  }
  return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
}

function readPngPixel(buf: Buffer, x: number, y: number): [number, number, number] {
  let offset = 8
  let width = 0
  let colorType = 0
  const idatChunks: Buffer[] = []
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      colorType = data[9]!
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = zlib.inflateSync(Buffer.concat(idatChunks))
  const decoded = Buffer.alloc(raw.length)
  for (let row = 0; row <= y; row++) {
    const rowStart = row * (stride + 1)
    const filter = raw[rowStart]!
    const outRow = row * stride
    const prevRow = (row - 1) * stride
    for (let i = 0; i < stride; i++) {
      const val = raw[rowStart + 1 + i]!
      const a = i >= bpp ? decoded[outRow + i - bpp]! : 0
      const b = row > 0 ? decoded[prevRow + i]! : 0
      const c = row > 0 && i >= bpp ? decoded[prevRow + i - bpp]! : 0
      let recon = val
      if (filter === 1) recon = (val + a) & 0xff
      else if (filter === 2) recon = (val + b) & 0xff
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        recon = (val + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
      }
      decoded[outRow + i] = recon
    }
  }
  const idx = y * stride + x * bpp
  return [decoded[idx]!, decoded[idx + 1]!, decoded[idx + 2]!]
}

describe('Screenshot API (HTTP contract & SSRF)', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = await createApp({ warmup: false })
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
  })

  it('GET /v1/status returns ok with no-store cache header', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/status' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('GET /robots.txt serves public/robots.txt', async () => {
    const res = await app.inject({ method: 'GET', url: '/robots.txt' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('Disallow: /')
  })

  it('rejects invalid, missing, out-of-range, and unknown query parameters', async () => {
    const invalidQueries = [
      '/v1/capture',
      '/v1/capture?url=not-a-url',
      '/v1/capture?url=file:///etc/passwd',
      '/v1/capture?url=https://example.com&width=99999',
      '/v1/capture?url=https://example.com&width=1024abc',
      '/v1/capture?url=https://example.com&scale=3',
      '/v1/capture?url=https://example.com&delay=9',
      '/v1/capture?url=https://example.com&mime_type=gif',
      '/v1/capture?url=https://example.com&quality=2',
      '/v1/capture?url=https://example.com&unknown_param=1'
    ]

    for (const url of invalidQueries) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, `expected 400 for ${url}`).toBe(400)
      expect(res.headers['cache-control']).toBe('no-store')
    }
  })

  it('blocks private, loopback, metadata, and CGNAT targets before launching a tab', async () => {
    const ssrfUrls = [
      'http://127.0.0.1:3000/v1/status',
      'http://localhost:3000/v1/status',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://service.internal/'
    ]

    for (const target of ssrfUrls) {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/capture?url=${encodeURIComponent(target)}`
      })
      expect(res.statusCode, `expected 400 for ${target}`).toBe(400)
      expect(res.headers['cache-control']).toBe('no-store')
    }
  })
})

describe('Screenshot API (live browser rendering)', () => {
  let app: FastifyInstance
  let fixtureServer: http.Server
  let fixtureOrigin: string
  let okHits = 0
  let etag304Hits = 0

  beforeAll(async () => {
    fixtureServer = http.createServer((req, res) => {
      if (req.url === '/ok') {
        okHits++
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><head><style>
          body { margin:0; background:#111827; color:#f9fafb; font-family:sans-serif; padding:48px; }
          .hero { background:#1f2937; padding:48px; border-radius:16px; min-height:500px; }
        </style></head><body><div class="hero"><h1>Rendered Fixture</h1><p>Capture OK</p></div></body></html>`)
        return
      }
      if (req.url === '/not-found') {
        res.writeHead(404, { 'content-type': 'text/html' })
        res.end('<h1>Not Found</h1>')
        return
      }
      if (req.url === '/server-error') {
        res.writeHead(500, { 'content-type': 'text/html' })
        res.end('<h1>Error</h1>')
        return
      }
      if (req.url === '/no-content') {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.url === '/download' || req.url === '/timeout-report') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="sample.bin"'
        })
        res.end(Buffer.from('binary-payload'))
        return
      }
      if (req.url === '/hang') {
        // Deliberately never respond to test timeout handling
        return
      }
      if (req.url === '/slow-first-byte') {
        const timer = setTimeout(() => {
          if (res.destroyed) return
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><html><body style="margin:0;background:#1e3a8a;color:#fff;padding:48px;font-family:sans-serif">
            <h1>Slow First Byte OK</h1><div style="height:400px;background:#3b82f6"></div></body></html>`)
        }, 4_000)
        res.on('close', () => clearTimeout(timer))
        return
      }
      if (req.url?.startsWith('/slow-asset')) {
        // Stalled subresource image
        return
      }
      if (req.url === '/slowimg') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#064e3b;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Committed With Slow Image</h1><img src="/slow-asset" width="100" height="100" /></body></html>`)
        return
      }
      if (req.url === '/partial') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.write(`<!doctype html><html><body style="margin:0;background:#7c2d12;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Partial Streamed Page</h1><div style="height:300px;background:#ea580c"></div>`)
        return
      }
      if (req.url === '/slowscript') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#1e293b;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Committed With Slow Async Script</h1><script async src="/slow-asset"></script></body></html>`)
        return
      }
      if (req.url === '/delayed-swatch.svg') {
        const timer = setTimeout(() => {
          if (res.destroyed) return
          res.writeHead(200, { 'content-type': 'image/svg+xml' })
          res.end('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#dc2626"/></svg>')
        }, 1_200)
        res.on('close', () => clearTimeout(timer))
        return
      }
      if (req.url === '/post-load-image') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#111827">
          <div id="slot" style="width:300px;height:300px;background:#374151"></div>
          <script>
            window.addEventListener('load', () => {
              setTimeout(() => {
                const img = document.createElement('img')
                img.width = 300
                img.height = 300
                img.src = '/delayed-swatch.svg'
                document.getElementById('slot').appendChild(img)
              }, 200)
            })
          </script></body></html>`)
        return
      }
      if (req.url === '/grey-placeholder.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#808080"/></svg>')
        return
      }
      if (new URL(req.url ?? '/', 'http://fixture').pathname === '/real-photo.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#dc2626"/></svg>')
        return
      }
      if (req.url === '/overlapping-placeholder') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#111827">
          <div style="position:relative;width:300px;height:300px">
            <img id="ph" src="/grey-placeholder.svg" width="300" height="300" style="position:absolute;inset:0;width:300px;height:300px" />
            <img src="/real-photo.svg" width="300" height="300" style="width:300px;height:300px" />
          </div>
          <script>
            window.addEventListener('load', () => {
              setTimeout(() => { document.getElementById('ph')?.remove() }, 600)
            })
          </script></body></html>`)
        return
      }
      if (req.url === '/client-redirect') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#808080">
          <h1>Redirecting...</h1>
          <script>
            window.addEventListener('load', () => {
              setTimeout(() => { window.location.replace('/overlapping-placeholder') }, 350)
            })
          </script></body></html>`)
        return
      }
      if (req.url === '/three-stalled') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#0f172a;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Three Stalled Assets</h1>
          <img src="/slow-asset?1" width="50" height="50" />
          <img src="/slow-asset?2" width="50" height="50" />
          <img src="/slow-asset?3" width="50" height="50" />
        </body></html>`)
        return
      }
      if (req.url === '/stacked-photos') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#111827">
          <div style="position:relative;width:300px;height:300px">
            <img src="/real-photo.svg?before" width="300" height="300" style="position:absolute;inset:0;width:300px;height:300px" />
            <img src="/real-photo.svg?after" width="300" height="300" style="position:absolute;inset:0;width:300px;height:300px" />
          </div></body></html>`)
        return
      }
      if (req.url === '/streamed-green.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.write('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300">')
        let tick = 0
        const interval = setInterval(() => {
          if (res.destroyed) {
            clearInterval(interval)
            return
          }
          tick++
          if (tick < 10) {
            res.write(`<!-- chunk ${tick} ${'x'.repeat(256)} -->`)
          } else {
            clearInterval(interval)
            res.end('<rect width="300" height="300" fill="#16a34a"/></svg>')
          }
        }, 550)
        res.on('close', () => clearInterval(interval))
        return
      }
      if (req.url === '/streamed-image') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#111827">
          <img src="/streamed-green.svg" width="300" height="300" /></body></html>`)
        return
      }
      if (req.url === '/post-load-stalled-image') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body style="margin:0;background:#1e293b;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Post-load Stalled Image</h1>
          <div id="slot" style="width:300px;height:300px"></div>
          <script>
            window.addEventListener('load', () => {
              setTimeout(() => {
                const img = document.createElement('img')
                img.width = 300
                img.height = 300
                img.src = '/slow-asset?post-load'
                document.getElementById('slot').appendChild(img)
              }, 100)
            })
          </script></body></html>`)
        return
      }
      if (req.url === '/etag-reload') {
        if (req.headers['if-none-match'] === '"v1"') {
          etag304Hits++
          res.writeHead(304, { etag: '"v1"', 'cache-control': 'no-cache' })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'seen=1; Path=/',
          etag: '"v1"',
          'cache-control': 'no-cache'
        })
        res.end(`<!doctype html><html><body style="margin:0;background:#0f766e;color:#fff;padding:48px;font-family:sans-serif">
          <h1>Revalidated Page</h1>
          <script>if (!sessionStorage.getItem('reloaded')) { sessionStorage.setItem('reloaded', '1'); location.reload(); }</script>
        </body></html>`)
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('fixture')
    })

    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve))
    const addr = fixtureServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Fixture server failed to listen')
    fixtureOrigin = `http://127.0.0.1:${addr.port}`

    app = await createApp({
      config: {
        allowPrivateTargets: true,
        maxConcurrency: 2
      }
    })
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()))
  })

  it('captures webp, jpeg, and png images with embed-safe headers and caching', async () => {
    for (const mimeType of ['webp', 'jpeg', 'png'] as const) {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/ok`)}&width=800&height=600&mime_type=${mimeType}&quality=0.8`
      })
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toBe(`image/${mimeType}`)
      expect(res.headers['content-disposition']).toBe('inline')
      expect(res.headers['cache-control']).toContain('s-maxage=')
      expect(res.headers['cross-origin-resource-policy']).toBeUndefined()
      expect(hasImageMagic(res.rawPayload, mimeType)).toBe(true)
    }
  })

  it('coalesces simultaneous identical requests into a single render', async () => {
    const before = okHits
    const url = `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/ok`)}&width=640&height=480&scale=2&mime_type=webp`
    const responses = await Promise.all([
      app.inject({ method: 'GET', url }),
      app.inject({ method: 'GET', url }),
      app.inject({ method: 'GET', url }),
      app.inject({ method: 'GET', url })
    ])

    for (const res of responses) {
      expect(res.statusCode).toBe(200)
      expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
      expect(res.rawPayload.equals(responses[0]!.rawPayload)).toBe(true)
    }
    expect(okHits - before).toBe(1)
  })

  it('returns 502 with no-store for HTTP 404, 500, 204, and file downloads', async () => {
    for (const route of ['/not-found', '/server-error', '/no-content', '/download', '/timeout-report']) {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}${route}`)}&timeout=5`
      })
      expect(res.statusCode, `expected 502 for ${route}`).toBe(502)
      expect(res.headers['cache-control']).toBe('no-store')
    }
  })

  it('returns 504 with no-store when upstream never responds', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/hang`)}&timeout=2`
    })
    expect(res.statusCode).toBe(504)
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('returns 502 with no-store on bad TLS, dropped TLS, and refused connections', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'screenshot-tls-'))
    const keyPath = path.join(tmpDir, 'key.pem')
    const certPath = path.join(tmpDir, 'cert.pem')
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1'
    ], { stdio: 'ignore' })

    const selfSignedServer = https.createServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<h1>Self-signed</h1>')
      }
    )
    const droppedTlsServer = net.createServer((socket) => {
      socket.destroy()
    })
    const unusedServer = net.createServer()

    await Promise.all([
      new Promise<void>((resolve) => selfSignedServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => droppedTlsServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => unusedServer.listen(0, '127.0.0.1', resolve))
    ])

    const selfSignedPort = (selfSignedServer.address() as net.AddressInfo).port
    const droppedTlsPort = (droppedTlsServer.address() as net.AddressInfo).port
    const closedPort = (unusedServer.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => unusedServer.close(() => resolve()))

    try {
      const targets = [
        `https://127.0.0.1:${selfSignedPort}/`,
        `https://127.0.0.1:${droppedTlsPort}/`,
        `https://127.0.0.1:${closedPort}/`
      ]
      for (const target of targets) {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/capture?url=${encodeURIComponent(target)}&timeout=5`
        })
        expect(res.statusCode, `expected 502 for ${target}`).toBe(502)
        expect(res.headers['cache-control']).toBe('no-store')
      }
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => selfSignedServer.close(() => resolve())),
        new Promise<void>((resolve) => droppedTlsServer.close(() => resolve()))
      ])
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('honors the full requested timeout for slow first-byte responses', async () => {
    // 4s TTFB exceeds 6s * 7/12 (3.5s) but fits cleanly within timeout=6s
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/slow-first-byte`)}&width=640&height=480&mime_type=webp&timeout=6`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
    expect(res.headers['cache-control']).toContain('s-maxage=')
  }, 15_000)

  it('still renders committed pages that have slow subresources or partial streaming bodies', async () => {
    for (const route of ['/slowimg', '/partial']) {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}${route}`)}&width=640&height=480&mime_type=webp&timeout=3`
      })
      expect(res.statusCode, `expected 200 for ${route}`).toBe(200)
      expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
    }
  }, 20_000)

  it('does not wait the full timeout when a single image or async script stalls', async () => {
    for (const route of ['/slowimg', '/slowscript']) {
      const started = Date.now()
      const res = await app.inject({
        method: 'GET',
        url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}${route}`)}&width=640&height=480&mime_type=webp&timeout=15`
      })
      const elapsed = Date.now() - started
      expect(res.statusCode, `expected 200 for ${route}`).toBe(200)
      expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
      expect(elapsed, `expected ${route} to finish well under 15s timeout`).toBeLessThan(8_000)
    }
  }, 25_000)

  it('waits for images inserted after load to finish painting before capture', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/post-load-image`)}&width=400&height=400&mime_type=png&timeout=10`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'png')).toBe(true)
    const [r, g, b] = readPngPixel(res.rawPayload, 150, 150)
    expect(r).toBeGreaterThan(180)
    expect(g).toBeLessThan(70)
    expect(b).toBeLessThan(70)
  }, 15_000)

  it('renders committed pages that revalidate with HTTP 304 on self-reload', async () => {
    const before304 = etag304Hits
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/etag-reload`)}&width=640&height=480&mime_type=webp&timeout=10`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
    expect(res.headers['cache-control']).toContain('s-maxage=')
    expect(etag304Hits - before304).toBeGreaterThanOrEqual(1)
  }, 15_000)

  it('waits for an overlapping placeholder image overlay to clear before capture', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/overlapping-placeholder`)}&width=400&height=400&mime_type=png&timeout=10`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'png')).toBe(true)
    const [r, g, b] = readPngPixel(res.rawPayload, 150, 150)
    expect(r).toBeGreaterThan(180)
    expect(g).toBeLessThan(70)
    expect(b).toBeLessThan(70)
  }, 15_000)

  it('still returns 200 when three or more subresources stall past timeout', async () => {
    const started = Date.now()
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/three-stalled`)}&width=640&height=480&mime_type=webp&timeout=4`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_500)
  }, 25_000)

  it('recaptures after a post-load client-side redirect settles its images', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/client-redirect`)}&width=400&height=400&mime_type=png&timeout=15`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'png')).toBe(true)
    const [r, g, b] = readPngPixel(res.rawPayload, 150, 150)
    expect(r).toBeGreaterThan(180)
    expect(g).toBeLessThan(70)
    expect(b).toBeLessThan(70)
  }, 20_000)

  it('does not stall on permanent stacked non-placeholder images', async () => {
    const started = Date.now()
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/stacked-photos`)}&width=400&height=400&mime_type=png&timeout=8`
    })
    const elapsed = Date.now() - started
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'png')).toBe(true)
    const [r, g, b] = readPngPixel(res.rawPayload, 150, 150)
    expect(r).toBeGreaterThan(180)
    expect(g).toBeLessThan(70)
    expect(b).toBeLessThan(70)
    expect(elapsed).toBeLessThan(3_500)
  }, 15_000)

  it('does not abort a slowly streaming image that keeps delivering body chunks', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/streamed-image`)}&width=400&height=400&mime_type=png&timeout=15`
    })
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'png')).toBe(true)
    const [r, g, b] = readPngPixel(res.rawPayload, 150, 150)
    expect(r).toBeLessThan(70)
    expect(g).toBeGreaterThan(130)
    expect(b).toBeLessThan(110)
  }, 25_000)

  it('stays well under timeout when an image inserted after load stalls', async () => {
    const started = Date.now()
    const res = await app.inject({
      method: 'GET',
      url: `/v1/capture?url=${encodeURIComponent(`${fixtureOrigin}/post-load-stalled-image`)}&width=400&height=400&mime_type=webp&timeout=15`
    })
    const elapsed = Date.now() - started
    expect(res.statusCode).toBe(200)
    expect(hasImageMagic(res.rawPayload, 'webp')).toBe(true)
    expect(elapsed).toBeLessThan(9_000)
  }, 25_000)
})

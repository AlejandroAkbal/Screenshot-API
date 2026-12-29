import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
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
      if (req.url === '/download') {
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
      if (req.url === '/slow-asset') {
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
    for (const route of ['/not-found', '/server-error', '/no-content', '/download']) {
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
})

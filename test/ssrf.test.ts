import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { SsrfError, UpstreamNavigationError } from '../src/errors.js'
import {
  PROXY_BLOCKED_HEADER,
  PublicDnsResolver,
  assertPublicUrl,
  createSafeProxy,
  isBlockedHostname,
  isPublicIp,
  type SafeProxy
} from '../src/ssrf.js'

describe('SSRF validation', () => {
  it('allows public unicast IPv4 and IPv6 addresses', () => {
    expect(isPublicIp('1.1.1.1')).toBe(true)
    expect(isPublicIp('93.184.216.34')).toBe(true)
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true)
  })

  it('blocks loopback, private, link-local, CGNAT, and mapped IPv6 addresses', () => {
    const blocked = [
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:100.64.0.1'
    ]

    for (const ip of blocked) {
      expect(isPublicIp(ip), `expected ${ip} to be blocked`).toBe(false)
    }
  })

  it('blocks local and internal hostnames', () => {
    const blocked = [
      'localhost',
      'LOCALHOST.',
      'api.localhost',
      'printer.local',
      'service.internal',
      'metadata.google.internal',
      'router.home.arpa'
    ]

    for (const host of blocked) {
      expect(isBlockedHostname(host), `expected ${host} to be blocked`).toBe(true)
    }
    expect(isBlockedHostname('example.com')).toBe(false)
  })

  it('rejects non-HTTP schemes and private IP URLs in assertPublicUrl', async () => {
    const resolver = new PublicDnsResolver()
    const badUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://example.com',
      'http://127.0.0.1:3000/v1/status',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost/',
      'http://db.internal/'
    ]

    for (const url of badUrls) {
      await expect(assertPublicUrl(url, resolver, false)).rejects.toBeInstanceOf(SsrfError)
    }
  })

  it('retries once on transient DNS failure and coalesces simultaneous lookups for the same host', async () => {
    let calls = 0
    const resolver = new PublicDnsResolver(async () => {
      calls++
      if (calls === 1) {
        throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
      }
      return [{ address: '93.184.216.34', family: 4 }]
    })

    const [a, b, c] = await Promise.all([
      resolver.resolveAll('transient.example', false),
      resolver.resolveAll('transient.example', false),
      resolver.resolveAll('transient.example', false)
    ])

    expect(calls).toBe(2)
    expect(a).toEqual([{ address: '93.184.216.34', family: 4 }])
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('reports persistent DNS failures as 502 UpstreamNavigationError instead of SSRF blocked', async () => {
    let calls = 0
    const resolver = new PublicDnsResolver(async () => {
      calls++
      throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
    })

    await expect(assertPublicUrl('https://flaky.example/', resolver, false)).rejects.toBeInstanceOf(
      UpstreamNavigationError
    )
    expect(calls).toBe(2)
  })
})

describe('SafeProxy', () => {
  let proxy: SafeProxy | undefined

  afterEach(async () => {
    if (proxy) {
      await proxy.close()
      proxy = undefined
    }
  })

  it('blocks HTTP proxy requests to loopback and cloud metadata IPs', async () => {
    proxy = await createSafeProxy({ allowPrivateTargets: false })
    const proxyUrl = new URL(proxy.url)

    const status = await new Promise<{ code: number; blockedHeader: string | undefined }>((resolve, reject) => {
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          method: 'GET',
          path: 'http://169.254.169.254/latest/meta-data/',
          headers: { host: '169.254.169.254' }
        },
        (res) => {
          res.resume()
          resolve({
            code: res.statusCode ?? 0,
            blockedHeader: res.headers[PROXY_BLOCKED_HEADER] as string | undefined
          })
        }
      )
      req.on('error', reject)
      req.end()
    })

    expect(status.code).toBe(403)
    expect(status.blockedHeader).toBe('1')
    expect(proxy.wasRecentlyBlocked('169.254.169.254')).toBe(true)
  })

  it('blocks HTTPS CONNECT tunnels to private and CGNAT IPs', async () => {
    proxy = await createSafeProxy({ allowPrivateTargets: false })
    const proxyUrl = new URL(proxy.url)

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
        socket.write('CONNECT 100.64.0.1:443 HTTP/1.1\r\nHost: 100.64.0.1:443\r\n\r\n')
      })
      let data = ''
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8')
      })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })

    expect(rawResponse).toContain('403 Forbidden')
    expect(proxy.wasRecentlyBlocked('100.64.0.1')).toBe(true)
  })

  it('closes the downstream response when an upstream HTTP body truncates prematurely', async () => {
    const truncatedUpstream = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhi')
      })
    })
    await new Promise<void>((resolve) => truncatedUpstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (truncatedUpstream.address() as net.AddressInfo).port

    try {
      proxy = await createSafeProxy({ allowPrivateTargets: true })
      const proxyUrl = new URL(proxy.url)

      const aborted = await new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Downstream response hung after upstream truncation')), 3000)
        const req = http.request(
          {
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port),
            method: 'GET',
            path: `http://127.0.0.1:${upstreamPort}/truncated`,
            headers: { host: `127.0.0.1:${upstreamPort}` }
          },
          (res) => {
            res.resume()
            res.on('error', () => {
              clearTimeout(timer)
              resolve(true)
            })
            res.on('close', () => {
              clearTimeout(timer)
              resolve(!res.complete)
            })
          }
        )
        req.on('error', () => {
          clearTimeout(timer)
          resolve(true)
        })
        req.end()
      })

      expect(aborted).toBe(true)
    } finally {
      await new Promise<void>((resolve) => truncatedUpstream.close(() => resolve()))
    }
  })

  it('destroys open CONNECT tunnels so proxy.close() resolves promptly', async () => {
    const tunnelTarget = net.createServer((socket) => {
      socket.resume()
    })
    await new Promise<void>((resolve) => tunnelTarget.listen(0, '127.0.0.1', resolve))
    const targetPort = (tunnelTarget.address() as net.AddressInfo).port

    let client: net.Socket | undefined
    try {
      proxy = await createSafeProxy({ allowPrivateTargets: true })
      const proxyUrl = new URL(proxy.url)

      client = await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
          socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`)
        })
        socket.once('data', (chunk) => {
          if (chunk.toString('utf8').includes('200 Connection Established')) {
            resolve(socket)
          } else {
            reject(new Error(`Unexpected CONNECT response: ${chunk.toString('utf8')}`))
          }
        })
        socket.once('error', reject)
      })
      client.on('error', () => {})

      await Promise.race([
        proxy.close(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('proxy.close() hung with open CONNECT tunnel')), 2000)
        )
      ])
      proxy = undefined
    } finally {
      client?.destroy()
      await new Promise<void>((resolve) => tunnelTarget.close(() => resolve()))
    }
  })

  it('fails over across multiple resolved addresses when the first address is unreachable', async () => {
    const okServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('slow-connect-ok')
    })
    await new Promise<void>((resolve) => okServer.listen(0, '127.0.0.1', resolve))
    const okPort = (okServer.address() as net.AddressInfo).port

    class MultiAddressResolver extends PublicDnsResolver {
      override async resolveAll() {
        return [
          { address: '192.0.2.1', family: 4 as const },
          { address: '127.0.0.1', family: 4 as const }
        ]
      }
    }

    try {
      proxy = await createSafeProxy({
        allowPrivateTargets: true,
        resolver: new MultiAddressResolver()
      })
      const proxyUrl = new URL(proxy.url)

      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port),
            method: 'GET',
            path: `http://slow-dual.test:${okPort}/`,
            headers: { host: `slow-dual.test:${okPort}` }
          },
          (res) => {
            let text = ''
            res.on('data', (chunk) => {
              text += chunk.toString('utf8')
            })
            res.on('end', () => resolve(text))
          }
        )
        req.on('error', reject)
        req.end()
      })

      expect(body).toBe('slow-connect-ok')
    } finally {
      await new Promise<void>((resolve) => okServer.close(() => resolve()))
    }
  }, 15_000)

  it('keeps idle upstream connections open past 30s to support up to 60s capture timeouts', async () => {
    const slowUpstream = http.createServer((_req, res) => {
      const timer = setTimeout(() => {
        if (res.destroyed) return
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('slow-31s-ok')
      }, 31_000)
      res.on('close', () => clearTimeout(timer))
    })
    await new Promise<void>((resolve) => slowUpstream.listen(0, '127.0.0.1', resolve))
    const slowPort = (slowUpstream.address() as net.AddressInfo).port

    try {
      proxy = await createSafeProxy({ allowPrivateTargets: true })
      const proxyUrl = new URL(proxy.url)

      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port),
            method: 'GET',
            path: `http://127.0.0.1:${slowPort}/slow`,
            headers: { host: `127.0.0.1:${slowPort}` }
          },
          (res) => {
            let text = ''
            res.on('data', (chunk) => {
              text += chunk.toString('utf8')
            })
            res.on('end', () => resolve(text))
          }
        )
        req.on('error', reject)
        req.end()
      })

      expect(body).toBe('slow-31s-ok')
    } finally {
      await new Promise<void>((resolve) => slowUpstream.close(() => resolve()))
    }
  }, 45_000)

  it('returns 502 without marking the host blocked when DNS fails in the proxy', async () => {
    const failingResolver = new PublicDnsResolver(async () => {
      throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
    })
    proxy = await createSafeProxy({ allowPrivateTargets: false, resolver: failingResolver })
    const proxyUrl = new URL(proxy.url)

    const status = await new Promise<{ code: number; blockedHeader: string | undefined }>((resolve, reject) => {
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          method: 'GET',
          path: 'http://dns-fail.example/',
          headers: { host: 'dns-fail.example' }
        },
        (res) => {
          res.resume()
          resolve({
            code: res.statusCode ?? 0,
            blockedHeader: res.headers[PROXY_BLOCKED_HEADER] as string | undefined
          })
        }
      )
      req.on('error', reject)
      req.end()
    })

    expect(status.code).toBe(502)
    expect(status.blockedHeader).toBeUndefined()
    expect(proxy.wasRecentlyBlocked('dns-fail.example')).toBe(false)
  })

  it('bounds slow shared DNS lookups with a deadline while coalescing concurrent callers', async () => {
    let calls = 0
    let releaseLookup: (() => void) | undefined
    const slowResolver = new PublicDnsResolver(async () => {
      calls++
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve
        })
        return [{ address: '93.184.216.34', family: 4 }]
      }
      return [{ address: '93.184.216.34', family: 4 }]
    }, 150)

    const started = Date.now()
    const results = await Promise.allSettled([
      slowResolver.resolveAll('slow-dns.example', false),
      slowResolver.resolveAll('slow-dns.example', false)
    ])
    const elapsed = Date.now() - started

    expect(calls).toBe(1)
    expect(elapsed).toBeLessThan(1_000)
    for (const r of results) {
      expect(r.status).toBe('rejected')
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(UpstreamNavigationError)
      }
    }

    releaseLookup?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const resolved = await slowResolver.resolveAll('slow-dns.example', false)
    expect(resolved).toEqual([{ address: '93.184.216.34', family: 4 }])
  })

  it('survives a client TCP reset during slow DNS in CONNECT and HTTP handlers without crashing', async () => {
    let lookupStarted: (() => void) | undefined
    let releaseLookup: (() => void) | undefined
    let lookupCalls = 0
    const slowResolver = new PublicDnsResolver(async (hostname) => {
      lookupCalls++
      if (hostname === 'slow.example.com') {
        lookupStarted?.()
        await new Promise<void>((resolve) => {
          releaseLookup = resolve
        })
      }
      return [{ address: '93.184.216.34', family: 4 }]
    })

    proxy = await createSafeProxy({ allowPrivateTargets: false, resolver: slowResolver })
    const proxyUrl = new URL(proxy.url)

    const waitForLookup = new Promise<void>((resolve) => {
      lookupStarted = resolve
    })

    // Open a CONNECT tunnel and hard-reset the client socket while DNS is still in flight
    const connectClient = net.connect(Number(proxyUrl.port), proxyUrl.hostname)
    connectClient.on('error', () => {})
    await new Promise<void>((resolve) => connectClient.once('connect', resolve))
    connectClient.write('CONNECT slow.example.com:443 HTTP/1.1\r\nHost: slow.example.com:443\r\n\r\n')
    await waitForLookup
    connectClient.resetAndDestroy()

    // Also test a client TCP reset on an early-rejected CONNECT request
    const blockedClient = net.connect(Number(proxyUrl.port), proxyUrl.hostname)
    blockedClient.on('error', () => {})
    await new Promise<void>((resolve) => blockedClient.once('connect', resolve))
    blockedClient.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n')
    blockedClient.resetAndDestroy()

    // Also test a client TCP reset during slow DNS on plain HTTP proxy requests
    const httpClient = net.connect(Number(proxyUrl.port), proxyUrl.hostname)
    httpClient.on('error', () => {})
    await new Promise<void>((resolve) => httpClient.once('connect', resolve))
    httpClient.write('GET http://slow.example.com/ HTTP/1.1\r\nHost: slow.example.com\r\n\r\n')
    await new Promise((resolve) => setTimeout(resolve, 50))
    httpClient.resetAndDestroy()

    // Release DNS lookup after all resets and confirm proxy stays alive for subsequent requests
    await new Promise((resolve) => setTimeout(resolve, 50))
    releaseLookup?.()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(lookupCalls).toBeGreaterThanOrEqual(1)

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          method: 'GET',
          path: 'http://127.0.0.1:80/',
          headers: { host: '127.0.0.1:80' }
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(403)
  })
})

import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import { pipeline, type Duplex } from 'node:stream'
import ipaddr from 'ipaddr.js'
import { SsrfError, UpstreamNavigationError } from './errors.js'

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata', 'metadata.google.internal'])
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.corp']
const DNS_CACHE_TTL_MS = 10_000
const DNS_CACHE_MAX_ENTRIES = 512
const BLOCK_LOG_TTL_MS = 10_000
const CONNECT_ATTEMPT_TIMEOUT_MS = 3_000
const DNS_RETRY_DELAY_MS = 100
const DNS_LOOKUP_DEADLINE_MS = 5_000
// Must exceed max capture timeout (60s) + max delay (5s) + post-navigation grace (15s)
const UPSTREAM_IDLE_TIMEOUT_MS = 90_000

export const PROXY_BLOCKED_HEADER = 'x-screenshot-proxy-blocked'

export interface ResolvedAddress {
  address: string
  family: 4 | 6
}

export interface SafeProxy {
  url: string
  wasRecentlyBlocked(hostname: string): boolean
  close(): Promise<void>
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

export function isPublicIp(rawIp: string): boolean {
  const cleaned = stripBrackets(rawIp.trim())
  if (!cleaned || cleaned.includes('%')) return false
  if (!ipaddr.isValid(cleaned)) return false
  try {
    const parsed = ipaddr.process(cleaned)
    return parsed.range() === 'unicast'
  } catch {
    return false
  }
}

export function isBlockedHostname(hostname: string): boolean {
  const normalized = stripBrackets(hostname.trim()).toLowerCase().replace(/\.+$/, '')
  if (!normalized) return true
  if (BLOCKED_HOSTNAMES.has(normalized)) return true
  return BLOCKED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

interface CacheEntry {
  expiresAt: number
  addresses: ResolvedAddress[]
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const entries = await dns.lookup(hostname, { all: true, verbatim: true })
  return entries.map((entry) => ({
    address: entry.address,
    family: entry.family as 4 | 6
  }))
}

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UpstreamNavigationError(message)), ms)
      timer.unref()
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export class PublicDnsResolver {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<ResolvedAddress[]>>()

  constructor(
    private readonly lookupFn: DnsLookupFn = defaultDnsLookup,
    private readonly lookupDeadlineMs: number = DNS_LOOKUP_DEADLINE_MS
  ) {}

  private async lookupWithRetry(normalized: string): Promise<ResolvedAddress[]> {
    let addresses: ResolvedAddress[]
    try {
      addresses = await this.lookupFn(normalized)
    } catch {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, DNS_RETRY_DELAY_MS)
        timer.unref()
      })
      try {
        addresses = await this.lookupFn(normalized)
      } catch {
        throw new UpstreamNavigationError('Failed to resolve target hostname')
      }
    }

    if (addresses.length === 0) {
      throw new UpstreamNavigationError('Target hostname resolved to no addresses')
    }

    if (this.cache.size >= DNS_CACHE_MAX_ENTRIES) {
      this.cache.clear()
    }
    this.cache.set(normalized, { expiresAt: Date.now() + DNS_CACHE_TTL_MS, addresses })
    return addresses
  }

  async resolveAll(hostname: string, allowPrivate: boolean): Promise<ResolvedAddress[]> {
    const cleaned = stripBrackets(hostname.trim())
    if (!cleaned) throw new SsrfError('Empty target hostname')

    const ipVersion = net.isIP(cleaned)
    if (ipVersion !== 0) {
      if (!allowPrivate && !isPublicIp(cleaned)) {
        throw new SsrfError()
      }
      return [{ address: cleaned, family: ipVersion as 4 | 6 }]
    }

    const normalized = cleaned.toLowerCase().replace(/\.+$/, '')
    if (!allowPrivate && isBlockedHostname(normalized)) {
      throw new SsrfError()
    }

    const now = Date.now()
    const cached = this.cache.get(normalized)
    let addresses: ResolvedAddress[]

    if (cached && cached.expiresAt > now) {
      addresses = cached.addresses
    } else {
      let pending = this.inFlight.get(normalized)
      if (!pending) {
        pending = this.lookupWithRetry(normalized).finally(() => {
          if (this.inFlight.get(normalized) === pending) {
            this.inFlight.delete(normalized)
          }
        })
        pending.catch(() => {})
        this.inFlight.set(normalized, pending)
      }
      addresses = await withDeadline(pending, this.lookupDeadlineMs, 'DNS lookup timed out')
    }

    if (!allowPrivate) {
      for (const entry of addresses) {
        if (!isPublicIp(entry.address)) {
          throw new SsrfError()
        }
      }
    }

    // Prefer IPv4 first while keeping all validated addresses for Happy Eyeballs fallback
    return [...addresses].sort((a, b) => a.family - b.family)
  }
}

function pinnedLookup(addresses: ResolvedAddress[]): net.LookupFunction {
  return (_hostname, options, callback) => {
    if (typeof options === 'object' && options?.all) {
      callback(null, addresses)
      return
    }
    const first = addresses[0]
    if (!first) {
      callback(new Error('No validated addresses available'), '', 4)
      return
    }
    callback(null, first.address, first.family)
  }
}

export async function assertPublicUrl(
  rawUrl: string,
  resolver: PublicDnsResolver,
  allowPrivate: boolean
): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SsrfError('Invalid URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfError('Only http and https URLs are allowed')
  }

  await resolver.resolveAll(parsed.hostname, allowPrivate)
}

function parseConnectTarget(authority: string): { host: string; port: number } | null {
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']')
    if (closeBracket === -1) return null
    const host = authority.slice(1, closeBracket)
    const portStr = authority.slice(closeBracket + 2)
    const port = Number.parseInt(portStr, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const sep = authority.lastIndexOf(':')
  if (sep === -1) return null
  const host = authority.slice(0, sep)
  const port = Number.parseInt(authority.slice(sep + 1), 10)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

export async function createSafeProxy(options: {
  allowPrivateTargets?: boolean
  resolver?: PublicDnsResolver
} = {}): Promise<SafeProxy> {
  const allowPrivate = options.allowPrivateTargets ?? false
  const resolver = options.resolver ?? new PublicDnsResolver()
  const blockedHosts = new Map<string, number>()
  const openTunnelSockets = new Set<Duplex>()
  const upstreamAgent = new http.Agent({
    keepAlive: false,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS
  })
  let closed = false

  const trackTunnelSocket = (socket: Duplex) => {
    if (closed) {
      socket.destroy()
      return
    }
    openTunnelSockets.add(socket)
    socket.once('close', () => {
      openTunnelSockets.delete(socket)
    })
  }

  const markBlocked = (hostname: string) => {
    const key = stripBrackets(hostname).toLowerCase().replace(/\.+$/, '')
    const now = Date.now()
    for (const [k, exp] of blockedHosts) {
      if (exp <= now) blockedHosts.delete(k)
    }
    blockedHosts.set(key, now + BLOCK_LOG_TTL_MS)
  }

  const wasRecentlyBlocked = (hostname: string): boolean => {
    const key = stripBrackets(hostname).toLowerCase().replace(/\.+$/, '')
    const exp = blockedHosts.get(key)
    if (!exp) return false
    if (exp <= Date.now()) {
      blockedHosts.delete(key)
      return false
    }
    return true
  }

  const server = http.createServer(async (req, res) => {
    let upstream: http.ClientRequest | null = null
    const destroyUpstream = () => {
      if (upstream && !upstream.destroyed) upstream.destroy()
    }
    req.on('error', destroyUpstream)
    res.on('error', destroyUpstream)
    res.on('close', () => {
      if (!res.writableEnded) destroyUpstream()
    })

    if (!req.url) {
      res.writeHead(400).end('Bad Request')
      return
    }

    let targetUrl: URL
    try {
      targetUrl = new URL(req.url)
    } catch {
      res.writeHead(400).end('Bad Request')
      return
    }

    if (targetUrl.protocol !== 'http:') {
      res.writeHead(403, { [PROXY_BLOCKED_HEADER]: '1' }).end('Forbidden')
      return
    }

    const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.writeHead(400).end('Bad Request')
      return
    }

    let addresses: ResolvedAddress[]
    try {
      addresses = await resolver.resolveAll(targetUrl.hostname, allowPrivate)
    } catch (error) {
      if (closed || res.destroyed) return
      if (error instanceof SsrfError) {
        markBlocked(targetUrl.hostname)
        res.writeHead(403, { [PROXY_BLOCKED_HEADER]: '1' }).end('Forbidden')
        return
      }
      res.writeHead(502).end('Bad Gateway')
      return
    }

    if (closed || req.destroyed || res.destroyed) return

    const headers: http.OutgoingHttpHeaders = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    headers.host = targetUrl.host

    const upstreamReq = http.request(
      {
        hostname: targetUrl.hostname,
        lookup: pinnedLookup(addresses),
        port,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
        agent: upstreamAgent
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.on('close', () => {
          if (!upstreamRes.complete && !res.destroyed) {
            res.destroy()
          }
        })
        pipeline(upstreamRes, res, (err) => {
          if (err && !res.destroyed) {
            res.destroy()
          }
        })
      }
    )

    upstream = upstreamReq
    upstreamReq.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
      upstreamReq.destroy(new Error('Upstream HTTP request timed out'))
    })

    upstreamReq.on('error', () => {
      if (!res.destroyed && !res.headersSent) res.writeHead(502).end('Bad Gateway')
      else if (!res.destroyed) res.destroy()
    })

    req.pipe(upstreamReq)
  })

  server.on('connect', async (req, clientSocket, head) => {
    let upstream: net.Socket | null = null
    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
      if (upstream && !upstream.destroyed) upstream.destroy()
    }
    const endClient = (response: string) => {
      if (!clientSocket.destroyed && clientSocket.writable) {
        clientSocket.end(response)
      } else if (!clientSocket.destroyed) {
        clientSocket.destroy()
      }
    }

    clientSocket.on('error', cleanup)
    clientSocket.on('close', () => {
      if (upstream && !upstream.destroyed) upstream.destroy()
    })

    if (closed) {
      cleanup()
      return
    }
    trackTunnelSocket(clientSocket)

    const parsed = req.url ? parseConnectTarget(req.url) : null
    if (!parsed) {
      endClient('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    let addresses: ResolvedAddress[]
    try {
      addresses = await resolver.resolveAll(parsed.host, allowPrivate)
    } catch (error) {
      if (error instanceof SsrfError) {
        markBlocked(parsed.host)
        endClient(
          `HTTP/1.1 403 Forbidden\r\n${PROXY_BLOCKED_HEADER}: 1\r\nConnection: close\r\n\r\n`
        )
        return
      }
      endClient('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      return
    }

    if (closed || clientSocket.destroyed) {
      cleanup()
      return
    }

    if (clientSocket instanceof net.Socket) clientSocket.setNoDelay(true)
    const upstreamSocket = net.connect({
      host: parsed.host,
      port: parsed.port,
      lookup: pinnedLookup(addresses),
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
      noDelay: true
    })
    upstream = upstreamSocket
    trackTunnelSocket(upstreamSocket)

    let established = false
    upstreamSocket.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, cleanup)
    upstreamSocket.on('error', () => {
      if (!established) {
        endClient('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      if (established) cleanup()
    })
    upstreamSocket.on('close', () => {
      if (!clientSocket.destroyed && !clientSocket.writableEnded) clientSocket.destroy()
    })

    upstreamSocket.on('connect', () => {
      if (clientSocket.destroyed) {
        upstreamSocket.destroy()
        return
      }
      established = true
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local SSRF protection proxy')
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    wasRecentlyBlocked,
    close: () =>
      new Promise<void>((resolve) => {
        closed = true
        for (const socket of openTunnelSockets) {
          socket.destroy()
        }
        openTunnelSockets.clear()
        upstreamAgent.destroy()
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

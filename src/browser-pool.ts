import { createRequire } from 'node:module'
import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer'
import pLimit from 'p-limit'
import type { CaptureQuery } from './schema.js'
import { CaptureTimeoutError, SsrfError, UpstreamHttpError } from './errors.js'
import { PROXY_BLOCKED_HEADER, type SafeProxy } from './ssrf.js'

const require = createRequire(import.meta.url)

interface BrowserlessContext {
  withPage<TArgs extends unknown[], TResult>(
    fn: (page: Page, goto: unknown) => (...args: TArgs) => Promise<TResult>,
    opts?: { timeout?: number }
  ): (...args: TArgs) => Promise<TResult>
  destroyContext(): Promise<void>
}

interface BrowserlessInstance {
  browser(): Promise<unknown>
  createContext(opts?: { retry?: number; timeout?: number }): Promise<BrowserlessContext>
  close(): Promise<void>
}

interface BrowserlessFactory {
  (opts: Record<string, unknown>): BrowserlessInstance
  driver: {
    defaultArgs: string[]
  }
}

type CreateScreenshotFactory = (opts: {
  goto: unknown
}) => (page: Page) => (url: string, opts: Record<string, unknown>) => Promise<Buffer | Uint8Array>

const createBrowserless = require('browserless') as BrowserlessFactory
const createScreenshot = require('@browserless/screenshot') as CreateScreenshotFactory
const CONTEXT_DESTROY_TIMEOUT_MS = 5_000

interface BrowserSlot {
  instance: BrowserlessInstance
  active: number
  completed: number
  retiring: boolean
  closing?: Promise<void>
}

export interface BrowserPoolOptions {
  proxy: SafeProxy
  maxConcurrency: number
  maxRequestsPerBrowser: number
  executablePath?: string
}

interface PageCaptureOutcome {
  buffer: Buffer
  mainStatus?: number
  proxyBlocked: boolean
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || error.message.toLowerCase().includes('timed out')
}

function extractHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname
  } catch {
    return null
  }
}

function captureKey(params: CaptureQuery): string {
  return [
    params.url,
    params.width,
    params.height,
    params.scale,
    params.timeout,
    params.delay,
    params.mime_type,
    params.quality
  ].join('\0')
}

export class BrowserPool {
  private readonly limit: ReturnType<typeof pLimit>
  private readonly inFlight = new Map<string, Promise<Buffer>>()
  private readonly retiredSlots = new Set<BrowserSlot>()
  private currentSlot: BrowserSlot | null = null
  private swapping: Promise<void> | null = null
  private closed = false

  constructor(private readonly options: BrowserPoolOptions) {
    this.limit = pLimit(options.maxConcurrency)
  }

  private createSlot(): BrowserSlot {
    const args = [
      ...createBrowserless.driver.defaultArgs.filter((arg) => arg !== '--use-angle=gl'),
      `--proxy-server=${this.options.proxy.url}`,
      '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--mute-audio',
      '--use-fake-ui-for-media-stream'
    ]

    const instance = createBrowserless({
      executablePath: this.options.executablePath,
      args,
      timeout: 60_000
    })

    return { instance, active: 0, completed: 0, retiring: false }
  }

  private ensureCurrentSlot(): BrowserSlot {
    if (this.closed) {
      throw new Error('Browser pool is closed')
    }
    if (!this.currentSlot) {
      this.currentSlot = this.createSlot()
    }
    return this.currentSlot
  }

  warmup(): void {
    if (this.closed) return
    const slot = this.ensureCurrentSlot()
    void slot.instance.browser().catch(() => {
      // Launch errors surface on the next real capture request
    })
  }

  private closeIfDrained(slot: BrowserSlot): void {
    if (!slot.retiring || slot.active > 0 || slot === this.currentSlot) return
    if (slot.closing) return
    slot.closing = slot.instance
      .close()
      .catch(() => {})
      .finally(() => {
        this.retiredSlots.delete(slot)
      })
  }

  private triggerRecycle(oldSlot: BrowserSlot): void {
    if (this.closed || this.swapping || oldSlot !== this.currentSlot) return
    oldSlot.retiring = true
    this.retiredSlots.add(oldSlot)

    const replacement = this.createSlot()
    this.swapping = replacement.instance
      .browser()
      .then(() => {
        if (this.closed) {
          return replacement.instance.close().catch(() => {})
        }
        if (this.currentSlot === oldSlot) {
          this.currentSlot = replacement
        }
        this.closeIfDrained(oldSlot)
      })
      .catch(() => {
        oldSlot.retiring = false
        this.retiredSlots.delete(oldSlot)
        return replacement.instance.close().catch(() => {})
      })
      .finally(() => {
        this.swapping = null
      })
  }

  capture(params: CaptureQuery): Promise<Buffer> {
    const key = captureKey(params)
    const existing = this.inFlight.get(key)
    if (existing) return existing

    const promise = this.limit(() => this.executeCapture(params)).finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key)
      }
    })

    this.inFlight.set(key, promise)
    return promise
  }

  private async executeCapture(params: CaptureQuery): Promise<Buffer> {
    const slot = this.ensureCurrentSlot()
    slot.active++

    const timeoutMs = params.timeout * 1000
    let context: BrowserlessContext | undefined

    try {
      context = await slot.instance.createContext({ retry: 1, timeout: timeoutMs })
      const runShot = context.withPage(
        (page, goto) => {
          const take = createScreenshot({ goto })(page)
          return async (url: string, opts: Record<string, unknown>): Promise<PageCaptureOutcome> => {
            let mainStatus: number | undefined
            let proxyBlocked = false

            const onResponse = (response: HTTPResponse) => {
              if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) {
                return
              }
              if (response.headers()[PROXY_BLOCKED_HEADER] === '1') {
                proxyBlocked = true
              }
              mainStatus = response.status()
            }

            const onRequestFailed = (request: HTTPRequest) => {
              if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) {
                return
              }
              const host = extractHostname(request.url())
              if (host && this.options.proxy.wasRecentlyBlocked(host)) {
                proxyBlocked = true
              }
            }

            page.on('response', onResponse)
            page.on('requestfailed', onRequestFailed)

            try {
              const raw = await take(url, opts)
              const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
              return { buffer, mainStatus, proxyBlocked }
            } catch (error) {
              if (proxyBlocked) {
                throw new SsrfError('Blocked navigation to disallowed network address')
              }
              if (mainStatus !== undefined && mainStatus >= 400) {
                throw new UpstreamHttpError(mainStatus)
              }
              throw error
            } finally {
              page.off('response', onResponse)
              page.off('requestfailed', onRequestFailed)
            }
          }
        },
        { timeout: timeoutMs }
      )

      const screenshotOpts: Record<string, unknown> = {
        viewport: {
          width: params.width,
          height: params.height,
          deviceScaleFactor: params.scale
        },
        type: params.mime_type,
        adblock: true,
        animations: false,
        waitUntil: 'auto',
        codeScheme: false,
        timeout: timeoutMs
      }

      if (params.mime_type !== 'png') {
        screenshotOpts.quality = Math.round(params.quality * 100)
      }
      if (params.delay > 0) {
        screenshotOpts.waitForTimeout = params.delay * 1000
      }

      const outcome = await runShot(params.url, screenshotOpts)

      if (outcome.proxyBlocked) {
        throw new SsrfError('Blocked navigation to disallowed network address')
      }
      if (outcome.mainStatus !== undefined && outcome.mainStatus >= 400) {
        throw new UpstreamHttpError(outcome.mainStatus)
      }

      return outcome.buffer
    } catch (error) {
      if (error instanceof SsrfError || error instanceof UpstreamHttpError) {
        throw error
      }
      const targetHost = extractHostname(params.url)
      if (targetHost && this.options.proxy.wasRecentlyBlocked(targetHost)) {
        throw new SsrfError('Blocked navigation to disallowed network address')
      }
      if (isTimeoutError(error)) {
        throw new CaptureTimeoutError()
      }
      throw error
    } finally {
      let teardownTimedOut = false
      if (context) {
        let timer: NodeJS.Timeout | undefined
        try {
          teardownTimedOut = await Promise.race([
            context.destroyContext().then(
              () => false,
              () => false
            ),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(true), CONTEXT_DESTROY_TIMEOUT_MS)
              timer.unref()
            })
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      slot.active--
      slot.completed++
      if (teardownTimedOut || slot.completed >= this.options.maxRequestsPerBrowser) {
        this.triggerRecycle(slot)
      }
      this.closeIfDrained(slot)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.swapping) {
      await this.swapping.catch(() => {})
    }
    const slots = new Set<BrowserSlot>(this.retiredSlots)
    if (this.currentSlot) slots.add(this.currentSlot)
    this.currentSlot = null
    await Promise.all([...slots].map((slot) => slot.instance.close().catch(() => {})))
    this.retiredSlots.clear()
  }
}

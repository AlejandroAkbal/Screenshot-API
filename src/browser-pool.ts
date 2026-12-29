import { createRequire } from 'node:module'
import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer'
import pLimit from 'p-limit'
import type { CaptureQuery } from './schema.js'
import {
  CaptureTimeoutError,
  SsrfError,
  UpstreamHttpError,
  UpstreamNavigationError
} from './errors.js'
import { PROXY_BLOCKED_HEADER, type SafeProxy } from './ssrf.js'

const require = createRequire(import.meta.url)

interface GotoResult {
  response?: HTTPResponse
  device?: unknown
  error?: unknown
}

type BrowserlessGoto = ((page: Page, opts: Record<string, unknown>) => Promise<GotoResult>) &
  Record<string, unknown>

interface BrowserlessContext {
  withPage<TArgs extends unknown[], TResult>(
    fn: (page: Page, goto: BrowserlessGoto) => (...args: TArgs) => Promise<TResult>,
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
  goto: BrowserlessGoto
}) => (page: Page) => (url: string, opts: Record<string, unknown>) => Promise<Buffer | Uint8Array>

const createBrowserless = require('browserless') as BrowserlessFactory
const createScreenshot = require('@browserless/screenshot') as CreateScreenshotFactory
const CONTEXT_DESTROY_TIMEOUT_MS = 5_000
const POST_NAVIGATION_GRACE_MS = 5_000
const POST_LOAD_IMAGE_WAIT_MS = 3_000
const BROWSER_DEFAULT_TIMEOUT_MS = 75_000
// @browserless/goto allocates timeout * (2/3) * (7/8) = 7/12 to navigation; scale so navigation gets the full requested timeout.
const GOTO_TIMEOUT_DIVISOR = 7 / 12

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
  const msg = error.message.toLowerCase()
  return error.name === 'TimeoutError' || msg.includes('timed out') || msg.includes('timeout')
}

function isCommittedHttpUrl(rawUrl: string): boolean {
  return rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
}

function isRenderableStatus(status: number | undefined): status is number {
  return (
    status !== undefined &&
    ((status >= 200 && status < 300 && status !== 204 && status !== 205) || status === 304)
  )
}

async function waitForPendingViewportImages(page: Page, maxWaitMs: number): Promise<void> {
  if (maxWaitMs <= 0) return

  let timer: NodeJS.Timeout | undefined
  try {
    const waitPromise = page
      .evaluate(async (budgetMs: number) => {
        const viewW = window.innerWidth || document.documentElement.clientWidth
        const viewH = window.innerHeight || document.documentElement.clientHeight
        const pending: HTMLImageElement[] = []

        for (const el of document.querySelectorAll('img:not([aria-hidden="true"])')) {
          if (!(el instanceof HTMLImageElement)) continue
          const rect = el.getBoundingClientRect()
          if (rect.width < 16 || rect.height < 16) continue
          if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= viewH || rect.left >= viewW) {
            continue
          }
          const style = window.getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden') continue

          if (!el.complete) {
            if (el.loading === 'lazy') {
              el.loading = 'eager'
            }
            pending.push(el)
          }
        }

        if (pending.length === 0) return

        await new Promise<void>((resolve) => {
          let remaining = pending.length
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(deadline)
            resolve()
          }
          const deadline = setTimeout(finish, budgetMs)
          const onDone = (img: HTMLImageElement) => {
            const finalize = () => {
              remaining -= 1
              if (remaining <= 0) finish()
            }
            if (img.naturalWidth > 0 && typeof img.decode === 'function') {
              img.decode().then(finalize, finalize)
            } else {
              finalize()
            }
          }

          for (const img of pending) {
            if (img.complete) {
              onDone(img)
              continue
            }
            const handle = () => {
              img.removeEventListener('load', handle)
              img.removeEventListener('error', handle)
              onDone(img)
            }
            img.addEventListener('load', handle, { once: true })
            img.addEventListener('error', handle, { once: true })
          }
        })

        // Flush framework onLoad updates and compositor paint before capturing
        await new Promise<void>((resolve) => {
          const fallback = setTimeout(resolve, 100)
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              clearTimeout(fallback)
              resolve()
            })
          )
        })
      }, maxWaitMs)
      .catch(() => {})

    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxWaitMs + 250)
      timer.unref()
    })

    await Promise.race([waitPromise, timeoutPromise])
  } catch {
    // Best-effort readiness wait; ignore transient context/navigation teardown errors
  } finally {
    if (timer) clearTimeout(timer)
  }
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
      timeout: BROWSER_DEFAULT_TIMEOUT_MS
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
    const delayMs = params.delay * 1000
    const overallTimeoutMs = timeoutMs + delayMs + POST_NAVIGATION_GRACE_MS
    const gotoBudgetMs = Math.ceil(timeoutMs / GOTO_TIMEOUT_DIVISOR)
    let context: BrowserlessContext | undefined

    try {
      context = await slot.instance.createContext({ retry: 1, timeout: overallTimeoutMs })
      const runShot = context.withPage(
        (page, rawGoto) => {
          return async (url: string, opts: Record<string, unknown>): Promise<PageCaptureOutcome> => {
            let mainStatus: number | undefined
            let proxyBlocked = false
            let navFailureText: string | undefined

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
              navFailureText = request.failure()?.errorText || navFailureText
            }

            const assertNavigationCommitted = (
              targetPage: Page,
              status: number | undefined,
              navError: unknown,
              elapsedMs: number
            ) => {
              if (proxyBlocked) {
                throw new SsrfError('Blocked navigation to disallowed network address')
              }
              if (status !== undefined && (status >= 400 || status === 204 || status === 205)) {
                throw new UpstreamHttpError(status)
              }

              const committed = isCommittedHttpUrl(targetPage.url())
              const timedOut = isTimeoutError(navError) || elapsedMs - delayMs >= timeoutMs - 250

              if (committed && isRenderableStatus(status)) {
                if (navError && !timedOut) {
                  const message = navError instanceof Error ? navError.message : 'Navigation failed'
                  throw new UpstreamNavigationError(message)
                }
                return
              }

              if (navError && !isTimeoutError(navError)) {
                const message = navError instanceof Error ? navError.message : 'Navigation failed'
                throw new UpstreamNavigationError(message)
              }
              if (navFailureText && !(navFailureText === 'net::ERR_ABORTED' && timedOut)) {
                throw new UpstreamNavigationError(`Navigation failed: ${navFailureText}`)
              }
              if (timedOut) {
                throw new CaptureTimeoutError()
              }
              if (status !== undefined) {
                throw new UpstreamHttpError(status)
              }
              throw new UpstreamNavigationError('Upstream site did not return a renderable page')
            }

            const wrappedGoto: BrowserlessGoto = Object.assign(
              async (targetPage: Page, gotoOpts: Record<string, unknown>): Promise<GotoResult> => {
                const navStartedAt = Date.now()
                targetPage.setDefaultNavigationTimeout(timeoutMs)

                const result = await rawGoto(targetPage, {
                  ...gotoOpts,
                  timeout: gotoBudgetMs
                })

                const finalStatus = result.response?.status() ?? mainStatus
                const elapsedMs = Date.now() - navStartedAt
                assertNavigationCommitted(targetPage, finalStatus, result.error, elapsedMs)

                const remainingImageWaitMs = Math.min(
                  Math.max(0, timeoutMs + delayMs - elapsedMs),
                  POST_LOAD_IMAGE_WAIT_MS
                )
                await waitForPendingViewportImages(targetPage, remainingImageWaitMs)

                return result
              },
              rawGoto
            )

            const take = createScreenshot({ goto: wrappedGoto })(page)

            page.on('response', onResponse)
            page.on('requestfailed', onRequestFailed)

            try {
              const raw = await take(url, opts)
              const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
              return { buffer, mainStatus, proxyBlocked }
            } catch (error) {
              if (
                error instanceof SsrfError ||
                error instanceof UpstreamHttpError ||
                error instanceof UpstreamNavigationError ||
                error instanceof CaptureTimeoutError
              ) {
                throw error
              }
              if (proxyBlocked) {
                throw new SsrfError('Blocked navigation to disallowed network address')
              }
              if (mainStatus !== undefined && (mainStatus >= 400 || mainStatus === 204 || mainStatus === 205)) {
                throw new UpstreamHttpError(mainStatus)
              }
              throw error
            } finally {
              page.off('response', onResponse)
              page.off('requestfailed', onRequestFailed)
            }
          }
        },
        { timeout: overallTimeoutMs }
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
        waitUntil: 'networkidle2',
        codeScheme: false,
        timeout: timeoutMs
      }

      if (params.mime_type !== 'png') {
        screenshotOpts.quality = Math.round(params.quality * 100)
      }
      if (params.delay > 0) {
        screenshotOpts.waitForTimeout = delayMs
      }

      const outcome = await runShot(params.url, screenshotOpts)

      if (outcome.proxyBlocked) {
        throw new SsrfError('Blocked navigation to disallowed network address')
      }
      if (!isRenderableStatus(outcome.mainStatus)) {
        throw outcome.mainStatus !== undefined
          ? new UpstreamHttpError(outcome.mainStatus)
          : new UpstreamNavigationError('Upstream site did not return a renderable page')
      }

      return outcome.buffer
    } catch (error) {
      if (
        error instanceof SsrfError ||
        error instanceof UpstreamHttpError ||
        error instanceof UpstreamNavigationError ||
        error instanceof CaptureTimeoutError
      ) {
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

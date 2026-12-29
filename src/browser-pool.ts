import { createRequire } from 'node:module'
import type { Frame, HTTPRequest, HTTPResponse, Page } from 'puppeteer'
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
const POST_NAVIGATION_GRACE_MS = 15_000
const POST_LOAD_IMAGE_WAIT_MS = 6_000
const STALLED_SUBRESOURCE_IDLE_MS = 3_500
const BROWSER_DEFAULT_TIMEOUT_MS = 90_000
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

function isContextDestroyedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message.toLowerCase()
  return (
    msg.includes('execution context was destroyed') ||
    msg.includes('cannot find context') ||
    msg.includes('frame was detached') ||
    msg.includes('inspected target navigated')
  )
}

async function waitForViewportImagesReady(page: Page, maxWaitMs: number): Promise<boolean> {
  const deadlineAt = Date.now() + Math.max(0, maxWaitMs)

  while (true) {
    const remainingMs = Math.max(0, deadlineAt - Date.now())
    let timer: NodeJS.Timeout | undefined
    let navDestroyed = false
    let ready: boolean

    try {
      const evalPromise = page
        .evaluate(async (budgetMs: number) => {
          const deadline = performance.now() + budgetMs
          const timeLeft = () => Math.max(0, deadline - performance.now())
          let didWait = false

          if (document.readyState !== 'complete') {
            if (timeLeft() <= 0) return false
            didWait = true
            await new Promise<void>((resolve) => {
              let settled = false
              const finish = () => {
                if (settled) return
                settled = true
                clearTimeout(loadTimer)
                window.removeEventListener('load', finish)
                resolve()
              }
              const loadTimer = setTimeout(finish, timeLeft())
              window.addEventListener('load', finish, { once: true })
              if (document.readyState === 'complete') finish()
            })
          }

          const isVisible = (el: HTMLElement): boolean => {
            let node: HTMLElement | null = el
            while (node) {
              const style = window.getComputedStyle(node)
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number.parseFloat(style.opacity) <= 0.05
              ) {
                return false
              }
              node = node.parentElement
            }
            return true
          }

          const getViewportImages = (): Array<{ el: HTMLImageElement; rect: DOMRect }> => {
            const viewW = window.innerWidth || document.documentElement.clientWidth
            const viewH = window.innerHeight || document.documentElement.clientHeight
            const items: Array<{ el: HTMLImageElement; rect: DOMRect }> = []
            for (const el of document.querySelectorAll('img:not([aria-hidden="true"])')) {
              if (!(el instanceof HTMLImageElement)) continue
              const rect = el.getBoundingClientRect()
              if (rect.width < 16 || rect.height < 16) continue
              if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= viewH || rect.left >= viewW) {
                continue
              }
              if (!isVisible(el)) continue
              items.push({ el, rect })
            }
            return items
          }

          // Detect SSR placeholder overlays (two distinct images stacked on the same box, e.g. BBC/Next.js)
          const hasOverlappingPlaceholder = (
            imgs: Array<{ el: HTMLImageElement; rect: DOMRect }>
          ): boolean => {
            for (let i = 0; i < imgs.length; i++) {
              const a = imgs[i]!
              if (a.rect.width < 32 || a.rect.height < 32) continue
              const srcA = a.el.currentSrc || a.el.getAttribute('src') || ''
              for (let j = i + 1; j < imgs.length; j++) {
                const b = imgs[j]!
                if (b.rect.width < 32 || b.rect.height < 32) continue
                if (
                  Math.abs(a.rect.left - b.rect.left) <= 8 &&
                  Math.abs(a.rect.top - b.rect.top) <= 8 &&
                  Math.abs(a.rect.width - b.rect.width) <= 8 &&
                  Math.abs(a.rect.height - b.rect.height) <= 8
                ) {
                  const srcB = b.el.currentSrc || b.el.getAttribute('src') || ''
                  if (srcA !== srcB) return true
                }
              }
            }
            return false
          }

          let iterations = 0
          while (++iterations <= 60) {
            const imgs = getViewportImages()
            const pending: HTMLImageElement[] = []

            for (const { el } of imgs) {
              if (!el.complete) {
                if (el.loading === 'lazy') {
                  el.loading = 'eager'
                }
                pending.push(el)
              }
            }

            if (pending.length > 0) {
              if (timeLeft() <= 0) return false
              didWait = true
              await new Promise<void>((resolve) => {
                let remaining = pending.length
                let settled = false
                const finish = () => {
                  if (settled) return
                  settled = true
                  clearTimeout(pendingTimer)
                  resolve()
                }
                const pendingTimer = setTimeout(finish, timeLeft())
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
              continue
            }

            if (hasOverlappingPlaceholder(imgs)) {
              if (timeLeft() <= 0) return false
              didWait = true
              await new Promise<void>((resolve) => {
                let settled = false
                const finish = () => {
                  if (settled) return
                  settled = true
                  clearTimeout(obsTimer)
                  observer.disconnect()
                  resolve()
                }
                const observer = new MutationObserver(() => {
                  if (!hasOverlappingPlaceholder(getViewportImages())) finish()
                })
                observer.observe(document.documentElement, {
                  subtree: true,
                  childList: true,
                  attributes: true,
                  attributeFilter: ['src', 'srcset', 'style', 'class', 'hidden']
                })
                const obsTimer = setTimeout(finish, Math.min(100, timeLeft()))
              })
              continue
            }

            break
          }

          if (didWait) {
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
          }

          return document.readyState === 'complete'
        }, remainingMs)
        .catch((error: unknown) => {
          if (isContextDestroyedError(error)) {
            navDestroyed = true
            return false
          }
          return true
        })

      const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), remainingMs + 250)
        timer.unref()
      })

      ready = await Promise.race([evalPromise, timeoutPromise])
    } catch {
      return true
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (!navDestroyed) return ready
    if (maxWaitMs <= 0) return false

    const pauseMs = Math.min(150, Math.max(0, deadlineAt - Date.now()))
    if (pauseMs <= 0) return false
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, pauseMs)
      t.unref()
    })
  }
}

function armStalledSubresourceGuard(
  page: Page,
  idleMs: number
): { disarm: () => void; wasTriggered: () => boolean } {
  const inFlight = new Set<HTTPRequest>()
  let dclFired = false
  let loadFired = false
  let disarmed = false
  let triggered = false
  let timer: NodeJS.Timeout | undefined

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const schedule = () => {
    clearTimer()
    if (disarmed || !dclFired || loadFired) return
    if (inFlight.size === 0 || inFlight.size > 2) return
    timer = setTimeout(() => {
      if (disarmed || !dclFired || loadFired) return
      if (inFlight.size === 0 || inFlight.size > 2) return
      triggered = true
      disarm()
      void page
        .createCDPSession()
        .then((cdp) =>
          cdp
            .send('Page.stopLoading')
            .catch(() => {})
            .finally(() => cdp.detach().catch(() => {}))
        )
        .catch(() => {})
    }, idleMs)
    timer.unref()
  }

  const onDcl = () => {
    dclFired = true
    schedule()
  }
  const onLoad = () => {
    loadFired = true
    disarm()
  }
  const onFrameNavigated = (frame: Frame) => {
    if (frame !== page.mainFrame()) return
    dclFired = false
    loadFired = false
    clearTimer()
  }
  const onRequest = (req: HTTPRequest) => {
    inFlight.add(req)
    schedule()
  }
  const onResponse = () => {
    schedule()
  }
  const onRequestDone = (req: HTTPRequest) => {
    inFlight.delete(req)
    schedule()
  }

  const disarm = () => {
    if (disarmed) return
    disarmed = true
    clearTimer()
    page.off('domcontentloaded', onDcl)
    page.off('load', onLoad)
    page.off('framenavigated', onFrameNavigated)
    page.off('request', onRequest)
    page.off('response', onResponse)
    page.off('requestfinished', onRequestDone)
    page.off('requestfailed', onRequestDone)
  }

  page.on('domcontentloaded', onDcl)
  page.on('load', onLoad)
  page.on('framenavigated', onFrameNavigated)
  page.on('request', onRequest)
  page.on('response', onResponse)
  page.on('requestfinished', onRequestDone)
  page.on('requestfailed', onRequestDone)

  return { disarm, wasTriggered: () => triggered }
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
            let navStartedAt = Date.now()
            let stalledGuardTriggered = false
            let mainFrameNavCount = 0

            const onResponse = (response: HTTPResponse) => {
              if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) {
                return
              }
              if (response.headers()[PROXY_BLOCKED_HEADER] === '1') {
                proxyBlocked = true
              }
              mainStatus = response.status()
            }

            const onMainFrameNavigated = (frame: Frame) => {
              if (frame === page.mainFrame()) {
                mainFrameNavCount++
              }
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
                navStartedAt = Date.now()
                stalledGuardTriggered = false
                targetPage.setDefaultNavigationTimeout(timeoutMs)

                const stalledGuard = armStalledSubresourceGuard(
                  targetPage,
                  STALLED_SUBRESOURCE_IDLE_MS
                )
                const disarmStalledGuard = () => {
                  if (stalledGuard.wasTriggered()) stalledGuardTriggered = true
                  stalledGuard.disarm()
                }
                const origWaitUntilAuto =
                  typeof gotoOpts.waitUntilAuto === 'function'
                    ? (gotoOpts.waitUntilAuto as (
                        p: Page,
                        ctx?: { response?: HTTPResponse; timeout?: number }
                      ) => Promise<unknown>)
                    : undefined

                let ranAutoReady = false
                const wrappedWaitUntilAuto = origWaitUntilAuto
                  ? async (
                      autoPage: Page,
                      ctx?: { response?: HTTPResponse; timeout?: number }
                    ) => {
                      disarmStalledGuard()
                      const status = ctx?.response?.status() ?? mainStatus
                      if (proxyBlocked || !isCommittedHttpUrl(autoPage.url()) || !isRenderableStatus(status)) {
                        return
                      }
                      ranAutoReady = true
                      for (let pass = 0; pass < 2; pass++) {
                        const elapsedMs = Date.now() - navStartedAt
                        const remainingImageWaitMs =
                          stalledGuardTriggered || elapsedMs >= timeoutMs - 500
                            ? 0
                            : Math.min(
                                Math.max(0, timeoutMs + delayMs - elapsedMs),
                                POST_LOAD_IMAGE_WAIT_MS
                              )
                        await waitForViewportImagesReady(autoPage, remainingImageWaitMs)
                        const navBefore = mainFrameNavCount
                        const autoBudget =
                          elapsedMs >= timeoutMs - 500
                            ? Math.min(ctx?.timeout ?? 1_500, 1_500)
                            : ctx?.timeout
                        await origWaitUntilAuto(autoPage, { ...ctx, timeout: autoBudget })

                        // If a late client-side redirect (e.g. geo-redirect) happened during capture
                        // or the viewport is still settling with budget left, wait and recapture once.
                        const afterElapsedMs = Date.now() - navStartedAt
                        if (
                          pass === 1 ||
                          stalledGuardTriggered ||
                          afterElapsedMs >= timeoutMs - 500
                        ) {
                          break
                        }
                        if (mainFrameNavCount === navBefore && (await waitForViewportImagesReady(autoPage, 0))) {
                          break
                        }
                      }
                    }
                  : undefined

                let result: GotoResult
                try {
                  result = await rawGoto(targetPage, {
                    ...gotoOpts,
                    ...(wrappedWaitUntilAuto ? { waitUntilAuto: wrappedWaitUntilAuto } : {}),
                    timeout: gotoBudgetMs
                  })
                } finally {
                  disarmStalledGuard()
                }

                const finalStatus = result.response?.status() ?? mainStatus
                const elapsedMs = Date.now() - navStartedAt
                assertNavigationCommitted(targetPage, finalStatus, result.error, elapsedMs)

                if (!ranAutoReady) {
                  const remainingImageWaitMs = Math.min(
                    Math.max(0, timeoutMs + delayMs - elapsedMs),
                    POST_LOAD_IMAGE_WAIT_MS
                  )
                  await waitForViewportImagesReady(targetPage, remainingImageWaitMs)
                }

                return result
              },
              rawGoto
            )

            const take = createScreenshot({ goto: wrappedGoto })(page)

            page.on('response', onResponse)
            page.on('requestfailed', onRequestFailed)
            page.on('framenavigated', onMainFrameNavigated)

            try {
              const raw = await take(url, {
                ...opts,
                isPageReady: async ({ page: readyPage, isWhite }: { page: Page; isWhite: boolean }) => {
                  if (isWhite) return false
                  if (stalledGuardTriggered || Date.now() - navStartedAt >= timeoutMs - 500) {
                    return true
                  }
                  return waitForViewportImagesReady(readyPage, 0)
                }
              })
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
              page.off('framenavigated', onMainFrameNavigated)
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
        waitUntil: 'auto',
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

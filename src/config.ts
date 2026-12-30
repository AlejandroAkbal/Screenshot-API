export interface AppConfig {
  port: number
  host: string
  allowedHosts: string[]
  maxConcurrency: number
  maxRequestsPerBrowser: number
  cacheControl: string
  executablePath?: string
  allowPrivateTargets: boolean
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const allowedHosts = env.ALLOWED_HOSTS
    ? env.ALLOWED_HOSTS.split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : ['localhost']

  return {
    port: parseBoundedInt(env.PORT, 3000, 1, 65535),
    host: env.HOST || '0.0.0.0',
    allowedHosts,
    maxConcurrency: parseBoundedInt(env.MAX_CONCURRENCY, 4, 1, 16),
    maxRequestsPerBrowser: parseBoundedInt(env.MAX_REQUESTS_PER_BROWSER, 100, 10, 10_000),
    cacheControl:
      env.CACHE_CONTROL || 'public, max-age=43200, s-maxage=604800, stale-while-revalidate=86400',
    executablePath: env.PUPPETEER_EXECUTABLE_PATH || undefined,
    allowPrivateTargets: false
  }
}

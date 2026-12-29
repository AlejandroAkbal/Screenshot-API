import { createApp } from './app.js'
import { loadConfig } from './config.js'

const SHUTDOWN_TIMEOUT_MS = 10_000

try {
  process.loadEnvFile()
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error
  }
}

const config = loadConfig()
const app = await createApp({ config })

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  app.log.info({ signal }, 'Shutting down gracefully')

  let timer: NodeJS.Timeout | undefined
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Shutdown timed out')), SHUTDOWN_TIMEOUT_MS)
      timer.unref()
    })
    await Promise.race([app.close(), deadline])
    process.exit(0)
  } catch (error) {
    app.log.error(error, 'Error during shutdown')
    process.exit(1)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

process.once('SIGINT', () => void shutdown('SIGINT'))
process.once('SIGTERM', () => void shutdown('SIGTERM'))

await app.listen({ port: config.port, host: config.host })

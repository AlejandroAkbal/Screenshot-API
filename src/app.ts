import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyCors from '@fastify/cors'
import fastifyHelmet from '@fastify/helmet'
import fastifyStatic from '@fastify/static'
import { type AppConfig, loadConfig } from './config.js'
import { captureQuerySchema } from './schema.js'
import { AppError, ValidationError } from './errors.js'
import { PublicDnsResolver, assertPublicUrl, createSafeProxy } from './ssrf.js'
import { BrowserPool } from './browser-pool.js'

export interface CreateAppOptions {
  config?: Partial<AppConfig>
  warmup?: boolean
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const config: AppConfig = {
    ...loadConfig(),
    ...options.config
  }

  const resolver = new PublicDnsResolver()
  const proxy = await createSafeProxy({
    allowPrivateTargets: config.allowPrivateTargets,
    resolver
  })
  const pool = new BrowserPool({
    proxy,
    maxConcurrency: config.maxConcurrency,
    maxRequestsPerBrowser: config.maxRequestsPerBrowser,
    executablePath: config.executablePath
  })

  if (options.warmup !== false) {
    pool.warmup()
  }

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test'
  })

  await app.register(fastifyStatic, {
    root: path.join(process.cwd(), 'public')
  })

  await app.register(fastifyHelmet, {
    crossOriginResourcePolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false
  })

  await app.register(fastifyCors, {
    origin: config.allowedHosts.includes('*') ? true : config.allowedHosts,
    credentials: true
  })

  app.get('/v1/status', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { status: 'ok' }
  })

  app.get('/v1/capture', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')

    const parsed = captureQuerySchema.safeParse(request.query)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'query'}: ${issue.message}`)
        .join('; ')
      throw new ValidationError(detail)
    }

    const query = parsed.data
    await assertPublicUrl(query.url, resolver, config.allowPrivateTargets)

    const buffer = await pool.capture(query)

    reply
      .header('Cache-Control', config.cacheControl)
      .header('Content-Disposition', 'inline')
      .type(`image/${query.mime_type}`)

    return buffer
  })

  app.setErrorHandler((error, _request, reply) => {
    reply.header('Cache-Control', 'no-store')

    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        statusCode: error.statusCode,
        error: error.name,
        message: error.message
      })
    }

    app.log.error(error, 'Unhandled capture error')
    return reply.status(500).send({
      statusCode: 500,
      error: 'InternalServerError',
      message: 'Failed to capture screenshot'
    })
  })

  app.addHook('onClose', async () => {
    await pool.close()
    await proxy.close()
  })

  return app
}

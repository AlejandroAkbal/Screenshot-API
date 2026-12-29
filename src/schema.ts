import { z } from 'zod'

const INT_RE = /^-?\d+$/
const NUM_RE = /^-?(?:\d+\.?\d*|\.\d+)$/

function queryInt(min: number, max: number, defaultValue: number) {
  return z
    .union([z.number(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return defaultValue
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!INT_RE.test(trimmed)) {
          ctx.addIssue({ code: 'custom', message: 'Must be an integer' })
          return z.NEVER
        }
        return Number.parseInt(trimmed, 10)
      }
      return value
    })
    .pipe(z.number().int().min(min).max(max))
}

function queryFloat(min: number, max: number, defaultValue: number) {
  return z
    .union([z.number(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return defaultValue
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!NUM_RE.test(trimmed)) {
          ctx.addIssue({ code: 'custom', message: 'Must be a number' })
          return z.NEVER
        }
        return Number.parseFloat(trimmed)
      }
      return value
    })
    .pipe(z.number().finite().min(min).max(max))
}

export const captureQuerySchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1, 'url is required')
      .max(2048, 'url is too long')
      .refine((raw) => {
        try {
          const parsed = new URL(raw)
          return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
        } catch {
          return false
        }
      }, 'url must be a valid http or https URL'),
    width: queryInt(1, 4096, 1024),
    height: queryInt(1, 4096, 768),
    scale: queryInt(1, 2, 1),
    timeout: queryInt(1, 60, 15),
    delay: queryInt(0, 5, 0),
    mime_type: z.enum(['jpeg', 'png', 'webp']).default('webp'),
    quality: queryFloat(0, 1, 0.8)
  })
  .strict()

export type CaptureQuery = z.infer<typeof captureQuerySchema>

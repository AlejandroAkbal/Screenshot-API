export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message)
    this.name = new.target.name
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(400, message)
  }
}

export class SsrfError extends AppError {
  constructor(message = 'Target URL resolves to a disallowed network address') {
    super(400, message)
  }
}

export class UpstreamHttpError extends AppError {
  constructor(public readonly upstreamStatus: number) {
    super(502, `Upstream site responded with HTTP ${upstreamStatus}`)
  }
}

export class CaptureTimeoutError extends AppError {
  constructor(message = 'Screenshot capture timed out') {
    super(504, message)
  }
}

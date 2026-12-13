import { Test, TestingModule } from '@nestjs/testing'
import { ConfigModule } from '@nestjs/config'
import {
  BadRequestException,
  CallHandler,
  Controller,
  ExecutionContext,
  Get,
  HttpException,
  Request,
  UseInterceptors
} from '@nestjs/common'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import request from 'supertest'
import { firstValueFrom, throwError } from 'rxjs'
import { EmptyDataError, HttpError } from '@alejandroakbal/universal-booru-wrapper'
import { BooruErrorsInterceptor } from './booru-exception.interceptor'
import { BooruAuthManagerService } from '../services/booru-auth-manager.service'
import { ManagedCredentialPoolUnavailableError } from '../booru.service'

interface TestRequestWithAuthContext {
  booruAuthContext?: {
    baseEndpoint: string
    source: string
    credential?: {
      user: string
      password: string
    }
  }
}

interface PoolUnavailableResponseBody {
  retryAfterSeconds?: number
  reason?: string
}

@Controller('test-booru-errors')
@UseInterceptors(BooruErrorsInterceptor)
class TestBooruErrorsController {
  @Get('empty')
  getEmpty() {
    throw new EmptyDataError(
      'Request failed for https://gelbooru.com/index.php?page=dapi&user_id=12345&api_key=secret123&limit=10'
    )
  }

  @Get('client-error')
  getClientError() {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: [
        'Invalid URL https://gelbooru.com/index.php?api_key=fixture-key&user_id=fixture-id',
        'Invalid auth_user=fixture-user and auth_pass=fixture-pass'
      ],
      details: { source: 'query', hint: 'Check token=fixture-token' }
    })
  }

  @Get('auth-failure')
  getAuthFailure() {
    const error = new HttpError({
      message:
        'Unauthorized for https://www.gelbooru.com/index.php?page=dapi&auth_user=www-gel-user&auth_pass=secret123',
      statusCode: 401,
      failureKind: 'auth_invalid'
    })

    throw error
  }

  @Get('rate-limit')
  getRateLimit() {
    const error = new HttpError({
      message:
        'Too many requests for https://www.gelbooru.com/index.php?page=dapi&auth_user=www-gel-user&auth_pass=secret123',
      statusCode: 429,
      failureKind: 'rate_limited',
      retryAfterSeconds: 30
    })

    throw error
  }

  @Get('malformed-url')
  getMalformedUrl() {
    throw new EmptyDataError(
      'Request failed for https://%zz?page=dapi&auth_user=www-gel-user&auth_pass=secret123&limit=10'
    )
  }

  @Get('pool-unavailable')
  getPoolUnavailable() {
    throw new ManagedCredentialPoolUnavailableError(
      'https://www.gelbooru.com/index.php?page=dapi',
      'cooldown_exhausted',
      25
    )
  }

  @Get('rule34-edge-block')
  getRule34EdgeBlock(@Request() request: TestRequestWithAuthContext) {
    // Like the real routes, which set the auth context before calling upstream
    request.booruAuthContext = { baseEndpoint: 'rule34.xxx', source: 'query' }

    throw new HttpError({
      message:
        'request to https://api.rule34.xxx/index.php?page=dapi&tags=%3Cscript%3E&user_id=r34-user&api_key=r34-key failed, status: 403',
      statusCode: 403,
      url: 'https://api.rule34.xxx/index.php?page=dapi&tags=%3Cscript%3E&user_id=r34-user&api_key=r34-key',
      headers: { server: 'cloudflare', 'content-type': 'text/html' },
      failureKind: 'auth_forbidden'
    })
  }

  @Get('managed-auth-failure')
  getManagedAuthFailure(@Request() request: TestRequestWithAuthContext) {
    request.booruAuthContext = {
      baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
      source: 'env',
      credential: {
        user: 'www-gel-user',
        password: 'www-gel-pass'
      }
    }

    throw new HttpError({
      message:
        'Unauthorized for https://www.gelbooru.com/index.php?page=dapi&auth_user=www-gel-user&auth_pass=secret123',
      statusCode: 401,
      failureKind: 'auth_invalid'
    })
  }

  @Get('managed-none-auth-failure')
  getManagedNoneAuthFailure(@Request() request: TestRequestWithAuthContext) {
    request.booruAuthContext = {
      baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
      source: 'none'
    }

    throw new HttpError({
      message:
        'Unauthorized for https://www.gelbooru.com/index.php?page=dapi&auth_user=www-gel-user&auth_pass=secret123',
      statusCode: 401,
      failureKind: 'auth_invalid'
    })
  }

  @Get('managed-query-auth-failure')
  getManagedQueryAuthFailure(@Request() request: TestRequestWithAuthContext) {
    request.booruAuthContext = {
      baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
      source: 'query',
      credential: {
        user: 'www-gel-user',
        password: 'www-gel-pass'
      }
    }

    throw new HttpError({
      message:
        'Unauthorized for https://www.gelbooru.com/index.php?page=dapi&auth_user=www-gel-user&auth_pass=secret123',
      statusCode: 401,
      failureKind: 'auth_invalid'
    })
  }
}

describe('BooruErrorsInterceptor', () => {
  let app: NestFastifyApplication
  let authManager: BooruAuthManagerService

  const originalAuthConfig = process.env['BOORU_AUTH_CONFIG']

  beforeEach(async () => {
    process.env['BOORU_AUTH_CONFIG'] = JSON.stringify({
      'www.gelbooru.com': [{ user: 'www-gel-user', password: 'www-gel-pass' }],
      'rule34.xxx': [{ user: 'r34-user', password: 'r34-key' }]
    })

    const module: TestingModule = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, cache: false, ignoreEnvFile: true })],
      controllers: [TestBooruErrorsController],
      providers: [BooruErrorsInterceptor, BooruAuthManagerService]
    }).compile()

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
    await app.init()
    await app.getHttpAdapter().getInstance().ready()

    authManager = app.get(BooruAuthManagerService)
  })

  afterEach(async () => {
    await app.close()
  })

  afterAll(() => {
    if (originalAuthConfig === undefined) {
      delete process.env['BOORU_AUTH_CONFIG']
      return
    }

    process.env['BOORU_AUTH_CONFIG'] = originalAuthConfig
  })

  it('should sanitize EmptyDataError responses from a real request', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/empty')
    const body = JSON.stringify(response.body)

    expect(response.status).toBe(404)
    expect(body).toContain('user_id=REDACTED')
    expect(body).toContain('api_key=REDACTED')
    expect(body).toContain('limit=10')
    expect(body).not.toContain('12345')
    expect(body).not.toContain('secret123')
  })

  it('preserves an HttpException status and body while sanitizing validation messages', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/client-error')
    const body = JSON.stringify(response.body)

    expect(response.status).toBe(400)
    expect(response.body).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: [
        'Invalid URL https://gelbooru.com/index.php?api_key=REDACTED&user_id=REDACTED',
        'Invalid auth_user=REDACTED and auth_pass=REDACTED'
      ],
      details: { source: 'query', hint: 'Check token=REDACTED' }
    })
    expect(body).not.toContain('fixture-')
    expect(response.headers['cache-control']).toBe('no-store, no-cache, must-revalidate')
  })

  it('preserves an HttpException string body and sanitizes its stack', async () => {
    const error = new HttpException('Invalid https://gelbooru.com/?auth_pass=fixture-pass', 422)
    error.stack = 'HttpException: Invalid auth_user=fixture-user https://gelbooru.com/?api_key=fixture-key'

    const context = {
      switchToHttp: () => ({ getResponse: () => ({ header: jest.fn() }) })
    } as unknown as ExecutionContext
    const next: CallHandler = { handle: () => throwError(() => error) }
    const interceptor = app.get(BooruErrorsInterceptor)
    const interceptedError: unknown = await firstValueFrom(interceptor.intercept(context, next)).catch(
      (caught: unknown) => caught
    )

    expect(interceptedError).toBeInstanceOf(HttpException)
    const preserved = interceptedError as HttpException
    expect(preserved.getStatus()).toBe(422)
    expect(preserved.getResponse()).toBe('Invalid https://gelbooru.com/?auth_pass=REDACTED')
    expect(preserved.message).toBe('Invalid https://gelbooru.com/?auth_pass=REDACTED')
    expect(preserved.stack).toContain('auth_user=REDACTED')
    expect(preserved.stack).toContain('api_key=REDACTED')
    expect(preserved.stack).not.toContain('fixture-')
  })

  it('should report auth failures with preserved www subdomains from a real request', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/auth-failure').query({
      baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
      auth_user: 'www-gel-user'
    })

    const disabledCredentials = authManager.getDisabledCredentials()
    const body = JSON.stringify(response.body)

    expect(response.status).toBe(401)
    expect(
      disabledCredentials.some(
        (credential) => credential.domain === 'www.gelbooru.com' && credential.user === 'www-gel-user'
      )
    ).toBe(true)
    expect(body).toContain('auth_user=REDACTED')
    expect(body).toContain('auth_pass=REDACTED')
    expect(body).not.toContain('www-gel-user')
    expect(body).not.toContain('secret123')
  })

  it('should map upstream rate-limit errors to 502 Bad Gateway with upstream status and put the credential in cooldown', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/rate-limit').query({
      baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
      auth_user: 'www-gel-user'
    })

    const disabledCredentials = authManager.getDisabledCredentials()

    expect(response.status).toBe(502)
    expect(response.body).toMatchObject({
      statusCode: 502,
      error: 'Bad Gateway',
      upstreamStatusCode: 429,
      retryAfterSeconds: 30
    })
    expect(response.headers['retry-after']).toBe('30')
    expect(
      disabledCredentials.some(
        (credential) =>
          credential.domain === 'www.gelbooru.com' &&
          credential.user === 'www-gel-user' &&
          credential.state === 'cooldown'
      )
    ).toBe(true)
  })

  it('should map a rule34.xxx edge 403 to 502 without disabling the credential', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/rule34-edge-block').query({
      baseEndpoint: 'rule34.xxx',
      auth_user: 'r34-user',
      auth_pass: 'r34-key'
    })
    const body = JSON.stringify(response.body)

    expect(response.status).toBe(502)
    expect(response.body).toMatchObject({
      statusCode: 502,
      error: 'Bad Gateway',
      upstreamStatusCode: 403,
      reason: 'upstream_edge_block',
      message: 'Upstream provider edge blocked this request (HTTP 403)'
    })
    expect(authManager.getDisabledCredentials()).toEqual([])
    expect(authManager.getDomainStats('rule34.xxx').available).toBe(1)
    expect(body).not.toContain('r34-user')
    expect(body).not.toContain('r34-key')
    expect(body).not.toContain('api.rule34.xxx')
  })

  it('should report auth failures when baseEndpoint protocol casing is uppercase', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/auth-failure').query({
      baseEndpoint: 'HTTPS://WWW.GELBOORU.COM/index.php?page=dapi',
      auth_user: 'www-gel-user'
    })

    const disabledCredentials = authManager.getDisabledCredentials()

    expect(response.status).toBe(401)
    expect(
      disabledCredentials.some(
        (credential) => credential.domain === 'www.gelbooru.com' && credential.user === 'www-gel-user'
      )
    ).toBe(true)
  })

  it('should not throw when sanitizing malformed URLs in error messages', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/malformed-url')
    const body = JSON.stringify(response.body)

    expect(response.status).toBe(404)
    expect(body).toContain('https://%zz?page=dapi&auth_user=REDACTED&auth_pass=REDACTED&limit=10')
    expect(body).not.toContain('secret123')
  })

  it('should map managed pool unavailable errors to 503 with retry metadata', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/pool-unavailable')
    const body = response.body as unknown as PoolUnavailableResponseBody

    expect(response.status).toBe(503)
    expect(response.headers['retry-after']).toBe('25')
    expect(body.retryAfterSeconds).toBe(25)
    expect(body.reason).toBe('cooldown_exhausted')
  })

  it('should skip auth failure reporting when managed failures were handled by service', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/managed-auth-failure')
    const disabledCredentials = authManager.getDisabledCredentials()

    expect(response.status).toBe(401)
    expect(disabledCredentials).toHaveLength(0)
  })

  it('should skip auth failure reporting when auth context source is none', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/managed-none-auth-failure').query({
      auth_user: 'www-gel-user'
    })
    const disabledCredentials = authManager.getDisabledCredentials()

    expect(response.status).toBe(401)
    expect(disabledCredentials).toHaveLength(0)
  })

  it('should skip auth failure reporting when auth context source is query', async () => {
    const response = await request(app.getHttpServer()).get('/test-booru-errors/managed-query-auth-failure')
    const disabledCredentials = authManager.getDisabledCredentials()

    expect(response.status).toBe(401)
    expect(disabledCredentials).toHaveLength(0)
  })

  describe('Cache-Control on errors', () => {
    it('should set Cache-Control: no-store on EmptyDataError responses', async () => {
      const response = await request(app.getHttpServer()).get('/test-booru-errors/empty')
      expect(response.status).toBe(404)
      expect(response.headers['cache-control']).toBe('no-store, no-cache, must-revalidate')
    })

    it('should set Cache-Control: no-store on auth failure responses', async () => {
      const response = await request(app.getHttpServer()).get('/test-booru-errors/auth-failure').query({
        baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
        auth_user: 'www-gel-user'
      })
      expect(response.status).toBe(401)
      expect(response.headers['cache-control']).toBe('no-store, no-cache, must-revalidate')
    })

    it('should set Cache-Control: no-store on rate-limit responses', async () => {
      const response = await request(app.getHttpServer()).get('/test-booru-errors/rate-limit').query({
        baseEndpoint: 'https://www.gelbooru.com/index.php?page=dapi',
        auth_user: 'www-gel-user'
      })
      expect(response.status).toBe(502)
      expect(response.headers['cache-control']).toBe('no-store, no-cache, must-revalidate')
    })

    it('should set Cache-Control: no-store on pool unavailable responses', async () => {
      const response = await request(app.getHttpServer()).get('/test-booru-errors/pool-unavailable')
      expect(response.status).toBe(503)
      expect(response.headers['cache-control']).toBe('no-store, no-cache, must-revalidate')
    })
  })
})

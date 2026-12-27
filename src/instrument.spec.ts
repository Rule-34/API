import { spawn } from 'child_process'
import { once } from 'events'
import { createServer, get, type IncomingMessage } from 'http'
import { connect, type AddressInfo } from 'net'
import { setTimeout } from 'timers/promises'
import { gunzipSync } from 'zlib'

// Instrumentation hooks Node's module loader, which Jest replaces, so the app runs in a real Node process.
// It sends itself one request over a plain socket and passes the query on to the called site.
const APP = `
require('./src/instrument')
const http = require('http')
const app = http.createServer(async (req, res) => {
  const url = process.env.CALLED_SITE + req.url
  await fetch(url).then((r) => r.text())
  http.get(url, (r) => r.resume().on('end', () => res.end()))
})
app.listen(0, () => {
  const socket = require('net').connect(app.address().port, '127.0.0.1')
  socket.write('GET /posts?api_key=FAKEKEY&tags=FAKETERM HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\n')
  socket.once('data', () => setTimeout(() => process.exit(0), 1500))
})
`

it('sends timings without request traces, private values or tracking headers', async () => {
  // One server is both the collector (/v1/...) and the called site
  const received: { url: string; headers: string; body: string }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString()))
    req.on('end', () => {
      received.push({ url: String(req.url), headers: Object.keys(req.headers).join(), body })
      res.end()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, resolve)
  })
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', '-'], {
    env: {
      DOTENV_CONFIG_PATH: '/dev/null',
      CALLED_SITE: address,
      SENTRY_ENABLED: 'true',
      SENTRY_DSN: 'http://key@127.0.0.1:1/1',
      OTEL_EXPORTER_OTLP_ENDPOINT: address,
      OTEL_METRIC_EXPORT_INTERVAL: '500',
      OTEL_METRIC_EXPORT_TIMEOUT: '400',
      OTEL_BSP_SCHEDULE_DELAY: '100'
    }
  })
  child.stderr.pipe(process.stderr)
  child.stdin.end(APP)
  const code = await new Promise((resolve) => child.on('close', resolve))
  server.close()

  const exports = received.filter(({ url }) => url.startsWith('/v1/'))
  const calls = received.filter(({ url }) => !url.startsWith('/v1/'))
  const exported = exports.map(({ body }) => body).join()

  expect(code).toBe(0)
  expect(exports.map(({ url }) => url)).not.toContain('/v1/traces')
  expect(exported).toContain('http.server.request.duration')
  expect(exported).toContain('http.client.request.duration')
  expect(exported).not.toContain('FAKE')
  expect(calls.map(({ url }) => url)).toEqual(Array(2).fill('/posts?api_key=FAKEKEY&tags=FAKETERM'))
  expect(calls.map(({ headers }) => headers).join()).not.toMatch(/sentry-trace|baggage|traceparent/)
}, 30_000)

it('sends crash reports without cookies or login fields', async () => {
  // One server is both the Sentry receiver (/api/...) and, through CONNECT, the image site the app calls
  let receive: (report: string) => void
  const reported = new Promise<string>((resolve) => (receive = resolve))
  const calls: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const text = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString()
      if (req.url?.startsWith('/api/') !== true) calls.push(String(req.url))
      else if (text.includes('"type":"event"')) receive(text)
      res.end('{}')
    })
  })
  server.on('connect', (_req, client) => {
    const tunnel = connect((server.address() as AddressInfo).port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      tunnel.pipe(client).pipe(tunnel)
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  const appPort = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, () => {
      const free = (probe.address() as AddressInfo).port
      probe.close(() => {
        resolve(free)
      })
    })
  })

  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', 'src/main.ts'], {
    env: {
      DOTENV_CONFIG_PATH: '/dev/null',
      PORT: String(appPort),
      WEB_CONCURRENCY: '1',
      SENTRY_ENABLED: 'true',
      SENTRY_DSN: `http://key@127.0.0.1:${port}/1`,
      BOORU_FORWARD_PROXY_CONFIG: JSON.stringify({ 'images.example.com': `http://127.0.0.1:${port}` })
    },
    stdio: ['ignore', 'ignore', 'inherit'],
    // Bounds every wait below: the app never exits by itself
    timeout: 50_000
  })
  child.on('exit', () => {
    receive('')
    server.closeAllConnections()
    server.close()
  })

  // The image site answers with an empty object, which crashes the request after the outgoing call
  const query = new URLSearchParams({
    baseEndpoint: 'images.example.com',
    httpScheme: 'http',
    postsEndpoint:
      '/posts.json?user_id=SECRET1&login=SECRET2&pass_hash=SECRET3&password_hash=SECRET4&api_key=SECRET5#SECRET11',
    auth_user: 'SECRET6',
    // An encoded "&" is part of the password, so the text after it must go too
    auth_pass: 'SECRET7&SECRET8',
    tags: 'FAKETAG',
    limit: '7'
  })
  // Not fetch, which would cut the address at "#". Some clients send it as it is, and the app reads it as text
  const path = `/booru/danbooru2/posts?${query.toString()}`.replace('SECRET8', 'SECRET8#SECRET12')
  const headers = { Cookie: 'session=SECRET9; theme=SECRET10' }
  let response: IncomingMessage | undefined
  while (!response && child.exitCode === null && child.signalCode === null) {
    response = await once(get({ host: '127.0.0.1', port: appPort, path, headers }), 'response').then(
      ([received]) => (received as IncomingMessage).resume(),
      async () => {
        // Refused until the app listens
        await setTimeout(200)
        return undefined
      }
    )
  }
  const report = await reported
  child.kill()

  expect(response?.statusCode).toBe(500)
  expect(calls.join()).toContain('SECRET1')
  expect(report).not.toContain('SECRET')
  for (const kept of ['FAKETAG', 'limit=7', 'baseEndpoint=images.example.com', '"type":"Error"', '"frames"']) {
    expect(report).toContain(kept)
  }
}, 60_000)

import { spawn } from 'child_process'
import { createServer } from 'http'
import type { AddressInfo } from 'net'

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

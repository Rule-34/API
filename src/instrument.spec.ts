import { spawn } from 'child_process'
import { createServer } from 'http'
import type { AddressInfo } from 'net'

// Instrumentation hooks Node's own module loader, which Jest replaces, so the app side runs in a real Node process.
// The script goes through stdin, so that its fake values are not part of the traced process arguments.
function runTraced(script: string, env: Record<string, string>): Promise<string> {
  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', '-'], {
    env: { PATH: process.env['PATH'], ...env }
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  child.stderr.pipe(process.stderr)
  child.stdin.end(`require('./src/instrument')\n${script}`)

  return new Promise((resolve, reject) => {
    child.on('close', (code) => {
      if (code === 0) resolve(output)
      else reject(new Error(`exit code ${String(code)}`))
    })
  })
}

// Sends one request to a server that calls `upstream`, then waits for the span batch to be sent
const REQUEST_WITH_OUTGOING_FETCH = `
const http = require('http')
const { trace } = require('@opentelemetry/api')

const upstream = http.createServer((req, res) => res.end())
const app = http.createServer(async (req, res) => {
  const target = process.env.UPSTREAM || 'http://127.0.0.1:' + upstream.address().port
  const address = target + '/upstream?api_key=FAKEKEY&tags=FAKETERM'
  await fetch(address).then((r) => r.text()).catch(() => {})

  const span = trace.getTracer('test').startSpan('GET ' + address)
  span.recordException(new Error('failed: ' + address.replace('//', '//user:FAKEPASS@')))
  span.setStatus({ code: 2, message: address })
  span.end()
  res.end('ok')
})

upstream.listen(0, () => app.listen(0, () => {
  const url = 'http://127.0.0.1:' + app.address().port + '/incoming?api_key=FAKEKEY&tags=FAKETERM'
  http.get(url, { headers: { authorization: 'Bearer FAKETOKEN' } }, (res) => {
    res.resume().on('end', () => {
      process.stdout.write(String(res.statusCode))
      setTimeout(() => process.exit(0), 1000)
    })
  })
}))
`

describe('request tracing', () => {
  jest.setTimeout(30_000)

  it.each([
    ['succeeds', { SENTRY_ENABLED: 'false' }],
    ['fails', { SENTRY_ENABLED: 'true', UPSTREAM: 'http://127.0.0.1:1' }]
  ])('exports spans without private values when the outgoing call %s', async (_, env) => {
    let exported = ''
    let request = ''
    const collector = createServer((req, res) => {
      request = `${String(req.url)} ${String(req.headers['x-collector-auth'])}`
      req.on('data', (chunk: Buffer) => (exported += chunk.toString()))
      req.on('end', () => {
        res.end()
      })
    })
    await new Promise<void>((resolve) => {
      collector.listen(0, resolve)
    })

    const status = await runTraced(REQUEST_WITH_OUTGOING_FETCH, {
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-collector-auth=Basic abc=',
      OTEL_TRACES_SAMPLER: 'always_on',
      OTEL_BSP_SCHEDULE_DELAY: '100'
    })
    collector.close()

    expect(status).toBe('200')
    expect(request).toBe('/v1/traces Basic abc=')
    expect(exported).toContain('api.r34.app')
    expect(exported).toContain('/incoming')
    expect(exported).toContain('/upstream')
    expect(exported).toContain('exception.message')
    expect(exported).not.toMatch(/FAKE|api_key|url\.query|instrumentation-(net|dns|fs)/)
  })

  // Counts how many of 10000 new traces are recorded, and whether a trace sampled by the caller is
  const COUNT_SAMPLED = `
const { trace, context, ROOT_CONTEXT } = require('@opentelemetry/api')
const tracer = trace.getTracer('test')
let roots = 0
for (let i = 0; i < 10000; i++) roots += tracer.startSpan('root').isRecording()
const parent = { traceId: '1'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1, isRemote: true }
const child = tracer.startSpan('child', {}, trace.setSpanContext(ROOT_CONTEXT, parent)).isRecording()
process.stdout.write(JSON.stringify({ roots, child }), () => process.exit(0))
`

  it.each([
    ['1% by default', {}, 50, 200, true],
    ['the ratio argument', { OTEL_TRACES_SAMPLER_ARG: '0.5' }, 4500, 5500, true],
    ['the sampler variable', { OTEL_TRACES_SAMPLER: 'always_off' }, 0, 0, false]
  ])('samples by %s', async (_, env, min, max, followsParent) => {
    const output = await runTraced(COUNT_SAMPLED, {
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1'
    })
    const { roots, child } = JSON.parse(output) as { roots: number; child: boolean }

    expect(roots).toBeGreaterThanOrEqual(min)
    expect(roots).toBeLessThanOrEqual(max)
    expect(child).toBe(followsParent)
  })
})

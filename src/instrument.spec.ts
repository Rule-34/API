import { spawn } from 'child_process'
import { createServer } from 'http'
import type { AddressInfo } from 'net'

// Instrumentation hooks Node's own module loader, which Jest replaces, so the app side runs in a real Node process.
// The script goes through stdin, so that its fake values are not part of the traced process arguments.
function runTraced(script: string, env: Record<string, string>): Promise<string> {
  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', '-'], {
    // The developer's .env must not change what is tested
    env: { PATH: process.env['PATH'], DOTENV_CONFIG_PATH: '/dev/null', DOTENV_CONFIG_QUIET: 'true', ...env }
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
const net = require('net')
const { trace } = require('@opentelemetry/api')

const upstream = http.createServer((req, res) => res.end())
let upstreamPort
const app = http.createServer(async (req, res) => {
  const target = 'http://127.0.0.1:' + upstreamPort
  if (process.env.UPSTREAM_DOWN) await new Promise((resolve) => upstream.close(resolve))
  const address = target + '/upstream?api_key=FAKEKEY&tags=FAKETERM'
  await fetch(address).then((r) => r.text()).catch(() => {})

  const span = trace.getTracer('test').startSpan('GET ' + address)
  span.recordException(new Error('failed: ' + address.replace('//', '//user:FAKE@PASS@')))
  span.setStatus({ code: 2, message: address })
  span.end()
  res.end('ok')
})

// The request goes over a plain socket, so that only the server side of it is traced
upstream.listen(0, () => app.listen(0, () => {
  upstreamPort = upstream.address().port
  const socket = net.connect(app.address().port, '127.0.0.1')
  socket.once('data', (data) => {
    process.stdout.write(data.toString().split(' ')[1])
    setTimeout(() => process.exit(0), 1000)
  })
  socket.write([
    'GET /incoming?api_key=FAKEKEY&tags=FAKETERM HTTP/1.1',
    'Host: localhost',
    'Authorization: Bearer FAKETOKEN',
    'User-Agent: FAKEAGENT',
    'X-Forwarded-For: 203.0.113.77',
    'traceparent: 00-' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-01',
    'sentry-trace: ' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-1',
    '', ''
  ].join('\\r\\n'))
}))
`

interface ExportedSpan {
  traceId: string
  kind: number
  attributes: { key: string; value: { stringValue?: string } }[]
}

interface TraceExport {
  resourceSpans: { scopeSpans: { spans: ExportedSpan[] }[] }[]
}

const OTLP_SERVER = 2
const OTLP_CLIENT = 3

describe('request tracing', () => {
  jest.setTimeout(30_000)

  it.each([
    ['succeeds', { SENTRY_ENABLED: 'false' }],
    ['fails', { SENTRY_ENABLED: 'true', UPSTREAM_DOWN: 'true' }]
  ])('exports spans without private values when the outgoing call %s', async (_, env) => {
    const bodies: string[] = []
    let request = ''
    const collector = createServer((req, res) => {
      request = `${String(req.url)} ${String(req.headers['x-collector-auth'])}`
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString()))
      req.on('end', () => {
        bodies.push(body)
        res.end()
      })
    })
    await new Promise<void>((resolve) => {
      collector.listen(0, resolve)
    })

    let status: string
    try {
      status = await runTraced(REQUEST_WITH_OUTGOING_FETCH, {
        ...env,
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-collector-auth=Basic abc=',
        OTEL_TRACES_SAMPLER: 'always_on',
        OTEL_BSP_SCHEDULE_DELAY: '100'
      })
    } finally {
      collector.close()
    }

    const exported = bodies.join()
    const spans = bodies.flatMap((body) =>
      (JSON.parse(body) as TraceExport).resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    )
    const incoming = spans.filter((span) => span.kind === OTLP_SERVER && JSON.stringify(span).includes('/incoming'))
    const outgoing = spans.filter((span) => span.kind === OTLP_CLIENT && JSON.stringify(span).includes('/upstream'))

    expect(status).toBe('200')
    expect(incoming).toHaveLength(1)
    expect(incoming[0]?.attributes.map(({ key }) => key)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/client|peer\.(address|ip)|user_agent/)])
    )
    // The caller's trace is ignored, and the spans of one request still share one trace
    expect(incoming[0]?.traceId).not.toBe('a'.repeat(32))
    expect(outgoing.map((span) => span.traceId)).toEqual([incoming[0]?.traceId])
    expect(request).toBe('/v1/traces Basic abc=')
    expect(exported).toContain('api.r34.app')
    expect(exported).toContain('/incoming')
    expect(exported).toContain('/upstream')
    expect(exported).toContain('exception.message')
    expect(exported).not.toMatch(/FAKE|PASS|203\.0\.113\.77|api_key|url\.query|instrumentation-(net|dns|fs)/)
  })

  // Counts the recorded ones of 10000 new traces, and of 2000 requests whose caller says that it sampled them.
  // The requests go over a plain socket, which adds no trace headers of its own.
  const COUNT_SAMPLED = `
const http = require('http')
const net = require('net')
const { trace } = require('@opentelemetry/api')
const tracer = trace.getTracer('test')

let roots = 0
for (let i = 0; i < 10000; i++) roots += tracer.startSpan('root').isRecording()

let received = 0, requests = 0, split = 0
const app = http.createServer((req, res) => {
  const incoming = trace.getActiveSpan()
  const inner = tracer.startSpan('inner')
  if (inner.isRecording() !== incoming.isRecording()) split++
  if (inner.spanContext().traceId !== incoming.spanContext().traceId) split++
  requests += incoming.isRecording()
  res.end()
  if (++received === 2000) process.stdout.write(JSON.stringify({ roots, requests, split }), () => process.exit(0))
})

app.listen(0, () => {
  const socket = net.connect(app.address().port, '127.0.0.1')
  socket.resume()
  for (let i = 1; i <= 2000; i++) {
    const traceId = i.toString(16).padStart(32, 'f')
    socket.write('GET / HTTP/1.1\\r\\nHost: localhost\\r\\ntraceparent: 00-' + traceId + '-' + 'b'.repeat(16) + '-01\\r\\n\\r\\n')
  }
})
`

  it.each([
    ['1% by default, also for sampled callers', {}, [50, 200], [1, 80]],
    ['the ratio argument', { OTEL_TRACES_SAMPLER_ARG: '0.5' }, [4500, 5500], [800, 1200]],
    ['the sampler variable', { OTEL_TRACES_SAMPLER: 'always_off' }, [0, 0], [0, 0]],
    [
      'the caller, when the propagator variable asks for it',
      { OTEL_PROPAGATORS: 'tracecontext' },
      [50, 200],
      [2000, 2000]
    ]
  ])('samples by %s', async (_, env, rootRange, requestRange) => {
    const output = await runTraced(COUNT_SAMPLED, {
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1'
    })
    const { roots, requests, split } = JSON.parse(output) as { roots: number; requests: number; split: number }

    expect(roots).toBeGreaterThanOrEqual(Number(rootRange[0]))
    expect(roots).toBeLessThanOrEqual(Number(rootRange[1]))
    expect(requests).toBeGreaterThanOrEqual(Number(requestRange[0]))
    expect(requests).toBeLessThanOrEqual(Number(requestRange[1]))
    expect(split).toBe(0)
  })

  // Prints the trace headers that the called server receives from a fetch and from an http request
  const SENT_TRACE_HEADERS = `
const http = require('http')
const received = []
const upstream = http.createServer((req, res) => {
  received.push(Object.keys(req.headers).filter((name) => ['sentry-trace', 'baggage', 'traceparent'].includes(name)))
  res.end()
})
const app = http.createServer(async (req, res) => {
  const url = 'http://127.0.0.1:' + upstream.address().port
  await fetch(url).then((r) => r.text())
  http.get(url, (r) => r.resume().on('end', () => process.stdout.write(JSON.stringify(received), () => process.exit(0))))
})

upstream.listen(0, () => app.listen(0, () => {
  const socket = require('net').connect(app.address().port, '127.0.0.1')
  socket.write('GET / HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\n')
}))
`

  it.each([
    ['without an OTLP endpoint', {}],
    ['with an OTLP endpoint', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' }]
  ])('sends no trace headers to called servers, %s', async (_, env) => {
    const output = await runTraced(SENT_TRACE_HEADERS, {
      ...env,
      SENTRY_ENABLED: 'true',
      SENTRY_DSN: 'http://key@127.0.0.1:1/1'
    })

    expect(JSON.parse(output)).toEqual([[], []])
  })
})

import 'dotenv/config'
import * as Sentry from '@sentry/nestjs'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'

const sentryEnabled = ['1', 'true'].includes((process.env['SENTRY_ENABLED'] ?? '').toLowerCase())
const otelEnabled = (process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '') !== ''

Sentry.init({
  enabled: sentryEnabled,
  dsn: process.env['SENTRY_DSN'],
  transportOptions: { keepAlive: true },
  // Sentry otherwise registers its own tracer first, and no span reaches the OTLP exporter
  skipOpenTelemetrySetup: otelEnabled
})

// Query strings (visitor searches, API keys) and logins inside addresses
const PRIVATE_URL_PARTS = /\?\S*|(?<=\/\/)[^\s/@]*@/g

function redact(target: object): void {
  const record = target as Record<string, unknown>
  delete record['url.query']

  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') record[key] = value.replace(PRIVATE_URL_PARTS, '')
    else if (typeof value === 'object' && value !== null) redact(value)
  }
}

// Every span passes through here, whichever library created it
class RedactingTraceExporter extends OTLPTraceExporter {
  override export(...[spans, done]: Parameters<OTLPTraceExporter['export']>): void {
    for (const span of spans) {
      Object.assign(span, { name: span.name.replace(PRIVATE_URL_PARTS, '') })
      redact([span.attributes, span.status, span.events, span.links])
    }

    super.export(spans, done)
  }
}

if (otelEnabled) {
  // The SDK reads these itself, only the defaults are ours. An empty value counts as unset, as it does for the SDK.
  const defaults = {
    OTEL_SERVICE_NAME: 'api.r34.app',
    OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
    OTEL_TRACES_SAMPLER_ARG: '0.01',
    OTEL_NODE_ENABLED_INSTRUMENTATIONS: 'http,undici,nestjs-core'
  }
  for (const [name, value] of Object.entries(defaults)) {
    if ((process.env[name] ?? '') === '') process.env[name] = value
  }

  const sdk = new NodeSDK({
    contextManager: new Sentry.SentryContextManager(),
    traceExporter: new RedactingTraceExporter(),
    instrumentations: [getNodeAutoInstrumentations()]
  })

  sdk.start()
}

import 'dotenv/config'
import * as Sentry from '@sentry/nestjs'
import { propagation } from '@opentelemetry/api'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'

const sentryEnabled = ['1', 'true'].includes((process.env['SENTRY_ENABLED'] ?? '').toLowerCase())

Sentry.init({
  enabled: sentryEnabled,
  dsn: process.env['SENTRY_DSN'],
  transportOptions: { keepAlive: true },
  // We only call other sites, which have no use for our trace headers
  tracePropagationTargets: []
})

if ((process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '') !== '') {
  const sdk = new NodeSDK({
    serviceName: process.env['OTEL_SERVICE_NAME'] || 'api.r34.app',
    // Timings only: without a span processor the SDK sends no request traces
    spanProcessors: [],
    instrumentations: [getNodeAutoInstrumentations()]
  })

  sdk.start()
  // The SDK's HTTP calls give Sentry no URL to match against the list above, so it would still add its headers
  propagation.disable()
}

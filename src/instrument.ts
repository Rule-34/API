import 'dotenv/config'
import * as Sentry from '@sentry/nestjs'
import { propagation } from '@opentelemetry/api'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'
import { SENSITIVE_AUTH_PARAMS } from './booru/constants/sensitive-auth-params'

const sentryEnabled = ['1', 'true'].includes((process.env['SENTRY_ENABLED'] ?? '').toLowerCase())

// name=value, also percent-encoded inside a nested URL. Only there does %26 end the value. Fastify reads "#" as part of it
const loginValue = new RegExp(
  `(?<=^|[^a-z0-9_]|%3F|%26)(${SENSITIVE_AUTH_PARAMS.join('|')})(?:(=)[^&\\s]*|(%3D)(?:(?!%26)[^&\\s])*)`,
  'gi'
)

Sentry.init({
  enabled: sentryEnabled,
  dsn: process.env['SENTRY_DSN'],
  transportOptions: { keepAlive: true },
  // We only call other sites, which have no use for our trace headers
  tracePropagationTargets: [],
  integrations: [Sentry.requestDataIntegration({ include: { cookies: false } })],
  // Sentry's own filter does not know every login name, and the values are also in breadcrumbs and error text
  beforeSend: (event) =>
    JSON.parse(JSON.stringify(event), (_key, value: unknown) =>
      typeof value === 'string' ? value.replace(loginValue, '$1$2$3REDACTED') : value
    ) as typeof event
})

if ((process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '') !== '') {
  const sdk = new NodeSDK({
    serviceName: (process.env['OTEL_SERVICE_NAME'] ?? '') || 'api.r34.app',
    // Timings only: without a span processor the SDK sends no request traces
    spanProcessors: [],
    instrumentations: [getNodeAutoInstrumentations()]
  })

  sdk.start()
  // The SDK's HTTP calls give Sentry no URL to match against the list above, so it would still add its headers
  propagation.disable()
}

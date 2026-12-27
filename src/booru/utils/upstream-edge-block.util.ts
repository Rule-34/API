import { HttpError } from '@alejandroakbal/universal-booru-wrapper'
import { BOORU_FORBIDDEN_IS_EDGE_BLOCK_DOMAINS } from '../constants/booru-auth-provider-policies'

export function extractHostname(value: string | undefined): string | undefined {
  if (value === undefined || value === '') {
    return undefined
  }

  try {
    const normalizedUrl = /^https?:\/\//i.test(value) ? value : `https://${value}`
    return new URL(normalizedUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * True when an upstream 403 was produced by the provider's CDN/WAF rather than by its API.
 *
 * Such a 403 is about the request (for example a tag string the WAF dislikes), not the credential:
 * retrying with another key fails the same way, and retiring keys for it empties the managed pool.
 */
export function isUpstreamEdgeBlock(error: unknown, baseEndpoint?: string): error is HttpError {
  if (!(error instanceof HttpError) || error.statusCode !== 403) {
    return false
  }

  // Cloudflare marks challenge responses with cf-mitigated; those are never credential verdicts.
  if (error.headers['cf-mitigated'] !== undefined) {
    return true
  }

  return [extractHostname(error.url), extractHostname(baseEndpoint)].some(
    (hostname) => hostname !== undefined && BOORU_FORBIDDEN_IS_EDGE_BLOCK_DOMAINS.has(hostname)
  )
}

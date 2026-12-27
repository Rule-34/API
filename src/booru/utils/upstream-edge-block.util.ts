import { HttpError } from '@alejandroakbal/universal-booru-wrapper'
import { BOORU_AUTH_PROVIDER_POLICIES, normalizeBooruDomain } from '../constants/booru-auth-provider-policies'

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

  const domains = [error.url, baseEndpoint]
    .filter((value): value is string => value !== undefined && value !== '')
    .map((value) => normalizeBooruDomain(value))

  return BOORU_AUTH_PROVIDER_POLICIES.some(
    (policy) => policy.forbiddenIsEdgeBlock === true && domains.includes(policy.canonicalDomain)
  )
}

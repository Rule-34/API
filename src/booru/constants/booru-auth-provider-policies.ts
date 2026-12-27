export interface RateLimitPolicy {
  requests: number
  windowSeconds: number
}

export interface BooruAuthProviderPolicy {
  canonicalDomain: string
  aliases?: string[]
  rateLimit: RateLimitPolicy
  /**
   * The provider never answers a bad credential with 403, so a 403 always comes from its CDN/WAF
   * (for example Cloudflare blocking a tag string) and says nothing about the key that was used.
   */
  forbiddenIsEdgeBlock?: boolean
}

export const BOORU_AUTH_PROVIDER_POLICIES: BooruAuthProviderPolicy[] = [
  {
    canonicalDomain: 'gelbooru.com',
    rateLimit: { requests: 10, windowSeconds: 1 },
    // A wrong or missing api_key gets HTTP 401; a 403 is a blocked smart-proxy exit or CDN page.
    forbiddenIsEdgeBlock: true
  },
  {
    canonicalDomain: 'www.gelbooru.com',
    rateLimit: { requests: 10, windowSeconds: 1 },
    forbiddenIsEdgeBlock: true
  },
  {
    canonicalDomain: 'rule34.xxx',
    aliases: ['api.rule34.xxx', 'www.rule34.xxx'],
    rateLimit: { requests: 60, windowSeconds: 60 },
    // A wrong or missing api_key gets HTTP 200 "Missing authentication"; 403 is Cloudflare's WAF.
    forbiddenIsEdgeBlock: true
  }
]

export const BOORU_AUTH_DOMAIN_ALIASES = BOORU_AUTH_PROVIDER_POLICIES.reduce<Record<string, string>>(
  (aliases, policy) => {
    for (const alias of policy.aliases ?? []) {
      aliases[alias] = policy.canonicalDomain
    }

    return aliases
  },
  {}
)

export const BOORU_AUTH_RATE_LIMIT_DEFAULTS = BOORU_AUTH_PROVIDER_POLICIES.reduce<Record<string, RateLimitPolicy>>(
  (defaults, policy) => {
    defaults[policy.canonicalDomain] = policy.rateLimit

    for (const alias of policy.aliases ?? []) {
      defaults[alias] = policy.rateLimit
    }

    return defaults
  },
  {}
)

/** Hostname of a URL or bare domain, lowercased, with provider aliases mapped to their canonical domain. */
export function normalizeBooruDomain(value: string): string {
  let hostname: string

  try {
    hostname = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase()
  } catch {
    const [urlWithoutQuery = ''] = value.replace(/^(https?:\/\/)?/i, '').split(/[?#]/)
    const [domain = ''] = urlWithoutQuery.split('/')

    hostname = domain.toLowerCase()
  }

  return BOORU_AUTH_DOMAIN_ALIASES[hostname] ?? hostname
}

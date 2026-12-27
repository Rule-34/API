import { HttpError } from '@alejandroakbal/universal-booru-wrapper'
import { isUpstreamEdgeBlock } from './upstream-edge-block.util'

describe('isUpstreamEdgeBlock', () => {
  const forbidden = (url: string, headers: Record<string, string> = {}) =>
    new HttpError({ statusCode: 403, url, headers, failureKind: 'auth_forbidden' })

  it.each(['https://api.rule34.xxx/index.php?page=dapi', 'https://rule34.xxx/index.php', 'https://www.rule34.xxx/'])(
    'treats a 403 from %s as an edge block',
    (url) => {
      expect(isUpstreamEdgeBlock(forbidden(url))).toBe(true)
    }
  )

  it('uses the request baseEndpoint when the error has no url', () => {
    expect(isUpstreamEdgeBlock(new HttpError({ statusCode: 403 }), 'rule34.xxx')).toBe(true)
    expect(isUpstreamEdgeBlock(new HttpError({ statusCode: 403 }), 'https://api.rule34.xxx')).toBe(true)
  })

  it('treats a Cloudflare-mitigated 403 as an edge block on any domain', () => {
    expect(isUpstreamEdgeBlock(forbidden('https://danbooru.donmai.us/', { 'cf-mitigated': 'challenge' }))).toBe(true)
  })

  it.each(['https://gelbooru.com/index.php', 'https://www.gelbooru.com/index.php', 'https://GELBOORU.COM/'])(
    'treats a 403 from %s as an edge block (gelbooru answers a bad key with 401)',
    (url) => {
      expect(isUpstreamEdgeBlock(forbidden(url))).toBe(true)
    }
  )

  it('leaves a plain 403 from other providers to credential handling', () => {
    expect(isUpstreamEdgeBlock(forbidden('https://danbooru.donmai.us/posts.json'), 'danbooru.donmai.us')).toBe(false)
  })

  it('ignores lookalike hosts', () => {
    expect(isUpstreamEdgeBlock(forbidden('https://rule34.xxx.evil.test/'), 'rule34.xxx.evil.test')).toBe(false)
  })

  it('ignores non-403 statuses and non-HttpError values', () => {
    expect(isUpstreamEdgeBlock(new HttpError({ statusCode: 401, url: 'https://api.rule34.xxx/' }))).toBe(false)
    expect(isUpstreamEdgeBlock(new HttpError({ statusCode: 429, url: 'https://api.rule34.xxx/' }))).toBe(false)
    expect(isUpstreamEdgeBlock(new Error('status: 403'), 'rule34.xxx')).toBe(false)
  })
})

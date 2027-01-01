// Synthetic JWTs and temp auth files only: expired logins must name the file
// and expiry, Grok Build's cursor::session is preferred over the old Cursor CLI
// login, and no token contents ever appear in an error.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  cursorCliAuthPaths,
  cursorLoginExpiredMessage,
  cursorTokenExpiry,
  decodeGrokCursorSession,
  fetchCursorQuota,
  grokCursorAuthPaths,
  resolveCursorAccessTokenDetailed,
} from '../src/quota/cursor.js'
import { fetchGrokbotQuota } from '../src/quota/grokbot.js'
import { grokAuthPath } from '../src/quota/grok.js'

const NOW = Date.parse('2026-08-15T12:00:00Z')
const neverFetch = (() => { throw new Error('the test must not reach the network') }) as unknown as typeof fetch

function fakeJWT(expiresAt = NOW + 3_600_000, subject = 'auth0|user_cli'): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ sub: subject, exp: Math.floor(expiresAt / 1000) })}.fake-signature`
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function grokSession(entry: Record<string, unknown>): string {
  return JSON.stringify({ 'cursor::session': entry })
}

let root = ''

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'codeburn-login-diag-'))
  // Keep every default loader inside the fixture tree: no real app DB, CLI or
  // Grok login can be reached.
  process.env['HOME'] = root
  process.env['USERPROFILE'] = root
  process.env['XDG_CONFIG_HOME'] = path.join(root, 'xdg')
  process.env['GROK_HOME'] = path.join(root, 'grok')
  delete process.env['CODEBURN_GROK_AUTH_FILE']
  delete process.env['CODEBURN_CURSOR_AUTH_FILE']
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writeAuth(relative: string, body: string | object): Promise<string> {
  const file = path.join(root, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, typeof body === 'string' ? body : JSON.stringify(body), { encoding: 'utf8', mode: 0o600 })
  return file
}

describe('Grok Build cursor::session decoding', () => {
  it('reads the measured cursor::session object (key, expiry, identity)', () => {
    const token = fakeJWT(NOW + 3_600_000, 'auth0|grok_user')
    const decoded = decodeGrokCursorSession(grokSession({
      key: token,
      refresh_token: 'synthetic-refresh',
      auth_mode: 'oidc',
      oidc_issuer: 'https://cursor.com',
      expires_at: new Date(NOW + 3_600_000).toISOString(),
      user_id: 'auth0|grok_user',
      api_origin: 'https://api2.cursor.sh',
    }))
    expect(decoded).toMatchObject({
      accessToken: token,
      expiresAt: NOW + 3_600_000,
      userId: 'auth0|grok_user',
      authMode: 'oidc',
      issuer: 'https://cursor.com',
      refreshToken: 'synthetic-refresh',
    })
  })

  it('also accepts flattened cursor::session.* keys', () => {
    const token = fakeJWT()
    const decoded = decodeGrokCursorSession(JSON.stringify({
      'cursor::session.key': token,
      'cursor::session.auth_mode': 'oidc',
      'cursor::session.oidc_issuer': 'https://cursor.com',
      'cursor::session.expires_at': new Date(NOW + 3_600_000).toISOString(),
      'cursor::session.user_id': 'auth0|flattened',
    }))
    expect(decoded).toMatchObject({ accessToken: token, userId: 'auth0|flattened' })
  })

  it('separates missing keys, other logins and malformed files', () => {
    expect(decodeGrokCursorSession(JSON.stringify({
      'https://auth.x.ai::client': { key: fakeJWT(), auth_mode: 'oidc' },
    }))).toBeNull()
    expect(decodeGrokCursorSession(grokSession({ auth_mode: 'oidc' }))).toBeNull()
    expect(decodeGrokCursorSession('not json')).toBe('malformed')
    expect(decodeGrokCursorSession('[]')).toBe('malformed')
    expect(decodeGrokCursorSession(grokSession({
      key: fakeJWT(), auth_mode: 'oidc', oidc_issuer: 'https://auth.x.ai',
    }))).toBeNull()
    expect(decodeGrokCursorSession(grokSession({
      key: fakeJWT(), auth_mode: 'api-key', oidc_issuer: 'https://cursor.com',
    }))).toBeNull()
  })
})

describe('Grok/Cursor auth path resolution', () => {
  it('honours CODEBURN_GROK_AUTH_FILE, then config, then GROK_HOME', () => {
    expect(grokAuthPath({ CODEBURN_GROK_AUTH_FILE: '/env/auth.json', GROK_HOME: '/home' }, '/home', '/config/auth.json'))
      .toBe('/env/auth.json')
    expect(grokAuthPath({ GROK_HOME: '/home/.grok' }, '/home', '/config/auth.json'))
      .toBe('/config/auth.json')
    expect(grokAuthPath({ GROK_HOME: '/home/.grok' }, '/home'))
      .toBe('/home/.grok/auth.json')
    expect(grokCursorAuthPaths({ CODEBURN_GROK_AUTH_FILE: '~/sandbox/auth.json' }, '/home'))
      .toEqual(['/home/sandbox/auth.json'])
  })

  it('keeps the Cursor CLI env/config order unchanged', () => {
    expect(cursorCliAuthPaths({ CODEBURN_CURSOR_AUTH_FILE: '/env/auth.json', XDG_CONFIG_HOME: '/xdg' }, '/home', '/config/auth.json'))
      .toEqual(['/env/auth.json', '/config/auth.json', '/xdg/cursor/auth.json'])
  })
})

describe('actionable login errors', () => {
  it('formats the Cursor CLI expiry with path and local time, never the token', () => {
    const token = fakeJWT(NOW - 8 * 86_400_000)
    const file = '/tmp/cursor-agency/auth.json'
    const message = cursorLoginExpiredMessage({
      token, source: 'cli', path: file, expiresAt: cursorTokenExpiry(token),
    }, NOW)
    expect(message).toContain(`Cursor CLI login in ${file} expired on`)
    expect(message).toContain(new Date(NOW - 8 * 86_400_000).toLocaleString())
    expect(message).toContain('cursor-agent login')
    expect(message).toContain('cs login')
    expect(message).not.toContain(token)
    expect(message).not.toContain(token.split('.')[1]!)
  })

  it('still uses the generic message for a non-JWT or an app session', () => {
    expect(cursorLoginExpiredMessage({ token: 'not-a-jwt', source: 'cli', path: '/x/auth.json' }, NOW)).toBeNull()
    expect(cursorLoginExpiredMessage({ token: fakeJWT(NOW - 1000), source: 'app' }, NOW)).toBeNull()
    expect(cursorTokenExpiry('not-a-jwt')).toBeNull()
  })

  it('prefers a live Grok Build Cursor session over a live Cursor CLI login', async () => {
    const grokToken = fakeJWT(NOW + 3_600_000, 'auth0|grok')
    await writeAuth('grok/auth.json', grokSession({
      key: grokToken, refresh_token: 'r', auth_mode: 'oidc', oidc_issuer: 'https://cursor.com',
      expires_at: new Date(NOW + 3_600_000).toISOString(), user_id: 'auth0|grok',
    }))
    await writeAuth('xdg/cursor/auth.json', { accessToken: fakeJWT(NOW + 3_600_000, 'auth0|old') })
    let cookie = ''
    const result = await fetchCursorQuota({
      now: () => NOW,
      fetch: (async (_url: string, init: RequestInit) => {
        cookie = new Headers(init.headers).get('Cookie') ?? ''
        return jsonResponse({ billingCycleEnd: '2026-09-01T00:00:00Z', individualUsage: { plan: { totalPercentUsed: 10 } } })
      }) as unknown as typeof fetch,
    })
    expect(result.quota.connection).toBe('connected')
    expect(result.quota.footerLines).toEqual(['Source: Grok Build login'])
    expect(cookie).toBe(`WorkosCursorSessionToken=grok%3A%3A${grokToken}`)
  })

  it('falls back to a live Cursor CLI login when the Grok Build session expired', async () => {
    await writeAuth('grok/auth.json', grokSession({
      key: fakeJWT(NOW - 3_600_000), auth_mode: 'oidc', oidc_issuer: 'https://cursor.com',
      expires_at: new Date(NOW - 3_600_000).toISOString(),
    }))
    const cliToken = fakeJWT(NOW + 3_600_000, 'auth0|old')
    await writeAuth('xdg/cursor/auth.json', { accessToken: cliToken })
    const result = await fetchCursorQuota({
      now: () => NOW,
      fetch: (async () => jsonResponse({ billingCycleEnd: '2026-09-01T00:00:00Z', individualUsage: { plan: { totalPercentUsed: 10 } } })) as unknown as typeof fetch,
    })
    expect(result.quota.connection).toBe('connected')
    expect(result.quota.footerLines).toEqual(['Source: Cursor CLI'])
  })

  it('names the expired Grok Build auth.json when it is the only login', async () => {
    const expired = fakeJWT(NOW - 3_600_000)
    const file = await writeAuth('grok/auth.json', grokSession({
      key: expired, auth_mode: 'oidc', oidc_issuer: 'https://cursor.com',
      expires_at: new Date(NOW - 3_600_000).toISOString(),
    }))
    const result = await fetchCursorQuota({ now: () => NOW, fetch: neverFetch })
    expect(result.quota.connection).toBe('terminalFailure')
    expect(result.quota.footerLines[0]).toContain(`Cursor login in ${file} expired on`)
    expect(result.quota.footerLines[0]).toContain('cs login')
    expect(result.quota.footerLines[0]).not.toContain(expired)
  })

  it('names the expired Cursor CLI auth.json for both Cursor and Grok Bot', async () => {
    const expired = fakeJWT(NOW - 3_600_000)
    const file = await writeAuth('custom/cursor-auth.json', { accessToken: expired, refreshToken: 'r' })
    process.env['CODEBURN_CURSOR_AUTH_FILE'] = file
    const cursor = await fetchCursorQuota({ now: () => NOW, fetch: neverFetch })
    expect(cursor.quota.connection).toBe('terminalFailure')
    expect(cursor.quota.footerLines[0]).toContain(`Cursor CLI login in ${file} expired on`)
    expect(cursor.quota.footerLines[0]).toContain('cursor-agent login')
    expect(cursor.quota.footerLines[0]).not.toContain(expired)

    const grokbot = await fetchGrokbotQuota({ now: () => NOW, fetch: neverFetch })
    expect(grokbot.quota.connection).toBe('terminalFailure')
    expect(grokbot.quota.footerLines[0]).toContain(`Cursor CLI login in ${file} expired on`)
    expect(grokbot.quota.footerLines[0]).not.toContain(expired)
  })

  it('keeps the generic Cursor message when the CLI file holds a non-JWT token', async () => {
    await writeAuth('custom/cursor-auth.json', { accessToken: 'opaque-not-a-jwt', refreshToken: 'r' })
    process.env['CODEBURN_CURSOR_AUTH_FILE'] = path.join(root, 'custom/cursor-auth.json')
    const result = await fetchCursorQuota({ now: () => NOW, fetch: neverFetch })
    expect(result.quota.connection).toBe('terminalFailure')
    expect(result.quota.footerLines[0]).toContain('expired or invalid')
  })

  it('sends a live Grok Build token to Grok Bot and labels the Grok account', async () => {
    const grokToken = fakeJWT(NOW + 3_600_000, 'auth0|grok')
    await writeAuth('grok/auth.json', grokSession({
      key: grokToken, auth_mode: 'oidc', oidc_issuer: 'https://cursor.com',
      expires_at: new Date(NOW + 3_600_000).toISOString(),
    }))
    let auth = ''
    const result = await fetchGrokbotQuota({
      now: () => NOW,
      fetch: (async (_url: string, init: RequestInit) => {
        auth = new Headers(init.headers).get('Authorization') ?? ''
        return jsonResponse({ usagePercent: 25, hasNonZeroIncludedLimit: true })
      }) as unknown as typeof fetch,
    })
    expect(result.quota.connection).toBe('connected')
    expect(auth).toBe(`Bearer ${grokToken}`)
    expect(result.quota.footerLines[0]).toContain('the account Grok Build is signed into')
  })

  it('reports the resolved file and expiry through the detailed resolver', async () => {
    const expired = fakeJWT(NOW - 1000)
    const file = path.join(root, 'xdg/cursor/auth.json')
    await writeAuth('xdg/cursor/auth.json', { accessToken: expired })
    const resolved = await resolveCursorAccessTokenDetailed({
      databasePath: path.join(root, 'nonexistent.vscdb'),
      loadAccessToken: async () => null,
      loadCliAccessToken: async () => expired,
    }, NOW)
    expect(resolved?.source).toBe('cli')
    expect(resolved?.path).toBe(file)
    expect(resolved?.expiresAt).toBe(NOW - 1000)
  })
})

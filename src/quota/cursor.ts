// Live Cursor quota via the app's own usage-summary endpoint (ported from the
// menubar's CursorSubscriptionService.swift):
//
// - GET https://cursor.com/api/usage-summary
//     Authenticated with the session cookie Cursor itself sends
//     (WorkosCursorSessionToken=<userId>%3A%3A<jwt>), not a bearer header.
//
// Credential: the access token the Cursor app already keeps in its own VS Code
// state database, under the ItemTable key `cursorAuth/accessToken`, opened
// read-only. Nothing is copied and nothing is written; CodeBurn never refreshes
// the session, so an expired token is terminal until the user signs in again.
// Cursor 3.27 stores that token as `cursor-safe-storage:v1:` (Chromium v10).
// That blob is not an expired login: unlock it with the Cursor Safe Storage
// keychain item, then apply the same JWT checks as a plaintext token.
//
// Fallback credential: the Cursor CLI (`cursor-agent`) keeps its own login in
// `$XDG_CONFIG_HOME/cursor/auth.json` (default `~/.config/cursor/auth.json`)
// as `{ accessToken, refreshToken }`. When the app has no usable session the
// CLI's access token is read the same way: read-only, never refreshed, and
// subject to the same JWT checks. `CODEBURN_CURSOR_AUTH_FILE` or the
// `cursorAuthFile` config setting names an extra file to try first (e.g. a
// sandboxed CLI install with its own home).
//
// Grok Build 2.0 (`cs login`) signs in through Cursor and keeps the Cursor OIDC
// session in `$GROK_HOME/auth.json` (default `~/.grok/auth.json`) under
// `cursor::session`: `{ key, refresh_token, auth_mode: "oidc",
// oidc_issuer: "https://cursor.com", expires_at, user_id, ... }`. `key` is the
// access token. `grokAuthFile` / `CODEBURN_GROK_AUTH_FILE` name another file.
// A live session there is preferred over the older Cursor CLI file; the app's
// own database session still wins, and both old files remain fallbacks.
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { grokAuthPath } from './grok.js'
import { quotaRequestSignal, readKeychainPassword, sanitizeError, type KeychainOutcome } from './security.js'
import type { QuotaProvider, QuotaWindow } from './types.js'

const USAGE_ENDPOINT = 'https://cursor.com/api/usage-summary'
const ACCESS_TOKEN_KEY = 'cursorAuth/accessToken'
const SOURCE_FOOTER = ['Source: Cursor app']
const CLI_SOURCE_FOOTER = ['Source: Cursor CLI']
const GROK_SOURCE_FOOTER = ['Source: Grok Build login']
const SIGNED_OUT_FOOTER = ['Sign in to the Cursor app (or run cursor-agent login), then click Retry.']
const EXPIRED_FOOTER = ['The Cursor app session is expired or invalid. Sign in again, then click Retry.']
const REJECTED_FOOTER = ['Cursor rejected the current app session. Sign in again, then click Retry.']
const UNREADABLE_FOOTER = ["Could not read the Cursor app's local session data. Quit and reopen Cursor, then click Retry."]
const RATE_LIMITED_FOOTER = ['Cursor rate-limited the quota request.']
const UNAVAILABLE_FOOTER = ['Cursor is temporarily unavailable.']
const PARSE_FOOTER = ['Cursor returned an unrecognized quota response.']
const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:'
const SAFE_STORAGE_SERVICE = 'Cursor Safe Storage'
// Cursor 3.27's account is "Cursor Key". Older Electron builds used "Cursor".
// No service-only lookup: after a Deny it finds the same item and asks again.
const SAFE_STORAGE_ACCOUNTS: (string | null)[] = ['Cursor Key', 'Cursor']

/** Cursor is an Electron app, so its state database follows the VS Code layout
 *  of whichever platform it runs on. */
export function cursorDatabasePath(
  platform: string = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
  }
  if (platform === 'win32') {
    return path.join(home, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
  }
  return path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
}

export type CursorKeychainReader = (
  service: string,
  accounts: (string | null)[],
) => Promise<KeychainOutcome>

/** A token read from a login file, with the provenance the error copy needs. */
export type CursorFileToken = {
  token: string
  path?: string
  /** ms epoch from the JWT exp or the file's own expires_at; null when unknown. */
  expiresAt?: number | null
}

export type CursorTokenSource = 'app' | 'grok' | 'cli'

export type CursorResolvedToken = {
  token: string
  source: CursorTokenSource
  path?: string
  expiresAt?: number | null
}

export type CursorResolutionDeps = Pick<CursorDeps, 'databasePath' | 'loadAccessToken' | 'loadCliAccessToken'> & {
  loadGrokAccessToken?: () => Promise<CursorFileToken | null>
  loadCliAccessTokenDetails?: () => Promise<CursorFileToken | null>
}

export type CursorDeps = {
  fetch: typeof fetch
  databasePath: string
  /** Resolves the app's access token; `null` when Cursor is not signed in. */
  loadAccessToken: (databasePath: string) => Promise<string | null>
  now: () => number
  /** Unlocks `cursor-safe-storage:v1:` tokens. Tests inject this; live uses the login keychain. */
  readKeychain: CursorKeychainReader
  /** Resolves the Cursor CLI's access token; used only when the app has no usable session. */
  loadCliAccessToken: () => Promise<string | null>
  /** Resolves the Cursor OIDC session in Grok Build's auth.json. */
  loadGrokAccessToken?: () => Promise<CursorFileToken | null>
  /** CLI token with file provenance; preferred over the bare string loader. */
  loadCliAccessTokenDetails?: () => Promise<CursorFileToken | null>
}

/** Where the Cursor CLI keeps its login, most specific first: an explicit
 *  override (env, then config), then the XDG location the CLI itself uses. */
export function cursorCliAuthPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  configured?: string | null,
): string[] {
  const expand = (value: string) => value.startsWith('~/') ? path.join(home, value.slice(2)) : value
  const xdg = env['XDG_CONFIG_HOME']?.trim()
  const candidates = [
    env['CODEBURN_CURSOR_AUTH_FILE']?.trim(),
    configured?.trim(),
    path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config'), 'cursor', 'auth.json'),
  ].filter((value): value is string => !!value).map(expand)
  return [...new Set(candidates)]
}

/** Where Grok Build keeps the Cursor OIDC session, most specific first. */
export function grokCursorAuthPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  configured?: string | null,
): string[] {
  return [grokAuthPath(env, home, configured)]
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseExpiryMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Grok Build writes expires_at as an RFC 3339 string; tolerate numeric
    // seconds or milliseconds from older/other builds.
    return value < 1e12 ? value * 1000 : value
  }
  const raw = nonEmptyString(value)
  if (!raw) return null
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

export type GrokCursorSession = {
  accessToken: string
  expiresAt: number | null
  userId: string | null
  authMode: string | null
  issuer: string | null
  refreshToken: string | null
}

/**
 * Read the Cursor OIDC session out of a Grok Build auth.json. The measured
 * 2.0 shape is one top-level `cursor::session` object whose `key` is the access
 * token and whose `expires_at` is RFC 3339. Flattened `cursor::session.<field>`
 * keys are accepted too, so a different serialization cannot silently break
 * the lookup. Returns 'malformed' only for a file that is not a JSON object.
 */
export function decodeGrokCursorSession(raw: string): GrokCursorSession | 'malformed' | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return 'malformed'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'malformed'
  const root = parsed as Record<string, unknown>
  const fields: Record<string, unknown> = {}
  const direct = root['cursor::session']
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    Object.assign(fields, direct as Record<string, unknown>)
  }
  let sawSessionKey = direct !== undefined
  for (const [key, value] of Object.entries(root)) {
    if (!key.startsWith('cursor::session.')) continue
    sawSessionKey = true
    const field = key.slice('cursor::session.'.length)
    if (field && !(field in fields)) fields[field] = value
  }
  if (!sawSessionKey) return null

  // The key itself already scopes this to Cursor; when the file states a mode
  // or issuer, refuse a non-OIDC or non-Cursor entry rather than sending it.
  const authMode = nonEmptyString(fields['auth_mode'])
  if (authMode && authMode.toLowerCase() !== 'oidc') return null
  const issuer = nonEmptyString(fields['oidc_issuer'])
  if (issuer) {
    let host = ''
    try {
      host = new URL(issuer).hostname.toLowerCase()
    } catch {
      return null
    }
    if (host !== 'cursor.com' && !host.endsWith('.cursor.com')) return null
  }

  const accessToken = nonEmptyString(fields['key'])
    ?? nonEmptyString(fields['accessToken'])
    ?? nonEmptyString(fields['access_token'])
  if (!accessToken) return null
  const tokenExpiry = cursorTokenExpiry(accessToken)
  const fileExpiry = parseExpiryMs(fields['expires_at'])
  const expiries = [tokenExpiry, fileExpiry].filter((value): value is number => value !== null)
  return {
    accessToken,
    expiresAt: expiries.length > 0 ? Math.min(...expiries) : null,
    userId: nonEmptyString(fields['user_id']),
    authMode,
    issuer,
    refreshToken: nonEmptyString(fields['refresh_token']),
  }
}

async function readCliAccessToken(file: string): Promise<string | null> {
  if (!existsSync(file)) return null
  const parsed = JSON.parse(await readFile(file, 'utf-8')) as { accessToken?: unknown }
  const token = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
  return token.length > 0 ? token : null
}

async function readCliTokenFile(file: string): Promise<CursorFileToken | null> {
  const token = await readCliAccessToken(file)
  if (!token) return null
  return { token, path: file, expiresAt: cursorTokenExpiry(token) }
}

async function readGrokTokenFile(file: string): Promise<CursorFileToken | null> {
  if (!existsSync(file)) return null
  const session = decodeGrokCursorSession(await readFile(file, 'utf-8'))
  if (!session || session === 'malformed') return null
  return { token: session.accessToken, path: file, expiresAt: session.expiresAt }
}

function tokenIsLive(item: CursorFileToken, now: number): boolean {
  if (cursorSessionCookie(item.token, now) === null) return false
  const expiresAt = item.expiresAt ?? cursorTokenExpiry(item.token)
  // 60s skew matches cursorSessionCookie: a token about to die is already unusable.
  return expiresAt === null || expiresAt - now > 60_000
}

async function scanTokenFiles(
  paths: string[],
  read: (file: string) => Promise<CursorFileToken | null>,
  now: number,
): Promise<{ live: CursorFileToken | null; fallback: CursorFileToken | null }> {
  let fallback: CursorFileToken | null = null
  for (const file of paths) {
    let item: CursorFileToken | null
    try {
      item = await read(file)
    } catch {
      continue
    }
    if (!item) continue
    const candidate = { ...item, path: item.path ?? file, expiresAt: item.expiresAt ?? cursorTokenExpiry(item.token) }
    if (tokenIsLive(candidate, now)) return { live: candidate, fallback }
    fallback ??= candidate
  }
  return { live: null, fallback }
}

/**
 * Read-only lookup of the Cursor CLI's access token. Returns the first token
 * that is a live JWT; when none is, the first one found (so the caller reports
 * an expired session rather than a signed-out one). A malformed file is skipped.
 */
export async function cursorAccessTokenFromCliAuth(
  paths: string[],
  now: number = Date.now(),
): Promise<string | null> {
  const { live, fallback } = await scanTokenFiles(paths, readCliTokenFile, now)
  return (live ?? fallback)?.token ?? null
}

async function configuredCursorAuthFile(): Promise<string | undefined> {
  let configured: string | undefined
  try {
    const { readConfig } = await import('../config.js')
    configured = (await readConfig()).cursorAuthFile
  } catch {
    configured = undefined
  }
  return configured
}

async function defaultCliAccessTokenDetails(): Promise<CursorFileToken | null> {
  const configured = await configuredCursorAuthFile()
  const { live, fallback } = await scanTokenFiles(
    cursorCliAuthPaths(process.env, os.homedir(), configured),
    readCliTokenFile,
    Date.now(),
  )
  return live ?? fallback
}

async function defaultCliAccessToken(): Promise<string | null> {
  return (await defaultCliAccessTokenDetails())?.token ?? null
}

async function configuredGrokAuthFile(): Promise<string | undefined> {
  let configured: string | undefined
  try {
    const { readConfig } = await import('../config.js')
    configured = (await readConfig()).grokAuthFile
  } catch {
    configured = undefined
  }
  return configured
}

async function defaultGrokAccessTokenDetails(): Promise<CursorFileToken | null> {
  const configured = await configuredGrokAuthFile()
  const { live, fallback } = await scanTokenFiles(
    grokCursorAuthPaths(process.env, os.homedir(), configured),
    readGrokTokenFile,
    Date.now(),
  )
  return live ?? fallback
}

async function cursorCliPathForDiagnostics(): Promise<string | undefined> {
  const configured = await configuredCursorAuthFile()
  return cursorCliAuthPaths(process.env, os.homedir(), configured)[0]
}

async function grokAuthPathForDiagnostics(): Promise<string | undefined> {
  const configured = await configuredGrokAuthFile()
  return grokCursorAuthPaths(process.env, os.homedir(), configured)[0]
}

function fileResolution(item: CursorFileToken, source: CursorTokenSource): CursorResolvedToken {
  return {
    token: item.token,
    source,
    ...(item.path ? { path: item.path } : {}),
    ...(item.expiresAt != null ? { expiresAt: item.expiresAt } : {}),
  }
}

/**
 * Full resolution with the file path and expiry the actionable error copy
 * needs. Order: the app's live session, then a live Grok Build Cursor session,
 * then a live Cursor CLI login. When none is live the first expired token is
 * returned (app, then Grok, then CLI) so the caller can say what failed.
 */
export async function resolveCursorAccessTokenDetailed(
  deps: CursorResolutionDeps,
  now: number,
): Promise<CursorResolvedToken | null> {
  let appToken: string | null = null
  let appError: unknown = null
  try {
    appToken = (await deps.loadAccessToken(deps.databasePath))?.trim() || null
  } catch (error) {
    appError = error
  }
  if (appToken && (isCursorSafeStorageToken(appToken) || cursorSessionCookie(appToken, now) !== null)) {
    return { token: appToken, source: 'app' }
  }

  let grokItem: CursorFileToken | null = null
  try {
    grokItem = await deps.loadGrokAccessToken?.() ?? null
  } catch {
    grokItem = null
  }
  if (grokItem) {
    if (!grokItem.path) grokItem.path = await grokAuthPathForDiagnostics()
    grokItem = { ...grokItem, expiresAt: grokItem.expiresAt ?? cursorTokenExpiry(grokItem.token) }
    if (tokenIsLive(grokItem, now)) return fileResolution(grokItem, 'grok')
  }

  let cliItem: CursorFileToken | null = null
  try {
    if (deps.loadCliAccessTokenDetails) {
      cliItem = await deps.loadCliAccessTokenDetails()
    } else {
      const token = (await deps.loadCliAccessToken())?.trim() || null
      cliItem = token ? { token, expiresAt: cursorTokenExpiry(token) } : null
    }
  } catch {
    cliItem = null
  }
  if (cliItem) {
    if (!cliItem.path) cliItem.path = await cursorCliPathForDiagnostics()
    cliItem = { ...cliItem, expiresAt: cliItem.expiresAt ?? cursorTokenExpiry(cliItem.token) }
    if (tokenIsLive(cliItem, now)) return fileResolution(cliItem, 'cli')
  }

  if (appError !== null) throw appError
  if (appToken) return { token: appToken, source: 'app' }
  if (grokItem) return fileResolution(grokItem, 'grok')
  return cliItem ? fileResolution(cliItem, 'cli') : null
}

/**
 * Backward-compatible shape (token + source only); callers that need the
 * file path for an expiry message use resolveCursorAccessTokenDetailed.
 */
export async function resolveCursorAccessToken(
  deps: CursorResolutionDeps,
  now: number,
): Promise<{ token: string; source: CursorTokenSource } | null> {
  const resolved = await resolveCursorAccessTokenDetailed(deps, now)
  return resolved ? { token: resolved.token, source: resolved.source } : null
}

type CredentialLoaderOptions = {
  loadAccessToken?: unknown
  loadCliAccessToken?: () => Promise<string | null>
  loadGrokAccessToken?: () => Promise<CursorFileToken | null>
  loadCliAccessTokenDetails?: () => Promise<CursorFileToken | null>
}

/** A caller that injects any credential loader owns every source, so no real
 *  login file is read behind its back (tests stay hermetic). */
export function cliLoaderFor(options: CredentialLoaderOptions): () => Promise<string | null> {
  return options.loadCliAccessToken
    ?? (options.loadAccessToken || options.loadGrokAccessToken || options.loadCliAccessTokenDetails
      ? async () => null
      : defaultCliAccessToken)
}

export function grokLoaderFor(options: CredentialLoaderOptions): () => Promise<CursorFileToken | null> {
  return options.loadGrokAccessToken
    ?? (options.loadAccessToken || options.loadCliAccessToken || options.loadCliAccessTokenDetails
      ? async () => null
      : defaultGrokAccessTokenDetails)
}

function cliDetailsLoaderFor(options: CredentialLoaderOptions): () => Promise<CursorFileToken | null> {
  if (options.loadCliAccessTokenDetails) return options.loadCliAccessTokenDetails
  if (options.loadCliAccessToken) {
    const load = options.loadCliAccessToken
    return async () => {
      const token = (await load())?.trim() || null
      return token ? { token, expiresAt: cursorTokenExpiry(token) } : null
    }
  }
  if (options.loadAccessToken || options.loadGrokAccessToken) return async () => null
  return defaultCliAccessTokenDetails
}

export function cursorCredentialLoadersFor(options: CredentialLoaderOptions): Pick<
  CursorDeps,
  'loadCliAccessToken' | 'loadGrokAccessToken' | 'loadCliAccessTokenDetails'
> {
  return {
    loadCliAccessToken: cliLoaderFor(options),
    loadGrokAccessToken: grokLoaderFor(options),
    loadCliAccessTokenDetails: cliDetailsLoaderFor(options),
  }
}

/** The actionable expiry message for a file-sourced token, or null when the
 *  token is live/unknown or came from the app's encrypted store. Never includes
 *  token contents. */
export function cursorLoginExpiredMessage(resolved: CursorResolvedToken, now: number): string | null {
  if (resolved.source === 'app' || !resolved.path) return null
  const expiresAt = resolved.expiresAt ?? cursorTokenExpiry(resolved.token)
  if (expiresAt === null || expiresAt > now) return null
  const at = new Date(expiresAt).toLocaleString()
  if (resolved.source === 'grok') {
    return `Cursor login in ${resolved.path} expired on ${at}. Run \`cs login\` (or \`cursor-agent login\`), then click Retry.`
  }
  return `Cursor CLI login in ${resolved.path} expired on ${at}. Run \`cursor-agent login\` (or \`cs login\` in the sandbox), then click Retry.`
}

/**
 * Read-only lookup of one row in Cursor's state database. The sqlite driver is
 * imported lazily so a machine without Cursor never loads it.
 */
export async function cursorAccessTokenFromDatabase(databasePath: string): Promise<string | null> {
  if (!existsSync(databasePath)) return null
  const { blobToText, openDatabase } = await import('../sqlite.js')
  const db = openDatabase(databasePath)
  try {
    const rows = db.query<{ value: Uint8Array | string | null }>(
      'SELECT CAST(value AS BLOB) AS value FROM ItemTable WHERE key = ? LIMIT 1',
      [ACCESS_TOKEN_KEY],
    )
    const value = blobToText(rows[0]?.value).trim()
    return value.length > 0 ? value : null
  } finally {
    db.close()
  }
}

// Resolved per call so a caller can change the platform the path is derived
// from without reloading the module.
function defaultDeps(): CursorDeps {
  return {
    fetch: globalThis.fetch,
    databasePath: cursorDatabasePath(),
    loadAccessToken: cursorAccessTokenFromDatabase,
    now: Date.now,
    readKeychain: (service, accounts) => readKeychainPassword(service, accounts),
    loadCliAccessToken: defaultCliAccessToken,
    loadGrokAccessToken: defaultGrokAccessTokenDetails,
    loadCliAccessTokenDetails: defaultCliAccessTokenDetails,
  }
}

/** Only macOS has a keychain prompt to allow; elsewhere CodeBurn cannot open the session yet. */
export function cursorLockedMessage(platform: string = process.platform): string {
  if (platform === 'darwin') return 'Cursor encrypted its app session. Run codeburn import cursor --sync, then allow the Cursor Safe Storage keychain prompt.'
  return `Cursor encrypted its app session, which CodeBurn cannot unlock on ${platform === 'win32' ? 'Windows' : 'Linux'} yet.`
}

export function isCursorSafeStorageToken(token: string): boolean {
  return token.startsWith(SAFE_STORAGE_PREFIX)
}

/**
 * Chromium safe-storage v10: PBKDF2-HMAC-SHA1(password, "saltysalt", 1003, 16)
 * and AES-128-CBC with a 16-space IV. Returns the plaintext JWT, or null when
 * the blob is not v1/v10 or the password does not open it.
 */
export function decryptCursorSafeStorage(token: string, password: string): string | null {
  if (!isCursorSafeStorageToken(token)) return token
  const rest = token.slice(SAFE_STORAGE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep < 0 || rest.slice(0, sep) !== 'v1') return null
  const blob = Buffer.from(rest.slice(sep + 1), 'base64')
  if (blob.length < 4 || blob.subarray(0, 3).toString('utf8') !== 'v10') return null
  try {
    // `security -w` appends a newline. The shared keychain reader keeps it for
    // callers whose secret is line-wrapped JSON; AES will not open with it.
    const key = pbkdf2Sync(Buffer.from(password.trim(), 'utf8'), 'saltysalt', 1003, 16, 'sha1')
    const iv = Buffer.alloc(16, 0x20)
    const decipher = createDecipheriv('aes-128-cbc', key, iv)
    const plain = Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]).toString('utf8').trim()
    return plain.length > 0 ? plain : null
  } catch {
    return null
  }
}

export async function unwrapCursorStoredToken(
  token: string,
  readKeychain: CursorKeychainReader,
): Promise<{ token: string } | { locked: true }> {
  if (!isCursorSafeStorageToken(token)) return { token }
  const key = await readKeychain(SAFE_STORAGE_SERVICE, SAFE_STORAGE_ACCOUNTS)
  if (key.status !== 'found') return { locked: true }
  const jwt = decryptCursorSafeStorage(token, key.value)
  return jwt ? { token: jwt } : { locked: true }
}

function empty(connection: QuotaProvider['connection'], footerLines: string[] = []): QuotaProvider {
  return { provider: 'cursor', connection, primary: null, details: [], planLabel: null, footerLines }
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Provider-reported percentages are 0..100 and never negative; a value above
 *  the limit clamps rather than overflowing the bar. */
function providerPercent(value: unknown): number | null {
  const parsed = num(value)
  if (parsed === null || parsed < 0) return null
  return Math.min(1, parsed / 100)
}

function ratio(used: unknown, limit: unknown): number | null {
  const usedValue = num(used)
  const limitValue = num(limit)
  if (usedValue === null || limitValue === null || usedValue < 0 || limitValue <= 0) return null
  return Math.min(1, Math.max(0, usedValue / limitValue))
}

function resetsAt(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

function planLabel(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const raw = value.trim()
  const known: Record<string, string> = {
    pro: 'Pro', pro_plus: 'Pro Plus', 'pro plus': 'Pro Plus', business: 'Business',
    enterprise: 'Enterprise', hobby: 'Hobby', free: 'Hobby', ultra: 'Ultra',
  }
  return known[raw.toLowerCase()] ?? raw
}

/** `null` when the payload carries no usable percentage. */
export function decodeCursorUsage(body: unknown): QuotaProvider | null {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  const plan = data.individualUsage?.plan
  const overall = data.individualUsage?.overall
  const pooled = data.teamUsage?.pooled
  const teamOnDemand = data.teamUsage?.onDemand
  const auto = providerPercent(plan?.autoPercentUsed)
  const api = providerPercent(plan?.apiPercentUsed)

  // A capacity gauge must surface the pool that is about to run out, so the
  // fallback takes the worse of the two rather than averaging them.
  const monthly = providerPercent(plan?.totalPercentUsed)
    ?? (auto !== null && api !== null ? Math.max(auto, api) : api ?? auto)
    ?? ratio(plan?.used, plan?.limit)
    ?? ratio(overall?.used, overall?.limit)
    ?? ratio(pooled?.used, pooled?.limit)
    ?? (data.isUnlimited === true ? 0 : null)
  // Enterprise team seats report no individual meter; the team on-demand
  // meter is the only structured used/limit pair in their payload.
  const teamOnDemandPercent = teamOnDemand?.enabled === false ? null : ratio(teamOnDemand?.used, teamOnDemand?.limit)
  const primaryPercent = monthly ?? teamOnDemandPercent
  if (primaryPercent === null) return null

  const reset = resetsAt(data.billingCycleEnd)
  const primary: QuotaWindow = { label: monthly === null ? 'Team on-demand' : 'Monthly', percent: primaryPercent, resetsAt: reset }
  const details = [primary]
  if (auto !== null) details.push({ label: 'Auto', percent: auto, resetsAt: reset })
  if (api !== null) details.push({ label: 'API', percent: api, resetsAt: reset })
  const onDemand = data.individualUsage?.onDemand
  const onDemandPercent = onDemand?.enabled === false ? null : ratio(onDemand?.used, onDemand?.limit)
  if (onDemandPercent !== null) details.push({ label: 'On-demand', percent: onDemandPercent, resetsAt: reset })
  const teamPercent = ratio(pooled?.used, pooled?.limit)
  if (teamPercent !== null) details.push({ label: 'Team pool', percent: teamPercent, resetsAt: reset })
  if (monthly !== null && teamOnDemandPercent !== null) details.push({ label: 'Team on-demand', percent: teamOnDemandPercent, resetsAt: reset })

  return {
    provider: 'cursor', connection: 'connected',
    primary, details,
    planLabel: planLabel(data.membershipType),
    footerLines: SOURCE_FOOTER,
  }
}

function decodeBase64Url(value: string): string | null {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - base64.length % 4) % 4)
  try {
    return Buffer.from(padded, 'base64').toString('utf8')
  } catch {
    return null
  }
}

export function cursorTokenClaims(token: string): { sub: string; exp: number | null } | null {
  const claims = decodeJwtPayload(token)
  if (claims === null) return null
  if (typeof claims['sub'] !== 'string') return null
  return { sub: claims['sub'], exp: num(claims['exp']) }
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const payload = decodeBase64Url(parts[1]!)
  if (payload === null) return null
  try {
    const parsed = JSON.parse(payload) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** JWT `exp` in ms epoch, or null for a non-JWT / payload without a numeric exp. */
export function cursorTokenExpiry(token: string): number | null {
  const claims = decodeJwtPayload(token)
  const exp = claims ? num(claims['exp']) : null
  return exp === null ? null : exp * 1000
}

/**
 * Cursor's web session is the JWT plus the user id encoded inside it. Anything
 * that is not a live three-part token with a usable subject is an expired or
 * invalid session, never a request worth making.
 */
export function cursorSessionCookie(token: string, now: number): string | null {
  const claims = cursorTokenClaims(token)
  if (claims === null) return null
  const userId = claims.sub.split('|').filter(part => part.length > 0).pop()
  if (!userId || !/^[A-Za-z0-9._-]+$/.test(userId)) return null
  const expiresAt = claims.exp
  // 60s skew, matching the menubar: a token about to die is already useless.
  if (expiresAt === null || expiresAt * 1000 - now <= 60_000) return null
  return `WorkosCursorSessionToken=${userId}%3A%3A${token}`
}

export type CursorResult = { quota: QuotaProvider; retryAfterSeconds?: number }

export async function fetchCursorQuota(options: Partial<CursorDeps> & { signal?: AbortSignal; allowKeychain?: boolean } = {}): Promise<CursorResult> {
  const deps = { ...defaultDeps(), ...options, ...cursorCredentialLoadersFor(options) }
  let resolved: CursorResolvedToken | null
  try {
    resolved = await resolveCursorAccessTokenDetailed(deps, deps.now())
  } catch (error) {
    // Cursor holding a write lock, or a database this build cannot open, is a
    // local condition that clears itself; never a signed-out user.
    console.warn(`Cursor quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure', UNREADABLE_FOOTER) }
  }
  if (!resolved) return { quota: empty('disconnected', SIGNED_OUT_FOOTER) }
  const expiredMessage = cursorLoginExpiredMessage(resolved, deps.now())
  if (expiredMessage) return { quota: empty('terminalFailure', [expiredMessage]) }
  const token = resolved.token

  // Keychain consent is user-initiated, as for Claude: only a caller that says so may raise the prompt.
  if (isCursorSafeStorageToken(token) && !options.allowKeychain) return { quota: empty('terminalFailure', [cursorLockedMessage()]) }
  const unwrapped = await unwrapCursorStoredToken(token, deps.readKeychain)
  if ('locked' in unwrapped) return { quota: empty('terminalFailure', [cursorLockedMessage()]) }
  const cookie = cursorSessionCookie(unwrapped.token, deps.now())
  if (cookie === null) return { quota: empty('terminalFailure', EXPIRED_FOOTER) }

  try {
    const response = await deps.fetch(USAGE_ENDPOINT, {
      method: 'GET', signal: quotaRequestSignal(options.signal),
      headers: { Accept: 'application/json', Cookie: cookie, 'User-Agent': 'CodeBurn' },
    })
    if (response.status === 401 || response.status === 403) return { quota: empty('terminalFailure', REJECTED_FOOTER) }
    if (response.status === 429) {
      const raw = response.headers.get('Retry-After')
      const seconds = raw === null ? NaN : Number(raw)
      return {
        quota: { ...empty('transientFailure', RATE_LIMITED_FOOTER), rateLimited: true },
        retryAfterSeconds: Math.max(Number.isFinite(seconds) ? Math.ceil(seconds) : 300, 60),
      }
    }
    if (response.status >= 500) return { quota: empty('transientFailure', UNAVAILABLE_FOOTER) }
    if (!response.ok) return { quota: empty('transientFailure', PARSE_FOOTER) }
    // Never log the body - it carries account data.
    const quota = decodeCursorUsage(await response.json())
    if (quota && resolved.source === 'cli') return { quota: { ...quota, footerLines: CLI_SOURCE_FOOTER } }
    if (quota && resolved.source === 'grok') return { quota: { ...quota, footerLines: GROK_SOURCE_FOOTER } }
    return { quota: quota ?? empty('transientFailure', PARSE_FOOTER) }
  } catch (error) {
    console.warn(`Cursor quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}

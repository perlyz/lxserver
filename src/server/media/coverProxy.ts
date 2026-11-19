import http from 'http'
import {
    getProxyAgent,
    isHostMarkedProxy,
    isNetworkFailureError,
    markHostProxyResult,
    resolveSmartProxyAgent,
} from '../../modules/utils/proxy.js'
import { resolvePublicUrl } from '../auth/security'

/**
 * 封面图片代理与缓存（图片显示核心实现）
 *
 * 崩溃防护（本模块核心目标之一）：
 * - handleGetCoverArt / proxyCoverImage 全链路 try/catch，fetch 异常不会冒泡到事件循环导致 worker 崩溃。
 * - 缓存带条目数与总字节上限（COVER_CACHE_MAX / COVER_CACHE_MAX_BYTES），避免长期运行 Buffer 堆积引发 OOM 崩溃。
 *
 * - 内存缓存：按图片 URL 缓存抓取到的字节。客户端刷新时会并发重抓几十张 QQ 封面，
 *   若每次都回源易被图片 CDN 限流导致大量 204（封面空白）。缓存后刷新直接命中，规避限流。
 * - 按域名并发信号量 + In-flight 去重：对单一 CDN 域名限制并发同时不阻塞其他域名，
 *   并发到达的相同 URL 复用同一回源请求。
 * - 失败重试 + 负缓存 + 过期降级：降低空白封面概率，回源彻底失败时仍返回过期缓存而非消失。
 */

const coverImageCache = new Map<string, { ts: number, buf: Buffer, ct: string }>()
const COVER_CACHE_TTL = 7 * 24 * 60 * 60 * 1000
const COVER_CACHE_MAX = 3000
const COVER_CACHE_MAX_BYTES = 100 * 1024 * 1024
const MAX_COVER_BYTES = 10 * 1024 * 1024
let coverCacheBytes = 0

const coverFailCache = new Map<string, number>()
const COVER_FAIL_TTL = 30 * 1000
const COVER_FAIL_MAX = 500
const DEFAULT_RETRY_DELAY_MS = 400
const GLOBAL_MAX_CONCURRENT = 8
const HOST_MAX_CONCURRENT = 2

const inFlightFetches = new Map<string, Promise<{ buf: Buffer, ct: string } | null>>()

function coverCacheSet(key: string, val: { ts: number, buf: Buffer, ct: string }) {
    const existing = coverImageCache.get(key)
    if (existing) {
        coverCacheBytes -= existing.buf.length
        coverImageCache.delete(key)
    }
    coverImageCache.set(key, val)
    coverCacheBytes += val.buf.length
    coverFailCache.delete(key)
    // 容量上限：超出条目数或总字节上限时淘汰最旧条目，避免长期运行 Buffer 堆积导致 OOM 崩溃
    while (coverImageCache.size > COVER_CACHE_MAX || coverCacheBytes > COVER_CACHE_MAX_BYTES) {
        const oldest = coverImageCache.keys().next().value
        if (oldest === undefined) break
        const evicted = coverImageCache.get(oldest)
        if (evicted) coverCacheBytes -= evicted.buf.length
        coverImageCache.delete(oldest)
    }
}

function coverFailSet(key: string, ts: number) {
    coverFailCache.set(key, ts)
    if (coverFailCache.size > COVER_FAIL_MAX) {
        const oldest = coverFailCache.keys().next().value
        if (oldest !== undefined) coverFailCache.delete(oldest)
    }
}

// 并发信号量：按域名独立限流（防单图床 CDN 如 QQ 并发过高被封），同时限制全局总并发
const globalSem = { active: 0, max: GLOBAL_MAX_CONCURRENT, waiters: [] as Array<() => void> }
const hostSems = new Map<string, { active: number, max: number, waiters: Array<() => void> }>()

function semAcquire(sem: { active: number, max: number, waiters: Array<() => void> }): Promise<void> {
    return new Promise<void>((resolve) => {
        if (sem.active < sem.max) {
            sem.active++
            resolve()
        } else {
            sem.waiters.push(resolve)
        }
    })
}

function semRelease(sem: { active: number, max: number, waiters: Array<() => void> }) {
    sem.active = Math.max(0, sem.active - 1)
    const next = sem.waiters.shift()
    if (next) {
        sem.active++
        next()
    }
}

function getHostSem(url: string) {
    let host = 'default'
    try { host = new URL(url).hostname || 'default' } catch { /* ignore */ }
    let sem = hostSems.get(host)
    if (!sem) {
        sem = { active: 0, max: HOST_MAX_CONCURRENT, waiters: [] }
        hostSems.set(host, sem)
    }
    return { host, sem }
}

async function acquireCoverSlot(url: string): Promise<() => void> {
    const { sem: hostSem } = getHostSem(url)
    // 严格按 host -> global 顺序加锁，避免跨锁死锁；并允许不同域名互不阻塞
    await semAcquire(hostSem)
    try {
        await semAcquire(globalSem)
    } catch (e) {
        semRelease(hostSem)
        throw e
    }
    return () => {
        semRelease(globalSem)
        semRelease(hostSem)
        if (hostSem.active === 0 && hostSem.waiters.length === 0) {
            for (const [key, s] of hostSems.entries()) {
                if (s === hostSem) {
                    hostSems.delete(key)
                    break
                }
            }
        }
    }
}

/**
 * 尽力而为地按请求尺寸改写上游图片 URL（OpenSubsonic coverArtScaling）。
 *
 * 服务端没有 sharp（生产镜像 `npm install --omit=dev` 不会装它），无法真正缩放字节；
 * 但腾讯/网易的图片尺寸本来就编码在 URL 里，改写它就能拿到对应尺寸的图。
 * 无法识别的域名原样返回——客户端仍能正常显示，只是图更大。
 */
function applyImageSize(url: string, size: number): string {
    if (!url || !/^https?:\/\//.test(url) || !(size > 0)) return url
    const s = Math.max(16, Math.min(Math.floor(size), 1500))
    // 腾讯：.../T002R800x800M000<mid>.jpg
    if (/y\.gtimg\.cn\/.*\/T\d{3}R\d+x\d+M/.test(url)) {
        return url.replace(/(T\d{3}R)\d+x\d+(M)/, `$1${s}x${s}$2`)
    }
    // 网易：追加或替换 ?param=WxH
    if (/music\.126\.net/.test(url)) {
        const param = `${s}y${s}`
        if (/[?&]param=/.test(url)) return url.replace(/([?&]param=)[^&]*/, `$1${param}`)
        return url + (url.includes('?') ? '&' : '?') + `param=${param}`
    }
    return url
}

export interface CoverProxyOptions {
    fetchTimeoutMs?: number
    retryDelayMs?: number
    negativeTtlMs?: number
    allowPrivateUrlForTest?: boolean
}

export function resetCoverProxyCacheForTest() {
    coverImageCache.clear()
    coverCacheBytes = 0
    coverFailCache.clear()
    inFlightFetches.clear()
}

type FetchAttemptResult =
    | { ok: true, buf: Buffer, ct: string }
    | { ok: false, reason: 'http' | 'network' }

async function fetchWithNeedle(
    targetUrl: string,
    agent: any,
    timeoutMs: number,
    allowPrivateUrlForTest?: boolean,
): Promise<FetchAttemptResult> {
    let currentUrl = targetUrl
    const needle = (await import('needle')).default
    for (let hop = 0; hop <= 3; hop++) {
        if (!allowPrivateUrlForTest) await resolvePublicUrl(currentUrl)
        const r: any = await needle('get', currentUrl, null, {
            agent,
            response_timeout: timeoutMs,
            follow_max: 0,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
        } as any)
        const status: number = r?.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(status) && r?.headers?.location) {
            currentUrl = new URL(String(r.headers.location), currentUrl).href
            continue
        }
        if (status < 200 || status >= 300) return { ok: false, reason: 'http' }
        const buf = Buffer.isBuffer(r?.body) ? r.body : Buffer.from(r?.raw || [])
        if (buf.length === 0 || buf.length > MAX_COVER_BYTES) return { ok: false, reason: 'http' }
        const upstreamCt: string = r?.headers?.['content-type'] || ''
        const ct = upstreamCt.startsWith('image/') ? upstreamCt.split(';')[0].trim() : 'image/jpeg'
        return { ok: true, buf, ct }
    }
    return { ok: false, reason: 'http' }
}

async function fetchDirect(
    targetUrl: string,
    timeoutMs: number,
    allowPrivateUrlForTest?: boolean,
): Promise<FetchAttemptResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        let currentUrl = targetUrl
        for (let hop = 0; hop <= 3; hop++) {
            if (!allowPrivateUrlForTest) await resolvePublicUrl(currentUrl)
            const imgResp = await fetch(currentUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
                redirect: 'manual',
                signal: controller.signal,
            })
            if ([301, 302, 303, 307, 308].includes(imgResp.status)) {
                const loc = imgResp.headers.get('location')
                await imgResp.body?.cancel().catch(() => {})
                if (!loc) return { ok: false, reason: 'http' }
                currentUrl = new URL(loc, currentUrl).href
                continue
            }
            if (!imgResp.ok) {
                await imgResp.body?.cancel().catch(() => {})
                return { ok: false, reason: 'http' }
            }
            const declaredLen = Number(imgResp.headers.get('content-length'))
            if (Number.isFinite(declaredLen) && declaredLen > MAX_COVER_BYTES) {
                await imgResp.body?.cancel().catch(() => {})
                return { ok: false, reason: 'http' }
            }
            const chunks: Buffer[] = []
            let totalBytes = 0
            if (imgResp.body) {
                const reader = imgResp.body.getReader()
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    totalBytes += value.byteLength
                    if (totalBytes > MAX_COVER_BYTES) {
                        await reader.cancel().catch(() => {})
                        return { ok: false, reason: 'http' }
                    }
                    chunks.push(Buffer.from(value))
                }
            }
            const buf = Buffer.concat(chunks)
            if (buf.length === 0) return { ok: false, reason: 'http' }
            // 读取上游真实的 Content-Type，兼容 jpeg、png、webp 等格式
            const upstreamCt = imgResp.headers.get('content-type')
            const ct = (upstreamCt && upstreamCt.startsWith('image/')) ? upstreamCt.split(';')[0].trim() : 'image/jpeg'
            return { ok: true, buf, ct }
        }
        return { ok: false, reason: 'http' }
    } finally {
        clearTimeout(timer)
    }
}

async function fetchSingleCover(
    fetchUrl: string,
    timeoutMsOverride?: number,
    allowPrivateUrlForTest?: boolean,
): Promise<FetchAttemptResult> {
    const release = await acquireCoverSlot(fetchUrl)
    try {
        // 封面代理属于「应用」类出站请求，支持智能自动代理探测与域名缓存
        const { agent, mode } = await resolveSmartProxyAgent(fetchUrl, 'app').catch(() => ({ agent: undefined, mode: 'direct' }))
        if (mode !== 'auto-direct') {
            const timeoutMs = timeoutMsOverride ?? 20000
            return agent
                ? await fetchWithNeedle(fetchUrl, agent, timeoutMs, allowPrivateUrlForTest)
                : await fetchDirect(fetchUrl, timeoutMs, allowPrivateUrlForTest)
        }

        try {
            const directRes = await fetchDirect(fetchUrl, timeoutMsOverride ?? 3500, allowPrivateUrlForTest)
            markHostProxyResult(fetchUrl, 'app', 'direct')
            return directRes
        } catch (err: any) {
            const isTimeoutAbort = err?.name === 'AbortError'
            if (!isTimeoutAbort && !isNetworkFailureError(err)) throw err
            markHostProxyResult(fetchUrl, 'app', 'proxy')
            const proxyAgent = await getProxyAgent(fetchUrl, 'app').catch(() => undefined)
            if (!proxyAgent) return { ok: false, reason: 'network' }
            return await fetchWithNeedle(fetchUrl, proxyAgent, timeoutMsOverride ?? 20000, allowPrivateUrlForTest)
        }
    } catch (e) {
        console.error('[封面代理] 代理请求失败:', fetchUrl, (e as Error)?.message)
        return { ok: false, reason: 'network' }
    } finally {
        release()
    }
}

async function fetchCoverWithRetries(
    picUrl: string,
    finalUrl: string,
    retryDelayMs: number,
    timeoutMsOverride?: number,
    allowPrivateUrlForTest?: boolean,
): Promise<{ buf: Buffer, ct: string } | null> {
    let lastReason: 'http' | 'network' = 'network'
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, retryDelayMs))
        const res = await fetchSingleCover(finalUrl, timeoutMsOverride, allowPrivateUrlForTest)
        if (res.ok) return { buf: res.buf, ct: res.ct }
        lastReason = res.reason
    }

    // [回退] 改写尺寸后的 URL 未必被上游支持（实测腾讯对过小尺寸会返回空/4xx），
    // 仅当上游确实返回 HTTP 错误或空响应时改用原始 URL 再取一次，网络不可达时不重复等待。
    if (finalUrl !== picUrl && lastReason === 'http') {
        const res = await fetchSingleCover(picUrl, timeoutMsOverride, allowPrivateUrlForTest)
        if (res.ok) return { buf: res.buf, ct: res.ct }
    }

    return null
}

/**
 * 代理并返回一张封面图片。
 * - 命中新鲜缓存直接返回（X-Cache: HIT）
 * - 命中短时失败负缓存直接返回 204，避免失效封面持续堵死队列
 * - 否则经按域名限流 + In-flight 去重回源抓取
 * - 全部失败且有过期缓存则降级返回（X-Cache: STALE），否则返回 204
 * @param size 期望边长（px），>0 时对可识别的图片源改写尺寸
 */
export async function proxyCoverImage(
    res: http.ServerResponse,
    picUrl: string,
    size?: number,
    options?: CoverProxyOptions,
) {
    // 尺寸作用在最终 URL 上，并按改写后的 URL 缓存（不同尺寸各自缓存一份）
    const finalUrl = size && size > 0 ? applyImageSize(picUrl, size) : picUrl
    if (!options?.allowPrivateUrlForTest) {
        try {
            await resolvePublicUrl(finalUrl)
        } catch {
            if (!res.headersSent && !res.destroyed && !res.writableEnded) {
                res.writeHead(204)
                res.end()
            }
            return
        }
    }
    const now = Date.now()
    const cached = coverImageCache.get(finalUrl)
    // 命中新鲜缓存直接返回，避免重复回源被图片 CDN 限流
    if (cached && now - cached.ts < COVER_CACHE_TTL) {
        if (res.headersSent || res.destroyed || res.writableEnded) return
        res.writeHead(200, {
            'Content-Type': cached.ct,
            'Cache-Control': 'public, max-age=1800',
            'X-Cache': 'HIT',
        })
        return res.end(cached.buf)
    }

    const negativeTtlMs = options?.negativeTtlMs ?? COVER_FAIL_TTL
    const failTs = coverFailCache.get(finalUrl)
    if (!cached && failTs && now - failTs < negativeTtlMs) {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
            res.writeHead(204, { 'X-Cache': 'NEGATIVE' })
            res.end()
        }
        return
    }

    if (res.destroyed || res.writableEnded) return

    const retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS

    let flight = inFlightFetches.get(finalUrl)
    if (!flight) {
        flight = fetchCoverWithRetries(
            picUrl,
            finalUrl,
            retryDelayMs,
            options?.fetchTimeoutMs,
            options?.allowPrivateUrlForTest,
        ).finally(() => {
            inFlightFetches.delete(finalUrl)
        })
        inFlightFetches.set(finalUrl, flight)
    }

    const result = await flight

    if (result) {
        coverCacheSet(finalUrl, { ts: Date.now(), buf: result.buf, ct: result.ct })
        if (res.headersSent || res.destroyed || res.writableEnded) return
        res.writeHead(200, {
            'Content-Type': result.ct,
            'Cache-Control': 'public, max-age=1800',
        })
        return res.end(result.buf)
    }

    // 回源彻底失败：若有过期缓存，降级返回避免封面彻底消失
    if (cached) {
        if (res.headersSent || res.destroyed || res.writableEnded) return
        res.writeHead(200, {
            'Content-Type': cached.ct,
            'Cache-Control': 'public, max-age=300',
            'X-Cache': 'STALE',
        })
        return res.end(cached.buf)
    }

    coverFailSet(finalUrl, Date.now())
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.writeHead(204)
        res.end()
    }
}

const PROXY_COVER_SOURCES = new Set(['ytm', 'deezer', 'apple', 'listenbrainz'])
const PROXY_COVER_HOST_SUFFIXES = [
    'googleusercontent.com',
    'ggpht.com',
    'ytimg.com',
    'youtube.com',
    'dzcdn.net',
    'mzstatic.com',
    'coverartarchive.org',
    'archive.org',
    'scdn.co',
    'spotifycdn.com',
]

export function isCoverProxyEnabled(): boolean {
    const cfg: any = (global as any).lx?.config
    return cfg?.['proxy.cover.auto'] !== false
}

export function shouldProxyCoverUrl(url: string, source?: string): boolean {
    if (!url || !/^https?:\/\//i.test(url)) return false
    if (!isCoverProxyEnabled()) return false
    if (source && PROXY_COVER_SOURCES.has(String(source).toLowerCase())) return true
    if (isHostMarkedProxy(url, 'app')) return true
    try {
        const host = new URL(url).hostname.toLowerCase()
        return PROXY_COVER_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
    } catch {
        return false
    }
}

export function toProxiedCoverUrl(url: string, source?: string): string {
    if (!url || typeof url !== 'string') return url
    if (url.startsWith('/') || url.startsWith('data:')) return url
    if (!shouldProxyCoverUrl(url, source)) return url
    return `/api/music/cover?url=${encodeURIComponent(url)}`
}

export function rewriteDiscoverCovers<T>(payload: T, inheritedSource?: string): T {
    if (!isCoverProxyEnabled() || !payload || typeof payload !== 'object') return payload
    if (Array.isArray(payload)) {
        let changed = false
        const next = payload.map(item => {
            const rewritten = rewriteDiscoverCovers(item, inheritedSource)
            if (rewritten !== item) changed = true
            return rewritten
        })
        return (changed ? next : payload) as T
    }
    const obj = payload as Record<string, any>
    const effectiveSource: string | undefined = obj._discoverSource || obj.source || inheritedSource
    let cloned: Record<string, any> | null = null
    const ensureClone = () => {
        if (!cloned) cloned = { ...obj }
        return cloned
    }
    for (const field of ['img', 'cover'] as const) {
        if (typeof obj[field] === 'string' && obj[field]) {
            const proxied = toProxiedCoverUrl(obj[field], effectiveSource)
            if (proxied !== obj[field]) ensureClone()[field] = proxied
        }
    }
    for (const key of Object.keys(obj)) {
        if (key === 'img' || key === 'cover') continue
        const val = obj[key]
        if (val && typeof val === 'object') {
            const rewritten = rewriteDiscoverCovers(val, effectiveSource)
            if (rewritten !== val) ensureClone()[key] = rewritten
        }
    }
    return (cloned || payload) as T
}

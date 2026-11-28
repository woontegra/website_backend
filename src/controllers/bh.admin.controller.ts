import type { Request, Response } from 'express'
import {
  bhUpstreamBinaryFetch,
  bhUpstreamFetch,
  bhUpstreamRemoteReadGet,
  localBhUpstreamDown,
  readBhPublicProduct,
  type BhUpstreamMethod,
  type BhUpstreamResult,
} from '../services/bhWebapi.client'
import {
  getBhAdminAuthorization,
  getBhRemoteAdminAuthorization,
} from '../services/bhAdminAuth.service'
import { isBhRemoteReadAllowed } from '../lib/assertSafeBhUpstream'
import { prisma } from '../lib/prisma'
import { applyBhDesktopYearlyOffer } from '../lib/bhDesktopYearlyOffer'
import {
  clearBhListedPriceOverride,
  mergeListedPriceOverride,
  readBhListedPriceOverride,
  saveBhListedPriceOverrideFromTl,
} from '../services/bhListedPriceOverride.service'

/**
 * BH servis hesabı 401/403, Woontegra admin oturumunun geçersiz olduğu anlamına gelmez.
 * Oturum kontrolü route üzerindeki authMiddleware üzerinde kalır.
 */
function withoutWebsiteSessionStatus(result: BhUpstreamResult): BhUpstreamResult {
  if (result.ok || (result.status !== 401 && result.status !== 403)) return result
  return { ...result, status: 502 }
}

function sendUpstream(res: Response, result: Awaited<ReturnType<typeof bhUpstreamFetch>>) {
  if (result.ok) {
    return res.status(result.status).json(result.data ?? { success: true })
  }
  const payload =
    result.data && typeof result.data === 'object'
      ? result.data
      : { success: false, message: result.error }
  return res.status(result.status || 502).json(payload)
}

async function proxy(
  res: Response,
  method: BhUpstreamMethod,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
) {
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, message: auth.error })
  }
  const result = await bhUpstreamFetch(method, path, body, {
    authorization: auth.authorization,
    timeoutMs,
  })
  return sendUpstream(res, result)
}

/** Local writes always; remote GET when BH_ALLOW_REMOTE_READ (campaigns/bars). */
async function proxyRemoteReadGet(res: Response, path: string, timeoutMs = 30_000) {
  if (!isBhRemoteReadAllowed()) {
    return proxy(res, 'GET', path, undefined, timeoutMs)
  }
  const auth = await getBhRemoteAdminAuthorization()
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, message: auth.error })
  }
  const result = await bhUpstreamRemoteReadGet(path, {
    authorization: auth.authorization,
    timeoutMs,
  })
  return sendUpstream(res, result)
}

/**
 * Admin GET reads: prefer remote (BH_ALLOW_REMOTE_READ) so local Admin works
 * even when localhost BH webapi is down; fall back to local BH_WEBAPI_URL.
 * Mutations continue to use `proxy()` (local-only writes).
 */
/**
 * BH tarafı kupon indirimini bilmez: sitede kuponla ödenen tutar BH kayıtlarında indirimsiz görünür.
 * Liste satırlarına sitedeki gerçek ödeme bilgisini (bhSaleRef eşleşmesiyle) ekler.
 */
async function attachWebsitePayments(result: BhUpstreamResult, refKey: 'merchantOid' | 'orderNo') {
  if (!result.ok) return result
  const body = result.data as { data?: { items?: Record<string, unknown>[] } } | undefined
  const items = body?.data?.items
  if (!Array.isArray(items) || !items.length) return result
  const refs = items.map((i) => String(i[refKey] ?? '').trim()).filter(Boolean)
  if (!refs.length) return result
  try {
    const orders = await prisma.order.findMany({
      where: { bhSaleRef: { in: refs } },
      select: {
        bhSaleRef: true,
        orderNo: true,
        status: true,
        total: true,
        subtotal: true,
        couponCodeSnapshot: true,
        couponDiscountAmount: true,
      },
    })
    const byRef = new Map(orders.map((o) => [o.bhSaleRef, o]))
    for (const item of items) {
      const o = byRef.get(String(item[refKey] ?? '').trim())
      if (!o) continue
      item.website = {
        orderNo: o.orderNo,
        status: o.status,
        paidKurus: Math.round(Number(o.total) * 100),
        subtotalKurus: Math.round(Number(o.subtotal) * 100),
        couponCode: o.couponCodeSnapshot ?? null,
        couponDiscountKurus: o.couponDiscountAmount == null ? null : Math.round(Number(o.couponDiscountAmount) * 100),
      }
    }
  } catch (err) {
    console.error('[bh-admin] website payment enrich failed', err)
  }
  return result
}

async function readGet(path: string, timeoutMs = 30_000): Promise<BhUpstreamResult | { authError: { status: number; error: string } }> {
  if (isBhRemoteReadAllowed()) {
    const auth = await getBhRemoteAdminAuthorization()
    if (auth.ok) {
      const remote = await bhUpstreamRemoteReadGet(path, { authorization: auth.authorization, timeoutMs })
      if (remote.ok) return remote
    }
  }
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) return { authError: { status: auth.status, error: auth.error } }
  return bhUpstreamFetch('GET', path, undefined, { authorization: auth.authorization, timeoutMs })
}

async function proxyReadGetWithWebsitePayments(res: Response, path: string, refKey: 'merchantOid' | 'orderNo') {
  const result = await readGet(path)
  if ('authError' in result) {
    return res.status(result.authError.status).json({ success: false, message: result.authError.error })
  }
  return sendUpstream(res, await attachWebsitePayments(result, refKey))
}

async function proxyReadGet(res: Response, path: string, timeoutMs = 30_000) {
  if (isBhRemoteReadAllowed()) {
    const auth = await getBhRemoteAdminAuthorization()
    if (auth.ok) {
      const remote = await bhUpstreamRemoteReadGet(path, {
        authorization: auth.authorization,
        timeoutMs,
      })
      if (remote.ok) {
        return sendUpstream(res, remote)
      }
      // Fall through to local (e.g. remote 404 for routes not yet deployed).
    }
  }
  return proxy(res, 'GET', path, undefined, timeoutMs)
}

function qs(req: Request): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(req.query)) {
    if (v == null) continue
    if (Array.isArray(v)) {
      for (const item of v) sp.append(k, String(item))
    } else {
      sp.set(k, String(v))
    }
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

function unwrapCampaignList(data: unknown): Record<string, unknown>[] {
  if (!data || typeof data !== 'object') return []
  const body = data as {
    data?: unknown
    campaigns?: unknown
    items?: unknown
  }
  const candidates = [body.data, body.campaigns, body.items, data]
  for (const c of candidates) {
    if (Array.isArray(c)) {
      return c.filter((row) => row && typeof row === 'object') as Record<string, unknown>[]
    }
    if (c && typeof c === 'object') {
      const nested = c as { campaigns?: unknown; items?: unknown; data?: unknown }
      if (Array.isArray(nested.campaigns)) {
        return nested.campaigns.filter((row) => row && typeof row === 'object') as Record<
          string,
          unknown
        >[]
      }
      if (Array.isArray(nested.items)) {
        return nested.items.filter((row) => row && typeof row === 'object') as Record<
          string,
          unknown
        >[]
      }
      if (Array.isArray(nested.data)) {
        return nested.data.filter((row) => row && typeof row === 'object') as Record<
          string,
          unknown
        >[]
      }
    }
  }
  return []
}

function tagCampaigns(
  rows: Record<string, unknown>[],
  flags: { liveData: boolean; readOnly: boolean },
): Record<string, unknown>[] {
  return rows.map((row) => ({
    ...row,
    liveData: flags.liveData,
    readOnly: flags.readOnly,
  }))
}

/** Composed overview from BH analytics + campaign stats (dashboard parity). */
export async function getBhAdminOverview(_req: Request, res: Response) {
  type UpstreamPair = Awaited<ReturnType<typeof bhUpstreamFetch>>

  async function fetchOverviewPair(): Promise<{ analytics: UpstreamPair; campaignStats: UpstreamPair }> {
    if (isBhRemoteReadAllowed()) {
      const remoteAuth = await getBhRemoteAdminAuthorization()
      if (remoteAuth.ok) {
        const headers = { authorization: remoteAuth.authorization }
        const [analytics, campaignStats] = await Promise.all([
          bhUpstreamRemoteReadGet('/api/admin/analytics/stats?period=7', headers),
          bhUpstreamRemoteReadGet('/api/campaigns/stats', headers),
        ])
        if (analytics.ok || campaignStats.ok) {
          return { analytics, campaignStats }
        }
      }
    }

    const auth = await getBhAdminAuthorization()
    if (!auth.ok) {
      const fail: UpstreamPair = { ok: false, status: auth.status, error: auth.error }
      return { analytics: fail, campaignStats: fail }
    }
    const headers = { authorization: auth.authorization }
    const [analytics, campaignStats] = await Promise.all([
      bhUpstreamFetch('GET', '/api/admin/analytics/stats?period=7', undefined, headers),
      bhUpstreamFetch('GET', '/api/campaigns/stats', undefined, headers),
    ])
    return { analytics, campaignStats }
  }

  const { analytics, campaignStats } = await fetchOverviewPair()

  let analyticsData: unknown = null
  if (analytics.ok && analytics.data && typeof analytics.data === 'object') {
    const body = analytics.data as { data?: unknown }
    analyticsData = body.data ?? null
  }

  let campaignRows: unknown[] = []
  let campaignSummary: { totalCount?: number; activeCount?: number; totalUsage?: number } | null =
    null
  if (campaignStats.ok && campaignStats.data && typeof campaignStats.data === 'object') {
    const body = campaignStats.data as {
      data?: unknown
      summary?: { totalCount?: number; activeCount?: number; totalUsage?: number }
    }
    if (Array.isArray(body.data)) campaignRows = body.data
    if (body.summary && typeof body.summary === 'object') campaignSummary = body.summary
  }

  // Derive summary when BH returns only row list (campaigns/stats).
  if (!campaignSummary && campaignRows.length) {
    const rows = campaignRows as Array<{ isActive?: boolean; usageCount?: number }>
    campaignSummary = {
      totalCount: rows.length,
      activeCount: rows.filter((r) => r.isActive !== false).length,
      totalUsage: rows.reduce((s, r) => s + Number(r.usageCount || 0), 0),
    }
  }

  return res.json({
    success: true,
    data: {
      analytics: analyticsData,
      campaignStats: {
        summary: campaignSummary,
        rows: campaignRows,
      },
      upstreamErrors: {
        analytics: analytics.ok ? null : analytics.error,
        campaignStats: campaignStats.ok ? null : campaignStats.error,
      },
    },
  })
}

async function readBhAdminProductUpstream(timeoutMs = 30_000): Promise<BhUpstreamResult> {
  if (isBhRemoteReadAllowed()) {
    const auth = await getBhRemoteAdminAuthorization()
    if (auth.ok) {
      const remote = await bhUpstreamRemoteReadGet('/api/admin/product', {
        authorization: auth.authorization,
        timeoutMs,
      })
      if (remote.ok) return remote
    }
  }
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) return { ok: false, status: auth.status, error: auth.error }
  return bhUpstreamFetch('GET', '/api/admin/product', undefined, {
    authorization: auth.authorization,
    timeoutMs,
  })
}

const DESKTOP_DELIVERY_KEYS = [
  'windowsDownloadUrl',
  'windowsVersion',
  'windowsFileSize',
  'windowsDownloadButtonLabel',
  'macosDownloadUrl',
  'macosVersion',
  'macosFileSize',
  'macosDownloadButtonLabel',
] as const

function unwrapAdminProduct(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object') return null
  const body = data as { data?: unknown }
  if (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) {
    return body.data as Record<string, unknown>
  }
  return data as Record<string, unknown>
}

/** Kayıt yerel BH ürününe yazılır. Form yenilenince uzak okumanın üzerine bu alanlar gelir. */
function overlayLocalDesktopDelivery(data: unknown, local: Record<string, unknown> | null): unknown {
  if (!local || !data || typeof data !== 'object') return data
  const apply = (row: Record<string, unknown>) => {
    const next = { ...row }
    for (const key of DESKTOP_DELIVERY_KEYS) {
      const value = local[key]
      if (typeof value === 'string' && value.trim()) next[key] = value
    }
    return next
  }
  const obj = data as Record<string, unknown>
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return { ...obj, data: apply(obj.data as Record<string, unknown>) }
  }
  return apply(obj)
}

async function readLocalDesktopDelivery(): Promise<Record<string, unknown> | null> {
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) return null
  const local = await bhUpstreamFetch('GET', '/api/admin/product?readOnly=1', undefined, {
    authorization: auth.authorization,
  })
  if (!local.ok) return null
  return unwrapAdminProduct(local.data)
}

export async function getBhAdminProduct(_req: Request, res: Response) {
  const result = await readBhAdminProductUpstream()
  if (!result.ok) return sendUpstream(res, result)
  try {
    const override = await readBhListedPriceOverride()
    let data = result.data
    if (override) data = mergeListedPriceOverride(data, override)
    data = overlayLocalDesktopDelivery(data, await readLocalDesktopDelivery())
    data = applyBhDesktopYearlyOffer(data)
    return sendUpstream(res, {
      ok: true,
      status: result.status,
      data,
    })
  } catch {
    return sendUpstream(res, result)
  }
}

function localBhUnreachable(status: number): boolean {
  return status === 502 || status === 503
}

async function respondWithSavedListedPrices(res: Response, body: Record<string, unknown>) {
  let saved: { price: number; priceMonthly: number }
  try {
    saved = await saveBhListedPriceOverrideFromTl(body)
  } catch (err) {
    const status =
      typeof (err as { status?: number }).status === 'number' ? (err as { status: number }).status : 400
    return res.status(status).json({
      success: false,
      message: err instanceof Error ? err.message : 'Fiyat kaydedilemedi',
    })
  }
  const current = await readBhPublicProduct()
  if (current.ok) return sendUpstream(res, current)
  return res.json({
    success: true,
    data: { price: saved.price, priceMonthly: saved.priceMonthly, monthlyPrice: saved.priceMonthly },
  })
}

export async function postBhAdminProduct(req: Request, res: Response) {
  const body = (req.body || {}) as Record<string, unknown>
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) {
    if (localBhUnreachable(auth.status)) return respondWithSavedListedPrices(res, body)
    const status = auth.status === 401 || auth.status === 403 ? 502 : auth.status
    return res.status(status).json({ success: false, message: auth.error })
  }
  const result = await bhUpstreamFetch('POST', '/api/admin/product', body, {
    authorization: auth.authorization,
    timeoutMs: 30_000,
  })
  if (result.ok) {
    try {
      await clearBhListedPriceOverride()
    } catch {
      /* Yerel BH kaydı duruyor. */
    }
    return sendUpstream(res, result)
  }
  if (!localBhUpstreamDown(result)) return sendUpstream(res, withoutWebsiteSessionStatus(result))
  return respondWithSavedListedPrices(res, body)
}

/**
 * Campaign list:
 * - Mutations always use local BH (BH_WEBAPI_URL).
 * - When BH_ALLOW_REMOTE_READ=true: GET production via HTTPS API only (no DB).
 */
export async function getBhAdminCampaigns(req: Request, res: Response) {
  const query = qs(req)

  if (!isBhRemoteReadAllowed()) {
    return proxy(res, 'GET', `/api/campaigns/admin${query}`)
  }

  const remoteAuth = await getBhRemoteAdminAuthorization()
  if (!remoteAuth.ok) {
    return res.status(remoteAuth.status).json({
      success: false,
      message: remoteAuth.error,
    })
  }

  const remoteResult = await bhUpstreamRemoteReadGet(`/api/campaigns/admin${query}`, {
    authorization: remoteAuth.authorization,
  })
  if (!remoteResult.ok) {
    return res.status(remoteResult.status || 502).json({
      success: false,
      message: remoteResult.error,
      ...(remoteResult.data && typeof remoteResult.data === 'object' ? remoteResult.data : {}),
    })
  }

  const liveRows = tagCampaigns(unwrapCampaignList(remoteResult.data), {
    liveData: true,
    readOnly: true,
  })

  let localRows: Record<string, unknown>[] = []
  const localAuth = await getBhAdminAuthorization()
  if (localAuth.ok) {
    const localResult = await bhUpstreamFetch(
      'GET',
      `/api/campaigns/admin${query}`,
      undefined,
      { authorization: localAuth.authorization },
    )
    if (localResult.ok) {
      localRows = tagCampaigns(unwrapCampaignList(localResult.data), {
        liveData: false,
        readOnly: false,
      })
    }
  }

  const liveIds = new Set(liveRows.map((r) => String(r.id || '')))
  const localOnly = localRows.filter((r) => !liveIds.has(String(r.id || '')))

  return res.json({
    success: true,
    data: [...liveRows, ...localOnly],
    meta: {
      liveCount: liveRows.length,
      localCount: localOnly.length,
      remoteRead: true,
      liveSource: 'api',
    },
  })
}

export async function getBhAdminCampaignById(req: Request, res: Response) {
  const id = encodeURIComponent(String(req.params.id || ''))
  return proxy(res, 'GET', `/api/campaigns/admin/${id}`)
}

export async function postBhAdminCampaign(req: Request, res: Response) {
  return proxy(res, 'POST', '/api/campaigns/', req.body)
}

export async function putBhAdminCampaign(req: Request, res: Response) {
  const id = encodeURIComponent(String(req.params.id || ''))
  return proxy(res, 'PUT', `/api/campaigns/admin/${id}`, req.body)
}

export async function deleteBhAdminCampaign(req: Request, res: Response) {
  const id = encodeURIComponent(String(req.params.id || ''))
  return proxy(res, 'DELETE', `/api/campaigns/admin/${id}`)
}

export async function getBhAdminBarPerformance(_req: Request, res: Response) {
  return proxyRemoteReadGet(res, '/api/campaigns/admin/bar-performance')
}

export async function getBhAdminBarPerformanceDetails(req: Request, res: Response) {
  const key = encodeURIComponent(String(req.params.barAssociationKey || ''))
  return proxyRemoteReadGet(res, `/api/campaigns/admin/bar-performance/${key}`)
}

export async function getBhAdminDemoRequests(req: Request, res: Response) {
  return proxyReadGet(res, `/api/admin/demo-requests${qs(req)}`)
}

export async function getBhAdminOrders(req: Request, res: Response) {
  return proxyReadGetWithWebsitePayments(res, `/api/admin/orders${qs(req)}`, 'merchantOid')
}

export async function getBhAdminOrderDetail(req: Request, res: Response) {
  const oid = encodeURIComponent(String(req.params.merchantOid || ''))
  return proxyReadGet(res, `/api/admin/orders/${oid}`)
}

export async function getBhAdminBankTransfers(req: Request, res: Response) {
  return proxyReadGet(res, `/api/admin/bank-transfer-payments${qs(req)}`)
}

export async function getBhAdminBankTransferDetail(req: Request, res: Response) {
  const oid = encodeURIComponent(String(req.params.merchantOid || ''))
  return proxyReadGet(res, `/api/admin/bank-transfer-payments/${oid}`)
}

export async function postBhAdminBankTransferApprove(req: Request, res: Response) {
  const oid = encodeURIComponent(String(req.params.merchantOid || ''))
  return proxy(res, 'POST', `/api/admin/bank-transfer-payments/${oid}/approve`, req.body, 60_000)
}

export async function postBhAdminBankTransferReject(req: Request, res: Response) {
  const oid = encodeURIComponent(String(req.params.merchantOid || ''))
  return proxy(res, 'POST', `/api/admin/bank-transfer-payments/${oid}/reject`, req.body, 60_000)
}

export async function getBhAdminLegalArchives(req: Request, res: Response) {
  return proxyReadGetWithWebsitePayments(res, `/api/admin/legal-archives${qs(req)}`, 'orderNo')
}

export async function getBhAdminLegalArchiveDetail(req: Request, res: Response) {
  const id = encodeURIComponent(String(req.params.id || ''))
  return proxyReadGet(res, `/api/admin/legal-archives/${id}`)
}

/** Snapshot PDF for a legal archive document (never live template). */
export async function getBhAdminLegalArchiveDocumentDownload(req: Request, res: Response) {
  const docId = encodeURIComponent(String(req.params.docId || ''))
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, message: auth.error })
  }
  const result = await bhUpstreamBinaryFetch(
    'GET',
    `/api/admin/legal-archives/documents/${docId}/download`,
    { authorization: auth.authorization, timeoutMs: 60_000 },
  )
  if (!result.ok) {
    return res.status(result.status || 502).json({
      success: false,
      message: result.error || 'Belge indirilemedi',
      ...(result.data && typeof result.data === 'object' ? result.data : {}),
    })
  }
  res.setHeader('Content-Type', result.contentType)
  if (result.contentDisposition) {
    res.setHeader('Content-Disposition', result.contentDisposition)
  }
  return res.status(result.status).send(result.buffer)
}

/** Bar lookup — same source as old BH admin: GET /api/campaigns/admin/bar-associations */
export async function getBhAdminBarAssociations(_req: Request, res: Response) {
  return proxyRemoteReadGet(res, '/api/campaigns/admin/bar-associations')
}

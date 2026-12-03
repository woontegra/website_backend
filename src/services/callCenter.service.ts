/**
 * Call center bağlantısı (Woontegra Call Center programı).
 *
 * 1) Link: Müşteri call center e-postasındaki linke tıklar → /api/cc/r?code=XXX
 *    → tarayıcıya 1 yıllık "wt_cc" çerezi bırakılır → ana sayfaya yönlendirilir.
 * 2) Sipariş: Sipariş oluşturulurken çerez varsa kod siparişe (Order.callCenterCode) yazılır.
 *    Ödeme kodlarına dokunulmaz; bu iş Prisma ara katmanında yapılır.
 * 3) Bildirim: 2 dakikada bir, ödenmiş ama bildirilmemiş siparişler call center
 *    programına gönderilir; iptal edilenler "iade" olarak bildirilir.
 *    Program kapalıysa bir sonraki turda tekrar denenir.
 *
 * 4) Demo talepleri: Bilirkişi Hesap, KoopPlus ve Müvekkil Kasası demo formları
 *    başarılı olunca talep CallCenterDemoOutbox tablosuna yazılır; aynı turda programa gönderilir.
 *
 * Gerekli ortam değişkenleri (biri eksikse bildirim kapalıdır):
 *   CALLCENTER_WEBHOOK_URL    – programın sipariş adresi
 *   CALLCENTER_WEBHOOK_SECRET – programdaki WEBHOOK_SECRET ile aynı
 *   CALLCENTER_SYNC_FROM      – bu tarihten (ISO) önce oluşturulan siparişler gönderilmez
 */
import crypto from 'crypto'
import { AsyncLocalStorage } from 'async_hooks'
import type { NextFunction, Request, Response } from 'express'
import { OrderStatus } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { parseRequestCookies } from '../lib/affiliateCookies'
import { resolveVatInclusiveRatePercent } from '../lib/affiliateVatPricing'

const COOKIE_NAME = 'wt_cc'
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60
const CODE_RE = /^[A-Za-z0-9_-]{8,64}$/
const SYNC_INTERVAL_MS = 2 * 60 * 1000
const BATCH = 20

/* ------------------------------------------------------------------ */
/* 1) Link: çerezi bırak ve ana sayfaya yönlendir                      */
/* ------------------------------------------------------------------ */

export function callCenterReferralRedirect(req: Request, res: Response) {
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : ''
  if (CODE_RE.test(code)) {
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(code)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
    ]
    if (process.env.NODE_ENV === 'production') parts.push('Secure')
    res.append('Set-Cookie', parts.join('; '))
  }
  res.redirect(302, '/')
}

/* ------------------------------------------------------------------ */
/* 2) Sipariş oluşturulurken kodu siparişe yaz                          */
/* ------------------------------------------------------------------ */

const requestContext = new AsyncLocalStorage<{ ccCode: string | null }>()

/** Her istekte çerezdeki kodu okur; sipariş oluşturulursa kullanılır. */
export function callCenterContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  const raw = parseRequestCookies(req)[COOKIE_NAME]
  const ccCode = typeof raw === 'string' && CODE_RE.test(raw.trim()) ? raw.trim() : null
  if (!ccCode) return next()
  requestContext.run({ ccCode }, () => next())
}

let middlewareInstalled = false

/** Prisma ara katmanı: Order oluşturulurken çerezdeki kodu ekler. Hata olursa siparişi asla engellemez. */
export function installCallCenterOrderMiddleware() {
  if (middlewareInstalled) return
  middlewareInstalled = true
  prisma.$use(async (params, next) => {
    try {
      if (params.model === 'Order' && params.action === 'create') {
        const ccCode = requestContext.getStore()?.ccCode
        const data = params.args?.data as Record<string, unknown> | undefined
        if (ccCode && data && data.callCenterCode == null) data.callCenterCode = ccCode
      }
    } catch (err) {
      console.error('[callcenter] sipariş koduna eklenemedi (sipariş etkilenmedi)', err)
    }
    return next(params)
  })
}

/* ------------------------------------------------------------------ */
/* 3) Ödenen / iptal edilen siparişleri programa bildir                 */
/* ------------------------------------------------------------------ */

type SyncConfig = { url: string; secret: string; from: Date }

function readConfig(): SyncConfig | null {
  const url = process.env.CALLCENTER_WEBHOOK_URL?.trim()
  const secret = process.env.CALLCENTER_WEBHOOK_SECRET?.trim()
  const fromRaw = process.env.CALLCENTER_SYNC_FROM?.trim()
  if (!url || !secret || secret.length < 32 || !fromRaw) return null
  const from = new Date(fromRaw)
  if (Number.isNaN(from.getTime())) return null
  return { url, secret, from }
}

async function postSigned(cfg: SyncConfig, payload: unknown): Promise<boolean> {
  const body = JSON.stringify(payload)
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = crypto.createHmac('sha256', cfg.secret).update(`${ts}.${body}`).digest('hex')
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CC-Timestamp': ts, 'X-CC-Signature': signature },
      body,
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      console.error('[callcenter] bildirim reddedildi', res.status, (await res.text().catch(() => '')).slice(0, 300))
      return false
    }
    return true
  } catch (err) {
    console.error('[callcenter] programa ulaşılamadı (sonra tekrar denenecek)', err instanceof Error ? err.message : err)
    return false
  }
}

/** KDV dahil tutardan KDV hariç tutar (sitenin KDV oranıyla) */
function exclVat(totalInclVat: number): string {
  const rate = resolveVatInclusiveRatePercent()
  return (Math.round((totalInclVat / (1 + rate / 100)) * 100) / 100).toFixed(2)
}

async function syncPaidOrders(cfg: SyncConfig) {
  const orders = await prisma.order.findMany({
    where: {
      status: { in: [OrderStatus.PAID, OrderStatus.PROCESSING] },
      callCenterSyncedAt: null,
      createdAt: { gte: cfg.from },
    },
    orderBy: { createdAt: 'asc' },
    take: BATCH,
    include: { items: { select: { productName: true, quantity: true } } },
  })

  for (const o of orders) {
    const total = Number(o.total)
    // Ücretsiz siparişler bildirilmez, sadece işaretlenir
    if (!(total > 0)) {
      await prisma.order.update({ where: { id: o.id }, data: { callCenterSyncedAt: new Date() } })
      continue
    }
    const ok = await postSigned(cfg, {
      event: 'order.paid',
      orderId: o.id,
      orderNo: o.orderNo,
      buyerName: o.customerName,
      buyerEmail: o.customerEmail,
      buyerPhone: o.customerPhone,
      ccCode: o.callCenterCode,
      amountExclVat: exclVat(total),
      totalInclVat: total.toFixed(2),
      productSummary: o.items.map((i) => (i.quantity > 1 ? `${i.productName} × ${i.quantity}` : i.productName)).join(', '),
      paidAt: (o.paidAt ?? o.paymentConfirmedAt ?? o.updatedAt).toISOString(),
    })
    if (!ok) return // program ulaşılamıyorsa bu turu bırak
    await prisma.order.update({ where: { id: o.id }, data: { callCenterSyncedAt: new Date() } })
  }
}

async function syncCancelledOrders(cfg: SyncConfig) {
  const orders = await prisma.order.findMany({
    where: {
      callCenterSyncedAt: { not: null },
      callCenterRefundSyncedAt: null,
      status: { in: [OrderStatus.CANCELLED, OrderStatus.FAILED] },
    },
    orderBy: { updatedAt: 'asc' },
    take: BATCH,
    select: { id: true, updatedAt: true },
  })
  for (const o of orders) {
    const ok = await postSigned(cfg, { event: 'order.refunded', orderId: o.id, refundedAt: o.updatedAt.toISOString() })
    if (!ok) return
    await prisma.order.update({ where: { id: o.id }, data: { callCenterRefundSyncedAt: new Date() } })
  }
}

/* ------------------------------------------------------------------ */
/* 4) Demo talepleri                                                    */
/* ------------------------------------------------------------------ */

export type CallCenterDemoInput = {
  product: string
  fullName: string
  email: string
  phone?: string | null
  organization?: string | null
  city?: string | null
  details?: string | null
}

/** Demo talebini call center için sıraya koyar. Hata olursa sessizce geçer (asıl talebi asla etkilemez). */
export async function queueCallCenterDemo(input: CallCenterDemoInput): Promise<void> {
  try {
    if (!readConfig()) return
    const payload = {
      product: input.product.slice(0, 80),
      fullName: input.fullName.slice(0, 200),
      email: input.email.slice(0, 200),
      phone: input.phone ? input.phone.slice(0, 50) : null,
      organization: input.organization ? input.organization.slice(0, 200) : null,
      city: input.city ? input.city.slice(0, 100) : null,
      details: input.details ? input.details.slice(0, 4000) : null,
      requestedAt: new Date().toISOString(),
    }
    await prisma.$executeRaw`
      INSERT INTO "CallCenterDemoOutbox" ("id", "payload", "createdAt")
      VALUES (${crypto.randomUUID()}, ${JSON.stringify(payload)}::jsonb, NOW())
    `
  } catch (err) {
    console.error('[callcenter] demo talebi sıraya alınamadı (talep etkilenmedi)', err)
  }
}

async function syncDemoRequests(cfg: SyncConfig) {
  const rows = await prisma.$queryRaw<{ id: string; payload: Record<string, unknown> }[]>`
    SELECT "id", "payload" FROM "CallCenterDemoOutbox"
    WHERE "sentAt" IS NULL AND "createdAt" >= ${cfg.from}
    ORDER BY "createdAt" ASC
    LIMIT ${BATCH}
  `
  for (const r of rows) {
    const ok = await postSigned(cfg, { ...r.payload, event: 'demo.requested', demoId: r.id })
    if (!ok) return
    await prisma.$executeRaw`UPDATE "CallCenterDemoOutbox" SET "sentAt" = NOW() WHERE "id" = ${r.id}`
  }
}

let running = false

async function syncOnce() {
  const cfg = readConfig()
  if (!cfg || running) return
  running = true
  try {
    await syncPaidOrders(cfg)
    await syncCancelledOrders(cfg)
    await syncDemoRequests(cfg)
  } catch (err) {
    console.error('[callcenter] senkron hatası (sonra tekrar denenecek)', err)
  } finally {
    running = false
  }
}

export function startCallCenterSyncWorker() {
  if (!readConfig()) {
    console.log('[callcenter] bildirim kapalı (CALLCENTER_WEBHOOK_URL / _SECRET / _SYNC_FROM eksik)')
    return
  }
  console.log('[callcenter] sipariş bildirimi açık (2 dakikada bir)')
  setTimeout(() => void syncOnce(), 20_000)
  setInterval(() => void syncOnce(), SYNC_INTERVAL_MS)
}

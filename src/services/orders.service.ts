import { LegalDocumentType, LicenseLifecycleStatus, OrderStatus, PaymentProvider, PaymentTransactionStatus, Prisma, ProductType } from '@prisma/client'
import { getDefaultLegalDocument, type LegalDocumentVariant } from '../data/defaultLegalContents'
import { buildSellerVars, escapeHtml, formatLegalCurrencyDisplay } from '../lib/legalSeller'
import { buildLegalBuyerVariables, type LegalBuyerInput } from '../lib/legalBuyerInfo'
import {
  formatLegalCartProductTypes,
  orderLegalConsentErrorMessage,
  resolveOrderLegalConsentFlags,
  uniqueCartProductTypes,
  validateOrderLegalConsents,
  type OrderLegalConsentFlags,
} from '../lib/orderLegalRequirements'
import { prisma } from '../lib/prisma'
import { isMuvekkilKasaSaasProduct } from '../lib/muvekkilKasaSaasProduct'
import { isCentralDesktopLicenseProduct } from '../lib/centralDesktopLicenseProduct'
import { DESKTOP_LICENSE_PURCHASE_CONTEXT_RENEWAL } from '../lib/desktopLicensePurchaseContext'
import {
  bindDesktopLicenseRenewalToken,
  resolveDesktopLicenseRenewalToken,
  type DesktopLicenseRenewalPublicView,
} from './desktopLicenseRenewal.service'
import {
  isMkSaasExistingAccountOrderContext,
  MK_SAAS_PURCHASE_CONTEXT_RENEWAL,
  purchaseContextFromMkToken,
} from '../lib/mkSaasPurchaseContext'
import {
  isMkSaasLicensePurchaseConfigured,
  requestMkSaasLicensePurchaseBind,
  requestMkSaasLicensePurchaseResolve,
} from './mkSaasLicensePurchase.client'
import type { LicensePurchasePublicView } from './mkSaasLicensePurchase.types'
import { formatDigitalDeliveryLicenseError } from '../lib/digitalDeliveryErrorLabel'
import {
  hasMkSaasPendingMailSent,
  resolveSaasDeliveryStatusView,
  type SaasDeliveryStatusView,
} from '../lib/mkSaasDeliveryHelpers'
import { denialReasonLabel, getProductOrderDenialReason, assertSingleLicenseQuantityOrThrow, type ProductOrderCheckRow, type ProductOrderDenial } from '../lib/productOrderValidation'
import { resolveProductDeliveryRawUrl } from '../lib/productDeliveryUrl'
import { resolveCartProductKeys } from '../lib/resolveCartProductKeys'
import { getBankTransferCustomerInfo, getPublicBankTransferDisplay } from './bankTransferSettings.service'
import { mailService } from './mail.service'
import {
  bilirkisiPackageLabel,
  formatBankTransferMailAmount,
  shouldSendBilirkisiSubscriptionActivatedMail,
} from '../lib/bhBankTransferMail'
import {
  assertOrderDownloadLinesResolvableForCustomerMail,
  buildPaidDownloadMailLinesFromItems,
  checkOrderDownloadLinesForPaidMail,
  fulfillPaidOrderDelivery,
  type OrderItemForDeliveryCheck,
} from './orderFulfillment.service'
import {
  adminResetLicenseActivations,
  adminSetLicenseMaxDevices,
  adminSetLicenseStatus,
} from './license.service'
import { renderLegalTemplate } from './legalTemplate.service'
import { campaignsService } from './campaigns.service'
import { couponsService } from './coupons.service'
import { saveCustomerAddressFromCheckout } from './customerAddressCheckout.service'
import {
  invoiceAddressFromCheckoutBook,
  invoiceAddressFromDelivery,
  resolveOrderInvoiceAddress,
} from '../lib/orderInvoiceAddress'
import { isKoopPlusProduct, normalizeKoopPlusLicenseKey } from '../lib/koopplusProduct'
import { deriveKoopPlusSyncStatus } from './koopplusProvision.service'
import { clampKoopPlusQuantity, priceKoopPlusLine } from './koopplusPricing.service'

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
}

export type OrderLineInput = { productId: string; quantity: number }

export type CreateOrderInput = {
  items: OrderLineInput[]
  customerName: string
  customerEmail: string
  customerPhone?: string | null
  billingType?: string | null
  taxOffice?: string | null
  taxNumber?: string | null
  companyName?: string | null
  customerId?: string | null
  deliveryCity?: string | null
  deliveryDistrict?: string | null
  deliveryLine?: string | null
  acceptPreInfo: boolean
  acceptDistanceSales: boolean
  acceptKvkk: boolean
  acceptSoftwareLicense?: boolean
  acceptSaasSubscription?: boolean
  acceptDigitalProductWaiver?: boolean
  acceptDigitalServiceWaiver?: boolean
  marketingConsent?: boolean
  explicitConsent?: boolean
  acceptedIp?: string | null
  acceptedUserAgent?: string | null
  /** Varsayılan kart (PayTR). Havale/EFT siparişinde teslimat admin onayı sonrası. */
  paymentProvider?: 'PAYTR' | 'BANK_TRANSFER'
  /** Giriş yapmış müşteri checkout adresini adres defterine kaydetmek istiyorsa */
  saveToAddressBook?: boolean
  /** Checkout'ta seçili kayıtlı adres (değişmediyse tekrar kayıt oluşturulmaz) */
  selectedAddressId?: string | null
  /** MK SaaS mevcut hesap lisanslama (demo → ücretli) */
  renewalToken?: string | null
  /** Checkout’ta uygulanan kupon kodu. Sunucu yeniden doğrular. */
  couponCode?: string | null
  /** KoopPlus SaaS yenileme: mevcut lisans anahtarı (yalnızca sepette koopplus ürünü varsa saklanır) */
  koopplusLicenseKey?: string | null
}

/** Müşteri tarafında indirme / teslim bağlantısı gösterimi */
export function orderShowsPaidDeliveryToCustomer(status: string): boolean {
  return status === 'PAID' || status === 'PROCESSING'
}

/** Liste / müşteri paneli için ödeme satırı etiketi kaynağı */
export function resolveOrderPaymentRowStatus(order: {
  paymentProvider: PaymentProvider
  status: string
  paymentTransactions: { status: string }[]
}): string | null {
  if (order.paymentProvider === PaymentProvider.BANK_TRANSFER) {
    if (order.status === 'PAID' || order.status === 'PROCESSING') return 'SUCCESS'
    return 'WAITING_BANK_TRANSFER'
  }
  return order.paymentTransactions[0]?.status ?? null
}

async function allocateOrderNo(): Promise<string> {
  const now = new Date()
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  const day = String(now.getUTCDate()).padStart(2, '0')
  const datePart = `${y}${m}${day}`
  const prefix = `WNT-${datePart}-`

  const last = await prisma.order.findFirst({
    where: { orderNo: { startsWith: prefix } },
    orderBy: { orderNo: 'desc' },
    select: { orderNo: true },
  })

  let next = 1
  if (last?.orderNo) {
    const suffix = last.orderNo.slice(prefix.length)
    const n = Number.parseInt(suffix, 10)
    if (Number.isFinite(n)) next = n + 1
  }

  return `${prefix}${String(next).padStart(6, '0')}`
}

function resolveDownloadUrl(p: {
  downloadUrl: string | null
  downloadMedia: { url: string } | null
  downloadFiles?: unknown
}): string | null {
  const u = resolveProductDeliveryRawUrl(p)
  return u === '' ? null : u
}

type ActiveLegalDoc = Awaited<ReturnType<typeof findActiveLegal>>

async function findActiveLegal(type: LegalDocumentType) {
  return prisma.legalDocument.findFirst({
    where: { type, isActive: true },
    orderBy: { updatedAt: 'desc' },
  })
}

async function prefetchActiveLegalDocs(types: LegalDocumentType[]): Promise<Map<LegalDocumentType, ActiveLegalDoc>> {
  const unique = [...new Set(types)]
  if (unique.length === 0) return new Map()
  const docs = await prisma.legalDocument.findMany({
    where: { type: { in: unique }, isActive: true },
    orderBy: { updatedAt: 'desc' },
  })
  const cache = new Map<LegalDocumentType, ActiveLegalDoc>()
  for (const doc of docs) {
    if (!cache.has(doc.type)) cache.set(doc.type, doc)
  }
  return cache
}

function resolveLegalContentFromCache(
  type: LegalDocumentType,
  variant: LegalDocumentVariant | undefined,
  cache: Map<LegalDocumentType, ActiveLegalDoc>,
): { title: string; content: string; version: number } {
  if (type === LegalDocumentType.DIGITAL_IMMEDIATE_DELIVERY_WAIVER && variant) {
    const fallback = getDefaultLegalDocument(type, variant)
    const doc = cache.get(type) ?? null
    const title = fallback.title
    const content = fallback.content
    if (doc && doc.content?.trim()) {
      console.warn(`[legal] Order snapshot: ${type} uses variant-specific default (${variant}); DB stores a single waiver body.`)
    }
    return { title, content, version: doc?.version ?? 1 }
  }

  const doc = cache.get(type) ?? null
  if (doc?.content?.trim()) {
    return { title: doc.title, content: doc.content, version: doc.version }
  }
  const fallback = getDefaultLegalDocument(type, variant)
  const title = doc?.title?.trim() ? doc.title : fallback.title
  if (doc && !doc.content?.trim()) {
    console.warn(`[legal] Order snapshot: active ${type} has empty content; using default body.`)
  }
  return { title, content: fallback.content, version: doc?.version ?? 1 }
}

type LegalSnapshotSpec = {
  type: LegalDocumentType
  variant?: LegalDocumentVariant
}

function buildLegalSnapshotSpecs(flags: OrderLegalConsentFlags): LegalSnapshotSpec[] {
  const specs: LegalSnapshotSpec[] = [
    { type: LegalDocumentType.PRE_INFORMATION },
    { type: LegalDocumentType.DISTANCE_SALES },
    { type: LegalDocumentType.KVKK_CLARIFICATION },
  ]
  if (flags.needsSoftwareLicense) specs.push({ type: LegalDocumentType.SOFTWARE_LICENSE })
  if (flags.needsSaasSubscription) specs.push({ type: LegalDocumentType.SAAS_SUBSCRIPTION })
  if (flags.needsDigitalProductWaiver) {
    specs.push({ type: LegalDocumentType.DIGITAL_IMMEDIATE_DELIVERY_WAIVER, variant: 'DOWNLOAD' })
  }
  if (flags.needsDigitalServiceWaiver) {
    specs.push({ type: LegalDocumentType.DIGITAL_IMMEDIATE_DELIVERY_WAIVER, variant: 'SAAS' })
  }
  return specs
}

async function createLegalSnapshotsForOrder(
  orderId: string,
  ctx: {
    customerName: string
    customerEmail: string
    customerPhone?: string | null
    billingType?: string | null
    companyName?: string | null
    taxOffice?: string | null
    taxNumber?: string | null
    city?: string | null
    district?: string | null
    addressLine?: string | null
    orderNo: string
    orderTotal: string
    currency: string
    productListHtml: string
    ip: string | null
    ua: string | null
    marketingConsent: boolean
    explicitConsent: boolean
    legalFlags: OrderLegalConsentFlags
  },
) {
  const existing = await prisma.orderLegalSnapshot.count({ where: { orderId } })
  if (existing > 0) return

  const currencyDisplay = formatLegalCurrencyDisplay(ctx.currency)
  const buyerInput: LegalBuyerInput = {
    customerName: ctx.customerName,
    customerEmail: ctx.customerEmail,
    customerPhone: ctx.customerPhone,
    billingType: ctx.billingType,
    companyName: ctx.companyName,
    taxOffice: ctx.taxOffice,
    taxNumber: ctx.taxNumber,
    city: ctx.city,
    district: ctx.district,
    addressLine: ctx.addressLine,
  }
  const buyerVars = buildLegalBuyerVariables(buyerInput)
  const vars: Record<string, string> = {
    buyerInfoBlock: buyerVars.buyerInfoBlock,
    productList: ctx.productListHtml,
    orderNo: escapeHtml(ctx.orderNo),
    orderTotal: escapeHtml(ctx.orderTotal),
    currency: escapeHtml(currencyDisplay),
    ...Object.fromEntries(
      Object.entries(buyerVars)
        .filter(([k]) => k !== 'buyerInfoBlock')
        .map(([k, v]) => [k, escapeHtml(v)]),
    ),
    ...Object.fromEntries(Object.entries(buildSellerVars()).map(([k, v]) => [k, escapeHtml(v)])),
  }

  const optional: LegalDocumentType[] = []
  if (ctx.marketingConsent) optional.push(LegalDocumentType.COMMERCIAL_ELECTRONIC_MESSAGE)
  if (ctx.explicitConsent) optional.push(LegalDocumentType.EXPLICIT_CONSENT)

  const specs = buildLegalSnapshotSpecs(ctx.legalFlags)
  const legalCache = await prefetchActiveLegalDocs([...specs.map((s) => s.type), ...optional])
  const rows: Prisma.OrderLegalSnapshotCreateManyInput[] = []
  const now = new Date()

  for (const spec of specs) {
    const base = resolveLegalContentFromCache(spec.type, spec.variant, legalCache)
    rows.push({
      orderId,
      documentType: spec.type,
      title: base.title,
      content: renderLegalTemplate(base.content, vars),
      version: base.version,
      acceptedAt: now,
      ipAddress: ctx.ip,
      userAgent: ctx.ua,
    })
  }

  for (const t of optional) {
    const base = resolveLegalContentFromCache(t, undefined, legalCache)
    rows.push({
      orderId,
      documentType: t,
      title: base.title,
      content: renderLegalTemplate(base.content, vars),
      version: base.version,
      acceptedAt: now,
      ipAddress: ctx.ip,
      userAgent: ctx.ua,
    })
  }

  if (rows.length) {
    await prisma.orderLegalSnapshot.createMany({ data: rows })
  }
}

function emailsMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

function mkLicensePurchaseSuccessMeta(order: {
  mkSaasPurchaseContext: string | null
  mkSaasPurchaseMusteriNo: string | null
  mkSaasPurchaseBuroAdi: string | null
  mkSaasPurchasePreviousEndDate: Date | null
  mkSaasPurchaseNewEndDate: Date | null
}) {
  if (!isMkSaasExistingAccountOrderContext(order.mkSaasPurchaseContext)) return {}
  const isRenewal = order.mkSaasPurchaseContext === MK_SAAS_PURCHASE_CONTEXT_RENEWAL
  const newEndIso = order.mkSaasPurchaseNewEndDate?.toISOString() ?? null
  return {
    mkSaasLicensePurchase: {
      purchaseContext: order.mkSaasPurchaseContext,
      purpose: isRenewal ? ('LICENSE_RENEWAL' as const) : ('DEMO_CONVERSION' as const),
      musteriNo: order.mkSaasPurchaseMusteriNo,
      buroAdi: order.mkSaasPurchaseBuroAdi,
      previousEndDate: order.mkSaasPurchasePreviousEndDate?.toISOString() ?? null,
      newEndDate: newEndIso,
      message: isRenewal
        ? newEndIso
          ? `Lisansınız başarıyla yenilendi. Yeni lisans bitiş tarihiniz: ${formatLicenseDateTr(newEndIso)}`
          : 'Lisansınız başarıyla yenilendi. Mevcut verileriniz korunmuştur.'
        : 'Lisansınız başarıyla mevcut hesabınıza tanımlandı. Mevcut verileriniz korunmuştur; yeni hesap oluşturulmaz.',
    },
  }
}

function formatLicenseDateTr(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' })
}

type OrderItemDeliveryRef = {
  licenseServerLastError: string | null
  downloadUrl?: string | null
  product?: {
    licenseRequired?: boolean
    productType?: ProductType
    slug?: string | null
    licenseAppCode?: string | null
  } | null
}

export type DeliveryEmailStatus = 'not_sent' | 'pending_info' | 'complete' | 'failed'

function isDigitalDeliveryOrderItem(item: OrderItemDeliveryRef): boolean {
  if (item.product?.licenseRequired) return true
  if (item.product?.productType === ProductType.SAAS) return true
  if (isMuvekkilKasaSaasProduct(item.product)) return true
  const url = item.downloadUrl ?? ''
  if (url.startsWith('saas:')) return true
  return Boolean(url.trim())
}

function collectDigitalDeliveryErrors(items: OrderItemDeliveryRef[]) {
  return items
    .filter((i) => i.licenseServerLastError?.trim() && isDigitalDeliveryOrderItem(i))
    .map((i) => ({
      error: i.licenseServerLastError!.trim(),
      product: i.product,
    }))
}

function resolveDeliveryEmailStatus(order: {
  downloadEmailSentAt: Date | null
  adminNote: string | null
  items: OrderItemDeliveryRef[]
}): DeliveryEmailStatus {
  const hasErrors = collectDigitalDeliveryErrors(order.items).length > 0
  if (order.downloadEmailSentAt && !hasErrors) return 'complete'
  if (hasMkSaasPendingMailSent(order.adminNote) && !order.downloadEmailSentAt) return 'pending_info'
  if (hasErrors && hasMkSaasPendingMailSent(order.adminNote)) return 'pending_info'
  if (hasErrors) return 'failed'
  return 'not_sent'
}

function deliveryEmailStatusLabel(status: DeliveryEmailStatus): string {
  switch (status) {
    case 'not_sent':
      return 'Henüz gönderilmedi'
    case 'pending_info':
      return 'Sadece bilgilendirme maili gönderildi'
    case 'complete':
      return 'Tam aktivasyon maili gönderildi'
    case 'failed':
      return 'Teslimat tamamlanmadı'
  }
}

type OrderDeliveryView = {
  deliveryState: 'pending' | 'delivered' | 'blocked' | 'not_applicable'
  deliveryMessage: string
  downloadEmailSentAt: string | null
}

const BH_ACCESS_PREPARING =
  'Erişim bilgileriniz hazırlanıyor. Tamamlandığında e-posta adresinize gönderilecektir.'

export function buildOrderDeliveryView(order: {
  status: string
  downloadEmailSentAt: Date | null
  bhSaleRef?: string | null
  bhFulfillmentStatus?: string | null
  items: { productName: string; licenseServerLastError: string | null; downloadUrl: string | null }[]
}): OrderDeliveryView {
  const paidLike = order.status === 'PAID' || order.status === 'PROCESSING'
  const downloadEmailSentAt = order.downloadEmailSentAt?.toISOString() ?? null
  if (!paidLike) {
    return { deliveryState: 'not_applicable', deliveryMessage: '', downloadEmailSentAt }
  }

  if (order.bhSaleRef) {
    const fulfillment = String(order.bhFulfillmentStatus || '').toUpperCase()
    if (fulfillment === 'APPLIED') {
      return {
        deliveryState: 'delivered',
        deliveryMessage: 'Web tabanlı ürün erişim bilgileriniz e-posta ile gönderildi.',
        downloadEmailSentAt,
      }
    }
    return {
      deliveryState: 'pending',
      deliveryMessage: BH_ACCESS_PREPARING,
      downloadEmailSentAt,
    }
  }

  const errors = order.items
    .map((i) => i.licenseServerLastError?.trim())
    .filter((e): e is string => Boolean(e))
  const hasSaas = order.items.some((i) => (i.downloadUrl ?? '').startsWith('saas:'))
  const hasDigital = order.items.some((i) => Boolean(i.downloadUrl?.trim()))

  if (downloadEmailSentAt && errors.length === 0) {
    return {
      deliveryState: 'delivered',
      deliveryMessage: hasSaas
        ? 'Web tabanlı ürün erişim bilgileriniz e-posta ile gönderildi.'
        : 'Lisans ve teslimat bilgileriniz e-posta ile gönderildi.',
      downloadEmailSentAt,
    }
  }
  if (downloadEmailSentAt && errors.length > 0) {
    return {
      deliveryState: 'blocked',
      deliveryMessage: hasSaas
        ? 'Ödemeniz alındı ve bilgilendirme e-postası gönderildi. Web tabanlı ürün erişiminiz için ek doğrulama gerekiyor; destek ekibimiz en kısa sürede dönüş yapacaktır.'
        : 'Ödemeniz alındı ve bilgilendirme e-postası gönderildi. Lisans/teslimat için ek işlem gerekiyor; destek ekibimiz en kısa sürede dönüş yapacaktır.',
      downloadEmailSentAt,
    }
  }
  if (errors.length > 0) {
    return {
      deliveryState: 'blocked',
      deliveryMessage:
        'Siparişiniz ödendi ancak teslimat için ek kontrol gerekiyor. Ekibimiz bilgilendirildi; kısa süre içinde e-posta ile dönüş yapılacaktır.',
      downloadEmailSentAt,
    }
  }
  if (hasSaas || hasDigital) {
    return {
      deliveryState: 'pending',
      deliveryMessage: hasSaas
        ? 'Web tabanlı ürün erişiminiz hazırlanıyor; bilgiler e-posta ile iletilecektir.'
        : 'Lisans ve teslimat bilgileriniz hazırlanıyor; e-posta ile iletilecektir.',
      downloadEmailSentAt,
    }
  }
  return {
    deliveryState: 'not_applicable',
    deliveryMessage: 'Siparişiniz onaylandı.',
    downloadEmailSentAt,
  }
}

export const ordersService = {
  async createOrder(input: CreateOrderInput): Promise<{
    order: Awaited<ReturnType<typeof prisma.order.create>>
    addressBookWarning?: string
  }> {
    const lines = input.items.filter((l) => l.productId && l.quantity > 0)
    if (lines.length === 0) {
      const err = new Error('Sepet boş') as Error & { status: number }
      err.status = 400
      throw err
    }

    const mergedRaw = new Map<string, number>()
    for (const l of lines) {
      const q = Math.min(99, Math.max(1, Math.floor(Number(l.quantity)) || 1))
      mergedRaw.set(l.productId.trim(), q)
    }

    const rawKeys = [...mergedRaw.keys()]
    const resolved = await resolveCartProductKeys(rawKeys)
    const unresolved = rawKeys.filter((k) => !resolved.has(k))
    if (unresolved.length > 0) {
      console.warn('[orders] createOrder bilinmeyen veya pasif ürün anahtarı', {
        unresolved,
        items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      })
      const err = new Error('ORDER_ITEMS_INVALID') as Error & {
        status: number
        publicMessage?: string
        invalidDetails?: { kind: 'unresolved'; unresolved: string[] }
      }
      err.status = 400
      err.publicMessage =
        'Sepetinizdeki bazı ürünler artık satın alınamıyor. Lütfen sepetinizi güncelleyip tekrar deneyin.'
      err.invalidDetails = { kind: 'unresolved', unresolved }
      throw err
    }

    const mergedCanonical = new Map<string, number>()
    for (const [raw, qty] of mergedRaw) {
      const cid = resolved.get(raw)!
      mergedCanonical.set(cid, (mergedCanonical.get(cid) ?? 0) + qty)
    }

    const canonicalIds = [...mergedCanonical.keys()]
    const products = await prisma.product.findMany({
      where: { id: { in: canonicalIds } },
      include: { downloadMedia: { select: { url: true } } },
    })

    const byId = new Map(products.map((p) => [p.id, p]))
    const denials: { productId: string; name: string; slug: string | null; reason: string; code: ProductOrderDenial }[] =
      []

    const hasMuvekkilKasaSaas = products.some((p) =>
      isMuvekkilKasaSaasProduct({ slug: p.slug, licenseAppCode: p.licenseAppCode }),
    )
    const hasDesktopLicenseRenewalProduct = products.some((p) =>
      isCentralDesktopLicenseProduct({
        slug: p.slug,
        licenseAppCode: p.licenseAppCode,
        licenseRequired: p.licenseRequired,
        productType: p.productType,
      }),
    )

    const renewalToken = input.renewalToken?.trim() || ''
    let licensePurchaseView: LicensePurchasePublicView | null = null
    let desktopLicenseRenewalView: DesktopLicenseRenewalPublicView | null = null
    if (renewalToken) {
      if (hasMuvekkilKasaSaas) {
        const allMkSaas = products.every((p) =>
          isMuvekkilKasaSaasProduct({ slug: p.slug, licenseAppCode: p.licenseAppCode }),
        )
        if (!allMkSaas || canonicalIds.length !== 1) {
          const err = new Error('LICENSE_PURCHASE_INVALID') as Error & { status: number; publicMessage?: string }
          err.status = 400
          err.publicMessage = 'Mevcut hesap lisanslama yalnızca Müvekkil Kasa ürünü ile kullanılabilir.'
          throw err
        }
        if (!isMkSaasLicensePurchaseConfigured()) {
          const err = new Error('LICENSE_PURCHASE_UNAVAILABLE') as Error & { status: number; publicMessage?: string }
          err.status = 503
          err.publicMessage = 'Lisans satın alma hizmeti şu anda kullanılamıyor.'
          throw err
        }
        const resolveResult = await requestMkSaasLicensePurchaseResolve(renewalToken)
        if (!resolveResult.success) {
          const err = new Error('LICENSE_PURCHASE_INVALID') as Error & { status: number; publicMessage?: string }
          err.status = resolveResult.status === 403 ? 403 : 410
          err.publicMessage = 'Satın alma bağlantısı geçersiz veya süresi dolmuş.'
          throw err
        }
        licensePurchaseView = resolveResult.data
      } else if (hasDesktopLicenseRenewalProduct) {
        const allDesktop = products.every((p) =>
          isCentralDesktopLicenseProduct({
            slug: p.slug,
            licenseAppCode: p.licenseAppCode,
            licenseRequired: p.licenseRequired,
            productType: p.productType,
          }),
        )
        if (!allDesktop || canonicalIds.length !== 1) {
          const err = new Error('DESKTOP_LICENSE_RENEWAL_INVALID') as Error & { status: number; publicMessage?: string }
          err.status = 400
          err.publicMessage = 'Lisans yenileme yalnızca merkezi masaüstü lisans ürünü ile kullanılabilir.'
          throw err
        }
        try {
          desktopLicenseRenewalView = await resolveDesktopLicenseRenewalToken(renewalToken)
        } catch {
          const err = new Error('DESKTOP_LICENSE_RENEWAL_INVALID') as Error & { status: number; publicMessage?: string }
          err.status = 410
          err.publicMessage = 'Yenileme bağlantısı geçersiz veya süresi dolmuş.'
          throw err
        }
        const cartAppCode = products[0]?.licenseAppCode?.trim().toUpperCase() || ''
        if (!cartAppCode || cartAppCode !== desktopLicenseRenewalView.productCode) {
          const err = new Error('DESKTOP_LICENSE_RENEWAL_INVALID') as Error & { status: number; publicMessage?: string }
          err.status = 400
          err.publicMessage = 'Yenileme bağlantısı sepetteki masaüstü ürün ile eşleşmiyor.'
          throw err
        }
      } else {
        const err = new Error('LICENSE_PURCHASE_INVALID') as Error & { status: number; publicMessage?: string }
        err.status = 400
        err.publicMessage = 'Satın alma bağlantısı geçersiz veya süresi dolmuş.'
        throw err
      }
    }

    if (hasMuvekkilKasaSaas && !input.customerId?.trim() && !licensePurchaseView) {
      const err = new Error('SAAS_LOGIN_REQUIRED') as Error & { status: number; publicMessage?: string }
      err.status = 403
      err.publicMessage = 'SaaS ürün satın almak için müşteri hesabınızla giriş yapmanız gerekir.'
      throw err
    }

    for (const id of canonicalIds) {
      const p = byId.get(id)
      if (!p) {
        denials.push({
          productId: id,
          name: '—',
          slug: null,
          reason: denialReasonLabel('not_found'),
          code: 'not_found',
        })
        continue
      }
      const row: ProductOrderCheckRow = {
        id: p.id,
        slug: p.slug,
        name: p.name,
        isActive: p.isActive,
        productType: p.productType,
        purchaseEnabled: p.purchaseEnabled,
        downloadUrl: p.downloadUrl,
        downloadMedia: p.downloadMedia,
        downloadFiles: p.downloadFiles,
      }
      const d = getProductOrderDenialReason(row)
      if (d) {
        denials.push({
          productId: p.id,
          name: p.name,
          slug: p.slug,
          reason: denialReasonLabel(d),
          code: d,
        })
      }
    }

    if (denials.length > 0) {
      console.warn('[orders] createOrder ürün doğrulama reddi', {
        denials,
        items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      })
      const downloadBlocked = denials.some((x) => x.code === 'download_missing' || x.code === 'download_unresolvable')
      const err = new Error('ORDER_ITEMS_INVALID') as Error & {
        status: number
        publicMessage?: string
        invalidDetails?: { kind: 'denied'; denials: typeof denials }
      }
      err.status = 400
      err.publicMessage = downloadBlocked
        ? 'Bu ürün şu anda satın almaya uygun değil. Lütfen daha sonra tekrar deneyin veya destek ile iletişime geçin.'
        : 'Sepetinizdeki bazı ürünler artık satın alınamıyor. Lütfen sepetinizi güncelleyip tekrar deneyin.'
      err.invalidDetails = { kind: 'denied', denials }
      throw err
    }

    const currency = (products[0].currency || 'TRY').trim() || 'TRY'
    const currencyDisplay = formatLegalCurrencyDisplay(currency)
    let subtotal = new Prisma.Decimal(0)
    const lineSnapshots: {
      productId: string
      productName: string
      productSlug: string | null
      unitPrice: Prisma.Decimal
      quantity: number
      total: Prisma.Decimal
      downloadUrl: string
      productType: ProductType
    }[] = []

    for (const p of products) {
      if ((p.currency || 'TRY').trim() !== currency) {
        const err = new Error('Sepette farklı para biriminde ürün olamaz') as Error & { status: number }
        err.status = 400
        throw err
      }
      let dl: string
      if (p.productType === ProductType.SAAS || p.productType === ProductType.SERVICE) {
        dl = `saas:${p.slug}`
      } else {
        const dlResolved = resolveDownloadUrl(p)
        if (!dlResolved) {
          const err = new Error(`“${p.name}” için indirme bağlantısı tanımlı değil`) as Error & { status: number }
          err.status = 400
          throw err
        }
        dl = dlResolved
      }
      const isKoopPlusLine = isKoopPlusProduct({ slug: p.slug })
      // KoopPlus: adet = kooperatif sayısı (1–20), yıl değil.
      const qty = isKoopPlusLine
        ? clampKoopPlusQuantity(mergedCanonical.get(p.id) ?? 1)
        : (mergedCanonical.get(p.id) ?? 1)
      assertSingleLicenseQuantityOrThrow(
        { productType: p.productType, licenseRequired: p.licenseRequired, name: p.name },
        qty,
      )
      const { unitPrice } = await campaignsService.resolveProductUnitPrice({
        id: p.id,
        categoryId: p.categoryId,
        productType: p.productType,
        price: Number(p.price),
        purchaseEnabled: p.purchaseEnabled,
      })
      const unit = new Prisma.Decimal(unitPrice)
      // KoopPlus kademeli fiyat: ilk kooperatif ürün fiyatı, ek kooperatifler ek fiyat (sunucuda hesaplanır).
      const lineTotal = isKoopPlusLine
        ? new Prisma.Decimal(
            (
              await priceKoopPlusLine({
                quantity: qty,
                firstPrice: Number(unit),
                email: input.customerEmail,
                licenseKey: input.koopplusLicenseKey,
              })
            ).total.toFixed(2),
          )
        : new Prisma.Decimal(Number(unit) * qty)
      subtotal = subtotal.add(lineTotal)
      lineSnapshots.push({
        productId: p.id,
        productName: p.name,
        productSlug: p.slug,
        unitPrice: unit,
        quantity: qty,
        total: lineTotal,
        downloadUrl: dl,
        productType: p.productType,
      })
    }

    let couponQuote: Awaited<ReturnType<typeof couponsService.quoteCouponForPricedLines>> | null = null
    const requestedCoupon = input.couponCode?.trim() || ''
    if (requestedCoupon) {
      couponQuote = await couponsService.quoteCouponForPricedLines({
        code: requestedCoupon,
        customerEmail: input.customerEmail,
        lines: lineSnapshots.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
          // KoopPlus kademeli fiyatta satır toplamı birim × adet değildir; ortalama birim kullanılır.
          unitPrice: line.quantity > 0 ? Number(line.total) / line.quantity : Number(line.unitPrice),
        })),
      })
    }

    const merchandise = subtotal
    const total = couponQuote
      ? new Prisma.Decimal((Number(merchandise) - couponQuote.discountAmount).toFixed(2))
      : merchandise

    const cartProductTypes = uniqueCartProductTypes(lineSnapshots.map((l) => l.productType))
    const legalFlags = resolveOrderLegalConsentFlags(cartProductTypes)
    if (
      !validateOrderLegalConsents(legalFlags, {
        acceptPreInfo: input.acceptPreInfo,
        acceptDistanceSales: input.acceptDistanceSales,
        acceptKvkk: input.acceptKvkk,
        acceptSoftwareLicense: input.acceptSoftwareLicense,
        acceptSaasSubscription: input.acceptSaasSubscription,
        acceptDigitalProductWaiver: input.acceptDigitalProductWaiver,
        acceptDigitalServiceWaiver: input.acceptDigitalServiceWaiver,
      })
    ) {
      const err = new Error(orderLegalConsentErrorMessage(legalFlags)) as Error & { status: number }
      err.status = 400
      throw err
    }

    const now = new Date()
    const paymentProvider =
      input.paymentProvider === 'BANK_TRANSFER' ? PaymentProvider.BANK_TRANSFER : PaymentProvider.PAYTR

    let cachedBankTransferDisplay: Awaited<ReturnType<typeof getPublicBankTransferDisplay>> | undefined
    if (paymentProvider === PaymentProvider.BANK_TRANSFER) {
      cachedBankTransferDisplay = await getPublicBankTransferDisplay()
      if (!cachedBankTransferDisplay.bankTransferEnabled) {
        const err = new Error('BANK_TRANSFER_UNAVAILABLE') as Error & { status: number; publicMessage?: string }
        err.status = 400
        err.publicMessage = 'Havale/EFT ödeme yöntemi şu anda kullanılamıyor.'
        throw err
      }
    }

    const productListHtml = `<ul>${lineSnapshots
      .map((l) => {
        const web = l.productType === ProductType.SAAS || l.productType === ProductType.SERVICE
        const qtyText = isKoopPlusProduct({ productSlug: l.productSlug })
          ? `${l.quantity} kooperatif`
          : web
            ? `${l.quantity} yıl`
            : `${l.quantity} adet`
        return `<li>${escapeHtml(l.productName)} — ${escapeHtml(qtyText)} — ${Number(l.total).toFixed(2)} ${escapeHtml(currencyDisplay)}</li>`
      })
      .join('')}${
        couponQuote
          ? `<li>Kupon ${escapeHtml(couponQuote.code)} — indirim — -${couponQuote.discountAmount.toFixed(2)} ${escapeHtml(currencyDisplay)}</li>`
          : ''
      }</ul>`

    for (let attempt = 0; attempt < 20; attempt++) {
      const orderNo = await allocateOrderNo()
      try {
        const order = await prisma.order.create({
          data: {
            orderNo,
            customerId: input.customerId?.trim() || null,
            customerName: input.customerName.trim(),
            customerEmail: input.customerEmail.trim().toLowerCase(),
            customerPhone: input.customerPhone?.trim() || null,
            billingType: input.billingType?.trim() || null,
            taxOffice: input.taxOffice?.trim() || null,
            taxNumber: input.taxNumber?.trim() || null,
            companyName: input.companyName?.trim() || null,
            ...invoiceAddressFromDelivery(input),
            paymentProvider,
            subtotal: merchandise,
            total,
            currency,
            couponCodeSnapshot: couponQuote?.code ?? null,
            couponCampaignSlugSnapshot: couponQuote?.couponId ?? null,
            couponCampaignNameSnapshot: couponQuote?.couponName ?? null,
            couponDiscountTypeSnapshot: couponQuote?.discountType ?? null,
            couponDiscountValueSnapshot: couponQuote
              ? new Prisma.Decimal(couponQuote.discountValue.toFixed(2))
              : null,
            couponDiscountAmount: couponQuote
              ? new Prisma.Decimal(couponQuote.discountAmount.toFixed(2))
              : null,
            preInfoAcceptedAt: now,
            distanceSalesAcceptedAt: now,
            kvkkReadAt: now,
            softwareLicenseAcceptedAt: legalFlags.needsSoftwareLicense && input.acceptSoftwareLicense ? now : null,
            saasSubscriptionAcceptedAt: legalFlags.needsSaasSubscription && input.acceptSaasSubscription ? now : null,
            digitalProductWaiverAcceptedAt:
              legalFlags.needsDigitalProductWaiver && input.acceptDigitalProductWaiver ? now : null,
            digitalServiceWaiverAcceptedAt:
              legalFlags.needsDigitalServiceWaiver && input.acceptDigitalServiceWaiver ? now : null,
            legalCartProductTypes: formatLegalCartProductTypes(cartProductTypes),
            marketingConsentAt: input.marketingConsent ? now : null,
            explicitConsentAt: input.explicitConsent ? now : null,
            acceptedIp: input.acceptedIp?.trim() || null,
            acceptedUserAgent: input.acceptedUserAgent?.trim()?.slice(0, 500) || null,
            koopplusLicenseKey: lineSnapshots.some((l) => isKoopPlusProduct({ productSlug: l.productSlug }))
              ? normalizeKoopPlusLicenseKey(input.koopplusLicenseKey)
              : null,
            items: {
              create: lineSnapshots.map((l) => ({
                productId: l.productId,
                productName: l.productName,
                productSlug: l.productSlug,
                unitPrice: l.unitPrice,
                quantity: l.quantity,
                total: l.total,
                downloadUrl: l.downloadUrl,
              })),
            },
          },
          include: { items: true },
        })

        await createLegalSnapshotsForOrder(order.id, {
          customerName: input.customerName.trim(),
          customerEmail: input.customerEmail.trim().toLowerCase(),
          customerPhone: input.customerPhone?.trim() || null,
          billingType: input.billingType?.trim() || null,
          companyName: input.companyName?.trim() || null,
          taxOffice: input.taxOffice?.trim() || null,
          taxNumber: input.taxNumber?.trim() || null,
          city: input.deliveryCity?.trim() || null,
          district: input.deliveryDistrict?.trim() || null,
          addressLine: input.deliveryLine?.trim() || null,
          orderNo: order.orderNo,
          orderTotal: Number(total).toFixed(2),
          currency,
          productListHtml,
          ip: input.acceptedIp ?? null,
          ua: input.acceptedUserAgent ?? null,
          marketingConsent: !!input.marketingConsent,
          explicitConsent: !!input.explicitConsent,
          legalFlags,
        })

        if (licensePurchaseView && renewalToken) {
          const bindResult = await requestMkSaasLicensePurchaseBind({
            renewalToken,
            externalOrderId: order.orderNo,
            checkoutEmail: input.customerEmail.trim().toLowerCase(),
          })
          if (!bindResult.success) {
            await prisma.order.update({
              where: { id: order.id },
              data: { status: OrderStatus.CANCELLED },
            })
            const err = new Error('LICENSE_PURCHASE_BIND_FAILED') as Error & { status: number; publicMessage?: string }
            err.status = 409
            err.publicMessage = 'Satın alma bağlantısı siparişe bağlanamadı. Lütfen Müvekkil Kasa’dan yeni bağlantı oluşturun.'
            throw err
          }
          const bound = bindResult.data
          const purchaseContext = purchaseContextFromMkToken({
            purpose: bound.purpose,
            purchaseContext: bound.purchaseContext,
          })
          await prisma.order.update({
            where: { id: order.id },
            data: {
              mkSaasPurchaseContext: purchaseContext,
              mkSaasPurchaseSessionId: bound.sessionId,
              mkSaasPurchaseMusteriNo: bound.musteriNo,
              mkSaasPurchaseBuroAdi: bound.buroAdi,
              mkSaasPurchasePreviousEndDate: bound.lisansBitisTarihi
                ? new Date(bound.lisansBitisTarihi)
                : null,
            },
          })
        }

        if (desktopLicenseRenewalView && renewalToken) {
          try {
            const bound = await bindDesktopLicenseRenewalToken({
              renewalToken,
              externalOrderId: order.orderNo,
            })
            await prisma.order.update({
              where: { id: order.id },
              data: {
                desktopLicensePurchaseContext: DESKTOP_LICENSE_PURCHASE_CONTEXT_RENEWAL,
                desktopLicenseSessionId: bound.sessionId,
                desktopLicenseId: bound.licenseId,
                desktopLicenseKeyMasked: bound.licenseKeyMasked,
                desktopLicenseCustomerNumber: bound.customerNumber,
                desktopLicensePreviousEndDate: bound.licenseExpiresAt
                  ? new Date(bound.licenseExpiresAt)
                  : null,
              },
            })
          } catch {
            await prisma.order.update({
              where: { id: order.id },
              data: { status: OrderStatus.CANCELLED },
            })
            const err = new Error('DESKTOP_LICENSE_RENEWAL_BIND_FAILED') as Error & {
              status: number
              publicMessage?: string
            }
            err.status = 409
            err.publicMessage =
              'Lisans yenileme bağlantısı siparişe bağlanamadı. Lütfen uygulamadan yeni bağlantı oluşturun.'
            throw err
          }
        }

        let bankTransferInfo: Awaited<ReturnType<typeof getBankTransferCustomerInfo>> = null
        if (paymentProvider === PaymentProvider.BANK_TRANSFER) {
          bankTransferInfo = await getBankTransferCustomerInfo(
            {
              orderNo: order.orderNo,
              total: Number(order.total),
              currency: order.currency,
            },
            cachedBankTransferDisplay,
          )
        }

        void (async () => {
          try {
            if (paymentProvider !== PaymentProvider.BANK_TRANSFER) {
              if (paymentProvider === PaymentProvider.PAYTR) {
                console.info('[orders] PayTR sipariş oluşturuldu; admin maili ödeme callback sonrasına ertelendi', {
                  orderNo: order.orderNo,
                })
              }
              return
            }
            if (!bankTransferInfo) return

            await mailService.sendBankTransferOrderCreated({
              customerName: order.customerName,
              customerEmail: order.customerEmail,
              info: bankTransferInfo,
            })
            await mailService.sendNewOrderAdminNotification({
              orderNo: order.orderNo,
              customerName: order.customerName,
              customerEmail: order.customerEmail,
              customerPhone: order.customerPhone,
              total: Number(order.total),
              currency: order.currency,
              paymentProvider: order.paymentProvider,
              items: order.items.map((i) => ({
                productName: i.productName,
                quantity: i.quantity,
                total: Number(i.total),
              })),
            })
          } catch (e) {
            console.error('[orders] Sipariş oluşturma e-postaları gönderilemedi', e)
          }
        })()

        let addressBookWarning: string | undefined
        if (input.customerId?.trim() && input.saveToAddressBook) {
          try {
            await saveCustomerAddressFromCheckout(input.customerId.trim(), {
              selectedAddressId: input.selectedAddressId,
              fullName: input.customerName.trim(),
              phone: input.customerPhone?.trim() || null,
              city: input.deliveryCity?.trim() || '',
              district: input.deliveryDistrict?.trim() || null,
              addressLine: input.deliveryLine?.trim() || '',
              taxOffice: input.taxOffice?.trim() || null,
              taxNumber: input.taxNumber?.trim() || null,
              companyName: input.companyName?.trim() || null,
            })
          } catch (err) {
            console.error('[orders] checkout address book save failed', {
              customerId: input.customerId,
              error: err instanceof Error ? err.message : err,
            })
            addressBookWarning =
              'Adres defterinize kaydedilemedi; siparişiniz oluşturuldu. Adresleri hesabınızdan manuel ekleyebilirsiniz.'
          }
        }

        return { order, addressBookWarning }
      } catch (e) {
        if (isUniqueViolation(e)) continue
        throw e
      }
    }

    const err = new Error('Sipariş numarası oluşturulamadı') as Error & { status: number }
    err.status = 500
    throw err
  },

  async lookup(orderNo: string, customerEmail: string) {
    const order = await prisma.order.findUnique({
      where: { orderNo: orderNo.trim() },
      include: { items: { orderBy: { id: 'asc' } }, paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 1 } },
    })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }
    if (!emailsMatch(order.customerEmail, customerEmail)) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }

    return {
      orderNo: order.orderNo,
      status: order.status,
      total: Number(order.total),
      currency: order.currency,
      createdAt: order.createdAt.toISOString(),
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      paidAt: order.paidAt?.toISOString() ?? null,
      /** Müşteri arayüzü için çözümlü ödeme satırı (WAITING_BANK_TRANSFER, PENDING, SUCCESS, …) */
      paymentStatus: resolveOrderPaymentRowStatus(order),
      paymentProvider: order.paymentProvider,
      items: order.items.map((i) => ({
        productName: i.productName,
        quantity: i.quantity,
        unitPrice: Number(i.unitPrice),
        total: Number(i.total),
        downloadUrl: orderShowsPaidDeliveryToCustomer(order.status) ? i.downloadUrl : null,
      })),
    }
  },

  async getSuccessView(orderNo: string, customerEmail?: string | null, viewerCustomerId?: string | null) {
    const order = await prisma.order.findUnique({
      where: { orderNo },
      include: { items: { orderBy: { id: 'asc' } } },
    })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }

    const lines = order.items.map((i) => ({
      productName: i.productName,
      quantity: i.quantity,
      lineTotal: Number(i.total),
    }))
    const orderTotal = Number(order.total)
    const currency = order.currency
    const deliveryView = buildOrderDeliveryView(order)
    const licensePurchaseMeta = mkLicensePurchaseSuccessMeta(order)

    if (order.status === 'PENDING') {
      const bank = order.paymentProvider === PaymentProvider.BANK_TRANSFER
      const bankTransferInfo = bank
        ? await getBankTransferCustomerInfo({
            orderNo: order.orderNo,
            total: orderTotal,
            currency,
          })
        : null
      return {
        status: 'PENDING' as const,
        message: bank
          ? 'Siparişiniz oluşturuldu. Havale/EFT ödemeniz hesabımıza ulaştıktan sonra siparişiniz onaylanacak ve teslimat bilgileri e-posta ile gönderilecektir.'
          : 'Ödeme onayı bekleniyor. Onay sonrası bu sayfa otomatik güncellenir.',
        orderNo: order.orderNo,
        customerEmail: order.customerEmail,
        paymentStatusLabel: bank ? 'Ödeme bekliyor' : 'Ödeme onayı bekleniyor',
        paymentProvider: order.paymentProvider,
        lines,
        orderTotal,
        currency,
        bankTransferInfo,
      }
    }

    if (order.status === 'FAILED') {
      return {
        status: 'FAILED' as const,
        message: 'Ödeme tamamlanamadı veya iptal edildi.',
        orderNo: order.orderNo,
        customerEmail: order.customerEmail,
        paymentStatusLabel: 'Ödeme başarısız görünüyor',
        lines,
        orderTotal,
        currency,
      }
    }

    if (order.status === 'CANCELLED') {
      return {
        status: 'CANCELLED' as const,
        message: 'Sipariş iptal edildi.',
        orderNo: order.orderNo,
        customerEmail: order.customerEmail,
        paymentStatusLabel: 'Sipariş iptal edildi',
        lines,
        orderTotal,
        currency,
      }
    }

    const emailOk = customerEmail && emailsMatch(order.customerEmail, customerEmail)
    const ownerOk =
      !!viewerCustomerId && !!order.customerId && order.customerId === viewerCustomerId

    if (order.status === 'PROCESSING') {
      const processingMessage = deliveryView.deliveryMessage || 'Ödemeniz onaylandı. Siparişiniz işleme alındı.'
      if (!emailOk && !ownerOk) {
        return {
          status: 'PROCESSING' as const,
          orderNo: order.orderNo,
          customerEmail: order.customerEmail,
          productName: order.items.map((i) => i.productName).join(', '),
          paymentStatusLabel: 'Ödeme onaylandı',
          lines,
          orderTotal,
          currency,
          items: order.items.map((i) => ({
            productName: i.productName,
            quantity: i.quantity,
            lineTotal: Number(i.total),
            downloadUrl: null as string | null,
          })),
          paidAt: order.paidAt?.toISOString() ?? null,
          requiresEmail: true as const,
          message: 'İndirme veya kullanım bilgileri için siparişteki e-posta adresini doğrulayın.',
          paymentProvider: order.paymentProvider,
          deliveryState: deliveryView.deliveryState,
          deliveryMessage: deliveryView.deliveryMessage,
          downloadEmailSentAt: deliveryView.downloadEmailSentAt,
          ...licensePurchaseMeta,
        }
      }
      return {
        status: 'PROCESSING' as const,
        orderNo: order.orderNo,
        customerEmail: order.customerEmail,
        productName: order.items.map((i) => i.productName).join(', '),
        paymentStatusLabel: 'Ödeme onaylandı',
        lines,
        orderTotal,
        currency,
        items: order.items.map((i) => ({
          productName: i.productName,
          quantity: i.quantity,
          lineTotal: Number(i.total),
          downloadUrl: i.downloadUrl,
        })),
        paidAt: order.paidAt?.toISOString() ?? null,
        requiresEmail: false as const,
        message: processingMessage,
        paymentProvider: order.paymentProvider,
        deliveryState: deliveryView.deliveryState,
        deliveryMessage: deliveryView.deliveryMessage,
        downloadEmailSentAt: deliveryView.downloadEmailSentAt,
        ...licensePurchaseMeta,
      }
    }

    if (order.status !== 'PAID') {
      const err = new Error('Sipariş durumu görüntülenemiyor') as Error & { status: number }
      err.status = 400
      throw err
    }

    if (!emailOk && !ownerOk) {
      return {
        status: 'PAID' as const,
        orderNo: order.orderNo,
        customerEmail: order.customerEmail,
        productName: order.items.map((i) => i.productName).join(', '),
        paymentStatusLabel: 'Ödeme onaylandı',
        lines,
        orderTotal,
        currency,
        items: order.items.map((i) => ({
          productName: i.productName,
          quantity: i.quantity,
          lineTotal: Number(i.total),
          downloadUrl: null as string | null,
        })),
        paidAt: order.paidAt?.toISOString() ?? null,
        requiresEmail: true as const,
        message: 'İndirme bağlantıları için siparişteki e-posta adresini doğrulayın.',
        deliveryState: deliveryView.deliveryState,
        deliveryMessage: deliveryView.deliveryMessage,
        downloadEmailSentAt: deliveryView.downloadEmailSentAt,
        ...licensePurchaseMeta,
      }
    }

    return {
      status: 'PAID' as const,
      orderNo: order.orderNo,
      customerEmail: order.customerEmail,
      productName: order.items.map((i) => i.productName).join(', '),
      paymentStatusLabel: 'Ödeme onaylandı',
      lines,
      orderTotal,
      currency,
      items: order.items.map((i) => ({
        productName: i.productName,
        quantity: i.quantity,
        lineTotal: Number(i.total),
        downloadUrl: i.downloadUrl,
      })),
      paidAt: order.paidAt?.toISOString() ?? null,
      requiresEmail: false as const,
      message:
        licensePurchaseMeta.mkSaasLicensePurchase?.message ||
        deliveryView.deliveryMessage ||
        'Siparişiniz onaylandı.',
      deliveryState: deliveryView.deliveryState,
      deliveryMessage: deliveryView.deliveryMessage,
      downloadEmailSentAt: deliveryView.downloadEmailSentAt,
      ...licensePurchaseMeta,
    }
  },
}

export type AdminOrderListQuery = {
  status?: string
  email?: string
  orderNo?: string
  /** Müşteri adı veya e-posta içinde arama */
  customerQuery?: string
  /** PAYTR | BANK_TRANSFER | … */
  paymentProvider?: string
  /** PAID | PENDING | PENDING_CARD | PENDING_BANK | FAILED | REFUNDED */
  paymentStatus?: string
  dateFrom?: string
  dateTo?: string
  take?: number
  skip?: number
}

const ADMIN_ORDERS_DEFAULT_TAKE = 50
const ADMIN_ORDERS_MAX_TAKE = 1000

/** Kart kaydı, dry-run dahil, gerçek PayTR başarısı olmadan listeye girmez. */
export const excludeUnpaidCardCheckoutWhere: Prisma.OrderWhereInput = {
  NOT: {
    AND: [
      { paymentProvider: PaymentProvider.PAYTR },
      {
        paymentTransactions: {
          none: {
            status: PaymentTransactionStatus.SUCCESS,
            NOT: {
              OR: [
                { providerRawPayload: { string_contains: '"dryRun":true' } },
                { providerRawPayload: { string_contains: '"dryRun": true' } },
              ],
            },
          },
        },
      },
    ],
  },
}

function parseBankPaymentDateInput(raw: string): Date | null {
  const s = raw.trim()
  if (!s) return null
  const d = s.length <= 10 ? new Date(`${s}T12:00:00`) : new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

export type ConfirmBankPaymentInput = {
  paymentDate: string
  bankNote: string
  reference?: string | null
  adminUserId: string
}

async function maybeSendBilirkisiSubscriptionActivatedMail(input: {
  orderId: string
  paymentProvider: PaymentProvider
  bhSaleRef: string | null
  fulfillmentStatusBefore: string | null
  customerName: string
  customerEmail: string
  orderNo: string
}): Promise<void> {
  const after = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      bhFulfillmentStatus: true,
      bhProductType: true,
      bhSubscriptionPeriod: true,
      total: true,
      currency: true,
      items: { orderBy: { id: 'asc' }, take: 1, select: { productName: true } },
    },
  })
  if (
    !shouldSendBilirkisiSubscriptionActivatedMail({
      paymentProvider: input.paymentProvider,
      bhSaleRef: input.bhSaleRef,
      fulfillmentStatusBefore: input.fulfillmentStatusBefore,
      fulfillmentStatusAfter: after?.bhFulfillmentStatus,
    })
  ) {
    return
  }
  try {
    await mailService.sendBilirkisiSubscriptionActivated({
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      orderNo: input.orderNo,
      productName: after?.items[0]?.productName || 'Bilirkişi Hesap',
      packageLabel: bilirkisiPackageLabel(after?.bhProductType, after?.bhSubscriptionPeriod),
      amountFormatted: formatBankTransferMailAmount(Number(after?.total ?? 0), after?.currency || 'TRY'),
    })
  } catch (e) {
    console.error('[orders] bilirkisi havale aktivasyon maili gönderilemedi', {
      orderNo: input.orderNo,
      message: e instanceof Error ? e.message : String(e),
    })
  }
}

export const ordersAdminService = {
  async list(q: AdminOrderListQuery) {
    const ppFilter = q.paymentProvider?.trim().toUpperCase().replace(/-/g, '_')
    if (ppFilter === 'IYZICO' || ppFilter === 'IYIZICO' || ppFilter === 'COD' || ppFilter === 'KAPIDA_ODEME' || ppFilter === 'KAPIDA') {
      return []
    }

    const and: Prisma.OrderWhereInput[] = [{ archivedAt: null }, excludeUnpaidCardCheckoutWhere]

    if (q.status === 'PENDING' || q.status === 'PROCESSING' || q.status === 'PAID' || q.status === 'FAILED' || q.status === 'CANCELLED') {
      and.push({ status: q.status })
    }
    if (q.email?.trim()) {
      and.push({ customerEmail: { contains: q.email.trim(), mode: 'insensitive' } })
    }
    if (q.orderNo?.trim()) {
      and.push({ orderNo: { contains: q.orderNo.trim(), mode: 'insensitive' } })
    }
    if (q.customerQuery?.trim()) {
      const t = q.customerQuery.trim()
      and.push({
        OR: [
          { customerEmail: { contains: t, mode: 'insensitive' } },
          { customerName: { contains: t, mode: 'insensitive' } },
        ],
      })
    }

    if (ppFilter === 'PAYTR' || ppFilter === 'CARD' || ppFilter === 'KART') {
      and.push({ paymentProvider: PaymentProvider.PAYTR })
    } else if (ppFilter === 'BANK_TRANSFER' || ppFilter === 'HAVALE' || ppFilter === 'HAVALE_EFT' || ppFilter === 'BANK') {
      and.push({ paymentProvider: PaymentProvider.BANK_TRANSFER })
    }

    const ps = q.paymentStatus?.trim().toUpperCase().replace(/-/g, '_')
    if (ps === 'WAITING_BANK_TRANSFER' || ps === 'PENDING_BANK' || ps === 'HAVALE_ONAY') {
      and.push({ paymentProvider: PaymentProvider.BANK_TRANSFER, status: 'PENDING' })
    } else if (ps === 'PAID' || ps === 'SUCCESS' || ps === 'ODENDI') {
      and.push({
        OR: [
          { status: 'PAID' },
          { status: 'PROCESSING' },
          { paymentTransactions: { some: { status: 'SUCCESS' } } },
        ],
      })
    } else if (ps === 'PENDING_CARD' || ps === 'CARD_PENDING') {
      and.push({ paymentProvider: PaymentProvider.PAYTR, status: 'PENDING' })
    } else if (ps === 'PENDING' || ps === 'PENDING_PAYMENT' || ps === 'ODEME_BEKLIYOR') {
      and.push({ status: 'PENDING' })
    } else if (ps === 'FAILED' || ps === 'BASARISIZ') {
      and.push({
        OR: [{ status: 'FAILED' }, { paymentTransactions: { some: { status: 'FAILED' } } }],
      })
    } else if (ps === 'REFUNDED' || ps === 'IADE' || ps === 'IADE_EDILDI') {
      and.push({ status: 'CANCELLED', paidAt: { not: null } })
    }

    const createdAt: Prisma.DateTimeFilter = {}
    if (q.dateFrom?.trim()) {
      const d = new Date(q.dateFrom.trim())
      if (!Number.isNaN(d.getTime())) createdAt.gte = d
    }
    if (q.dateTo?.trim()) {
      const d = new Date(q.dateTo.trim())
      if (!Number.isNaN(d.getTime())) {
        d.setHours(23, 59, 59, 999)
        createdAt.lte = d
      }
    }
    if (Object.keys(createdAt).length > 0) {
      and.push({ createdAt })
    }

    const take = Math.min(Math.max(q.take ?? ADMIN_ORDERS_DEFAULT_TAKE, 1), ADMIN_ORDERS_MAX_TAKE)
    const skip = Math.max(q.skip ?? 0, 0)

    const rows = await prisma.order.findMany({
      where: { AND: and },
      orderBy: { createdAt: 'desc' },
      take,
      skip,
      select: {
        id: true,
        orderNo: true,
        customerName: true,
        customerEmail: true,
        total: true,
        currency: true,
        status: true,
        paymentProvider: true,
        adminNote: true,
        shippingCarrier: true,
        shippingTrackingNumber: true,
        shippingStatus: true,
        paidAt: true,
        paymentConfirmedAt: true,
        createdAt: true,
        downloadEmailSentAt: true,
        items: {
          orderBy: { id: 'asc' },
          select: {
            productName: true,
            licenseServerLastError: true,
            downloadUrl: true,
            product: { select: { licenseRequired: true, productType: true, slug: true, licenseAppCode: true } },
          },
        },
        _count: { select: { items: true } },
        paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } },
      },
    })

    return rows.map((o) => ({
      id: o.id,
      orderNo: o.orderNo,
      customerName: o.customerName,
      customerEmail: o.customerEmail,
      productSummary:
        o._count.items > 1
          ? `${o.items[0]?.productName ?? '—'} (+${o._count.items - 1})`
          : o.items[0]?.productName ?? '—',
      itemCount: o._count.items,
      total: Number(o.total),
      currency: o.currency,
      status: o.status,
      paymentProvider: o.paymentProvider,
      paymentMethod: o.paymentProvider,
      paymentStatus: resolveOrderPaymentRowStatus(o),
      paytrTransactionStatus: o.paymentTransactions[0]?.status ?? null,
      hasPaytrTransactionRecord: o.paymentTransactions.length > 0,
      adminNote: o.adminNote,
      shippingCarrier: o.shippingCarrier,
      shippingTrackingNumber: o.shippingTrackingNumber,
      shippingStatus: o.shippingStatus,
      paidAt: o.paidAt?.toISOString() ?? null,
      paymentConfirmedAt: o.paymentConfirmedAt?.toISOString() ?? null,
      createdAt: o.createdAt.toISOString(),
      deliveryEmailStatus: resolveDeliveryEmailStatus({
        downloadEmailSentAt: o.downloadEmailSentAt,
        adminNote: o.adminNote,
        items: o.items,
      }),
    }))
  },

  async confirmBankPayment(orderId: string, input: ConfirmBankPaymentInput) {
    const order = await prisma.order.findFirst({ where: { id: orderId.trim(), archivedAt: null } })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }
    if (order.paymentProvider !== PaymentProvider.BANK_TRANSFER) {
      const err = new Error('Bu işlem yalnızca Havale/EFT ile oluşturulan siparişler için geçerlidir') as Error & {
        status: number
      }
      err.status = 400
      throw err
    }
    if (order.status === 'PAID' || order.status === 'PROCESSING') {
      const fulfillmentBefore = order.bhFulfillmentStatus
      try {
        await fulfillPaidOrderDelivery(order.id, undefined)
      } catch (e) {
        console.error('[orders] fulfill after bank confirm (already paid) failed', {
          orderNo: order.orderNo,
          orderId: order.id,
          message: e instanceof Error ? e.message : String(e),
        })
      }
      await maybeSendBilirkisiSubscriptionActivatedMail({
        orderId: order.id,
        paymentProvider: order.paymentProvider,
        bhSaleRef: order.bhSaleRef,
        fulfillmentStatusBefore: fulfillmentBefore,
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        orderNo: order.orderNo,
      })
      return { orderNo: order.orderNo, alreadyPaid: true as const }
    }
    if (order.status !== 'PENDING') {
      const err = new Error('Bu sipariş durumunda ödeme onayı verilemez') as Error & { status: number }
      err.status = 400
      throw err
    }

    const bankNote = input.bankNote.trim()
    if (!bankNote) {
      const err = new Error('Banka açıklaması / dekont notu zorunludur') as Error & { status: number }
      err.status = 400
      throw err
    }
    const payDate = parseBankPaymentDateInput(input.paymentDate)
    if (!payDate) {
      const err = new Error('Geçerli bir ödeme tarihi girin') as Error & { status: number }
      err.status = 400
      throw err
    }

    const paymentConfirmedAt = new Date()
    const adminId = input.adminUserId.trim()
    if (!adminId) {
      const err = new Error('Admin oturumu bulunamadı') as Error & { status: number }
      err.status = 401
      throw err
    }

    const deliveryCtx = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: {
        items: {
          orderBy: { id: 'asc' },
          include: {
            product: {
              select: {
                productType: true,
                downloadUrl: true,
                downloadFiles: true,
                downloadMedia: { select: { url: true } },
              },
            },
          },
        },
      },
    })
    assertOrderDownloadLinesResolvableForCustomerMail(
      deliveryCtx.items as unknown as OrderItemForDeliveryCheck[],
    )

    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'PAID',
        paidAt: payDate,
        bankTransferPaymentDate: payDate,
        bankTransferAdminNote: bankNote,
        bankTransferReference: input.reference?.trim() || null,
        paymentConfirmedAt,
        paymentConfirmedById: adminId,
      },
    })

    console.warn(
      '[audit] bank-transfer-confirmed',
      JSON.stringify({
        orderId: order.id,
        orderNo: order.orderNo,
        adminUserId: adminId,
        paymentConfirmedAt: paymentConfirmedAt.toISOString(),
        bankTransferPaymentDate: payDate.toISOString(),
      }),
    )

    const mailLines = buildPaidDownloadMailLinesFromItems(
      deliveryCtx.items as unknown as OrderItemForDeliveryCheck[],
    )
    const hasWeb = mailLines.some((i) => i.downloadUrl.startsWith('saas:'))
    const hasDesktop = mailLines.some((i) => !i.downloadUrl.startsWith('saas:'))

    const msgLines: string[] = ['Ödemeniz onaylandı. Siparişiniz işleme alındı.']
    if (hasWeb) {
      msgLines.push('Web tabanlı program satırı varsa kullanım hesabınız ve giriş bilgileriniz ayrıca iletilecektir.')
    }
    if (hasDesktop) {
      msgLines.push('Masaüstü program satırı varsa indirme veya lisans bilgileriniz ayrıca iletilecektir.')
    }

    if (!order.bhSaleRef) {
      try {
        await mailService.sendBankTransferPaymentApproved({
          customerName: order.customerName,
          customerEmail: order.customerEmail,
          orderNo: order.orderNo,
          messageLines: msgLines,
        })
      } catch (e) {
        console.error('[orders] bank approval notice mail failed', e)
      }
    }

    try {
      await fulfillPaidOrderDelivery(order.id, undefined)
    } catch (e) {
      console.error('[orders] fulfill after bank confirm failed', {
        orderNo: order.orderNo,
        orderId: order.id,
        message: e instanceof Error ? e.message : String(e),
      })
    }

    await maybeSendBilirkisiSubscriptionActivatedMail({
      orderId: order.id,
      paymentProvider: order.paymentProvider,
      bhSaleRef: order.bhSaleRef,
      fulfillmentStatusBefore: order.bhFulfillmentStatus,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      orderNo: order.orderNo,
    })

    const failedCentral = await prisma.orderItem.findMany({
      where: { orderId: order.id, licenseServerLastError: { not: null } },
      select: {
        productName: true,
        licenseServerLastError: true,
        product: { select: { licenseAppCode: true } },
      },
    })
    for (const row of failedCentral) {
      console.error('[orders] bank confirm central license failed', {
        orderNo: order.orderNo,
        productName: row.productName,
        licenseAppCode: row.product?.licenseAppCode ?? null,
        error: row.licenseServerLastError,
      })
    }

    return { orderNo: order.orderNo, alreadyPaid: false as const }
  },

  async archive(orderId: string) {
    const id = orderId.trim()
    const order = await prisma.order.findFirst({ where: { id, archivedAt: null } })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }
    await prisma.order.update({ where: { id: order.id }, data: { archivedAt: new Date() } })
  },

  async update(
    orderId: string,
    input: {
      status?: string
      paymentTransactionStatus?: string
      adminNote?: string | null
      shippingCarrier?: string | null
      shippingTrackingNumber?: string | null
      shippingStatus?: string | null
    },
  ) {
    const id = orderId.trim()
    const order = await prisma.order.findFirst({
      where: { id, archivedAt: null },
      include: { paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 1 } },
    })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }

    const data: Prisma.OrderUpdateInput = {}

    if (input.adminNote !== undefined) {
      data.adminNote = input.adminNote === null || input.adminNote === '' ? null : input.adminNote.trim()
    }
    if (input.shippingCarrier !== undefined) {
      data.shippingCarrier =
        input.shippingCarrier === null || input.shippingCarrier === '' ? null : input.shippingCarrier.trim().slice(0, 200)
    }
    if (input.shippingTrackingNumber !== undefined) {
      data.shippingTrackingNumber =
        input.shippingTrackingNumber === null || input.shippingTrackingNumber === ''
          ? null
          : input.shippingTrackingNumber.trim().slice(0, 200)
    }
    if (input.shippingStatus !== undefined) {
      data.shippingStatus =
        input.shippingStatus === null || input.shippingStatus === '' ? null : input.shippingStatus.trim().slice(0, 120)
    }

    if (input.status?.trim()) {
      const st = input.status.trim().toUpperCase() as OrderStatus
      if (!['PENDING', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED'].includes(st)) {
        const err = new Error('Geçersiz sipariş durumu') as Error & { status: number }
        err.status = 400
        throw err
      }
      data.status = st
      if (
        st === OrderStatus.PAID &&
        order.paymentProvider === PaymentProvider.BANK_TRANSFER &&
        !order.paidAt
      ) {
        data.paidAt = new Date()
      }
    }

    const txStatusRaw = input.paymentTransactionStatus?.trim().toUpperCase()
    if (txStatusRaw) {
      if (order.paymentProvider !== PaymentProvider.PAYTR) {
        const err = new Error('Ödeme işlem durumu yalnızca kart (PayTR) siparişlerinde güncellenebilir') as Error & {
          status: number
        }
        err.status = 400
        throw err
      }
      if (!['PENDING', 'SUCCESS', 'FAILED'].includes(txStatusRaw)) {
        const err = new Error('Geçersiz ödeme işlem durumu') as Error & { status: number }
        err.status = 400
        throw err
      }
      const tx = order.paymentTransactions[0]
      if (!tx) {
        const err = new Error('Bu siparişte PayTR işlem kaydı yok') as Error & { status: number }
        err.status = 400
        throw err
      }
      const txStatus = txStatusRaw as PaymentTransactionStatus
      await prisma.paymentTransaction.update({
        where: { id: tx.id },
        data: { status: txStatus },
      })
      if (txStatus === PaymentTransactionStatus.SUCCESS) {
        data.status = OrderStatus.PAID
        data.paidAt = new Date()
      } else if (txStatus === PaymentTransactionStatus.FAILED) {
        data.status = OrderStatus.FAILED
        data.paidAt = null
      } else if (txStatus === PaymentTransactionStatus.PENDING) {
        data.status = OrderStatus.PENDING
        data.paidAt = null
      }
    }

    if (Object.keys(data).length > 0) {
      await prisma.order.update({ where: { id: order.id }, data })
    }

    try {
      await fulfillPaidOrderDelivery(order.id, undefined)
    } catch (e) {
      console.error('[orders] fulfill after admin update failed', e)
    }

    return { ok: true as const }
  },

  async patchOrderLicense(
    orderId: string,
    licenseId: string,
    input: { status?: 'ACTIVE' | 'DISABLED'; resetActivations?: boolean; maxDevices?: number },
  ) {
    const lic = await prisma.license.findFirst({ where: { id: licenseId, orderId } })
    if (!lic) {
      const err = new Error('Lisans bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }
    if (input.resetActivations) {
      await adminResetLicenseActivations(licenseId)
    }
    if (input.status === 'ACTIVE') {
      await adminSetLicenseStatus(licenseId, LicenseLifecycleStatus.ACTIVE)
    } else if (input.status === 'DISABLED') {
      await adminSetLicenseStatus(licenseId, LicenseLifecycleStatus.DISABLED)
    }
    if (typeof input.maxDevices === 'number' && Number.isFinite(input.maxDevices)) {
      await adminSetLicenseMaxDevices(licenseId, input.maxDevices)
    }
    const row = await prisma.license.findUnique({
      where: { id: licenseId },
      include: {
        activations: { orderBy: { firstActivatedAt: 'desc' } },
      },
    })
    return row
  },

  async getById(id: string) {
    const order = await prisma.order.findFirst({
      where: { id, archivedAt: null },
      include: {
        items: {
          orderBy: { id: 'asc' },
          include: {
            product: {
              select: {
                productType: true,
                licenseRequired: true,
                slug: true,
                licenseAppCode: true,
                downloadUrl: true,
                downloadFiles: true,
                downloadMedia: { select: { url: true } },
              },
            },
          },
        },
        paymentTransactions: { orderBy: { createdAt: 'desc' } },
        legalSnapshots: { orderBy: { documentType: 'asc' } },
        legalArchiveFiles: { orderBy: [{ generatedAt: 'asc' }, { fileName: 'asc' }] },
        customer: { select: { id: true, name: true, email: true, phone: true } },
        licenses: {
          orderBy: [{ orderItemId: 'asc' }, { unitIndex: 'asc' }],
          include: {
            activations: { orderBy: { firstActivatedAt: 'desc' } },
          },
        },
      },
    })
    if (!order) return null

    const checkoutAddresses = order.customerId
      ? await prisma.customerAddress.findMany({
          where: { customerId: order.customerId },
          select: { city: true, district: true, addressLine: true, createdAt: true },
        })
      : []
    const invoiceAddress = resolveOrderInvoiceAddress(
      {
        billingCity: order.billingCity?.trim() || null,
        billingDistrict: order.billingDistrict?.trim() || null,
        billingAddress: order.billingAddress?.trim() || null,
      },
      invoiceAddressFromCheckoutBook(order.createdAt, checkoutAddresses),
    )

    const deliveryItems = order.items as unknown as OrderItemForDeliveryCheck[]
    const mailLines = buildPaidDownloadMailLinesFromItems(deliveryItems)
    const deliveryCheckOk = checkOrderDownloadLinesForPaidMail(deliveryItems)
    const paidLike = order.status === 'PAID' || order.status === 'PROCESSING'
    const digitalDeliveryErrors = collectDigitalDeliveryErrors(order.items)
    const hasDigitalDeliveryItems = order.items.some((i) => isDigitalDeliveryOrderItem(i))
    const deliveryEmailStatus = resolveDeliveryEmailStatus({
      downloadEmailSentAt: order.downloadEmailSentAt,
      adminNote: order.adminNote,
      items: order.items,
    })
    const saasDeliveryStatus: SaasDeliveryStatusView | null = await resolveSaasDeliveryStatusView({
      status: order.status,
      downloadEmailSentAt: order.downloadEmailSentAt,
      adminNote: order.adminNote,
      orderNo: order.orderNo,
      items: order.items.map((i) => ({
        id: i.id,
        downloadUrl: i.downloadUrl,
        licenseServerLastError: i.licenseServerLastError,
        saasMembershipId: i.saasMembershipId,
      })),
    })
    const canRetryDigitalDelivery =
      paidLike &&
      hasDigitalDeliveryItems &&
      (digitalDeliveryErrors.length > 0 ||
        !order.downloadEmailSentAt ||
        hasMkSaasPendingMailSent(order.adminNote))
    let digitalDeliveryEmailAlert: string | null = null
    if (paidLike && digitalDeliveryErrors.length > 0) {
      const first = digitalDeliveryErrors[0]!
      digitalDeliveryEmailAlert = formatDigitalDeliveryLicenseError(first.product, first.error)
    } else if (paidLike && !order.downloadEmailSentAt && (mailLines.length > 0 || !deliveryCheckOk)) {
      if (!deliveryCheckOk) {
        digitalDeliveryEmailAlert =
          'Ödeme alındı ancak ürün teslimat bağlantısı eksik veya kullanılamıyor; müşteri indirme e-postası gönderilmedi. Ürün ayarlarından indirme bağlantısını düzeltin.'
      } else {
        digitalDeliveryEmailAlert =
          'Ödeme alındı ancak müşteri indirme e-postası henüz gönderilemedi. E-posta sunucusu kayıtlarına bakın.'
      }
    }

    let paymentConfirmedByEmail: string | null = null
    if (order.paymentConfirmedById) {
      const u = await prisma.user.findUnique({
        where: { id: order.paymentConfirmedById },
        select: { email: true },
      })
      paymentConfirmedByEmail = u?.email ?? null
    }

    const paymentStatusLabel =
      order.paymentProvider === PaymentProvider.BANK_TRANSFER
        ? order.status === 'PENDING'
          ? 'Ödeme Bekliyor'
          : 'Ödendi'
        : order.status === 'PAID'
          ? 'Ödendi'
          : order.paymentTransactions[0]?.status === 'SUCCESS'
            ? 'Ödendi'
            : order.paymentTransactions[0]?.status === 'PENDING'
              ? 'Ödeme Bekliyor'
              : order.paymentTransactions[0]?.status === 'FAILED'
                ? 'Başarısız'
                : order.paymentTransactions[0]?.status ?? '—'

    const orderStatusLabel =
      order.status === 'PENDING'
        ? 'Beklemede'
        : order.status === 'PROCESSING'
          ? 'İşleme alındı'
          : order.status === 'PAID'
            ? 'Ödendi'
            : order.status === 'FAILED'
              ? 'Başarısız'
              : order.status === 'CANCELLED'
                ? 'İptal'
                : order.status

    return {
      id: order.id,
      orderNo: order.orderNo,
      status: order.status,
      orderStatusLabel,
      paymentProvider: order.paymentProvider,
      /** İstemci uyumu: paymentMethod ile aynı kaynak (Prisma paymentProvider) */
      paymentMethod: order.paymentProvider,
      /** Liste satırı ile aynı mantık — WAITING_BANK_TRANSFER / PENDING / SUCCESS */
      paymentStatus: resolveOrderPaymentRowStatus(order),
      paymentStatusLabel,
      bankTransferPaymentDate: order.bankTransferPaymentDate?.toISOString() ?? null,
      bankTransferAdminNote: order.bankTransferAdminNote,
      bankTransferReference: order.bankTransferReference,
      paymentConfirmedAt: order.paymentConfirmedAt?.toISOString() ?? null,
      paymentConfirmedById: order.paymentConfirmedById,
      paymentConfirmedByEmail,
      subtotal: Number(order.subtotal),
      total: Number(order.total),
      couponCodeSnapshot: order.couponCodeSnapshot,
      couponCampaignSlugSnapshot: order.couponCampaignSlugSnapshot,
      couponCampaignNameSnapshot: order.couponCampaignNameSnapshot,
      couponDiscountTypeSnapshot: order.couponDiscountTypeSnapshot,
      couponDiscountValueSnapshot:
        order.couponDiscountValueSnapshot != null ? Number(order.couponDiscountValueSnapshot) : null,
      couponDiscountAmount: order.couponDiscountAmount != null ? Number(order.couponDiscountAmount) : null,
      currency: order.currency,
      paidAt: order.paidAt?.toISOString() ?? null,
      downloadEmailSentAt: order.downloadEmailSentAt?.toISOString() ?? null,
      deliveryEmailResentAt: order.deliveryEmailResentAt?.toISOString() ?? null,
      deliveryEmailResendCount: order.deliveryEmailResendCount ?? 0,
      deliveryEmailStatus,
      deliveryEmailStatusLabel: deliveryEmailStatusLabel(deliveryEmailStatus),
      saasDeliveryStatus,
      canRetryDigitalDelivery,
      digitalDeliveryEmailAlert,
      preInfoAcceptedAt: order.preInfoAcceptedAt?.toISOString() ?? null,
      distanceSalesAcceptedAt: order.distanceSalesAcceptedAt?.toISOString() ?? null,
      kvkkReadAt: order.kvkkReadAt?.toISOString() ?? null,
      softwareLicenseAcceptedAt: order.softwareLicenseAcceptedAt?.toISOString() ?? null,
      saasSubscriptionAcceptedAt: order.saasSubscriptionAcceptedAt?.toISOString() ?? null,
      digitalProductWaiverAcceptedAt: order.digitalProductWaiverAcceptedAt?.toISOString() ?? null,
      digitalServiceWaiverAcceptedAt: order.digitalServiceWaiverAcceptedAt?.toISOString() ?? null,
      legalCartProductTypes: order.legalCartProductTypes,
      marketingConsentAt: order.marketingConsentAt?.toISOString() ?? null,
      explicitConsentAt: order.explicitConsentAt?.toISOString() ?? null,
      acceptedIp: order.acceptedIp,
      acceptedUserAgent: order.acceptedUserAgent,
      /** KoopPlus SaaS entegrasyonu: Gönderildi / Hata / Bekliyor (koopplus ürünü yoksa null) */
      koopplusSyncStatus: deriveKoopPlusSyncStatus(order.items),
      hasKoopplusLicenseKey: Boolean(order.koopplusLicenseKey?.trim()),
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      adminNote: order.adminNote,
      mkSaasPurchaseContext: order.mkSaasPurchaseContext,
      mkSaasPurchaseMusteriNo: order.mkSaasPurchaseMusteriNo,
      mkSaasPurchaseBuroAdi: order.mkSaasPurchaseBuroAdi,
      mkSaasPurchasePreviousEndDate: order.mkSaasPurchasePreviousEndDate?.toISOString() ?? null,
      mkSaasPurchaseNewEndDate: order.mkSaasPurchaseNewEndDate?.toISOString() ?? null,
      shippingCarrier: order.shippingCarrier,
      shippingTrackingNumber: order.shippingTrackingNumber,
      shippingStatus: order.shippingStatus,
      paytrTransactionStatus: order.paymentTransactions[0]?.status ?? null,
      customerId: order.customerId,
      registeredCustomer: order.customer
        ? {
            id: order.customer.id,
            name: order.customer.name,
            email: order.customer.email,
            phone: order.customer.phone,
          }
        : null,
      customer: {
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        customerPhone: order.customerPhone,
        billingType: order.billingType,
        taxOffice: order.taxOffice,
        taxNumber: order.taxNumber,
        companyName: order.companyName,
        billingCity: invoiceAddress.billingCity,
        billingDistrict: invoiceAddress.billingDistrict,
        billingAddress: invoiceAddress.billingAddress,
      },
      licenses: order.licenses.map((lic) => {
        const activeActs = lic.activations.filter((a) => a.status === 'ACTIVE')
        let lastValidated: Date | null = null
        for (const a of activeActs) {
          if (!a.lastValidatedAt) continue
          if (!lastValidated || a.lastValidatedAt.getTime() > lastValidated.getTime()) {
            lastValidated = a.lastValidatedAt
          }
        }
        return {
          id: lic.id,
          licenseKey: lic.licenseKey,
          status: lic.status,
          productName: lic.productName,
          customerEmail: lic.customerEmail,
          maxDevices: lic.maxDevices,
          activatedDevicesCount: activeActs.length,
          lastValidatedAt: lastValidated?.toISOString() ?? null,
          expiresAt: lic.expiresAt?.toISOString() ?? null,
          activations: lic.activations.map((a) => ({
            id: a.id,
            deviceHashShort:
              a.deviceHash.length > 10 ? `${a.deviceHash.slice(0, 6)}…${a.deviceHash.slice(-4)}` : '—',
            deviceName: a.deviceName,
            platform: a.platform,
            appVersion: a.appVersion,
            firstActivatedAt: a.firstActivatedAt.toISOString(),
            lastValidatedAt: a.lastValidatedAt?.toISOString() ?? null,
            status: a.status,
          })),
        }
      }),
      items: order.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        productName: i.productName,
        productSlug: i.productSlug,
        unitPrice: Number(i.unitPrice),
        quantity: i.quantity,
        total: Number(i.total),
        downloadUrl: i.downloadUrl,
        licenseRequired: i.product?.licenseRequired === true,
        licenseServerUnitsNotified: i.licenseServerUnitsNotified ?? 0,
        licenseServerLastError: i.licenseServerLastError,
      })),
      paymentTransactions: order.paymentTransactions.map((t) => ({
        id: t.id,
        merchantOid: t.merchantOid,
        status: t.status,
        amount: Number(t.amount),
        currency: t.currency,
        providerRawPayload: t.providerRawPayload,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      })),
      legalSnapshots: order.legalSnapshots.map((s) => ({
        id: s.id,
        documentType: s.documentType,
        title: s.title,
        content: s.content,
        version: s.version,
        acceptedAt: s.acceptedAt.toISOString(),
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
      })),
      legalArchiveFiles: order.legalArchiveFiles.map((f) => ({
        id: f.id,
        packageNo: f.packageNo,
        documentType: f.documentType,
        fileCategory: f.fileCategory,
        title: f.title,
        fileName: f.fileName,
        mimeType: f.mimeType,
        size: f.size,
        sha256: f.sha256,
        acceptanceCode: f.acceptanceCode,
        version: f.version,
        generatedAt: f.generatedAt.toISOString(),
      })),
    }
  },

  async retryDelivery(orderId: string) {
    const id = orderId.trim()
    const order = await prisma.order.findFirst({ where: { id, archivedAt: null } })
    if (!order) {
      const err = new Error('Sipariş bulunamadı') as Error & { status: number }
      err.status = 404
      throw err
    }
    if (order.status !== 'PAID' && order.status !== 'PROCESSING') {
      const err = new Error('Lisans teslimatı yalnızca ödenmiş siparişlerde yeniden denenebilir') as Error & {
        status: number
      }
      err.status = 400
      throw err
    }
    await fulfillPaidOrderDelivery(order.id)
    return { ok: true as const }
  },
}

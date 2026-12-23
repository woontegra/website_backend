import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { prisma } from '../lib/prisma'
import { escapeMailHtml } from '../lib/mailHtmlLayout'
import { pickPublicSiteOrigin } from '../lib/mailDeliveryUrl'
import { mailService } from './mail.service'
import { bhUpstreamFetch } from './bhWebapi.client'
import { getBhAdminAuthorization } from './bhAdminAuth.service'
import { settingsService } from './settings.service'
import { designToText, mapDesignText, renderDesignDocument, sanitizeDesign, type EmailDesign } from './emailDesign'

/**
 * Panelden e-posta kampanyası: alıcı listesi, ticari ileti izni, gönderim kuyruğu ve abonelikten çıkış.
 * Yeni tablolara Prisma istemcisi yerine doğrudan SQL ile erişilir.
 */

export type CampaignKind = 'marketing' | 'info' | 'survey'

export type Contact = {
  email: string
  name: string
  sources: string[]
  isCustomer: boolean
  isBuyer: boolean
  demoProducts: string[]
  consent: 'granted' | 'none' | 'revoked'
  firstSeenAt: string | null
}

export const AUDIENCES: Record<string, { label: string; match: (c: Contact) => boolean }> = {
  all: { label: 'Herkes', match: () => true },
  consented: { label: 'Kampanya izni verenler', match: (c) => c.consent === 'granted' },
  customers: { label: 'Siteye üye olanlar', match: (c) => c.isCustomer },
  buyers: { label: 'Satın alan müşteriler', match: (c) => c.isBuyer },
  demo_all: { label: 'Demo talep eden herkes', match: (c) => c.demoProducts.length > 0 },
  demo_not_bought: {
    label: 'Demo yapıp satın almayanlar',
    match: (c) => c.demoProducts.length > 0 && !c.isBuyer,
  },
  demo_bh: { label: 'Bilirkişi Hesap demosu yapanlar', match: (c) => c.demoProducts.includes('Bilirkişi Hesap') },
  demo_mk: { label: 'Müvekkil Kasa demosu yapanlar', match: (c) => c.demoProducts.includes('Müvekkil Kasa') },
  demo_koopplus: { label: 'KoopPlus demosu yapanlar', match: (c) => c.demoProducts.includes('KoopPlus') },
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normEmail(v: unknown): string {
  return String(v ?? '').trim().toLowerCase()
}

/* ---------------------------------------------------------------- izinler */

export async function grantMarketingConsent(input: { email: string; source: string; consentText: string; ip: string }) {
  const email = normEmail(input.email)
  if (!EMAIL_RE.test(email)) return
  await prisma.$executeRaw`
    INSERT INTO "MarketingConsent" ("email", "status", "source", "consentText", "ip", "grantedAt", "revokedAt", "updatedAt")
    VALUES (${email}, 'granted', ${input.source.slice(0, 60)}, ${input.consentText.slice(0, 1000)}, ${input.ip.slice(0, 60)}, NOW(), NULL, NOW())
    ON CONFLICT ("email") DO UPDATE
      SET "status" = 'granted', "source" = EXCLUDED."source", "consentText" = EXCLUDED."consentText",
          "ip" = EXCLUDED."ip", "grantedAt" = NOW(), "revokedAt" = NULL, "updatedAt" = NOW()
  `
}

export async function revokeMarketingConsent(email: string) {
  const e = normEmail(email)
  if (!EMAIL_RE.test(e)) return
  await prisma.$executeRaw`
    INSERT INTO "MarketingConsent" ("email", "status", "source", "revokedAt", "updatedAt")
    VALUES (${e}, 'revoked', 'abonelikten-cik', NOW(), NOW())
    ON CONFLICT ("email") DO UPDATE SET "status" = 'revoked', "revokedAt" = NOW(), "updatedAt" = NOW()
  `
}

function unsubscribeSecret(): string {
  return process.env.JWT_SECRET || process.env.SESSION_SECRET || 'woontegra-unsubscribe'
}

export function unsubscribeToken(email: string): string {
  return createHmac('sha256', unsubscribeSecret()).update(normEmail(email)).digest('hex').slice(0, 32)
}

export function unsubscribeUrl(email: string): string {
  const origin = pickPublicSiteOrigin() || 'https://woontegra.com'
  const e = Buffer.from(normEmail(email)).toString('base64url')
  return `${origin}/abonelikten-cik?e=${e}&t=${unsubscribeToken(email)}`
}

export function verifyUnsubscribe(encodedEmail: string, token: string): string | null {
  try {
    const email = Buffer.from(encodedEmail, 'base64url').toString('utf8')
    return unsubscribeToken(email) === token ? normEmail(email) : null
  } catch {
    return null
  }
}

/* ------------------------------------------------------------- alıcı listesi */

async function fetchBhDemoContacts(): Promise<{ email: string; name: string; phone: string; createdAt: string | null }[]> {
  const auth = await getBhAdminAuthorization()
  if (!auth.ok) return []
  const out: { email: string; name: string; phone: string; createdAt: string | null }[] = []
  for (let page = 1; page <= 20; page += 1) {
    const r = await bhUpstreamFetch('GET', `/api/admin/demo-requests?page=${page}&limit=100`, undefined, {
      authorization: auth.authorization,
      timeoutMs: 30_000,
    })
    if (!r.ok) break
    const body = r.data as { data?: { items?: unknown[] } | unknown[] } | undefined
    const items = (Array.isArray(body?.data) ? body?.data : (body?.data as { items?: unknown[] })?.items) ?? []
    for (const raw of items as Record<string, unknown>[]) {
      const email = normEmail(raw.email)
      if (!EMAIL_RE.test(email)) continue
      out.push({
        email,
        name: String(raw.fullName ?? raw.name ?? raw.adSoyad ?? '').trim(),
        phone: String(raw.phone ?? raw.telefon ?? '').trim(),
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      })
    }
    if (items.length < 100) break
  }
  return out
}

/* ------------------------------------------------------- ileti onayları listesi */

export type ConsentRecord = {
  email: string
  name: string
  phone: string
  status: string
  source: string
  consentText: string
  ip: string
  grantedAt: string | null
  revokedAt: string | null
}

const CONSENT_SOURCE_LABEL: Record<string, string> = {
  demo_bh: 'Bilirkişi Hesap demo',
  demo_koopplus: 'KoopPlus demo',
  demo_mk: 'Müvekkil Kasası demo',
  register: 'Site üyeliği',
  'abonelikten-cik': 'Abonelikten çıkış',
}

/** Ticari ileti onayı kayıtları (onay veren ve geri alan herkes), ad ve telefonla birlikte. */
export async function listConsentRecords(): Promise<ConsentRecord[]> {
  const rows = await prisma.$queryRaw<
    {
      email: string
      status: string
      source: string | null
      consentText: string | null
      ip: string | null
      grantedAt: Date | null
      revokedAt: Date | null
    }[]
  >`SELECT "email", "status", "source", "consentText", "ip", "grantedAt", "revokedAt" FROM "MarketingConsent"`
  if (rows.length === 0) return []

  const info = new Map<string, { name: string; phone: string }>()
  const put = (email: unknown, name: unknown, phone: unknown) => {
    const e = normEmail(email)
    if (!e) return
    const cur = info.get(e) ?? { name: '', phone: '' }
    if (!cur.name && name) cur.name = String(name).trim()
    if (!cur.phone && phone) cur.phone = String(phone).trim()
    info.set(e, cur)
  }

  const [customers, demos, orders, bhDemos] = await Promise.all([
    prisma.customer.findMany({ select: { name: true, email: true, phone: true } }),
    prisma.$queryRaw<{ fullName: string; email: string; phone: string | null }[]>`
      SELECT "fullName", "email", "phone" FROM "DemoRequest"
    `.catch(() => [] as { fullName: string; email: string; phone: string | null }[]),
    prisma.order.findMany({ select: { customerEmail: true, customerName: true, customerPhone: true } }),
    fetchBhDemoContacts().catch(() => []),
  ])
  for (const d of bhDemos) put(d.email, d.name, d.phone)
  for (const d of demos) put(d.email, d.fullName, d.phone)
  for (const c of customers) put(c.email, c.name, c.phone)
  for (const o of orders) put(o.customerEmail, o.customerName, o.customerPhone)

  return rows
    .map((r) => {
      const x = info.get(normEmail(r.email))
      const src = r.source ?? ''
      return {
        email: r.email,
        name: x?.name ?? '',
        phone: x?.phone ?? '',
        status: r.status,
        source: CONSENT_SOURCE_LABEL[src] ?? src,
        consentText: r.consentText ?? '',
        ip: r.ip ?? '',
        grantedAt: r.grantedAt ? r.grantedAt.toISOString() : null,
        revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      }
    })
    .sort((a, b) => (b.grantedAt ?? '').localeCompare(a.grantedAt ?? ''))
}

export async function listContacts(): Promise<Contact[]> {
  const map = new Map<string, Contact>()
  const touch = (email: string, name: string, source: string, at: Date | string | null) => {
    const e = normEmail(email)
    if (!EMAIL_RE.test(e)) return null
    const iso = at ? new Date(at).toISOString() : null
    let c = map.get(e)
    if (!c) {
      c = { email: e, name: name.trim(), sources: [], isCustomer: false, isBuyer: false, demoProducts: [], consent: 'none', firstSeenAt: iso }
      map.set(e, c)
    }
    if (!c.name && name.trim()) c.name = name.trim()
    if (!c.sources.includes(source)) c.sources.push(source)
    if (iso && (!c.firstSeenAt || iso < c.firstSeenAt)) c.firstSeenAt = iso
    return c
  }

  const [customers, paidOrders, consentOrders, mkDemos, otherDemos, consents, bhDemos] = await Promise.all([
    prisma.customer.findMany({ select: { name: true, email: true, createdAt: true } }),
    prisma.order.findMany({
      where: { status: { in: ['PAID', 'PROCESSING'] }, archivedAt: null },
      select: { customerEmail: true, customerName: true, createdAt: true },
    }),
    prisma.order.findMany({
      where: { marketingConsentAt: { not: null } },
      select: { customerEmail: true, marketingConsentAt: true },
    }),
    prisma.customerSaasMembership.findMany({
      where: { firstOrderId: { startsWith: 'DEMO:' } },
      select: { ownerEmail: true, createdAt: true, customer: { select: { name: true, email: true } } },
    }),
    prisma.$queryRaw<{ product: string; fullName: string; email: string; createdAt: Date }[]>`
      SELECT "product", "fullName", "email", "createdAt" FROM "DemoRequest"
    `.catch(() => [] as { product: string; fullName: string; email: string; createdAt: Date }[]),
    prisma.$queryRaw<{ email: string; status: string }[]>`SELECT "email", "status" FROM "MarketingConsent"`,
    fetchBhDemoContacts().catch(() => []),
  ])

  for (const c of customers) {
    const x = touch(c.email, c.name, 'Üye', c.createdAt)
    if (x) x.isCustomer = true
  }
  for (const o of paidOrders) {
    const x = touch(o.customerEmail, o.customerName ?? '', 'Müşteri', o.createdAt)
    if (x) x.isBuyer = true
  }
  const addDemo = (email: string, name: string, product: string, at: Date | string | null) => {
    const x = touch(email, name, `${product} demosu`, at)
    if (x && !x.demoProducts.includes(product)) x.demoProducts.push(product)
  }
  for (const d of bhDemos) addDemo(d.email, d.name, 'Bilirkişi Hesap', d.createdAt)
  for (const d of mkDemos) addDemo(d.customer?.email || d.ownerEmail, d.customer?.name ?? '', 'Müvekkil Kasa', d.createdAt)
  for (const d of otherDemos) addDemo(d.email, d.fullName, d.product === 'koopplus' ? 'KoopPlus' : d.product, d.createdAt)

  for (const o of consentOrders) {
    const x = map.get(normEmail(o.customerEmail))
    if (x && x.consent === 'none') x.consent = 'granted'
  }
  for (const c of consents) {
    const x = map.get(normEmail(c.email))
    if (x) x.consent = c.status === 'revoked' ? 'revoked' : 'granted'
  }

  return [...map.values()].sort((a, b) => (b.firstSeenAt ?? '').localeCompare(a.firstSeenAt ?? ''))
}

/* ----------------------------------------------------------------- şablon */

function inlineMd(text: string): string {
  return escapeMailHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" style="color:#15803d;text-decoration:underline;">$1</a>',
    )
    .replace(/\n/g, '<br/>')
}

const FONT = 'Arial,Helvetica,sans-serif'
const GREEN = '#16a34a'

function bodyToHtml(body: string): string {
  return body
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const lines = p.split('\n')
      if (lines.every((l) => /^-\s+/.test(l))) {
        const rows = lines
          .map(
            (l) =>
              `<tr><td valign="top" style="padding:5px 10px 5px 0;font-family:${FONT};font-size:15px;font-weight:700;color:${GREEN};">&#10003;</td><td style="padding:5px 0;font-family:${FONT};font-size:15px;line-height:1.6;color:#1e293b;">${inlineMd(l.replace(/^-\s+/, ''))}</td></tr>`,
          )
          .join('')
        return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 16px;background:#f8fafc;border:1px solid #eef1f4;border-radius:8px;"><tr><td style="padding:12px 20px;"><table role="presentation" cellspacing="0" cellpadding="0">${rows}</table></td></tr></table>`
      }
      return `<p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.65;color:#1e293b;">${inlineMd(p)}</p>`
    })
    .join('')
}

/** {{ad}}, {{adsoyad}}, {{kurum}} alanlarını doldurur. Bilgi yoksa alan önündeki boşlukla birlikte kaldırılır ("Merhaba {{ad}}," → "Merhaba,"). */
/** Tamamı büyük harfle yazılmış kişi adını "Levent Deniz" biçimine çevirir (Excel listelerinde sık görülür). */
function niceName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ')
  if (!n || n !== n.toLocaleUpperCase('tr') || !/[A-ZÇĞİÖŞÜ]/.test(n)) return n
  return n
    .toLocaleLowerCase('tr')
    .split(' ')
    .map((w) => (w ? w.charAt(0).toLocaleUpperCase('tr') + w.slice(1) : w))
    .join(' ')
}

function fillName(text: string, rawName: string, organization = '', fields: Record<string, string> = {}): string {
  const name = niceName(rawName)
  const first = name.split(/\s+/)[0] || ''
  const put = (src: string, key: string, value: string) =>
    value ? src.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi'), value) : src.replace(new RegExp(`[ \\t]*\\{\\{\\s*${key}\\s*\\}\\}`, 'gi'), '')
  const base = put(put(put(text, 'adsoyad', name.trim()), 'ad', first), 'kurum', organization.trim())
  // Alıcıya özel alanlar: {{gecici_sifre}} gibi.
  return base.replace(/\{\{\s*([a-z0-9_]{1,40})\s*\}\}/gi, (whole, key: string) => fields[key.toLowerCase()] ?? whole)
}

/** Alıcıya özel alanları temizler: anahtar küçük harf/rakam/alt çizgi, en fazla 20 alan. */
export function sanitizeFields(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 20)) {
    const key = k.trim().toLowerCase()
    if (!/^[a-z0-9_]{1,40}$/.test(key)) continue
    out[key] = String(v ?? '').slice(0, 500)
  }
  return Object.keys(out).length ? out : null
}

function parseFields(json: string | null | undefined): Record<string, string> {
  if (!json) return {}
  try {
    return sanitizeFields(JSON.parse(json)) ?? {}
  } catch {
    return {}
  }
}

async function couponBlock(code: string | null): Promise<string> {
  if (!code?.trim()) return ''
  const coupon = await prisma.coupon.findFirst({ where: { code: code.trim(), archivedAt: null } })
  const parts: string[] = []
  if (coupon) {
    parts.push(
      coupon.discountType === 'percent'
        ? `%${Number(coupon.discountValue)} indirim`
        : `${Number(coupon.discountValue).toLocaleString('tr-TR')} ₺ indirim`,
    )
    if (coupon.endsAt) parts.push(`son gün ${coupon.endsAt.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', timeZone: 'Europe/Istanbul' })}`)
  }
  const sub = parts.length ? parts.join(' · ') : 'Ödeme sayfasında kupon alanına yazın'
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 20px;border:2px dashed ${GREEN};border-radius:8px;background:#f0fdf4;">
    <tr><td align="center" style="padding:18px;font-family:${FONT};">
      <div style="font-size:12px;letter-spacing:1px;color:#166534;">İNDİRİM KODUNUZ</div>
      <div style="margin-top:4px;font-size:28px;font-weight:700;letter-spacing:3px;color:#14532d;">${escapeMailHtml(code.trim())}</div>
      <div style="margin-top:4px;font-size:13px;color:#166534;">${escapeMailHtml(sub)}</div>
    </td></tr></table>`
}

function ctaBlock(label: string | null, url: string | null): string {
  if (!label?.trim() || !url?.trim() || !/^https?:\/\//i.test(url.trim())) return ''
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 20px;"><tr><td align="center">
    <table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="border-radius:6px;background:${GREEN};">
      <a href="${escapeMailHtml(url.trim())}" style="display:inline-block;padding:14px 34px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeMailHtml(label.trim())}</a>
    </td></tr></table>
  </td></tr></table>`
}

const KIND_TAG: Record<CampaignKind, { text: string; color: string } | null> = {
  marketing: null,
  info: { text: 'BİLGİLENDİRME', color: '#1f3b63' },
  survey: { text: 'KISA ANKET', color: GREEN },
}

function campaignDocument(input: {
  kind: CampaignKind
  subject: string
  bodyHtml: string
  logoUrl: string | null
  footerHtml: string
}): string {
  const logo = input.logoUrl
    ? `<img src="${escapeMailHtml(input.logoUrl)}" alt="Woontegra" width="150" style="display:block;max-width:150px;height:auto;border:0;outline:none;" />`
    : `<span style="font-family:${FONT};font-size:30px;font-weight:700;letter-spacing:-0.5px;"><span style="color:${GREEN};">woon</span><span style="color:#1f3b63;">tegra</span></span>`
  const tag = KIND_TAG[input.kind]
  const tagHtml = tag
    ? `<div style="margin:0 0 8px;font-family:${FONT};font-size:12px;letter-spacing:1.5px;font-weight:700;color:${tag.color};">${tag.text}</div>`
    : ''
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeMailHtml(input.subject)}</title></head>
<body style="margin:0;padding:0;background:#eef1f4;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef1f4;"><tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #dfe4ea;border-radius:10px;overflow:hidden;">
    <tr><td style="height:5px;line-height:5px;font-size:0;background:${GREEN};">&nbsp;</td></tr>
    <tr><td style="padding:26px 40px 20px;border-bottom:1px solid #eef1f4;">${logo}</td></tr>
    <tr><td style="padding:32px 40px 12px;">
      ${tagHtml}<h1 style="margin:0 0 18px;font-family:${FONT};font-size:23px;line-height:1.3;color:#0f172a;">${escapeMailHtml(input.subject)}</h1>
      ${input.bodyHtml}
    </td></tr>
    <tr><td style="padding:20px 40px;background:#f8fafc;border-top:1px solid #eef1f4;">${input.footerHtml}</td></tr>
  </table>
</td></tr></table>
</body></html>`
}

export async function renderCampaignMail(input: {
  kind: CampaignKind
  subject: string
  body: string
  couponCode: string | null
  ctaLabel: string | null
  ctaUrl: string | null
  name: string
  email: string
  organization?: string | null
  /** Alıcıya özel alanlar ({{gecici_sifre}} gibi). */
  fields?: Record<string, string>
  documents?: CampaignDocument[]
  /** Bloklarla tasarlanmış e-posta; varsa düz metin yerine kullanılır. */
  design?: EmailDesign | null
  /** Kişiye özel takip anahtarı; yoksa (önizleme / test) bağlantılar takipsiz kalır. */
  token?: string | null
}) {
  const subject = fillName(input.subject, input.name, input.organization ?? '', input.fields)
  const body = fillName(input.body, input.name, input.organization ?? '', input.fields)
  const pub = await settingsService.getPublic()
  const logoUrl = await mailService.getMailLogoUrl()
  const unsub = unsubscribeUrl(input.email)
  const address = String(pub.contactAddress || '').trim()
  const docs = input.documents ?? []
  const bodyHtml =
    bodyToHtml(body) +
    (await couponBlock(input.couponCode)) +
    ctaBlock(input.ctaLabel, input.ctaUrl) +
    documentsBlock(docs, input.token ?? null)
  const footerHtml = `<p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.6;color:#64748b;">
      Woontegra Teknoloji Yazılım ve Dijital Hizmetler Ltd. Şti.${address ? ` · ${escapeMailHtml(address)}` : ''}<br/>
      Sorularınız için <a href="mailto:${CAMPAIGN_FROM_EMAIL}" style="color:#15803d;text-decoration:none;">${CAMPAIGN_FROM_EMAIL}</a> · Bu e-postaları almak istemiyorsanız <a href="${escapeMailHtml(unsub)}" style="color:#15803d;">abonelikten çıkın</a>.
    </p>`
  const design = input.design ? mapDesignText(input.design, (x) => fillName(x, input.name, input.organization ?? '', input.fields)) : null
  const rawHtml = design
    ? renderDesignDocument({
        design,
        subject,
        logoUrl,
        footerHtml,
        extraHtml: (await couponBlock(input.couponCode)) + documentsBlock(docs, input.token ?? null),
        absoluteUrl,
      })
    : campaignDocument({ kind: input.kind, subject, bodyHtml, logoUrl, footerHtml })
  const html = input.token ? applyTracking(rawHtml, input.token, unsub) : rawHtml
  const docText = docs.map((d) => `${d.label}: ${absoluteUrl(d.url)}`).join('\n')
  const text = `${design ? designToText(design, absoluteUrl) : body}\n\n${input.couponCode ? `Kupon kodu: ${input.couponCode}\n\n` : ''}${
    input.ctaUrl ? `${input.ctaLabel || 'Bağlantı'}: ${input.ctaUrl}\n\n` : ''
  }${docText ? `${docText}\n\n` : ''}Abonelikten çıkmak için: ${unsub}`
  return {
    subject,
    html,
    text,
    headers: { 'List-Unsubscribe': `<${unsub}>, <mailto:info@woontegra.com?subject=abonelikten-cik>` },
  }
}

/* -------------------------------------------------------------- kampanyalar */

export type CampaignInput = {
  kind: CampaignKind
  subject: string
  body: string
  couponCode?: string | null
  ctaLabel?: string | null
  ctaUrl?: string | null
  audience: string
  onlyConsented: boolean
  documents?: CampaignDocument[]
  design?: EmailDesign | null
}

export function selectRecipients(contacts: Contact[], audience: string, onlyConsented: boolean) {
  const def = AUDIENCES[audience] ?? AUDIENCES.all
  return contacts.filter((c) => c.consent !== 'revoked' && def.match(c) && (!onlyConsented || c.consent === 'granted'))
}

export async function createCampaign(input: CampaignInput) {
  const recipients: { email: string; name: string; organization?: string | null; fields?: string | null }[] = input.audience.startsWith('list:')
    ? await listRecipients(input.audience.slice(5), input.onlyConsented)
    : selectRecipients(await listContacts(), input.audience, input.onlyConsented)
  if (!recipients.length) {
    const err = new Error('Seçilen grupta e-posta gönderilebilecek kimse yok.') as Error & { status: number }
    err.status = 400
    throw err
  }
  const id = randomUUID()
  await prisma.$executeRaw`
    INSERT INTO "EmailCampaign" ("id", "kind", "subject", "body", "couponCode", "ctaLabel", "ctaUrl", "audience", "onlyConsented", "status", "totalCount", "createdAt", "documents", "design")
    VALUES (${id}, ${input.kind}, ${input.subject.slice(0, 300)}, ${input.body.slice(0, 20000)}, ${input.couponCode || null},
            ${input.ctaLabel || null}, ${input.ctaUrl || null}, ${input.audience}, ${input.onlyConsented}, 'sending', ${recipients.length}, NOW(),
            ${input.documents?.length ? JSON.stringify(input.documents) : null}, ${input.design ? JSON.stringify(input.design) : null})
  `
  for (const r of recipients) {
    await prisma.$executeRaw`
      INSERT INTO "EmailCampaignRecipient" ("id", "campaignId", "email", "name", "status", "token", "organization", "fields")
      VALUES (${randomUUID()}, ${id}, ${r.email}, ${r.name || null}, 'pending', ${randomBytes(18).toString('base64url')}, ${r.organization || null}, ${r.fields || null})
      ON CONFLICT ("campaignId", "email") DO NOTHING
    `
  }
  kickWorker()
  return { id, totalCount: recipients.length }
}

export async function listCampaigns() {
  return prisma.$queryRaw<
    {
      id: string
      kind: string
      subject: string
      audience: string
      onlyConsented: boolean
      couponCode: string | null
      status: string
      totalCount: number
      sentCount: number
      failedCount: number
      createdAt: Date
      finishedAt: Date | null
      openedCount: number
      clickedCount: number
      downloadedCount: number
      listName: string | null
    }[]
  >`
    SELECT c."id", c."kind", c."subject", c."audience", c."onlyConsented", c."couponCode", c."status", c."totalCount", c."sentCount", c."failedCount",
           c."createdAt", c."finishedAt",
           (SELECT COUNT(*)::int FROM "EmailCampaignRecipient" r WHERE r."campaignId" = c."id" AND r."openedAt" IS NOT NULL) AS "openedCount",
           (SELECT COUNT(*)::int FROM "EmailCampaignRecipient" r WHERE r."campaignId" = c."id" AND r."clickedAt" IS NOT NULL) AS "clickedCount",
           (SELECT COUNT(*)::int FROM "EmailCampaignRecipient" r WHERE r."campaignId" = c."id" AND r."downloadedAt" IS NOT NULL) AS "downloadedCount",
           l."name" AS "listName"
    FROM "EmailCampaign" c
    LEFT JOIN "EmailList" l ON c."audience" = 'list:' || l."id"
    ORDER BY c."createdAt" DESC LIMIT 200
  `
}

export async function cancelCampaign(id: string) {
  await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'skipped' WHERE "campaignId" = ${id} AND "status" = 'pending'`
  await prisma.$executeRaw`UPDATE "EmailCampaign" SET "status" = 'cancelled', "finishedAt" = NOW() WHERE "id" = ${id} AND "status" = 'sending'`
}

/* ------------------------------------------------------- kendi listeleriniz */

export type ListMemberInput = { email: string; name?: string; organization?: string; city?: string; fields?: unknown }

function httpError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status })
}

export async function listEmailLists() {
  return prisma.$queryRaw<{ id: string; name: string; description: string | null; createdAt: Date; total: number; consented: number; revoked: number }[]>`
    SELECT l."id", l."name", l."description", l."createdAt",
      (SELECT COUNT(*)::int FROM "EmailListMember" m WHERE m."listId" = l."id") AS total,
      (SELECT COUNT(*)::int FROM "EmailListMember" m JOIN "MarketingConsent" k ON k."email" = m."email" AND k."status" = 'granted' WHERE m."listId" = l."id") AS consented,
      (SELECT COUNT(*)::int FROM "EmailListMember" m JOIN "MarketingConsent" k ON k."email" = m."email" AND k."status" = 'revoked' WHERE m."listId" = l."id") AS revoked
    FROM "EmailList" l ORDER BY l."createdAt" DESC
  `
}

export async function createEmailList(name: string, description: string) {
  const n = name.trim().slice(0, 120)
  if (!n) throw httpError('Liste adı zorunludur.', 400)
  const id = randomUUID()
  await prisma.$executeRaw`
    INSERT INTO "EmailList" ("id", "name", "description", "createdAt") VALUES (${id}, ${n}, ${description.trim().slice(0, 500) || null}, NOW())
  `
  return { id }
}

export async function renameEmailList(id: string, name: string, description: string) {
  const n = name.trim().slice(0, 120)
  if (!n) throw httpError('Liste adı zorunludur.', 400)
  await prisma.$executeRaw`UPDATE "EmailList" SET "name" = ${n}, "description" = ${description.trim().slice(0, 500) || null} WHERE "id" = ${id}`
}

/** Listeyi ve kişilerini siler. Gönderilmiş kampanyaların raporları etkilenmez. */
export async function deleteEmailList(id: string) {
  await prisma.$executeRaw`DELETE FROM "EmailListMember" WHERE "listId" = ${id}`
  await prisma.$executeRaw`DELETE FROM "EmailList" WHERE "id" = ${id}`
}

export async function listEmailListMembers(listId: string) {
  return prisma.$queryRaw<{ id: string; email: string; name: string | null; organization: string | null; city: string | null; createdAt: Date; consent: string | null }[]>`
    SELECT m."id", m."email", m."name", m."organization", m."city", m."createdAt", k."status" AS consent
    FROM "EmailListMember" m LEFT JOIN "MarketingConsent" k ON k."email" = m."email"
    WHERE m."listId" = ${listId}
    ORDER BY m."createdAt" DESC, m."email" ASC
  `
}

/** Kişileri listeye ekler; aynı e-posta varsa bilgilerini günceller. Geçersiz adresleri sayar ve atlar. */
export async function addEmailListMembers(listId: string, rows: ListMemberInput[]) {
  const exists = await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "EmailList" WHERE "id" = ${listId}`
  if (!Number(exists[0]?.n ?? 0)) throw httpError('Liste bulunamadı.', 404)
  let added = 0
  let updated = 0
  let invalid = 0
  const seen = new Set<string>()
  for (const raw of rows.slice(0, 20000)) {
    const email = normEmail(raw.email)
    if (!EMAIL_RE.test(email) || seen.has(email)) {
      if (!EMAIL_RE.test(email)) invalid += 1
      continue
    }
    seen.add(email)
    const name = String(raw.name ?? '').trim().slice(0, 200) || null
    const organization = String(raw.organization ?? '').trim().slice(0, 200) || null
    const city = String(raw.city ?? '').trim().slice(0, 100) || null
    const f = sanitizeFields(raw.fields)
    const fields = f ? JSON.stringify(f) : null
    const res = await prisma.$queryRaw<{ inserted: boolean }[]>`
      INSERT INTO "EmailListMember" ("id", "listId", "email", "name", "organization", "city", "fields", "createdAt")
      VALUES (${randomUUID()}, ${listId}, ${email}, ${name}, ${organization}, ${city}, ${fields}, NOW())
      ON CONFLICT ("listId", "email") DO UPDATE SET
        "name" = COALESCE(EXCLUDED."name", "EmailListMember"."name"),
        "organization" = COALESCE(EXCLUDED."organization", "EmailListMember"."organization"),
        "city" = COALESCE(EXCLUDED."city", "EmailListMember"."city"),
        "fields" = COALESCE(EXCLUDED."fields", "EmailListMember"."fields")
      RETURNING (xmax = 0) AS inserted
    `
    if (res[0]?.inserted) added += 1
    else updated += 1
  }
  return { added, updated, invalid }
}

/** Listedeki alıcıya özel alanları (ör. geçici şifreler) siler. */
export async function clearEmailListFields(listId: string) {
  const n = await prisma.$executeRaw`UPDATE "EmailListMember" SET "fields" = NULL WHERE "listId" = ${listId} AND "fields" IS NOT NULL`
  return { cleared: n }
}

export async function deleteEmailListMember(listId: string, memberId: string) {
  await prisma.$executeRaw`DELETE FROM "EmailListMember" WHERE "id" = ${memberId} AND "listId" = ${listId}`
}

async function listRecipients(listId: string, onlyConsented: boolean) {
  const rows = await prisma.$queryRaw<{ email: string; name: string | null; organization: string | null; fields: string | null; consent: string | null }[]>`
    SELECT m."email", m."name", m."organization", m."fields", k."status" AS consent
    FROM "EmailListMember" m LEFT JOIN "MarketingConsent" k ON k."email" = m."email"
    WHERE m."listId" = ${listId}
  `
  return rows
    .filter((r) => r.consent !== 'revoked' && (!onlyConsented || r.consent === 'granted'))
    .map((r) => ({ email: r.email, name: r.name ?? '', organization: r.organization, fields: r.fields }))
}

/* ------------------------------------------------- takip (açılma / tıklama) */

/** Toplu e-postaların gönderen adresi (info@ hesabındaki takma ad). */
export const CAMPAIGN_FROM_EMAIL = (process.env.CAMPAIGN_FROM_EMAIL || 'bilgi@woontegra.com').trim()

export type CampaignDocument = { label: string; url: string }

/** Panelden gelen doküman listesini temizler: en fazla 5, yalnız https veya /uploads/ bağlantıları. */
export function sanitizeDocuments(raw: unknown): CampaignDocument[] {
  if (!Array.isArray(raw)) return []
  const out: CampaignDocument[] = []
  for (const item of raw) {
    const o = (item ?? {}) as Record<string, unknown>
    const url = String(o.url ?? '').trim()
    const label = String(o.label ?? '').trim().slice(0, 120)
    if (!url || !(/^https:\/\//i.test(url) || url.startsWith('/uploads/'))) continue
    out.push({ label: label || 'Doküman', url: url.slice(0, 1000) })
    if (out.length >= 5) break
  }
  return out
}

export function parseDocuments(json: string | null | undefined): CampaignDocument[] {
  if (!json) return []
  try {
    return sanitizeDocuments(JSON.parse(json))
  } catch {
    return []
  }
}

function parseDesign(json: string | null): EmailDesign | null {
  if (!json) return null
  try {
    return sanitizeDesign(JSON.parse(json))
  } catch {
    return null
  }
}

function siteOrigin(): string {
  return pickPublicSiteOrigin() || 'https://www.woontegra.com'
}

/** /uploads/... gibi göreli adresleri site adresiyle tamamlar. */
function absoluteUrl(url: string): string {
  return url.startsWith('/') ? `${siteOrigin()}${url}` : url
}

/** Takip bağlantıları site adresinden gider (site /api isteklerini sunucuya iletir); alıcı tanıdık bir alan adı görür. */
function trackingOrigin(): string {
  return siteOrigin()
}

function clickSignature(token: string, url: string): string {
  return createHmac('sha256', unsubscribeSecret()).update(`click|${token}|${url}`).digest('hex').slice(0, 20)
}

export function verifyClickSignature(token: string, url: string, sig: string): boolean {
  return /^https?:\/\//i.test(url) && clickSignature(token, url) === sig
}

function trackedClickUrl(token: string, url: string): string {
  return `${trackingOrigin()}/api/m/c/${token}?u=${encodeURIComponent(url)}&s=${clickSignature(token, url)}`
}

function documentHref(token: string | null, index: number, url: string): string {
  return token ? `${trackingOrigin()}/api/m/d/${token}/${index}` : absoluteUrl(url)
}

function documentsBlock(docs: CampaignDocument[], token: string | null): string {
  if (!docs.length) return ''
  const rows = docs
    .map(
      (d, i) => `<tr><td style="padding:10px 16px;border-top:${i ? '1px solid #eef1f4' : '0'};font-family:${FONT};font-size:14px;color:#1e293b;">
        <span style="display:inline-block;margin-right:8px;padding:2px 6px;border-radius:4px;background:#fee2e2;color:#b91c1c;font-size:10px;font-weight:700;">PDF</span>${escapeMailHtml(d.label)}
      </td><td align="right" style="padding:10px 16px;border-top:${i ? '1px solid #eef1f4' : '0'};">
        <a href="${escapeMailHtml(documentHref(token, i, d.url))}" data-doc="1" style="font-family:${FONT};font-size:13px;font-weight:700;color:${GREEN};text-decoration:none;">İndir &rarr;</a>
      </td></tr>`,
    )
    .join('')
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 20px;border:1px solid #dfe4ea;border-radius:8px;">${rows}</table>`
}

function decodeHtmlAttr(v: string): string {
  return v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
}

/** Bağlantıları tıklama takibinden geçirir ve görünmez açılma görselini ekler. Abonelikten çık ve doküman bağlantıları olduğu gibi kalır. */
function applyTracking(html: string, token: string, unsub: string): string {
  const withLinks = html.replace(/<a\s([^>]*?)href="([^"]+)"([^>]*)>/gi, (whole, pre: string, href: string, post: string) => {
    if (/data-doc="1"/.test(pre + post)) return whole
    const url = decodeHtmlAttr(href)
    if (!/^https?:\/\//i.test(url) || url === unsub) return whole
    return `<a ${pre}href="${escapeMailHtml(trackedClickUrl(token, url))}"${post}>`
  })
  const pixel = `<img src="${escapeMailHtml(`${trackingOrigin()}/api/m/o/${token}.gif`)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;" />`
  return withLinks.replace('</body>', `${pixel}</body>`)
}

async function findRecipientByToken(token: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null
  const rows = await prisma.$queryRaw<{ id: string; campaignId: string; documents: string | null }[]>`
    SELECT r."id", r."campaignId", c."documents" FROM "EmailCampaignRecipient" r
    JOIN "EmailCampaign" c ON c."id" = r."campaignId"
    WHERE r."token" = ${token} LIMIT 1
  `
  return rows[0] ?? null
}

async function logEvent(campaignId: string, recipientId: string, type: string, target: string | null) {
  await prisma.$executeRaw`
    INSERT INTO "EmailTrackingEvent" ("id", "campaignId", "recipientId", "type", "target", "createdAt")
    VALUES (${randomUUID()}, ${campaignId}, ${recipientId}, ${type}, ${target ? target.slice(0, 1000) : null}, NOW())
  `
}

export async function recordOpen(token: string): Promise<void> {
  const r = await findRecipientByToken(token)
  if (!r) return
  await prisma.$executeRaw`
    UPDATE "EmailCampaignRecipient" SET "openCount" = "openCount" + 1, "openedAt" = COALESCE("openedAt", NOW()) WHERE "id" = ${r.id}
  `
  await logEvent(r.campaignId, r.id, 'open', null)
}

export async function recordClick(token: string, url: string): Promise<void> {
  const r = await findRecipientByToken(token)
  if (!r) return
  // Tıklayan e-postayı açmış demektir (görseller kapalı olsa bile).
  await prisma.$executeRaw`
    UPDATE "EmailCampaignRecipient" SET "clickCount" = "clickCount" + 1, "clickedAt" = COALESCE("clickedAt", NOW()),
      "openedAt" = COALESCE("openedAt", NOW()) WHERE "id" = ${r.id}
  `
  await logEvent(r.campaignId, r.id, 'click', url)
}

/** Doküman indirmeyi kaydeder ve dokümanın gerçek adresini döner. */
export async function recordDownload(token: string, index: number): Promise<string | null> {
  const r = await findRecipientByToken(token)
  if (!r) return null
  const doc = parseDocuments(r.documents)[index]
  if (!doc) return null
  await prisma.$executeRaw`
    UPDATE "EmailCampaignRecipient" SET "downloadCount" = "downloadCount" + 1, "downloadedAt" = COALESCE("downloadedAt", NOW()),
      "openedAt" = COALESCE("openedAt", NOW()) WHERE "id" = ${r.id}
  `
  await logEvent(r.campaignId, r.id, 'download', doc.label)
  return absoluteUrl(doc.url)
}

export async function getCampaignReport(id: string) {
  const campaigns = await prisma.$queryRaw<
    {
      id: string
      kind: string
      subject: string
      audience: string
      status: string
      totalCount: number
      sentCount: number
      failedCount: number
      createdAt: Date
      finishedAt: Date | null
      documents: string | null
      listName: string | null
    }[]
  >`
    SELECT c."id", c."kind", c."subject", c."audience", c."status", c."totalCount", c."sentCount", c."failedCount", c."createdAt", c."finishedAt",
           c."documents", l."name" AS "listName"
    FROM "EmailCampaign" c LEFT JOIN "EmailList" l ON c."audience" = 'list:' || l."id"
    WHERE c."id" = ${id}
  `
  const c = campaigns[0]
  if (!c) {
    const err = new Error('Kampanya bulunamadı') as Error & { status: number }
    err.status = 404
    throw err
  }
  const recipients = await prisma.$queryRaw<
    {
      email: string
      name: string | null
      organization: string | null
      status: string
      error: string | null
      sentAt: Date | null
      openedAt: Date | null
      openCount: number
      clickedAt: Date | null
      clickCount: number
      downloadedAt: Date | null
      downloadCount: number
      unsubscribed: boolean
    }[]
  >`
    SELECT r."email", r."name", r."organization", r."status", r."error", r."sentAt", r."openedAt", r."openCount", r."clickedAt", r."clickCount",
           r."downloadedAt", r."downloadCount",
           EXISTS (SELECT 1 FROM "MarketingConsent" m WHERE m."email" = r."email" AND m."status" = 'revoked' AND m."revokedAt" >= ${c.createdAt}) AS "unsubscribed"
    FROM "EmailCampaignRecipient" r WHERE r."campaignId" = ${id}
    ORDER BY r."openedAt" DESC NULLS LAST, r."email" ASC
  `
  const links = await prisma.$queryRaw<{ target: string; clicks: number; people: number }[]>`
    SELECT "target", COUNT(*)::int AS clicks, COUNT(DISTINCT "recipientId")::int AS people
    FROM "EmailTrackingEvent" WHERE "campaignId" = ${id} AND "type" = 'click' AND "target" IS NOT NULL
    GROUP BY "target" ORDER BY people DESC
  `
  const downloads = await prisma.$queryRaw<{ target: string; downloads: number; people: number }[]>`
    SELECT "target", COUNT(*)::int AS downloads, COUNT(DISTINCT "recipientId")::int AS people
    FROM "EmailTrackingEvent" WHERE "campaignId" = ${id} AND "type" = 'download' AND "target" IS NOT NULL
    GROUP BY "target"
  `
  const docs = parseDocuments(c.documents).map((d) => {
    const hit = downloads.find((x) => x.target === d.label)
    return { label: d.label, url: absoluteUrl(d.url), downloads: hit?.downloads ?? 0, people: hit?.people ?? 0 }
  })
  const count = (f: (r: (typeof recipients)[number]) => boolean) => recipients.filter(f).length
  return {
    campaign: { ...c, documents: undefined },
    totals: {
      total: recipients.length,
      sent: count((r) => r.status === 'sent'),
      failed: count((r) => r.status === 'failed'),
      opened: count((r) => !!r.openedAt),
      clicked: count((r) => !!r.clickedAt),
      downloaded: count((r) => !!r.downloadedAt),
      unsubscribed: count((r) => r.unsubscribed),
    },
    recipients,
    links,
    documents: docs,
  }
}

/* ----------------------------------------------------- gönderim kuyruğu */

const SEND_INTERVAL_MS = 4_000 // dakikada ~15 e-posta: spam filtresine takılmamak için yavaş gönderim
let timer: NodeJS.Timeout | null = null
let busy = false

async function sendNext(): Promise<boolean> {
  const rows = await prisma.$queryRaw<
    {
      rid: string
      email: string
      name: string | null
      campaignId: string
      kind: string
      subject: string
      body: string
      couponCode: string | null
      ctaLabel: string | null
      ctaUrl: string | null
      token: string | null
      documents: string | null
      organization: string | null
      design: string | null
      fields: string | null
    }[]
  >`
    WITH next AS (
      UPDATE "EmailCampaignRecipient" SET "status" = 'sending'
      WHERE "id" = (
        SELECT r."id" FROM "EmailCampaignRecipient" r
        JOIN "EmailCampaign" c ON c."id" = r."campaignId"
        WHERE r."status" = 'pending' AND c."status" = 'sending'
        ORDER BY c."createdAt" ASC
        LIMIT 1
        FOR UPDATE OF r SKIP LOCKED
      )
      RETURNING "id", "email", "name", "campaignId", "token", "organization", "fields"
    )
    SELECT next."id" AS rid, next."email", next."name", next."token", next."organization", next."fields", c."id" AS "campaignId", c."kind", c."subject", c."body", c."couponCode", c."ctaLabel", c."ctaUrl", c."documents", c."design"
    FROM next JOIN "EmailCampaign" c ON c."id" = next."campaignId"
  `
  const row = rows[0]
  if (!row) {
    await prisma.$executeRaw`
      UPDATE "EmailCampaign" c SET "status" = 'sent', "finishedAt" = NOW()
      WHERE c."status" = 'sending' AND NOT EXISTS (
        SELECT 1 FROM "EmailCampaignRecipient" r WHERE r."campaignId" = c."id" AND r."status" IN ('pending', 'sending')
      )
    `
    return false
  }
  // Gönderim sırasında abonelikten çıkan atlanır.
  const revoked = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM "MarketingConsent" WHERE "email" = ${row.email} AND "status" = 'revoked'
  `
  if (Number(revoked[0]?.n ?? 0) > 0) {
    await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'skipped' WHERE "id" = ${row.rid}`
    return true
  }
  try {
    const mail = await renderCampaignMail({
      kind: row.kind as CampaignKind,
      subject: row.subject,
      body: row.body,
      couponCode: row.couponCode,
      ctaLabel: row.ctaLabel,
      ctaUrl: row.ctaUrl,
      name: row.name ?? '',
      email: row.email,
      organization: row.organization,
      fields: parseFields(row.fields),
      documents: parseDocuments(row.documents),
      design: parseDesign(row.design),
      token: row.token,
    })
    await mailService.sendCampaignMail({ to: row.email, ...mail })
    // Alıcıya özel alanlar (ör. geçici şifre) gönderimden sonra saklanmaz.
    await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'sent', "sentAt" = NOW(), "fields" = NULL WHERE "id" = ${row.rid}`
    await prisma.$executeRaw`UPDATE "EmailCampaign" SET "sentCount" = "sentCount" + 1 WHERE "id" = ${row.campaignId}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'failed', "error" = ${msg.slice(0, 500)} WHERE "id" = ${row.rid}`
    await prisma.$executeRaw`UPDATE "EmailCampaign" SET "failedCount" = "failedCount" + 1 WHERE "id" = ${row.campaignId}`
  }
  return true
}

function kickWorker() {
  if (timer) return
  timer = setInterval(() => {
    if (busy) return
    busy = true
    sendNext()
      .then((more) => {
        if (!more && timer) {
          clearInterval(timer)
          timer = null
        }
      })
      .catch((err) => console.error('[email-campaign] gönderim hatası', err))
      .finally(() => {
        busy = false
      })
  }, SEND_INTERVAL_MS)
}

/** Sunucu yeniden başlarsa yarım kalan kampanyalara devam eder. */
export function startEmailCampaignWorker() {
  setTimeout(() => {
    // Gönderilirken sunucu kapandıysa o kişi "gönderilemedi" sayılır (iki kez gitmesin diye tekrar denenmez).
    prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'failed', "error" = 'Gönderim sırasında sunucu yeniden başladı' WHERE "status" = 'sending'`
      .catch(() => undefined)
      .finally(() => kickWorker())
  }, 15_000)
}

import { createHmac, randomUUID } from 'node:crypto'
import { prisma } from '../lib/prisma'
import { escapeMailHtml } from '../lib/mailHtmlLayout'
import { pickPublicSiteOrigin } from '../lib/mailDeliveryUrl'
import { mailService } from './mail.service'
import { bhUpstreamFetch } from './bhWebapi.client'
import { getBhAdminAuthorization } from './bhAdminAuth.service'
import { settingsService } from './settings.service'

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

function fillName(text: string, name: string): string {
  const first = name.trim().split(/\s+/)[0] || ''
  return text.replace(/\{\{\s*ad\s*\}\}/gi, first || 'Merhaba').replace(/\{\{\s*adsoyad\s*\}\}/gi, name.trim() || '')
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
}) {
  const subject = fillName(input.subject, input.name)
  const body = fillName(input.body, input.name)
  const pub = await settingsService.getPublic()
  const logoUrl = await mailService.getMailLogoUrl()
  const unsub = unsubscribeUrl(input.email)
  const address = String(pub.contactAddress || '').trim()
  const bodyHtml = bodyToHtml(body) + (await couponBlock(input.couponCode)) + ctaBlock(input.ctaLabel, input.ctaUrl)
  const footerHtml = `<p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.6;color:#64748b;">
      Woontegra Teknoloji Yazılım ve Dijital Hizmetler Ltd. Şti.${address ? ` · ${escapeMailHtml(address)}` : ''}<br/>
      Sorularınız için <a href="mailto:info@woontegra.com" style="color:#15803d;text-decoration:none;">info@woontegra.com</a> · Bu e-postaları almak istemiyorsanız <a href="${escapeMailHtml(unsub)}" style="color:#15803d;">abonelikten çıkın</a>.
    </p>`
  const html = campaignDocument({ kind: input.kind, subject, bodyHtml, logoUrl, footerHtml })
  const text = `${body}\n\n${input.couponCode ? `Kupon kodu: ${input.couponCode}\n\n` : ''}${
    input.ctaUrl ? `${input.ctaLabel || 'Bağlantı'}: ${input.ctaUrl}\n\n` : ''
  }Abonelikten çıkmak için: ${unsub}`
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
}

export function selectRecipients(contacts: Contact[], audience: string, onlyConsented: boolean) {
  const def = AUDIENCES[audience] ?? AUDIENCES.all
  return contacts.filter((c) => c.consent !== 'revoked' && def.match(c) && (!onlyConsented || c.consent === 'granted'))
}

export async function createCampaign(input: CampaignInput) {
  const contacts = await listContacts()
  const recipients = selectRecipients(contacts, input.audience, input.onlyConsented)
  if (!recipients.length) {
    const err = new Error('Seçilen grupta e-posta gönderilebilecek kimse yok.') as Error & { status: number }
    err.status = 400
    throw err
  }
  const id = randomUUID()
  await prisma.$executeRaw`
    INSERT INTO "EmailCampaign" ("id", "kind", "subject", "body", "couponCode", "ctaLabel", "ctaUrl", "audience", "onlyConsented", "status", "totalCount", "createdAt")
    VALUES (${id}, ${input.kind}, ${input.subject.slice(0, 300)}, ${input.body.slice(0, 20000)}, ${input.couponCode || null},
            ${input.ctaLabel || null}, ${input.ctaUrl || null}, ${input.audience}, ${input.onlyConsented}, 'sending', ${recipients.length}, NOW())
  `
  for (const r of recipients) {
    await prisma.$executeRaw`
      INSERT INTO "EmailCampaignRecipient" ("id", "campaignId", "email", "name", "status")
      VALUES (${randomUUID()}, ${id}, ${r.email}, ${r.name || null}, 'pending')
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
    }[]
  >`
    SELECT "id", "kind", "subject", "audience", "onlyConsented", "couponCode", "status", "totalCount", "sentCount", "failedCount", "createdAt", "finishedAt"
    FROM "EmailCampaign" ORDER BY "createdAt" DESC LIMIT 200
  `
}

export async function cancelCampaign(id: string) {
  await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'skipped' WHERE "campaignId" = ${id} AND "status" = 'pending'`
  await prisma.$executeRaw`UPDATE "EmailCampaign" SET "status" = 'cancelled', "finishedAt" = NOW() WHERE "id" = ${id} AND "status" = 'sending'`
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
      RETURNING "id", "email", "name", "campaignId"
    )
    SELECT next."id" AS rid, next."email", next."name", c."id" AS "campaignId", c."kind", c."subject", c."body", c."couponCode", c."ctaLabel", c."ctaUrl"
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
    })
    await mailService.sendCampaignMail({ to: row.email, ...mail })
    await prisma.$executeRaw`UPDATE "EmailCampaignRecipient" SET "status" = 'sent', "sentAt" = NOW() WHERE "id" = ${row.rid}`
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

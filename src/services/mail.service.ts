import nodemailer from 'nodemailer'
import type { Transporter } from 'nodemailer'
import { escapeMailHtml, mailBadge, mailCredentialsCard, mailHtmlDocument, mailInfoTable, mailLinkCards, mailWelcomeHtmlDocument } from '../lib/mailHtmlLayout'
import { pickBackendPublicOrigin, pickPublicSiteOrigin } from '../lib/mailDeliveryUrl'
import {
  buildCustomerLoginPageHref,
  buildCustomerMembershipsPageHref,
  buildCustomerOrdersPageHref,
  buildCustomerPasswordResetHref,
  buildOrderDownloadMailHref,
  mailActionButton,
  mailDownloadButton,
  resolveMuvekkilKasaSaasLoginHref,
} from '../lib/mailDownloadLink'
import { resolveDownloadSourceFromRawUrl } from '../lib/downloadStream'
import { shouldDeferPaytrAdminMailUntilPaid } from '../lib/orderAdminMail'
import {
  buildBankTransferReceivedMail,
  buildBilirkisiSubscriptionActivatedMail,
} from '../lib/bhBankTransferMail'
import {
  bhPurchaseInstallerMail,
  bhWindowsPurchaseInstallerMail,
  resolveBilirkisiWindowsPurchaseInstallerUrl,
} from '../lib/bhDesktopPurchaseMail'
import { buildBilirkisiDesktopDemoApplicationMail } from '../lib/bhDesktopDemoApplication'
import { buildCustomerRegistrationAdminMail } from '../lib/customerRegistrationAdminMail'
import { settingsService } from './settings.service'

const DEFAULT_MAILBOX = 'info@woontegra.com'

type MailConfig = {
  transporter: Transporter
  from: string
  notifyTo: string
}

async function resolveMailConfig(): Promise<MailConfig> {
  const settings = await settingsService.getAll()
  const notifyTo = String(settings.contactEmail || DEFAULT_MAILBOX).trim() || DEFAULT_MAILBOX

  const smtpHost = String(settings.smtpHost || '').trim()
  const smtpUser = String(settings.smtpUser || '').trim()
  const smtpPassword = String(settings.smtpPassword || '').trim()

  if (smtpHost && smtpUser && smtpPassword) {
    const port = Number.parseInt(String(settings.smtpPort || '587'), 10) || 587
    const secure = settings.smtpSecure === true || settings.smtpSecure === 'true'
    return {
      transporter: nodemailer.createTransport({
        host: smtpHost,
        port,
        secure,
        auth: { user: smtpUser, pass: smtpPassword },
      }),
      from: `"Woontegra" <${smtpUser}>`,
      notifyTo,
    }
  }

  const gmailPass = process.env.GMAIL_APP_PASSWORD?.trim()
  if (gmailPass) {
    return {
      transporter: nodemailer.createTransport({
        service: 'gmail',
        auth: { user: DEFAULT_MAILBOX, pass: gmailPass },
      }),
      from: `"Woontegra Website" <${DEFAULT_MAILBOX}>`,
      notifyTo,
    }
  }

  throw new Error('E-posta yapılandırması eksik: admin SMTP ayarları veya GMAIL_APP_PASSWORD gerekli')
}

async function dispatchMail(options: nodemailer.SendMailOptions) {
  const config = await resolveMailConfig()
  await config.transporter.sendMail({
    from: config.from,
    ...options,
  })
}

async function resolveMailLogoUrl(): Promise<string | null> {
  const pub = await settingsService.getPublic()
  const logo = pub.logo?.trim()
  if (!logo) return null
  if (/^https?:\/\//i.test(logo)) return appendMailLogoCacheBuster(logo, pub.logoUpdatedAt)
  const origin = logo.startsWith('/uploads/') ? pickBackendPublicOrigin() : pickPublicSiteOrigin()
  if (!origin) return null
  const path = logo.startsWith('/') ? logo : `/${logo}`
  return appendMailLogoCacheBuster(`${origin}${path}`, pub.logoUpdatedAt)
}

function appendMailLogoCacheBuster(url: string, updatedAt?: string | null): string {
  if (!updatedAt?.trim()) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}v=${encodeURIComponent(updatedAt.trim())}`
}

type PaidOrderMailSaasDetails = {
  licenseKey: string | null
  ownerEmail: string
  ownerUsername: string | null
  temporaryPassword: string | null
  loginUrl: string | null
  musteriNo: string | null
  tenantSlug: string
  tenantName: string
  licenseStartDate: string
  licenseEndDate: string
  mkActivationMailSent: boolean
}

type PaidOrderMailLine = {
  id: string
  productName: string
  downloadUrl: string
  productId?: string
  licenseKeys?: string[]
  licenses?: { licenseKey: string; activationPassword?: string }[]
  licenseId?: string
  /** Admin windowsDownloadUrl. Yalnız BILIRKISI_DESKTOP Windows satın alma mailinde kullanılır. */
  windowsInstallerUrl?: string | null
  /** Yeniden gönderimde macOS gibi Windows dışı kurulum. Boşsa otomatik mail yolu değişmez. */
  purchaseInstaller?: { url: string; label: string; heading: string } | null
  /** Yeniden gönderimde platform ve lisans süresi. Otomatik mail bu alanı doldurmaz. */
  deliveryFacts?: { label: string; value: string }[]
  saas?: PaidOrderMailSaasDetails
}

function isSaasMailLine(line: PaidOrderMailLine): boolean {
  return line.downloadUrl.startsWith('saas:') && Boolean(line.saas)
}

function formatMailDateTr(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' })
  } catch {
    return iso
  }
}

function buildSaasMailSectionHtml(line: PaidOrderMailLine, orderNo: string): { html: string; text: string } {
  const saas = line.saas!
  const loginHref = resolveMuvekkilKasaSaasLoginHref(saas.loginUrl)
  const ownerEmail = saas.ownerEmail.trim()
  const rows: { label: string; value: string; mono?: boolean }[] = [
    { label: 'Ürün', value: escapeMailHtml(line.productName) },
    { label: 'Sipariş No', value: escapeMailHtml(orderNo), mono: true },
  ]
  if (loginHref) {
    rows.push({
      label: 'Müvekkil Kasa giriş adresi',
      value: `<a href="${escapeMailHtml(loginHref)}" style="color:#2563eb;text-decoration:none;word-break:break-all;">${escapeMailHtml(loginHref)}</a>`,
    })
  }
  rows.push({ label: 'Kullanıcı adı', value: escapeMailHtml(ownerEmail) })
  const hasTempPassword = Boolean(saas.temporaryPassword?.trim())
  if (hasTempPassword) {
    rows.push({ label: 'Geçici şifre', value: escapeMailHtml(saas.temporaryPassword!.trim()), mono: true })
  } else {
    rows.push({
      label: 'Şifre',
      value:
        'Bu hesabın geçici şifresi ilk aktivasyon e-postanızda gönderilmişti; güvenlik gereği tekrar gösterilmez. Şifrenizi bilmiyorsanız giriş ekranındaki “Şifremi unuttum” ile sıfırlayabilirsiniz.',
    })
  }
  if (saas.musteriNo?.trim()) {
    rows.push({ label: 'Müşteri No', value: escapeMailHtml(saas.musteriNo.trim()), mono: true })
  }
  if (saas.licenseKey?.trim()) {
    rows.push({ label: 'Lisans anahtarı', value: escapeMailHtml(saas.licenseKey.trim()), mono: true })
  }
  if (saas.tenantName?.trim()) {
    rows.push({ label: 'Büro', value: escapeMailHtml(saas.tenantName.trim()) })
  } else if (saas.tenantSlug?.trim()) {
    rows.push({ label: 'Büro kodu', value: escapeMailHtml(saas.tenantSlug.trim()), mono: true })
  }
  rows.push(
    { label: 'Başlangıç tarihi', value: escapeMailHtml(formatMailDateTr(saas.licenseStartDate)) },
    { label: 'Bitiş tarihi', value: escapeMailHtml(formatMailDateTr(saas.licenseEndDate)) },
  )

  const loginButton = loginHref ? mailActionButton(loginHref, 'Giriş Yap', '#059669') : ''

  const html = `
    <div style="margin-bottom:28px;padding-bottom:24px;border-bottom:1px solid #e2e8f0;">
      <h3 style="margin:0 0 12px;font-size:16px;color:#0f172a;">${escapeMailHtml(line.productName)}</h3>
      ${mailInfoTable(rows)}
      ${loginButton}
    </div>`

  const textParts = [
    line.productName,
    `Sipariş No: ${orderNo}`,
    loginHref ? `Müvekkil Kasa giriş adresi: ${loginHref}` : null,
    `Kullanıcı adı: ${ownerEmail}`,
    hasTempPassword
      ? `Geçici şifre: ${saas.temporaryPassword!.trim()}`
      : 'Şifre: Geçici şifreniz ilk aktivasyon e-postanızda gönderilmişti. Bilmiyorsanız giriş ekranındaki "Şifremi unuttum" ile sıfırlayın.',
    saas.musteriNo?.trim() ? `Müşteri No: ${saas.musteriNo.trim()}` : null,
    saas.licenseKey?.trim() ? `Lisans anahtarı: ${saas.licenseKey.trim()}` : null,
    saas.tenantName?.trim() ? `Büro: ${saas.tenantName.trim()}` : saas.tenantSlug ? `Büro kodu: ${saas.tenantSlug}` : null,
    `Başlangıç: ${formatMailDateTr(saas.licenseStartDate)}`,
    `Bitiş: ${formatMailDateTr(saas.licenseEndDate)}`,
    loginHref ? `Giriş: ${loginHref}` : null,
  ].filter(Boolean)

  return { html, text: textParts.join('\n') }
}

function buildDesktopInstallSectionHtml(ordersPageHref: string): string {
  const installHtml = `<ol style="margin:12px 0 0;padding-left:20px;line-height:1.7;color:#334155;font-size:14px;">
      <li>Programı indirin ve kurun.</li>
      <li>Programı ilk açtığınızda lisans aktivasyon ekranı gelecektir.</li>
      <li>Lisans anahtarınızı ve aktivasyon şifrenizi girin.</li>
      <li>Aktivasyon tamamlandıktan sonra programı kullanmaya başlayabilirsiniz.</li>
    </ol>`
  return `
      <h3 style="margin:0 0 8px;font-size:15px;color:#0f172a;">Kurulum</h3>
      ${installHtml}
      <p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:#64748b;">Bağlantı çalışmazsa <a href="${escapeHtml(ordersPageHref)}" style="color:#2563eb;text-decoration:none;">Hesabım &gt; Siparişlerim</a> bölümünden programınızı indirebilirsiniz.</p>`
}

const DESKTOP_INSTALL_TEXT = [
  'Kurulum:',
  '1. Programı indirin ve kurun.',
  '2. Programı ilk açtığınızda lisans aktivasyon ekranı gelecektir.',
  '3. Lisans anahtarınızı ve aktivasyon şifrenizi girin.',
  '4. Aktivasyon tamamlandıktan sonra programı kullanmaya başlayabilirsiniz.',
]

async function sendPaidSaasOnlyOrderMail(input: {
  customerName: string
  customerEmail: string
  orderNo: string
  saasLines: PaidOrderMailLine[]
  support: string
}) {
  const logoUrl = await resolveMailLogoUrl()
  const safeName = escapeMailHtml(input.customerName.trim() || 'Müşterimiz')
  const sections = input.saasLines.map((l) => buildSaasMailSectionHtml(l, input.orderNo))

  const bodyHtml = `
    <p style="margin:0 0 10px;font-size:16px;line-height:1.55;color:#0f172a;">Merhaba ${safeName},</p>
    <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#334155;">Müvekkil Kasa Defteri web tabanlı üyeliğiniz aktif edildi. Aşağıdaki bilgilerle doğrudan Müvekkil Kasa giriş ekranından oturum açabilirsiniz. Woontegra müşteri paneli şifreniz bu giriş için kullanılmaz.</p>
    ${mailBadge('Müvekkil Kasa üyeliği aktif', 'green')}
    ${sections.map((s) => s.html).join('')}
    <p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#475569;">İlk girişten sonra şifrenizi değiştirmenizi öneririz.</p>
    <p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#475569;">Sorularınız için: <a href="mailto:${escapeMailHtml(input.support)}" style="color:#2563eb;text-decoration:none;">${escapeMailHtml(input.support)}</a></p>`

  const textBody = [
    `Merhaba ${input.customerName},`,
    '',
    'Müvekkil Kasa Defteri web tabanlı üyeliğiniz aktif edildi.',
    'Aşağıdaki bilgilerle Müvekkil Kasa giriş ekranından oturum açabilirsiniz.',
    'Woontegra müşteri paneli şifreniz bu giriş için kullanılmaz.',
    '',
    ...sections.map((s) => s.text),
    '',
    'İlk girişten sonra şifrenizi değiştirmenizi öneririz.',
    '',
    `Destek: ${input.support}`,
    '',
    'İyi çalışmalar,',
    'Woontegra',
  ].join('\n')

  await dispatchMail({
    to: input.customerEmail,
    subject: `Müvekkil Kasa üyeliğiniz aktif edildi — ${input.orderNo}`,
    text: textBody,
    html: mailWelcomeHtmlDocument({
      title: 'Müvekkil Kasa üyeliğiniz aktif edildi',
      bodyHtml,
      logoUrl,
    }),
  })
}

async function sendPaidSaasDeliveryPendingMail(input: {
  customerName: string
  customerEmail: string
  orderNo: string
  productNames: string[]
  support: string
  loginHref: string | null
  reason?: string | null
}) {
  const logoUrl = await resolveMailLogoUrl()
  const safeName = escapeMailHtml(input.customerName.trim() || 'Müşterimiz')
  const products = input.productNames.map((p) => escapeMailHtml(p)).join(', ')
  const loginBlock = input.loginHref
    ? mailActionButton(input.loginHref, 'Müvekkil Kasa Giriş', '#059669')
    : ''
  const reasonLine = input.reason?.trim()
    ? `<p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#475569;">${escapeMailHtml(input.reason.trim())}</p>`
    : ''

  const bodyHtml = `
    <p style="margin:0 0 10px;font-size:16px;line-height:1.55;color:#0f172a;">Merhaba ${safeName},</p>
    <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#334155;">Ödemeniz alındı. <strong>${products}</strong> için web tabanlı ürün erişiminiz hazırlanıyor.</p>
    ${reasonLine}
    <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#334155;">Erişim bilgileriniz kısa süre içinde bu e-posta adresine iletilecektir. Mevcut Müvekkil Kasa hesabınız varsa giriş ekranından oturum açabilirsiniz.</p>
    ${loginBlock}
    <p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#475569;">Sorularınız için: <a href="mailto:${escapeMailHtml(input.support)}" style="color:#2563eb;text-decoration:none;">${escapeMailHtml(input.support)}</a></p>`

  const textBody = [
    `Merhaba ${input.customerName},`,
    '',
    `Ödemeniz alındı. ${input.productNames.join(', ')} için web tabanlı ürün erişiminiz hazırlanıyor.`,
    input.reason?.trim() ? input.reason.trim() : null,
    '',
    'Erişim bilgileriniz kısa süre içinde bu e-posta adresine iletilecektir.',
    input.loginHref ? `Müvekkil Kasa giriş: ${input.loginHref}` : null,
    '',
    `Destek: ${input.support}`,
    '',
    'Woontegra',
  ]
    .filter(Boolean)
    .join('\n')

  await dispatchMail({
    to: input.customerEmail,
    subject: `Ödemeniz alındı — ${input.orderNo}`,
    text: textBody,
    html: mailWelcomeHtmlDocument({
      title: 'Ödemeniz alındı',
      bodyHtml,
      logoUrl,
    }),
  })
}

async function sendMkSaasDemoCreatedMail(input: {
  customerName: string
  customerEmail: string
  barAssociation: string
  productName: string
  licenseEndDate: Date
  loginUrl: string | null
  licenseKey: string
  ownerEmail: string
  ownerUsername: string | null
  temporaryPassword: string | null
  tenantSlug: string
  musteriNo: string | null
  woontegraAccountCreated: boolean
  woontegraPlainPassword: string | null
}) {
  const logoUrl = await resolveMailLogoUrl()
  const safeName = escapeMailHtml(input.customerName.trim() || 'Müşterimiz')
  const endLabel = formatMailDateTr(input.licenseEndDate.toISOString())
  const loginHref = input.loginUrl || resolveMuvekkilKasaSaasLoginHref(null)

  const rows: { label: string; value: string; mono?: boolean }[] = [
    { label: 'Ürün', value: escapeMailHtml(input.productName) },
    { label: 'Baro', value: escapeMailHtml(input.barAssociation) },
    { label: 'E-posta', value: escapeMailHtml(input.ownerEmail) },
    { label: 'Demo bitiş tarihi', value: escapeMailHtml(endLabel) },
  ]
  if (loginHref) {
    rows.push({
      label: 'Giriş / erişim adresi',
      value: `<a href="${escapeMailHtml(loginHref)}" style="color:#2563eb;text-decoration:none;word-break:break-all;">${escapeMailHtml(loginHref)}</a>`,
    })
  }
  const loginUser = input.ownerUsername?.trim() || input.ownerEmail
  rows.push({ label: 'Kullanıcı adı', value: escapeMailHtml(loginUser) })
  if (input.temporaryPassword?.trim()) {
    rows.push({ label: 'Geçici şifre', value: escapeMailHtml(input.temporaryPassword.trim()), mono: true })
  }
  if (input.licenseKey.trim()) {
    rows.push({ label: 'Lisans / erişim anahtarı', value: escapeMailHtml(input.licenseKey.trim()), mono: true })
  }
  if (input.musteriNo?.trim()) {
    rows.push({ label: 'Müşteri No', value: escapeMailHtml(input.musteriNo.trim()), mono: true })
  }
  if (input.tenantSlug.trim()) {
    rows.push({ label: 'Büro kodu', value: escapeMailHtml(input.tenantSlug.trim()), mono: true })
  }

  const loginButton = loginHref ? mailActionButton(loginHref, 'Demo Paneline Git', '#059669') : ''
  const woontegraBlock = input.woontegraAccountCreated && input.woontegraPlainPassword?.trim()
    ? `<p style="margin:16px 0 0;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;line-height:1.55;color:#475569;">Woontegra müşteri hesabınız da oluşturuldu. Üyeliklerinizi <a href="${escapeMailHtml(buildCustomerLoginPageHref())}" style="color:#2563eb;text-decoration:none;">Hesabım</a> bölümünden takip edebilirsiniz. Woontegra giriş şifreniz: <strong style="font-family:ui-monospace,monospace;">${escapeMailHtml(input.woontegraPlainPassword.trim())}</strong></p>`
    : ''

  const bodyHtml = `
    <p style="margin:0 0 10px;font-size:16px;line-height:1.55;color:#0f172a;">Merhaba ${safeName},</p>
    <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#334155;">Müvekkil Kasa Defteri Web Tabanlı demo erişiminiz <strong>7 gün</strong> boyunca aktif edilmiştir.</p>
    ${mailBadge('Demo erişimi aktif', 'green')}
    ${mailInfoTable(rows)}
    ${loginButton}
    ${woontegraBlock}
    <p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#64748b;">Demo süreniz dolduğunda satın alma veya süre uzatma için Woontegra ile iletişime geçebilirsiniz.</p>`

  const textBody = [
    `Merhaba ${input.customerName},`,
    '',
    'Müvekkil Kasa Defteri Web Tabanlı demo erişiminiz 7 gün boyunca aktif edilmiştir.',
    '',
    `Ürün: ${input.productName}`,
    `Baro: ${input.barAssociation}`,
    `E-posta: ${input.ownerEmail}`,
    `Demo bitiş tarihi: ${endLabel}`,
    loginHref ? `Giriş / erişim adresi: ${loginHref}` : null,
    `Kullanıcı adı: ${loginUser}`,
    input.temporaryPassword?.trim() ? `Geçici şifre: ${input.temporaryPassword.trim()}` : null,
    `Lisans / erişim anahtarı: ${input.licenseKey}`,
    input.musteriNo?.trim() ? `Müşteri No: ${input.musteriNo.trim()}` : null,
    input.tenantSlug.trim() ? `Büro kodu: ${input.tenantSlug}` : null,
    input.woontegraAccountCreated && input.woontegraPlainPassword?.trim()
      ? `Woontegra hesap şifreniz: ${input.woontegraPlainPassword.trim()}`
      : null,
    '',
    'Demo süreniz dolduğunda satın alma veya süre uzatma için Woontegra ile iletişime geçebilirsiniz.',
    '',
    'Woontegra',
  ]
    .filter(Boolean)
    .join('\n')

  await dispatchMail({
    to: input.customerEmail,
    subject: 'Müvekkil Kasa Defteri demo erişiminiz oluşturuldu',
    text: textBody,
    html: mailWelcomeHtmlDocument({
      title: 'Demo erişiminiz hazır',
      bodyHtml,
      logoUrl,
    }),
  })
}

async function sendMkSaasDemoAdminNotification(input: {
  fullName: string
  phone: string
  email: string
  barAssociation: string
  note: string | null
  demoRef: string
  licenseEndDate: Date
  tenantId: string
  tenantSlug: string
  licenseKey: string
  loginUrl: string | null
}) {
  const config = await resolveMailConfig()
  const endLabel = formatMailDateTr(input.licenseEndDate.toISOString())
  const rows = [
    { label: 'Ad soyad', value: escapeMailHtml(input.fullName) },
    { label: 'Telefon', value: escapeMailHtml(input.phone), mono: true },
    {
      label: 'E-posta',
      value: `<a href="mailto:${escapeMailHtml(input.email)}" style="color:#2563eb;text-decoration:none;">${escapeMailHtml(input.email)}</a>`,
    },
    { label: 'Baro', value: escapeMailHtml(input.barAssociation) },
    { label: 'Demo bitiş', value: escapeMailHtml(endLabel) },
    { label: 'Demo ref', value: escapeMailHtml(input.demoRef), mono: true },
    { label: 'Tenant ID', value: escapeMailHtml(input.tenantId), mono: true },
    { label: 'Tenant slug', value: escapeMailHtml(input.tenantSlug), mono: true },
    { label: 'Lisans anahtarı', value: escapeMailHtml(input.licenseKey), mono: true },
  ]
  if (input.loginUrl?.trim()) {
    rows.push({ label: 'Giriş URL', value: escapeMailHtml(input.loginUrl.trim()) })
  }
  if (input.note?.trim()) {
    rows.push({ label: 'Not', value: escapeMailHtml(input.note.trim()) })
  }

  const bodyHtml = `
    <p style="margin:0 0 10px;font-size:15px;line-height:1.6;color:#334155;">Yeni Müvekkil Kasa SaaS demo talebi oluşturuldu.</p>
    ${mailInfoTable(rows)}`

  await config.transporter.sendMail({
    from: config.from,
    to: config.notifyTo,
    replyTo: input.email,
    subject: `MK SaaS demo talebi — ${input.fullName}`,
    text: [
      'Yeni Müvekkil Kasa SaaS demo talebi',
      '',
      `Ad soyad: ${input.fullName}`,
      `Telefon: ${input.phone}`,
      `E-posta: ${input.email}`,
      `Baro: ${input.barAssociation}`,
      `Demo bitiş: ${endLabel}`,
      `Demo ref: ${input.demoRef}`,
      `Tenant: ${input.tenantSlug} (${input.tenantId})`,
      `Lisans: ${input.licenseKey}`,
      input.note?.trim() ? `Not: ${input.note.trim()}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
    html: mailHtmlDocument('MK SaaS Demo Talebi', bodyHtml),
  })
}

export const mailService = {
  /** Panelden gönderilen kampanya e-postaları için: hazır HTML ile gönderim. */
  async sendCampaignMail(options: { to: string; subject: string; html: string; text: string; headers?: Record<string, string> }) {
    // Toplu e-postalar info@ hesabındaki takma adla (bilgi@) gider; programların e-postaları info@ ile kalır.
    const fromEmail = (process.env.CAMPAIGN_FROM_EMAIL || 'bilgi@woontegra.com').trim()
    await dispatchMail({ from: `"Woontegra" <${fromEmail}>`, replyTo: fromEmail, ...options })
  },

  /** E-posta şablonlarında kullanılan site logosu adresi. */
  async getMailLogoUrl(): Promise<string | null> {
    return resolveMailLogoUrl()
  },

  async sendPaidSaasDeliveryPendingMail(input: {
    customerName: string
    customerEmail: string
    orderNo: string
    productNames: string[]
    support: string
    loginHref: string | null
    reason?: string | null
  }) {
    return sendPaidSaasDeliveryPendingMail(input)
  },

  async sendMkSaasDemoCreatedMail(input: {
    customerName: string
    customerEmail: string
    barAssociation: string
    productName: string
    licenseEndDate: Date
    loginUrl: string | null
    licenseKey: string
    ownerEmail: string
    ownerUsername: string | null
    temporaryPassword: string | null
    tenantSlug: string
    musteriNo: string | null
    woontegraAccountCreated: boolean
    woontegraPlainPassword: string | null
  }) {
    return sendMkSaasDemoCreatedMail(input)
  },

  async sendMkSaasDemoAdminNotification(input: {
    fullName: string
    phone: string
    email: string
    barAssociation: string
    note: string | null
    demoRef: string
    licenseEndDate: Date
    tenantId: string
    tenantSlug: string
    licenseKey: string
    loginUrl: string | null
  }) {
    return sendMkSaasDemoAdminNotification(input)
  },

  async sendContactForm(data: {
    name: string
    email: string
    message: string
    phone?: string
    company?: string
  }) {
    const config = await resolveMailConfig()
    const phoneLine = data.phone?.trim()
      ? `<p><b>Telefon:</b> ${escapeHtml(data.phone.trim())}</p>`
      : ''
    const companyLine = data.company?.trim()
      ? `<p><b>Firma:</b> ${escapeHtml(data.company.trim())}</p>`
      : ''
    await config.transporter.sendMail({
      from: config.from,
      to: config.notifyTo,
      replyTo: data.email,
      subject: 'Yeni İletişim Formu',
      html: `
        <h2>Yeni İletişim Mesajı</h2>
        <p><b>Ad:</b> ${escapeHtml(data.name)}</p>
        <p><b>E-posta:</b> ${escapeHtml(data.email)}</p>
        ${phoneLine}
        ${companyLine}
        <p><b>Mesaj:</b></p>
        <p style="white-space:pre-wrap">${escapeHtml(data.message)}</p>
      `,
    })
  },

  async sendOfferForm(data: { name: string; email: string; phone: string; service: string; note?: string }) {
    const config = await resolveMailConfig()
    await config.transporter.sendMail({
      from: config.from,
      to: config.notifyTo,
      replyTo: data.email,
      subject: 'Yeni Teklif Talebi',
      html: `
        <h2>Yeni Teklif Talebi</h2>
        <p><b>Ad:</b> ${escapeHtml(data.name)}</p>
        <p><b>E-posta:</b> ${escapeHtml(data.email)}</p>
        <p><b>Telefon:</b> ${escapeHtml(data.phone)}</p>
        <p><b>Hizmet:</b> ${escapeHtml(data.service)}</p>
        <p><b>Not:</b> ${escapeHtml(data.note || 'Yok')}</p>
      `,
    })
  },

  async sendPaidDownloadOrder(data: {
    orderId: string
    customerName: string
    customerEmail: string
    orderNo: string
    lines: PaidOrderMailLine[]
  }): Promise<boolean> {
    const support = 'destek@woontegra.com'
    const safeName = escapeHtml(data.customerName)
    const safeOrder = escapeHtml(data.orderNo)
    const ordersPageHref = buildCustomerOrdersPageHref()

    const entries = data.lines.filter((x) => x.downloadUrl?.trim())
    if (entries.length === 0) {
      console.warn('[mail] sendPaidDownloadOrder skipped: no delivery lines', { orderNo: data.orderNo })
      return false
    }

    const saasLines = entries.filter(isSaasMailLine)
    const desktopLines = entries.filter((l) => !l.downloadUrl.startsWith('saas:'))

    for (const l of desktopLines) {
      if (l.downloadUrl.startsWith('license:')) continue
      if (!resolveDownloadSourceFromRawUrl(l.downloadUrl)) {
        console.error('[mail] sendPaidDownloadOrder: unresolved source after pre-check', {
          orderNo: data.orderNo,
          productName: l.productName,
        })
        return false
      }
    }

    if (saasLines.length > 0 && desktopLines.length === 0) {
      await sendPaidSaasOnlyOrderMail({
        customerName: data.customerName,
        customerEmail: data.customerEmail,
        orderNo: data.orderNo,
        saasLines,
        support,
      })
      return true
    }

    const productSectionsHtml: string[] = []
    const productSectionsText: string[] = []

    for (const l of saasLines) {
      const section = buildSaasMailSectionHtml(l, data.orderNo)
      productSectionsHtml.push(section.html)
      productSectionsText.push(section.text)
    }

    for (const l of desktopLines) {
      const plainName = l.productName
      const licenseEntries: { licenseKey: string; activationPassword?: string }[] =
        l.licenses?.filter((x) => x.licenseKey?.trim()) ??
        (l.licenseKeys ?? []).filter((k) => k?.trim()).map((k) => ({ licenseKey: k }))

      const downloadHref = buildOrderDownloadMailHref({
        orderId: data.orderId,
        orderItemId: l.id,
        productId: l.productId,
        licenseId: l.licenseId,
      })

      const licenseRows: { label: string; value: string; mono?: boolean }[] = [
        { label: 'Program', value: escapeMailHtml(l.productName) },
      ]
      if (licenseEntries[0]?.licenseKey) {
        licenseRows.push({
          label: 'Lisans Anahtarı',
          value: escapeMailHtml(licenseEntries[0].licenseKey),
          mono: true,
        })
      }
      if (licenseEntries[0]?.activationPassword) {
        licenseRows.push({
          label: 'Aktivasyon Şifresi',
          value: escapeMailHtml(licenseEntries[0].activationPassword),
          mono: true,
        })
      }
      for (const fact of l.deliveryFacts ?? []) {
        const label = fact.label.trim()
        const value = fact.value.trim()
        if (!label || !value) continue
        licenseRows.push({ label, value: escapeMailHtml(value) })
      }

      const licenseTable =
        licenseRows.length > 1
          ? mailInfoTable(licenseRows)
          : `<p style="margin:0 0 12px;font-size:14px;color:#475569;">${escapeMailHtml(l.productName)}</p>`

      const windowsInstallerUrl = resolveBilirkisiWindowsPurchaseInstallerUrl(
        l.downloadUrl,
        l.windowsInstallerUrl,
      )
      const windowsInstaller = l.purchaseInstaller
        ? bhPurchaseInstallerMail(l.purchaseInstaller)
        : windowsInstallerUrl
          ? bhWindowsPurchaseInstallerMail(windowsInstallerUrl)
          : null
      const fileBlock = windowsInstaller
        ? windowsInstaller.html
        : l.downloadUrl.startsWith('license:')
          ? `<p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#475569;">Kurulum dosyası hazır olduğunda hesabınızdaki siparişten indirilebilir.</p>`
          : `<h3 style="margin:20px 0 8px;font-size:15px;color:#0f172a;">Program dosyası</h3>
          ${mailDownloadButton(downloadHref, 'Programı İndir')}
          <p style="margin:8px 0 0;font-size:13px;line-height:1.6;color:#64748b;">İndirme bağlantısı ödeme onayınıza özel oluşturulmuştur. Linki üçüncü kişilerle paylaşmayınız.</p>`

      productSectionsHtml.push(`
        <div style="margin-bottom:28px;padding-bottom:24px;border-bottom:1px solid #e2e8f0;">
          ${licenseTable}
          ${fileBlock}
        </div>`)

      const textLicense =
        licenseEntries.length > 0
          ? licenseEntries
              .map((entry) => {
                const parts = [`Program: ${plainName}`, `Lisans anahtarı: ${entry.licenseKey}`]
                if (entry.activationPassword) parts.push(`Aktivasyon şifresi: ${entry.activationPassword}`)
                return parts.join('\n')
              })
              .join('\n')
          : `Program: ${plainName}`
      const factLines = (l.deliveryFacts ?? [])
        .filter((fact) => fact.label.trim() && fact.value.trim())
        .map((fact) => `${fact.label.trim()}: ${fact.value.trim()}`)
      const textLicenseWithFacts = factLines.length > 0 ? `${textLicense}\n${factLines.join('\n')}` : textLicense

      productSectionsText.push(
        windowsInstaller
          ? `${textLicenseWithFacts}\n${windowsInstaller.text}`
          : l.downloadUrl.startsWith('license:')
            ? `${textLicenseWithFacts}\nKurulum dosyası hazır olduğunda hesabınızdaki siparişten indirilebilir.`
            : `${textLicenseWithFacts}\nProgramı İndir: ${downloadHref}\n(İndirme bağlantısı ödeme onayınıza özeldir.)`,
      )
    }

    if (productSectionsHtml.length === 0) {
      console.warn('[mail] sendPaidDownloadOrder skipped: no renderable lines', { orderNo: data.orderNo })
      return false
    }

    const hasDesktopLicenseMail = desktopLines.some(
      (l) => (l.licenses?.length ?? 0) > 0 || (l.licenseKeys?.length ?? 0) > 0,
    )
    const hasDesktop = desktopLines.length > 0
    const subject = hasDesktopLicenseMail
      ? 'Woontegra Lisans ve Kurulum Bilgileri'
      : hasDesktop
        ? `Siparişiniz onaylandı — ${data.orderNo}`
        : `Müvekkil Kasa üyeliğiniz aktif edildi — ${data.orderNo}`

    const introHtml = hasDesktop
      ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Sayın ${safeName},</p>
      <p style="margin:0 0 20px;font-size:15px;line-height:1.6;">Satın aldığınız program için lisans ve kurulum bilgileriniz aşağıdadır. Sipariş numaranız: <strong>${safeOrder}</strong></p>`
      : `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Merhaba ${safeName},</p>
      <p style="margin:0 0 20px;font-size:15px;line-height:1.6;">Müvekkil Kasa Defteri web tabanlı hesabınız başarıyla oluşturuldu. Sipariş numaranız: <strong>${safeOrder}</strong></p>`

    const installSection = hasDesktop ? buildDesktopInstallSectionHtml(ordersPageHref) : ''

    const bodyHtml = `
      ${introHtml}
      ${productSectionsHtml.join('')}
      ${installSection}
      <p style="margin:16px 0 0;font-size:14px;line-height:1.6;">Destek: <a href="mailto:${support}" style="color:#2563eb;text-decoration:none;">${support}</a></p>
    `

    const textIntro = hasDesktop
      ? [
          `Sayın ${data.customerName},`,
          '',
          'Satın aldığınız program için lisans ve kurulum bilgileriniz aşağıdadır.',
          `Sipariş numaranız: ${data.orderNo}`,
        ]
      : [
          `Merhaba ${data.customerName},`,
          '',
          'Müvekkil Kasa Defteri web tabanlı hesabınız başarıyla oluşturuldu.',
          `Sipariş numaranız: ${data.orderNo}`,
        ]

    const textBody = [
      ...textIntro,
      '',
      ...productSectionsText,
      ...(hasDesktop ? ['', ...DESKTOP_INSTALL_TEXT, '', `Alternatif: ${ordersPageHref}`] : []),
      '',
      `Destek: ${support}`,
      '',
      'İyi çalışmalar,',
      'Woontegra',
    ].join('\n')

    const docTitle = hasDesktop ? 'Woontegra Lisans ve Kurulum Bilgileri' : 'Müvekkil Kasa üyeliğiniz aktif edildi'

    await dispatchMail({
      to: data.customerEmail,
      subject,
      text: textBody,
      html: mailHtmlDocument(docTitle, bodyHtml),
    })
    return true
  },

  /** Yeni sipariş — admin / iletişim e-postasına bildirim */
  async sendNewOrderAdminNotification(data: {
    orderNo: string
    customerName: string
    customerEmail: string
    customerPhone?: string | null
    total: number
    currency: string
    paymentProvider: string
    paymentConfirmed?: boolean
    items: { productName: string; quantity: number; total: number }[]
  }) {
    if (shouldDeferPaytrAdminMailUntilPaid(data.paymentProvider, data.paymentConfirmed)) {
      console.info('[mail] PayTR admin bildirimi atlandı (ödeme onaylanmadan gönderilmez)', {
        orderNo: data.orderNo,
        paymentProvider: data.paymentProvider,
      })
      return
    }

    const config = await resolveMailConfig()
    const amount = `${data.total.toFixed(2)} ${data.currency}`
    const paymentLabel =
      data.paymentProvider === 'BANK_TRANSFER'
        ? 'Havale / EFT'
        : data.paymentProvider === 'PAYTR'
          ? data.paymentConfirmed
            ? 'Kart (PayTR) — ödeme alındı'
            : 'Kart (PayTR)'
          : data.paymentProvider
    const paymentBadge =
      data.paymentProvider === 'BANK_TRANSFER'
        ? mailBadge('Havale / EFT — onay bekliyor', 'amber')
        : data.paymentProvider === 'PAYTR' && data.paymentConfirmed
          ? mailBadge(paymentLabel, 'green')
          : mailBadge(paymentLabel, 'blue')

    const itemsRows = data.items
      .map(
        (i) =>
          `<tr>
            <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">${escapeHtml(i.productName)}</td>
            <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-size:14px;text-align:center;color:#475569;">${i.quantity}</td>
            <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-size:14px;text-align:right;font-weight:600;color:#0f172a;">${escapeHtml(i.total.toFixed(2))} ${escapeHtml(data.currency)}</td>
          </tr>`,
      )
      .join('')

    const infoRows = [
      { label: 'Sipariş no', value: escapeMailHtml(data.orderNo), mono: true },
      { label: 'Müşteri', value: escapeMailHtml(data.customerName) },
      {
        label: 'E-posta',
        value: `<a href="mailto:${escapeMailHtml(data.customerEmail)}" style="color:#2563eb;text-decoration:none;">${escapeMailHtml(data.customerEmail)}</a>`,
      },
    ]
    if (data.customerPhone?.trim()) {
      infoRows.push({ label: 'Telefon', value: escapeMailHtml(data.customerPhone.trim()), mono: true })
    }
    infoRows.push(
      { label: 'Toplam tutar', value: `<strong style="font-size:16px;color:#1d4ed8;">${escapeMailHtml(amount)}</strong>` },
      { label: 'Ödeme yöntemi', value: paymentBadge },
    )

    const bodyHtml = `
      <p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#334155;">${
        data.paymentConfirmed
          ? 'Kart ödemesi alındı. Sipariş detayları aşağıdadır.'
          : 'Yeni bir sipariş alındı. Detaylar aşağıdadır.'
      }</p>
      ${mailInfoTable(infoRows)}
      <h3 style="margin:20px 0 10px;font-size:15px;color:#0f172a;">Sipariş kalemleri</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#f8fafc;">
            <th style="padding:10px 12px;text-align:left;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;">Ürün</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;">Adet</th>
            <th style="padding:10px 12px;text-align:right;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;">Tutar</th>
          </tr>
        </thead>
        <tbody>${itemsRows}</tbody>
      </table>
      ${
        data.paymentProvider === 'BANK_TRANSFER'
          ? `<p style="margin:16px 0 0;padding:12px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;font-size:13px;line-height:1.5;color:#92400e;">Havale/EFT siparişi — ödeme gelince admin panelden onaylayın; onay sonrası müşteriye lisans ve indirme maili gider.</p>`
          : ''
      }
    `

    await config.transporter.sendMail({
      from: config.from,
      to: config.notifyTo,
      replyTo: data.customerEmail,
      subject: data.paymentConfirmed
        ? `Ödemesi alınan sipariş — ${data.orderNo}`
        : `Yeni sipariş — ${data.orderNo}`,
      text: [
        data.paymentConfirmed ? 'Kart ödemesi alındı.' : 'Yeni sipariş alındı.',
        '',
        `Sipariş no: ${data.orderNo}`,
        `Müşteri: ${data.customerName}`,
        `E-posta: ${data.customerEmail}`,
        ...(data.customerPhone?.trim() ? [`Telefon: ${data.customerPhone.trim()}`] : []),
        `Tutar: ${amount}`,
        `Ödeme: ${paymentLabel}`,
        '',
        'Ürünler:',
        ...data.items.map((i) => `- ${i.productName} × ${i.quantity} — ${i.total.toFixed(2)} ${data.currency}`),
      ].join('\n'),
      html: mailHtmlDocument(data.paymentConfirmed ? 'Ödemesi Alınan Sipariş' : 'Yeni Sipariş', bodyHtml),
    })
  },

  async sendBankTransferOrderCreated(data: {
    customerName: string
    customerEmail: string
    productName?: string | null
    packageLabel?: string | null
    includeActivationNote?: boolean
    info: {
      bankName: string
      accountHolder: string
      iban: string
      ibanCompact: string
      branchName?: string | null
      accountNumber?: string | null
      instructions?: string | null
      paymentReference: string
      orderTotal: number
      currency: string
      amountFormatted: string
    }
  }) {
    const i = data.info
    const mail = buildBankTransferReceivedMail({
      customerName: data.customerName,
      orderNo: i.paymentReference,
      amountFormatted: i.amountFormatted,
      bankName: i.bankName,
      accountHolder: i.accountHolder,
      iban: i.iban,
      productName: data.productName,
      packageLabel: data.packageLabel,
      branchName: i.branchName,
      accountNumber: i.accountNumber,
      instructions: i.instructions,
      includeActivationNote: data.includeActivationNote,
    })
    await dispatchMail({
      to: data.customerEmail,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    })
  },

  async sendBilirkisiSubscriptionActivated(data: {
    customerName: string
    customerEmail: string
    orderNo: string
    productName: string
    packageLabel: string
    amountFormatted: string
  }) {
    const mail = buildBilirkisiSubscriptionActivatedMail({
      customerName: data.customerName,
      orderNo: data.orderNo,
      productName: data.productName,
      packageLabel: data.packageLabel,
      amountFormatted: data.amountFormatted,
    })
    await dispatchMail({
      to: data.customerEmail,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    })
  },

  async sendBilirkisiDesktopInstallerMail(data: {
    customerName: string
    customerEmail: string
    platformLabel: string
    downloadUrl: string
  }) {
    const mail = buildBilirkisiDesktopDemoApplicationMail({
      customerName: data.customerName,
      platformLabel: data.platformLabel,
      downloadUrl: data.downloadUrl,
    })
    await dispatchMail({
      to: data.customerEmail,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    })
  },

  async sendBilirkisiDesktopTrialMail(data: {
    customerName: string
    customerEmail: string
    platformLabel: string
    trialDays: number
    expiresAt: string
    downloadUrl: string
  }) {
    const safeName = escapeHtml(data.customerName)
    const safePlatform = escapeHtml(data.platformLabel)
    const safeUrl = escapeHtml(data.downloadUrl)
    const expiresLabel = escapeHtml(
      new Date(data.expiresAt).toLocaleString('tr-TR', { dateStyle: 'long', timeStyle: 'short' }),
    )
    const subject = `Bilirkişi Hesap ${data.platformLabel} deneme lisansınız`
    const text = [
      `Merhaba ${data.customerName},`,
      '',
      `Bilirkişi Hesap ${data.platformLabel} denemeniz ${data.trialDays} gün süreyle oluşturuldu.`,
      `Bitiş: ${new Date(data.expiresAt).toLocaleString('tr-TR', { dateStyle: 'long', timeStyle: 'short' })}`,
      '',
      'Kurulumu İndir:',
      data.downloadUrl,
      '',
      'Woontegra',
    ].join('\n')
    const html = mailHtmlDocument(
      'Bilirkişi Hesap',
      `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Merhaba ${safeName},</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Bilirkişi Hesap ${safePlatform} denemeniz ${data.trialDays} gün süreyle oluşturuldu. Bitiş: ${expiresLabel}.</p>
      ${mailDownloadButton(data.downloadUrl, 'Kurulumu İndir')}
      <p style="margin:16px 0 0;font-size:13px;line-height:1.6;word-break:break-all;"><a href="${safeUrl}" style="color:#2563eb;text-decoration:none;">${safeUrl}</a></p>`,
    )
    await dispatchMail({
      to: data.customerEmail,
      subject,
      text,
      html,
    })
  },

  async sendDesktopLicenseMail(data: {
    customerName: string
    customerEmail: string
    productName: string
    downloadUrl: string | null
    licenseKey: string
    activationPassword?: string
    orderNo?: string | null
    orderId?: string | null
    orderItemId?: string | null
    licenseId?: string | null
    productId?: string | null
  }) {
    const support = 'destek@woontegra.com'
    const safeName = escapeHtml(data.customerName)
    const safeProduct = escapeHtml(data.productName)
    const safeKey = escapeHtml(data.licenseKey)
    const ordersPageHref = buildCustomerOrdersPageHref()

    const licenseRows = [
      { label: 'Program', value: safeProduct },
      { label: 'Lisans Anahtarı', value: safeKey, mono: true as const },
    ]
    if (data.activationPassword) {
      licenseRows.push({
        label: 'Aktivasyon Şifresi',
        value: escapeMailHtml(data.activationPassword),
        mono: true as const,
      })
    }

    let downloadSectionHtml = ''
    let downloadText = ''
    const orderId = data.orderId ?? data.licenseId ?? null
    const orderItemId = data.orderItemId ?? data.licenseId ?? null
    if (orderId && orderItemId && resolveDownloadSourceFromRawUrl(data.downloadUrl)) {
      const href = buildOrderDownloadMailHref({
        orderId,
        orderItemId,
        productId: data.productId ?? undefined,
        licenseId: data.licenseId ?? undefined,
      })
      downloadSectionHtml = `
        <h3 style="margin:20px 0 8px;font-size:15px;color:#0f172a;">Program dosyası</h3>
        ${mailDownloadButton(href, 'Programı İndir')}
        <p style="margin:8px 0 0;font-size:13px;line-height:1.6;color:#64748b;">İndirme bağlantınız ödeme onayınıza özel oluşturulmuştur. Bağlantı çalışmazsa Woontegra hesabınızdan sipariş detayına girerek programı indirebilirsiniz.</p>`
      downloadText = `Programı İndir: ${href}`
    }

    const orderLine = data.orderNo
      ? `<p style="margin:0 0 16px;font-size:14px;color:#475569;">Sipariş numaranız: <strong>${escapeHtml(data.orderNo)}</strong></p>`
      : ''
    const orderText = data.orderNo ? `Sipariş numaranız: ${data.orderNo}\n` : ''

    const passText = data.activationPassword
      ? `Aktivasyon şifresi: ${data.activationPassword}`
      : 'Aktivasyon şifreniz daha önce iletilmiştir.'

    const installHtml = `<ol style="margin:12px 0 0;padding-left:20px;line-height:1.7;color:#334155;font-size:14px;">
      <li>Programı indirin ve kurun.</li>
      <li>Programı ilk açtığınızda lisans aktivasyon ekranı gelecektir.</li>
      <li>Lisans anahtarınızı ve aktivasyon şifrenizi girin.</li>
      <li>Aktivasyon tamamlandıktan sonra programı kullanmaya başlayabilirsiniz.</li>
    </ol>`

    const bodyHtml = `
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Sayın ${safeName},</p>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Satın aldığınız <strong>${safeProduct}</strong> için lisans ve kurulum bilgileriniz aşağıdadır.</p>
      ${orderLine}
      ${mailInfoTable(licenseRows)}
      ${downloadSectionHtml}
      <h3 style="margin:20px 0 8px;font-size:15px;color:#0f172a;">Kurulum</h3>
      ${installHtml}
      <p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:#64748b;">Bağlantı çalışmazsa <a href="${escapeHtml(ordersPageHref)}" style="color:#2563eb;text-decoration:none;">Hesabım &gt; Siparişlerim</a> bölümünden programınızı indirebilirsiniz.</p>
      <p style="margin:16px 0 0;font-size:14px;line-height:1.6;">Destek: <a href="mailto:${support}" style="color:#2563eb;text-decoration:none;">${support}</a></p>
    `

    const textBody = [
      `Sayın ${data.customerName},`,
      '',
      `Satın aldığınız ${data.productName} için lisans ve kurulum bilgileriniz aşağıdadır.`,
      orderText,
      `Lisans anahtarı: ${data.licenseKey}`,
      passText,
      downloadText,
      '',
      'Kurulum:',
      '1. Programı indirin ve kurun.',
      '2. Lisans aktivasyon ekranında bilgilerinizi girin.',
      '3. Programı kullanmaya başlayın.',
      '',
      `Alternatif: ${ordersPageHref}`,
      '',
      `Destek: ${support}`,
      '',
      'İyi çalışmalar,',
      'Woontegra',
    ]
      .filter(Boolean)
      .join('\n')

    await dispatchMail({
      to: data.customerEmail,
      subject: 'Woontegra Lisans ve Kurulum Bilgileri',
      text: textBody,
      html: mailHtmlDocument('Woontegra Lisans ve Kurulum Bilgileri', bodyHtml),
    })
  },

  /** Havale/EFT admin onayı — teslimat e-postasından bağımsız kısa bilgilendirme (hata yutulur). */
  async sendBankTransferPaymentApproved(data: {
    customerName: string
    customerEmail: string
    orderNo: string
    messageLines: string[]
  }) {
    const safeName = escapeHtml(data.customerName)
    const safeOrder = escapeHtml(data.orderNo)
    const lines = data.messageLines.map((t) => `<p>${escapeHtml(t)}</p>`).join('')
    await dispatchMail({
      to: data.customerEmail,
      subject: `Ödemeniz onaylandı — ${data.orderNo}`,
      html: `
        <p>Merhaba ${safeName},</p>
        <p>Havale/EFT ödemeniz sipariş numarası <b>${safeOrder}</b> için onaylandı.</p>
        ${lines}
        <p>Sorularınız için: <a href="mailto:info@woontegra.com">info@woontegra.com</a></p>
        <p>İyi çalışmalar,<br/>Woontegra</p>
      `,
    })
  },

  /** Yeni müşteri kaydı — hoş geldin e-postası (kayıt sırasında belirlenen giriş bilgileri) */
  async sendCustomerWelcomeEmail(data: {
    customerName: string
    customerEmail: string
    plainPassword: string
  }) {
    const pub = await settingsService.getPublic()
    const support = String(pub.contactEmail || 'info@woontegra.com').trim() || 'info@woontegra.com'
    const phone = String(pub.contactPhone || '').trim()
    const address = String(pub.contactAddress || '').trim()
    const logoUrl = await resolveMailLogoUrl()
    const safeName = escapeMailHtml(data.customerName.trim() || 'Müşterimiz')
    const loginHref = buildCustomerLoginPageHref()
    const ordersHref = buildCustomerOrdersPageHref()
    const membershipsHref = buildCustomerMembershipsPageHref()

    const bodyHtml = `
      <p style="margin:0 0 10px;font-size:16px;line-height:1.55;color:#0f172a;">Merhaba ${safeName},</p>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#334155;">Woontegra müşteri hesabınız başarıyla oluşturuldu. Aşağıdaki giriş bilgileriyle hesabınıza giriş yapabilirsiniz.</p>
      ${mailCredentialsCard([
        { label: 'Giriş adresi', value: loginHref },
        { label: 'E-posta', value: data.customerEmail.trim() },
        { label: 'Şifre', value: data.plainPassword, highlight: true },
      ])}
      ${mailActionButton(loginHref, 'Hesabıma Giriş Yap', '#0f766e')}
      <p style="margin:0 0 6px;font-size:13px;line-height:1.6;color:#64748b;">Şifrenizi daha sonra hesabınızdan değiştirebilirsiniz. Şifrenizi unutursanız giriş sayfasındaki &ldquo;Şifremi Unuttum&rdquo; adımından yeni şifre oluşturabilirsiniz.</p>
      <p style="margin:18px 0 8px;font-size:14px;font-weight:600;color:#0f172a;">Hızlı erişim</p>
      ${mailLinkCards([
        { label: 'Siparişlerim', href: ordersHref, description: 'Sipariş geçmişinizi ve teslimat durumunu görüntüleyin.' },
        { label: 'Üyeliklerim', href: membershipsHref, description: 'Web tabanlı ürün aboneliklerinizi yönetin.' },
        { label: 'Destek', href: `mailto:${support}`, description: support },
      ])}
    `

    const footerParts = [
      'Bu e-posta Woontegra müşteri hesabı sistemi tarafından otomatik gönderilmiştir.',
      `<a href="mailto:${escapeMailHtml(support)}" style="color:#0f766e;text-decoration:none;">${escapeMailHtml(support)}</a>`,
    ]
    if (phone) footerParts.push(escapeMailHtml(phone))
    if (address) footerParts.push(escapeMailHtml(address))

    const footerHtml = `<p style="margin:0;font-size:12px;line-height:1.7;color:#64748b;">${footerParts.join('<br/>')}</p>`

    const textBody = [
      `Merhaba ${data.customerName.trim() || 'Müşterimiz'},`,
      '',
      'Woontegra müşteri hesabınız başarıyla oluşturuldu. Aşağıdaki giriş bilgileriyle hesabınıza giriş yapabilirsiniz.',
      '',
      'Giriş bilgileriniz:',
      `Giriş adresi: ${loginHref}`,
      `E-posta: ${data.customerEmail.trim()}`,
      `Şifre: ${data.plainPassword}`,
      '',
      'Şifrenizi daha sonra hesabınızdan değiştirebilirsiniz. Şifrenizi unutursanız giriş sayfasındaki "Şifremi Unuttum" adımından yeni şifre oluşturabilirsiniz.',
      '',
      `Hesabıma giriş: ${loginHref}`,
      `Siparişlerim: ${ordersHref}`,
      `Üyeliklerim: ${membershipsHref}`,
      `Destek: ${support}`,
      '',
      'İyi günler,',
      'Woontegra',
    ].join('\n')

    await dispatchMail({
      to: data.customerEmail,
      subject: 'Woontegra hesabınız oluşturuldu',
      text: textBody,
      html: mailWelcomeHtmlDocument({
        title: 'Woontegra hesabınız oluşturuldu',
        bodyHtml,
        logoUrl,
        footerHtml,
      }),
    })
  },

  /** Yeni müşteri kaydı — yönetici bildirimi. Şifre içermez. */
  async sendCustomerRegistrationAdminNotification(data: {
    customerName: string
    customerEmail: string
    registeredAt: Date
  }) {
    const mail = buildCustomerRegistrationAdminMail(data)
    await dispatchMail({
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    })
  },

  async sendCustomerPasswordResetEmail(data: {
    customerName: string
    customerEmail: string
    plainToken: string
    expiresMinutes: number
  }) {
    const logoUrl = await resolveMailLogoUrl()
    const safeName = escapeMailHtml(data.customerName.trim() || 'Müşterimiz')
    const resetHref = buildCustomerPasswordResetHref(data.plainToken)
    const expiresLabel = `${data.expiresMinutes} dakika`

    const bodyHtml = `
      <p style="margin:0 0 10px;font-size:16px;line-height:1.55;color:#0f172a;">Merhaba ${safeName},</p>
      <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#334155;">Şifrenizi sıfırlamak için aşağıdaki butona tıklayın.</p>
      ${mailActionButton(resetHref, 'Şifremi sıfırla', '#059669')}
      <p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#475569;">Bu bağlantı <strong>${escapeMailHtml(expiresLabel)}</strong> geçerlidir.</p>
      <p style="margin:12px 0 0;font-size:13px;line-height:1.6;color:#64748b;">Bu işlemi siz başlatmadıysanız bu e-postayı dikkate almayın.</p>`

    const textBody = [
      `Merhaba ${data.customerName.trim() || 'Müşterimiz'},`,
      '',
      'Şifrenizi sıfırlamak için aşağıdaki bağlantıyı kullanın:',
      resetHref,
      '',
      `Bağlantı ${expiresLabel} geçerlidir.`,
      '',
      'Bu işlemi siz başlatmadıysanız bu e-postayı dikkate almayın.',
      '',
      'Woontegra',
    ].join('\n')

    await dispatchMail({
      to: data.customerEmail,
      subject: 'Woontegra hesabınız için şifre sıfırlama',
      text: textBody,
      html: mailWelcomeHtmlDocument({
        title: 'Şifre sıfırlama',
        bodyHtml,
        logoUrl,
      }),
    })
  },
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

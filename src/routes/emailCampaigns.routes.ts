import { Router, type Request, type Response } from 'express'
import { authMiddleware, adminOnly } from '../middleware/auth.middleware'
import { getClientIp } from '../lib/clientIp'
import { mailService } from '../services/mail.service'
import {
  AUDIENCES,
  cancelCampaign,
  createCampaign,
  grantMarketingConsent,
  listCampaigns,
  listConsentRecords,
  listContacts,
  renderCampaignMail,
  revokeMarketingConsent,
  selectRecipients,
  verifyUnsubscribe,
  type CampaignKind,
} from '../services/emailCampaigns.service'

export const emailCampaignsRoutes = Router()

function fail(res: Response, err: unknown, fallback: string) {
  const e = err as Error & { status?: number }
  console.error('[email-campaign]', e)
  return res.status(e.status ?? 500).json({ success: false, message: e.message || fallback })
}

function readCampaignBody(req: Request) {
  const b = (req.body ?? {}) as Record<string, unknown>
  const kind = (['marketing', 'info', 'survey'].includes(String(b.kind)) ? String(b.kind) : 'marketing') as CampaignKind
  return {
    kind,
    subject: String(b.subject ?? '').trim(),
    body: String(b.body ?? ''),
    couponCode: String(b.couponCode ?? '').trim() || null,
    ctaLabel: String(b.ctaLabel ?? '').trim() || null,
    ctaUrl: String(b.ctaUrl ?? '').trim() || null,
    audience: String(b.audience ?? 'consented'),
    onlyConsented: b.onlyConsented !== false,
  }
}

/* Herkese açık: kampanya izni ve abonelikten çıkış */
emailCampaignsRoutes.post('/public/marketing-consent', async (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>
    await grantMarketingConsent({
      email: String(b.email ?? ''),
      source: String(b.source ?? 'site'),
      consentText: String(b.consentText ?? ''),
      ip: getClientIp(req),
    })
  } catch (err) {
    console.error('[marketing-consent]', err)
  }
  return res.status(204).end()
})

emailCampaignsRoutes.post('/public/unsubscribe', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const email = verifyUnsubscribe(String(b.e ?? ''), String(b.t ?? ''))
  if (!email) return res.status(400).json({ success: false, message: 'Bağlantı geçersiz.' })
  try {
    await revokeMarketingConsent(email)
    return res.json({ success: true, data: { email } })
  } catch (err) {
    return fail(res, err, 'İşlem yapılamadı')
  }
})

/* Panel */
const admin = [authMiddleware, adminOnly]

emailCampaignsRoutes.get('/admin/email/contacts', ...admin, async (_req: Request, res: Response) => {
  try {
    const contacts = await listContacts()
    const audiences = Object.entries(AUDIENCES).map(([id, a]) => {
      const all = selectRecipients(contacts, id, false)
      return { id, label: a.label, total: all.length, consented: all.filter((c) => c.consent === 'granted').length }
    })
    return res.json({ success: true, data: { contacts, audiences } })
  } catch (err) {
    return fail(res, err, 'Alıcı listesi alınamadı')
  }
})

emailCampaignsRoutes.get('/admin/email/consents', ...admin, async (_req: Request, res: Response) => {
  try {
    return res.json({ success: true, data: await listConsentRecords() })
  } catch (err) {
    return fail(res, err, 'İleti onayları alınamadı')
  }
})

emailCampaignsRoutes.get('/admin/email/campaigns', ...admin, async (_req: Request, res: Response) => {
  try {
    return res.json({ success: true, data: await listCampaigns() })
  } catch (err) {
    return fail(res, err, 'Kampanyalar alınamadı')
  }
})

emailCampaignsRoutes.post('/admin/email/campaigns', ...admin, async (req: Request, res: Response) => {
  const input = readCampaignBody(req)
  if (!input.subject || !input.body.trim()) {
    return res.status(400).json({ success: false, message: 'Konu ve metin zorunludur.' })
  }
  try {
    return res.json({ success: true, data: await createCampaign(input) })
  } catch (err) {
    return fail(res, err, 'Kampanya başlatılamadı')
  }
})

emailCampaignsRoutes.post('/admin/email/campaigns/:id/cancel', ...admin, async (req: Request, res: Response) => {
  try {
    await cancelCampaign(String(req.params.id))
    return res.json({ success: true })
  } catch (err) {
    return fail(res, err, 'Durdurulamadı')
  }
})

emailCampaignsRoutes.post('/admin/email/preview', ...admin, async (req: Request, res: Response) => {
  const input = readCampaignBody(req)
  try {
    const mail = await renderCampaignMail({ ...input, name: 'Ahmet Yılmaz', email: 'ornek@woontegra.com' })
    return res.json({ success: true, data: { subject: mail.subject, html: mail.html } })
  } catch (err) {
    return fail(res, err, 'Önizleme oluşturulamadı')
  }
})

emailCampaignsRoutes.post('/admin/email/test', ...admin, async (req: Request, res: Response) => {
  const input = readCampaignBody(req)
  const to = String((req.body ?? {}).to ?? '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({ success: false, message: 'Geçerli bir test e-posta adresi girin.' })
  }
  try {
    const mail = await renderCampaignMail({ ...input, name: 'Test', email: to })
    await mailService.sendCampaignMail({ to, ...mail, subject: `[TEST] ${mail.subject}` })
    return res.json({ success: true })
  } catch (err) {
    return fail(res, err, 'Test e-postası gönderilemedi')
  }
})

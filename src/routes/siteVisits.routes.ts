import { Router, type Request, type Response } from 'express'
import { authMiddleware, adminOnly } from '../middleware/auth.middleware'
import { getClientIp } from '../lib/clientIp'
import { getSiteVisitStats, recordSiteVisit } from '../services/siteVisits.service'

export const siteVisitsRoutes = Router()

/** Sitedeki sayfa görüntüleme / canlı sinyal (herkese açık, kişisel veri saklamaz). */
siteVisitsRoutes.post('/public/visit', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { path?: unknown; heartbeat?: unknown }
    await recordSiteVisit({
      ip: getClientIp(req),
      userAgent: String(req.headers['user-agent'] ?? '').slice(0, 400),
      path: typeof body.path === 'string' ? body.path : '/',
      heartbeat: body.heartbeat === true,
    })
  } catch (err) {
    console.error('[site-visit] kaydedilemedi', err)
  }
  return res.status(204).end()
})

siteVisitsRoutes.get('/admin/visitor-stats', authMiddleware, adminOnly, async (req: Request, res: Response) => {
  try {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined
    const to = typeof req.query.to === 'string' ? req.query.to : undefined
    return res.json({ success: true, data: await getSiteVisitStats({ from, to }) })
  } catch (err) {
    console.error('[site-visit] istatistik okunamadı', err)
    return res.status(500).json({ success: false, message: 'Ziyaretçi bilgisi alınamadı' })
  }
})

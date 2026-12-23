import { Router, type Request, type Response } from 'express'
import { getPublicCampaignLink } from '../services/coupons.service'

/** Kampanya linkleri (/k/KOD): kuruma özel indirimin hangi programlarda geçerli olduğunu döner. */
export const campaignLinksPublicRoutes = Router()

campaignLinksPublicRoutes.get('/campaign-links/:code', async (req: Request, res: Response) => {
  try {
    const data = await getPublicCampaignLink(String(req.params.code ?? ''))
    if (!data) return res.status(404).json({ success: false, message: 'Kampanya bulunamadı veya süresi doldu' })
    return res.json({ success: true, data })
  } catch (err) {
    console.error('[campaign-link]', err)
    return res.status(500).json({ success: false, message: 'Kampanya bilgisi alınamadı' })
  }
})

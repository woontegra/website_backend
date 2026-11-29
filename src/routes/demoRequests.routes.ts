import { randomUUID } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { authMiddleware, adminOnly } from '../middleware/auth.middleware'
import { prisma } from '../lib/prisma'

/** Demo talebinin panel için kopyasını saklar. Hata olursa sessizce geçer (asıl talebi etkilemez). */
export async function saveDemoRequestCopy(input: {
  product: string
  fullName: string
  email: string
  phone?: string | null
  organization?: string | null
  city?: string | null
}) {
  try {
    await prisma.$executeRaw`
      INSERT INTO "DemoRequest" ("id", "product", "fullName", "email", "phone", "organization", "city", "createdAt")
      VALUES (${randomUUID()}, ${input.product}, ${input.fullName.slice(0, 200)}, ${input.email.slice(0, 200)},
              ${input.phone?.slice(0, 50) ?? null}, ${input.organization?.slice(0, 200) ?? null},
              ${input.city?.slice(0, 100) ?? null}, NOW())
    `
  } catch (err) {
    console.error('[demo-request] kopya kaydedilemedi', err)
  }
}

export const demoRequestsRoutes = Router()

demoRequestsRoutes.get('/admin/demo-requests', authMiddleware, adminOnly, async (req: Request, res: Response) => {
  try {
    const product = typeof req.query.product === 'string' ? req.query.product.slice(0, 40) : 'koopplus'
    const rows = await prisma.$queryRaw<
      {
        id: string
        fullName: string
        email: string
        phone: string | null
        organization: string | null
        city: string | null
        createdAt: Date
      }[]
    >`
      SELECT "id", "fullName", "email", "phone", "organization", "city", "createdAt"
      FROM "DemoRequest"
      WHERE "product" = ${product}
      ORDER BY "createdAt" DESC
      LIMIT 1000
    `
    return res.json({
      success: true,
      data: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    })
  } catch (err) {
    console.error('[demo-request] liste okunamadı', err)
    return res.status(500).json({ success: false, message: 'Demo talepleri alınamadı' })
  }
})

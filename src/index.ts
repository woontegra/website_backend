import 'dotenv/config'
import './types/express-request-customer'
// Railway: DATABASE_URL referansı yoksa PGHOST/PGUSER/… ile URL üret (scripts/resolve-database-url.cjs)
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('../scripts/resolve-database-url.cjs').applyToProcessEnv()

import path from 'path'
import express from 'express'
import { getR2ConfigStatus } from './lib/r2.client'
import { getVercelBlobConfigStatus } from './lib/vercelBlob.client'
import { isLicenseServerConfigured } from './services/woontegraLicenseServer.client'
import cors from 'cors'
import helmet from 'helmet'
import { createGlobalRateLimiter } from './middleware/rateLimit.middleware'
import { authRoutes } from './routes/auth.routes'
import { usersRoutes } from './routes/users.routes'
import { contactsRoutes } from './routes/contacts.routes'
import { quotesRoutes } from './routes/quotes.routes'
import { projectsRoutes } from './routes/projects.routes'
import { supportRoutes } from './routes/support.routes'
import { blogRoutes } from './routes/blog.routes'
import { notificationsRoutes } from './routes/notifications.routes'
import { settingsRoutes } from './routes/settings.routes'
import { pagesRoutes } from './routes/pages.routes'
import { adminCmsRoutes } from './routes/admin.cms.routes'
import { menusPublicRoutes } from './routes/menus.public.routes'
import { servicesRoutes } from './routes/services.routes'
import { brandsRoutes } from './routes/brands.routes'
import { contactMessagesRoutes } from './routes/contact-messages.routes'
import pageContentRoutes from './routes/page-content.routes'
import mailRoutes from './routes/mail.routes'
import { downloadsPublicRoutes } from './routes/downloads.public.routes'
import { downloadsFreeRoutes } from './routes/downloads.free.routes'
import { cookiesPublicRoutes, cookiesAdminRoutes } from './routes/cookies.routes'
import { productsAdminRoutes } from './routes/products.admin.routes'
import { productsPublicRoutes } from './routes/products.public.routes'
import { campaignsPublicRoutes } from './routes/campaigns.public.routes'
import { campaignsAdminRoutes } from './routes/campaigns.admin.routes'
import { couponsAdminRoutes } from './routes/coupons.admin.routes'
import { catalogMediaAdminRoutes } from './routes/catalogMedia.admin.routes'
import { productCategoriesAdminRoutes } from './routes/productCategories.admin.routes'
import { productCategoriesPublicRoutes } from './routes/productCategories.public.routes'
import { navigationMenuAdminRoutes } from './routes/navigationMenu.admin.routes'
import { ordersPublicRoutes } from './routes/orders.public.routes'
import { licensePublicRoutes } from './routes/license.public.routes'
import { ordersAdminRoutes } from './routes/orders.admin.routes'
import { licensesAdminRoutes } from './routes/licenses.admin.routes'
import { saasMembershipsAdminRoutes } from './routes/saasMemberships.admin.routes'
import { downloadStatsAdminRoutes } from './routes/downloadStats.admin.routes'
import { customersAdminRoutes } from './routes/customers.admin.routes'
import { adminSidebarBadgesRoutes } from './routes/sidebarBadges.admin.routes'
import { siteVisitsRoutes } from './routes/siteVisits.routes'
import { demoRequestsRoutes } from './routes/demoRequests.routes'
import { emailCampaignsRoutes } from './routes/emailCampaigns.routes'
import { campaignLinksPublicRoutes } from './routes/campaignLinks.public.routes'
import { startEmailCampaignWorker } from './services/emailCampaigns.service'
import {
  callCenterContextMiddleware,
  callCenterReferralRedirect,
  installCallCenterOrderMiddleware,
  startCallCenterSyncWorker,
} from './services/callCenter.service'
import { testDataCleanupAdminRoutes } from './routes/testDataCleanup.admin.routes'
import { licenseProgramsAdminRoutes } from './routes/licensePrograms.admin.routes'
import { paymentsPublicRoutes } from './routes/payments.public.routes'
import { navigationMenuPublicRoutes } from './routes/navigationMenu.public.routes'
import { legalDocumentsPublicRoutes } from './routes/legalDocuments.public.routes'
import { legalDocumentsAdminRoutes } from './routes/legalDocuments.admin.routes'
import { paymentSettingsAdminRoutes } from './routes/paymentSettings.admin.routes'
import { customersPublicRoutes } from './routes/customers.public.routes'
import { saasDemoRequestsPublicRoutes } from './routes/saasDemoRequests.public.routes'
import { mkSaasLicensePurchasePublicRoutes } from './routes/mkSaasLicensePurchase.public.routes'
import { desktopLicenseRenewalPublicRoutes } from './routes/desktopLicenseRenewal.public.routes'
import { bhPublicRoutes } from './routes/bh.public.routes'
import { bhAdminRoutes } from './routes/bh.admin.routes'
import { affiliateReferralPublicRoutes } from './routes/affiliateReferral.public.routes'
import { affiliatePartnersAdminRoutes } from './routes/affiliatePartners.admin.routes'
import { partnerPortalRoutes } from './routes/partnerPortal.routes'
import { koopplusPublicRoutes } from './routes/koopplus.public.routes'
import { koopplusAdminRoutes } from './routes/koopplus.admin.routes'
import { authMiddleware, adminOnly } from './middleware/auth.middleware'
import * as ordersAdminController from './controllers/orders.admin.controller'
import * as saasMembershipsAdminController from './controllers/saasMemberships.admin.controller'
import { assertProductionJwtSecret } from './lib/requiredSecrets'

const app = express()
const PORT = process.env.PORT ?? 4000

/** Railway / reverse proxy: X-Forwarded-For için (express-rate-limit ERR_ERL_UNEXPECTED_X_FORWARDED_FOR) */
app.set('trust proxy', 1)

function parseCorsOrigins(): string[] {
  const raw = process.env.CORS_ORIGIN ?? 'http://localhost:5173'
  const origins = raw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)

  if (process.env.NODE_ENV !== 'production') {
    const localPreviewOrigins = [
      'http://127.0.0.1:4173',
      'http://localhost:4173',
      'http://127.0.0.1:4174',
      'http://localhost:4174',
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]
    for (const origin of localPreviewOrigins) {
      if (!origins.includes(origin)) origins.push(origin)
    }
  }

  return origins
}

const corsOrigins = parseCorsOrigins()

app.use(
  helmet({
    // Logo/favicon gibi public upload'lar frontend (Vercel) üzerinden <img> ile yüklenebilsin
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'frame-src': ["'self'", 'https://www.paytr.com'],
      },
    },
  }),
)

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || corsOrigins.includes(origin)) {
        callback(null, true)
        return
      }
      callback(null, false)
    },
    credentials: true,
  }),
)

/** Page Builder docs (e.g. bhModulePages) exceed default 100kb JSON limit */
app.use(express.json({ limit: '5mb' }))
app.use(express.urlencoded({ extended: true, limit: '5mb' }))

app.use(
  '/uploads',
  (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    res.setHeader('Access-Control-Allow-Origin', '*')
    next()
  },
  /** Katalog ZIP vb. — dosyalar `public/uploads/...` altında (mail href: BACKEND_PUBLIC_URL + /uploads/...) */
  express.static(path.join(process.cwd(), 'public', 'uploads')),
)

app.use(createGlobalRateLimiter())

// Call center bağlantısı: link çerezi + siparişe kod yazma
installCallCenterOrderMiddleware()
app.use(callCenterContextMiddleware)
app.get('/api/cc/r', callCenterReferralRedirect)

app.use('/api/auth', authRoutes)
app.use('/api/users', usersRoutes)
app.use('/api/contacts', contactsRoutes)
app.use('/api/quotes', quotesRoutes)
app.use('/api/projects', projectsRoutes)
app.use('/api/support', supportRoutes)
app.use('/api/blog', blogRoutes)
app.use('/api/notifications', notificationsRoutes)
app.use('/api/settings', settingsRoutes)
app.use('/api/pages', pagesRoutes)
app.use('/api/menus', menusPublicRoutes)
app.use('/api/admin/cms', adminCmsRoutes)
app.use('/api/services', servicesRoutes)
app.use('/api/brands', brandsRoutes)
app.use('/api/contact-messages', contactMessagesRoutes)
app.use('/api/page-content', pageContentRoutes)
app.use('/api/mail', mailRoutes)
app.use('/api/public/downloads', downloadsPublicRoutes)
app.use('/api/downloads', downloadsFreeRoutes)
app.use('/api/public', cookiesPublicRoutes)
app.use('/api/public', saasDemoRequestsPublicRoutes)
app.use('/api/public', mkSaasLicensePurchasePublicRoutes)
app.use('/api/public', desktopLicenseRenewalPublicRoutes)
app.use('/api/products', productsPublicRoutes)
app.use('/api', campaignsPublicRoutes)
app.use('/api/legal-documents', legalDocumentsPublicRoutes)
app.use('/api/orders', ordersPublicRoutes)
app.use('/api/license', licensePublicRoutes)
app.use('/api/customers', customersPublicRoutes)
app.use('/api/bh', bhPublicRoutes)
app.use('/api/koopplus', koopplusPublicRoutes)
app.use('/api', affiliateReferralPublicRoutes)
app.use('/api/partner', partnerPortalRoutes)
app.use('/api/payments', paymentsPublicRoutes)
app.use('/api/product-categories', productCategoriesPublicRoutes)
app.use('/api/navigation-menu', navigationMenuPublicRoutes)
app.use('/api', siteVisitsRoutes)
app.use('/api', demoRequestsRoutes)
app.use('/api', emailCampaignsRoutes)
app.use('/api', campaignLinksPublicRoutes)
/**
 * Sipariş güncelleme / silme — doğrudan app seviyesinde kayıtlı.
 * Bazı ortamlarda yalnızca `app.use('/api/admin', router)` zinciriyle tanımlanan PATCH/DELETE eşleşmeyebiliyor (404 "Endpoint bulunamadı").
 */
app.patch('/api/admin/orders/:id', authMiddleware, adminOnly, ordersAdminController.adminUpdateOrder)
app.delete('/api/admin/orders/:id', authMiddleware, adminOnly, ordersAdminController.adminDeleteOrder)
app.patch('/api/admin/saas-memberships/:id', authMiddleware, adminOnly, saasMembershipsAdminController.adminPatchSaasMembership)
app.patch(
  '/api/admin/saas-memberships/:id/status',
  authMiddleware,
  adminOnly,
  saasMembershipsAdminController.adminPatchSaasMembershipStatus,
)
app.patch(
  '/api/admin/saas-memberships/:id/extend',
  authMiddleware,
  adminOnly,
  saasMembershipsAdminController.adminExtendSaasMembership,
)
app.use('/api/admin', cookiesAdminRoutes)
app.use('/api/admin', productsAdminRoutes)
app.use('/api/admin', catalogMediaAdminRoutes)
app.use('/api/admin', productCategoriesAdminRoutes)
app.use('/api/admin', navigationMenuAdminRoutes)
app.use('/api/admin', ordersAdminRoutes)
app.use('/api/admin', licensesAdminRoutes)
app.use('/api/admin', saasMembershipsAdminRoutes)
app.use('/api/admin', downloadStatsAdminRoutes)
app.use('/api/admin', customersAdminRoutes)
app.use('/api/admin', adminSidebarBadgesRoutes)
app.use('/api/admin', testDataCleanupAdminRoutes)
app.use('/api/admin', licenseProgramsAdminRoutes)
app.use('/api/admin', paymentSettingsAdminRoutes)
app.use('/api/admin', koopplusAdminRoutes)
app.use('/api/admin', legalDocumentsAdminRoutes)
app.use('/api/admin', campaignsAdminRoutes)
app.use('/api/admin', couponsAdminRoutes)
app.use('/api/admin', bhAdminRoutes)
app.use('/api/admin', affiliatePartnersAdminRoutes)

app.get('/api/health', (_req, res) => {
  const r2 = getR2ConfigStatus()
  const blob = getVercelBlobConfigStatus()
  res.json({
    success: true,
    message: 'Woontegra API',
    media: {
      vercelBlob: {
        configured: blob.configured,
        tokenPresent: blob.tokenPresent,
        tokenEnvKey: blob.tokenEnvKey,
      },
      r2: {
        configured: r2.configured,
        publicUploadConfigured: r2.publicUploadConfigured,
        partiallyConfigured: r2.partiallyConfigured,
        publicBucket: r2.publicBucket,
        privateBucket: r2.privateBucket,
        publicBaseUrlSet: Boolean(r2.publicBaseUrl),
        accountIdPresent: r2.accountIdPresent,
        endpointPresent: r2.endpointPresent,
      },
    },
  })
})

app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint bulunamadı' })
})

assertProductionJwtSecret()

app.listen(PORT, () => {
  console.log(`Woontegra API http://localhost:${PORT}`)
  startEmailCampaignWorker()
  startCallCenterSyncWorker()
  const blob = getVercelBlobConfigStatus()
  console.log(
    `[startup] website media blobConfigured=${blob.configured}${
      blob.tokenEnvKey ? ` tokenEnvKey=${blob.tokenEnvKey}` : ''
    }`,
  )
  if (!blob.configured) {
    console.warn(
      '[startup] BLOB_READ_WRITE_TOKEN yok — production IMAGE/DOCUMENT upload 503 döner; Railway Variables\'a Blob token ekleyin.',
    )
  }
  if (!isLicenseServerConfigured()) {
    console.warn(
      '[startup] Merkezi lisans sunucusu yapılandırılmamış — LICENSE_SERVER_URL ve LICENSE_SERVER_INTEGRATION_SECRET gerekli (merkezi lisanslı ürün satışlarında lisans oluşturulmaz).',
    )
  } else {
    console.log('[startup] Merkezi lisans sunucusu:', process.env.LICENSE_SERVER_URL ?? 'http://localhost:4001')
  }
  console.log(
    '[startup] GMAIL_APP_PASSWORD:',
    process.env.GMAIL_APP_PASSWORD?.trim() ? 'configured' : 'missing',
  )
})

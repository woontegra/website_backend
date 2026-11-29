import { createHash, randomUUID } from 'node:crypto'
import { prisma } from '../lib/prisma'

/**
 * Basit ziyaretçi sayacı (Dashboard "Bugün ziyaretçi" ve "Şu an sitede" kartları).
 * - Ham IP adresi veya çerez saklanmaz. IP + tarayıcı bilgisi, her gün değişen gizli bir değerle
 *   tek yönlü özetlenir; aynı kişi farklı günlerde birbirine bağlanamaz.
 * - Kayıtlar 400 gün sonra silinir (panelde 1 yıllık geçmiş görülebilsin).
 */

const LIVE_WINDOW_MINUTES = 5
const RETENTION_DAYS = 400
const BOT_UA = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|axios|node-fetch|go-http|java\//i

export function istanbulDay(date = new Date()): string {
  return date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' })
}

function visitorHash(day: string, ip: string, userAgent: string): string {
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'woontegra-visits'
  return createHash('sha256').update(`${day}|${ip}|${userAgent}|${secret}`).digest('hex').slice(0, 40)
}

export function isBotUserAgent(userAgent: string): boolean {
  return !userAgent.trim() || BOT_UA.test(userAgent)
}

export async function recordSiteVisit(input: { ip: string; userAgent: string; path: string; heartbeat: boolean }) {
  if (isBotUserAgent(input.userAgent)) return
  const day = istanbulDay()
  const hash = visitorHash(day, input.ip, input.userAgent)
  const path = input.path.slice(0, 300)
  const inc = input.heartbeat ? 0 : 1
  await prisma.$executeRaw`
    INSERT INTO "SiteVisit" ("id", "day", "visitorHash", "pageViews", "lastPath", "firstSeenAt", "lastSeenAt")
    VALUES (${randomUUID()}, ${day}, ${hash}, ${Math.max(inc, 1)}, ${path}, NOW(), NOW())
    ON CONFLICT ("day", "visitorHash") DO UPDATE
      SET "pageViews" = "SiteVisit"."pageViews" + ${inc},
          "lastPath" = EXCLUDED."lastPath",
          "lastSeenAt" = NOW()
  `
}

let lastCleanup = 0

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export async function getSiteVisitStats(range?: { from?: string; to?: string }) {
  const now = Date.now()
  if (now - lastCleanup > 6 * 60 * 60 * 1000) {
    lastCleanup = now
    const cutoff = new Date(now - RETENTION_DAYS * 24 * 60 * 60 * 1000)
    await prisma.$executeRaw`DELETE FROM "SiteVisit" WHERE "firstSeenAt" < ${cutoff}`
  }
  const today = istanbulDay()
  const yesterday = istanbulDay(new Date(now - 24 * 60 * 60 * 1000))
  const liveSince = new Date(now - LIVE_WINDOW_MINUTES * 60 * 1000)
  const rows = await prisma.$queryRaw<
    { today_visitors: bigint; today_views: bigint | null; yesterday_visitors: bigint; live: bigint }[]
  >`
    SELECT
      COUNT(*) FILTER (WHERE "day" = ${today}) AS today_visitors,
      SUM("pageViews") FILTER (WHERE "day" = ${today}) AS today_views,
      COUNT(*) FILTER (WHERE "day" = ${yesterday}) AS yesterday_visitors,
      COUNT(*) FILTER (WHERE "lastSeenAt" > ${liveSince}) AS live
    FROM "SiteVisit"
    WHERE "day" IN (${today}, ${yesterday})
  `
  const r = rows[0]

  // Seçilen dönem (gün gün). Aynı kişi farklı günlerde ayrı sayılır: "günlük tekil ziyaretçi toplamı".
  const from = range?.from && DAY_RE.test(range.from) ? range.from : today
  const to = range?.to && DAY_RE.test(range.to) ? range.to : today
  const series = await prisma.$queryRaw<{ day: string; visitors: bigint; views: bigint | null }[]>`
    SELECT "day", COUNT(*) AS visitors, SUM("pageViews") AS views
    FROM "SiteVisit"
    WHERE "day" >= ${from} AND "day" <= ${to}
    GROUP BY "day"
    ORDER BY "day"
  `
  const daily = series.map((s) => ({ day: s.day, visitors: Number(s.visitors), pageViews: Number(s.views ?? 0) }))
  return {
    todayVisitors: Number(r?.today_visitors ?? 0),
    todayPageViews: Number(r?.today_views ?? 0),
    yesterdayVisitors: Number(r?.yesterday_visitors ?? 0),
    liveVisitors: Number(r?.live ?? 0),
    liveWindowMinutes: LIVE_WINDOW_MINUTES,
    rangeFrom: from,
    rangeTo: to,
    rangeVisitors: daily.reduce((n, d) => n + d.visitors, 0),
    rangePageViews: daily.reduce((n, d) => n + d.pageViews, 0),
    daily,
  }
}

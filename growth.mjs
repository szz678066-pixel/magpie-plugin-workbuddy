// growth.mjs - Conservative A-grade WorkBuddy Growth Center rewards for
// China personal accounts only (site.id === "workbuddy", non-enterprise).
//
// Safety contract:
//   - Only claims rewards the server already marked completed / arrived /
//     available / active, or idempotent server-side gifts/compensations.
//   - NEVER fabricates chat, template, skin, browsing or report events.
//   - Global concurrency = 1 inside this process, soft budget <= 90s,
//     per-request timeout 10s, write gap 1300ms + 0..400ms random.
//   - Stops immediately on risk codes 11140 / 11128 / 11-128.
//   - Optional env switches default OFF: WB_AUTO_LOTTERY=1, WB_AUTO_BUDDY_OPEN=1,
//     WB_AUTO_TRAVEL_DEPART=1.

import { randomUUID } from "node:crypto"

const CLOUD_HOSTED = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/,
  /^[a-z0-9-]+\.copilot\.qq\.com$/,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/,
]

export class RiskStop extends Error {
  constructor(code) {
    super(`growth risk control triggered (${code}); stopped`)
    this.riskCode = code
  }
}

export function isEnterpriseAccount(a = {}) {
  if (typeof a.enterpriseId === "string" && a.enterpriseId.trim()) return true
  const d = typeof a.domain === "string" ? a.domain.trim().toLowerCase() : ""
  if (d && d !== "copilot.tencent.com" && (CLOUD_HOSTED.some((r) => r.test(d)) || /\.sso\./i.test(d))) return true
  return false
}

export function growthEligible(site, a) {
  if (!site || site.id !== "workbuddy") return false
  if (a?.source === "key" || a?.source === "desktop") return false
  return !isEnterpriseAccount(a)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Cross-run protection (in-process, per account): a risk stop or HTTP 429
// parks growth for that account until `until`; otherwise at most one scan per
// account per minIntervalMs so repeated manual "Check in now" presses cannot
// hammer the growth endpoints every few seconds.
const MIN_SCAN_INTERVAL_MS = 30 * 60 * 1000
const riskHoldUntil = new Map() // acctKey -> epoch ms
const lastScanAt = new Map() // acctKey -> epoch ms

const acctKey = (a) => String(a?.uid || a?.accountId || a?.domain || a?.access?.slice(-16) || "default")
const nextDay20IsoMs = (now = Date.now()) =>
  Math.floor((now + 8 * 3600_000) / 86_400_000 + 1) * 86_400_000 - 8 * 3600_000 + 20 * 60_000

export function resetGrowthProtection() {
  riskHoldUntil.clear()
  lastScanAt.clear()
}

// Global concurrency = 1: serialize every runGrowthCenter call on a single tail.
let tail = Promise.resolve()
function serialize(fn) {
  const run = tail.then(fn, fn)
  tail = run.catch(() => {})
  return run
}

const riskHit = (status, env, rawText) => {
  const codes = [env?.code, env?.err_code, env?.error?.code, env?.data?.code]
  if (codes.some((c) => Number(c) === 11140 || Number(c) === 11128)) return Number(codes.find((c) => Number(c) === 11140 || Number(c) === 11128))
  const text = `${env?.msg || ""} ${env?.message || ""} ${env?.error?.message || ""}`
  if (/\b11140\b|\b11128\b|11-128/.test(text)) return (text.match(/11140|11128|11-128/) || [])[0] || "11-128"
  if (status >= 400 && /\b11140\b|\b11128\b|11-128/.test(String(rawText || ""))) return "risk"
  if (status === 429) return "429"
  return 0
}

export async function runGrowthCenter({ site, a, fetchImpl } = {}) {
  return serialize(() => runGrowthInner({ site, a, fetchImpl }))
}

async function runGrowthInner({ site, a, fetchImpl } = {}) {
  if (!growthEligible(site, a)) return { summary: "", credit: 0, skipped: true }
  const key = acctKey(a)
  const now0 = Date.now()
  const heldUntil = riskHoldUntil.get(key) || 0
  if (heldUntil > now0) {
    return { summary: `成长中心冷却中（至 ${new Date(heldUntil).toISOString().slice(11, 16)} UTC）`, credit: 0, skipped: true, until: new Date(heldUntil).toISOString() }
  }
  const minInterval = process.env.WB_GROWTH_MIN_INTERVAL_MS !== undefined ? Math.max(0, Number(process.env.WB_GROWTH_MIN_INTERVAL_MS)) : MIN_SCAN_INTERVAL_MS
  if (minInterval > 0 && now0 - (lastScanAt.get(key) || 0) < minInterval) {
    return { summary: "", credit: 0, skipped: true }
  }
  lastScanAt.set(key, now0)
  const doFetch = fetchImpl || globalThis.fetch
  const base = site.endpoint.replace(/\/$/, "")
  const started = Date.now()
  const budgetMs = Math.max(500, Math.min(90_000, Number(process.env.WB_GROWTH_BUDGET_MS) || 90_000))
  const reqTimeout = Math.max(200, Number(process.env.WB_GROWTH_REQ_TIMEOUT_MS) || 10_000)
  const writeBaseGap = process.env.WB_GROWTH_WRITE_GAP_MS !== undefined ? Math.max(0, Number(process.env.WB_GROWTH_WRITE_GAP_MS)) : 1300
  const writeRandGap = process.env.WB_GROWTH_WRITE_GAP_MS !== undefined ? 0 : 400

  let lastWrite = 0
  const overBudget = () => Date.now() - started >= budgetMs

  const headers = (extra = {}) => ({
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `WorkBuddy/${site.app || "5.13.2"} (${site.platform || "workbuddy"})`,
    Authorization: `Bearer ${a.access}`,
    "X-User-Id": a.uid ?? "",
    "X-Domain": a.domain || new URL(base).host,
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    ...extra,
  })

  // request returns { status, ok, env, raw, error } without throwing on business codes.
  // Throws only on network/timeout error (caught per-step) or RiskStop.
  const request = async (method, path, body, extraHeaders) => {
    if (overBudget()) throw Object.assign(new Error("growth budget exhausted"), { budgetOut: true })
    const res = await doFetch(base + path, {
      method,
      headers: headers(extraHeaders),
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(reqTimeout),
    })
    const raw = await res.text()
    let env = null
    try { env = raw ? JSON.parse(raw) : {} } catch {}
    const code = env?.code !== undefined && env?.code !== null ? Number(env.code) : 0
    const rh = riskHit(res.status, env, raw)
    if (rh) {
      const until = rh === 11140 ? nextDay20IsoMs() : Math.min(nextDay20IsoMs(), Date.now() + 60 * 60_000)
      if (until > (riskHoldUntil.get(key) || 0)) riskHoldUntil.set(key, until)
      throw new RiskStop(rh)
    }
    const ok = res.ok && !code && env?.success !== false
    return { status: res.status, ok, code, env, data: env?.data, raw }
  }

  const write = async (method, path, body, extraHeaders) => {
    const now = Date.now()
    const wait = lastWrite ? lastWrite + writeBaseGap + Math.floor(Math.random() * (writeRandGap + 1)) - now : 0
    if (wait > 0) await sleep(wait)
    lastWrite = Date.now()
    return request(method, path, body, extraHeaders)
  }

  const notes = []
  let bonusCredit = 0
  const addCredit = (v) => {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) bonusCredit += n
  }

  // 1. Buddy travel: claim arrived gift only, confirm idle.
  let travelIdle = false
  try {
    const st = await request("GET", "/v2/activity/growth/buddy/travel/status")
    const d = st.data || {}
    travelIdle = d.state === "idle"
    if (st.status === 403 || d.state === "none" || /no active buddy/i.test(st.raw)) {
      travelIdle = false
    } else if (d.state === "arrived" && d.record_id) {
      const cl = await write("POST", "/v2/activity/growth/buddy/travel/claim", { record_id: d.record_id })
      if (cl.status !== 403 || !/no active buddy/i.test(cl.raw)) {
        if (cl.ok || cl.data?.reward_credit !== undefined || /already|已领/i.test(cl.raw)) {
          addCredit(cl.data?.reward_credit ?? cl.data?.credit)
          // Re-read status to confirm idle (best effort).
          try {
            const after = await request("GET", "/v2/activity/growth/buddy/travel/status")
            travelIdle = after.data?.state === "idle"
            notes.push(`旅行收礼${cl.data?.reward_credit ? `+${cl.data.reward_credit}` : "已领取"}${travelIdle ? "(已归位)" : ""}`)
          } catch {
            notes.push("旅行收礼已提交")
          }
        } else if (!cl.ok) {
          notes.push(`旅行收礼未完成(code=${cl.code || cl.status})`)
        }
      }
    }
  } catch (e) {
    if (e instanceof RiskStop || e?.budgetOut) throw e
  }

  // 2. Three-source task merge & claim only completed / target-reached tasks.
  try {
    const sources = [
      { path: "/v2/activity/growth/tasks", headers: {} },
      { path: "/v2/activity/growth/tasks", headers: { "X-Client-Platform": "miniprogram" } },
      { path: "/activity/growth/tasks", headers: { "X-Client-Platform": "web" } },
    ]
    const merged = new Map()
    for (const src of sources) {
      try {
        const r = await request("GET", src.path, undefined, src.headers)
        const list = r.data?.tasks || r.env?.tasks || (Array.isArray(r.data) ? r.data : [])
        for (const t of Array.isArray(list) ? list : []) {
          const code = t?.task_code || t?.code || t?.taskCode
          if (!code) continue
          if (!merged.has(code)) merged.set(code, t)
          else {
            // Prefer the record that says completed if another source was stale.
            const prev = merged.get(code)
            if (t.accept_status === "completed" && prev.accept_status !== "completed" && !t.claimed) merged.set(code, t)
          }
        }
      } catch (e) {
        if (e instanceof RiskStop) throw e
      }
    }
    const claimable = []
    for (const [code, t] of merged) {
      const cur = Number(t?.progress?.current ?? 0)
      const tgt = Number(t?.progress?.target ?? 0)
      const completed = t.accept_status === "completed" || (tgt > 0 && cur >= tgt)
      if (!t.locked && !t.claimed && t.accept_status !== "claimed" && completed) claimable.push(code)
    }
    let taskWins = 0
    for (const code of claimable) {
      if (overBudget()) break
      const safeCode = encodeURIComponent(code)
      let r = await write("POST", `/v2/activity/growth/tasks/${safeCode}/claim`, {})
      // Skip fallback when the 400 is an explicit business state (not a path problem).
      const noFallback = /prerequisite not met|already_claimed|already claimed|已领取|not completed|未完成任务/i.test(r.raw || "")
      // Fallback to non-/v2 path on 400/404 with web Origin/Referer.
      if (!noFallback && (r.status === 400 || r.status === 404 || r.code === 400 || r.code === 404)) {
        r = await write("POST", `/activity/growth/tasks/${safeCode}/claim`, {}, {
          Origin: "https://www.workbuddy.cn",
          Referer: "https://www.workbuddy.cn/profile/growth-center",
          "X-Client-Platform": "web",
        })
      }
      if (/prerequisite not met/i.test(r.raw)) continue
      if (r.data?.already_claimed === true || /already_claimed|already claimed|已领取/i.test(r.raw)) continue
      if (r.ok) {
        taskWins++
        addCredit(r.data?.credit ?? r.data?.reward_credit)
      } else if (r.code === 41000 || r.code === 40901) {
        // activity ended or temporarily not claimable: skip quietly
      }
    }
    if (taskWins > 0) notes.push(`任务领奖x${taskWins}`)
  } catch (e) {
    if (e instanceof RiskStop || e?.budgetOut) throw e
  }

  // 3. Newbie gift & compensation: NO /v2 prefix.
  try {
    for (const [checkPath, claimPath, label] of [
      ["/billing/meter/check-gift-claimed", "/billing/meter/claim-gift", "新手礼包"],
      ["/billing/meter/compensation-status", "/billing/meter/claim-compensation", "补偿"],
    ]) {
      if (overBudget()) break
      try {
        const chk = await write("POST", checkPath, {})
        const d = chk.data || {}
        const amount = Number(d.credit_num ?? d.credit ?? d.amount ?? 0)
        if (chk.ok && d.active && !d.claimed && amount > 0) {
          const cl = await write("POST", claimPath, {})
          if (cl.ok || /already|已领取/i.test(cl.raw)) {
            addCredit(cl.data?.credit_num ?? cl.data?.credit ?? amount)
            notes.push(`${label}+${amount}`)
          } else if (!cl.ok && cl.status === 429) {
            throw new RiskStop("429")
          }
        }
      } catch (e) {
        if (e instanceof RiskStop) throw e
      }
    }
  } catch (e) {
    if (e instanceof RiskStop || e?.budgetOut) throw e
  }

  // 4. Streak redemption for available 7d / 14d / 28d tiers (default on, conservative).
  try {
    if (!overBudget()) {
      const st = await request("GET", "/v2/activity/growth/streak")
      const rs = st.data?.redemption_status || {}
      for (const [field, tier] of [["tier_7d_status", "7d"], ["tier_14d_status", "14d"], ["tier_28d_status", "28d"]]) {
        if (rs[field] !== "available" || overBudget()) continue
        const r = await write("POST", "/v2/activity/growth/redeem", { tier, client_token: randomUUID() })
        // 403 / 409 business insufficiency is normal: skip, never treat as fatal.
        if (r.status === 403 || r.status === 409 || r.code === 403 || r.code === 409) continue
        if (r.ok) {
          const c = Number(r.data?.credit_granted ?? r.data?.credit ?? 0)
          addCredit(c)
          const parts = []
          if (c > 0) parts.push(`+${c}积分`)
          if (r.data?.energy_granted) parts.push(`+${r.data.energy_granted}能量`)
          notes.push(`${tier}连登兑换${parts.length ? "(" + parts.join("") + ")" : ""}`)
        }
      }
    }
  } catch (e) {
    if (e instanceof RiskStop || e?.budgetOut) throw e
  }

  // Optional opt-in extras (all default OFF).
  if (process.env.WB_AUTO_BUDDY_OPEN === "1" && !overBudget()) {
    try {
      if (travelIdle) {
        const r = await write("POST", "/v2/activity/growth/buddy/open", { count: 1, client_token: `u-${randomUUID()}` })
        if (r.ok) notes.push("已开1次Buddy盲盒")
      }
    } catch (e) {
      if (e instanceof RiskStop) throw e
    }
  }

  if (process.env.WB_AUTO_LOTTERY === "1" && !overBudget()) {
    try {
      const r = await write("POST", "/v2/activity/growth/lottery/draw", { client_token: `draw-${randomUUID()}` })
      if (r.ok) {
        if (r.data?.prize_type === "physical" || r.data?.need_address) notes.push("抽中实物奖请去网页填地址")
        else notes.push("完成1次抽奖")
      }
    } catch (e) {
      if (e instanceof RiskStop) throw e
    }
  }

  if (process.env.WB_AUTO_TRAVEL_DEPART === "1" && !overBudget()) {
    try {
      const st = await request("GET", "/v2/activity/growth/buddy/travel/status")
      const d = st.data || {}
      if (d.state === "idle" && !d.daily_limit_reached && st.status !== 403) {
        const cfg = await request("GET", "/v2/activity/growth/buddy/travel/config")
        const loc = cfg.data?.locations?.[0]?.id
        if (loc) {
          const r = await write("POST", "/v2/activity/growth/buddy/travel/depart", { location_id: loc })
          if (r.ok) notes.push("Buddy已派出旅行")
        }
      }
    } catch (e) {
      if (e instanceof RiskStop) throw e
    }
  }

  return {
    summary: notes.length ? `成长:${notes.join("，")}${bonusCredit > 0 ? `(额外积分+${bonusCredit})` : ""}` : "",
    credit: bonusCredit,
  }
}

// runAfterCheckin wraps growth so nothing in growth can ever throw into the
// caller or alter the official checkin outcome/credit. Returns appended text.
export async function growthNoteFor(site, a, fetchImpl) {
  if (!growthEligible(site, a)) return ""
  try {
    const r = await runGrowthCenter({ site, a, fetchImpl })
    return r?.summary || ""
  } catch (e) {
    if (e instanceof RiskStop) return `成长中心已触发风控保护(${e.riskCode})，已停止后续成长操作`
    return e?.budgetOut ? "" : `成长中心附加任务跳过(${String(e?.message || e).slice(0, 60)})`
  }
}

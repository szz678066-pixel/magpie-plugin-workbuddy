# magpie-plugin-workbuddy

Fork of `@magpie-community/opencode-workbuddy-auth` v0.2.103, optimized for Magpie.

## Provider IDs (unchanged)

`workbuddy` (China) and `workbuddy-ai` (international) — both keep upstream `auth.checkin` and `auth.usage`. Enable `pluginCheckins["workbuddy-ai"] = true` in Magpie settings to run daily auto-checkin for the international +25 credits.

## Optimizations

1. **Official `checkinOf` compatibility patches (outcome/credit priority preserved)**
   - On HTTP 429 with `code: 10001` or 「请求处理中 / 请勿重复操作」 (claim already in flight), waits ~3s (`WB_CHECKIN_INFLIGHT_MS` override for tests) and re-queries `/v2/billing/meter/checkin-activity-status`. When `today_checked_in === true`, returns `{ outcome: "done", credit: today_credit || 0, message: "签到处理中已确认" }`.
   - When receipt `credit` is 0/missing, falls back to `daily_credit + bonus_credit`, then `credits` / `reward` / `amount` / `reward_credit`.

2. **Conservative Growth Center module (`growth.mjs`, China `workbuddy` only)**
   - Runs only on `site.id === "workbuddy"`, non-API/non-desktop source, **not** enterprise (`!enterpriseId` and `domain` not an enterprise SSO / cloud-hosted domain). `workbuddy-ai` and enterprise accounts never trigger growth requests.
   - Wrapped in `try/catch`: never changes official check-in `outcome` or `credit`; extra rewards are reported only in `message` (≤300 chars).
   - Global concurrency = 1 (process-wide mutex), soft budget ≤90s, per-request timeout 10s, write gap `1300ms + 0..400ms` random (`WB_GROWTH_WRITE_GAP_MS` override for tests).
   - A-grade safe order (no fabricated chat/browse/skin events):
     1. `GET /v2/activity/growth/buddy/travel/status` → claim only when `state === "arrived"` and `record_id` present; confirms `idle`; `403 no active buddy` skipped.
     2. Merges three task sources (`/v2/activity/growth/tasks`, same with `X-Client-Platform: miniprogram`, and no-`/v2` `/activity/growth/tasks`); claims **only** `!locked && !claimed && accept_status !== "claimed"` with `accept_status === "completed"` or `progress.current >= progress.target > 0`. Falls back from `/v2/.../claim` to `/activity/growth/tasks/<code>/claim` on 400/404 with `Origin`/`Referer: https://www.workbuddy.cn`. Treats `already_claimed` / 「已领取」 as already claimed, skips `prerequisite not met` without recursion. On `11140` / `11128` / `11-128` immediately halts the growth flow and notes risk protection in `message`.
     3. Newbie gift and compensation (**no `/v2` prefix**): `/billing/meter/check-gift-claimed` → `claim-gift` when `data.active && !data.claimed && credit_num > 0`; same for `compensation-status` → `claim-compensation`.
     4. Streak redemption: reads `GET /v2/activity/growth/streak`, redeems only tiers with `"available"` status via `POST /v2/activity/growth/redeem` `{ tier: "7d"|"14d"|"28d", client_token: uuid }` (fresh token each time); 403/409 treated as normal business skip.
   - Off by default (opt-in env only): `WB_AUTO_LOTTERY=1` (`lottery/draw`, physical prizes only noted in message, never address-filled), `WB_AUTO_BUDDY_OPEN=1` (`buddy/open` when travel is `idle`), `WB_AUTO_TRAVEL_DEPART=1` (`travel/depart` respecting `daily_limit_reached`).

3. **Token refresh safety**
   - Unchanged official `client.auth.lock`, slot-exact writeback, in-process single-flight per refresh token, and `signInGone` classification: only `invalid_grant` / revoked 12153 mark `signIn: "expired"`; 5xx, 429, timeouts and ordinary 401 without `invalid_token` do not mark expired.

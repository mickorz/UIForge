// ego-capture.mjs — UIForge 的 ego-lite 捕获引擎（由 ego-browser nodejs 环境加载执行）
// 调用方：uiforge-archive.mjs --ego 通过 stdin 注入 runner，动态 import 本模块并调用 run(PARAMS)。
// 职责：导航目标页 → 通过 CDP 事件记录全部网络响应 → 返回结构化结果。
// 归档写盘（relFor / index.json / serve.mjs）留在主进程，保证产物与 Playwright 版完全一致。
// 说明：登录态来自 ego profile（HttpOnly cookie 无法导出，因此抓取必须发生在 ego 浏览器内）。

const MAX_BODY = 12 * 1024 * 1024
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 响应头统一小写（对齐 Playwright response.headers() 行为）
const lowerHeaders = h => { const out = {}; for (const k of Object.keys(h || {})) out[k.toLowerCase()] = String(h[k]); return out }

// In-page exploration to WARM the cache: fire the interactions that lazy-load data or reveal
// client-side state, so their responses get recorded. Bounded + safe (no navigations away).
// 逻辑逐字对齐 uiforge-archive.mjs 的 warm()，行为保持一致。
async function warm(page) {
  try {
    await page.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms))
      const step = window.innerHeight ? Math.round(window.innerHeight * 0.75) : 500
      for (let y = 0; y < 9000; y += step) { window.scrollTo(0, y); await sleep(120) }
      window.scrollTo(0, document.body.scrollHeight || 0); await sleep(300)
      const clickable = [...document.querySelectorAll('[role=tab],[aria-controls],[aria-expanded],[data-tab],button,summary,[role=button]')]
        .filter(el => { const a = el.closest('a[href]'); if (a && !/^#/.test(a.getAttribute('href') || '')) return false
          const t = (el.textContent || '').trim().toLowerCase()
          // 绝不预点登出/注销类控件：会直接销毁登录会话，后续抓取全部变成登录页
          if (/log\s?out|sign\s?out|log\s?off|退出登录|退出账号|登出|注销登录/.test(t)) return false
          return el.tagName === 'SUMMARY' || el.hasAttribute('role') || el.hasAttribute('aria-controls') || el.hasAttribute('aria-expanded') || el.hasAttribute('data-tab') || /more|load|show|next|prev|tab|view all|see all|filter|sort/.test(t) })
        .slice(0, 40)
      for (const el of clickable) { try { el.click(); await sleep(160) } catch {} }
      await sleep(300)
    })
  } catch {}
}

export async function run(P = {}) {
  const { start, explore = false, spaceId = null, quietMs = 1200, blockAds = true, blockUrls = null } = P

  // 复用已登录 TaskSpace（登录态在 ego profile 内）；无 spaceId 时新建（仅适合公开站）
  const task = spaceId ? await taskSpace(spaceId) : await taskSpace('uiforge-capture ' + Date.now())
  const page = (await task.pages())[0] || await task.newPage()

  await page.cdp('Network.enable', {})
  const pending = new Map()   // requestId → { method, url, status, headers, done, failed }

  // 读取并累积本页 CDP 事件（page.events() 读后即清空，必须自行累积）
  async function drain() {
    let evs
    try { evs = await page.events() } catch { return }
    for (const e of evs || []) {
      if (e.method === 'Network.requestWillBeSent') {
        const { requestId, request, redirectResponse } = e.params
        if (redirectResponse) {
          // 301/302 中间响应记为独立条目（对齐 Playwright 每一跳都触发 response 的行为）
          pending.set(requestId + ':redirect', {
            method: request.method, url: redirectResponse.url,
            status: redirectResponse.status, headers: lowerHeaders(redirectResponse.headers), done: true,
          })
        }
        if (!pending.has(requestId)) pending.set(requestId, { method: request.method, url: request.url, status: null, headers: null, done: false, failed: null })
      } else if (e.method === 'Network.responseReceived') {
        const r = pending.get(e.params.requestId); if (!r) continue
        const resp = e.params.response || {}
        if (resp.url) r.url = resp.url
        r.status = resp.status; r.headers = lowerHeaders(resp.headers)
      } else if (e.method === 'Network.loadingFinished') {
        const r = pending.get(e.params.requestId); if (r) r.done = true
      } else if (e.method === 'Network.loadingFailed') {
        const r = pending.get(e.params.requestId); if (r) r.failed = e.params.errorText || 'failed'
      }
    }
  }

  // 等待在途请求收尾：事件数量稳定且无「有响应但未完成」的条目，上限 10s（长连接/流式不等）
  async function settle(timeout = 10000) {
    const t0 = Date.now(); let lastTotal = -1
    while (Date.now() - t0 < timeout) {
      await drain()
      const unfinished = [...pending.values()].filter(r => r.status !== null && !r.done && !r.failed).length
      const noStatus = [...pending.values()].filter(r => r.status === null && !r.failed).length
      if (pending.size === lastTotal && unfinished === 0 && noStatus === 0) break
      lastTotal = pending.size; await sleep(500)
    }
  }

  await drain()  // 清掉 enable 之前的残留事件

  // 拦截广告/分析域：实测同一页面导航从 7.4s → 1.1s（-85%），正文内容不变。
  // 这些第三方响应对归档零价值（回放里也只是死快照），但会阻塞 load 事件与网络空闲。
  const ADS = [
    '*doubleclick*', '*googlesyndication*', '*googletagmanager*', '*google-analytics*',
    '*adtrafficquality*', '*fundingchoices*', '*cloudflareinsights*', '*googleadservices*',
    '*amazon-adsystem*', '*criteo*', '*taboola*', '*outbrain*', '*scorecardresearch*',
  ]
  const blocked = blockUrls && blockUrls.length ? blockUrls : (blockAds ? ADS : [])
  if (blocked.length) {
    try { await page.cdp('Network.setBlockedURLs', { urls: blocked }) } catch {}
  }

  await page.goto(start, { timeout: 60000 })
  await page.waitForLoadState()
  await sleep(quietMs)
  if (explore) await warm(page)
  await sleep(500)
  await settle()

  if (blocked.length) { try { await page.cdp('Network.setBlockedURLs', { urls: [] }) } catch {} }

  // 统一取响应体；取不到（已释放/失败/超限）的条目按原版语义直接跳过
  const responses = []
  for (const [id, r] of pending) {
    if (!r.done || r.failed || r.status === null) continue
    const h = r.headers || {}
    // 与原版一致的响应头剔除（重编码/逐跳/安全敏感头不进归档）
    for (const k of ['content-encoding', 'content-length', 'transfer-encoding', 'set-cookie', 'strict-transport-security', 'content-security-policy']) delete h[k]
    try {
      const b = await page.cdp('Network.getResponseBody', { requestId: id.replace(/:redirect$/, '') })
      if (!b || !b.body) continue
      const bodyB64 = b.base64Encoded ? b.body : Buffer.from(b.body, 'utf8').toString('base64')
      if (Buffer.from(bodyB64, 'base64').length > MAX_BODY) continue
      responses.push({ method: r.method, url: r.url, status: r.status, headers: h, bodyB64 })
    } catch {}
  }

  // 主文档兜底：无匹配 HTML 响应时用渲染后的 DOM 合成（对齐原版 page.content() 兜底）
  let origin = start, docHtml = ''
  try { origin = await page.evaluate(() => location.origin) } catch {}
  try { docHtml = await page.evaluate(() => document.documentElement.outerHTML) } catch {}

  return { start, origin, docHtml, responses }
}

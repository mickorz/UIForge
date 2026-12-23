// ego-capture.mjs — UIForge 的 ego-lite 捕获引擎（由 ego-browser nodejs 环境加载执行）
// 调用方：uiforge-archive.mjs --ego 通过 stdin 注入 runner，动态 import 本模块并调用 run()/runBatch()。
// 职责：导航目标页 → 通过 CDP 事件记录全部网络响应 → 返回结构化结果。
// 归档写盘（relFor / index.json / serve.mjs）留在主进程，保证产物与 Playwright 版完全一致。
// 说明：登录态来自 ego profile（HttpOnly cookie 无法导出，因此抓取必须发生在 ego 浏览器内）。

const MAX_BODY = 12 * 1024 * 1024
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 默认拦截名单：广告/分析/统计域。实测同一页面导航 7.4s → 1.1s（-85%），正文内容不变。
// 这些响应进归档也只是死快照，但会阻塞 load 事件与网络空闲，是抓取耗时的主要来源。
const ADS = [
  '*doubleclick*', '*googlesyndication*', '*googletagmanager*', '*google-analytics*',
  '*adtrafficquality*', '*fundingchoices*', '*cloudflareinsights*', '*googleadservices*',
  '*amazon-adsystem*', '*criteo*', '*taboola*', '*outbrain*', '*scorecardresearch*',
]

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

// 单页捕获：在同一 page 上导航并录制（run 与 runBatch 共用）
async function captureOne(page, start, P = {}) {
  const { explore = false, quietMs = 1200, blockAds = true, blockUrls = null, freshDocument = false } = P

  await page.cdp('Network.enable', {})
  // 禁用缓存：否则重访同一页面时资源返回 304（无 body），归档里就是空条目 → 回放破图/空白
  try { await page.cdp('Network.setCacheDisabled', { cacheDisabled: true }) } catch {}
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

  const blocked = blockUrls && blockUrls.length ? blockUrls : (blockAds ? ADS : [])
  if (blocked.length) {
    try { await page.cdp('Network.setBlockedURLs', { urls: blocked }) } catch {}
  }

  // 批量模式下同一 Page 连续 goto 时，Next.js/Nuxt 类 SPA 会拦成本地路由跳转（只发 RSC/XHR，不发 HTML 文档），
  // 导致归档里只有资源没有页面本体。先回 about:blank 强制下一个导航是全新文档。
  if (freshDocument) { try { await page.goto('about:blank', { timeout: 15000 }) } catch {} }

  // 边交互边收割响应体：Chrome 响应体缓冲区有限，多步交互后较早的响应会被释放，必须逐步取回
  const responses = []
  async function harvest() {
    await drain()
    for (const [id, r] of pending) {
      if (r.harvested || !r.done || r.failed || r.status === null) continue
      r.harvested = true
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
  }

  // 部分站点 load 事件被第三方脚本/游戏 iframe 拖死（goto 60s 超时但文档已可读）：超时后继续，靠 settle() 收尾
  await page.goto(start, { timeout: 60000 }).catch(e => console.log('goto 超时/失败（继续录制）：' + String((e && e.message) || e).slice(0, 120)))
  await page.waitForLoadState().catch(() => {})
  await sleep(quietMs)
  if (explore) await warm(page)
  // 交互步骤（启动参数 --steps <json> 传进来）：到达需要点击才出现的子视图，期间响应同样被录制
  if (Array.isArray(P.steps)) {
    await sleep(500)
    for (const st of P.steps) {
      try {
        if (st.goto) { await page.goto(st.goto, { timeout: 60000 }); await page.waitForLoadState().catch(() => {}) }
        else if (st.click || st.selector) {
          // selector：CSS 选择器；click：按钮文本（精确前缀匹配）；scope=dialog 限制在弹窗内
          const pt = await page.evaluate(`(() => {
            const root = ${JSON.stringify(st.scope || '')} === 'dialog' ? (document.querySelector('[role=dialog]') || document) : document
            const sel = ${JSON.stringify(st.selector || '')}
            const txt = ${JSON.stringify(st.click || '')}
            let el = sel ? root.querySelector(sel)
              : [...root.querySelectorAll('button,[role=button],a,summary,[role=tab]')].find(b => (b.innerText || '').trim().startsWith(txt))
            if (!el) return null
            const r = el.getBoundingClientRect()
            if (!r.width || !r.height) return null
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
          })()`)
          if (!pt) { console.log('STEPS: 未找到元素 ' + (st.selector || st.click)); continue }
          await page.mouse.click(pt.x, pt.y, { label: 'steps ' + (st.selector || st.click) })
        }
        else if (st.key) { await page.keyboard.press(st.key) }
        else if (st.wait) { await sleep(st.wait); continue }
        await sleep(st.after ?? (st.goto ? 2000 : (st.click || st.selector) ? 1500 : 500))
        await harvest()  // 边点边收：避免后续步骤把早先步骤的响应体挤出 Chrome 缓冲区
      } catch (e) { console.log('STEPS 步骤失败 ' + JSON.stringify(st) + ': ' + (e && e.message || e)) }
    }
    await sleep(500)
  }
  await sleep(500)
  await settle()

  // 收尾：收割剩余响应体（已收割的跳过）
  await harvest()

  // 主文档兜底：只要「请求的 URL 本身」没有 HTML 条目，就用渲染后的 DOM 合成一条。
  // 场景：SPA 重定向到带参数 URL（Next middleware rewrite）、客户端路由只发 RSC、
  // 或服务端返回非 html 内容——不补的话回放时该路径直接 599/404。
  let origin = start, docHtml = ''
  try { origin = await page.evaluate(() => location.origin) } catch {}
  try { docHtml = await page.evaluate(() => document.documentElement.outerHTML) } catch {}
  const norm = u => { try { const x = new URL(u); return x.origin + x.pathname + x.search } catch { return u } }
  const startKey = norm(start)
  const hasStartDoc = responses.some(r => (r.headers['content-type'] || '').includes('html') && norm(r.url) === startKey)
  if (!hasStartDoc && docHtml) {
    responses.unshift({
      method: 'GET', url: start, status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      bodyB64: Buffer.from(docHtml, 'utf8').toString('base64'),
    })
  }

  return { start, origin, docHtml, responses }
}

async function openPage(spaceId, name) {
  // 复用已登录 TaskSpace（登录态在 ego profile 内）；无 spaceId 时新建（仅适合公开站）
  const task = spaceId ? await taskSpace(spaceId) : await taskSpace(name + ' ' + Date.now())
  const page = (await task.pages())[0] || await task.newPage()
  return page
}

// 单页模式（保持向后兼容）
// 重要：ego 的 TaskSpace 用完后必须 finish()，否则 space 会持续累积，
// 拓到上限后新建的 space 会降级/复用，导致部分页面拿不到 HTML 文档（表现为归档里大片页面只剩资源）。
export async function run(P = {}) {
  const ownsSpace = !P.spaceId
  const task = await (P.spaceId ? taskSpace(P.spaceId) : taskSpace('uiforge-capture ' + Date.now()))
  try {
    const page = (await task.pages())[0] || await task.newPage()
    return await captureOne(page, P.start, P)
  } finally {
    if (ownsSpace) { try { await task.finish({ keep: false }) } catch {} }
  }
}

// 批量模式：同一 ego 进程 + 同一 Page 顺序抓多个 URL，省掉每页 5~8s 的进程/space 创建开销。
// 单页失败自动重试 retries 次（默认 1），失败项记入 results[].error 而不中断整批。
export async function runBatch(P = {}) {
  const { urls = [], retries = 1 } = P
  const ownsSpace = !P.spaceId
  const task = await (P.spaceId ? taskSpace(P.spaceId) : taskSpace('uiforge-batch ' + Date.now()))
  const page = (await task.pages())[0] || await task.newPage()
  const results = []
  const t0 = Date.now()
  let ok = 0, failed = 0
  for (let i = 0; i < urls.length; i++) {
    const u = urls[i]
    let attempt = 0, res = null, err = null
    while (attempt <= retries && !res) {
      try { res = await captureOne(page, u, { ...P, freshDocument: true }) }
      catch (e) { err = e; attempt++; if (attempt <= retries) await sleep(2000) }
    }
    if (res) { ok++; results.push({ ok: true, ...res }) }
    else { failed++; results.push({ ok: false, start: u, error: String((err && err.message) || err) }) }
    const done = i + 1
    const avg = (Date.now() - t0) / done / 1000
    const etaMin = Math.round(avg * (urls.length - done) / 60)
    console.log('[' + done + '/' + urls.length + '] ' + (res ? 'ok' : 'FAIL') + ' ' + avg.toFixed(1) + 's/页 剩余约 ' + etaMin + ' 分钟 ' + u)
  }
  console.log('BATCH_DONE ok=' + ok + ' failed=' + failed)
  if (ownsSpace) { try { await task.finish({ keep: false }) } catch {} }
  return { results, ok, failed }
}

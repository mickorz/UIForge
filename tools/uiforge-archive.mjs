#!/usr/bin/env node
// uiforge-archive — the COMPLETE behavior clone. Not a re-render of one state: a record of the
// site's real code + all its network, replayed so the ORIGINAL JavaScript runs against cached
// responses. Click a tab and it switches; filter a list and it updates; scroll and it lazy-loads
// — because it is the real code, driven by the data it actually received. This is the Webrecorder
// / replayweb.page model (record everything, intercept every request on replay), adapted to a
// self-contained folder + a zero-dependency static replay server (no service worker, no HTTPS).
//
// Usage:
//   node uiforge-archive.mjs <url> --out-dir ./archive [--explore] [--headed] [--profile dir] [--viewport WxH]
//   node uiforge-archive.mjs --urls urls.txt --out-dir ./archive --ego   (batch: one ego process, resumable)
//   then:  node ./archive/serve.mjs   → open the printed http://localhost:PORT

import process from 'node:process'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { loadChromium, launchFor, challengeGoto } from './uiforge-capture.mjs'

const argv = process.argv.slice(2)
if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
  console.log(`\n  uiforge-archive — record a site's code + network, replay it so the REAL behavior runs offline.\n\n  node uiforge-archive.mjs <url> --out-dir ./archive [--explore] [--headed] [--profile dir] [--viewport WxH]\n        [--ego]  capture inside the user's ego-lite browser (session from the ego profile; no auth.json needed)\n  then  node ./archive/serve.mjs  and open the printed URL.\n`)
  process.exit(0)
}
const valAt = n => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : null }
const outDir = valAt('--out-dir') || './archive'
const [vw, vh] = (valAt('--viewport') || '1440x900').split('x').map(Number)
const explore = argv.includes('--explore')
const capOpts = { headed: argv.includes('--headed'), profile: valAt('--profile'), storageState: valAt('--storage-state') }
// --ego：用 ego-lite 作为捕获引擎（登录态在 ego profile 内，抓取必须发生在该浏览器里）
const useEgo = argv.includes('--ego') || process.env.UIFORGE_EGO === '1'
// --block <pattern> 可多次，覆盖默认广告名单；--no-block 关闭拦截
const blockList = argv.reduce((acc, a, i) => (a === '--block' && argv[i + 1] ? [...acc, argv[i + 1]] : acc), [])
const egoCmd = valAt('--ego-cmd') || process.env.EGO_BROWSER_CMD || (process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser')
const egoSpaceRaw = valAt('--ego-space') || process.env.EGO_TASK_SPACE_ID || null
// --steps <file.json> 交互步骤（仅 ego 模式）：[{wait},{goto},{click,scope,after},{key}]，用于到达要点开才出现的子视图
const stepsFile = valAt('--steps')
const steps = stepsFile ? JSON.parse(readFileSync(stepsFile, 'utf8')) : null
const egoSpace = egoSpaceRaw ? (Number(egoSpaceRaw) || egoSpaceRaw) : null
const valueIdx = new Set(); for (const nm of ['--out-dir', '--viewport', '--profile', '--storage-state', '--ego-cmd', '--ego-space', '--block', '--urls', '--steps']) { const i = argv.indexOf(nm); if (i >= 0) valueIdx.add(i + 1) }
let start = argv.find((a, idx) => !a.startsWith('--') && !valueIdx.has(idx))
let prevStartNorm = null, prevOrigin = null
const urlsFile = valAt('--urls')
if (!start && !urlsFile) { console.error('  no url'); process.exit(1) }

const MAX_BODY = 12 * 1024 * 1024
const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36) }

// The archive is a BROWSABLE, EDITABLE mirror — every response is written at a real path that
// mirrors its URL, with a real extension, so you can open the folder, read the HTML/JS/CSS/JSON,
// and edit any text response (the replay server reads files fresh per request, so edits show up).
const extFromCt = ct => { ct = (ct || '').toLowerCase()
  if (ct.includes('html')) return '.html'
  if (ct.includes('javascript') || ct.includes('ecmascript')) return '.js'
  if (ct.includes('json')) return '.json'
  if (ct.includes('css')) return '.css'
  if (ct.includes('image/svg')) return '.svg'
  if (ct.includes('png')) return '.png'
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg'
  if (ct.includes('webp')) return '.webp'
  if (ct.includes('gif')) return '.gif'
  if (ct.includes('avif')) return '.avif'
  if (ct.includes('icon')) return '.ico'
  if (ct.includes('woff2')) return '.woff2'
  if (ct.includes('woff')) return '.woff'
  if (ct.includes('ttf')) return '.ttf'
  if (ct.includes('otf')) return '.otf'
  if (ct.includes('x-component')) return '.rsc.txt'   // Next.js RSC flight — readable as text
  if (ct.includes('text/plain')) return '.txt'
  if (ct.includes('xml')) return '.xml'
  if (ct.includes('mp4')) return '.mp4'
  if (ct.includes('webm')) return '.webm'
  return '.bin' }
const sanitize = s => s.replace(/[?#]/g, '_').replace(/[^a-zA-Z0-9._/\-]/g, '_').replace(/\.{2,}/g, '_').replace(/^\/+/, '').replace(/\/{2,}/g, '/')
// readable, collision-safe relative path for a response, mirroring host + pathname (+ query hash)
function relFor(method, url, ct, used) {
  let host = 'site', pathname = '/', search = ''
  try { const u = new URL(url); host = u.hostname || 'site'; pathname = u.pathname || '/'; search = u.search } catch {}
  let base = (pathname.endsWith('/') || pathname === '') ? host + pathname + 'index' : host + pathname
  base = sanitize(base)
  const hasExt = /\.[a-zA-Z0-9]{1,6}$/.test(base)
  const meth = (method && method !== 'GET') ? '__' + method.toLowerCase() : ''
  let rel
  if (hasExt) {
    // static asset — the path already identifies it; skip the query cache-buster (?dpl, ?v …),
    // keep only a non-GET marker. Real collisions still fall through to the ~n disambiguator below.
    rel = meth ? base.replace(/(\.[a-zA-Z0-9]{1,6})$/, meth + '$1') : base
  } else {
    // extensionless (a route / API / RSC) — the query often selects the content, so keep its hash
    rel = base + (search ? '__q' + hash(search) : '') + meth + extFromCt(ct)
  }
  let out = rel, n = 1
  while (used.has(out)) { out = rel.replace(/(\.[a-zA-Z0-9.]+)$/, `~${n}$1`); if (out === rel) out = `${rel}~${n}`; n++ }
  used.add(out); return out
}

// In-page exploration to WARM the cache: fire the interactions that lazy-load data or reveal
// client-side state, so their responses get recorded. Bounded + safe (no navigations away).
async function warm(page) {
  try {
    await page.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms))
      // 1. scroll the whole page (infinite scroll / lazy sections)
      for (let y = 0; y < document.body.scrollHeight; y += innerHeight * 0.9) { window.scrollTo(0, y); await sleep(120) }
      window.scrollTo(0, 0); await sleep(150)
      // 2. click in-page controls that swap content WITHOUT navigating: tabs, aria toggles,
      //    "load more"/"show more"/pagination. Never click a plain <a href> (would navigate).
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

// ego-lite 批量捕获：一次 spawn、同一个 ego space 顺序抓多个 URL（省掉每页 5~8s 的进程/space 创建）
// timeout 按页数缩放（默认 120s/页 + 120s 余量），否则长任务会被过早杀掉
async function captureViaEgoBatch(urls, { explore, norm }) {
  mkdirSync(outDir, { recursive: true })
  const outFile = path.resolve(outDir, '.ego-batch.json').split(path.sep).join('/')
  const selfDir = path.dirname(fileURLToPath(import.meta.url))
  const runner = [
    'const fs = await import("node:fs/promises")',
    'const P = ' + JSON.stringify({ urls, explore, steps, spaceId: egoSpace, blockAds: !argv.includes('--no-block'), blockUrls: blockList }),
    'const MOD = await import(' + JSON.stringify(pathToFileURL(path.join(selfDir, 'ego-capture.mjs')).href) + ')',
    'const r = await MOD.runBatch(P)',
    'await fs.writeFile(' + JSON.stringify(outFile) + ', JSON.stringify(r))',
    'console.log("CAPTURE_DONE")',
  ].join('\n')
  const child = spawn(egoCmd, ['nodejs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  let spawnErr = ''
  child.stdout.on('data', d => process.stdout.write(d))
  const killT = setTimeout(() => { try { child.kill() } catch {} }, Math.max(600000, urls.length * 120000 + 120000))
  child.stdin.write(runner); child.stdin.end()
  const code = await new Promise(resolve => { child.on('error', e => { spawnErr = String(e); resolve(-1) }); child.on('exit', c => resolve(c)) })
  clearTimeout(killT)
  if (code !== 0) throw new Error('ego-browser batch capture failed (exit ' + code + ') ' + spawnErr)
  const data = JSON.parse(readFileSync(outFile, 'utf8'))
  try { rmSync(outFile) } catch {}
  return data.results || []
}

// ego-lite 捕获引擎：spawn `ego-browser nodejs`，stdin 注入 runner（动态 import ego-capture.mjs），
// 结果 JSON 落到 outDir/.ego-capture.json 后读回。登录态在 ego profile 内，无需 auth.json。
async function captureViaEgo(startUrl, { explore, norm }) {
  // steps 来自模块顶层 --steps 参数
  mkdirSync(outDir, { recursive: true })
  const outFile = path.resolve(outDir, '.ego-capture.json').split(path.sep).join('/')   // ego 脚本不继承 cwd，必须绝对路径
  const selfDir = path.dirname(fileURLToPath(import.meta.url))
  const runner = [
    'const fs = await import("node:fs/promises")',
    'const P = ' + JSON.stringify({ start: startUrl, explore, steps, spaceId: egoSpace, blockAds: !argv.includes('--no-block'), blockUrls: blockList }),
    'const MOD = await import(' + JSON.stringify(pathToFileURL(path.join(selfDir, 'ego-capture.mjs')).href) + ')',
    'const r = await MOD.run(P)',
    'await fs.writeFile(' + JSON.stringify(outFile) + ', JSON.stringify(r))',
    'console.log("CAPTURE_DONE")',
  ].join('\n')
  const child = spawn(egoCmd, ['nodejs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  let spawnErr = ''
  child.stdout.on('data', d => process.stdout.write(d))
  const killT = setTimeout(() => { try { child.kill() } catch {} }, 240000)
  child.stdin.write(runner); child.stdin.end()
  const code = await new Promise(resolve => { child.on('error', e => { spawnErr = String(e); resolve(-1) }); child.on('exit', c => resolve(c)) })
  clearTimeout(killT)
  if (code !== 0) throw new Error('ego-browser capture failed (exit ' + code + ') ' + spawnErr)
  const data = JSON.parse(readFileSync(outFile, 'utf8'))
  try { rmSync(outFile) } catch {}
  const rec = new Map()
  for (const r of data.responses || []) rec.set(r.method + ' ' + norm(r.url), { method: r.method, url: r.url, status: r.status, headers: r.headers, body: Buffer.from(r.bodyB64, 'base64') })
  return { rec, docHtml: data.docHtml || '', origin: data.origin || startUrl }
}

async function run() {
  const B = '\x1b[1m', D = '\x1b[2m', G = '\x1b[32m', C = '\x1b[36m', X = '\x1b[0m'
  const rec = new Map()   // "METHOD normUrl" → { method, url, status, headers, body:Buffer }
  const norm = u => { try { const x = new URL(u); for (const p of ['__nextDataReq', '_', 'cb', 'ts', 'timestamp']) x.searchParams.delete(p); return x.origin + x.pathname + (x.search || '') } catch { return u } }
  let docHtml = '', origin = start

  if (useEgo) {
    // 登录态在 ego profile 内（HttpOnly cookie 无法导出），捕获发生在 ego 浏览器里，无需 --storage-state
    if (capOpts.storageState) console.log(`    ${D}--storage-state ignored in ego mode: session lives in the ego profile${X}`)
      // 批量模式：单进程 + 单 space 顺序抓，结果合并进同一个 archive
    if (urlsFile) {
      if (!existsSync(urlsFile)) { console.error(`  找不到 URL 清单: ${urlsFile}`); process.exit(1) }
      const urls = readFileSync(urlsFile, 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
      // 断点续抓：<out-dir>/.ego-done 里已记录的 URL 跳过
      const doneFile = path.resolve(outDir, '.ego-done')
      const doneSet = new Set(existsSync(doneFile) ? readFileSync(doneFile, 'utf8').split('\n').map(s => s.trim()).filter(Boolean) : [])
      const todo = urls.filter(u => !doneSet.has(u))
      if (doneSet.size) console.log(`    ${D}断点续抓：已完成 ${doneSet.size} 页，本次待抓 ${todo.length} 页${X}`)
      if (!todo.length) { console.log(`    ${G}清单已全部完成${X}`); process.exit(0) }
      console.log(`\n  ${B}UIForge archive${X} ${D}(ego engine · batch ${todo.length} urls${egoSpace ? ' space ' + egoSpace : ''})${X}`)
      const results = await captureViaEgoBatch(todo, { explore, norm })
      let failN = 0
      for (const r of results) {
        if (!r.ok) { failN++; continue }
        for (const resp of r.responses || []) {
          rec.set(resp.method + ' ' + norm(resp.url), {
            method: resp.method, url: resp.url, status: resp.status,
            headers: resp.headers, body: Buffer.from(resp.bodyB64, 'base64'),
          })
        }
        appendFileSync(doneFile, r.start + '\n')
        if (!docHtml) { docHtml = r.docHtml || ''; origin = r.origin || r.start }
      }
      console.log(`    ${C}batch${X} ${D}ok=${results.length - failN} failed=${failN}${X}`)
    } else {
      const ego = await captureViaEgo(start, { explore, norm })
      for (const [k, v] of ego.rec) rec.set(k, v)
      docHtml = ego.docHtml; origin = ego.origin
    }
  } else {
    const chromium = await loadChromium()
    if (!chromium) { console.error('  Playwright not found'); process.exit(3) }
    const { page, close } = await launchFor(chromium, { width: vw, height: vh }, capOpts)
    const add = async r => {
      try {
        const req = r.request(); const method = req.method(); const url = r.url()
        if (/^data:|^blob:/.test(url)) return
        const key = method + ' ' + norm(url)
        const body = await r.body().catch(() => null); if (!body || body.length > MAX_BODY) return
        const h = r.headers(); const headers = {}
        for (const k of Object.keys(h)) { const lk = k.toLowerCase(); if (['content-encoding', 'content-length', 'transfer-encoding', 'set-cookie', 'strict-transport-security', 'content-security-policy'].includes(lk)) continue; headers[lk] = h[k] }
        rec.set(key, { method, url, status: r.status(), headers, body })
      } catch {}
    }
    page.on('response', add)

    try {
      console.log(`\n  ${B}UIForge archive${X} ${D}← ${start}${X}`)
      await challengeGoto(page, start)
      await page.waitForTimeout(1200)
      if (explore) { process.stdout.write(`    ${C}exploring${X} ${D}(warming cache: scroll + in-page controls)…${X}\n`); await warm(page) }
      await page.waitForTimeout(500)
      origin = await page.evaluate(() => location.origin).catch(() => start)
      docHtml = await page.content().catch(() => '')
    } finally { await close() }
  }

  // 批量模式增量：把 out-dir 已有 index.json 的条目读回，避免补抓把之前的页面冲掉
  // （写 archive 是整目录重建，不是 append）
  if (urlsFile && existsSync(path.join(outDir, 'index.json'))) {
    try {
      const prev = JSON.parse(readFileSync(path.join(outDir, 'index.json'), 'utf8'))
      let kept = 0
      for (const e of prev.entries || []) {
        if (!e || !e.key || rec.has(e.key)) continue
        try {
          const body = readFileSync(path.join(outDir, 'files', e.file))
          rec.set(e.key, { method: e.method, url: e.url, status: e.status, headers: e.headers || {}, body })
          kept++
        } catch {}
      }
      // 沿用旧归档的入口基准（批量模式没有位置参数 start，不能让它变成 undefined）
      if (!start && prev.start) { start = prev.start; docHtml = docHtml || '' }
      if (prev.startNorm) prevStartNorm = prev.startNorm
      if (prev.origin) prevOrigin = prev.origin
      console.log(`    ${D}增量合并：保留已有 ${kept} 条条目${X}`)
    } catch (e) { console.log(`    ${D}旧 index.json 读取失败（忽略）: ${e.message}${X}`) }
  }

  // pick the main-document record for '/', else fall back to the rendered content()
  const startNorm = prevStartNorm || norm(start)
  const docRec = [...rec.values()].find(r => norm(r.url) === startNorm && (r.headers['content-type'] || '').includes('html'))

  /* ---------------- write the archive (a browsable, editable mirror) ---------------- */
  const filesDir = path.join(outDir, 'files')
  mkdirSync(filesDir, { recursive: true })
  const used = new Set()
  const manifest = []
  for (const [key, r] of rec) {
    const ct = r.headers['content-type'] || ''
    let file = relFor(r.method, r.url, ct, used)
    try {
      const abs = path.join(filesDir, file); mkdirSync(path.dirname(abs), { recursive: true }); writeFileSync(abs, r.body)
    } catch {
      // a path that's both a file and a directory (or otherwise unwritable) → hashed fallback
      file = '_blobs/' + hash(key) + extFromCt(ct); used.add(file)
      const abs = path.join(filesDir, file); mkdirSync(path.dirname(abs), { recursive: true }); writeFileSync(abs, r.body)
    }
    manifest.push({ key, method: r.method, url: r.url, status: r.status, headers: r.headers, file, ct })
  }
  // if we never captured a real HTML document response, synthesize one from the rendered DOM
  if (!docRec && docHtml) {
    let host = 'site'; try { host = new URL(start).hostname || 'site' } catch {}
    const file = sanitize(host + '/index.html')
    const abs = path.join(filesDir, file); mkdirSync(path.dirname(abs), { recursive: true }); writeFileSync(abs, Buffer.from(docHtml))
    manifest.push({ key: 'GET ' + startNorm, method: 'GET', url: start, status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, file, ct: 'text/html', synth: true })
  }
  writeFileSync(path.join(outDir, 'index.json'), JSON.stringify({ start, startNorm, origin, count: manifest.length, entries: manifest }))
  writeFileSync(path.join(outDir, 'serve.mjs'), SERVER)
  writeFileSync(path.join(outDir, 'README.md'), `# UIForge behavior archive — ${start}\n\nA complete, offline replica that RUNS THE REAL CODE against recorded responses. Client-side interactions (tabs, filters, lists, accordions, motion, scroll) work because it is the site's own JavaScript, replaying its own data.\n\n\`\`\`bash\nnode serve.mjs        # zero-dependency replay server\n\`\`\`\n\nThen open the printed http://localhost URL. ${manifest.length} responses archived.\n\n## Browse & edit it\n\nEverything is under \`files/\` as a **readable mirror of the site** — real folders, real filenames, real extensions (\`.html\`, \`.js\`, \`.css\`, \`.json\`, fonts, images), not opaque blobs. Open any of it. **Edit a text response** (e.g. \`files/${(() => { try { return new URL(start).hostname } catch { return 'site' } })()}/index.html\`) and re-run \`node serve.mjs\` — the change shows up, because the server reads files fresh on every request. \`index.json\` maps each request → its file.\n\nEditing minified vendor JS by hand is painful, though. If you want a **clean, componentized copy you can actually develop** — editable React with the site's real classes + real CSS, your own content — generate a **Restore** instead (\`uiforge-restore\` / \`/uiforge:clone --restore\`). The Archive is for *behavior* (it runs the real JS); the Restore is for *editing* (a pixel-identical but **static** React snapshot — it consumes THIS archive, it does not re-scrape the site).\n\nServer-dependent actions only replay if their response was recorded during capture — run with \`--explore\` and interact more to widen coverage.\n`)

  const xhr = manifest.filter(m => /json|x-component|javascript|text\/plain/.test(m.ct) && !/html|css|font|image/.test(m.ct)).length
  console.log(`    ${C}recorded${X}   ${G}${manifest.length}${X} responses ${D}(scripts, css, ${xhr} data/API payloads, fonts, images)${X}`)
  console.log(`    ${C}mirror${X}     ${G}${outDir}/files/${X}  ${D}browsable + editable (real filenames/exts; edit a text file → replay reflects it)${X}`)
  console.log(`    ${C}replay${X}     ${G}${outDir}/${X}  ${D}→ node serve.mjs${X}`)
  console.log(`\n    ${D}cd ${outDir} && node serve.mjs${X}   ${D}(want an editable React copy instead? use Restore: /uiforge:clone --restore)${X}\n`)
}

/* ============ the zero-dependency replay server (written into the archive) ============ */
const SERVER = `#!/usr/bin/env node
// UIForge replay server — serves every recorded response from the archive so the site's own
// code runs offline. Exact URL match first, then normalized (volatile query params dropped),
// then pathname-only. No dependencies.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const idx = JSON.parse(readFileSync(path.join(HERE, 'index.json'), 'utf8'))
const norm = u => { try { const x = new URL(u); for (const p of ['__nextDataReq', '_', 'cb', 'ts', 'timestamp']) x.searchParams.delete(p); return x.origin + x.pathname + (x.search || '') } catch { return u } }
const byKey = new Map(), byNorm = new Map(), byPath = new Map()
// 尾斜杠等价：/x 与 /x/ 视为同一路由（Next.js 站经常给出带尾斜杠的链接，不归一化就 204 空白）
const np = p => (p.length > 1 ? p.replace(/\\/+$/, '') : p)
for (const e of idx.entries) { byKey.set(e.key, e); byNorm.set(e.method + ' ' + norm(e.url), e); try { byPath.set(e.method + ' ' + np(new URL(e.url).pathname), e) } catch {} }
const PORT = +(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'   // local replay; set HOST=0.0.0.0 to expose it
const inject = \`<script>(function(){try{var _d=Date;Date=class extends _d{constructor(){super(1751328000000)}static now(){return 1751328000000}};}catch(e){}
navigator.sendBeacon=function(){return true};try{window.WebSocket=function(){return{send:function(){},close:function(){},addEventListener:function(){}}}}catch(e){}})();</script>\`
http.createServer((req, res) => {
  const full = idx.origin + req.url
  const isRoot = req.url === '/' || req.url === '' || req.url.startsWith('/?')
  let e = byKey.get(req.method + ' ' + full) || byNorm.get(req.method + ' ' + norm(full)) || byPath.get(req.method + ' ' + np(req.url.split('?')[0]))
  if (!e && isRoot) e = idx.entries.find(x => norm(x.url) === idx.startNorm && (x.ct || '').includes('html')) || idx.entries.find(x => (x.ct || '').includes('text/html')) || idx.entries[0]
  if (!e) { res.writeHead(204, { 'access-control-allow-origin': '*' }); return res.end() }
  // The archive is documented as editable, so a file may have been renamed or deleted since
  // capture. Never let that throw out of the handler — an uncaught error here kills the server.
  let body
  try { body = readFileSync(path.join(HERE, 'files', e.file)) }
  catch {
    console.error('  [replay] missing file for ' + e.url + ' → files/' + e.file)
    res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end()
  }
  const h = Object.assign({}, e.headers, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' })
  for (const k of Object.keys(h)) h[k] = String(h[k]).replace(/[\\r\\n]+\\s*/g, ', ')
  if ((e.ct || '').includes('text/html')) { let s = body.toString('utf8').replace(/<head[^>]*>/i, m => m + inject); body = Buffer.from(s) }
  h['content-length'] = body.length
  res.writeHead(e.status && e.status < 500 ? e.status : 200, h); res.end(body)
}).on('error', err => {
  if (err.code === 'EADDRINUSE') console.error('\\n  port ' + PORT + ' is busy — retry with:  PORT=' + (PORT + 1) + ' node serve.mjs\\n')
  else console.error('\\n  replay server error: ' + err.message + '\\n')
  process.exit(1)
}).listen(PORT, HOST, () => console.log('\\n  UIForge replay → http://localhost:' + PORT + '  (' + idx.count + ' responses, ' + idx.start + ')\\n'))
`

run().catch(e => { console.error(`\n  archive failed: ${e && e.message ? e.message : e}\n`); process.exit(2) })

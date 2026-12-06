/**
 * 截 dsh-cursor-acp 面板的图，存进仓库 screenshots/。
 *
 * 走 CDP：先整页截图，再按分区元素 boundingBox 裁出「模型目录」与「连接与运行」，
 * 这样不依赖 --window-size 猜高度（headless Chrome 的 --screenshot 不认 clip）。
 * 面板数据来自真实运行中的 DSH，直接访问真实 URL（file:// 下相对 API 路径会 Failed to fetch）。
 */
import { mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BASE = process.env.PANEL_BASE ?? 'http://127.0.0.1:3705/plugins/dsh-cursor-acp'
const OUT = join(ROOT, 'screenshots')
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const URL_ = `${BASE}/?lang=zh&embed=1&theme=dark`
const WIDTH = 1120

const shots = [
  { name: 'panel-zh.png', selector: null },
  { name: 'panel-zh-models.png', selector: '#sec-models' },
  { name: 'panel-zh-settings.png', selector: '#sec-advanced' },
]

await mkdir(OUT, { recursive: true })

const port = 9300 + Math.floor(Math.random() * 400)
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--force-dark-mode', `--remote-debugging-port=${port}`,
  `--window-size=${WIDTH},1400`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] })

let wsUrl = ''
chrome.stderr.on('data', (d) => {
  const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d))
  if (m) wsUrl = m[1]
})
for (let i = 0; i < 100 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100))
if (!wsUrl) throw new Error('chrome did not expose a devtools endpoint')

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = targets.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener('open', r, { once: true }))

let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(String(ev.data))
  const p = pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  if (msg.error) p.reject(new Error(msg.error.message))
  else p.resolve(msg.result)
})
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})

await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1400, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: URL_ })

// 等面板把数据渲染完：模型行、账号行、额度卡都出现
const ready = await send('Runtime.evaluate', {
  awaitPromise: true,
  returnByValue: true,
  expression: `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 150; i++) {
      if (document.querySelector('.mrow') && document.querySelector('.acct') && document.querySelector('.qcard, .quota-card')) return 'ok';
      await wait(100);
    }
    return 'timeout: ' + (document.querySelector('.mrow') ? '' : 'no .mrow ') + (document.querySelector('.acct') ? '' : 'no .acct ');
  })()`,
})
console.log('panel ready:', ready.result.value)
await new Promise((r) => setTimeout(r, 800))

for (const shot of shots) {
  let clip
  if (shot.selector) {
    const box = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => { const n = document.querySelector(${JSON.stringify(shot.selector)}); if (!n) return null; const r = n.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })()`,
    })
    if (!box.result.value) { console.log(shot.name, 'selector not found'); continue }
    clip = { ...box.result.value, scale: 1 }
  } else {
    const metrics = await send('Page.getLayoutMetrics')
    const size = metrics.cssContentSize ?? metrics.contentSize
    clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
  }
  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    ...(shot.selector ? { clip } : { clip }),
  })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(OUT, shot.name), Buffer.from(data, 'base64'))
  console.log(shot.name, `${Math.round(clip.width)}x${Math.round(clip.height)}`)
}

ws.close()
chrome.kill()

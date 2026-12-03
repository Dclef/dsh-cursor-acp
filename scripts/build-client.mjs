/**
 * 把 `src/client/index.ts` 复制成 DSH Client 可直接加载的 `dist/client.js`。
 * 该客户端是手写 ESM（无 JSX、无外部 UI 依赖），不需要打包，只需原样交付并
 * 断言产物中没有 Node 原生模块导入。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'src', 'client', 'index.ts')
const outFile = join(root, 'dist', 'client.js')

const code = readFileSync(source, 'utf8')
if (/require\(["']node:/.test(code) || /from ["']node:/.test(code)) {
  throw new Error('客户端产物禁止引用 Node 原生模块（node:*）')
}
if (/from ['"]dsh-provider-ui['"]/.test(code)) {
  throw new Error('客户端产物禁止依赖 dsh-provider-ui（已改用自有面板）')
}

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, code, 'utf8')
console.log(`Built ${outFile} (${Buffer.byteLength(code, 'utf8')} bytes)`)

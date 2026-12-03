/**
 * 插件自有 HTTP 路由的同源防线。
 *
 * 这些路由挂在宿主 `/api` 之外，浏览器鉴权中间件看不到它们。
 * 只采纳宿主 connection 服务的 403（跨站拒绝），不把 401 变成登录门槛。
 * connection 不存在或抛错时，退回本地规则：拒绝 `sec-fetch-site: cross-site`，
 * 并在带了 Origin 时要求它和 Host 是同一个 host。
 */
export function createRouteFence(ctx: any): (req: any, res: any) => boolean {
  return (req, res) => {
    const rejection = rejectViaConnection(ctx, req) ?? rejectLocally(req)
    if (rejection === undefined) return true
    sendRejection(res, rejection)
    return false
  }
}

function rejectViaConnection(ctx: any, req: any): 403 | undefined {
  let connection: { requestRejection?: (input: { headers: unknown }) => unknown } | undefined
  try {
    connection = ctx?.get?.('connection')
  } catch {
    return undefined
  }
  if (typeof connection?.requestRejection !== 'function') return undefined
  try {
    return connection.requestRejection({ headers: req?.headers ?? {} }) === 403 ? 403 : undefined
  } catch {
    return rejectLocally(req)
  }
}

function rejectLocally(req: any): 403 | undefined {
  const headers = req?.headers ?? {}
  const fetchSite = header(headers, 'sec-fetch-site')
  if (fetchSite === 'cross-site') return 403
  const origin = header(headers, 'origin')
  if (origin === undefined) return undefined
  const host = header(headers, 'host')
  if (host === undefined) return 403
  try {
    return new URL(origin).host === new URL(`http://${host}`).host ? undefined : 403
  } catch {
    return 403
  }
}

function header(headers: any, name: string): string | undefined {
  if (typeof headers?.get === 'function') return headers.get(name) ?? undefined
  const value = headers?.[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

function sendRejection(res: any, status: 403): void {
  try {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end('this request did not come from the DSH page.\n')
  } catch {
    // 连接已经断开，没有可写的响应。
  }
}

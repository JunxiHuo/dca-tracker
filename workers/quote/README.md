# Portfolio Ledger Quote Worker

免 CORS 行情接口。默认使用 Yahoo Finance；设置 `MARKET_DATA_PROVIDER=schwab` 后使用 Charles Schwab Market Data Production。另外每天两次把账户所有者的嘉信交易记录同步进账本。Worker 不实现持仓查询、订单查询或下单能力。

## 部署步骤（首次 ~10 分钟）

```bash
cd workers/quote
npm install                              # 安装 wrangler
npx wrangler login                       # 浏览器登 Cloudflare 账号
npx wrangler kv namespace create QUOTE_CACHE
npx wrangler kv namespace create QUOTE_CACHE --preview
# 把上面两条命令打印的 id 填到 wrangler.toml 的 kv_namespaces

# 修改 wrangler.toml 里的 ALLOWED_ORIGINS 为你的 Cloudflare Pages 域名 + 本地开发地址
# 例：ALLOWED_ORIGINS = "https://dca.your-domain.pages.dev,http://localhost:5173"

npm run deploy                           # 部署
```

### 使用 Schwab Market Data

`SCHWAB_CLIENT_ID`、`SCHWAB_CLIENT_SECRET` 和 `SCHWAB_REDIRECT_URI` 必须用 Worker secret，不要写进 git。`SCHWAB_REFRESH_TOKEN` 由 OAuth callback 写入 `SCHWAB_TOKEN_STORE` KV，旧 Worker secret 只作为兜底兼容：

```bash
cd workers/quote
npx wrangler secret put SCHWAB_CLIENT_ID
npx wrangler secret put SCHWAB_CLIENT_SECRET
npx wrangler secret put SCHWAB_REDIRECT_URI
```

把 `workers/quote/wrangler.toml` 里的 `MARKET_DATA_PROVIDER` 改成 `schwab` 后重新部署。

首次授权：

1. `SCHWAB_REDIRECT_URI` 必须和 Schwab Developer Portal App 中配置的 Callback URL 完全一致，例如生产 Worker callback `https://dca-quote.891390734.workers.dev/api/schwab/oauth/callback`。
2. 设置 `SCHWAB_OWNER_USER_ID` 并部署 Worker，然后以该用户登录应用，在「数据健康」页点「重新授权」。授权链接 10 分钟内有效；授权、刷新和同步状态接口只响应该用户，未设置时返回 503。
3. 登录 Schwab 并授权。
4. 回调会用 `authorization_code` 换 token，并把新的 refresh token 写入 `SCHWAB_TOKEN_STORE` KV。页面不会显示 token。
5. 后续 access token 会在过期前自动通过 refresh token 刷新；如果 Schwab 返回新的 refresh token，Worker 会写回 KV。refresh token 缺失或失效时接口会返回明确错误，需要重新授权。

### 自动同步嘉信交易

前提：

1. Schwab Developer Portal 的应用开通 **Accounts and Trading Production**，开通后重新授权一次。
2. 数据库已执行 `0068_schwab_auto_sync.sql`。
3. 账本里已导入过一次嘉信 CSV，自动同步从最近一笔往后接。
4. 设置 secret：`SCHWAB_OWNER_USER_ID`（应用里的用户 ID）。嘉信登录下有多个账户时，再设置 `SCHWAB_ACCOUNT_LAST4`。

运行时间：UTC 12:15 和 22:15，以及每次授权成功之后。refresh token 7 天过期，过期期间漏掉的记录在重新授权后补上。

写入规则（`src/schwabSync.ts`）：

- 从账本最近一笔嘉信记录往前 30 天开始拉取，经 CSV 导入的同一套解析和数据库校验写入，只追加。
- 重叠期内一笔都对不上，或有记录与账本相似但不一致，整批不写，状态显示为停止。
- 期权、转仓、拆股、内部划转等无法判断的记录不写入，在「数据健康」页列出 90 天。

部署完成后会输出 URL（如 `https://dca-quote.your-account.workers.dev`），把它填到前端 `.env.local`：

```
VITE_QUOTE_WORKER_URL=https://dca-quote.your-account.workers.dev
```

## 接口

- `GET /api/quote?symbols=VOO,QQQM,SMH` — 多股报价，KV 缓存 1 分钟。返回：
- `GET /api/market/quotes?symbols=VOO,QQQM,SMH` — 同上，前端默认使用这个路径；Schwab provider 会批量请求 `/marketdata/v1/quotes`。
- Schwab provider 对含未限定交易所代码的请求若批量返回 400 或空报价，会逐标的重试；仍查不到的代码再单独查询 Yahoo Search。例如 `SIVE` 会解析到 Yahoo 的 `SIVE.ST`，响应仍保留应用中的 `SIVE` ticker，并标记为 Yahoo fallback。
  ```json
  {
    "quotes": [{"ticker": "VOO", "price": 532.4, "prevClose": 530.1, "change": 2.3, "changePct": 0.0043, "marketState": "REGULAR", "source": "yahoo", "asOf": "...", "fetchedAt": "...", "fallback": false, "providerLabel": "yahoo-v7"}],
    "cache": "miss"
  }
  ```
- `GET /api/chart?symbol=VOO&range=1y&interval=1d` — Yahoo v8 chart 透传，KV 缓存 1 小时。
- `GET /api/history?symbols=QQQ,SPY&range=10y` — 返回 `close` 和 `adjustedClose`，并写入 Supabase `daily_prices.close / adjusted_close`。`trade_date` 始终按 `America/New_York` 交易日保存。
- `GET /api/market/price-history?symbol=VOO` — 单标的日线历史价格；Schwab provider 请求 `/marketdata/v1/pricehistory`，支持继续透传 `periodType`、`period`、`frequencyType`、`frequency`、`startDate`、`endDate`。

定时任务在 UTC 22:15 收盘后同步价格，并在 UTC 12:15 再重试一次。若历史 candle 尚未发布，会先按收盘后 quote 写入 `is_provisional = true` 的日线；后续同步拿到正式 candle 后自动 reconcile。每次同步后都会调用 `refresh_due_performance_caches` 小批量刷新 dirty 的业绩曲线缓存。
- `GET /health` — 健康检查。

## 注意

- Yahoo 接口是非官方反向工程，实时性可能延迟，且未来可能被加限。Worker 会返回 `source`、`asOf`、`fetchedAt`、`realtime`、`delayMinutes`、`fallback` 等元数据，前端不要硬编码延迟分钟数。
- 单 IP 频繁触发可能被 Yahoo 限流；1 分钟缓存 + 前端限频轮询在单用户场景下基本不会撞墙。
- `User-Agent` header **不能省**，否则 401。
- Schwab 请求有硬性 endpoint allow-list：行情只允许 `/marketdata/v1/`；交易同步只允许 `GET /trader/v1/accounts/accountNumbers` 和 `GET /trader/v1/accounts/{hash}/transactions`。其他 account/order/position 接口在发出请求前被拒绝。
- 401 会 refresh token 后重试一次；429 会按 `Retry-After` 或默认 1 秒退避一次，不会死循环。
- 日志会脱敏 `client_secret`、`access_token`、`refresh_token` 和 Bearer token。

/**
 * 自包含设置面板。不引用外部脚本、样式或字体。
 * 接口数据只用 textContent / createElement 写进页面，杜绝 XSS。
 * 嵌入 DSH 时通过同源 window.parent 自动同步宿主配色令牌（--dsw-alias-*）与高度。
 */
export function renderPanelHtml(bootstrap: unknown): string {
  const bootObj = (bootstrap && typeof bootstrap === 'object') ? (bootstrap as Record<string, unknown>) : {}
  const initialLang = bootObj.lang === 'en' ? 'en' : 'zh'
  const initialEmbed = bootObj.embedded === true
  const json = JSON.stringify(bootstrap ?? {}).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="${initialLang}"${initialEmbed ? ' class="embedded"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cursor ACP</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f1116;
    --surface: #161922;
    --surface-2: #1c202c;
    --surface-hover: rgba(255, 255, 255, .048);
    --surface-active: rgba(255, 255, 255, .085);
    --border: rgba(255, 255, 255, .085);
    --border-strong: rgba(255, 255, 255, .16);
    --fg: #eef1f6;
    --fg-secondary: #a1a8b8;
    --fg-muted: #70788a;
    --accent: #6366f1;
    --accent-soft: color-mix(in srgb, var(--accent) 14%, transparent);
    --accent-border: color-mix(in srgb, var(--accent) 36%, transparent);
    --on-accent: #ffffff;
    --good: #34d399;
    --good-soft: color-mix(in srgb, var(--good) 14%, transparent);
    --warn: #f59e0b;
    --warn-soft: color-mix(in srgb, var(--warn) 14%, transparent);
    --bad: #f87171;
    --bad-soft: color-mix(in srgb, var(--bad) 14%, transparent);
    --shadow: 0 1px 2px rgba(0, 0, 0, .24);
    --radius-lg: 14px;
    --radius-md: 10px;
    --radius-sm: 8px;
    --font: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", "SFMono-Regular", Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      color-scheme: light;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f2f4f7;
      --surface-hover: rgba(15, 23, 42, .042);
      --surface-active: rgba(15, 23, 42, .075);
      --border: rgba(15, 23, 42, .09);
      --border-strong: rgba(15, 23, 42, .16);
      --fg: #111827;
      --fg-secondary: #4b5563;
      --fg-muted: #6b7280;
      --accent: #4f46e5;
      --on-accent: #ffffff;
      --good: #10b981;
      --warn: #d97706;
      --bad: #dc2626;
      --shadow: 0 1px 3px rgba(15, 23, 42, .05);
    }
  }
  :root[data-theme="light"] {
    color-scheme: light;
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f2f4f7;
    --surface-hover: rgba(15, 23, 42, .042);
    --surface-active: rgba(15, 23, 42, .075);
    --border: rgba(15, 23, 42, .09);
    --border-strong: rgba(15, 23, 42, .16);
    --fg: #111827;
    --fg-secondary: #4b5563;
    --fg-muted: #6b7280;
    --accent: #4f46e5;
    --on-accent: #ffffff;
    --good: #10b981;
    --warn: #d97706;
    --bad: #dc2626;
    --shadow: 0 1px 3px rgba(15, 23, 42, .05);
  }

  * { box-sizing: border-box; }
  html {
    background: var(--bg);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }
  html.embedded, html.embedded body {
    background: transparent !important;
  }
  body {
    margin: 0 auto;
    padding: 24px 20px 40px;
    max-width: 920px;
    color: var(--fg);
    font: 13px/1.5 var(--font);
    background:
      radial-gradient(640px 260px at 85% -80px, color-mix(in srgb, var(--accent) 10%, transparent), transparent 70%),
      var(--bg);
  }
  html.embedded body {
    max-width: none;
    padding: 2px 2px 16px;
  }

  :focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  [hidden] { display: none !important; }

  /* Subtle custom scrollbars */
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; }
  ::-webkit-scrollbar-thumb:hover { background: var(--fg-muted); }

  /* Top Hero */
  .hero {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .brand-mark {
    flex: none;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .brand-copy { min-width: 0; }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .brand-row h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -.015em;
    line-height: 1.25;
  }
  .brand-sub {
    margin: 2px 0 0;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .hero-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* Badges & Pills */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 550;
    line-height: 1;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg-secondary);
    white-space: nowrap;
  }
  .badge.good {
    color: var(--good);
    background: var(--good-soft);
    border-color: color-mix(in srgb, var(--good) 28%, transparent);
  }
  .badge.warn {
    color: var(--warn);
    background: var(--warn-soft);
    border-color: color-mix(in srgb, var(--warn) 30%, transparent);
  }
  .badge.bad {
    color: var(--bad);
    background: var(--bad-soft);
    border-color: color-mix(in srgb, var(--bad) 30%, transparent);
  }
  .badge.accent {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: var(--accent-border);
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }
  .dot.pulse {
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: .45; transform: scale(.86); }
  }
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .spinning svg { animation: spin .75s linear infinite; }

  /* Segmented Control */
  .seg {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: 9px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    gap: 2px;
  }
  .seg button {
    border: 0;
    background: transparent;
    color: var(--fg-secondary);
    padding: 4px 10px;
    height: 26px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background .15s ease, color .15s ease, box-shadow .15s ease;
  }
  .seg button:hover {
    color: var(--fg);
    background: var(--surface-hover);
  }
  .seg button.on {
    background: var(--surface);
    color: var(--fg);
    font-weight: 600;
    box-shadow: var(--shadow);
  }
  .seg.full {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    width: 100%;
  }
  .seg.full button { justify-content: center; height: 30px; }

  /* Buttons */
  .btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 30px;
    padding: 0 11px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg);
    font: 500 12.5px/1 var(--font);
    cursor: pointer;
    white-space: nowrap;
    text-decoration: none;
    transition: background .15s ease, border-color .15s ease, color .15s ease, opacity .15s ease;
  }
  .btn:hover:not(:disabled) {
    background: var(--surface-hover);
    border-color: var(--border-strong);
  }
  .btn:active:not(:disabled) {
    background: var(--surface-active);
  }
  .btn.sm { height: 26px; padding: 0 9px; font-size: 12px; border-radius: 7px; }
  .btn.icon-only { width: 30px; padding: 0; }
  .btn.sm.icon-only { width: 26px; }
  .btn.ghost {
    background: transparent;
    border-color: transparent;
    color: var(--fg-secondary);
  }
  .btn.ghost:hover:not(:disabled) {
    background: var(--surface-hover);
    color: var(--fg);
    border-color: transparent;
  }
  .btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
  }
  .btn.primary:hover:not(:disabled) {
    filter: brightness(1.08);
    border-color: var(--accent);
  }
  .btn.soft-accent {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
    font-weight: 600;
  }
  .btn.soft-accent:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
  }
  .btn.danger {
    color: var(--bad);
    border-color: color-mix(in srgb, var(--bad) 26%, transparent);
    background: transparent;
  }
  .btn.danger:hover:not(:disabled) {
    background: var(--bad-soft);
    border-color: color-mix(in srgb, var(--bad) 45%, transparent);
  }
  .btn.danger.confirming {
    background: var(--bad);
    border-color: var(--bad);
    color: #fff;
  }
  .btn:disabled { opacity: .48; cursor: default; }

  /* Telemetry Ribbon */
  .telemetry {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow);
    margin-bottom: 14px;
    overflow: hidden;
  }
  .tele-item {
    padding: 10px 14px;
    min-width: 0;
    position: relative;
  }
  .tele-item + .tele-item::before {
    content: '';
    position: absolute;
    left: 0;
    top: 10px;
    bottom: 10px;
    width: 1px;
    background: var(--border);
  }
  .tele-label {
    font-size: 11px;
    color: var(--fg-muted);
    margin-bottom: 3px;
  }
  .tele-val {
    font-size: 13px;
    font-weight: 600;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .tele-val.mono { font-family: var(--mono); font-size: 12px; font-weight: 550; }

  /* Alert Banner */
  .alert {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-md);
    margin-bottom: 14px;
    font-size: 12.5px;
    border: 1px solid;
  }
  .alert.error {
    background: var(--bad-soft);
    border-color: color-mix(in srgb, var(--bad) 32%, transparent);
    color: var(--bad);
  }
  .alert.warn {
    background: var(--warn-soft);
    border-color: color-mix(in srgb, var(--warn) 32%, transparent);
    color: var(--warn);
  }
  .alert-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .alert-close {
    flex: none;
    background: transparent;
    border: 0;
    color: inherit;
    opacity: .75;
    cursor: pointer;
    padding: 2px;
    line-height: 1;
    border-radius: 5px;
  }
  .alert-close:hover { opacity: 1; background: rgba(127,127,127,.14); }

  /* Section Cards */
  .section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 16px 18px;
    margin-top: 14px;
    box-shadow: var(--shadow);
  }
  .section:first-of-type { margin-top: 0; }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .sec-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .sec-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -.01em;
    color: var(--fg);
  }
  .sec-sub {
    font-size: 12px;
    color: var(--fg-muted);
  }
  .sec-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* Quota Bento Grid */
  .quota-meta-bar {
    display: flex;
    align-items: center;
    gap: 8px 14px;
    flex-wrap: wrap;
    margin: -6px 0 12px;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .quota-grid {
    display: grid;
    /* 四张卡：三个池 + 本期消费，2×2 */
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  @media (max-width: 640px) {
    .quota-grid { grid-template-columns: minmax(0, 1fr); }
  }
  .qcard {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 14px 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    transition: border-color .16s ease;
  }
  .qcard:hover { border-color: var(--border-strong); }
  .qcard-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .qcard-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--fg-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .qcard-hero {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .qcard-pct-wrap {
    display: flex;
    align-items: baseline;
    gap: 5px;
  }
  .qcard-pct {
    font-size: 34px;
    font-weight: 700;
    letter-spacing: -.035em;
    line-height: 1.02;
    font-variant-numeric: tabular-nums;
    color: var(--fg);
  }
  .qcard-pct.warn { color: var(--warn); }
  .qcard-pct.bad { color: var(--bad); }
  .qcard-unit {
    font-size: 11.5px;
    color: var(--fg-muted);
  }
  /* 本期消费：金额做主视觉，不画进度条 */
  .qcard-amount {
    font-size: 34px;
    font-weight: 700;
    letter-spacing: -.035em;
    line-height: 1.02;
    font-variant-numeric: tabular-nums;
    color: var(--fg);
  }
  .qcard-amount-sub {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 10px;
    font-size: 11.5px;
    color: var(--fg-muted);
  }
  .qcard-amount-sub b {
    font-weight: 600;
    color: var(--fg-secondary);
    font-variant-numeric: tabular-nums;
  }
  .qcard-spend {
    font-size: 11.5px;
    font-family: var(--mono);
    color: var(--fg-secondary);
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 2px 7px;
    border-radius: 6px;
    white-space: nowrap;
  }
  .qbar {
    height: 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg) 10%, transparent);
    overflow: hidden;
  }
  .qbar > i {
    display: block;
    height: 100%;
    width: 0;
    border-radius: 999px;
    background: var(--good);
    transition: width .35s cubic-bezier(.22, 1, .36, 1);
  }
  .qbar.warn > i { background: var(--warn); }
  .qbar.bad > i { background: var(--bad); }
  .qbar.muted > i { background: var(--fg-muted); }
  .qcard-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--fg-muted);
    margin-top: auto;
  }
  .qcard-desc {
    font-size: 11.5px;
    color: var(--fg-muted);
    margin: -4px 0 0;
  }
  .model-fold {
    margin-top: 2px;
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  .model-fold > summary {
    list-style: none;
    cursor: pointer;
    font-size: 11.5px;
    color: var(--fg-secondary);
    display: inline-flex;
    align-items: center;
    gap: 5px;
    user-select: none;
  }
  .model-fold > summary::-webkit-details-marker { display: none; }
  .model-fold > summary:hover { color: var(--fg); }
  .model-fold > summary .chev { transition: transform .16s ease; }
  .model-fold[open] > summary .chev { transform: rotate(90deg); }
  .model-chip-tray {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 8px;
    max-height: 112px;
    overflow-y: auto;
    padding-right: 4px;
  }
  .mini-chip {
    font-family: var(--mono);
    font-size: 10.5px;
    color: var(--fg-secondary);
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 2px 6px;
    border-radius: 5px;
  }
  .skeleton-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .skeleton-card {
    height: 116px;
    border-radius: var(--radius-md);
    background: var(--surface-2);
    border: 1px solid var(--border);
    position: relative;
    overflow: hidden;
  }
  .skeleton-card::after {
    content: '';
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, transparent, var(--surface-hover), transparent);
    animation: shimmer 1.4s infinite;
  }
  @keyframes shimmer {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }

  /* Accounts */
  .add-drawer {
    background: var(--surface-2);
    border: 1px solid var(--accent-border);
    border-radius: var(--radius-md);
    padding: 12px 14px;
    margin-bottom: 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .add-drawer input { flex: 1 1 200px; min-width: 0; }
  .auth-panel {
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    border-radius: var(--radius-md);
    padding: 12px 14px;
    margin-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .auth-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    font-weight: 550;
    color: var(--fg);
  }
  .auth-code {
    margin: 0;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--surface);
    border: 1px solid var(--border);
    font: 11.5px/1.45 var(--mono);
    color: var(--fg-secondary);
    white-space: pre-wrap;
    word-break: break-all;
  }
  .acc-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .acc-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 12px 14px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--surface-2);
    transition: border-color .15s ease, background .15s ease;
  }
  .acc-row.active {
    border-color: var(--accent-border);
    background: color-mix(in srgb, var(--accent) 5%, var(--surface-2));
  }
  .acc-main {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex: 1 1 260px;
  }
  .avatar {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 650;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    color: var(--fg-secondary);
  }
  .acc-row.active .avatar {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
  }
  .acc-info { min-width: 0; flex: 1; }
  .acc-name-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .acc-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--fg);
  }
  .acc-sub {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 3px;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .acc-mini {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .acc-mini-bar {
    width: 56px;
    height: 4px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg) 12%, transparent);
    overflow: hidden;
  }
  .acc-mini-bar > i {
    display: block;
    height: 100%;
    width: 0;
    border-radius: 999px;
    background: var(--good);
  }
  .acc-mini-bar.warn > i { background: var(--warn); }
  .acc-mini-bar.bad > i { background: var(--bad); }
  .acc-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .cmd-hint {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--fg-muted);
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 3px 8px;
    border-radius: 6px;
  }

  /* Inputs */
  input[type="text"], input[type="search"], input[type="number"], select {
    height: 32px;
    padding: 0 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg);
    font: 12.5px/1.4 var(--font);
    max-width: 100%;
    transition: border-color .15s ease, background .15s ease, box-shadow .15s ease;
  }
  input[type="text"]:hover, input[type="search"]:hover, input[type="number"]:hover {
    border-color: var(--border-strong);
  }
  input:focus, select:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  input::placeholder { color: var(--fg-muted); }
  input.mono { font-family: var(--mono); font-size: 12px; }

  /* Models Directory */
  .model-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .search-wrap {
    position: relative;
    flex: 1 1 200px;
    min-width: 160px;
    display: flex;
    align-items: center;
  }
  .search-icon {
    position: absolute;
    left: 10px;
    color: var(--fg-muted);
    pointer-events: none;
    display: inline-flex;
  }
  .search-wrap input {
    width: 100%;
    padding-left: 31px;
    padding-right: 28px;
  }
  .search-clear {
    position: absolute;
    right: 6px;
    width: 20px;
    height: 20px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--fg-muted);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .search-clear:hover { color: var(--fg); background: var(--surface-hover); }
  .vendor-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .vchip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 25px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--fg-secondary);
    font: 500 11.5px/1 var(--font);
    cursor: pointer;
    transition: all .15s ease;
  }
  .vchip:hover {
    background: var(--surface-hover);
    color: var(--fg);
    border-color: var(--border-strong);
  }
  .vchip.on {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent);
    font-weight: 600;
  }
  .vchip-cnt {
    font-size: 10.5px;
    opacity: .75;
    font-variant-numeric: tabular-nums;
  }
  .batch-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 8px;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .batch-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .model-tray {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-2);
    max-height: 400px;
    overflow-y: auto;
  }
  .mgroup {
    /* 分组是折叠单元，最后一组不需要额外留白 */
    display: block;
  }
  .mgroup-head {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 7px 14px;
    border: 0;
    border-bottom: 1px solid var(--border);
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(8px);
    font: inherit;
    font-size: 11px;
    font-weight: 650;
    letter-spacing: .05em;
    text-transform: uppercase;
    color: var(--fg-muted);
    cursor: pointer;
    text-align: left;
    transition: color .12s ease, background .12s ease;
  }
  .mgroup-head:hover { color: var(--fg-secondary); }
  .mgroup-head:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--accent-soft);
  }
  .mgroup-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .mgroup-chev {
    display: inline-flex;
    flex: none;
    /* chevSvg 画的是朝右的箭头：展开时转 90° 朝下，折叠时回到朝右。 */
    transform: rotate(90deg);
    transition: transform .16s ease;
    opacity: .7;
  }
  .mgroup.collapsed .mgroup-chev { transform: rotate(0deg); }
  .mgroup-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .mgroup-body[hidden] { display: none; }
  .ctx-select {
    height: 30px;
    padding: 0 8px;
    font-size: 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg-secondary);
    cursor: pointer;
  }
  .mrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--border);
    cursor: pointer;
    transition: background .12s ease;
  }
  .mrow:last-child { border-bottom: 0; }
  .mrow:hover { background: var(--surface-hover); }
  .mrow-main {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
    flex: 1;
  }
  .mname {
    font-size: 13px;
    font-weight: 550;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mrow.off .mname {
    color: var(--fg-muted);
    font-weight: 450;
  }
  .mtags {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
  }
  .mtag {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 6px;
    border-radius: 5px;
    font-size: 10.5px;
    font-family: var(--mono);
    color: var(--fg-secondary);
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .mrow.off .mtag { opacity: .65; }
  .mtag.accent {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: transparent;
  }
  .mtag.fast {
    color: var(--good);
    background: var(--good-soft);
    border-color: transparent;
  }

  /* Refined Switch */
  .sw {
    flex: none;
    appearance: none;
    -webkit-appearance: none;
    width: 34px;
    height: 20px;
    margin: 0;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg) 12%, transparent);
    position: relative;
    cursor: pointer;
    transition: background .18s ease, border-color .18s ease;
  }
  .sw::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--fg-secondary);
    box-shadow: 0 1px 2px rgba(0, 0, 0, .28);
    transition: transform .18s cubic-bezier(.22, 1, .36, 1), background .18s ease;
  }
  .sw:checked {
    background: var(--accent);
    border-color: var(--accent);
  }
  .sw:checked::after {
    transform: translateX(14px);
    background: var(--on-accent);
  }

  /* Settings Form */
  .form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px 16px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .field.span2 { grid-column: 1 / -1; }
  .field-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    font-weight: 550;
    color: var(--fg-secondary);
  }
  .field-hint {
    font-size: 11.5px;
    color: var(--fg-muted);
    font-weight: 400;
  }
  .field input, .field select { width: 100%; }
  .toggle-row {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 11px 14px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--surface-2);
    cursor: pointer;
  }
  .toggle-row:hover { border-color: var(--border-strong); }
  .toggle-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .toggle-title { font-size: 13px; font-weight: 550; color: var(--fg); }
  .toggle-desc { font-size: 11.5px; color: var(--fg-muted); }

  .adv-fold {
    margin-top: 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-2);
    overflow: hidden;
  }
  .adv-fold > summary {
    list-style: none;
    cursor: pointer;
    padding: 10px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 12.5px;
    font-weight: 550;
    color: var(--fg-secondary);
    user-select: none;
    transition: background .15s ease, color .15s ease;
  }
  .adv-fold > summary::-webkit-details-marker { display: none; }
  .adv-fold > summary:hover { background: var(--surface-hover); color: var(--fg); }
  .adv-summary-left { display: inline-flex; align-items: center; gap: 7px; }
  .adv-summary-left .chev { transition: transform .16s ease; }
  .adv-fold[open] > summary .chev { transform: rotate(90deg); }
  .adv-summary-meta {
    font-size: 11.5px;
    font-family: var(--mono);
    color: var(--fg-muted);
    font-weight: 400;
  }
  .adv-body {
    padding: 14px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .grid3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .form-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
  }
  .form-foot-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .save-note {
    font-size: 12px;
    color: var(--fg-muted);
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .save-note.ok { color: var(--good); font-weight: 550; }
  .save-note.dirty { color: var(--warn); }

  .empty-state {
    padding: 28px 16px;
    text-align: center;
    color: var(--fg-muted);
    font-size: 12.5px;
  }

  @media (max-width: 760px) {
    .telemetry { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .tele-item:nth-child(3)::before { display: none; }
    .tele-item:nth-child(3), .tele-item:nth-child(4) { border-top: 1px solid var(--border); }
    .quota-grid, .skeleton-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .form-grid, .grid3 { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 520px) {
    .quota-grid, .skeleton-grid { grid-template-columns: minmax(0, 1fr); }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
  }
</style>
</head>
<body>

<header class="hero">
  <div class="brand">
    <div class="brand-mark" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 2L3.5 7v10L12 22l8.5-5V7L12 2z"/>
        <path d="M12 22V12"/>
        <path d="M20.5 7L12 12 3.5 7"/>
      </svg>
    </div>
    <div class="brand-copy">
      <div class="brand-row">
        <h1 data-t="title">Cursor ACP</h1>
        <span class="badge" id="hero-status"><span class="dot"></span><span id="hero-status-text">…</span></span>
      </div>
      <p class="brand-sub" data-t="subtitle">官方 Cursor CLI 原生模型提供方 · DSH 独立权限与沙箱</p>
    </div>
  </div>
  <div class="hero-actions">
    <div class="seg" role="group" aria-label="Language">
      <button type="button" id="lang-zh">中文</button>
      <button type="button" id="lang-en">EN</button>
    </div>
    <button type="button" id="refresh" class="btn sm">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
      </svg>
      <span data-t="refresh">刷新</span>
    </button>
    <a id="open-tab" class="btn sm icon-only ghost" href="/plugins/dsh-cursor-acp/" target="_blank" rel="noreferrer" hidden>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
      </svg>
    </a>
  </div>
</header>

<div class="telemetry" role="status">
  <div class="tele-item">
    <div class="tele-label" data-t="cli">CLI 版本</div>
    <div class="tele-val mono" id="st-cli">—</div>
  </div>
  <div class="tele-item">
    <div class="tele-label" data-t="account">当前账号</div>
    <div class="tele-val" id="st-account">—</div>
  </div>
  <div class="tele-item">
    <div class="tele-label" data-t="modelsShort">已启用模型</div>
    <div class="tele-val" id="st-models">—</div>
  </div>
  <div class="tele-item">
    <div class="tele-label" data-t="agentMode">会话模式</div>
    <div class="tele-val" id="st-mode">—</div>
  </div>
</div>

<div class="alert error" id="error-banner" role="alert" hidden>
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;margin-top:2px" aria-hidden="true">
    <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
  </svg>
  <div class="alert-text" id="st-error"></div>
  <button type="button" class="alert-close" id="error-dismiss" aria-label="Dismiss">✕</button>
</div>

<section class="section" id="sec-quota">
  <div class="sec-head">
    <div class="sec-title-wrap">
      <h2 class="sec-title" data-t="quota">周期额度</h2>
      <span class="badge accent" id="quota-plan" hidden></span>
    </div>
    <div class="sec-actions">
      <span class="sec-sub" id="quota-updated"></span>
      <button type="button" id="quota-refresh" class="btn sm">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
        </svg>
        <span data-t="refreshQuota">刷新额度</span>
      </button>
    </div>
  </div>
  <div class="quota-meta-bar" id="quota-meta" hidden></div>
  <div class="alert warn" id="quota-notice" hidden>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;margin-top:2px" aria-hidden="true">
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
    </svg>
    <div class="alert-text" id="quota-notice-text"></div>
  </div>
  <div id="quota-detail"></div>
</section>

<section class="section" id="sec-accounts">
  <div class="sec-head">
    <div class="sec-title-wrap">
      <h2 class="sec-title" data-t="accounts">账号管理</h2>
      <span class="badge" id="account-count">0</span>
    </div>
    <div class="sec-actions">
      <button type="button" id="toggle-add-btn" class="btn sm soft-accent">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
        </svg>
        <span data-t="addAccount">新增账号</span>
      </button>
    </div>
  </div>

  <form id="add-form" class="add-drawer" hidden>
    <input id="add-alias" type="text" autocomplete="off" data-ph="aliasPh" placeholder="输入隔离账号别名（可留空）">
    <button type="submit" class="btn sm primary" data-t="startLogin">开始浏览器登录</button>
    <button type="button" id="add-cancel" class="btn sm ghost" data-t="cancel">取消</button>
  </form>

  <div id="auth-box" class="auth-panel" hidden>
    <div class="auth-head">
      <span class="dot pulse" style="color:var(--accent)"></span>
      <span id="auth-message"></span>
    </div>
    <pre class="auth-code" id="auth-pre" hidden><code id="auth-url"></code></pre>
    <div class="sec-actions">
      <button type="button" id="auth-copy" class="btn sm primary" data-t="copy">复制登录链接</button>
      <button type="button" id="auth-cancel" class="btn sm" data-t="cancelLogin">取消登录</button>
    </div>
  </div>

  <div class="acc-list" id="account-list"></div>
</section>

<section class="section" id="sec-models">
  <div class="sec-head">
    <div class="sec-title-wrap">
      <h2 class="sec-title" data-t="models">模型目录</h2>
      <span class="badge" id="model-count">0 / 0</span>
    </div>
    <div class="sec-actions">
      <button type="button" id="models-refresh" class="btn sm">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
        </svg>
        <span data-t="refreshModels">重新读取</span>
      </button>
    </div>
  </div>

  <div class="model-toolbar">
    <div class="search-wrap">
      <span class="search-icon" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
      </span>
      <input id="model-search" type="search" autocomplete="off" spellcheck="false" data-ph="searchPh" data-al="searchPh" placeholder="按名称、厂商或上下文搜索…">
      <button type="button" class="search-clear" id="search-clear" hidden aria-label="Clear">✕</button>
    </div>
    <div class="seg" role="group" aria-label="Visibility filter">
      <button type="button" id="flt-all" class="on" data-t="filterAll">全部</button>
      <button type="button" id="flt-on" data-t="filterOn">已启用</button>
      <button type="button" id="flt-off" data-t="filterOff">已隐藏</button>
    </div>
    <select id="ctx-filter" class="ctx-select" aria-label="Context window filter">
      <option value="0" data-t="ctxAll">全部上下文</option>
    </select>
  </div>

  <div class="vendor-bar" id="vendor-bar"></div>

  <div class="batch-bar" id="batch-bar">
    <span id="batch-summary"></span>
    <div class="batch-actions">
      <button type="button" class="btn sm ghost" id="group-collapse" data-t="collapseAll">折叠全部</button>
      <button type="button" class="btn sm ghost" id="group-expand" data-t="expandAll">展开全部</button>
      <button type="button" class="btn sm ghost" id="batch-show" data-t="showFiltered">全部启用</button>
      <button type="button" class="btn sm ghost" id="batch-hide" data-t="hideFiltered">全部隐藏</button>
    </div>
  </div>

  <div class="model-tray" id="model-list"></div>
</section>

<section class="section" id="sec-advanced">
  <div class="sec-head">
    <div class="sec-title-wrap">
      <h2 class="sec-title" data-t="advanced">连接与运行</h2>
      <span class="sec-sub" data-t="advancedHint">保存后写入本机配置，立即作用于后续 ACP 进程</span>
    </div>
  </div>

  <form id="settings-form">
    <div class="form-grid">
      <div class="field">
        <div class="field-label">
          <span data-t="agentMode">会话模式</span>
        </div>
        <div class="seg full" id="mode-seg" role="radiogroup">
          <button type="button" data-mode="ask" id="mode-ask"></button>
          <button type="button" data-mode="plan" id="mode-plan"></button>
          <button type="button" data-mode="agent" id="mode-agent"></button>
        </div>
        <select id="agentMode" hidden></select>
        <div class="field-hint" id="mode-desc"></div>
      </div>

      <label class="field span2" for="attribution">
        <div class="field-label">
          <span data-t="attribution">Cursor 署名</span>
        </div>
        <select id="attribution">
          <option value="off" data-t="attributionOff">不加 Cursor 署名（默认）</option>
          <option value="on" data-t="attributionOn">保留 Cursor 署名</option>
          <option value="keep" data-t="attributionKeep">不写文件，沿用 Cursor 默认（会署名）</option>
        </select>
        <div class="field-hint" data-t="attributionHint">Agent 模式提交的 commit 和 PR 才用得到。写进本插件按模型隔离的 cli-config.json，不改你的 ~/.cursor。已经在跑的进程要等下一次启动。</div>
      </label>

      <label class="field" for="proxyUrl">
        <div class="field-label">
          <span data-t="proxyUrl">出网代理</span>
          <span class="field-hint" data-t="proxyHint">留空跟随系统 · direct 直连</span>
        </div>
        <input id="proxyUrl" class="mono" type="text" autocomplete="off" spellcheck="false" data-ph="proxyPh" placeholder="http://127.0.0.1:7890">
      </label>

      <label class="toggle-row" for="resumeSessions">
        <div class="toggle-copy">
          <span class="toggle-title" data-t="resumeSessions">跨进程恢复会话</span>
          <span class="toggle-desc" data-t="resumeDesc">进程回收后自动加载上一次 ACP 会话上下文，避免重新热身</span>
        </div>
        <input id="resumeSessions" class="sw" type="checkbox">
      </label>
    </div>

    <details class="adv-fold" id="adv-fold">
      <summary>
        <span class="adv-summary-left">
          <svg class="chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="9 18 15 12 9 6"/>
          </svg>
          <span data-t="advancedParams">高级运行参数</span>
        </span>
        <span class="adv-summary-meta" id="adv-summary-meta"></span>
      </summary>
      <div class="adv-body">
        <div class="form-grid">
          <label class="field" for="cliPath">
            <div class="field-label"><span data-t="cliPath">CLI 路径</span></div>
            <input id="cliPath" class="mono" type="text" autocomplete="off" spellcheck="false" data-ph="cliPh" placeholder="留空则自动探测">
          </label>
          <label class="field" for="usageBaseUrl">
            <div class="field-label"><span data-t="usageBaseUrl">额度接口</span></div>
            <input id="usageBaseUrl" class="mono" type="text" autocomplete="off" spellcheck="false" data-ph="usagePh" placeholder="https://api2.cursor.sh">
          </label>
        </div>
        <div class="grid3">
          <label class="field" for="maxLiveRuntimes">
            <div class="field-label">
              <span data-t="maxLive">保活进程上限</span>
              <span class="field-hint">1–8</span>
            </div>
            <input id="maxLiveRuntimes" class="mono" type="number" min="1" max="8" step="1">
          </label>
          <label class="field" for="idleRecycleMs">
            <div class="field-label">
              <span data-t="idle">空闲回收 (ms)</span>
              <span class="field-hint" id="idle-human"></span>
            </div>
            <input id="idleRecycleMs" class="mono" type="number" min="0" max="3600000" step="1">
          </label>
          <label class="field" for="cancelGraceMs">
            <div class="field-label">
              <span data-t="cancelGrace">取消宽限 (ms)</span>
              <span class="field-hint" id="grace-human"></span>
            </div>
            <input id="cancelGraceMs" class="mono" type="number" min="0" max="60000" step="1">
          </label>
        </div>
      </div>
    </details>

    <div class="form-foot">
      <div class="form-foot-left">
        <button type="submit" class="btn primary" id="settings-save" data-t="save">保存设置</button>
        <button type="button" class="btn ghost" id="settings-reset" data-t="resetChanges" hidden>撤销改动</button>
      </div>
      <span class="save-note" id="settings-note" role="status"></span>
    </div>
  </form>
</section>

<script type="application/json" id="boot">${json}</script>
<script>
(function () {
  var boot = {};
  try { boot = JSON.parse(document.getElementById('boot').textContent || '{}'); }
  catch (e) { boot = {}; }
  boot.endpoints = boot.endpoints || {};

  var params = new URLSearchParams(window.location.search || '');
  var isEmbedded = !!(boot.embedded || params.get('embed') === '1' || (window.parent && window.parent !== window));
  if (isEmbedded) document.documentElement.classList.add('embedded');

  /* ===== Live Host Theme Sync (same-origin DSH shell) ===== */
  function parseRgb(str) {
    if (!str) return null;
    var m = String(str).match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/i);
    if (!m) return null;
    var alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (!isFinite(alpha) || alpha < 0.05) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }
  function luminance(rgb) {
    return (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  }
  function firstVar(styles, names) {
    for (var i = 0; i < names.length; i++) {
      for (var j = 0; j < styles.length; j++) {
        var val = styles[j].getPropertyValue(names[i]);
        if (val && val.trim()) return val.trim();
      }
    }
    return '';
  }
  function syncHostTheme() {
    try {
      if (!window.parent || window.parent === window) return;
      var pDoc = window.parent.document;
      if (!pDoc || !pDoc.documentElement) return;
      var rootCs = window.parent.getComputedStyle(pDoc.documentElement);
      var bodyCs = pDoc.body ? window.parent.getComputedStyle(pDoc.body) : rootCs;
      var styles = [bodyCs, rootCs];

      var isLight = false;
      var bgRgb = parseRgb(bodyCs.backgroundColor) || parseRgb(rootCs.backgroundColor);
      var fgRgb = parseRgb(bodyCs.color) || parseRgb(rootCs.color);
      if (bgRgb) {
        isLight = luminance(bgRgb) > 0.52;
      } else if (fgRgb) {
        isLight = luminance(fgRgb) < 0.48;
      } else {
        var scheme = (rootCs.colorScheme || bodyCs.colorScheme || '').toLowerCase();
        isLight = scheme.indexOf('light') !== -1 && scheme.indexOf('dark') === -1;
      }
      document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');

      var target = document.documentElement.style;
      var map = [
        ['--surface', ['--dsw-alias-bg-layer-1', '--dsw-alias-bg-base']],
        ['--surface-2', ['--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3']],
        ['--surface-hover', ['--dsw-alias-interactive-bg-hover']],
        ['--surface-active', ['--dsw-alias-interactive-bg-active']],
        ['--border', ['--dsw-alias-border-l1']],
        ['--border-strong', ['--dsw-alias-border-l2']],
        ['--fg', ['--dsw-alias-label-primary']],
        ['--fg-secondary', ['--dsw-alias-label-secondary']],
        ['--fg-muted', ['--dsw-alias-label-tertiary', '--dsw-alias-label-caption']],
        ['--accent', ['--dsw-alias-brand-primary', '--dsw-alias-button-primary-fill']],
        ['--good', ['--dsw-alias-state-success-primary']],
        ['--warn', ['--dsw-alias-state-warn-primary', '--dsw-alias-state-warn-label']],
        ['--bad', ['--dsw-alias-state-error-primary']],
        ['--font', ['--dsw-font-family']]
      ];
      for (var i = 0; i < map.length; i++) {
        var val = firstVar(styles, map[i][1]);
        if (val) target.setProperty(map[i][0], val);
        else target.removeProperty(map[i][0]);
      }
    } catch (e) {}
  }
  syncHostTheme();
  try {
    if (window.parent && window.parent !== window && window.MutationObserver) {
      var pDoc = window.parent.document;
      var themeObs = new MutationObserver(function () { syncHostTheme(); });
      if (pDoc.documentElement) themeObs.observe(pDoc.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-skin', 'data-dsh-claude-style'] });
      if (pDoc.body) themeObs.observe(pDoc.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-skin', 'data-dsh-claude-style'] });
    }
  } catch (e) {}

  /* ===== Auto-height reporting to parent iframe ===== */
  var lastReportedHeight = 0;
  var resizeRaf = 0;
  function reportHeight() {
    if (!isEmbedded || !window.parent || window.parent === window) return;
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(function () {
      resizeRaf = 0;
      var h = Math.ceil(document.body.scrollHeight);
      if (h > 0 && Math.abs(h - lastReportedHeight) >= 2) {
        lastReportedHeight = h;
        try {
          window.parent.postMessage({ type: 'dsh-cursor-acp:resize', height: h }, window.location.origin);
        } catch (e) {}
      }
    });
  }
  if (isEmbedded) {
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(reportHeight);
      ro.observe(document.body);
    }
    window.addEventListener('load', reportHeight);
    window.addEventListener('resize', reportHeight);
  }

  /* ===== Language & Dictionary ===== */
  var LANG_KEY = 'dsh-cursor-acp:lang';
  var lang = 'zh';
  var qLang = params.get('lang');
  if (qLang === 'en' || qLang === 'zh') {
    lang = qLang;
  } else {
    try {
      var savedLang = localStorage.getItem(LANG_KEY);
      if (savedLang === 'en' || savedLang === 'zh') lang = savedLang;
      else if (boot.lang === 'en') lang = 'en';
    } catch (e) { lang = boot.lang === 'en' ? 'en' : 'zh'; }
  }

  var T = {
    zh: {
      title: 'Cursor ACP',
      subtitle: '官方 Cursor CLI 原生模型提供方 · DSH 独立权限与沙箱',
      refresh: '刷新',
      openInTab: '在新标签页打开',
      statusReady: '已就绪',
      statusNotLogin: '未登录',
      statusNoCli: '未安装 CLI',
      accounts: '账号管理',
      addAccount: '新增账号',
      startLogin: '开始浏览器登录',
      cancel: '取消',
      cancelLogin: '取消登录',
      copy: '复制登录链接',
      copied: '已复制',
      copyFailed: '复制失败，请手动选择链接',
      models: '模型目录',
      refreshModels: '重新读取',
      filterAll: '全部',
      filterOn: '已启用',
      filterOff: '已隐藏',
      showFiltered: '启用当前',
      hideFiltered: '隐藏当前',
      collapseAll: '折叠全部',
      expandAll: '展开全部',
      ctxAll: '全部上下文',
      spendTitle: '本期消费',
      inPlan: '套餐内',
      bonusPart: '赠送',
      showingN: '匹配',
      advanced: '连接与运行',
      advancedHint: '保存后写入本机配置，立即作用于后续 ACP 进程',
      advancedParams: '高级运行参数',
      agentMode: '会话模式',
      modeAsk: 'Ask 问答',
      modePlan: 'Plan 计划',
      modeAgent: 'Agent 代理',
      modeAskDesc: '只读分析与回答，不主动发起写文件类规划（DSH 仍托管全部工具）',
      modePlanDesc: '偏向先规划再执行的结构化输出模式',
      modeAgentDesc: '完整 Agent 代理协同模式，所有工具审批与沙箱仍由 DSH 掌管',
      attribution: 'Cursor 署名',
      attributionOff: '不加 Cursor 署名（默认）',
      attributionOn: '保留 Cursor 署名',
      attributionKeep: '不写文件，沿用 Cursor 默认（会署名）',
      attributionHint: 'Agent 模式提交的 commit 和 PR 才用得到。写进本插件按模型隔离的 cli-config.json，不改你的 ~/.cursor。已经在跑的进程要等下一次启动。',
      cliPath: 'CLI 路径',
      proxyUrl: '出网代理',
      proxyHint: '留空跟随系统 · direct 直连',
      usageBaseUrl: '额度接口',
      resumeSessions: '跨进程恢复会话',
      resumeDesc: '进程回收后自动加载上一次 ACP 会话上下文，避免重新热身',
      maxLive: '保活进程上限',
      idle: '空闲回收 (ms)',
      cancelGrace: '取消宽限 (ms)',
      save: '保存设置',
      resetChanges: '撤销改动',
      saved: '已保存并生效',
      unsaved: '有未保存改动',
      quota: '周期额度',
      refreshQuota: '刷新额度',
      aliasPh: '输入隔离账号别名（可留空）',
      searchPh: '按名称、厂商或上下文搜索…',
      cliPh: '留空则自动探测',
      proxyPh: 'http://127.0.0.1:7890',
      usagePh: 'https://api2.cursor.sh',
      cli: 'CLI 版本',
      notInstalled: '未安装',
      account: '当前账号',
      modelsShort: '已启用模型',
      noModels: '模型目录为空，点击「重新读取」从 Cursor 获取列表。',
      noMatch: '没有符合筛选条件的模型',
      ready: '已登录',
      notReady: '未登录',
      active: '当前',
      systemTag: '系统',
      systemHint: '系统主账号请在终端运行 agent login 管理登录',
      switchTo: '切换使用',
      relogin: '重新登录',
      remove: '删除',
      confirmRemove: '确认删除',
      quotaLoading: '读取额度…',
      noQuota: '暂无额度数据',
      remaining: '剩余',
      used: '已用',
      disabled: '已停用',
      healthy: '充裕',
      elevated: '偏高',
      critical: '将耗尽',
      reset: '重置于',
      cycle: '周期截止',
      updated: '更新于',
      daysLeft: '天后重置',
      hoursLeft: '小时后重置',
      coversModels: '覆盖',
      modelsUnit: '个模型',
      badNumber: '数值超出允许范围，未保存',
      other: '其它',
      noAccounts: '还没有账号',
      errorGeneric: '请求失败',
      loading: '加载中…',
      liveUnit: '保活',
      idleUnit: '空闲',
      graceUnit: '宽限'
    },
    en: {
      title: 'Cursor ACP',
      subtitle: 'Native Cursor CLI provider · DSH permissions & sandbox',
      refresh: 'Refresh',
      openInTab: 'Open in new tab',
      statusReady: 'Ready',
      statusNotLogin: 'Signed out',
      statusNoCli: 'CLI missing',
      accounts: 'Accounts',
      addAccount: 'Add account',
      startLogin: 'Start browser login',
      cancel: 'Cancel',
      cancelLogin: 'Cancel login',
      copy: 'Copy login link',
      copied: 'Copied',
      copyFailed: 'Copy failed; select the link manually',
      models: 'Models',
      refreshModels: 'Reload',
      filterAll: 'All',
      filterOn: 'Enabled',
      filterOff: 'Hidden',
      showFiltered: 'Enable shown',
      hideFiltered: 'Hide shown',
      collapseAll: 'Collapse all',
      expandAll: 'Expand all',
      ctxAll: 'Any context',
      spendTitle: 'Spend this cycle',
      inPlan: 'In plan',
      bonusPart: 'Bonus',
      showingN: 'Matching',
      advanced: 'Connection & Runtime',
      advancedHint: 'Saved locally and applied to subsequent ACP sessions',
      advancedParams: 'Advanced parameters',
      agentMode: 'Session mode',
      modeAsk: 'Ask',
      modePlan: 'Plan',
      modeAgent: 'Agent',
      modeAskDesc: 'Conversational Q&A mode while DSH remains authoritative for tools',
      modePlanDesc: 'Plan-first structured reasoning mode',
      modeAgentDesc: 'Full agent collaboration mode; DSH enforces all approvals & sandbox',
      attribution: 'Cursor credit',
      attributionOff: 'No Cursor credit (default)',
      attributionOn: 'Credit Cursor',
      attributionKeep: 'Write nothing; Cursor default credits itself',
      attributionHint: 'Only matters when Agent mode commits or opens a pull request. Written into this plugin isolated cli-config.json, not ~/.cursor. A process already running keeps the old value until it restarts.',
      cliPath: 'CLI path',
      proxyUrl: 'Proxy',
      proxyHint: 'Empty = system · direct = bypass',
      usageBaseUrl: 'Usage API',
      resumeSessions: 'Resume sessions across restarts',
      resumeDesc: 'Reload previous ACP session context after idle worker recycle',
      maxLive: 'Live processes',
      idle: 'Idle recycle (ms)',
      cancelGrace: 'Cancel grace (ms)',
      save: 'Save settings',
      resetChanges: 'Discard',
      saved: 'Saved & active',
      unsaved: 'Unsaved changes',
      quota: 'Billing Quota',
      refreshQuota: 'Refresh',
      aliasPh: 'Isolated account alias (optional)',
      searchPh: 'Search models by name, vendor or context…',
      cliPh: 'Empty uses auto-detect',
      proxyPh: 'http://127.0.0.1:7890',
      usagePh: 'https://api2.cursor.sh',
      cli: 'CLI Version',
      notInstalled: 'Not installed',
      account: 'Active Account',
      modelsShort: 'Active Models',
      noModels: 'Catalogue is empty. Click Reload to fetch from Cursor.',
      noMatch: 'No models match the current filter',
      ready: 'Signed in',
      notReady: 'Signed out',
      active: 'Active',
      systemTag: 'System',
      systemHint: 'Manage the system account via agent login in a terminal',
      switchTo: 'Switch',
      relogin: 'Re-login',
      remove: 'Remove',
      confirmRemove: 'Confirm delete',
      quotaLoading: 'Reading usage…',
      noQuota: 'No usage data',
      remaining: 'left',
      used: 'used',
      disabled: 'Disabled',
      healthy: 'Healthy',
      elevated: 'High usage',
      critical: 'Low',
      reset: 'Resets',
      cycle: 'Cycle ends',
      updated: 'Updated',
      daysLeft: 'd left',
      hoursLeft: 'h left',
      coversModels: 'Covers',
      modelsUnit: 'models',
      badNumber: 'A numeric field is outside its valid range',
      other: 'Other',
      noAccounts: 'No accounts yet',
      errorGeneric: 'Request failed',
      loading: 'Loading…',
      liveUnit: 'Live',
      idleUnit: 'Idle',
      graceUnit: 'Grace'
    }
  };

  var GROUP_ORDER = ['auto', 'claude', 'gpt', 'gemini', 'grok', 'composer', 'deepseek', 'kimi', 'glm', 'muse'];
  var lastStatus = {
    ok: true,
    cliInstalled: !!boot.cliInstalled,
    activeAccountId: boot.activeAccountId || '',
    ready: boot.ready !== undefined ? !!boot.ready : undefined,
    agentMode: boot.agentMode || '',
    catalogCount: boot.catalogCount || 0,
    providerId: boot.providerId || ''
  };
  var lastAccounts = null;
  var lastQuota = null;
  var lastSavedSettings = null;
  var modelRows = [];
  var serverHidden = [];
  var visFilter = 'all';
  var vendorFilter = 'all';
  var ctxFilter = 0;
  var collapsedGroups = {};
  var settingsDirty = false;
  var accountBusy = false;
  var accountGen = 0;
  var authTimer = 0;
  var lastPhase = '';

  /* 折叠状态与上下文筛选都落到 localStorage：面板被设置页反复挂载也不丢。 */
  var COLLAPSE_KEY = 'dsh-cursor-acp:collapsed-groups';
  var CTX_KEY = 'dsh-cursor-acp:ctx-filter';

  function loadPanelPrefs() {
    try {
      var rawGroups = localStorage.getItem(COLLAPSE_KEY);
      if (rawGroups) {
        var parsed = JSON.parse(rawGroups);
        if (parsed && typeof parsed === 'object') {
          Object.keys(parsed).forEach(function (k) {
            if (parsed[k] === true) collapsedGroups[k] = true;
          });
        }
      }
    } catch (e) {}
    try {
      var rawCtx = Number(localStorage.getItem(CTX_KEY));
      if (Number.isFinite(rawCtx) && rawCtx > 0) ctxFilter = rawCtx;
    } catch (e) {}
  }

  function saveCollapsedGroups() {
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsedGroups)); } catch (e) {}
  }

  function saveCtxFilter() {
    try { localStorage.setItem(CTX_KEY, String(ctxFilter)); } catch (e) {}
  }

  function t(key) {
    var pack = T[lang] || T.zh;
    if (pack[key] !== undefined) return pack[key];
    if (T.zh[key] !== undefined) return T.zh[key];
    return key;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === undefined || value === null || value === false) return;
        if (key === 'class') node.className = String(value);
        else node.setAttribute(key, String(value));
      });
    }
    if (text !== undefined && text !== null) {
      // 传进来的若是节点（比如 SVG 图标）就直接挂载：
      // 走 textContent 会被 String() 成 "[object SVGSVGElement]" 明文。
      if (typeof text === 'object' && typeof text.nodeType === 'number') node.appendChild(text);
      else node.textContent = String(text);
    }
    return node;
  }

  function chevSvg() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'chev');
    svg.setAttribute('width', '11');
    svg.setAttribute('height', '11');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var poly = document.createElementNS(ns, 'polyline');
    poly.setAttribute('points', '9 18 15 12 9 6');
    svg.appendChild(poly);
    return svg;
  }

  function clearError() {
    var banner = document.getElementById('error-banner');
    var node = document.getElementById('st-error');
    if (node) node.textContent = '';
    if (banner) banner.hidden = true;
    reportHeight();
  }

  function note(err) {
    var msg = (err && err.message) ? err.message : String(err || t('errorGeneric'));
    var banner = document.getElementById('error-banner');
    var node = document.getElementById('st-error');
    if (!node || !banner) return;
    var prev = node.textContent || '';
    if (!prev) node.textContent = msg;
    else if (prev.indexOf(msg) === -1) node.textContent = prev + ' · ' + msg;
    banner.hidden = false;
    reportHeight();
  }

  function api(url, opts) {
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); }
          catch (e) { data = { error: text }; }
        }
        if (!res.ok) {
          var msg = (data && (data.error && data.error.message || data.error || data.message)) || ('HTTP ' + res.status);
          if (typeof msg !== 'string') msg = 'HTTP ' + res.status;
          throw new Error(msg);
        }
        return data;
      });
    });
  }

  function post(url, body) {
    return api(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }

  function formatDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '';
    if (n === 0) return lang === 'en' ? 'Off' : '不回收';
    if (n < 1000) return n + 'ms';
    if (n < 60000) return Math.round(n / 100) / 10 + (lang === 'en' ? 's' : ' 秒');
    return Math.round(n / 6000) / 10 + (lang === 'en' ? 'm' : ' 分钟');
  }

  function formatShortTime(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    var mm = String(d.getMonth() + 1).padStart(2, '0');
    var dd = String(d.getDate()).padStart(2, '0');
    var hh = String(d.getHours()).padStart(2, '0');
    var mi = String(d.getMinutes()).padStart(2, '0');
    return mm + '/' + dd + ' ' + hh + ':' + mi;
  }

  function formatClock(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    var hh = String(d.getHours()).padStart(2, '0');
    var mi = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mi;
  }

  function formatCountdown(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    var diff = d.getTime() - Date.now();
    if (diff <= 0) return '';
    var hours = Math.round(diff / 3600000);
    if (hours >= 24) return Math.ceil(hours / 24) + ' ' + t('daysLeft');
    return Math.max(1, hours) + ' ' + t('hoursLeft');
  }

  function modeLabel(mode) {
    if (mode === 'ask') return t('modeAsk');
    if (mode === 'plan') return t('modePlan');
    if (mode === 'agent') return t('modeAgent');
    return mode || '—';
  }

  function modeDescription(mode) {
    if (mode === 'ask') return t('modeAskDesc');
    if (mode === 'plan') return t('modePlanDesc');
    if (mode === 'agent') return t('modeAgentDesc');
    return '';
  }

  function applyStatic() {
    document.documentElement.lang = lang;
    document.title = t('title');
    var nodes = document.querySelectorAll('[data-t]');
    var i;
    for (i = 0; i < nodes.length; i++) {
      var key = nodes[i].getAttribute('data-t');
      if (key) nodes[i].textContent = t(key);
    }
    var places = document.querySelectorAll('[data-ph]');
    for (i = 0; i < places.length; i++) {
      var ph = places[i].getAttribute('data-ph');
      if (ph) places[i].setAttribute('placeholder', t(ph));
    }
    var labels = document.querySelectorAll('[data-al]');
    for (i = 0; i < labels.length; i++) {
      var al = labels[i].getAttribute('data-al');
      if (al) labels[i].setAttribute('aria-label', t(al));
    }
    document.getElementById('lang-zh').className = lang === 'zh' ? 'on' : '';
    document.getElementById('lang-en').className = lang === 'en' ? 'on' : '';
    var openTab = document.getElementById('open-tab');
    if (openTab) {
      openTab.hidden = !isEmbedded;
      openTab.href = '/plugins/dsh-cursor-acp/?lang=' + lang;
      openTab.title = t('openInTab');
      openTab.setAttribute('aria-label', t('openInTab'));
    }
    document.getElementById('mode-ask').textContent = t('modeAsk');
    document.getElementById('mode-plan').textContent = t('modePlan');
    document.getElementById('mode-agent').textContent = t('modeAgent');
  }

  function syncModeUi(mode) {
    var sel = document.getElementById('agentMode');
    var value = mode || (sel && sel.value) || 'ask';
    if (sel) {
      clear(sel);
      ['ask', 'plan', 'agent'].forEach(function (m) {
        var o = document.createElement('option');
        o.value = m;
        o.textContent = modeLabel(m);
        sel.appendChild(o);
      });
      if (value !== 'ask' && value !== 'plan' && value !== 'agent') {
        var extra = document.createElement('option');
        extra.value = value;
        extra.textContent = value;
        sel.appendChild(extra);
      }
      sel.value = value;
    }
    var buttons = document.querySelectorAll('#mode-seg button');
    for (var i = 0; i < buttons.length; i++) {
      var m = buttons[i].getAttribute('data-mode');
      buttons[i].className = m === value ? 'on' : '';
      buttons[i].setAttribute('aria-checked', m === value ? 'true' : 'false');
    }
    var desc = document.getElementById('mode-desc');
    if (desc) desc.textContent = modeDescription(value);
  }

  function updateAdvSummary() {
    var maxLive = document.getElementById('maxLiveRuntimes').value || '4';
    var idle = document.getElementById('idleRecycleMs').value || '900000';
    var grace = document.getElementById('cancelGraceMs').value || '15000';
    var idleH = formatDuration(idle);
    var graceH = formatDuration(grace);
    document.getElementById('idle-human').textContent = idleH;
    document.getElementById('grace-human').textContent = graceH;
    document.getElementById('adv-summary-meta').textContent =
      t('liveUnit') + ' ' + maxLive + ' · ' + t('idleUnit') + ' ' + idleH + ' · ' + t('graceUnit') + ' ' + graceH;
  }

  function setVal(id, value) {
    var node = document.getElementById(id);
    if (node) node.value = value;
  }

  function mergeSettings(stored, effective) {
    var out = {};
    var base = effective || {};
    var over = stored || {};
    var keys = ['agentMode', 'attribution', 'cliPath', 'proxyUrl', 'usageBaseUrl', 'resumeSessions', 'maxLiveRuntimes', 'idleRecycleMs', 'cancelGraceMs'];
    keys.forEach(function (key) {
      if (over[key] !== undefined) out[key] = over[key];
      else if (base[key] !== undefined) out[key] = base[key];
    });
    return out;
  }

  function setDirty(flag) {
    settingsDirty = !!flag;
    var resetBtn = document.getElementById('settings-reset');
    var noteEl = document.getElementById('settings-note');
    if (resetBtn) resetBtn.hidden = !settingsDirty;
    if (noteEl && settingsDirty) {
      noteEl.className = 'save-note dirty';
      noteEl.textContent = '● ' + t('unsaved');
    }
  }

  function fillSettings(s) {
    s = s || {};
    lastSavedSettings = Object.assign({}, s);
    syncModeUi(s.agentMode || 'ask');
    setVal('attribution', s.attribution === 'on' || s.attribution === 'keep' ? s.attribution : 'off');
    setVal('cliPath', s.cliPath != null ? s.cliPath : '');
    setVal('proxyUrl', s.proxyUrl != null ? s.proxyUrl : '');
    setVal('usageBaseUrl', s.usageBaseUrl != null ? s.usageBaseUrl : 'https://api2.cursor.sh');
    var resume = document.getElementById('resumeSessions');
    if (resume) resume.checked = s.resumeSessions !== false;
    setVal('maxLiveRuntimes', s.maxLiveRuntimes != null ? String(s.maxLiveRuntimes) : '4');
    setVal('idleRecycleMs', s.idleRecycleMs != null ? String(s.idleRecycleMs) : '900000');
    setVal('cancelGraceMs', s.cancelGraceMs != null ? String(s.cancelGraceMs) : '15000');
    updateAdvSummary();
  }

  function activeAccountObj() {
    var id = (lastStatus && lastStatus.activeAccountId) || (lastAccounts && lastAccounts.activeAccountId) || boot.activeAccountId || '';
    var list = (lastAccounts && lastAccounts.accounts) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function paintStatus(status) {
    status = status || {};
    var cli = document.getElementById('st-cli');
    if (!cli) return;
    if (status.cliInstalled === false) {
      cli.textContent = t('notInstalled');
      cli.title = '';
    } else {
      cli.textContent = status.cliVersion || status.buildStamp || '…';
      cli.title = status.cliPath || '';
    }

    var acc = activeAccountObj();
    var accEl = document.getElementById('st-account');
    accEl.textContent = (acc && (acc.alias || acc.id)) || status.activeAccountId || boot.activeAccountId || '—';
    accEl.title = (acc && acc.email) || '';

    var modelsEl = document.getElementById('st-models');
    if (modelRows.length > 0) {
      var enabled = 0;
      for (var i = 0; i < modelRows.length; i++) if (!modelRows[i].hidden) enabled += 1;
      modelsEl.textContent = enabled + ' / ' + modelRows.length;
    } else {
      var count = status.catalogCount != null ? status.catalogCount : boot.catalogCount;
      modelsEl.textContent = count == null ? '—' : String(count);
    }

    var effMode = status.agentMode || (status.effective && status.effective.agentMode) || (lastSavedSettings && lastSavedSettings.agentMode) || 'ask';
    document.getElementById('st-mode').textContent = modeLabel(effMode);

    var heroBadge = document.getElementById('hero-status');
    var heroText = document.getElementById('hero-status-text');
    var ready = status.ready !== undefined ? status.ready : (acc ? acc.ready : undefined);
    if (status.cliInstalled === false) {
      heroBadge.className = 'badge bad';
      heroText.textContent = t('statusNoCli');
    } else if (ready === false) {
      heroBadge.className = 'badge warn';
      heroText.textContent = t('statusNotLogin');
    } else {
      heroBadge.className = 'badge good';
      heroText.textContent = t('statusReady');
    }
  }

  function isPlainInt(raw) {
    if (!raw) return false;
    var i = raw.charAt(0) === '-' ? 1 : 0;
    if (i === 1 && raw.length === 1) return false;
    if (i >= raw.length) return false;
    for (; i < raw.length; i++) {
      var c = raw.charAt(i);
      if (c < '0' || c > '9') return false;
    }
    return true;
  }

  function parseBounded(id, min, max) {
    var node = document.getElementById(id);
    var raw = node ? String(node.value).trim() : '';
    if (!isPlainInt(raw)) return null;
    var n = Number(raw);
    if (n < min || n > max) return null;
    return n;
  }

  /* ===== Quota Rendering ===== */
  function remainNum(bucket) {
    if (!bucket || bucket.disabled) return null;
    if (typeof bucket.remainingPct === 'number' && isFinite(bucket.remainingPct)) {
      return Math.max(0, Math.min(100, bucket.remainingPct));
    }
    if (typeof bucket.usedPct === 'number' && isFinite(bucket.usedPct)) {
      return Math.max(0, Math.min(100, 100 - bucket.usedPct));
    }
    return null;
  }

  function severityOf(rem) {
    if (rem === null) return 'muted';
    if (rem <= 10) return 'bad';
    if (rem <= 25) return 'warn';
    return 'good';
  }

  /** 百分比显示：整数不带小数，否则保留一位（28% / 28.3%）。 */
  function formatPct(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    var rounded = Math.round(n * 10) / 10;
    return (rounded % 1 === 0 ? String(Math.round(rounded)) : rounded.toFixed(1)) + '%';
  }

  /** 分 → 美元文本（13060 → $130.60）。 */
  function formatCents(cents) {
    if (typeof cents !== 'number' || !isFinite(cents)) return '—';
    var v = cents / 100;
    return '$' + v.toFixed(2);
  }

  function primaryBucket(quota) {
    var groups = (quota && quota.groups) || [];
    var fallback = null;
    for (var i = 0; i < groups.length; i++) {
      var buckets = groups[i].buckets || [];
      if (!buckets.length) continue;
      if (!fallback) fallback = buckets[0];
      if (groups[i].id === 'total') return buckets[0];
    }
    return fallback;
  }

  function paintMini(label, track, fill, quota) {
    if (!quota || quota.status === 'error') {
      label.textContent = (quota && quota.error && quota.error.message) || t('noQuota');
      track.hidden = true;
      return;
    }
    var bucket = primaryBucket(quota);
    var rem = remainNum(bucket);
    if (!bucket || rem === null) {
      label.textContent = bucket && bucket.disabled ? t('disabled') : t('noQuota');
      track.hidden = true;
      return;
    }
    track.hidden = false;
    var rounded = Math.round(rem);
    var sev = severityOf(rem);
    label.textContent = (bucket.name || t('quota')) + ' · ' + t('remaining') + ' ' + rounded + '%';
    label.title = bucket.description || '';
    track.className = sev === 'bad' ? 'acc-mini-bar bad' : sev === 'warn' ? 'acc-mini-bar warn' : 'acc-mini-bar';
    fill.style.width = rounded + '%';
  }

  function dedupeStrings(arr) {
    var seen = {};
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = String(arr[i] || '').trim();
      if (!v || seen[v]) continue;
      seen[v] = true;
      out.push(v);
    }
    return out;
  }

  function renderQuota(quota) {
    var host = document.getElementById('quota-detail');
    var planEl = document.getElementById('quota-plan');
    var updEl = document.getElementById('quota-updated');
    var metaEl = document.getElementById('quota-meta');
    var noticeEl = document.getElementById('quota-notice');
    var noticeTxt = document.getElementById('quota-notice-text');
    if (!host) return;
    clear(host);

    if (!quota) {
      planEl.hidden = true;
      updEl.textContent = '';
      metaEl.hidden = true;
      noticeEl.hidden = true;
      var skel = el('div', { class: 'skeleton-grid' });
      skel.appendChild(el('div', { class: 'skeleton-card' }));
      skel.appendChild(el('div', { class: 'skeleton-card' }));
      skel.appendChild(el('div', { class: 'skeleton-card' }));
      skel.appendChild(el('div', { class: 'skeleton-card' }));
      host.appendChild(skel);
      reportHeight();
      return;
    }

    if (quota.plan) {
      planEl.textContent = quota.plan;
      planEl.hidden = false;
    } else {
      planEl.hidden = true;
    }
    updEl.textContent = quota.updatedAt ? (t('updated') + ' ' + formatClock(quota.updatedAt)) : '';

    clear(metaEl);
    if (quota.billingCycleEnd) {
      var countdown = formatCountdown(quota.billingCycleEnd);
      var cycleTxt = t('cycle') + ' ' + formatShortTime(quota.billingCycleEnd) + (countdown ? ' (' + countdown + ')' : '');
      metaEl.appendChild(el('span', null, cycleTxt));
      metaEl.hidden = false;
    } else {
      metaEl.hidden = true;
    }

    if (quota.displayMessage) {
      noticeTxt.textContent = quota.displayMessage;
      noticeEl.hidden = false;
    } else {
      noticeEl.hidden = true;
    }

    if (quota.status === 'error') {
      host.appendChild(el('div', { class: 'empty-state' }, (quota.error && quota.error.message) || t('errorGeneric')));
      reportHeight();
      return;
    }

    var groups = quota.groups || [];
    if (!groups.length) {
      host.appendChild(el('div', { class: 'empty-state' }, t('noQuota')));
      reportHeight();
      return;
    }

    /* 第四张卡：本期消费（无进度条，金额是主视觉） */
    var spend = quota.spend;
    var hasSpendCard = !!(spend && spend.totalCents !== undefined);

    var grid = el('div', { class: 'quota-grid' });
    groups.forEach(function (group) {
      var buckets = group.buckets || [];
      var bucket = buckets[0] || null;
      var card = el('article', { class: 'qcard' });

      var top = el('div', { class: 'qcard-top' });
      top.appendChild(el('div', { class: 'qcard-name' }, group.name || (bucket && bucket.name) || t('quota')));

      var rem = remainNum(bucket);
      var sev = severityOf(rem);
      var statusLabel = (bucket && bucket.disabled) ? t('disabled')
        : sev === 'bad' ? t('critical')
        : sev === 'warn' ? t('elevated')
        : sev === 'good' ? t('healthy') : '—';
      var bdg = el('span', { class: 'badge ' + (sev === 'muted' ? '' : sev) });
      bdg.appendChild(el('span', { class: 'dot' }));
      bdg.appendChild(el('span', null, statusLabel));
      top.appendChild(bdg);
      card.appendChild(top);

      /* 与参考面板一致：大数字是"已用"，下面一行说明"剩余" */
      var used = rem === null ? null : Math.max(0, 100 - rem);
      var hero = el('div', { class: 'qcard-hero' });
      var pctWrap = el('div', { class: 'qcard-pct-wrap' });
      var pctText = (bucket && bucket.disabled) ? '—' : (used !== null ? formatPct(used) : '—');
      var pctCls = 'qcard-pct' + (sev === 'bad' ? ' bad' : sev === 'warn' ? ' warn' : '');
      pctWrap.appendChild(el('span', { class: pctCls }, pctText));
      hero.appendChild(pctWrap);
      card.appendChild(hero);

      var track = el('div', { class: 'qbar ' + sev });
      var fill = document.createElement('i');
      fill.style.width = (used !== null ? Math.min(100, Math.max(0, used)) : 0) + '%';
      track.appendChild(fill);
      card.appendChild(track);

      if (group.description) {
        card.appendChild(el('div', { class: 'qcard-desc' }, group.description));
      }

      var foot = el('div', { class: 'qcard-foot' });
      if (rem !== null) {
        foot.appendChild(el('span', null, t('remaining') + ' ' + formatPct(rem)));
      } else {
        foot.appendChild(el('span', null, bucket && bucket.disabled ? t('disabled') : '—'));
      }
      /* 有独立的「本期消费」卡片时，池卡片不再重复贴金额 */
      if (bucket && bucket.description && !hasSpendCard) {
        foot.appendChild(el('span', { class: 'qcard-spend' }, bucket.description));
      }
      card.appendChild(foot);

      /* Additional buckets if a group ever has >1 */
      for (var bi = 1; bi < buckets.length; bi++) {
        var extra = buckets[bi];
        var eRem = remainNum(extra);
        var eRow = el('div', { class: 'qcard-foot' });
        eRow.appendChild(el('span', null, extra.name || ''));
        eRow.appendChild(el('span', null, eRem !== null ? (t('remaining') + ' ' + formatPct(eRem)) : t('disabled')));
        card.appendChild(eRow);
      }

      /* Deduplicated collapsible model list (avoids 50-model wall of text) */
      var uniqModels = (group.models && group.models.length) ? dedupeStrings(group.models) : [];
      if (uniqModels.length) {
        var fold = el('details', { class: 'model-fold' });
        var sum = el('summary');
        sum.appendChild(chevSvg());
        sum.appendChild(el('span', null, t('coversModels') + ' ' + uniqModels.length + ' ' + t('modelsUnit')));
        fold.appendChild(sum);
        var tray = el('div', { class: 'model-chip-tray' });
        uniqModels.forEach(function (m) {
          tray.appendChild(el('span', { class: 'mini-chip' }, m));
        });
        fold.appendChild(tray);
        fold.addEventListener('toggle', reportHeight);
        card.appendChild(fold);
      }

      grid.appendChild(card);
    });

    /* 第四张卡：本期消费（无进度条，金额是主视觉） */
    if (hasSpendCard) {
      var spendCard = el('article', { class: 'qcard' });
      var sTop = el('div', { class: 'qcard-top' });
      sTop.appendChild(el('div', { class: 'qcard-name' }, t('spendTitle')));
      spendCard.appendChild(sTop);

      spendCard.appendChild(el('div', { class: 'qcard-amount' }, formatCents(spend.totalCents)));

      var sub = el('div', { class: 'qcard-amount-sub' });
      if (spend.includedCents !== undefined) {
        var a = el('span', null, t('inPlan') + ' ');
        a.appendChild(el('b', null, formatCents(spend.includedCents)));
        sub.appendChild(a);
      }
      if (spend.bonusCents !== undefined) {
        var b = el('span', null, t('bonusPart') + ' ');
        b.appendChild(el('b', null, formatCents(spend.bonusCents)));
        sub.appendChild(b);
      }
      if (sub.childNodes.length) spendCard.appendChild(sub);

      grid.appendChild(spendCard);
    }

    host.appendChild(grid);
    reportHeight();
  }

  /* ===== Accounts Rendering ===== */
  function scheduleAuthPoll(auth) {
    if (authTimer) window.clearTimeout(authTimer);
    authTimer = 0;
    var phase = auth && auth.phase;
    if (phase !== 'preparing' && phase !== 'waiting') return;
    authTimer = window.setTimeout(function () { loadAccounts(); }, 2000);
  }

  function renderAuth(auth) {
    var box = document.getElementById('auth-box');
    var pre = document.getElementById('auth-pre');
    var code = document.getElementById('auth-url');
    var message = document.getElementById('auth-message');
    var cancel = document.getElementById('auth-cancel');
    var copy = document.getElementById('auth-copy');
    var phase = auth && auth.phase ? auth.phase : 'idle';
    if (phase === 'idle') {
      box.hidden = true;
    } else {
      box.hidden = false;
      message.textContent = (auth && auth.message) || phase;
      if (auth && auth.authUrl) {
        pre.hidden = false;
        code.textContent = auth.authUrl;
        copy.hidden = false;
      } else {
        pre.hidden = true;
        code.textContent = '';
        copy.hidden = true;
      }
      cancel.hidden = phase !== 'preparing' && phase !== 'waiting';
    }
    if (phase === 'done' && lastPhase !== 'done') {
      loadStatus();
      loadQuota(false);
    }
    lastPhase = phase;
    scheduleAuthPoll(auth);
    reportHeight();
  }

  function avatarInitial(acc) {
    var src = (acc.alias || acc.email || acc.id || '?').trim();
    return src ? src.charAt(0).toUpperCase() : '?';
  }

  function accountCard(acc, gen) {
    var row = el('article', { class: acc.active ? 'acc-row active' : 'acc-row' });

    var main = el('div', { class: 'acc-main' });
    main.appendChild(el('div', { class: 'avatar', 'aria-hidden': 'true' }, avatarInitial(acc)));

    var info = el('div', { class: 'acc-info' });
    var nameRow = el('div', { class: 'acc-name-row' });
    nameRow.appendChild(el('span', { class: 'acc-name' }, acc.alias || acc.id || ''));
    if (acc.active) nameRow.appendChild(el('span', { class: 'badge accent' }, t('active')));
    var loginBadge = el('span', { class: acc.ready ? 'badge good' : 'badge warn' });
    loginBadge.appendChild(el('span', { class: 'dot' }));
    loginBadge.appendChild(el('span', null, acc.ready ? t('ready') : t('notReady')));
    nameRow.appendChild(loginBadge);
    if (acc.system) nameRow.appendChild(el('span', { class: 'badge' }, t('systemTag')));
    info.appendChild(nameRow);

    var sub = el('div', { class: 'acc-sub' });
    if (acc.email) {
      // 面板截图会公开到仓库，邮箱只显示首尾字符，全文留给 title 悬浮。
      var masked = el('span', null, maskEmail(acc.email));
      masked.title = acc.email;
      sub.appendChild(masked);
    }
    var mini = el('span', { class: 'acc-mini' });
    var label = el('span', null, t('quotaLoading'));
    var track = el('span', { class: 'acc-mini-bar' });
    var fill = document.createElement('i');
    track.appendChild(fill);
    mini.appendChild(label);
    mini.appendChild(track);
    sub.appendChild(mini);
    info.appendChild(sub);
    main.appendChild(info);
    row.appendChild(main);

    var actions = el('div', { class: 'acc-actions' });
    if (!acc.active) {
      var swap = el('button', { type: 'button', class: 'btn sm primary' }, t('switchTo'));
      swap.addEventListener('click', function () { runAccount('activate', acc.id); });
      actions.appendChild(swap);
    }
    if (!acc.system) {
      var relog = el('button', { type: 'button', class: 'btn sm' }, t('relogin'));
      relog.addEventListener('click', function () { runAccount('relogin', acc.id); });
      actions.appendChild(relog);

      var del = el('button', { type: 'button', class: 'btn sm danger' }, t('remove'));
      var armed = false;
      var armTimer = 0;
      del.addEventListener('click', function () {
        if (!armed) {
          armed = true;
          del.className = 'btn sm danger confirming';
          del.textContent = t('confirmRemove');
          armTimer = window.setTimeout(function () {
            armed = false;
            del.className = 'btn sm danger';
            del.textContent = t('remove');
          }, 3500);
          return;
        }
        window.clearTimeout(armTimer);
        armed = false;
        runAccount('remove', acc.id);
      });
      del.addEventListener('blur', function () {
        if (!armed) return;
        window.clearTimeout(armTimer);
        armed = false;
        del.className = 'btn sm danger';
        del.textContent = t('remove');
      });
      actions.appendChild(del);
    } else {
      actions.appendChild(el('span', { class: 'cmd-hint', title: t('systemHint') }, 'agent login'));
    }
    row.appendChild(actions);

    var url = boot.endpoints.usage + '?accountId=' + encodeURIComponent(acc.id || '');
    api(url).then(function (quota) {
      if (gen !== accountGen) return;
      paintMini(label, track, fill, quota);
    }, function (err) {
      if (gen !== accountGen) return;
      label.textContent = (err && err.message) || t('errorGeneric');
      track.hidden = true;
    });
    return row;
  }

  function renderAccounts(data) {
    lastAccounts = data || { accounts: [], auth: { phase: 'idle' } };
    paintStatus(lastStatus);
    renderAuth(data && data.auth);
    var list = (data && data.accounts) || [];
    document.getElementById('account-count').textContent = String(list.length);
    var host = document.getElementById('account-list');
    clear(host);
    if (!list.length) {
      host.appendChild(el('div', { class: 'empty-state' }, t('noAccounts')));
      reportHeight();
      return;
    }
    var gen = ++accountGen;
    list.forEach(function (acc) { host.appendChild(accountCard(acc, gen)); });
    reportHeight();
  }

  function runAccount(kind, id) {
    if (accountBusy) return;
    accountBusy = true;
    var url = kind === 'activate' ? boot.endpoints.accountsActivate
      : kind === 'remove' ? boot.endpoints.accountsRemove
      : boot.endpoints.accountsLogin;
    var body = kind === 'relogin' ? { mode: 'relogin', id: id } : { id: id };
    post(url, body).then(function (data) {
      clearError();
      renderAccounts(data);
      return loadQuota(false);
    }, note).then(function () { accountBusy = false; });
  }

  /* ===== Models Directory ===== */
  function baseName(id) {
    var raw = String(id || '').trim().toLowerCase();
    var bracket = raw.indexOf('[');
    if (bracket !== -1) raw = raw.slice(0, bracket).trim();
    return raw;
  }

  function isBoundary(ch) {
    if (!ch) return true;
    if (ch >= 'a' && ch <= 'z') return false;
    if (ch >= '0' && ch <= '9') return false;
    return true;
  }

  function hasToken(text, token) {
    var idx = 0;
    while ((idx = text.indexOf(token, idx)) !== -1) {
      var before = idx === 0 ? '' : text.charAt(idx - 1);
      var after = text.charAt(idx + token.length);
      if (isBoundary(before) && isBoundary(after)) return true;
      idx += 1;
    }
    return false;
  }

  function firstToken(lower) {
    var token = '';
    var i;
    for (i = 0; i < lower.length; i++) {
      var c = lower.charAt(i);
      var ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
      if (ok) token += c;
      else if (token) break;
    }
    for (i = 0; i < token.length; i++) {
      var ch = token.charAt(i);
      if (ch >= 'a' && ch <= 'z') return token;
    }
    return '';
  }

  function vendorOf(id) {
    var base = baseName(id);
    if (!base || base === 'default' || base === 'auto') return { key: 'auto', name: 'Auto' };
    if (base.indexOf('claude') !== -1) return { key: 'claude', name: 'Claude' };
    if (hasToken(base, 'gpt')) return { key: 'gpt', name: 'GPT' };
    if (base.indexOf('gemini') !== -1) return { key: 'gemini', name: 'Gemini' };
    if (base.indexOf('grok') !== -1) return { key: 'grok', name: 'Grok' };
    if (base.indexOf('deepseek') !== -1) return { key: 'deepseek', name: 'DeepSeek' };
    if (base.indexOf('composer') !== -1) return { key: 'composer', name: 'Composer' };
    if (base.indexOf('kimi') !== -1) return { key: 'kimi', name: 'Kimi' };
    if (base.indexOf('glm') !== -1) return { key: 'glm', name: 'GLM' };
    var token = firstToken(base);
    if (!token) return { key: 'other', name: t('other') };
    var known = {
      auto: 'Auto', claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', grok: 'Grok',
      deepseek: 'DeepSeek', composer: 'Composer', kimi: 'Kimi', glm: 'GLM', muse: 'Muse'
    };
    if (known[token]) return { key: token, name: known[token] };
    return { key: token, name: token.charAt(0).toUpperCase() + token.slice(1) };
  }

  function groupRank(key) {
    if (key === 'other') return 1000;
    var idx = GROUP_ORDER.indexOf(key);
    return idx === -1 ? 500 : idx;
  }

  /** 邮箱打码：274880171@qq.com 变成 2***1@qq.com；非邮箱原样返回。 */
  function maskEmail(text) {
    var at = String(text || '').indexOf('@');
    if (at < 1) return String(text || '');
    var local = text.slice(0, at);
    var head = local.charAt(0);
    var tail = local.length > 1 ? local.charAt(local.length - 1) : '';
    return head + '***' + tail + text.slice(at);
  }

  function contextLabel(n) {
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    if (n % 1000000 === 0) return String(n / 1000000) + 'M';
    if (n % 1000 === 0) return String(n / 1000) + 'k';
    return String(n);
  }

  /* Parse bracket variant params like [context=300k,thinking=true,effort=high,fast=true] into clean badges */
  function parseVariantTags(row) {
    var tags = [];
    var id = String(row.id || '');
    var open = id.indexOf('[');
    var close = id.lastIndexOf(']');
    var map = {};
    if (open !== -1 && close > open) {
      var inner = id.slice(open + 1, close);
      inner.split(',').forEach(function (pair) {
        var eq = pair.indexOf('=');
        if (eq === -1) return;
        var k = pair.slice(0, eq).trim().toLowerCase();
        var v = pair.slice(eq + 1).trim();
        if (k && v) map[k] = v;
      });
    }
    var ctx = contextLabel(row.contextWindow) || map.context || '';
    if (ctx) tags.push({ text: ctx, cls: 'mtag' });
    if (map.thinking === 'true') tags.push({ text: 'Thinking', cls: 'mtag accent' });

    /* 档位：优先使用服务端返回的真实档位集合（按 family 聚合后不再从 id 解析） */
    var efforts = Array.isArray(row.efforts) ? row.efforts : [];
    var legacy = map.reasoning_effort || map.effort || map.reasoning || '';
    if (efforts.length > 0) {
      tags.push({
        text: efforts.length > 1
          ? efforts.join(' / ').toUpperCase()
          : efforts[0].toUpperCase(),
        cls: 'mtag accent'
      });
    } else if (legacy) {
      var cap = legacy.charAt(0).toUpperCase() + legacy.slice(1);
      tags.push({ text: cap, cls: 'mtag' });
    }
    if (row.fast || map.fast === 'true') tags.push({ text: 'Fast', cls: 'mtag fast' });
    return tags;
  }

  var currentFilteredRows = [];

  function renderVendorChips() {
    var bar = document.getElementById('vendor-bar');
    if (!bar) return;
    clear(bar);
    if (!modelRows.length) return;

    var byKey = {};
    var keys = [];
    var totalOn = 0;
    modelRows.forEach(function (row) {
      if (!row.hidden) totalOn += 1;
      var g = vendorOf(row.id);
      if (!byKey[g.key]) {
        byKey[g.key] = { key: g.key, name: g.name, total: 0, on: 0 };
        keys.push(g.key);
      }
      byKey[g.key].total += 1;
      if (!row.hidden) byKey[g.key].on += 1;
    });
    keys.sort(function (a, b) {
      var diff = groupRank(a) - groupRank(b);
      if (diff !== 0) return diff;
      return byKey[a].name.localeCompare(byKey[b].name);
    });
    if (vendorFilter !== 'all' && !byKey[vendorFilter]) vendorFilter = 'all';

    function makeChip(key, label, cntText) {
      var btn = el('button', { type: 'button', class: vendorFilter === key ? 'vchip on' : 'vchip' });
      btn.appendChild(el('span', null, label));
      btn.appendChild(el('span', { class: 'vchip-cnt' }, cntText));
      btn.addEventListener('click', function () {
        vendorFilter = key;
        renderModels();
      });
      return btn;
    }

    bar.appendChild(makeChip('all', t('filterAll'), totalOn + '/' + modelRows.length));
    keys.forEach(function (k) {
      var info = byKey[k];
      bar.appendChild(makeChip(k, info.name, info.on + '/' + info.total));
    });
  }

  /**
   * 上下文筛选下拉。
   *
   * Cursor ACP 只暴露 mode 与 model 两个配置项，没有 context 选项，
   * 上下文是烧在每个 variant id 里的固定值（同一 family 只有一个上下文）。
   * 所以这里不提供调整上下文，而是让人能按上下文规模挑模型。
   */
  function renderCtxOptions() {
    var select = document.getElementById('ctx-filter');
    if (!select) return;
    var seen = {};
    var values = [];
    modelRows.forEach(function (row) {
      var cw = Number(row.contextWindow);
      if (!Number.isFinite(cw) || cw <= 0) return;
      if (seen[cw]) return;
      seen[cw] = true;
      values.push(cw);
    });
    values.sort(function (a, b) { return b - a; });
    if (ctxFilter > 0 && !seen[ctxFilter]) ctxFilter = 0;

    clear(select);
    var all = el('option', { value: '0' }, t('ctxAll'));
    select.appendChild(all);
    values.forEach(function (cw) {
      select.appendChild(el('option', { value: String(cw) }, '≥ ' + contextLabel(cw)));
    });
    select.value = String(ctxFilter);
  }

  function updateModelCounters() {
    var visible = 0;
    for (var i = 0; i < modelRows.length; i++) if (!modelRows[i].hidden) visible += 1;
    var count = document.getElementById('model-count');
    if (count) count.textContent = visible + ' / ' + modelRows.length;
    document.getElementById('flt-all').textContent = t('filterAll') + ' ' + modelRows.length;
    document.getElementById('flt-on').textContent = t('filterOn') + ' ' + visible;
    document.getElementById('flt-off').textContent = t('filterOff') + ' ' + (modelRows.length - visible);
    document.getElementById('flt-all').className = visFilter === 'all' ? 'on' : '';
    document.getElementById('flt-on').className = visFilter === 'on' ? 'on' : '';
    document.getElementById('flt-off').className = visFilter === 'off' ? 'on' : '';
    paintStatus(lastStatus);
  }

  function renderModels() {
    var host = document.getElementById('model-list');
    var searchEl = document.getElementById('model-search');
    var clearBtn = document.getElementById('search-clear');
    var batchSum = document.getElementById('batch-summary');
    if (!host) return;
    var q = (searchEl.value || '').trim().toLowerCase();
    if (clearBtn) clearBtn.hidden = !q;

    updateModelCounters();
    renderVendorChips();
    renderCtxOptions();

    var groups = {};
    var order = [];
    currentFilteredRows = [];

    modelRows.forEach(function (row) {
      if (visFilter === 'on' && row.hidden) return;
      if (visFilter === 'off' && !row.hidden) return;
      if (ctxFilter > 0 && !(Number(row.contextWindow) >= ctxFilter)) return;
      var g = vendorOf(row.id);
      if (vendorFilter !== 'all' && g.key !== vendorFilter) return;
      var blob = ((row.name || '') + ' ' + (row.id || '') + ' ' + g.name).toLowerCase();
      if (q && blob.indexOf(q) === -1) return;
      currentFilteredRows.push(row);
      if (!groups[g.key]) {
        groups[g.key] = { key: g.key, name: g.name, rows: [] };
        order.push(groups[g.key]);
      }
      groups[g.key].rows.push(row);
    });

    order.sort(function (a, b) {
      var diff = groupRank(a.key) - groupRank(b.key);
      if (diff !== 0) return diff;
      return String(a.name).localeCompare(String(b.name));
    });

    if (batchSum) {
      batchSum.textContent = t('showingN') + ' ' + currentFilteredRows.length + ' / ' + modelRows.length;
    }
    document.getElementById('batch-show').disabled = currentFilteredRows.length === 0;
    document.getElementById('batch-hide').disabled = currentFilteredRows.length === 0;

    clear(host);
    if (!order.length) {
      host.appendChild(el('div', { class: 'empty-state' }, modelRows.length ? t('noMatch') : t('noModels')));
      reportHeight();
      return;
    }

    order.forEach(function (group) {
      group.rows.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
      var groupOn = 0;
      group.rows.forEach(function (r) { if (!r.hidden) groupOn += 1; });

      var collapsed = collapsedGroups[group.key] === true;
      var wrap = el('div', { class: collapsed ? 'mgroup collapsed' : 'mgroup' });

      var gHead = el('button', {
        type: 'button',
        class: 'mgroup-head',
        'aria-expanded': collapsed ? 'false' : 'true',
      });
      var titleWrap = el('span', { class: 'mgroup-title' });
      var chev = el('span', { class: 'mgroup-chev' });
      chev.appendChild(chevSvg());
      titleWrap.appendChild(chev);
      titleWrap.appendChild(el('span', null, group.name));
      gHead.appendChild(titleWrap);

      var metaWrap = el('span', { class: 'mgroup-meta' });
      metaWrap.appendChild(el('span', null, groupOn + ' / ' + group.rows.length));
      gHead.appendChild(metaWrap);

      gHead.addEventListener('click', function () {
        var next = !(collapsedGroups[group.key] === true);
        collapsedGroups[group.key] = next;
        saveCollapsedGroups();
        wrap.className = next ? 'mgroup collapsed' : 'mgroup';
        body.hidden = next;
        gHead.setAttribute('aria-expanded', next ? 'false' : 'true');
        reportHeight();
      });
      wrap.appendChild(gHead);

      var body = el('div', { class: 'mgroup-body' });
      body.hidden = collapsed;
      group.rows.forEach(function (row) {
        var line = el('label', { class: row.hidden ? 'mrow off' : 'mrow', title: row.id || '' });
        var main = el('div', { class: 'mrow-main' });
        main.appendChild(el('span', { class: 'mname' }, row.name || row.id || ''));

        var tags = parseVariantTags(row);
        if (tags.length) {
          var tagWrap = el('span', { class: 'mtags' });
          tags.forEach(function (tg) {
            tagWrap.appendChild(el('span', { class: tg.cls }, tg.text));
          });
          main.appendChild(tagWrap);
        }
        line.appendChild(main);

        var input = el('input', { type: 'checkbox', class: 'sw' });
        input.checked = !row.hidden;
        input.addEventListener('change', function () { onToggle(row, input); });
        line.appendChild(input);
        body.appendChild(line);
      });

      wrap.appendChild(body);
      host.appendChild(wrap);
    });
    reportHeight();
  }

  function hiddenPayload() {
    var known = {};
    var hidden = [];
    var i;
    for (i = 0; i < modelRows.length; i++) known[modelRows[i].id] = true;
    for (i = 0; i < serverHidden.length; i++) {
      if (!known[serverHidden[i]]) hidden.push(serverHidden[i]);
    }
    for (i = 0; i < modelRows.length; i++) {
      if (modelRows[i].hidden) hidden.push(modelRows[i].id);
    }
    return hidden;
  }

  var hiddenWrite = Promise.resolve();
  function commitHiddenModels() {
    var payload = hiddenPayload();
    hiddenWrite = hiddenWrite.catch(function () { return undefined; }).then(function () {
      return post(boot.endpoints.settings, { hiddenModels: payload }).then(function (res) {
        if (res && res.settings && res.settings.hiddenModels) serverHidden = res.settings.hiddenModels;
      }, function (err) {
        note(err);
        return loadModels();
      });
    });
  }

  function onToggle(row, input) {
    row.hidden = !input.checked;
    if (visFilter !== 'all') {
      renderModels();
    } else {
      if (input.parentNode) input.parentNode.className = row.hidden ? 'mrow off' : 'mrow';
      updateModelCounters();
      renderVendorChips();
    }
    commitHiddenModels();
  }

  function batchToggleFiltered(hideFlag) {
    if (!currentFilteredRows.length) return;
    currentFilteredRows.forEach(function (row) { row.hidden = hideFlag; });
    renderModels();
    commitHiddenModels();
  }

  function applyModels(data) {
    if (!data || data.status === 'error') note(new Error((data && data.message) || t('errorGeneric')));
    serverHidden = (data && data.hiddenModels) || [];
    modelRows = (data && data.models) || [];
    renderModels();
    if (lastStatus && data && data.status !== 'error') {
      lastStatus.catalogCount = modelRows.length;
      paintStatus(lastStatus);
    }
  }

  /* ===== Data Loading ===== */
  function loadStatus() {
    return api(boot.endpoints.status).then(function (status) {
      lastStatus = status || lastStatus;
      paintStatus(lastStatus);
      if (!settingsDirty) fillSettings(mergeSettings(status && status.settings, status && status.effective));
    }, note);
  }

  function loadAccounts() {
    return api(boot.endpoints.accounts).then(function (data) {
      renderAccounts(data);
    }, function (err) {
      note(err);
      var host = document.getElementById('account-list');
      if (host && !host.firstChild) host.appendChild(el('div', { class: 'empty-state' }, (err && err.message) || t('errorGeneric')));
    });
  }

  function loadModels() {
    return api(boot.endpoints.models).then(applyModels, function (err) {
      note(err);
      var host = document.getElementById('model-list');
      if (host && !host.firstChild) host.appendChild(el('div', { class: 'empty-state' }, (err && err.message) || t('errorGeneric')));
    });
  }

  function loadQuota(force) {
    var url = boot.endpoints.usage;
    if (!url) return Promise.resolve();
    var joiner = '?';
    if (force) {
      url += joiner + 'force=1';
      joiner = '&';
    }
    var id = (lastAccounts && lastAccounts.activeAccountId) || boot.activeAccountId || '';
    if (id) url += joiner + 'accountId=' + encodeURIComponent(id);
    return api(url).then(function (quota) {
      lastQuota = quota;
      renderQuota(quota);
      if (quota && quota.status === 'error' && quota.error && quota.error.message) note(new Error(quota.error.message));
    }, function (err) {
      note(err);
      renderQuota({ status: 'error', groups: [], error: { message: (err && err.message) || t('errorGeneric') } });
    });
  }

  function refreshAll() {
    clearError();
    var btn = document.getElementById('refresh');
    btn.disabled = true;
    btn.classList.add('spinning');
    return Promise.all([loadStatus(), loadAccounts(), loadModels(), loadQuota(false)])
      .then(function () { btn.disabled = false; btn.classList.remove('spinning'); },
            function () { btn.disabled = false; btn.classList.remove('spinning'); });
  }

  function setLang(next) {
    lang = next === 'en' ? 'en' : 'zh';
    try { localStorage.setItem(LANG_KEY, lang); }
    catch (e) {}
    applyStatic();
    syncModeUi(document.getElementById('agentMode').value);
    updateAdvSummary();
    if (lastAccounts) renderAccounts(lastAccounts);
    renderModels();
    if (lastQuota) renderQuota(lastQuota);
    paintStatus(lastStatus);
  }

  /* ===== Initial Paint & Event Wiring ===== */
  loadPanelPrefs();
  applyStatic();
  fillSettings(mergeSettings(boot.settings, boot.effective));
  paintStatus(lastStatus);
  renderQuota(null);

  document.getElementById('lang-zh').addEventListener('click', function () { setLang('zh'); });
  document.getElementById('lang-en').addEventListener('click', function () { setLang('en'); });
  document.getElementById('refresh').addEventListener('click', function (ev) {
    ev.preventDefault();
    refreshAll();
  });
  document.getElementById('error-dismiss').addEventListener('click', clearError);

  /* Add Account Drawer */
  var addForm = document.getElementById('add-form');
  var addAliasInput = document.getElementById('add-alias');
  document.getElementById('toggle-add-btn').addEventListener('click', function () {
    addForm.hidden = !addForm.hidden;
    if (!addForm.hidden) addAliasInput.focus();
    reportHeight();
  });
  document.getElementById('add-cancel').addEventListener('click', function () {
    addForm.hidden = true;
    addAliasInput.value = '';
    reportHeight();
  });
  addForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var alias = addAliasInput.value.trim();
    post(boot.endpoints.accountsLogin, { mode: 'add', alias: alias }).then(function (data) {
      addAliasInput.value = '';
      addForm.hidden = true;
      clearError();
      renderAccounts(data);
    }, note);
  });

  document.getElementById('auth-cancel').addEventListener('click', function () {
    post(boot.endpoints.accountsCancel, {}).then(function (data) {
      clearError();
      renderAccounts(data);
    }, note);
  });
  document.getElementById('auth-copy').addEventListener('click', function () {
    var text = document.getElementById('auth-url').textContent || '';
    if (!text) return;
    var button = document.getElementById('auth-copy');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        button.textContent = '✓ ' + t('copied');
        window.setTimeout(function () { button.textContent = t('copy'); }, 1400);
      }, function () { note(new Error(t('copyFailed'))); });
    } else {
      note(new Error(t('copyFailed')));
    }
  });

  /* Model Filters & Refresh */
  document.getElementById('model-search').addEventListener('input', renderModels);
  document.getElementById('search-clear').addEventListener('click', function () {
    var s = document.getElementById('model-search');
    s.value = '';
    s.focus();
    renderModels();
  });
  document.getElementById('flt-all').addEventListener('click', function () { visFilter = 'all'; renderModels(); });
  document.getElementById('flt-on').addEventListener('click', function () { visFilter = 'on'; renderModels(); });
  document.getElementById('flt-off').addEventListener('click', function () { visFilter = 'off'; renderModels(); });
  document.getElementById('batch-show').addEventListener('click', function () { batchToggleFiltered(false); });
  document.getElementById('batch-hide').addEventListener('click', function () { batchToggleFiltered(true); });

  document.getElementById('ctx-filter').addEventListener('change', function () {
    ctxFilter = Number(this.value) || 0;
    saveCtxFilter();
    renderModels();
  });

  document.getElementById('group-collapse').addEventListener('click', function () {
    modelRows.forEach(function (row) { collapsedGroups[vendorOf(row.id).key] = true; });
    saveCollapsedGroups();
    renderModels();
  });
  document.getElementById('group-expand').addEventListener('click', function () {
    collapsedGroups = {};
    saveCollapsedGroups();
    renderModels();
  });

  document.getElementById('models-refresh').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    btn.classList.add('spinning');
    post(boot.endpoints.modelsRefresh, {}).then(applyModels, note).then(
      function () { btn.disabled = false; btn.classList.remove('spinning'); },
      function () { btn.disabled = false; btn.classList.remove('spinning'); }
    );
  });

  /* Mode Segmented Control & Settings Form */
  var modeBtns = document.querySelectorAll('#mode-seg button');
  for (var mi = 0; mi < modeBtns.length; mi++) {
    modeBtns[mi].addEventListener('click', function () {
      var m = this.getAttribute('data-mode');
      syncModeUi(m);
      setDirty(true);
    });
  }
  document.getElementById('adv-fold').addEventListener('toggle', reportHeight);
  ['maxLiveRuntimes', 'idleRecycleMs', 'cancelGraceMs'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', updateAdvSummary);
  });
  document.getElementById('settings-form').addEventListener('input', function () {
    setDirty(true);
  });
  document.getElementById('settings-form').addEventListener('change', function () {
    setDirty(true);
  });
  document.getElementById('settings-reset').addEventListener('click', function () {
    if (lastSavedSettings) fillSettings(lastSavedSettings);
    setDirty(false);
    var noteEl = document.getElementById('settings-note');
    if (noteEl) { noteEl.className = 'save-note'; noteEl.textContent = ''; }
  });
  document.getElementById('settings-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var maxLive = parseBounded('maxLiveRuntimes', 1, 8);
    var idle = parseBounded('idleRecycleMs', 0, 3600000);
    var grace = parseBounded('cancelGraceMs', 0, 60000);
    if (maxLive === null || idle === null || grace === null) {
      note(new Error(t('badNumber')));
      return;
    }
    var body = {
      agentMode: document.getElementById('agentMode').value,
      attribution: document.getElementById('attribution').value,
      cliPath: document.getElementById('cliPath').value.trim(),
      proxyUrl: document.getElementById('proxyUrl').value.trim(),
      usageBaseUrl: document.getElementById('usageBaseUrl').value.trim(),
      resumeSessions: document.getElementById('resumeSessions').checked,
      maxLiveRuntimes: maxLive,
      idleRecycleMs: idle,
      cancelGraceMs: grace
    };
    var btn = document.getElementById('settings-save');
    btn.disabled = true;
    post(boot.endpoints.settings, body).then(function (res) {
      clearError();
      setDirty(false);
      fillSettings(mergeSettings(res && res.settings, res && res.effective));
      var noteEl = document.getElementById('settings-note');
      if (noteEl) {
        noteEl.className = 'save-note ok';
        noteEl.textContent = '✓ ' + t('saved');
      }
      return loadStatus();
    }, note).then(function () { btn.disabled = false; }, function () { btn.disabled = false; });
  });

  document.getElementById('quota-refresh').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    btn.classList.add('spinning');
    loadQuota(true).then(
      function () { btn.disabled = false; btn.classList.remove('spinning'); },
      function () { btn.disabled = false; btn.classList.remove('spinning'); }
    );
  });

  refreshAll();
})();
</script>
</body>
</html>`
}

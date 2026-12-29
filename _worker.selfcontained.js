const Version = '1.0', Build = '2026-12-29 03:42:23';
/* =============================================================================
 * WARP订阅管理面板 — WARP -> mihomo 订阅生成（Cloudflare Workers / Pages 单文件后端）
 *
 * 设计要点
 *   1. 单文件自包含（ESM），零外部依赖：Worker 与 Pages 高级模式共用同一入口。
 *   2. 鉴权不落库明文密码：会话标记 = md5(ADMIN + host + ua)，
 *      登录时用常数时间比较 md5(输入密码 + host + ua)，命中即下发 HttpOnly Cookie。
 *   3. 订阅 token 与管理员会话标记解耦：/sub?token=... 只要 token 对就出配置，
 *      因此 token 可以单独重置（旧链接立即失效）。token 记录 auth:subToken 每次直读 KV、
 *      不进 KV 内存缓存，所以重置后其它 isolate 不会继续按旧值放行（见第 3.1 节）。
 *   4. 注册 WARP 凭证：注册入口在线优先、本地兜底（超时或校验失败回退本地），
 *      每轮注册前随机打乱当次入口顺序，先试第一个入口，失败就换另一个；
 *      入口内部再走版本降级链，全程 fetch 直连。
 *      入口地址属内部实现细节，任何错误文案、注释与日志都不得暴露。
 *
 * 环境绑定
 *   ADMIN            必需，管理员密码明文（一切鉴权的根基）
 *   KV               必需，KV 命名空间
 *   ADMIN_RAW_BASE   可选，管理页静态资源源地址
 *   KV_CACHE_TTL     可选，KV 内存缓存 TTL（单位：秒，默认 300 即 5 分钟，上限同样为 300）；
 *                    配置值超出上限会被截断为 300 秒；0 或负数关闭缓存，非法值回退默认，
 *                    读写全部直连 KV（见第 3.1 节）。缓存只覆盖 WARP 凭证
 *                    （warp:wg:v1 / warp:masque:v1）；订阅 token（auth:subToken）、
 *                    VPN Gate 库存（vpngate:pool:v2）与链式节点（chain:nodes:v1）任何情况下都直读 KV
 *
 * 路由
 *   GET  /                    登录页（反代 raw，失败回退内置页）
 *   POST /api/login           登录（失败计数为 isolate 级纯内存，不读不写 KV，见第 11.1 节）
 *   POST /api/logout          退出
 *   GET  /api/status          面板状态（自动创建订阅 token）
 *   GET  /api/subtoken        取当前订阅 token（明文）
 *   POST /api/subtoken/reset  重置订阅 token
 *   POST /api/reg             注册 WARP 凭证
 *   GET  /api/keys            导出完整凭证（含私钥，仅管理员）
 *   POST /api/check           验证一个链式代理（socks5 / http / https）的出口 IP 与可用性
 *   GET  /api/chain           列出全部链式落地节点
 *   POST /api/chain           添加链式落地节点（携带有效 verifyToken 免重复验证，否则一律由后端重新验证后写入 KV）
 *   DELETE /api/chain?id=...  删除指定 id 的链式落地节点
 *   GET  /sub?token=...       订阅配置（按 UA 分流：UA 含 shadowrocket 返回小火箭订阅，
 *                             其余返回 mihomo YAML；YAML 会附带 VPN Gate OpenVPN 落地节点，见第 8.2 节；
 *                             来源 IP 为 IPv6 时额外追加各协议 ipv6s 字段的补充节点（端口复用 ports），否则保持 IPv4 输出不变）
 *   GET  /stats               公开统计（免鉴权、不读 KV；别名 /api/stats）：实时拉取 admin/ips.json 后
 *                             输出 JSON `{"ok":true,"AmneziaWG":n,"MASQUE_H2":n,"MASQUE_H3":n,"total":n}`（详见 handleStats）
 *   GET  /admin               301 -> /admin/
 *   GET  /admin/*             反代管理页静态资源
 * ========================================================================== */

/* ------------------------------ 1. 常量 ------------------------------ */

const DEFAULT_RAW_BASE =
    "https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin";

const EMBEDDED_ADMIN = {"app.css":"/* =============================================================================\n * WARP.yaml \u00b7 \u8ba2\u9605\u63a7\u5236\u53f0\u6837\u5f0f\uff08\u4ec5\u9762\u677f\uff1b\u767b\u5f55\u9875\u6837\u5f0f\u5185\u8054\u4e8e admin/login.html\uff09\n *\n * \u8bbe\u8ba1\u8bed\u8a00\uff1a\u7eb8\u611f\u84dd\u56fe \u00d7 \u7f51\u7edc\u4eea\u8868\uff08Warm paper / Ink navy + signal orange\uff09\n * \u96f6\u5916\u90e8\u4f9d\u8d56\uff1a\u65e0 CDN\u3001\u65e0\u8fdc\u7a0b\u5b57\u4f53\u3001\u65e0 @import\uff1b\u56fe\u6807\u8d70\u5185\u8054 SVG sprite\u3002\n *\n * \u76ee\u5f55\n *   1. Design tokens\uff08light / dark\uff0c\u4e0e admin/login.html \u540c\u540d\u540c\u503c\uff09\n *   2. Base\n *   3. Atoms\uff1a\u54c1\u724c / \u6309\u94ae / \u80f6\u56ca / \u4e3b\u9898\u5207\u6362\n *   4. \u9762\u677f\u9aa8\u67b6\uff1a\u9876\u90e8\u680f / \u9875\u5934 / \u6982\u89c8\u56db\u5361\n *   5. \u9762\u677f\uff1a\u8ba2\u9605\u5206\u53d1 / WARP \u51ed\u8bc1 / \u8fd0\u884c\u65e5\u5fd7\n *   6. \u9875\u811a\n *   7. \u5f39\u7a97\uff1a\u786e\u8ba4\u5f39\u7a97 / \u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97\uff08\u7248\u672c\u4e0e\u66f4\u65b0\u5f39\u7a97\u89c1\u7b2c 13 \u8282\uff09\n *   8. Toast\n *   9. \u52a8\u753b\n *  10. \u54cd\u5e94\u5f0f\n *  11. Reduced motion\n * ========================================================================== */\n\n/* ----------------------------------------------------------------------------\n * 1. Design tokens\n * -------------------------------------------------------------------------- */\n\n:root,\nhtml[data-theme=\"light\"] {\n    color-scheme: light;\n\n    --bg: #f1ede4;\n    --bg-deep: #e7e1d5;\n    --surface: #fffdf8;\n    --surface-2: #f8f3e9;\n    --surface-3: #eee8dc;\n\n    --ink: #151a20;\n    --ink-2: #3a454f;\n    --muted: #535e68;\n    --faint: #5f6a74;\n\n    --line: #e4dccd;\n    --line-strong: #cdc3b1;\n\n    --accent: #bf4515;\n    --accent-strong: #9f350c;\n    --accent-soft: rgba(191, 69, 21, 0.10);\n    --accent-softer: rgba(191, 69, 21, 0.06);\n    --accent-glow: rgba(191, 69, 21, 0.28);\n    --on-accent: #fffaf5;\n\n    --ok: #157a66;\n    --ok-text: #0f6353;\n    --ok-soft: rgba(21, 122, 102, 0.10);\n\n    --warn: #9a5a08;\n    --warn-text: #87500a;\n    --warn-soft: rgba(154, 90, 8, 0.10);\n\n    --danger: #b3261e;\n    --danger-text: #9e1c15;\n    --danger-soft: rgba(179, 38, 30, 0.09);\n    --danger-line: rgba(179, 38, 30, 0.30);\n    --on-danger: #fffaf5;\n\n    --info: #2657c4;\n    --info-text: #1e49aa;\n    --info-soft: rgba(38, 87, 196, 0.09);\n\n    --grid-line: rgba(21, 26, 32, 0.045);\n    --dot-color: rgba(21, 26, 32, 0.14);\n    --glow: rgba(255, 166, 104, 0.20);\n    --glow-strong: rgba(255, 150, 88, 0.24);\n    --topbar-bg: rgba(255, 253, 248, 0.84);\n\n    --shadow-sm: 0 1px 2px rgba(35, 25, 10, 0.05);\n    --shadow-md: 0 20px 50px -28px rgba(35, 25, 10, 0.35);\n    --shadow-modal: 0 32px 90px -24px rgba(20, 14, 6, 0.42);\n\n    /* \u94fe\u5f0f\u7ba1\u7406 v2\uff1a\u6d6e\u5361\u6295\u5f71\uff08accent \u63cf\u8fb9 + \u67d4\u5149\uff09\u4e0e\u843d\u4f4d\u69fd\u5e95\u8272 */\n    --drag-shadow: 0 18px 44px -14px rgba(35, 25, 10, 0.40), 0 0 0 1px var(--accent), 0 0 0 5px var(--accent-soft);\n    --slot-bg: var(--accent-softer);\n\n    --terminal-bg: #151b22;\n    --terminal-ink: #d6dfe7;\n    --terminal-muted: #8699aa;\n    --terminal-line: rgba(255, 255, 255, 0.08);\n\n    --brand-tile-bg: #151a20;\n    --brand-tile-fg: #fffaf5;\n\n    --font: \"Inter\", \"SF Pro Text\", -apple-system, BlinkMacSystemFont, \"Segoe UI\",\n        \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif;\n    --font-mono: \"JetBrains Mono\", \"SFMono-Regular\", ui-monospace, \"Cascadia Mono\",\n        Consolas, \"Liberation Mono\", monospace;\n}\n\nhtml[data-theme=\"dark\"] {\n    color-scheme: dark;\n\n    --bg: #0b0f14;\n    --bg-deep: #070a0e;\n    --surface: #11171e;\n    --surface-2: #161e27;\n    --surface-3: #1d2732;\n\n    --ink: #eef3f6;\n    --ink-2: #c9d3db;\n    --muted: #9aa8b5;\n    --faint: #7f8fa0;\n\n    --line: rgba(255, 255, 255, 0.085);\n    --line-strong: rgba(255, 255, 255, 0.16);\n\n    --accent: #ff7f4d;\n    --accent-strong: #ff9a70;\n    --accent-soft: rgba(255, 127, 77, 0.13);\n    --accent-softer: rgba(255, 127, 77, 0.07);\n    --accent-glow: rgba(255, 127, 77, 0.30);\n    --on-accent: #1d0c05;\n\n    --ok: #4fd1b8;\n    --ok-text: #7ee3d0;\n    --ok-soft: rgba(79, 209, 184, 0.12);\n\n    --warn: #f0b354;\n    --warn-text: #f6c675;\n    --warn-soft: rgba(240, 179, 84, 0.12);\n\n    --danger: #ff7b72;\n    --danger-text: #ff9b94;\n    --danger-soft: rgba(255, 123, 114, 0.12);\n    --danger-line: rgba(255, 123, 114, 0.34);\n    --on-danger: #240907;\n\n    --info: #86abff;\n    --info-text: #a3beff;\n    --info-soft: rgba(134, 171, 255, 0.12);\n\n    --grid-line: rgba(255, 255, 255, 0.032);\n    --dot-color: rgba(255, 255, 255, 0.11);\n    --glow: rgba(255, 127, 77, 0.10);\n    --glow-strong: rgba(255, 127, 77, 0.15);\n    --topbar-bg: rgba(12, 17, 23, 0.86);\n\n    --shadow-sm: 0 1px 0 rgba(255, 255, 255, 0.03) inset, 0 2px 8px rgba(0, 0, 0, 0.22);\n    --shadow-md: 0 24px 60px -30px rgba(0, 0, 0, 0.7);\n    --shadow-modal: 0 36px 100px -24px rgba(0, 0, 0, 0.82);\n\n    --drag-shadow: 0 24px 52px -14px rgba(0, 0, 0, 0.72), 0 0 0 1px var(--accent), 0 0 0 5px var(--accent-soft);\n    --slot-bg: var(--accent-softer);\n\n    --terminal-bg: #080c11;\n    --terminal-ink: #ced9e2;\n    --terminal-muted: #778c9e;\n    --terminal-line: rgba(255, 255, 255, 0.07);\n\n    --brand-tile-bg: #f4efe5;\n    --brand-tile-fg: #151a20;\n}\n\n/* Toast \u5728\u4e24\u79cd\u4e3b\u9898\u4e0b\u7edf\u4e00\u4f7f\u7528\u6df1\u8272\u6d6e\u5c42\uff0c\u8bed\u4e49\u8272\u4fdd\u6301\u56fa\u5b9a\u4eae\u5ea6 */\n:root {\n    --toast-bg: #151c24;\n    --toast-ink: #f2f6f8;\n    --toast-line: rgba(255, 255, 255, 0.12);\n    --toast-ok: #5ee0c4;\n    --toast-err: #ff958d;\n    --toast-info: #a3beff;\n}\n\n/* ----------------------------------------------------------------------------\n * 2. Base\n * -------------------------------------------------------------------------- */\n\n*,\n*::before,\n*::after {\n    box-sizing: border-box;\n}\n\nhtml {\n    -webkit-text-size-adjust: 100%;\n    scroll-behavior: smooth;\n}\n\nhtml,\nbody {\n    margin: 0;\n    padding: 0;\n}\n\nbody {\n    min-height: 100vh;\n    color: var(--ink);\n    font-family: var(--font);\n    font-size: 14px;\n    line-height: 1.6;\n    -webkit-font-smoothing: antialiased;\n    -moz-osx-font-smoothing: grayscale;\n    background-color: var(--bg);\n    background-image:\n        radial-gradient(1000px 520px at 82% -12%, var(--glow), transparent 64%),\n        linear-gradient(var(--grid-line) 1px, transparent 1px),\n        linear-gradient(90deg, var(--grid-line) 1px, transparent 1px);\n    background-size: auto, 48px 48px, 48px 48px;\n    background-attachment: fixed;\n}\n\nbody.modal-open {\n    overflow: hidden;\n}\n\n::selection {\n    background: var(--accent);\n    color: var(--on-accent);\n}\n\na {\n    color: var(--accent);\n}\n\nbutton,\ninput {\n    font-family: inherit;\n}\n\nbutton {\n    -webkit-tap-highlight-color: transparent;\n}\n\n:where(a, button, [tabindex], summary):focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.icon {\n    width: 20px;\n    height: 20px;\n    flex: none;\n    fill: none;\n    stroke: currentColor;\n    stroke-width: 1.8;\n    stroke-linecap: round;\n    stroke-linejoin: round;\n    vertical-align: middle;\n}\n\n.icon.spin {\n    animation: spin 0.8s linear infinite;\n}\n\n.icon-fill {\n    fill: currentColor;\n    stroke: none;\n}\n\n[hidden] {\n    display: none !important;\n}\n\n.skip-link {\n    position: fixed;\n    left: 16px;\n    top: -80px;\n    z-index: 300;\n    padding: 10px 14px;\n    border-radius: 10px;\n    background: var(--ink);\n    color: var(--bg);\n    font-size: 13px;\n    font-weight: 600;\n    text-decoration: none;\n    transition: top 0.16s ease;\n}\n\n.skip-link:focus {\n    top: 12px;\n}\n\n/* ----------------------------------------------------------------------------\n * 3. Atoms\n * -------------------------------------------------------------------------- */\n\n.brand {\n    display: inline-flex;\n    align-items: center;\n    gap: 10px;\n    color: var(--ink);\n    text-decoration: none;\n    min-width: 0;\n}\n\n.brand-mark {\n    position: relative;\n    width: 34px;\n    height: 34px;\n    flex: none;\n    display: grid;\n    place-items: center;\n    border-radius: 10px;\n    background: var(--brand-tile-bg);\n    color: var(--brand-tile-fg);\n    box-shadow: var(--shadow-sm);\n    overflow: hidden;\n}\n\n.brand-mark::after {\n    content: \"\";\n    position: absolute;\n    right: -7px;\n    top: -7px;\n    width: 16px;\n    height: 16px;\n    border-radius: 50%;\n    background: var(--accent);\n    opacity: 0.9;\n}\n\n.brand-mark svg {\n    position: relative;\n    z-index: 1;\n    width: 21px;\n    height: 21px;\n    display: block;\n}\n\n.brand-word {\n    font-family: var(--font-mono);\n    font-size: 16.5px;\n    font-weight: 700;\n    letter-spacing: -0.03em;\n    line-height: 1;\n    white-space: nowrap;\n}\n\n.brand-word em {\n    font-style: normal;\n    font-weight: 600;\n    color: var(--accent);\n}\n\n.brand:hover .brand-word em {\n    text-decoration: underline;\n    text-underline-offset: 3px;\n}\n\n.btn {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    gap: 7px;\n    min-height: 40px;\n    padding: 0 14px;\n    border: 1px solid var(--line);\n    border-radius: 10px;\n    background: var(--surface);\n    color: var(--ink-2);\n    font-size: 13px;\n    font-weight: 600;\n    line-height: 1;\n    white-space: nowrap;\n    text-decoration: none;\n    cursor: pointer;\n    transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease,\n        transform 0.15s ease, opacity 0.15s ease, box-shadow 0.15s ease;\n}\n\n.btn .icon {\n    width: 16px;\n    height: 16px;\n}\n\n.btn:hover:not(:disabled) {\n    border-color: var(--line-strong);\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.btn:active:not(:disabled) {\n    transform: translateY(1px);\n}\n\n.btn:disabled {\n    opacity: 0.58;\n    cursor: progress;\n}\n\n.btn-primary {\n    border-color: transparent;\n    background: var(--accent);\n    color: var(--on-accent);\n    box-shadow: 0 10px 22px -12px var(--accent-glow);\n}\n\n.btn-primary:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--accent-strong);\n    color: var(--on-accent);\n}\n\n.btn-dark {\n    border-color: transparent;\n    background: var(--ink);\n    color: var(--surface);\n}\n\n.btn-dark:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--ink);\n    color: var(--surface);\n    opacity: 0.88;\n}\n\n.btn-danger {\n    border-color: var(--danger-line);\n    background: transparent;\n    color: var(--danger-text);\n}\n\n.btn-danger:hover:not(:disabled) {\n    border-color: var(--danger);\n    background: var(--danger-soft);\n    color: var(--danger-text);\n}\n\n.btn-danger-solid {\n    border-color: transparent;\n    background: var(--danger);\n    color: var(--on-danger);\n    box-shadow: 0 10px 22px -14px var(--danger);\n}\n\n.btn-danger-solid:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--danger);\n    color: var(--on-danger);\n    opacity: 0.9;\n}\n\n.btn .spinner {\n    width: 15px;\n    height: 15px;\n    border-width: 2px;\n}\n\n.spinner {\n    display: inline-block;\n    width: 16px;\n    height: 16px;\n    flex: none;\n    border-radius: 50%;\n    border: 2px solid currentColor;\n    border-right-color: transparent;\n    animation: spin 0.75s linear infinite;\n}\n\n.chip {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    min-height: 26px;\n    padding: 2px 10px;\n    border-radius: 999px;\n    font-size: 11.5px;\n    font-weight: 650;\n    line-height: 1.2;\n    white-space: nowrap;\n    flex: none;\n}\n\n.chip-dot {\n    width: 6px;\n    height: 6px;\n    border-radius: 50%;\n    background: currentColor;\n    flex: none;\n}\n\n.chip.is-ok {\n    color: var(--ok-text);\n    background: var(--ok-soft);\n}\n\n.chip.is-warn {\n    color: var(--warn-text);\n    background: var(--warn-soft);\n}\n\n.chip.is-danger {\n    color: var(--danger-text);\n    background: var(--danger-soft);\n}\n\n.chip.is-accent {\n    color: var(--accent);\n    background: var(--accent-soft);\n}\n\n.chip.is-muted {\n    color: var(--muted);\n    background: var(--surface-2);\n}\n\n.theme-toggle {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    gap: 7px;\n    height: 40px;\n    padding: 0 13px 0 11px;\n    border-radius: 999px;\n    border: 1px solid var(--line);\n    background: var(--surface);\n    color: var(--ink-2);\n    font-size: 12.5px;\n    font-weight: 600;\n    line-height: 1;\n    white-space: nowrap;\n    cursor: pointer;\n    box-shadow: var(--shadow-sm);\n    transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;\n}\n\n.theme-toggle:hover {\n    border-color: var(--line-strong);\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.theme-toggle .icon {\n    width: 17px;\n    height: 17px;\n}\n\n.theme-toggle .icon-sun {\n    display: none;\n}\n\nhtml[data-theme=\"dark\"] .theme-toggle .icon-sun {\n    display: block;\n}\n\nhtml[data-theme=\"dark\"] .theme-toggle .icon-moon {\n    display: none;\n}\n\n.topbar .theme-toggle {\n    box-shadow: none;\n}\n\n/* ----------------------------------------------------------------------------\n * 4. \u9762\u677f\u9aa8\u67b6\n * -------------------------------------------------------------------------- */\n\n.app-frame {\n    display: flex;\n    flex-direction: column;\n    min-height: 100vh;\n}\n\n.topbar {\n    position: sticky;\n    top: 0;\n    z-index: 80;\n    border-bottom: 1px solid var(--line);\n    background: var(--topbar-bg);\n    -webkit-backdrop-filter: blur(18px);\n    backdrop-filter: blur(18px);\n}\n\n.topbar-inner {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 16px;\n    width: 100%;\n    max-width: 1320px;\n    min-height: 64px;\n    margin: 0 auto;\n    padding: 10px 28px;\n}\n\n.topbar-actions {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    flex: none;\n}\n\n.topbar-link {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    height: 40px;\n    padding: 0 11px;\n    border-radius: 10px;\n    color: var(--muted);\n    font-size: 12.5px;\n    font-weight: 600;\n    text-decoration: none;\n    white-space: nowrap;\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.topbar-link:hover {\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.topbar-link .icon {\n    width: 16px;\n    height: 16px;\n}\n\n.topbar-link .icon-external {\n    width: 13px;\n    height: 13px;\n    opacity: 0.6;\n}\n\n.topbar-sep {\n    width: 1px;\n    height: 20px;\n    margin: 0 4px;\n    flex: none;\n    background: var(--line);\n}\n\n.topbar-btn {\n    min-height: 40px;\n    padding: 0 11px;\n    border-color: transparent;\n    background: transparent;\n    color: var(--muted);\n    font-size: 12.5px;\n}\n\n.topbar-btn:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.topbar-btn .icon {\n    width: 16px;\n    height: 16px;\n}\n\n.frame-content {\n    flex: 1;\n    width: 100%;\n    max-width: 1320px;\n    margin: 0 auto;\n    padding: 26px 28px 32px;\n}\n\n#main-content {\n    scroll-margin-top: 84px;\n}\n\n.page-head {\n    padding: 2px 2px 20px;\n}\n\n.title-row {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 8px 12px;\n    margin-bottom: 10px;\n}\n\n.eyebrow {\n    margin: 0;\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 650;\n    letter-spacing: 0.16em;\n    line-height: 1.2;\n    text-transform: uppercase;\n}\n\n.title-row .status-pill {\n    min-height: 28px;\n    padding: 3px 10px;\n    font-size: 11.5px;\n}\n\n.page-head h1 {\n    margin: 0;\n    font-size: clamp(26px, 2.7vw, 34px);\n    font-weight: 750;\n    line-height: 1.16;\n    letter-spacing: -0.035em;\n    color: var(--ink);\n}\n\n.page-head p {\n    margin: 8px 0 0;\n    color: var(--muted);\n    font-size: 13.5px;\n    line-height: 1.6;\n}\n\n.status-pill {\n    display: inline-flex;\n    align-items: center;\n    gap: 7px;\n    min-height: 34px;\n    padding: 4px 12px;\n    border: 1px solid transparent;\n    border-radius: 999px;\n    font-size: 12px;\n    font-weight: 650;\n    line-height: 1.2;\n    white-space: nowrap;\n}\n\n.live-dot {\n    width: 6px;\n    height: 6px;\n    flex: none;\n    border-radius: 50%;\n    background: currentColor;\n}\n\n.status-pill .live-dot {\n    box-shadow: 0 0 0 3px var(--ok-soft);\n}\n\n.status-pill.is-ok {\n    background: var(--ok-soft);\n    color: var(--ok-text);\n}\n\n.status-pill.is-warn {\n    background: var(--warn-soft);\n    color: var(--warn-text);\n}\n\n.status-pill.is-warn .live-dot {\n    box-shadow: 0 0 0 3px var(--warn-soft);\n}\n\n.status-pill.is-accent {\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.status-pill.is-accent .live-dot {\n    box-shadow: 0 0 0 3px var(--accent-softer);\n    animation: softPulse 1.3s ease-in-out infinite;\n}\n\n/* ------------------------------ \u6982\u89c8\u56db\u5361 ------------------------------ */\n\n.stats-grid {\n    display: grid;\n    grid-template-columns: repeat(4, minmax(0, 1fr));\n    gap: 14px;\n    margin-bottom: 16px;\n}\n\n.stat {\n    position: relative;\n    min-width: 0;\n    padding: 17px 18px 16px;\n    border: 1px solid var(--line);\n    border-radius: 16px;\n    background: var(--surface);\n    box-shadow: var(--shadow-sm);\n    overflow: hidden;\n    transition: border-color 0.2s ease, transform 0.2s ease;\n}\n\n.stat:hover {\n    border-color: var(--line-strong);\n}\n\n.stat-top {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 10px;\n    margin-bottom: 11px;\n}\n\n.stat-label {\n    color: var(--muted);\n    font-size: 12px;\n    font-weight: 600;\n    letter-spacing: 0.02em;\n}\n\n.stat-icon {\n    display: grid;\n    place-items: center;\n    width: 32px;\n    height: 32px;\n    flex: none;\n    border: 1px solid var(--line);\n    border-radius: 9px;\n    background: var(--surface-2);\n    color: var(--muted);\n}\n\n.stat-icon .icon {\n    width: 16px;\n    height: 16px;\n}\n\n.stat.is-ok .stat-icon {\n    border-color: transparent;\n    background: var(--ok-soft);\n    color: var(--ok-text);\n}\n\n.stat.is-warn .stat-icon {\n    border-color: transparent;\n    background: var(--warn-soft);\n    color: var(--warn-text);\n}\n\n.stat.is-accent .stat-icon {\n    border-color: transparent;\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.stat-value {\n    display: flex;\n    align-items: baseline;\n    gap: 6px;\n    color: var(--ink);\n    font-size: 26px;\n    font-weight: 720;\n    line-height: 1.12;\n    letter-spacing: -0.03em;\n    font-variant-numeric: tabular-nums;\n}\n\n.stat-value.is-text {\n    font-size: 22px;\n    letter-spacing: -0.02em;\n}\n\n.stat-value .unit {\n    color: var(--faint);\n    font-size: 12px;\n    font-weight: 550;\n    letter-spacing: 0;\n}\n\n.stat-sub {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 5px 7px;\n    margin-top: 8px;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.stat-sub .mono {\n    font-family: var(--font-mono);\n    font-size: 11px;\n    color: var(--faint);\n}\n\n.dot-sep {\n    width: 3px;\n    height: 3px;\n    flex: none;\n    border-radius: 50%;\n    background: var(--faint);\n    opacity: 0.75;\n}\n\n.mini-state {\n    display: inline-flex;\n    align-items: center;\n    gap: 4px;\n    color: var(--ok-text);\n    font-weight: 600;\n}\n\n.mini-state::before {\n    content: \"\";\n    width: 5px;\n    height: 5px;\n    border-radius: 50%;\n    background: currentColor;\n}\n\n.mini-state.is-off {\n    color: var(--warn-text);\n}\n\n/* ----------------------------------------------------------------------------\n * 5. \u9762\u677f\n * -------------------------------------------------------------------------- */\n\n.panel {\n    display: flex;\n    flex-direction: column;\n    min-width: 0;\n    padding: 22px;\n    border: 1px solid var(--line);\n    border-radius: 18px;\n    background: var(--surface);\n    box-shadow: var(--shadow-sm);\n    scroll-margin-top: 24px;\n}\n\n.panel + .panel {\n    margin-top: 16px;\n}\n\n/* \u9996\u5c4f\u4e3b\u64cd\u4f5c\uff1a\u8ba2\u9605\u5206\u53d1 */\n.panel-hero {\n    position: relative;\n    margin-bottom: 16px;\n    padding: 24px;\n    overflow: hidden;\n}\n\n.panel-hero::before {\n    content: \"\";\n    position: absolute;\n    inset: 0 0 auto 0;\n    height: 3px;\n    background: linear-gradient(90deg, var(--accent), var(--accent-soft) 55%, transparent);\n    pointer-events: none;\n}\n\n.panel-hero::after {\n    content: \"\";\n    position: absolute;\n    right: -70px;\n    top: -110px;\n    width: 300px;\n    height: 300px;\n    border-radius: 50%;\n    background: radial-gradient(circle, var(--accent-softer), transparent 68%);\n    pointer-events: none;\n    z-index: 0;\n}\n\n.panel-hero > * {\n    position: relative;\n    z-index: 1;\n}\n\n.panel-head {\n    display: flex;\n    align-items: flex-start;\n    justify-content: space-between;\n    gap: 12px;\n    margin-bottom: 18px;\n}\n\n.panel-hero .panel-head {\n    margin-bottom: 16px;\n}\n\n.panel-title {\n    display: flex;\n    align-items: center;\n    gap: 11px;\n    min-width: 0;\n}\n\n.panel-icon {\n    display: grid;\n    place-items: center;\n    width: 38px;\n    height: 38px;\n    flex: none;\n    border: 1px solid var(--line);\n    border-radius: 11px;\n    background: var(--surface-2);\n    color: var(--ink-2);\n}\n\n.panel-icon .icon {\n    width: 19px;\n    height: 19px;\n}\n\n.panel-hero .panel-icon {\n    border-color: transparent;\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.panel-title h2 {\n    margin: 0;\n    color: var(--ink);\n    font-size: 16px;\n    font-weight: 680;\n    line-height: 1.3;\n    letter-spacing: -0.012em;\n}\n\n.panel-title p {\n    margin: 3px 0 0;\n    color: var(--muted);\n    font-size: 12px;\n    line-height: 1.45;\n}\n\n/* ------------------------------ \u8ba2\u9605\u5206\u53d1 ------------------------------ */\n\n.sub-layout {\n    display: flex;\n    align-items: flex-start;\n    gap: 24px;\n}\n\n.sub-main {\n    flex: 1;\n    min-width: 0;\n}\n\n.url-label {\n    display: block;\n    margin-bottom: 7px;\n    color: var(--muted);\n    font-size: 11.5px;\n    font-weight: 600;\n    line-height: 1.4;\n}\n\n.url-box {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    padding: 6px 6px 6px 14px;\n    border: 1px solid var(--line);\n    border-radius: 12px;\n    background: var(--surface-2);\n    transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;\n}\n\n.url-box:focus-within {\n    border-color: var(--accent);\n    background: var(--surface);\n    box-shadow: 0 0 0 3px var(--accent-soft);\n}\n\n.url-box input {\n    flex: 1;\n    min-width: 0;\n    height: 38px;\n    padding: 0;\n    border: 0;\n    background: transparent;\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 12.5px;\n    font-weight: 500;\n    outline: none;\n    text-overflow: ellipsis;\n}\n\n.url-box input::placeholder {\n    color: var(--faint);\n    font-family: var(--font);\n    font-size: 12.5px;\n}\n\n.url-box .btn {\n    min-height: 38px;\n    height: 38px;\n    padding: 0 14px;\n    flex: none;\n    border-color: transparent;\n    border-radius: 9px;\n}\n\n.sub-toolbar {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 10px 16px;\n    margin-top: 12px;\n}\n\n.sub-actions {\n    display: flex;\n    flex-wrap: wrap;\n    gap: 8px;\n    flex: none;\n}\n\n.sub-actions .btn {\n    flex: none;\n    min-height: 42px;\n    padding: 0 16px;\n}\n\n.sub-hint {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    flex: 1 1 260px;\n    min-width: 0;\n    margin: 0;\n    color: var(--faint);\n    font-size: 11.5px;\n    line-height: 1.55;\n}\n\n.sub-hint .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 1px;\n}\n\n.qr-col {\n    display: flex;\n    flex-direction: column;\n    align-items: center;\n    gap: 8px;\n    flex: none;\n}\n\n/* \u4e8c\u7ef4\u7801\uff1a\u5bb9\u5668 .sub-qr\uff08\u767d\u5e95\u753b\u5e03 .sub-qr-box \u5185\u7531 WarpQR \u6ce8\u5165 SVG\uff09 */\n.qr-frame {\n    display: grid;\n    place-items: center;\n    padding: 9px;\n    border: 1px solid rgba(0, 0, 0, 0.06);\n    border-radius: 14px;\n    background: #ffffff;\n    box-shadow: var(--shadow-sm);\n}\n\n.sub-qr {\n    width: 144px;\n    height: 144px;\n}\n\n.sub-qr[hidden] {\n    display: none !important;\n}\n\n.sub-qr-box {\n    width: 100%;\n    height: 100%;\n    line-height: 0;\n}\n\n.sub-qr-box svg {\n    display: block;\n    width: 100%;\n    height: 100%;\n}\n\n.qr-placeholder {\n    display: none;\n    flex-direction: column;\n    align-items: center;\n    gap: 6px;\n    color: var(--faint);\n    font-size: 11px;\n    line-height: 1.4;\n}\n\n.qr-placeholder .icon {\n    width: 26px;\n    height: 26px;\n}\n\n.qr-frame.is-empty {\n    border: 1px dashed var(--line-strong);\n    background: var(--surface-2);\n    box-shadow: none;\n}\n\n.qr-frame.is-empty .qr-placeholder {\n    display: flex;\n}\n\n.qr-frame.is-empty .sub-qr-box {\n    display: none;\n}\n\n.qr-caption {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.4;\n    white-space: nowrap;\n}\n\n.qr-caption .icon {\n    width: 13px;\n    height: 13px;\n}\n\n.danger-zone {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 16px;\n    margin-top: 16px;\n    padding-top: 14px;\n    border-top: 1px dashed var(--line-strong);\n}\n\n.danger-copy {\n    min-width: 0;\n}\n\n.danger-copy strong {\n    display: block;\n    margin-bottom: 2px;\n    color: var(--ink-2);\n    font-size: 12.5px;\n    font-weight: 650;\n    line-height: 1.45;\n}\n\n.danger-copy span {\n    display: block;\n    color: var(--faint);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n/* \u4e09\u4e2a\u5173\u952e\u64cd\u4f5c\u6309\u94ae\uff08\u91cd\u7f6e\u94fe\u63a5 / \u91cd\u65b0\u521d\u59cb\u5316 / \u6dfb\u52a0\u4ee3\u7406\uff09\u7edf\u4e00\u89c4\u683c\uff1a\n   42px \u9ad8\u3001\u6700\u5c0f\u5bbd 120px\u3001\u5de6\u53f3 padding 12px \u2014\u2014 \u4e0e .sub-actions .btn \u7684\u4e3b\u64cd\u4f5c\u7b49\u9ad8 */\n.danger-zone .btn {\n    flex: none;\n    min-height: 42px;\n    min-width: 120px;\n    padding: 0 12px;\n}\n\n/* ------------------------------ WARP \u51ed\u8bc1 ------------------------------ */\n\n.cred-list {\n    display: grid;\n    grid-template-columns: repeat(2, minmax(0, 1fr));\n    gap: 12px;\n}\n\n.cred {\n    min-width: 0;\n    padding: 15px;\n    border: 1px solid var(--line);\n    border-radius: 14px;\n    background: var(--surface-2);\n}\n\n.cred-head {\n    display: flex;\n    align-items: center;\n    gap: 10px;\n    margin-bottom: 12px;\n}\n\n.cred-badge {\n    display: grid;\n    place-items: center;\n    width: 36px;\n    height: 36px;\n    flex: none;\n    border-radius: 10px;\n    background: var(--ink);\n    color: var(--surface);\n    font-family: var(--font-mono);\n    font-size: 11px;\n    font-weight: 700;\n    letter-spacing: 0.02em;\n    line-height: 1;\n}\n\n.cred-badge.is-masque {\n    border: 1px solid transparent;\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.cred.is-empty .cred-badge {\n    opacity: 0.5;\n}\n\n.cred-name-wrap {\n    flex: 1;\n    min-width: 0;\n}\n\n.cred-name {\n    margin: 0;\n    color: var(--ink);\n    font-size: 14px;\n    font-weight: 680;\n    line-height: 1.3;\n    letter-spacing: -0.005em;\n}\n\n.cred-sub {\n    margin: 2px 0 0;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.45;\n}\n\n.cred-empty {\n    display: none;\n    margin: 0;\n    color: var(--faint);\n    font-size: 12.5px;\n    line-height: 1.55;\n}\n\n.cred.is-empty .cred-empty {\n    display: block;\n}\n\n.cred.is-empty .cred-head {\n    margin-bottom: 8px;\n}\n\n.cred.is-empty .cred-meta,\n.cred.is-empty .key-group {\n    display: none;\n}\n\n.cred-meta {\n    display: grid;\n    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);\n    gap: 10px 14px;\n    padding: 10px 0 11px;\n    margin-bottom: 11px;\n    border-top: 1px solid var(--line);\n    border-bottom: 1px dashed var(--line);\n}\n\n.meta-item {\n    min-width: 0;\n}\n\n.meta-label {\n    display: block;\n    margin-bottom: 2px;\n    color: var(--faint);\n    font-size: 11px;\n    line-height: 1.4;\n}\n\n.meta-value {\n    display: block;\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 11.5px;\n    font-weight: 500;\n    line-height: 1.5;\n    word-break: break-all;\n}\n\n.meta-value.is-muted {\n    color: var(--faint);\n    font-family: var(--font);\n    font-size: 12px;\n}\n\n.key-group + .key-group {\n    margin-top: 9px;\n}\n\n.key-label-row {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 8px;\n    margin-bottom: 5px;\n}\n\n.key-label {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    color: var(--muted);\n    font-size: 11.5px;\n    font-weight: 600;\n    line-height: 1.4;\n}\n\n.key-label .icon {\n    width: 13px;\n    height: 13px;\n}\n\n/* \u82f1\u6587\u526f\u6807\uff1a\u4e0e\u4e2d\u6587\u6807\u7b7e\u540c\u884c\u3001\u89c6\u89c9\u66f4\u5f31\u5316\uff08Public Key / Private Key\uff09 */\n.key-label-en {\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 500;\n    letter-spacing: 0.02em;\n    line-height: 1;\n    white-space: nowrap;\n}\n\n.key-actions {\n    display: flex;\n    align-items: center;\n    gap: 4px;\n}\n\n.mini-btn {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    gap: 4px;\n    height: 27px;\n    padding: 0 8px;\n    border: 1px solid var(--line);\n    border-radius: 7px;\n    background: var(--surface);\n    color: var(--muted);\n    font-size: 11.5px;\n    font-weight: 600;\n    line-height: 1;\n    white-space: nowrap;\n    cursor: pointer;\n    transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease,\n        opacity 0.15s ease;\n}\n\n.mini-btn .icon {\n    width: 13px;\n    height: 13px;\n}\n\n.mini-btn:hover:not(:disabled) {\n    border-color: var(--line-strong);\n    background: var(--surface);\n    color: var(--ink);\n}\n\n.mini-btn:disabled {\n    opacity: 0.45;\n    cursor: not-allowed;\n}\n\n.mini-btn.is-copied {\n    border-color: transparent;\n    background: var(--ok-soft);\n    color: var(--ok-text);\n}\n\n.key-value {\n    display: block;\n    /* \u5bc6\u94a5\u59cb\u7ec8\u5355\u884c\u5c55\u793a\uff1a\u8d85\u957f\u65f6\u7528\u7701\u7565\u53f7\u6536\u5c3e\uff0c\u4e0d\u6298\u884c\u4e5f\u4e0d\u4ea7\u751f\u6a2a\u5411\u6eda\u52a8\u6761 */\n    max-width: 100%;\n    min-width: 0;\n    padding: 9px 10px;\n    border: 1px solid var(--line);\n    border-radius: 9px;\n    background: var(--surface);\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 11.5px;\n    font-weight: 500;\n    line-height: 1.55;\n    white-space: nowrap;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;\n}\n\n.key-value.is-empty {\n    padding: 4px 0;\n    border-color: transparent;\n    background: transparent;\n    color: var(--faint);\n    font-family: var(--font);\n    font-size: 12.5px;\n}\n\n.cred-actions {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 16px;\n    margin-top: 14px;\n    padding-top: 14px;\n    border-top: 1px solid var(--line);\n}\n\n.cred-action-note {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    max-width: 64ch;\n    margin: 0;\n    color: var(--faint);\n    font-size: 12px;\n    line-height: 1.55;\n}\n\n.cred-action-note .icon {\n    width: 15px;\n    height: 15px;\n    margin-top: 2px;\n}\n\n/* \u4e0e .danger-zone .btn / .chain-head-actions .btn \u540c\u4e00\u5957\u5173\u952e\u64cd\u4f5c\u6309\u94ae\u89c4\u683c */\n.cred-actions .btn {\n    flex: none;\n    min-height: 42px;\n    min-width: 120px;\n    padding: 0 12px;\n}\n\n/* \u521d\u59cb\u5316\u8fd0\u884c\u4e2d\uff1a\u56fe\u6807\u6362\u6210 spinner\uff08SVG \u5143\u7d20\u6ca1\u6709 hidden IDL \u5c5e\u6027\uff0c\u9760 aria-busy \u8d70\u6837\u5f0f\u9690\u85cf\uff09\uff0c\n   \u6587\u6848\u300c\u521d\u59cb\u5316\u4e2d\u2026\u300d+ spinner \u4ecd\u843d\u5728 120px \u6700\u5c0f\u5bbd\u5185\uff0c\u6309\u94ae\u5bbd\u5ea6\u4e0d\u6296\u52a8 */\n.cred-actions .btn[aria-busy=\"true\"] #btn-init-icon {\n    display: none;\n}\n\n/* ------------------------------ \u8fd0\u884c\u65e5\u5fd7 ------------------------------ */\n\n.panel-logs .panel-head {\n    margin-bottom: 14px;\n}\n\n.log-actions {\n    display: flex;\n    align-items: center;\n    gap: 5px;\n    flex: none;\n}\n\n.log-actions .btn {\n    min-height: 34px;\n    padding: 0 9px;\n    border-color: transparent;\n    background: transparent;\n    color: var(--muted);\n    font-size: 12px;\n    border-radius: 9px;\n}\n\n.log-actions .btn:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.log-actions .btn .icon {\n    width: 15px;\n    height: 15px;\n}\n\n.log-terminal {\n    display: flex;\n    flex-direction: column;\n    flex: none;\n    width: 100%;\n    min-height: 236px;\n    max-height: 320px;\n    border: 1px solid var(--terminal-line);\n    border-radius: 13px;\n    background: var(--terminal-bg);\n    overflow: hidden;\n}\n\n.log-terminal-bar {\n    display: flex;\n    align-items: center;\n    gap: 7px;\n    flex: none;\n    padding: 9px 13px;\n    border-bottom: 1px solid var(--terminal-line);\n    color: var(--terminal-muted);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 650;\n    letter-spacing: 0.12em;\n    line-height: 1.3;\n    text-transform: uppercase;\n}\n\n.log-terminal-bar .live-dot {\n    color: var(--ok);\n    box-shadow: 0 0 0 3px rgba(79, 209, 184, 0.14);\n}\n\n.log-count {\n    margin-left: auto;\n    letter-spacing: 0.04em;\n    text-transform: none;\n}\n\n.log-list {\n    flex: 1;\n    min-height: 0;\n    padding: 10px 12px 12px;\n    overflow-y: auto;\n    scrollbar-width: thin;\n    scrollbar-color: rgba(255, 255, 255, 0.18) transparent;\n}\n\n.log-list::-webkit-scrollbar {\n    width: 7px;\n}\n\n.log-list::-webkit-scrollbar-thumb {\n    border-radius: 99px;\n    background: rgba(255, 255, 255, 0.16);\n}\n\n.log-row {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    padding: 2px 0;\n    color: var(--terminal-ink);\n    font-family: var(--font-mono);\n    font-size: 11.5px;\n    line-height: 1.62;\n}\n\n.log-time {\n    flex: none;\n    color: var(--terminal-muted);\n    font-variant-numeric: tabular-nums;\n}\n\n.log-tag {\n    flex: none;\n    margin-top: 2px;\n    padding: 1px 5px;\n    border-radius: 4px;\n    font-size: 10px;\n    font-weight: 700;\n    letter-spacing: 0.04em;\n    line-height: 1.4;\n}\n\n.log-tag.is-ok {\n    color: #7ee3d0;\n    background: rgba(79, 209, 184, 0.13);\n}\n\n.log-tag.is-info {\n    color: #a3beff;\n    background: rgba(134, 171, 255, 0.13);\n}\n\n.log-tag.is-err {\n    color: #ffa39c;\n    background: rgba(255, 123, 114, 0.15);\n}\n\n.log-msg {\n    min-width: 0;\n    word-break: break-word;\n    overflow-wrap: anywhere;\n}\n\n.log-row.is-err .log-msg {\n    color: #ffb4ae;\n}\n\n/* \u65e5\u5fd7\u4e3a\u7a7a\u65f6\uff08\u9996\u6b21\u52a0\u8f7d\u524d / \u6e05\u7a7a\u540e\u65e0\u6761\u76ee\uff09\u7ed9\u51fa\u53cb\u597d\u5360\u4f4d */\n.log-list:empty::before {\n    content: \"\u6682\u65e0\u8fd0\u884c\u65e5\u5fd7\";\n    display: block;\n    padding: 28px 8px;\n    color: var(--terminal-muted);\n    font-family: var(--font);\n    font-size: 12px;\n    text-align: center;\n}\n\n/* ----------------------------------------------------------------------------\n * 6. \u9875\u811a\n * -------------------------------------------------------------------------- */\n\n.page-foot {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    flex-wrap: wrap;\n    gap: 10px 16px;\n    padding: 20px 4px 2px;\n    color: var(--faint);\n    font-size: 12px;\n    line-height: 1.5;\n}\n\n/* \u884c\u76d2\u7edf\u4e00\u9489\u5728 22px\uff1a\u4e0e .foot-links \u91cc\u7684 .foot-tg\uff0822\u00d722 \u70b9\u51fb\u9762\uff09\u540c\u9ad8\uff0c\n   \u5de6\u4fa7\u54c1\u724c\u4fe1\u606f\u4e0e\u53f3\u4fa7\u56fe\u6807\u7c07\u7684\u76d2\u9ad8\u3001\u4e2d\u5fc3\u7ebf\u624d\u5bf9\u5f97\u4e0a\u3002 */\n.foot-brand {\n    display: inline-flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 6px 10px;\n    min-height: 22px;\n}\n\n.foot-links {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 10px 14px;\n    min-height: 22px;\n}\n\n/* \u9875\u811a\u53f3\u4fa7\u4e24\u9879\uff1aTG \u6280\u672f\u4ea4\u6d41\u7fa4\u56fe\u6807\uff08\u5de6\uff09 + \u7248\u672c\u53f7\u6309\u94ae\uff08\u53f3\uff0c\u70b9\u51fb\u6253\u5f00\u7248\u672c\u4e0e\u66f4\u65b0\u5f39\u7a97\uff09\u3002\n   \u90fd\u6309\u94fe\u63a5\u8bed\u4e49\u5199\u6837\u5f0f\uff1a\u9ed8\u8ba4\u6cbf\u7528\u9875\u811a\u7684\u5f31\u5316\u8272\u3001\u65e0\u4e0b\u5212\u7ebf\uff1bhover / \u952e\u76d8\u805a\u7126\u65f6\u7ed9\u51fa\n   \u6b63\u6587\u8272\u53cd\u9988\uff08\u805a\u7126\u5916\u8f6e\u5ed3\u7531\u5168\u5c40 :focus-visible \u89c4\u5219\u7edf\u4e00\u63d0\u4f9b\uff09\u3002\n   TG \u56fe\u6807\u53ea\u6709\u56fe\u5f62\u6ca1\u6709\u6587\u5b57\uff0c\u6240\u4ee5\u989d\u5916\u7ed9\u4e00\u5c42\u6de1\u80cc\u666f\u7684\u7d27\u51d1\u70b9\u51fb\u9762\uff0c\u4e0e\u7248\u672c\u53f7\u540c\u9ad8\u4e0d\u7a81\u5140\u3002 */\n.foot-tg,\n.foot-version {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    min-height: 22px;\n    color: var(--muted);\n    text-decoration: none;\n    transition: color 0.15s ease, background 0.15s ease;\n}\n\n.foot-tg {\n    width: 22px;\n    height: 22px;\n    flex: none;\n    justify-content: center;\n    border-radius: 6px;\n}\n\n.foot-tg:hover,\n.foot-tg:focus-visible {\n    color: var(--ink);\n    background: var(--surface-2);\n}\n\n/* TG \u5b98\u65b9 mark \u662f\u94fa\u6ee1 24\u00d724 viewBox \u7684\u5b9e\u5fc3\u5706\uff1a13px \u6e32\u67d3\u51fa\u6765 ink \u5c31\u662f 13px\u3002\n   \u5b9e\u5fc3\u56fe\u5f62\u89c6\u89c9\u91cd\u91cf\u5927\u4e8e\u540c\u5c3a\u5bf8\u7ebf\u6846\uff0c\u6545\u53d6 13px\uff08\u6bd4\u7ebf\u6846\u56fe\u6807\u7565\u5c0f\uff09\uff0c22px \u70b9\u51fb\u9762\u4e0d\u53d8\u3002 */\n.foot-tg .icon {\n    width: 13px;\n    height: 13px;\n}\n\n/* \u9875\u811a\u7248\u672c\u53f7\u7531 <a> \u6539\u4e3a <button>\uff1a\u53bb\u6389\u6309\u94ae\u9ed8\u8ba4\u8fb9\u6846/\u5e95\u8272/\u5185\u8fb9\u8ddd\uff0c\u4fdd\u6301\u539f\u6709\u94fe\u63a5\u5916\u89c2 */\n.foot-version {\n    position: relative;\n    font-weight: 600;\n    border: 0;\n    background: transparent;\n    padding: 0;\n    border-radius: 4px;\n    font-size: inherit;\n    line-height: inherit;\n    cursor: pointer;\n}\n\n/* \u6709\u65b0\u7248\u672c\u65f6\u7684\u53f3\u4e0a\u89d2\u5c0f\u5706\u70b9\uff1a2px \u63cf\u8fb9\u73af\u900f\u51fa\u9875\u811a\u5e95\u8272\uff0c\u4ec5\u68c0\u67e5\u5230 outdated \u65f6\u663e\u793a */\n.foot-version-dot {\n    position: absolute;\n    top: -1px;\n    right: -5px;\n    width: 6px;\n    height: 6px;\n    border-radius: 50%;\n    background: var(--warn);\n    box-shadow: 0 0 0 2px var(--bg);\n    pointer-events: none;\n}\n\n.foot-version:hover,\n.foot-version:focus-visible {\n    color: var(--ink);\n    text-decoration: underline;\n    text-underline-offset: 3px;\n}\n\n/* \u7248\u672c\u53f7\u6807\u7b7e\u662f\u7ebf\u6846\u56fe\u6807\uff0cink \u53ea\u5360 viewBox \u7ea6 8 \u6210\uff08\u542b\u63cf\u8fb9\uff09\uff0c\n   15px \u65f6\u53ef\u89c1\u9ad8\u5ea6\u7ea6 12.2px\uff0c\u4e0e TG \u5706\u5fbd\u6807\u9f50\u5e73\u3002 */\n.foot-version .icon {\n    width: 15px;\n    height: 15px;\n}\n\n/* \u7248\u672c\u53f7\u6587\u672c\uff1a\u7b49\u5bbd\u5b57\u4f53 + \u7b49\u5bbd\u6570\u5b57\uff0c\u907f\u514d /version \u56de\u586b\u524d\u540e\u6570\u5b57\u5bbd\u5ea6\u6296\u52a8 */\n.foot-version-text {\n    font-family: var(--font-mono);\n    font-variant-numeric: tabular-nums;\n    letter-spacing: 0.01em;\n    white-space: nowrap;\n}\n\n/* ----------------------------------------------------------------------------\n * 7. \u5f39\u7a97\n * -------------------------------------------------------------------------- */\n\n.modal-backdrop {\n    position: fixed;\n    inset: 0;\n    z-index: 200;\n    display: flex;\n    align-items: center;\n    justify-content: center;\n    padding: 20px;\n    background: rgba(6, 9, 13, 0.58);\n    -webkit-backdrop-filter: blur(6px);\n    backdrop-filter: blur(6px);\n    opacity: 0;\n    transition: opacity 0.18s ease;\n}\n\n.modal-backdrop.is-open {\n    opacity: 1;\n}\n\n.modal {\n    position: relative;\n    width: min(460px, 100%);\n    max-height: calc(100vh - 32px);\n    max-height: calc(100dvh - 32px);\n    padding: 24px;\n    border: 1px solid var(--line);\n    border-radius: 20px;\n    background: var(--surface);\n    box-shadow: var(--shadow-modal);\n    overflow-y: auto;\n    opacity: 0;\n    transform: translateY(12px) scale(0.98);\n    transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1), opacity 0.18s ease;\n}\n\n.modal-backdrop.is-open .modal {\n    opacity: 1;\n    transform: none;\n}\n\n/* \u5f39\u7a97\u5bb9\u5668\u672c\u8eab\u53ea\u627f\u63a5\u521d\u59cb\u7126\u70b9\uff0c\u4e0d\u9700\u8981\u53ef\u89c1\u63cf\u8fb9 */\n.modal:focus,\n.modal:focus-visible {\n    outline: none;\n}\n\n.modal-close {\n    position: absolute;\n    top: 14px;\n    right: 14px;\n    z-index: 2;\n    display: grid;\n    place-items: center;\n    width: 36px;\n    height: 36px;\n    padding: 0;\n    border: 0;\n    border-radius: 10px;\n    background: transparent;\n    color: var(--muted);\n    cursor: pointer;\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.modal-close:hover:not(:disabled) {\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.modal-close:disabled {\n    opacity: 0.4;\n    cursor: default;\n}\n\n.modal-close .icon {\n    width: 18px;\n    height: 18px;\n}\n\n.modal-head {\n    display: flex;\n    align-items: flex-start;\n    gap: 12px;\n    margin-bottom: 12px;\n    padding-right: 30px;\n}\n\n.modal-icon {\n    display: grid;\n    place-items: center;\n    width: 42px;\n    height: 42px;\n    flex: none;\n    border-radius: 12px;\n    background: var(--warn-soft);\n    color: var(--warn-text);\n}\n\n.modal-icon .icon {\n    width: 21px;\n    height: 21px;\n}\n\n.modal-icon.is-accent {\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.modal-icon.is-danger {\n    background: var(--danger-soft);\n    color: var(--danger-text);\n}\n\n.modal-icon.is-neutral {\n    border: 1px solid var(--line);\n    background: var(--surface-2);\n    color: var(--ink-2);\n}\n\n.modal-head-text {\n    flex: 1;\n    min-width: 0;\n    padding-top: 1px;\n}\n\n.modal-kicker {\n    display: block;\n    margin-bottom: 5px;\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 650;\n    letter-spacing: 0.14em;\n    line-height: 1.3;\n    text-transform: uppercase;\n}\n\n.modal-title {\n    margin: 0;\n    color: var(--ink);\n    font-size: 18px;\n    font-weight: 720;\n    line-height: 1.4;\n    letter-spacing: -0.02em;\n}\n\n.modal-desc {\n    margin: 0 0 14px;\n    color: var(--muted);\n    font-size: 13.5px;\n    line-height: 1.7;\n}\n\n.impact-box {\n    padding: 12px 14px;\n    margin-bottom: 18px;\n    border: 1px solid var(--line);\n    border-radius: 12px;\n    background: var(--surface-2);\n}\n\n.impact-title {\n    margin: 0 0 8px;\n    color: var(--ink-2);\n    font-size: 11.5px;\n    font-weight: 650;\n    line-height: 1.4;\n    letter-spacing: 0.02em;\n}\n\n.impact-list {\n    display: flex;\n    flex-direction: column;\n    gap: 7px;\n    margin: 0;\n    padding: 0;\n    list-style: none;\n}\n\n.impact-list li {\n    display: flex;\n    align-items: flex-start;\n    gap: 8px;\n    color: var(--muted);\n    font-size: 12.5px;\n    line-height: 1.55;\n}\n\n.impact-list .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 2px;\n    color: var(--faint);\n}\n\n.impact-list li.is-danger .icon {\n    color: var(--danger-text);\n}\n\n.impact-list li.is-accent .icon {\n    color: var(--accent);\n}\n\n/* ------------------------------ \u6761\u6b3e\u540c\u610f\u533a ------------------------------ */\n/* \u53ea\u5728\u9700\u8981\u7528\u6237\u540c\u610f Cloudflare WARP \u6761\u6b3e\u7684\u786e\u8ba4\u5f39\u7a97\u91cc\u51fa\u73b0\uff08\u521d\u59cb\u5316\u6ce8\u518c\uff09\uff0c\n   \u5176\u5b83\u786e\u8ba4\u5f39\u7a97\u7531 JS \u628a #modal-consent \u7f6e\u4e3a hidden\uff0c\u6837\u5f0f\u4e0a\u4e0d\u518d\u5360\u4f4d */\n\n.consent-box {\n    padding: 12px 14px;\n    margin-bottom: 18px;\n    border: 1px solid var(--line);\n    border-radius: 12px;\n    background: var(--accent-softer);\n}\n\n/* hidden \u5c5e\u6027\u4f18\u5148\u4e8e\u5757\u7ea7\u5e03\u5c40\uff1a\u907f\u514d\u4efb\u4f55 display \u58f0\u660e\u628a\u5b83\u9876\u51fa\u6765 */\n.consent-box[hidden] {\n    display: none;\n}\n\n.consent-title {\n    margin: 0 0 8px;\n    color: var(--ink-2);\n    font-size: 11.5px;\n    font-weight: 650;\n    line-height: 1.4;\n    letter-spacing: 0.02em;\n}\n\n.consent-points {\n    display: flex;\n    flex-direction: column;\n    gap: 6px;\n    margin: 0 0 11px;\n    padding: 0;\n    list-style: none;\n    color: var(--muted);\n    font-size: 12.5px;\n    line-height: 1.55;\n}\n\n.consent-points li {\n    position: relative;\n    padding-left: 12px;\n    overflow-wrap: anywhere;\n}\n\n/* \u5c0f\u5706\u70b9\u7528\u4f2a\u5143\u7d20\u753b\uff0c\u907f\u514d\u4f9d\u8d56\u7b26\u53f7\u5b57\u5f62\u5728\u7a84\u5c4f\u4e0b\u6362\u884c\u9519\u4f4d */\n.consent-points li::before {\n    content: \"\";\n    position: absolute;\n    top: 8px;\n    left: 1px;\n    width: 4px;\n    height: 4px;\n    border-radius: 50%;\n    background: var(--faint);\n}\n\n.consent-links {\n    display: flex;\n    flex-wrap: wrap;\n    gap: 8px 14px;\n    margin: 0 0 12px;\n}\n\n.consent-link {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    min-height: 26px;\n    padding: 3px 10px;\n    border: 1px solid var(--line-strong);\n    border-radius: 9px;\n    background: var(--surface);\n    color: var(--accent);\n    font-size: 12px;\n    line-height: 1.4;\n    text-decoration: none;\n    transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;\n}\n\n.consent-link .icon {\n    flex: none;\n    width: 13px;\n    height: 13px;\n}\n\n.consent-link:hover,\n.consent-link:focus-visible {\n    border-color: var(--accent);\n    background: var(--accent-soft);\n    color: var(--accent);\n    text-decoration: none;\n}\n\n.consent-link:focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.consent-check {\n    display: flex;\n    align-items: flex-start;\n    gap: 9px;\n    padding: 9px 11px;\n    border: 1px solid var(--line);\n    border-radius: 10px;\n    background: var(--surface-2);\n    color: var(--ink-2);\n    font-size: 12.5px;\n    line-height: 1.55;\n    cursor: pointer;\n    transition: border-color 0.15s ease, background 0.15s ease;\n}\n\n.consent-check:hover {\n    border-color: var(--line-strong);\n    background: var(--surface);\n}\n\n.consent-checkbox {\n    flex: none;\n    width: 16px;\n    height: 16px;\n    margin: 2px 0 0;\n    accent-color: var(--accent);\n    cursor: pointer;\n}\n\n.consent-checkbox:hover {\n    accent-color: var(--accent-strong);\n}\n\n.consent-checkbox:focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.consent-checkbox:disabled {\n    cursor: default;\n    opacity: 0.5;\n}\n\n/* \u5df2\u52fe\u9009\uff1a\u6574\u884c\u9ad8\u4eae\uff0c\u660e\u786e\u8868\u8fbe\u300c\u540c\u610f\u5df2\u751f\u6548\u300d\uff08:has \u4e0d\u652f\u6301\u65f6\u4ec5\u5c11\u4e00\u5c42\u9ad8\u4eae\uff0c\u4e0d\u5f71\u54cd\u529f\u80fd\uff09 */\n.consent-check:has(.consent-checkbox:checked) {\n    border-color: var(--accent);\n    background: var(--accent-soft);\n}\n\n.consent-check-text {\n    min-width: 0;\n    overflow-wrap: anywhere;\n}\n\n/* \u672a\u52fe\u9009\u540c\u610f\u65f6\u7684\u786e\u8ba4\u6309\u94ae\u662f\u300c\u5f85\u540c\u610f\u300d\u800c\u975e\u300c\u6267\u884c\u4e2d\u300d\uff0c\u4e0d\u6cbf\u7528 .btn:disabled \u7684\u8fdb\u884c\u4e2d\u5149\u6807 */\n.modal.is-consent-gated .modal-actions .btn-primary:disabled {\n    cursor: not-allowed;\n}\n\n.modal-actions {\n    display: flex;\n    align-items: center;\n    justify-content: flex-end;\n    gap: 10px;\n}\n\n.modal-actions .btn {\n    flex: 1;\n    min-height: 44px;\n    padding: 0 16px;\n    border-radius: 11px;\n    font-size: 13.5px;\n}\n\n/* ------------------------------ \u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97 ------------------------------ */\n/* \u53ea\u5728\u6267\u884c\u671f\u95f4\u51fa\u73b0\uff1b\u8fd0\u884c\u4e2d\u4e0d\u53ef\u5173\u95ed\uff08\u65e0 X\u3001Esc / \u906e\u7f69\u65e0\u6548\uff09 */\n\n.modal-backdrop--wf {\n    z-index: 230;\n    background: rgba(6, 9, 13, 0.64);\n}\n\n.modal.modal-wf {\n    display: flex;\n    flex-direction: column;\n    width: min(600px, 100%);\n    max-height: calc(100vh - 32px);\n    max-height: calc(100dvh - 32px);\n    padding: 0;\n    overflow: hidden;\n}\n\n.wf-modal-head {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 12px;\n    flex: none;\n    padding: 22px 24px 0;\n}\n\n.wf-modal-head .panel-title {\n    gap: 12px;\n}\n\n.wf-modal-head .panel-icon {\n    width: 40px;\n    height: 40px;\n    border-color: transparent;\n    border-radius: 12px;\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n.wf-modal-head .modal-kicker {\n    margin-bottom: 3px;\n}\n\n.wf-modal-head .modal-title {\n    margin: 0;\n    font-size: 18px;\n    font-weight: 720;\n    line-height: 1.35;\n    letter-spacing: -0.02em;\n}\n\n.wf-modal-tools {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    flex: none;\n}\n\n.modal-close--inline {\n    position: static;\n    width: 34px;\n    height: 34px;\n}\n\n.wf-modal-body {\n    flex: 1 1 auto;\n    min-height: 0;\n    padding: 14px 24px 16px;\n    overflow-y: auto;\n}\n\n.wf-modal-desc {\n    margin: 0 0 16px;\n    color: var(--muted);\n    font-size: 12.5px;\n    line-height: 1.65;\n}\n\n.wf-summary {\n    padding: 14px 16px;\n    margin-bottom: 16px;\n    border: 1px solid var(--line);\n    border-radius: 13px;\n    background: var(--surface-2);\n}\n\n.wf-summary-top {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 12px;\n    margin-bottom: 10px;\n}\n\n.wf-summary-title {\n    color: var(--ink);\n    font-size: 13px;\n    font-weight: 650;\n    line-height: 1.4;\n}\n\n.wf-percent {\n    color: var(--ink);\n    font-family: var(--font-mono);\n    font-size: 14px;\n    font-weight: 700;\n    line-height: 1;\n    letter-spacing: -0.02em;\n    font-variant-numeric: tabular-nums;\n}\n\n.progress-track {\n    position: relative;\n    height: 8px;\n    border-radius: 999px;\n    background: var(--surface-3);\n    overflow: hidden;\n}\n\n.progress-fill {\n    position: relative;\n    width: 0%;\n    height: 100%;\n    border-radius: inherit;\n    background: linear-gradient(90deg, var(--accent), var(--accent-strong));\n    overflow: hidden;\n    transition: width 0.45s cubic-bezier(0.22, 0.61, 0.36, 1);\n}\n\n.progress-fill::after {\n    content: \"\";\n    position: absolute;\n    inset: 0;\n    background-image: linear-gradient(\n        120deg,\n        rgba(255, 255, 255, 0.3) 25%,\n        transparent 25%,\n        transparent 50%,\n        rgba(255, 255, 255, 0.3) 50%,\n        rgba(255, 255, 255, 0.3) 75%,\n        transparent 75%\n    );\n    background-size: 16px 16px;\n    opacity: 0;\n    transition: opacity 0.2s ease;\n    animation: stripes 0.9s linear infinite;\n}\n\n.is-running .progress-fill::after {\n    opacity: 1;\n}\n\n.wf-summary-meta {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 10px;\n    margin-top: 8px;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.4;\n    font-variant-numeric: tabular-nums;\n}\n\n.wf-meta-right {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n}\n\n.wf-meta-right .icon {\n    width: 13px;\n    height: 13px;\n}\n\n.wf-steps {\n    display: flex;\n    flex-direction: column;\n    margin: 0;\n    padding: 0;\n    list-style: none;\n}\n\n.wf-step {\n    display: grid;\n    grid-template-columns: 32px minmax(0, 1fr);\n    gap: 12px;\n    padding-bottom: 15px;\n    transition: opacity 0.25s ease;\n}\n\n.wf-step:last-child {\n    padding-bottom: 0;\n}\n\n.wf-rail {\n    display: flex;\n    flex-direction: column;\n    align-items: center;\n}\n\n.wf-node {\n    position: relative;\n    z-index: 1;\n    display: grid;\n    place-items: center;\n    width: 30px;\n    height: 30px;\n    flex: none;\n    border: 1px solid var(--line-strong);\n    border-radius: 50%;\n    background: var(--surface);\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 11px;\n    font-weight: 650;\n    line-height: 1;\n    transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease,\n        box-shadow 0.2s ease;\n}\n\n.wf-node .icon {\n    width: 15px;\n    height: 15px;\n}\n\n.wf-node .node-check,\n.wf-node .node-spin {\n    display: none;\n}\n\n.wf-line {\n    flex: 1;\n    width: 1.5px;\n    min-height: 16px;\n    margin: 4px 0 -4px;\n    border-radius: 2px;\n    background: var(--line);\n    transition: background 0.25s ease, opacity 0.25s ease;\n}\n\n.wf-step:last-child .wf-line {\n    display: none;\n}\n\n.wf-body {\n    min-width: 0;\n    padding-top: 3px;\n}\n\n.wf-row {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 2px 8px;\n}\n\n.wf-index {\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 600;\n    line-height: 1.4;\n    letter-spacing: 0.04em;\n}\n\n.wf-title {\n    margin: 0;\n    color: var(--ink);\n    font-size: 13.5px;\n    font-weight: 650;\n    line-height: 1.45;\n}\n\n.wf-state {\n    margin-left: auto;\n    color: var(--faint);\n    font-size: 11.5px;\n    font-weight: 600;\n    line-height: 1.4;\n    white-space: nowrap;\n}\n\n.wf-desc {\n    margin: 3px 0 0;\n    color: var(--muted);\n    font-size: 12.5px;\n    line-height: 1.55;\n}\n\n.wf-metric {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    min-height: 18px;\n    margin-top: 5px;\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 11.5px;\n    font-weight: 500;\n    line-height: 1.5;\n    font-feature-settings: \"tnum\";\n    overflow-wrap: anywhere;\n}\n\n.wf-step.is-pending {\n    opacity: 0.64;\n}\n\n.wf-step.is-done .wf-node {\n    border-color: transparent;\n    background: var(--ok-soft);\n    color: var(--ok-text);\n}\n\n.wf-step.is-done .wf-node .node-num {\n    display: none;\n}\n\n.wf-step.is-done .wf-node .node-check {\n    display: block;\n}\n\n.wf-step.is-done .wf-line {\n    background: var(--ok);\n    opacity: 0.45;\n}\n\n.wf-step.is-done .wf-state {\n    color: var(--ok-text);\n}\n\n.wf-step.is-active {\n    opacity: 1;\n}\n\n.wf-step.is-active .wf-node {\n    border-color: var(--accent);\n    background: var(--accent-soft);\n    color: var(--accent);\n    box-shadow: 0 0 0 4px var(--accent-softer);\n}\n\n.wf-step.is-active .wf-node .node-num {\n    display: none;\n}\n\n.wf-step.is-active .wf-node .node-spin {\n    display: block;\n    width: 14px;\n    height: 14px;\n}\n\n.wf-step.is-active .wf-state {\n    color: var(--accent);\n}\n\n.wf-step.is-active .wf-metric {\n    color: var(--ink);\n}\n\n.wf-step.is-error .wf-node {\n    border-color: transparent;\n    background: var(--danger-soft);\n    color: var(--danger-text);\n}\n\n.wf-step.is-error .wf-state {\n    color: var(--danger-text);\n}\n\n.wf-step.is-error .wf-line {\n    background: var(--danger);\n    opacity: 0.4;\n}\n\n.wf-note {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    max-width: 34ch;\n    margin: 0;\n    color: var(--faint);\n    font-size: 12px;\n    line-height: 1.55;\n}\n\n.wf-note .icon {\n    width: 15px;\n    height: 15px;\n    margin-top: 2px;\n}\n\n.wf-modal-foot {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 16px;\n    flex: none;\n    padding: 14px 24px 18px;\n    border-top: 1px solid var(--line);\n    background: var(--surface-2);\n}\n\n.wf-modal-foot .wf-note {\n    max-width: 44ch;\n    font-size: 11.5px;\n}\n\n.wf-modal-foot .btn {\n    flex: none;\n    min-width: 116px;\n    min-height: 44px;\n    padding: 0 18px;\n}\n\n.wf-modal-foot .btn .spinner {\n    width: 14px;\n    height: 14px;\n}\n\n/* ----------------------------------------------------------------------------\n * 8. Toast\n * -------------------------------------------------------------------------- */\n\n.toast-region {\n    position: fixed;\n    right: 20px;\n    bottom: 20px;\n    z-index: 260;\n    display: flex;\n    flex-direction: column;\n    align-items: flex-end;\n    gap: 8px;\n    pointer-events: none;\n}\n\n.toast {\n    display: flex;\n    align-items: flex-start;\n    gap: 9px;\n    max-width: min(360px, calc(100vw - 32px));\n    padding: 11px 14px 11px 12px;\n    border: 1px solid var(--toast-line);\n    border-radius: 12px;\n    background: var(--toast-bg);\n    color: var(--toast-ink);\n    font-size: 13px;\n    font-weight: 550;\n    line-height: 1.45;\n    box-shadow: 0 18px 44px -16px rgba(0, 0, 0, 0.55);\n    pointer-events: auto;\n    animation: toastIn 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);\n}\n\n.toast.is-leaving {\n    animation: toastOut 0.18s ease forwards;\n}\n\n.toast .icon {\n    width: 17px;\n    height: 17px;\n    margin-top: 1px;\n}\n\n.toast.is-ok .icon {\n    color: var(--toast-ok);\n}\n\n.toast.is-err .icon {\n    color: var(--toast-err);\n}\n\n.toast.is-info .icon {\n    color: var(--toast-info);\n}\n\n/* \u53ef\u64a4\u9500 Toast \u7684\u64cd\u4f5c\u6309\u94ae\uff08\u300c\u64a4\u9500\u300d\uff09\uff1a\u6df1\u8272\u80f6\u56ca\u5185\u7684 pill \u6309\u94ae + i-undo \u56fe\u6807 */\n.toast-action {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    flex: none;\n    height: 28px;\n    margin: -2px -4px -2px 2px;\n    padding: 0 10px;\n    border: 0;\n    border-radius: 999px;\n    background: rgba(255, 255, 255, 0.12);\n    color: var(--toast-ok);\n    font-family: inherit;\n    font-size: 12px;\n    font-weight: 700;\n    line-height: 1;\n    cursor: pointer;\n    transition: background 0.15s ease;\n}\n\n.toast-action:hover {\n    background: rgba(255, 255, 255, 0.2);\n}\n\n.toast-action .icon {\n    width: 13px;\n    height: 13px;\n    margin-top: 0;\n    color: inherit;\n}\n\n/* ----------------------------------------------------------------------------\n * 9. \u52a8\u753b\n * -------------------------------------------------------------------------- */\n\n@keyframes spin {\n    to {\n        transform: rotate(360deg);\n    }\n}\n\n@keyframes stripes {\n    to {\n        background-position: 16px 0;\n    }\n}\n\n@keyframes softPulse {\n    0%,\n    100% {\n        opacity: 1;\n    }\n    50% {\n        opacity: 0.45;\n    }\n}\n\n@keyframes toastIn {\n    from {\n        opacity: 0;\n        transform: translateY(8px) scale(0.98);\n    }\n    to {\n        opacity: 1;\n        transform: none;\n    }\n}\n\n@keyframes toastOut {\n    to {\n        opacity: 0;\n        transform: translateY(6px) scale(0.98);\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 10. \u54cd\u5e94\u5f0f\n * -------------------------------------------------------------------------- */\n\n@media (max-width: 1240px) {\n    .topbar-inner {\n        padding: 10px 24px;\n    }\n\n    .frame-content {\n        padding: 22px 24px 30px;\n    }\n\n    .stat {\n        padding: 15px 15px 14px;\n    }\n\n    .stat-value {\n        font-size: 24px;\n    }\n}\n\n@media (max-width: 1080px) {\n    .stats-grid {\n        gap: 12px;\n    }\n}\n\n@media (max-width: 860px) {\n    .cred-list {\n        grid-template-columns: minmax(0, 1fr);\n    }\n\n    .stats-grid {\n        grid-template-columns: repeat(2, minmax(0, 1fr));\n    }\n}\n\n@media (max-width: 720px) {\n    .sub-layout {\n        flex-direction: column;\n        align-items: stretch;\n        gap: 16px;\n    }\n\n    .qr-col {\n        flex-direction: column;\n        align-self: center;\n    }\n\n    .sub-toolbar {\n        flex-direction: column;\n        align-items: stretch;\n        gap: 10px;\n    }\n\n    .sub-actions .btn {\n        flex: 1;\n        width: 100%;\n    }\n\n    .sub-hint {\n        flex: none;\n    }\n\n    .wf-note {\n        max-width: none;\n    }\n}\n\n@media (max-width: 640px) {\n    .topbar-inner {\n        min-height: 56px;\n        gap: 8px;\n        padding: 8px 12px;\n    }\n\n    .topbar-actions {\n        gap: 4px;\n    }\n\n    .topbar-link {\n        width: 40px;\n        height: 40px;\n        padding: 0;\n        justify-content: center;\n        border-radius: 11px;\n    }\n\n    .topbar-link span,\n    .topbar-link .icon-external {\n        display: none;\n    }\n\n    .topbar-sep {\n        display: none;\n    }\n\n    .topbar .theme-toggle {\n        width: 40px;\n        height: 40px;\n        padding: 0;\n        border-color: transparent;\n        border-radius: 11px;\n        background: transparent;\n        box-shadow: none;\n    }\n\n    .topbar .theme-toggle:hover {\n        border-color: transparent;\n        background: var(--surface-2);\n    }\n\n    .topbar .theme-toggle .theme-label {\n        display: none;\n    }\n\n    .topbar-btn {\n        width: 40px;\n        min-height: 40px;\n        padding: 0;\n    }\n\n    .topbar-btn .btn-label {\n        display: none;\n    }\n\n    .frame-content {\n        padding: 16px 14px 24px;\n    }\n\n    #main-content {\n        scroll-margin-top: 76px;\n    }\n\n    .page-head {\n        padding-bottom: 16px;\n    }\n\n    .page-head h1 {\n        font-size: 26px;\n    }\n\n    .page-head p {\n        font-size: 13px;\n    }\n\n    .status-pill {\n        min-height: 36px;\n    }\n\n    .stats-grid {\n        grid-template-columns: repeat(2, minmax(0, 1fr));\n        gap: 10px;\n        margin-bottom: 12px;\n    }\n\n    .stat {\n        padding: 13px 13px 12px;\n        border-radius: 14px;\n    }\n\n    .stat-top {\n        margin-bottom: 9px;\n    }\n\n    .stat-icon {\n        width: 28px;\n        height: 28px;\n        border-radius: 8px;\n    }\n\n    .stat-icon .icon {\n        width: 14px;\n        height: 14px;\n    }\n\n    .stat-label {\n        font-size: 11.5px;\n    }\n\n    .stat-value {\n        font-size: 22px;\n    }\n\n    .stat-value.is-text {\n        font-size: 20px;\n    }\n\n    .stat-sub {\n        gap: 4px 5px;\n        margin-top: 6px;\n        font-size: 11px;\n    }\n\n    .stat-sub .mono {\n        font-size: 10.5px;\n    }\n\n    .panel {\n        padding: 18px 16px;\n        border-radius: 16px;\n    }\n\n    .panel + .panel {\n        margin-top: 12px;\n    }\n\n    .panel-hero {\n        margin-bottom: 12px;\n        padding: 20px 16px 16px;\n    }\n\n    .panel-hero .panel-head {\n        margin-bottom: 14px;\n    }\n\n    .panel-head {\n        margin-bottom: 15px;\n    }\n\n    .panel-icon {\n        width: 34px;\n        height: 34px;\n        border-radius: 10px;\n    }\n\n    .panel-title h2 {\n        font-size: 15px;\n    }\n\n    .panel-title p {\n        font-size: 11.5px;\n    }\n\n    .cred {\n        padding: 13px;\n    }\n\n    .cred-meta {\n        gap: 8px 10px;\n    }\n\n    .cred-actions {\n        flex-direction: column;\n        align-items: stretch;\n        gap: 10px;\n    }\n\n    .cred-actions .btn {\n        width: 100%;\n        min-height: 46px;\n    }\n\n    .mini-btn {\n        height: 34px;\n        padding: 0 9px;\n    }\n\n    .key-value {\n        padding: 8px 9px;\n        font-size: 11px;\n    }\n\n    .url-box {\n        padding: 6px 6px 6px 11px;\n    }\n\n    .url-box input {\n        font-size: 11.5px;\n    }\n\n    .sub-actions .btn {\n        flex: 1;\n        min-height: 44px;\n    }\n\n    .qr-col {\n        display: none;\n    }\n\n    .danger-zone {\n        flex-direction: column;\n        align-items: stretch;\n        gap: 10px;\n    }\n\n    .danger-zone .btn {\n        width: 100%;\n        min-height: 44px;\n    }\n\n    .log-terminal {\n        min-height: 240px;\n        max-height: 300px;\n    }\n\n    .log-actions .btn {\n        min-height: 38px;\n        padding: 0 8px;\n    }\n\n    .log-row {\n        font-size: 11px;\n    }\n\n    .page-foot {\n        padding-top: 16px;\n        font-size: 11.5px;\n    }\n\n    .toast-region {\n        right: 12px;\n        left: 12px;\n        bottom: 14px;\n        align-items: center;\n    }\n\n    .toast {\n        width: 100%;\n        max-width: 100%;\n    }\n\n    /* \u5f39\u7a97\u5728\u7a84\u5c4f\u53d8\u4e3a\u5e95\u90e8\u62bd\u5c49 */\n    .modal-backdrop {\n        align-items: flex-end;\n        padding: 0;\n    }\n\n    .modal {\n        width: 100%;\n        max-height: 88vh;\n        max-height: 88dvh;\n        padding: 22px 18px calc(18px + env(safe-area-inset-bottom));\n        border-radius: 22px 22px 0 0;\n        border-bottom: 0;\n        transform: translateY(26px);\n    }\n\n    .modal.modal-wf {\n        max-height: 90vh;\n        max-height: 90dvh;\n        padding: 0;\n    }\n\n    .wf-modal-head {\n        padding: 18px 18px 0;\n    }\n\n    .wf-modal-head .modal-title {\n        font-size: 17px;\n    }\n\n    .wf-modal-body {\n        padding: 12px 18px;\n    }\n\n    .wf-modal-foot {\n        flex-direction: column;\n        align-items: stretch;\n        gap: 10px;\n        padding: 12px 18px calc(14px + env(safe-area-inset-bottom));\n    }\n\n    .wf-modal-foot .wf-note {\n        max-width: none;\n    }\n\n    .wf-modal-foot .btn {\n        width: 100%;\n        min-height: 46px;\n    }\n\n    .modal-close {\n        top: 12px;\n        right: 12px;\n    }\n\n    .modal-close--inline {\n        top: auto;\n        right: auto;\n    }\n\n    .modal-title {\n        font-size: 17px;\n    }\n\n    .modal-desc {\n        font-size: 13px;\n    }\n\n    .modal-actions .btn {\n        min-height: 46px;\n        padding: 0 10px;\n        font-size: 13px;\n    }\n\n    /* \u7a84\u5c4f\uff1a\u540c\u610f\u533a\u6536\u7d27\u7559\u767d\uff0c\u5b98\u65b9\u94fe\u63a5\u5404\u5360\u4e00\u884c\uff0c\u907f\u514d\u6587\u5b57\u88ab\u6324\u538b\u6ea2\u51fa */\n    .consent-box {\n        padding: 11px 12px;\n        margin-bottom: 14px;\n    }\n\n    .consent-points {\n        font-size: 12px;\n    }\n\n    .consent-links {\n        gap: 7px 10px;\n    }\n\n    .consent-link {\n        width: 100%;\n    }\n\n    .consent-link span {\n        flex: 1 1 auto;\n        min-width: 0;\n        overflow-wrap: anywhere;\n    }\n\n    .consent-check {\n        padding: 8px 10px;\n        font-size: 12px;\n    }\n\n    .wf-summary {\n        padding: 12px 13px;\n        margin-bottom: 16px;\n    }\n\n    .wf-summary-meta {\n        font-size: 11px;\n    }\n\n    .wf-step {\n        grid-template-columns: 30px minmax(0, 1fr);\n        gap: 10px;\n        padding-bottom: 14px;\n    }\n\n    .wf-state {\n        font-size: 11px;\n    }\n\n    .wf-desc {\n        font-size: 12px;\n    }\n\n    .wf-metric {\n        font-size: 11px;\n    }\n}\n\n@media (max-width: 380px) {\n    .frame-content {\n        padding-left: 12px;\n        padding-right: 12px;\n    }\n\n    .panel {\n        padding: 16px 14px;\n    }\n\n    .stat {\n        padding: 12px 11px;\n    }\n\n    .stat-value {\n        font-size: 20px;\n    }\n\n    .stat-value.is-text {\n        font-size: 18px;\n    }\n\n    .stat-icon {\n        width: 26px;\n        height: 26px;\n    }\n\n    .status-pill {\n        padding: 4px 10px;\n        font-size: 11.5px;\n    }\n}\n\n@media (max-width: 350px) {\n    .topbar-link {\n        display: none;\n    }\n\n    /* \u6781\u7a84\u5c4f\u6536\u4e00\u70b9\u82f1\u6587\u526f\u6807\uff0c\u907f\u514d\u6807\u7b7e\u884c\u4e0e\u64cd\u4f5c\u6309\u94ae\u4e92\u76f8\u6324\u538b */\n    .key-label-en {\n        font-size: 9px;\n        letter-spacing: 0;\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 11. Reduced motion\n * -------------------------------------------------------------------------- */\n\n@media (prefers-reduced-motion: reduce) {\n    html {\n        scroll-behavior: auto;\n    }\n\n    *,\n    *::before,\n    *::after {\n        animation-duration: 0.01ms !important;\n        animation-iteration-count: 1 !important;\n        transition-duration: 0.01ms !important;\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 12. \u94fe\u5f0f\u7ba1\u7406\uff08\u9762\u677f\u5217\u8868 + \u6dfb\u52a0\u5f39\u7a97\uff09\n *     \u89c6\u89c9\u57fa\u7ebf\uff1a.workbuddy/design/chain-redesign.html\n *     \u4ec5\u4f7f\u7528\u65e2\u6709 design tokens\uff0c\u4e0d\u65b0\u589e\u786c\u7f16\u7801\u8272\u503c\n * -------------------------------------------------------------------------- */\n\n/* ---------- 12.1 \u9762\u677f\u5217\u8868 ---------- */\n\n.chain-head-actions {\n    display: flex;\n    align-items: center;\n    justify-content: flex-end;\n    gap: 8px;\n    flex-wrap: wrap;\n}\n\n/* \u4e0e .danger-zone .btn / .cred-actions .btn \u540c\u4e00\u5957\u5173\u952e\u64cd\u4f5c\u6309\u94ae\u89c4\u683c\uff1b\n   \u540c\u7ec4\u7684\u300c\u5168\u90e8\u6d4b\u8bd5\u300d\u4e5f\u8d70\u8fd9\u6761\u89c4\u5219\uff0c\u4e24\u4e2a\u6309\u94ae\u7b49\u5bbd\u540c\u9ad8 */\n.chain-head-actions .btn {\n    min-height: 42px;\n    min-width: 120px;\n    padding: 0 12px;\n}\n\n.chain-meta {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 6px 12px;\n    flex-wrap: wrap;\n    margin: 0 0 10px;\n}\n\n.chain-meta .chain-summary {\n    margin: 0;\n    color: var(--muted);\n    font-size: 12px;\n    line-height: 1.5;\n}\n\n.chain-order-tip {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    color: var(--faint);\n    font-size: 11.5px;\n    font-weight: 550;\n    line-height: 1.4;\n}\n\n.chain-order-tip .icon {\n    width: 14px;\n    height: 14px;\n}\n\n/* \u6392\u5e8f\u63d0\u793a\u4e24\u5957\u6587\u6848\uff1a\u684c\u9762\u300c\u6309\u4f4f\u62d6\u52a8 / \u952e\u76d8\u6309\u7a7a\u683c\u300d\uff0c\u2264660px \u6362\u6210\u300c\u957f\u6309 0.4 \u79d2\u300d */\n.tip-touch {\n    display: none;\n}\n\n/* \u5bbd\u5c4f\u4e24\u5217\uff08\u4e0e WARP \u51ed\u8bc1 .cred-list \u540c\u4e00\u5957\u65ad\u70b9\uff1a>860 \u4e24\u5217\uff0c\u2264860 \u5355\u5217\uff09\uff1b\n   position: relative \u8ba9\u5361\u7247 offsetParent \u6307\u5411\u5217\u8868\u81ea\u8eab\uff1a\u843d\u70b9\u8ba1\u7b97\u8d70\u5e03\u5c40\u5750\u6807\uff0c\u4e0d\u53d7 FLIP transform \u5f71\u54cd */\n.chain-list {\n    position: relative;\n    display: grid;\n    grid-template-columns: repeat(2, minmax(0, 1fr));\n    gap: 12px;\n    align-items: stretch;\n}\n\n/* \u7a7a\u6001\uff1a\u56fe\u6807 + \u6807\u9898 + \u63cf\u8ff0 */\n.chain-empty {\n    display: flex;\n    flex-direction: column;\n    align-items: center;\n    gap: 6px;\n    padding: 26px 18px;\n    border: 1px dashed var(--line-strong);\n    border-radius: 14px;\n    background: var(--surface-2);\n    text-align: center;\n}\n\n.empty-ico {\n    display: grid;\n    place-items: center;\n    width: 38px;\n    height: 38px;\n    margin-bottom: 4px;\n    border-radius: 11px;\n    background: var(--surface-3);\n    color: var(--faint);\n}\n\n.empty-ico .icon {\n    width: 19px;\n    height: 19px;\n}\n\n.empty-title {\n    margin: 0;\n    color: var(--ink-2);\n    font-size: 13px;\n    font-weight: 650;\n}\n\n.empty-desc {\n    margin: 0;\n    max-width: 360px;\n    color: var(--muted);\n    font-size: 12px;\n    line-height: 1.6;\n}\n\n/* \u8282\u70b9\u5361\u7247 v2\uff1a\u62d6\u62fd\u624b\u67c4 + \u534f\u8bae\u94ed\u724c + \u6b63\u6587\uff08\u540d\u79f0 / \u6765\u6e90 / \u8d26\u5bc6 / \u843d\u5730 IP\uff09+ \u72b6\u6001\u4e0e\u64cd\u4f5c */\n.chain-card {\n    position: relative;\n    display: flex;\n    flex-wrap: wrap;\n    align-items: center;\n    align-content: center;\n    gap: 8px 8px;\n    min-width: 0;\n    padding: 12px 12px;\n    border: 1px solid var(--line);\n    border-radius: 13px;\n    background: var(--surface-2);\n    cursor: grab;\n    touch-action: pan-y;\n    -webkit-user-select: none;\n    user-select: none;\n    -webkit-touch-callout: none;\n    transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease;\n}\n\n.chain-card:hover {\n    border-color: var(--line-strong);\n    background: var(--surface);\n}\n\n.chain-card:focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.chain-card:active {\n    cursor: grabbing;\n}\n\n/* \u5df2\u5220\u9664\u5f85\u64a4\u56de\u7684\u5361\u7247\uff1a\u7070\u663e\u3001\u865a\u7ebf\u8fb9\u6846\u3001\u4e0d\u53ef\u62d6\u62fd / \u4e0d\u53ef\u6d4b\u8bd5 / \u4e0d\u53ef\u590d\u5236\uff0c\u4ec5\u4fdd\u7559\u64a4\u56de\u56fe\u6807\u6309\u94ae */\n.chain-card.is-removed {\n    border-style: dashed;\n    border-color: var(--line-strong);\n    background: var(--bg);\n    cursor: default;\n}\n\n.chain-card.is-removed:hover {\n    border-color: var(--line-strong);\n    background: var(--bg);\n}\n\n.chain-card.is-removed .chain-drag {\n    color: var(--faint);\n    opacity: 0.4;\n    cursor: default;\n}\n\n.chain-card.is-removed:hover .chain-drag {\n    color: var(--faint);\n    background: transparent;\n}\n\n.chain-card.is-removed .proto-tile {\n    border-color: var(--line);\n    background: var(--surface-2);\n    color: var(--faint);\n}\n\n.chain-card.is-removed .chain-name {\n    color: var(--muted);\n    text-decoration: line-through;\n    text-decoration-thickness: 1.5px;\n}\n\n.chain-card.is-removed .tag-src {\n    opacity: 0.62;\n}\n\n/* \u62d6\u62fd\u624b\u67c4\uff08\u684c\u9762 20\u00d736\uff1b\u2264660px \u653e\u5927\u5230 30\u00d744 \u6ee1\u8db3\u89e6\u63a7\u76ee\u6807\uff09 */\n.chain-drag {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    flex: none;\n    width: 20px;\n    height: 36px;\n    margin: 0 -2px 0 -2px;\n    border-radius: 6px;\n    color: var(--faint);\n    cursor: grab;\n    transition: color 0.15s ease, background 0.15s ease;\n}\n\n.chain-drag svg {\n    display: block;\n    width: 16px;\n    height: 16px;\n    color: inherit;\n}\n\n.chain-card:hover .chain-drag {\n    color: var(--muted);\n    background: var(--surface-3);\n}\n\n/* \u6309\u538b\u6001\uff1a\u957f\u6309 420ms \u63d0\u8d77\u6765\u4e4b\u524d\u7684\u8fdb\u5ea6\u53cd\u9988\uff08\u8fdb\u5ea6\u7ebf + \u6c14\u6ce1\uff09 */\n.chain-card.is-pressing {\n    transform: scale(0.985);\n    border-color: var(--accent);\n    background: var(--surface);\n    z-index: 2;\n}\n\n.chain-card.is-pressing .chain-drag {\n    color: var(--accent);\n    background: var(--accent-soft);\n}\n\n.chain-card.is-pressing::after {\n    content: \"\";\n    position: absolute;\n    left: 12px;\n    right: 12px;\n    bottom: -1px;\n    height: 2px;\n    border-radius: 2px;\n    background: var(--accent);\n    transform-origin: left center;\n    animation: chainHoldFill 0.42s linear forwards;\n}\n\n.chain-card.is-pressing::before {\n    content: \"\u7ee7\u7eed\u6309\u4f4f\u4ee5\u62d6\u52a8\";\n    position: absolute;\n    left: 50%;\n    top: -32px;\n    z-index: 6;\n    transform: translateX(-50%);\n    padding: 4px 9px;\n    border-radius: 7px;\n    background: var(--ink);\n    color: var(--surface);\n    font-size: 10.5px;\n    font-weight: 650;\n    line-height: 1.3;\n    white-space: nowrap;\n    pointer-events: none;\n    animation: chainTipIn 0.14s ease both;\n}\n\n@keyframes chainHoldFill {\n    from { transform: scaleX(0); }\n    to { transform: scaleX(1); }\n}\n\n@keyframes chainTipIn {\n    from { opacity: 0; transform: translate(-50%, 4px); }\n    to { opacity: 1; transform: translate(-50%, 0); }\n}\n\n/* \u6d6e\u5361\uff1a\u62d6\u52a8\u4e2d\u8ddf\u968f\u6307\u9488 / \u624b\u6307\u7684\u5361\u7247\u514b\u9686 */\n.drag-ghost {\n    position: fixed;\n    left: 0;\n    top: 0;\n    z-index: 85;\n    margin: 0;\n    pointer-events: none;\n    border-color: var(--accent);\n    background: var(--surface);\n    box-shadow: var(--drag-shadow);\n    cursor: grabbing;\n    will-change: transform;\n    -webkit-user-select: none;\n    user-select: none;\n    animation: chainGhostPop 0.16s ease-out both;\n}\n\n.drag-ghost .chain-drag {\n    color: var(--accent);\n}\n\n@keyframes chainGhostPop {\n    from { opacity: 0.55; }\n    to { opacity: 1; }\n}\n\nbody.is-sorting,\nbody.is-sorting * {\n    cursor: grabbing !important;\n}\n\nbody.is-sorting {\n    -webkit-user-select: none;\n    user-select: none;\n}\n\n/* \u843d\u4f4d\u69fd\uff1a\u63d2\u5165\u5217\u8868\u7f51\u683c\u7684\u5360\u4f4d cell\uff0c\u5176\u4f59\u5361\u7247\u5373\u65f6\u8ba9\u4f4d */\n.drop-slot {\n    display: flex;\n    align-items: center;\n    justify-content: center;\n    flex-wrap: wrap;\n    gap: 6px;\n    min-height: var(--slot-h, 68px);\n    padding: 10px 12px;\n    border: 1.5px dashed var(--accent);\n    border-radius: 13px;\n    background: var(--slot-bg);\n    color: var(--accent);\n    font-size: 12px;\n    font-weight: 650;\n    line-height: 1.4;\n    text-align: center;\n    pointer-events: none;\n    animation: chainSlotIn 0.16s ease both;\n}\n\n.drop-slot .icon {\n    width: 16px;\n    height: 16px;\n}\n\n.drop-slot b {\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 700;\n    padding: 2px 7px;\n    border-radius: 6px;\n    background: var(--accent-soft);\n    color: var(--accent);\n    white-space: nowrap;\n}\n\n.drop-slot.is-home {\n    border-color: var(--line-strong);\n    border-style: dashed;\n    background: var(--surface-2);\n    color: var(--muted);\n}\n\n.drop-slot.is-home .slot-label {\n    font-weight: 600;\n}\n\n.slot-keys {\n    display: inline-flex;\n    gap: 3px;\n}\n\n.slot-keys kbd {\n    display: inline-block;\n    padding: 2px 5px;\n    border: 1px solid var(--line-strong);\n    border-radius: 5px;\n    background: var(--surface);\n    color: var(--muted);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 650;\n    line-height: 1.2;\n}\n\n@keyframes chainSlotIn {\n    from { opacity: 0; transform: scale(0.96); }\n    to { opacity: 1; transform: scale(1); }\n}\n\n/* \u843d\u70b9\u5361\u7247\uff1a\u79fb\u52a8\u5b8c\u6210\u540e\u7684\u8109\u51b2\u63d0\u793a */\n.chain-card.is-just-moved {\n    animation: chainJustMoved 1s ease both;\n}\n\n@keyframes chainJustMoved {\n    0% { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }\n    100% { border-color: var(--line); box-shadow: 0 0 0 0 transparent; }\n}\n\n/* \u6392\u5e8f HUD\uff1a\u9876\u90e8\u5c45\u4e2d\u80f6\u56ca\uff0c\u64ad\u62a5\u88ab\u62d6\u8282\u70b9\u4e0e\u76ee\u6807\u4f4d\u6b21 */\n.sort-hud {\n    position: fixed;\n    left: 50%;\n    top: 64px;\n    z-index: 90;\n    display: flex;\n    align-items: center;\n    gap: 9px;\n    max-width: calc(100vw - 20px);\n    padding: 7px 11px;\n    border: 1px solid var(--line-strong);\n    border-radius: 999px;\n    background: var(--surface);\n    box-shadow: var(--shadow-modal);\n    color: var(--ink-2);\n    font-size: 12px;\n    font-weight: 600;\n    opacity: 0;\n    transform: translate(-50%, -14px);\n    pointer-events: none;\n    transition: opacity 0.18s ease, transform 0.18s ease;\n}\n\n.sort-hud.is-on {\n    opacity: 1;\n    transform: translate(-50%, 0);\n}\n\n.hud-grip {\n    display: inline-flex;\n    flex: none;\n    color: var(--accent);\n}\n\n.hud-grip svg {\n    display: block;\n    width: 16px;\n    height: 16px;\n}\n\n.hud-name {\n    min-width: 0;\n    max-width: 170px;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n    color: var(--ink);\n    font-weight: 700;\n}\n\n.hud-pos {\n    flex: none;\n    padding: 3px 9px;\n    border-radius: 999px;\n    background: var(--accent-soft);\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 11px;\n    font-weight: 700;\n    white-space: nowrap;\n}\n\n.hud-pos.is-home {\n    background: var(--surface-3);\n    color: var(--muted);\n}\n\n.hud-hint {\n    display: inline-flex;\n    align-items: center;\n    gap: 4px;\n    flex: none;\n    color: var(--faint);\n    font-size: 11px;\n    font-weight: 600;\n    white-space: nowrap;\n}\n\n.hud-hint kbd {\n    display: inline-flex;\n    align-items: center;\n    padding: 2px 4px;\n    border: 1px solid var(--line-strong);\n    border-radius: 5px;\n    background: var(--surface-2);\n    color: var(--muted);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 650;\n    line-height: 1.2;\n}\n\n.hud-hint kbd .icon {\n    width: 10px;\n    height: 10px;\n}\n\n.proto-tile {\n    display: grid;\n    place-items: center;\n    flex: none;\n    width: 58px;\n    height: 40px;\n    border: 1px solid var(--accent-soft);\n    border-radius: 9px;\n    background: var(--accent-softer);\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 700;\n    letter-spacing: 0.04em;\n}\n\n/* \u57fa\u7840\u5bbd\u5ea6 180px\uff1a\u4e24\u5217\u65f6 \u22651200 \u89c6\u53e3\u77ed\u72b6\u6001\u4ecd\u53ef\u5355\u884c\uff1b\u4e24\u4fa7\u64cd\u4f5c\u7ec4\u7531 .chain-side \u7684 margin-left:auto \u8d34\u53f3 */\n.chain-card-body {\n    display: flex;\n    flex: 1 1 180px;\n    flex-direction: column;\n    gap: 3px;\n    min-width: 0;\n}\n\n.chain-card-top {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    flex-wrap: wrap;\n    min-width: 0;\n}\n\n.chain-name {\n    color: var(--ink);\n    font-size: 13.5px;\n    font-weight: 650;\n    line-height: 1.4;\n    word-break: break-all;\n}\n\n.chain-card-meta {\n    display: flex;\n    align-items: center;\n    gap: 5px;\n    flex-wrap: nowrap;\n    min-width: 0;\n}\n\n/* \u843d\u5730 IP \u80f6\u56ca\uff1a\u70b9\u51fb\u590d\u5236\uff08\u6570\u636e\u6765\u81ea /api/check \u7684 ip\uff0c\u800c\u975e\u5165\u53e3\u8fde\u63a5\u4e32\uff09 */\n.ip-pill {\n    display: inline-flex;\n    align-items: center;\n    gap: 3px;\n    flex: none;\n    height: 24px;\n    max-width: 100%;\n    padding: 0 5px 0 6px;\n    border: 1px solid var(--line);\n    border-radius: 7px;\n    background: var(--surface);\n    color: var(--muted);\n    font-family: inherit;\n    white-space: nowrap;\n    cursor: pointer;\n    transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease, transform 0.1s ease;\n}\n\n.ip-pill:hover {\n    border-color: var(--accent);\n    background: var(--accent-softer);\n}\n\n.ip-pill:active {\n    transform: scale(0.97);\n}\n\n.ip-pill:focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.ip-pill:disabled {\n    opacity: 0.55;\n    cursor: not-allowed;\n}\n\n.ip-pill-k {\n    flex: none;\n    color: var(--faint);\n    font-size: 9px;\n    font-weight: 700;\n    letter-spacing: 0.02em;\n}\n\n.ip-pill-v {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    color: var(--ink);\n    font-family: var(--font-mono);\n    font-size: 11px;\n    font-weight: 650;\n    letter-spacing: -0.01em;\n}\n\n.ip-pill-copy {\n    width: 11px;\n    height: 11px;\n    flex: none;\n    color: var(--faint);\n    stroke-width: 2;\n}\n\n.ip-pill:hover .ip-pill-k,\n.ip-pill:hover .ip-pill-v,\n.ip-pill:hover .ip-pill-copy {\n    color: var(--accent);\n}\n\n.ip-pill.is-copied {\n    border-color: transparent;\n    background: var(--ok-soft);\n}\n\n.ip-pill.is-copied .ip-pill-k,\n.ip-pill.is-copied .ip-pill-v,\n.ip-pill.is-copied .ip-pill-copy {\n    color: var(--ok-text);\n}\n\n/* \u843d\u5730\u5730\u533a\uff1a[countryCode] \u57ce\u5e02 */\n.ip-geo {\n    display: inline-flex;\n    align-items: center;\n    gap: 3px;\n    flex: 0 1 auto;\n    min-width: 0;\n    color: var(--muted);\n    font-size: 10.5px;\n    line-height: 1.3;\n    white-space: nowrap;\n}\n\n.geo-cc {\n    display: inline-grid;\n    place-items: center;\n    flex: none;\n    height: 16px;\n    padding: 0 3px;\n    border-radius: 4px;\n    background: var(--surface-3);\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 8.5px;\n    font-weight: 700;\n    letter-spacing: 0.03em;\n}\n\n.geo-city {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n}\n\n/* \u65e0\u843d\u5730 IP \u65f6\u7684\u5360\u4f4d\uff08\u672a\u6d4b\u8bd5 / \u6d4b\u8bd5\u4e2d / \u4e0d\u53ef\u7528\uff09 */\n.ip-empty {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    height: 24px;\n    color: var(--faint);\n    font-size: 11.5px;\n    font-weight: 550;\n    white-space: nowrap;\n}\n\n.ip-empty.is-fail {\n    color: var(--danger-text);\n}\n\n.ip-empty .chip-spin {\n    width: 9px;\n    height: 9px;\n    flex: none;\n    border-radius: 50%;\n    border: 1.5px solid currentColor;\n    border-right-color: transparent;\n    animation: spin 0.7s linear infinite;\n}\n\n/* \u6765\u6e90 / \u8ba4\u8bc1\u6807\u7b7e\uff08\u5e26 SVG \u56fe\u6807\uff09 */\n.tag-src {\n    display: inline-flex;\n    align-items: center;\n    gap: 4px;\n    height: 20px;\n    padding: 0 7px 0 5px;\n    border: 1px solid var(--line);\n    border-radius: 6px;\n    background: var(--surface);\n    color: var(--muted);\n    font-size: 10px;\n    font-weight: 650;\n    line-height: 1;\n    white-space: nowrap;\n}\n\n.tag-src .icon {\n    width: 11px;\n    height: 11px;\n    stroke-width: 2;\n}\n\n.tag-src.is-custom .icon {\n    color: var(--accent);\n}\n\n.tag-src.is-cm {\n    border-color: transparent;\n    background: var(--info-soft);\n    color: var(--info-text);\n}\n\n/* \u8d26\u5bc6\u8ba4\u8bc1\uff1a\u4ec5\u94a5\u5319\u56fe\u6807\u7684\u5c0f\u65b9\u5757\uff0ctitle / aria-label \u8865\u8db3\u8bed\u4e49\uff0c\u907f\u514d\u6491\u9ad8\u6807\u7b7e\u884c */\n.tag-src.is-auth {\n    padding: 0 5px;\n    color: var(--muted);\n}\n\n.tag-src.is-auth .icon {\n    width: 12px;\n    height: 12px;\n    color: var(--warn);\n}\n\n/* \u72b6\u6001\u6c14\u6ce1 + \u6d4b\u8bd5 / \u5220\u9664\uff1a\u6574\u7ec4\u9760\u53f3\u5bf9\u9f50\uff08\u5355\u884c\u8d34\u53f3\uff0c\u6362\u884c\u540e\u6574\u7ec4\u63a8\u5230\u6700\u53f3\uff09 */\n.chain-side {\n    display: flex;\n    flex: 0 1 auto;\n    max-width: 100%;\n    margin-left: auto;\n    align-items: center;\n    justify-content: flex-end;\n    gap: 5px;\n    flex-wrap: wrap;\n}\n\n.chain-side .chain-status {\n    justify-content: center;\n    min-width: 104px;\n    max-width: 240px;\n    overflow: hidden;\n    text-overflow: ellipsis;\n}\n\n.chain-status-text {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n}\n\n/* \u5217\u8868\u8bf4\u660e\u6761\uff1a\u6beb\u79d2\u8bed\u4e49\uff08\u63a2\u6d4b\u8017\u65f6 \u2260 \u5b9e\u9645\u901f\u5ea6\uff09+ \u843d\u5730 IP \u6765\u6e90 */\n.chain-note {\n    display: flex;\n    align-items: flex-start;\n    gap: 6px;\n    margin: 12px 0 0;\n    padding: 8px 10px;\n    border: 1px solid var(--line);\n    border-radius: 10px;\n    background: var(--surface-2);\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.55;\n}\n\n.chain-note .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 2px;\n    color: var(--faint);\n}\n\n.chain-side .mini-btn {\n    /* \u7edf\u4e00\u7b49\u5bbd\uff1a\u6d4b\u8bd5 / \u5220\u9664 / \u786e\u5b9a / \u64a4\u56de \u90fd\u662f\u300c\u4e00\u4e2a\u56fe\u6807 + \u4e24\u4e2a\u5b57\u300d\uff0c\u5bbd\u5ea6\u4e00\u81f4\u4e0d\u8df3\u52a8 */\n    height: 28px;\n    min-width: 58px;\n    padding: 0 8px;\n}\n\n/* \u5220\u9664\u6309\u94ae\u9ed8\u8ba4\u7ea2\u8272\u63cf\u8fb9\uff0c\u60ac\u505c\u52a0\u6df1\u4e3a --danger-soft \u5e95\u8272 */\n.mini-btn.is-danger {\n    border-color: var(--danger-line);\n    background: transparent;\n    color: var(--danger-text);\n}\n\n.mini-btn.is-danger:hover:not(:disabled) {\n    border-color: var(--danger);\n    background: var(--danger-soft);\n    color: var(--danger-text);\n}\n\n/* \u884c\u5185\u4e8c\u6b21\u786e\u8ba4\uff1a\u300c\u5220\u9664\u300d\u5c31\u5730\u53d8\u300c\u786e\u5b9a\u300d\uff08\u7ea2\u8272\u5b9e\u5fc3\uff09\uff0c\u518d\u70b9\u624d\u771f\u6b63\u5220\u9664 */\n.mini-btn.is-confirm {\n    border-color: transparent;\n    background: var(--danger);\n    color: var(--on-danger);\n    font-weight: 700;\n}\n\n.mini-btn.is-confirm:hover:not(:disabled) {\n    border-color: transparent;\n    background: var(--danger);\n    color: var(--on-danger);\n    filter: brightness(1.08);\n}\n\n/* \u5df2\u5220\u9664\u7070\u5361\u4e0a\u7684\u300c\u64a4\u56de\u300d\u56fe\u6807\u6309\u94ae */\n.mini-btn.is-undo {\n    border-color: var(--accent-soft);\n    background: var(--accent-softer);\n    color: var(--accent);\n}\n\n.mini-btn.is-undo:hover:not(:disabled) {\n    border-color: var(--accent);\n    background: var(--accent-soft);\n    color: var(--accent);\n}\n\n\n/* ---------- 12.2 \u6dfb\u52a0\u5f39\u7a97\u9aa8\u67b6 ---------- */\n\n.modal.modal-chain {\n    width: min(640px, 100%);\n}\n\n/* \u6dfb\u52a0\u65b9\u5f0f\u9875\u7b7e v2\uff1a\u53cc\u5217 grid + \u56fe\u6807\u5e95\u5757 + \u4e3b\u526f\u6807\u9898 */\n.mode-tabs {\n    display: grid;\n    grid-template-columns: 1fr 1fr;\n    gap: 6px;\n    padding: 5px;\n    margin: 0 0 18px;\n    border: 1px solid var(--line);\n    border-radius: 14px;\n    background: var(--surface-2);\n}\n\n.mode-tab {\n    display: flex;\n    align-items: center;\n    gap: 10px;\n    min-width: 0;\n    min-height: 54px;\n    padding: 8px 12px;\n    border: 1px solid transparent;\n    border-radius: 10px;\n    background: transparent;\n    color: var(--muted);\n    font-family: inherit;\n    text-align: left;\n    cursor: pointer;\n    transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, color 0.15s ease;\n}\n\n.mode-tab:hover {\n    color: var(--ink);\n}\n\n.mode-tab:hover .mode-tab-ico {\n    background: var(--surface);\n    color: var(--muted);\n}\n\n.mode-tab-ico {\n    display: grid;\n    place-items: center;\n    flex: none;\n    width: 34px;\n    height: 34px;\n    border-radius: 9px;\n    background: var(--surface-3);\n    color: var(--faint);\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.mode-tab-ico .icon {\n    width: 18px;\n    height: 18px;\n}\n\n.mode-tab-copy {\n    display: flex;\n    flex-direction: column;\n    gap: 2px;\n    min-width: 0;\n}\n\n.mode-tab-name {\n    color: var(--ink-2);\n    font-size: 13px;\n    font-weight: 680;\n    line-height: 1.25;\n    white-space: nowrap;\n}\n\n.mode-tab-sub {\n    color: var(--faint);\n    font-size: 10.5px;\n    font-weight: 550;\n    line-height: 1.3;\n    white-space: nowrap;\n    overflow: hidden;\n    text-overflow: ellipsis;\n}\n\n.mode-tab.is-active {\n    border-color: var(--line);\n    background: var(--surface);\n    box-shadow: var(--shadow-sm);\n}\n\n.mode-tab.is-active .mode-tab-ico {\n    background: var(--accent-soft);\n    color: var(--accent);\n    box-shadow: inset 0 0 0 1px var(--accent-soft);\n}\n\n.mode-tab.is-active .mode-tab-name {\n    color: var(--ink);\n}\n\n.mode-tab.is-active .mode-tab-sub {\n    color: var(--muted);\n}\n\n.chain-pane {\n    min-width: 0;\n}\n\n/* ---------- 12.3 \u81ea\u5b9a\u4e49\u4ee3\u7406\uff1a\u4e09\u6bb5\u5f0f\u8868\u5355 ---------- */\n\n.form-body {\n    display: flex;\n    flex-direction: column;\n    gap: 18px;\n}\n\n.sec {\n    display: flex;\n    flex-direction: column;\n    gap: 10px;\n    min-width: 0;\n}\n\n.sec-head {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    min-width: 0;\n}\n\n.sec-no {\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 700;\n    line-height: 1;\n    letter-spacing: 0.06em;\n}\n\n.sec-name {\n    color: var(--ink-2);\n    font-size: 12px;\n    font-weight: 700;\n    line-height: 1;\n    letter-spacing: 0.02em;\n    white-space: nowrap;\n}\n\n.sec-en {\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 9.5px;\n    font-weight: 650;\n    line-height: 1;\n    letter-spacing: 0.14em;\n    text-transform: uppercase;\n    white-space: nowrap;\n}\n\n.sec-rule {\n    flex: 1;\n    min-width: 12px;\n    height: 1px;\n    margin: 0 4px;\n    background: var(--line-strong);\n}\n\n.opt-tag {\n    display: inline-flex;\n    align-items: center;\n    flex: none;\n    height: 18px;\n    padding: 0 7px;\n    border-radius: 999px;\n    background: var(--surface-3);\n    color: var(--muted);\n    font-size: 10px;\n    font-weight: 650;\n    line-height: 1;\n}\n\n.field {\n    display: flex;\n    flex-direction: column;\n    gap: 6px;\n    min-width: 0;\n}\n\n.field-label {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 8px;\n    color: var(--muted);\n    font-size: 12px;\n    font-weight: 600;\n    line-height: 1.4;\n}\n\n.field-label em {\n    color: var(--faint);\n    font-size: 11px;\n    font-style: normal;\n    font-weight: 500;\n}\n\n/* \u8f93\u5165\u6846\u5fae\u51f9\u9677\uff08--bg\uff09\uff0b \u805a\u7126 accent \u63cf\u8fb9\u4e0e 3px \u5149\u73af */\n.input {\n    width: 100%;\n    height: 42px;\n    padding: 0 12px;\n    border: 1px solid var(--line-strong);\n    border-radius: 10px;\n    background: var(--bg);\n    color: var(--ink);\n    font-family: inherit;\n    font-size: 13px;\n    line-height: 1.4;\n    outline: none;\n    transition: border-color 0.15s ease, box-shadow 0.15s ease;\n}\n\n.input::placeholder {\n    color: var(--faint);\n}\n\n.input:focus {\n    border-color: var(--accent);\n    box-shadow: 0 0 0 3px var(--accent-soft);\n}\n\n/* \u5730\u5740\u62fc\u63a5\u6761\uff1a[\u534f\u8bae \u25be] :// [\u670d\u52a1\u5668] : [\u7aef\u53e3] */\n.url-composer {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    flex-wrap: wrap;\n}\n\n.uc-proto {\n    position: relative;\n    flex: none;\n    width: 132px;\n}\n\n.uc-proto select {\n    -webkit-appearance: none;\n    appearance: none;\n    width: 100%;\n    height: 42px;\n    padding: 0 34px 0 12px;\n    border: 1px solid var(--line-strong);\n    border-radius: 10px;\n    background: var(--bg);\n    color: var(--ink);\n    font-family: var(--font-mono);\n    font-size: 12.5px;\n    font-weight: 700;\n    letter-spacing: 0.02em;\n    cursor: pointer;\n    outline: none;\n    transition: border-color 0.15s ease, box-shadow 0.15s ease;\n}\n\n.uc-proto select:focus {\n    border-color: var(--accent);\n    box-shadow: 0 0 0 3px var(--accent-soft);\n}\n\n.uc-chevron {\n    position: absolute;\n    top: 50%;\n    right: 10px;\n    width: 15px;\n    height: 15px;\n    color: var(--muted);\n    pointer-events: none;\n    transform: translateY(-50%);\n}\n\n.uc-sep {\n    flex: none;\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 13px;\n    font-weight: 600;\n    user-select: none;\n}\n\n.uc-addr {\n    display: flex;\n    align-items: center;\n    flex: 1 1 240px;\n    min-width: 0;\n    height: 42px;\n    border: 1px solid var(--line-strong);\n    border-radius: 10px;\n    background: var(--bg);\n    transition: border-color 0.15s ease, box-shadow 0.15s ease;\n}\n\n.uc-addr:focus-within {\n    border-color: var(--accent);\n    box-shadow: 0 0 0 3px var(--accent-soft);\n}\n\n.uc-addr input {\n    height: 100%;\n    min-width: 0;\n    border: 0;\n    background: transparent;\n    color: var(--ink);\n    font-family: var(--font-mono);\n    font-size: 13px;\n    line-height: 1.4;\n    outline: none;\n}\n\n.uc-addr label {\n    display: flex;\n    align-items: center;\n    height: 100%;\n}\n\n.uc-addr label input {\n    width: 100%;\n}\n\n.uc-addr input::placeholder {\n    color: var(--faint);\n}\n\n.uc-host {\n    flex: 1 1 auto;\n    min-width: 0;\n    padding: 0 12px;\n}\n\n.uc-host input::placeholder {\n    font-family: var(--font);\n    font-size: 12.5px;\n}\n\n.uc-colon {\n    flex: none;\n    padding: 0 1px;\n    color: var(--muted);\n    font-family: var(--font-mono);\n    font-size: 13px;\n    font-weight: 700;\n    user-select: none;\n}\n\n.uc-port {\n    flex: none;\n    width: 84px;\n    padding: 0 6px 0 8px;\n    text-align: left;\n}\n\n/* \u5b9e\u65f6\u89e3\u6790\u9884\u89c8\uff1a\u53ea\u64ad\u62a5\u300c\u534f\u8bae + host:port\u300d\uff0c\u4e0d\u542b\u8d26\u5bc6 */\n.url-preview {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 2px 8px;\n    margin: 0;\n    min-height: 18px;\n    padding: 0 2px;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.url-preview-k {\n    color: var(--faint);\n    font-family: var(--font-mono);\n    font-size: 9.5px;\n    font-weight: 700;\n    letter-spacing: 0.12em;\n    text-transform: uppercase;\n}\n\n.url-preview code {\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 12px;\n    font-weight: 600;\n    word-break: break-all;\n}\n\n.url-preview.is-empty code {\n    color: var(--faint);\n    font-weight: 500;\n}\n\n.url-preview-extra {\n    color: var(--muted);\n    font-size: 11px;\n}\n\n.url-preview-extra.is-warn {\n    color: var(--warn-text);\n}\n\n/* \u63d0\u793a\u884c\uff08HTTPS \u8df3\u8fc7\u8bc1\u4e66\u9a8c\u8bc1\u7b49\uff09 */\n.hint {\n    display: flex;\n    align-items: flex-start;\n    gap: 6px;\n    margin: 0;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.hint .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 2px;\n    color: var(--faint);\n}\n\n/* \u8ba4\u8bc1\uff08\u53ef\u9009\uff09\u5206\u7ec4\u5757 */\n.auth-box {\n    display: flex;\n    flex-direction: column;\n    gap: 12px;\n    padding: 14px;\n    border: 1px solid var(--line);\n    border-radius: 13px;\n    background: var(--surface-2);\n}\n\n.grid-2 {\n    display: grid;\n    grid-template-columns: 1fr 1fr;\n    gap: 12px;\n}\n\n.pass-wrap {\n    position: relative;\n}\n\n.pass-wrap .input {\n    padding-right: 42px;\n}\n\n.eye-btn {\n    position: absolute;\n    top: 50%;\n    right: 4px;\n    display: grid;\n    place-items: center;\n    width: 34px;\n    height: 34px;\n    padding: 0;\n    border: 0;\n    border-radius: 8px;\n    background: transparent;\n    color: var(--muted);\n    cursor: pointer;\n    transform: translateY(-50%);\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.eye-btn:hover {\n    background: var(--surface-3);\n    color: var(--ink);\n}\n\n.eye-btn .icon {\n    width: 17px;\n    height: 17px;\n}\n\n.auth-note {\n    display: flex;\n    align-items: flex-start;\n    gap: 6px;\n    margin: 0;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.auth-note .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 2px;\n    color: var(--faint);\n}\n\n/* \u8868\u5355\u7ea7\u9519\u8bef */\n.chain-error {\n    margin: 0;\n    color: var(--danger-text);\n    font-size: 11.5px;\n    font-weight: 600;\n    line-height: 1.5;\n}\n\n/* \u4e09\u6bb5\u843d\u8868\u5355\u4e4b\u540e\u7684\u6574\u8868\u5355\u9519\u8bef\uff08\u4e0e form-body \u4e4b\u95f4\u7559\u51fa\u884c\u8ddd\uff09 */\n.form-body + .chain-error {\n    margin-top: 12px;\n}\n\n/* \u9a8c\u8bc1\u7ed3\u679c\u6761\uff1a\u72ec\u5360\u4e00\u884c\uff0c\u4f4d\u4e8e\u64cd\u4f5c\u680f\u6b63\u4e0a\u65b9 */\n.chain-check-result {\n    display: flex;\n    align-items: flex-start;\n    gap: 8px;\n    margin: 16px 0 0;\n    padding: 9px 12px;\n    border: 1px solid transparent;\n    border-radius: 10px;\n    font-size: 12px;\n    line-height: 1.5;\n    word-break: break-word;\n}\n\n.chain-check-result .icon {\n    width: 15px;\n    height: 15px;\n    margin-top: 1px;\n}\n\n.chain-check-result.is-wait {\n    border-color: var(--line);\n    color: var(--muted);\n    background: var(--surface-2);\n}\n\n.chain-check-result.is-ok {\n    color: var(--ok-text);\n    background: var(--ok-soft);\n}\n\n.chain-check-result.is-fail {\n    border-color: var(--danger-line);\n    color: var(--danger-text);\n    background: var(--danger-soft);\n}\n\n/* \u5e95\u90e8\u64cd\u4f5c\u680f\uff1a\u4e0a\u8fb9\u6846\u5206\u9694\uff0c\u5de6\u6b21\u8981 / \u53f3\u4e3b */\n.form-footer {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 10px;\n    flex-wrap: wrap;\n    margin-top: 18px;\n    padding-top: 16px;\n    border-top: 1px solid var(--line);\n}\n\n.form-footer .btn-primary {\n    min-width: 96px;\n}\n\n/* ---------- 12.4 CM \u4ee3\u7406\u6c60 ---------- */\n\n.cm-toolbar {\n    display: flex;\n    align-items: flex-end;\n    gap: 10px;\n    flex-wrap: wrap;\n}\n\n.cm-region {\n    display: flex;\n    flex: 1 1 200px;\n    flex-direction: column;\n    gap: 6px;\n    min-width: 0;\n}\n\n.select-wrap {\n    position: relative;\n}\n\n.select-wrap select {\n    -webkit-appearance: none;\n    appearance: none;\n    width: 100%;\n    height: 42px;\n    padding: 0 34px 0 12px;\n    border: 1px solid var(--line-strong);\n    border-radius: 10px;\n    background: var(--bg);\n    color: var(--ink);\n    font-family: inherit;\n    font-size: 13px;\n    cursor: pointer;\n    outline: none;\n    transition: border-color 0.15s ease, box-shadow 0.15s ease;\n}\n\n.select-wrap select:focus {\n    border-color: var(--accent);\n    box-shadow: 0 0 0 3px var(--accent-soft);\n}\n\n.select-wrap select.is-placeholder {\n    color: var(--faint);\n}\n\n.select-wrap select:disabled {\n    opacity: 0.6;\n    cursor: not-allowed;\n}\n\n.select-wrap .uc-chevron {\n    right: 10px;\n}\n\n.cm-note {\n    display: flex;\n    align-items: flex-start;\n    gap: 6px;\n    margin: 8px 0 0;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.cm-note .icon {\n    width: 14px;\n    height: 14px;\n    margin-top: 2px;\n    flex: none;\n    color: var(--faint);\n}\n\n.cm-subbar {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 8px 12px;\n    flex-wrap: wrap;\n    margin-top: 12px;\n}\n\n.cm-subbar-left {\n    display: flex;\n    align-items: center;\n    gap: 6px 14px;\n    flex-wrap: wrap;\n}\n\n.check-inline {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    color: var(--muted);\n    font-size: 12px;\n    font-weight: 600;\n    cursor: pointer;\n    user-select: none;\n}\n\n.check-inline input {\n    width: 15px;\n    height: 15px;\n    margin: 0;\n    accent-color: var(--accent);\n}\n\n.cm-count {\n    display: inline-flex;\n    align-items: center;\n    height: 22px;\n    padding: 0 8px;\n    border-radius: 999px;\n    background: var(--surface-2);\n    color: var(--muted);\n    font-size: 11px;\n    font-weight: 650;\n    white-space: nowrap;\n}\n\n/* \u672a\u9009\u5730\u533a\u65f6\u7684\u5f15\u5bfc\u7a7a\u6001\uff08\u5e26\u56fe\u6807\u5e95\u5757\uff09 */\n.cm-empty {\n    display: flex;\n    flex-direction: column;\n    align-items: center;\n    gap: 4px;\n    margin-top: 12px;\n    padding: 26px 14px;\n    border: 1px dashed var(--line-strong);\n    border-radius: 12px;\n    background: var(--surface-2);\n    text-align: center;\n}\n\n.cm-empty-ico {\n    display: grid;\n    place-items: center;\n    width: 38px;\n    height: 38px;\n    margin-bottom: 4px;\n    border-radius: 11px;\n    background: var(--surface-3);\n    color: var(--faint);\n}\n\n.cm-empty-ico .icon {\n    width: 19px;\n    height: 19px;\n}\n\n.cm-empty-title {\n    margin: 0;\n    color: var(--ink-2);\n    font-size: 12.5px;\n    font-weight: 650;\n}\n\n.cm-empty-desc {\n    margin: 0;\n    color: var(--muted);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n.cm-list {\n    display: flex;\n    flex-direction: column;\n    gap: 8px;\n    margin-top: 12px;\n    max-height: 352px;\n    overflow-y: auto;\n    padding-right: 2px;\n}\n\n.cm-item {\n    display: flex;\n    align-items: center;\n    gap: 10px;\n    padding: 10px 12px;\n    border: 1px solid var(--line);\n    border-radius: 12px;\n    background: var(--surface-2);\n    transition: border-color 0.15s ease, background 0.15s ease, opacity 0.15s ease;\n}\n\n.cm-item.is-ok {\n    border-color: var(--line-strong);\n    background: var(--surface);\n}\n\n.cm-item.is-testing {\n    background: var(--surface);\n}\n\n.cm-item.is-dim {\n    opacity: 0.68;\n}\n\n.cm-item.is-added {\n    border-color: var(--line);\n    background: var(--surface-2);\n    opacity: 0.82;\n}\n\n/* \u53cc\u5b57\u6bcd\u56fd\u5bb6\u7801\u5fbd\u6807\uff08\u53d6\u4e0d\u5230\u4ee3\u7801\u65f6\u964d\u7ea7\u4fdd\u7559\u539f emoji\uff0c\u89c1 .is-emoji\uff09 */\n.cm-flag {\n    display: grid;\n    place-items: center;\n    flex: none;\n    width: 30px;\n    height: 30px;\n    border: 1px solid var(--line);\n    border-radius: 8px;\n    background: var(--surface-3);\n    color: var(--ink-2);\n    font-family: var(--font-mono);\n    font-size: 10px;\n    font-weight: 700;\n    letter-spacing: 0.03em;\n}\n\n.cm-flag.is-emoji {\n    font-family: var(--font);\n    font-size: 14px;\n    font-weight: 400;\n    letter-spacing: 0;\n}\n\n.cm-main {\n    display: flex;\n    flex: 1;\n    flex-direction: column;\n    gap: 3px;\n    min-width: 0;\n}\n\n.cm-title {\n    display: flex;\n    align-items: center;\n    gap: 6px 7px;\n    flex-wrap: wrap;\n    min-width: 0;\n}\n\n.cm-country {\n    color: var(--ink);\n    font-size: 13px;\n    font-weight: 650;\n    line-height: 1.4;\n}\n\n.cm-proto {\n    display: inline-flex;\n    align-items: center;\n    height: 17px;\n    padding: 0 5px;\n    border-radius: 4px;\n    background: var(--accent-soft);\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 9.5px;\n    font-weight: 700;\n    letter-spacing: 0.04em;\n}\n\n/* \u6761\u76ee\u7b2c\u4e8c\u884c\uff1a\u843d\u5730 IP \u80f6\u56ca / \u4e09\u6001\u5360\u4f4d\uff08\u4e0d\u518d\u5c55\u793a\u4ee3\u7406\u5730\u5740\uff09 */\n.cm-ip-row {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n    flex-wrap: wrap;\n    min-width: 0;\n    margin-top: 1px;\n}\n\n.cm-state-text {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n}\n\n.cm-ip-row .ip-pill {\n    height: 24px;\n}\n\n.cm-add {\n    flex: none;\n    min-height: 32px;\n    padding: 0 12px;\n    font-size: 12px;\n}\n\n.cm-add .icon {\n    width: 13px;\n    height: 13px;\n}\n\n/* \u5df2\u6dfb\u52a0\u5b8c\u6210\u6001\uff1aok \u5e95\u8272 + \u52fe\u9009\u56fe\u6807\uff0c\u7981\u7528\u70b9\u51fb */\n.cm-add.is-added {\n    border-color: transparent;\n    background: var(--ok-soft);\n    color: var(--ok-text);\n    opacity: 1;\n    cursor: default;\n    box-shadow: none;\n}\n\n/* \u52a0\u8f7d\u9aa8\u67b6\u5c4f\uff08\u52a0\u8f7d\u4e2d\u6e32\u67d3 3 \u6761\uff0caria-hidden\uff09 */\n.cm-skel {\n    display: flex;\n    align-items: center;\n    gap: 10px;\n    padding: 10px 12px;\n    border: 1px solid var(--line);\n    border-radius: 12px;\n    background: var(--surface-2);\n}\n\n.sk-flag,\n.sk-line,\n.sk-btn {\n    background: linear-gradient(90deg, var(--surface-3) 25%, var(--surface) 37%, var(--surface-3) 63%);\n    background-size: 400% 100%;\n    animation: cmShimmer 1.4s ease infinite;\n}\n\n.sk-flag {\n    width: 30px;\n    height: 30px;\n    flex: none;\n    border-radius: 8px;\n}\n\n.sk-main {\n    display: flex;\n    flex: 1;\n    flex-direction: column;\n    gap: 6px;\n    min-width: 0;\n}\n\n.sk-line {\n    height: 10px;\n    border-radius: 4px;\n}\n\n.sk-line.w60 {\n    width: 60%;\n}\n\n.sk-line.w40 {\n    width: 40%;\n}\n\n.sk-btn {\n    width: 56px;\n    height: 30px;\n    flex: none;\n    border-radius: 9px;\n}\n\n@keyframes cmShimmer {\n    0% { background-position: 100% 0; }\n    100% { background-position: 0 0; }\n}\n\n/* CM \u5217\u8868\u5185\u7684\u7a7a\u6001 / \u63d0\u793a\u6587\u6848\uff08\u65e0\u53ef\u89c1\u6761\u76ee\u65f6\u7531\u811a\u672c\u63d2\u5165\uff09 */\n.cm-list-hint {\n    margin: 0;\n    padding: 18px 12px;\n    border: 1px dashed var(--line-strong);\n    border-radius: 12px;\n    color: var(--muted);\n    font-size: 12.5px;\n    text-align: center;\n}\n\n/* \u89c6\u89c9\u9690\u85cf\uff08\u4ec5\u7ed9\u534f\u8bae / \u670d\u52a1\u5668 / \u7aef\u53e3\u8865\u8bed\u4e49 label\uff09 */\n.sr-only {\n    position: absolute;\n    width: 1px;\n    height: 1px;\n    margin: -1px;\n    padding: 0;\n    overflow: hidden;\n    border: 0;\n    clip: rect(0 0 0 0);\n    white-space: nowrap;\n}\n\n/* ---------- 12.5 \u54cd\u5e94\u5f0f ---------- */\n\n/* \u4e0e WARP \u51ed\u8bc1 .cred-list \u540c\u65ad\u70b9\uff1a\u2264860 \u94fe\u5f0f\u5217\u8868\u56de\u5230\u5355\u5217\uff08\u5fc5\u987b\u5199\u5728\u7b2c 12 \u8282 .chain-list \u4e4b\u540e\uff09 */\n@media (max-width: 860px) {\n    .chain-list {\n        grid-template-columns: minmax(0, 1fr);\n    }\n}\n\n/* \u79fb\u52a8\u7aef\u5e03\u5c40\uff08\u5bf9\u5e94\u8bbe\u8ba1\u7a3f\u5bb9\u5668\u67e5\u8be2 660px\uff09\uff1a\u5361\u7247\u6309\u94ae\u653e\u5927\u5230 36px \u89e6\u63a7\u76ee\u6807\u3001\u624b\u67c4 30\u00d744\u3001\n   \u72b6\u6001\u7ec4\u6574\u7ec4\u8d34\u53f3\uff1b\u5f39\u7a97\u9875\u7b7e\u4e0e\u8868\u5355\u540c\u6b65\u6536\u7a84 */\n@media (max-width: 660px) {\n    #chain-panel {\n        padding: 16px;\n        border-radius: 16px;\n    }\n\n    /* \u5934\u90e8\u6362\u884c\u53ea\u4f5c\u7528\u4e8e\u94fe\u5f0f\u7ba1\u7406\u9762\u677f\uff1a\u6309\u94ae\u7ec4\u72ec\u5360\u4e00\u884c\uff0c\u526f\u6807\u9898\u4e0d\u518d\u88ab\u538b\u7f29\uff1b\n       \u5176\u5b83\u9762\u677f\u7684 .panel-head \u4e0d\u53d7\u5f71\u54cd */\n    #chain-panel .panel-head {\n        flex-wrap: wrap;\n        margin-bottom: 12px;\n    }\n\n    #chain-panel .chain-head-actions {\n        width: 100%;\n        justify-content: stretch;\n    }\n\n    #chain-panel .chain-head-actions .btn {\n        flex: 1 1 0;\n        min-width: 0;\n        min-height: 42px;\n    }\n\n    #chain-panel .panel-icon {\n        width: 34px;\n        height: 34px;\n        border-radius: 10px;\n    }\n\n    #chain-panel .panel-title h2 {\n        font-size: 15px;\n    }\n\n    .tip-desktop {\n        display: none;\n    }\n\n    .tip-touch {\n        display: inline;\n    }\n\n    .chain-list {\n        grid-template-columns: minmax(0, 1fr);\n        gap: 10px;\n    }\n\n    .chain-card {\n        padding: 11px 12px;\n        gap: 8px 8px;\n    }\n\n    .chain-drag {\n        width: 30px;\n        height: 44px;\n        margin: 0 -6px 0 -6px;\n    }\n\n    .chain-drag svg {\n        width: 17px;\n        height: 17px;\n    }\n\n    .proto-tile {\n        width: 54px;\n        height: 36px;\n        font-size: 9.5px;\n    }\n\n    .chain-card-body {\n        flex-basis: 140px;\n    }\n\n    .chain-card-top {\n        gap: 5px;\n    }\n\n    .chain-name {\n        font-size: 13px;\n    }\n\n    .ip-pill {\n        height: 30px;\n        padding: 0 8px;\n        gap: 4px;\n    }\n\n    .ip-pill-k {\n        font-size: 10px;\n    }\n\n    .ip-pill-v {\n        font-size: 12px;\n    }\n\n    .ip-pill-copy {\n        width: 12px;\n        height: 12px;\n    }\n\n    .ip-empty {\n        height: 30px;\n    }\n\n    .ip-geo {\n        font-size: 11px;\n    }\n\n    .ip-geo .geo-cc {\n        display: none;\n    }\n\n    /* \u7a84\u5c4f\uff1a\u72b6\u6001\u4e0e\u64cd\u4f5c\u6574\u7ec4\u72ec\u5360\u4e00\u884c\u5e76\u8d34\u53f3\u5bf9\u9f50 */\n    .chain-side {\n        flex-basis: 100%;\n        justify-content: flex-end;\n        gap: 6px;\n    }\n\n    .chain-side .mini-btn {\n        height: 36px;\n        min-width: 68px;\n        padding: 0 12px;\n        font-size: 12px;\n    }\n\n    .chain-side .mini-btn .icon {\n        width: 14px;\n        height: 14px;\n    }\n\n    .chain-side .chain-status {\n        min-height: 28px;\n    }\n\n    .chain-order-tip {\n        font-size: 11px;\n    }\n\n    /* \u5f39\u7a97\uff08\u4fdd\u7559\u5168\u5c40\u5e95\u90e8\u62bd\u5c49\u7684\u5706\u89d2\u4e0e\u5b89\u5168\u533a\u7559\u767d\uff0c\u4ec5\u6536\u7a84\u5185\u8fb9\u8ddd\uff09 */\n    .modal.modal-chain {\n        padding: 16px 16px calc(16px + env(safe-area-inset-bottom));\n    }\n\n    .modal.modal-chain .modal-title {\n        font-size: 17px;\n    }\n\n    .modal.modal-chain .modal-icon {\n        width: 38px;\n        height: 38px;\n        border-radius: 11px;\n    }\n\n    .mode-tabs {\n        gap: 4px;\n        padding: 4px;\n        border-radius: 12px;\n        margin-bottom: 14px;\n    }\n\n    .mode-tab {\n        gap: 8px;\n        padding: 7px 8px;\n        min-height: 52px;\n    }\n\n    .mode-tab-ico {\n        width: 30px;\n        height: 30px;\n        border-radius: 8px;\n    }\n\n    .mode-tab-ico .icon {\n        width: 16px;\n        height: 16px;\n    }\n\n    .mode-tab-name {\n        font-size: 12.5px;\n    }\n\n    .mode-tab-sub {\n        font-size: 10px;\n    }\n\n    .grid-2 {\n        grid-template-columns: 1fr;\n    }\n\n    /* \u7a84\u5c4f\u5730\u5740\u6761\uff1a\u534f\u8bae\u72ec\u5360\u4e00\u884c\u5e76\u62c9\u6ee1\u5bbd\u5ea6\uff0chost : port \u6574\u4f53\u6362\u884c\uff0c:// \u88c5\u9970\u9690\u85cf */\n    .url-composer {\n        flex-wrap: wrap;\n        row-gap: 8px;\n    }\n\n    .url-composer .uc-sep {\n        display: none;\n    }\n\n    .url-composer .uc-proto {\n        width: 100%;\n    }\n\n    .url-composer .uc-addr {\n        flex: 1 1 100%;\n    }\n\n    .form-body {\n        gap: 15px;\n    }\n\n    .form-footer {\n        margin-top: 14px;\n        padding-top: 14px;\n    }\n\n    .modal.modal-chain .form-footer .btn {\n        flex: 1 1 0;\n        min-height: 44px;\n    }\n\n    .cm-item {\n        gap: 8px;\n        padding: 10px;\n    }\n\n    .cm-flag {\n        width: 28px;\n        height: 28px;\n    }\n\n    .cm-add {\n        min-height: 36px;\n        padding: 0 10px;\n    }\n\n    .cm-list {\n        max-height: 320px;\n    }\n\n    .cm-toolbar {\n        align-items: stretch;\n    }\n\n    .cm-toolbar .btn {\n        min-height: 42px;\n    }\n\n    .cm-empty {\n        margin-top: 10px;\n        padding: 20px 12px;\n    }\n}\n\n/* \u6781\u7a84\u5c4f\uff08\u2264380px\uff09\uff1a\u9875\u7b7e\u53ea\u7559\u4e3b\u6807\u9898\uff0cHUD \u8282\u70b9\u540d\u6536\u7a84 */\n@media (max-width: 380px) {\n    .mode-tab-sub {\n        display: none;\n    }\n\n    .mode-tab {\n        min-height: 46px;\n    }\n\n    .hud-name {\n        max-width: 110px;\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 13. \u5173\u4e8e\u4e0e\u7248\u672c\u5347\u7ea7\u5f39\u7a97\uff08\u542b\u540c\u4e00\u6d6e\u5c42\u5185\u7684\u66f4\u65b0\u65e5\u5fd7\u89c6\u56fe\uff09\n *     \u89c6\u89c9\u57fa\u7ebf\uff1a.workbuddy/design/version-about.html\n *     \u4ec5\u5f15\u7528\u65e2\u6709 design tokens\uff1b\u906e\u7f69\u6cbf\u7528\u5168\u5c40 .modal-backdrop \u89c4\u5219\n * -------------------------------------------------------------------------- */\n\n.modal.vm-modal {\n    width: min(520px, 100%);\n    padding: 24px 26px 18px;\n    overflow-y: auto;\n    overflow-x: hidden;\n}\n\n/* \u5f39\u7a97\u5185\u80f6\u56ca\u6bd4\u5168\u5c40 .chip\uff0826px\uff09\u7d27\u51d1\uff0c\u5bf9\u9f50\u8bbe\u8ba1\u7a3f 21px \u89c4\u683c */\n.vm-modal .chip {\n    min-height: 21px;\n    padding: 1px 8px;\n    gap: 5px;\n    font-size: 11px;\n}\n\n.vm-modal .chip-dot {\n    width: 5px;\n    height: 5px;\n}\n\n.vm-modal .chip.is-info {\n    color: var(--info-text);\n    background: var(--info-soft);\n}\n\n.vm-compare .chip.is-muted {\n    background: var(--surface-3);\n}\n\n/* \u5934\u90e8 */\n.vm-head {\n    display: flex;\n    align-items: center;\n    gap: 13px;\n    margin-bottom: 16px;\n    padding-bottom: 15px;\n    padding-right: 32px;\n    border-bottom: 1px solid var(--line);\n}\n\n.vm-brand-tile {\n    position: relative;\n    width: 44px;\n    height: 44px;\n    flex: none;\n    display: grid;\n    place-items: center;\n    border-radius: 12px;\n    background: var(--brand-tile-bg);\n    color: var(--brand-tile-fg);\n    box-shadow: var(--shadow-sm);\n    overflow: hidden;\n}\n\n.vm-brand-tile::after {\n    content: \"\";\n    position: absolute;\n    right: -7px;\n    top: -7px;\n    width: 17px;\n    height: 17px;\n    border-radius: 50%;\n    background: var(--accent);\n}\n\n.vm-brand-tile .icon {\n    width: 21px;\n    height: 21px;\n    position: relative;\n    z-index: 1;\n}\n\n.vm-head-text {\n    flex: 1;\n    min-width: 0;\n}\n\n.vm-title {\n    margin: 0;\n    color: var(--ink);\n    font-size: 18px;\n    font-weight: 720;\n    line-height: 1.35;\n    letter-spacing: -0.015em;\n}\n\n.vm-title .mono-brand {\n    font-family: var(--font-mono);\n    font-size: 17px;\n    letter-spacing: -0.02em;\n}\n\n.vm-sub {\n    margin: 3px 0 0;\n    color: var(--muted);\n    font-size: 12px;\n    line-height: 1.4;\n}\n\n/* \u7248\u672c\u5bf9\u6bd4\u5361\uff1a\u84dd\u56fe\u7f51\u683c\u5e95\u7eb9 + \u5de6\u4fa7 3px \u72b6\u6001\u8272\u7f18 */\n.vm-compare {\n    margin: 0 0 16px;\n    padding: 14px 16px 12px;\n    border: 1px solid var(--line);\n    border-left: 3px solid var(--line-strong);\n    border-radius: 14px;\n    background-color: var(--surface-2);\n    background-image:\n        linear-gradient(var(--grid-line) 1px, transparent 1px),\n        linear-gradient(90deg, var(--grid-line) 1px, transparent 1px);\n    background-size: 16px 16px;\n}\n\n.vm-compare.state-outdated {\n    border-left-color: var(--warn);\n}\n\n.vm-compare.state-latest {\n    border-left-color: var(--ok);\n}\n\n.vm-compare.state-preview {\n    border-left-color: var(--info);\n}\n\n.vm-compare.state-loading {\n    border-left-color: var(--accent);\n}\n\n.vm-compare.state-error {\n    border-left-color: var(--line-strong);\n}\n\n.vm-compare-grid {\n    display: grid;\n    grid-template-columns: minmax(0, 1fr) 24px minmax(0, 1fr);\n    align-items: center;\n    gap: 8px;\n}\n\n.vm-ver-line {\n    display: flex;\n    flex-direction: column;\n    align-items: flex-start;\n    gap: 7px;\n    min-width: 0;\n}\n\n.vm-ver-kline {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 6px 8px;\n    min-height: 21px;\n}\n\n.vm-ver-k {\n    font-size: 12px;\n    color: var(--muted);\n    line-height: 1.3;\n}\n\n.vm-ver-v {\n    font-family: var(--font-mono);\n    font-size: 14.5px;\n    font-weight: 700;\n    font-variant-numeric: tabular-nums;\n    letter-spacing: -0.02em;\n    color: var(--ink);\n    line-height: 1.3;\n    white-space: nowrap;\n}\n\n.vm-ver-arrow {\n    display: grid;\n    place-items: center;\n    color: var(--faint);\n}\n\n.vm-ver-arrow .icon {\n    width: 17px;\n    height: 17px;\n}\n\n.vm-hint {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    margin-top: 12px;\n    padding-top: 10px;\n    border-top: 1px dashed var(--line);\n    color: var(--ink-2);\n    font-size: 12.5px;\n    line-height: 1.5;\n}\n\n.vm-hint .icon {\n    width: 15px;\n    height: 15px;\n    margin-top: 1px;\n    flex: none;\n}\n\n.vm-hint.is-ok .icon {\n    color: var(--ok-text);\n}\n\n.vm-hint.is-warn .icon {\n    color: var(--warn-text);\n}\n\n.vm-hint.is-info .icon {\n    color: var(--info-text);\n}\n\n.vm-hint.is-muted .icon {\n    color: var(--faint);\n}\n\n.vm-inline-btn {\n    border: 0;\n    background: none;\n    padding: 0 0 0 6px;\n    color: var(--accent);\n    font-size: 12.5px;\n    font-weight: 600;\n    text-decoration: underline;\n    text-underline-offset: 3px;\n    cursor: pointer;\n}\n\n.vm-inline-btn:hover {\n    color: var(--accent-strong);\n}\n\n.vm-skel {\n    display: inline-block;\n    height: 18px;\n    width: 168px;\n    max-width: 100%;\n    border-radius: 5px;\n    background: var(--surface-3);\n    animation: vm-pulse 1.2s ease-in-out infinite;\n}\n\n@keyframes vm-pulse {\n    0%, 100% {\n        opacity: 0.55;\n    }\n\n    50% {\n        opacity: 1;\n    }\n}\n\n/* \u5347\u7ea7\u65b9\u5f0f\uff1a\u56fe\u6807\u5757 + \u6807\u9898/\u526f\u6807\u9898 + \u7eaf CSS \u53f3\u7bad\u5934 */\n.vm-label {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    margin: 0 0 10px;\n    font-size: 12.5px;\n    font-weight: 650;\n    color: var(--ink-2);\n}\n\n.vm-deploy-list {\n    display: flex;\n    flex-direction: column;\n    gap: 8px;\n}\n\n.vm-deploy-item {\n    display: flex;\n    align-items: center;\n    gap: 12px;\n    width: 100%;\n    padding: 11px 14px;\n    border: 1px solid var(--line);\n    border-radius: 13px;\n    background: var(--surface-2);\n    color: var(--ink);\n    font: inherit;\n    text-align: left;\n    cursor: pointer;\n    transition: background 0.16s ease, border-color 0.16s ease, opacity 0.16s ease;\n}\n\n.vm-deploy-item:hover:not(:disabled) {\n    background: var(--surface-3);\n    border-color: var(--line-strong);\n}\n\n.vm-deploy-item:disabled {\n    opacity: 0.65;\n    cursor: progress;\n}\n\n.vm-deploy-ic {\n    flex: 0 0 34px;\n    width: 34px;\n    height: 34px;\n    border-radius: 10px;\n    display: grid;\n    place-items: center;\n    color: var(--accent);\n    background: var(--accent-soft);\n    border: 1px solid var(--accent-softer);\n}\n\n.vm-deploy-ic .icon {\n    width: 17px;\n    height: 17px;\n}\n\n.vm-deploy-item.is-done .vm-deploy-ic,\n.vm-deploy-item.is-copied .vm-deploy-ic {\n    color: var(--ok-text);\n    background: var(--ok-soft);\n}\n\n.vm-deploy-tx {\n    display: flex;\n    flex-direction: column;\n    gap: 2px;\n    min-width: 0;\n    flex: 1;\n}\n\n.vm-deploy-tx b {\n    font-size: 13.5px;\n    font-weight: 700;\n    line-height: 1.3;\n    color: var(--ink);\n}\n\n.vm-deploy-tx small {\n    font-size: 11.5px;\n    color: var(--muted);\n    line-height: 1.4;\n}\n\n.vm-chevron {\n    flex: 0 0 8px;\n    width: 8px;\n    height: 8px;\n    margin-right: 3px;\n    border-right: 1.7px solid var(--faint);\n    border-top: 1.7px solid var(--faint);\n    transform: rotate(45deg);\n    opacity: 0.65;\n    transition: transform 0.16s ease, border-color 0.16s ease;\n}\n\n.vm-deploy-item:hover:not(:disabled) .vm-chevron {\n    border-color: var(--accent);\n    opacity: 1;\n    transform: rotate(45deg) translate(2px, -2px);\n}\n\n/* \u5e95\u90e8\uff1a\u5de6\u6587\u5b57\u94fe + \u53f3\u666e\u901a\u5173\u95ed\u6309\u94ae */\n.vm-foot {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 12px;\n    margin-top: 16px;\n    padding-top: 13px;\n    border-top: 1px solid var(--line);\n}\n\n.vm-foot-link {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    margin-left: -6px;\n    padding: 6px 8px;\n    border: 0;\n    border-radius: 8px;\n    background: transparent;\n    color: var(--ink-2);\n    font-size: 12.5px;\n    font-weight: 600;\n    cursor: pointer;\n}\n\n.vm-foot-link .icon {\n    width: 15px;\n    height: 15px;\n    color: var(--accent);\n}\n\n.vm-foot-link:hover {\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n/* \u66f4\u65b0\u65e5\u5fd7\u89c6\u56fe */\n.vm-cl-legend {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 8px;\n    margin-bottom: 12px;\n}\n\n.vm-legend-btn {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    min-height: 28px;\n    padding: 3px 10px;\n    border: 1px solid var(--line);\n    border-radius: 999px;\n    background: var(--surface-2);\n    color: var(--ink-2);\n    font-size: 11.5px;\n    font-weight: 600;\n    cursor: pointer;\n}\n\n.vm-legend-btn:hover:not(:disabled) {\n    border-color: var(--line-strong);\n    background: var(--surface-3);\n}\n\n.vm-legend-btn:disabled {\n    opacity: 0.45;\n    cursor: not-allowed;\n}\n\n.vm-legend-btn i {\n    width: 7px;\n    height: 7px;\n    border-radius: 50%;\n    background: var(--accent);\n}\n\n.vm-legend-btn[data-jump=\"current\"] i {\n    background: var(--ok);\n}\n\n.vm-legend-btn .icon {\n    width: 12px;\n    height: 12px;\n}\n\n.vm-legend-note {\n    margin-left: auto;\n    color: var(--faint);\n    font-size: 11px;\n}\n\n.vm-cl-box {\n    border: 1px solid var(--line);\n    border-radius: 14px;\n    background: var(--surface-2);\n    overflow: hidden;\n}\n\n.vm-cl-scroll {\n    max-height: 336px;\n    overflow-y: auto;\n    padding: 14px 16px 12px 20px;\n    scrollbar-width: thin;\n    scrollbar-color: var(--line-strong) transparent;\n}\n\n.vm-cl-scroll::-webkit-scrollbar {\n    width: 6px;\n}\n\n.vm-cl-scroll::-webkit-scrollbar-thumb {\n    background: var(--line-strong);\n    border-radius: 3px;\n}\n\n.vm-cl-item {\n    position: relative;\n    padding: 0 0 16px 18px;\n    border-left: 1px solid var(--line-strong);\n    margin-left: 5px;\n    transition: background 0.3s ease;\n}\n\n.vm-cl-item:last-child {\n    border-left-color: transparent;\n    padding-bottom: 2px;\n}\n\n.vm-cl-item::before {\n    content: \"\";\n    position: absolute;\n    left: -5px;\n    top: 5px;\n    width: 9px;\n    height: 9px;\n    border-radius: 50%;\n    background: var(--surface);\n    border: 2px solid var(--line-strong);\n}\n\n.vm-cl-item.is-latest::before {\n    border-color: var(--accent);\n    background: var(--accent);\n}\n\n.vm-cl-item.is-current:not(.is-latest)::before {\n    border-color: var(--ok);\n    background: var(--ok);\n}\n\n.vm-cl-item.is-flash {\n    background: var(--accent-softer);\n    box-shadow: 0 0 0 6px var(--accent-softer);\n}\n\n.vm-cl-row {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 7px 9px;\n    margin-bottom: 8px;\n}\n\n.vm-cl-v {\n    font-family: var(--font-mono);\n    font-size: 13px;\n    font-weight: 700;\n    color: var(--ink);\n    font-variant-numeric: tabular-nums;\n}\n\n.vm-cl-date {\n    font-family: var(--font-mono);\n    font-size: 11px;\n    color: var(--faint);\n}\n\n.vm-cl-chips {\n    margin-left: auto;\n    display: flex;\n    gap: 5px;\n}\n\n.vm-modal .vm-cl-chips .chip {\n    min-height: 20px;\n    padding: 1px 8px;\n    font-size: 10.5px;\n}\n\n.vm-cl-group {\n    margin-top: 8px;\n}\n\n.vm-cl-tag {\n    display: inline-block;\n    padding: 1px 7px;\n    border-radius: 5px;\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 700;\n    line-height: 1.45;\n}\n\n.vm-cl-tag.is-add {\n    background: var(--ok-soft);\n    color: var(--ok-text);\n}\n\n.vm-cl-tag.is-change {\n    background: var(--info-soft);\n    color: var(--info-text);\n}\n\n.vm-cl-tag.is-debug {\n    background: var(--warn-soft);\n    color: var(--warn-text);\n}\n\n.vm-cl-list {\n    list-style: none;\n    margin: 5px 0 0;\n    padding: 0;\n}\n\n.vm-cl-list li {\n    position: relative;\n    padding-left: 12px;\n    font-size: 12.5px;\n    line-height: 1.6;\n    color: var(--ink-2);\n    margin-top: 3px;\n    word-break: break-word;\n}\n\n.vm-cl-list li::before {\n    content: \"\";\n    position: absolute;\n    left: 0;\n    top: 8px;\n    width: 4px;\n    height: 4px;\n    border-radius: 50%;\n    background: var(--line-strong);\n}\n\n.vm-cl-list code {\n    font-family: var(--font-mono);\n    font-size: 11.5px;\n    background: var(--surface-3);\n    color: var(--ink);\n    padding: 1px 5px;\n    border-radius: 4px;\n    word-break: break-all;\n}\n\n/* \u65e5\u5fd7\u76d2\u5185\u7684\u52a0\u8f7d\u4e2d / \u7a7a\u6570\u636e / \u5931\u8d25\u63d0\u793a\u884c */\n.vm-cl-status {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    justify-content: center;\n    gap: 4px;\n    padding: 22px 10px;\n    color: var(--muted);\n    font-size: 12.5px;\n}\n\n.vm-cl-status .icon {\n    width: 14px;\n    height: 14px;\n    color: var(--faint);\n}\n\n/* \u7a84\u5c4f\uff1a\u7248\u672c\u53f7\u4e0a\u4e0b\u6392\u5217\uff0c\u5b8c\u6574 20 \u5b57\u7b26\u4e0d\u6298\u884c\u4e0d\u7701\u7565 */\n@media (max-width: 640px) {\n    /* \u7ebf\u4e0a\u7b2c 10 \u8282\u5bf9 .modal \u505a\u4e86\u5e95\u90e8\u62bd\u5c49\uff0c.modal.vm-modal \u6743\u91cd\u66f4\u9ad8\uff0c\u6b64\u5904\u663e\u5f0f\u8865\u9f50 */\n    .modal.vm-modal {\n        width: 100%;\n        max-height: 88vh;\n        max-height: 88dvh;\n        padding: 20px 18px calc(16px + env(safe-area-inset-bottom));\n        border-radius: 22px 22px 0 0;\n        border-bottom: 0;\n    }\n}\n\n@media (max-width: 440px) {\n    .vm-compare-grid {\n        grid-template-columns: minmax(0, 1fr);\n        gap: 10px;\n    }\n\n    .vm-ver-arrow {\n        display: none;\n    }\n\n    .vm-ver-v {\n        font-size: 13.5px;\n        white-space: nowrap;\n    }\n\n    .vm-skel {\n        width: 100%;\n        max-width: 220px;\n    }\n\n    .vm-cl-date {\n        display: none;\n    }\n\n    .vm-legend-note {\n        flex-basis: 100%;\n        margin-left: 2px;\n    }\n}\n","app.js":"/* =============================================================================\n * WARP.yaml \u00b7 \u8ba2\u9605\u63a7\u5236\u53f0\u903b\u8f91\uff08\u539f\u751f JS\uff0c\u65e0\u6846\u67b6\u3001\u65e0\u6253\u5305\u3001\u96f6\u5916\u90e8\u4f9d\u8d56\uff09\n *\n * \u7ea6\u5b9a\n *   - \u6240\u6709\u8bf7\u6c42\u90fd\u5e26 credentials: \"same-origin\"\uff0c\u9274\u6743\u9760 HttpOnly Cookie\u3002\n *   - \u4efb\u4f55\u63a5\u53e3\u8fd4\u56de 401 \u90fd\u89c6\u4e3a\u4f1a\u8bdd\u5931\u6548\uff1a\u5199\u65e5\u5fd7\u540e\u8df3\u56de\u767b\u5f55\u9875\n *     \uff08\u9875\u811a\u7248\u672c\u53f7\u7528\u7684\u516c\u5f00\u63a5\u53e3 /version \u4e0d\u53c2\u4e0e\u4f1a\u8bdd\u5224\u5b9a\uff0c\u89c1 loadVersion\uff09\u3002\n *   - \u65e5\u5fd7\u7edf\u4e00\u653e state.logs\uff0c\u754c\u9762\u6700\u591a\u4fdd\u7559 300 \u6761\u3002\n *   - \u521d\u59cb\u5316 = \u786e\u8ba4\u5f39\u7a97 \u2192 \u6d41\u7a0b\u5f39\u7a97 \u2192 \u771f\u5b9e\u8c03\u7528 /api/reg\uff08wg \u2192 masque\uff09\u3002\n *   - \u4ee3\u7801\u98ce\u683c\u6cbf\u7528 ES5 \u8bed\u6cd5\uff08\u65e0\u7bad\u5934\u51fd\u6570 / \u65e0\u6a21\u5757\u8bed\u6cd5\uff09\uff0c\u4fbf\u4e8e\u76f4\u63a5\u53cd\u4ee3\u4e0a\u7ebf\u3002\n * ========================================================================== */\n\n(function () {\n    \"use strict\";\n\n    var LOG_MAX = 300;\n    var THEME_KEY = \"warp.theme\";\n    var LAST_INIT_KEY = \"warp.lastInit\";\n    var SVG_NS = \"http://www.w3.org/2000/svg\";\n\n    /* \u521d\u59cb\u5316\u6d41\u7a0b\u53c2\u6570\uff08\u4e0e\u540e\u7aef /api/reg \u7684\u8bed\u4e49\u4fdd\u6301\u4e00\u81f4\uff09 */\n\n    /* \u6d41\u7a0b\u4e24\u6b65\uff1a\u56fa\u5b9a\u987a\u5e8f\uff0c\u8fdb\u5ea6\u951a\u70b9\u4e3a\u6bcf\u6b65\u7ed3\u675f\u65f6\u7684\u767e\u5206\u6bd4 */\n    var PHASES = [\"wg\", \"masque\"];\n    var PHASE_PCT = { wg: 50, masque: 100 };\n    var STEP_LABEL = {\n        wg: \"\u6ce8\u518c WireGuard \u51ed\u8bc1\",\n        masque: \"\u6ce8\u518c MASQUE \u51ed\u8bc1\"\n    };\n\n    var state = {\n        status: null,        // /api/status \u539f\u6837\u6570\u636e\uff08wg / masque \u4e3a\u8131\u654f\u6458\u8981\uff09\n        stats: null,         // /api/stats \u516c\u5f00\u7edf\u8ba1\uff08\u8282\u70b9\u89c4\u6a21\uff09\uff1bnull = \u4fdd\u7559\u9875\u9762\u5185\u7f6e\u9ed8\u8ba4\u503c\n        subUrl: \"\",          // /api/subtoken \u8fd4\u56de\u7684\u771f\u5b9e\u8ba2\u9605\u94fe\u63a5\n        // \u53ea\u7f13\u5b58\u516c\u94a5/\u79c1\u94a5\u4e24\u4e2a\u5b57\u6bb5\uff0c/api/keys \u8fd4\u56de\u7684 token\u3001deviceId \u4e00\u5f8b\u4e0d\u8fdb\u5185\u5b58\n        keys: { wg: null, masque: null },\n        logs: [],\n        running: false,      // \u521d\u59cb\u5316\u6d41\u7a0b\u662f\u5426\u8fd0\u884c\u4e2d\n        activeStep: null,    // \u5f53\u524d\u6b65\u9aa4 id\uff08wg / masque\uff09\n        redirected: false,   // \u5df2\u89e6\u53d1\u8fc7\u4f1a\u8bdd\u5931\u6548\u8df3\u8f6c\uff0c\u907f\u514d\u91cd\u590d\u8df3\u8f6c\n        // \u94fe\u5f0f\u7ba1\u7406\uff08/version \u6784\u5efa\u53f7\u8fbe\u6807\u540e\u624d\u542f\u7528\uff0c\u89c1 enableChainPanel\uff09\n        chain: {\n            enabled: false,\n            version: \"\",\n            build: 0,\n            nodes: [],\n            statuses: {},\n            inflight: {},      // \u5404\u8282\u70b9\u8fdb\u884c\u4e2d\u7684\u6d4b\u8bd5 Promise\uff1a\u540c\u4e00\u8282\u70b9\u91cd\u590d\u89e6\u53d1\u65f6\u590d\u7528\uff0c\u907f\u514d\u5e76\u53d1 /api/check \u4e0e\u7ed3\u679c\u4e92\u76f8\u8986\u76d6\n            itemEls: {},\n            testingAll: false,\n            autoTested: false,  // \u672c\u6b21\u9875\u9762\u751f\u547d\u5468\u671f\u662f\u5426\u5df2\u6267\u884c\u8fc7\u300c\u9996\u6b21\u52a0\u8f7d\u81ea\u52a8\u6d4b\u8bd5\u300d\uff08\u540e\u7eed\u589e\u5220\u89e6\u53d1\u7684\u52a0\u8f7d\u4e0d\u518d\u81ea\u52a8\u6d4b\uff09\n            reordering: false,  // \u62d6\u62fd\u6392\u5e8f\u7684 PATCH \u8fdb\u884c\u4e2d\uff08\u671f\u95f4\u7981\u6b62\u518d\u6b21\u62d6\u62fd\uff09\n            removed: [],        // \u5df2\u5220\u9664\u5f85\u64a4\u56de\u7684\u8282\u70b9\uff1a[{node, index, status, restoring}]\uff0c\u4ec5\u5b58\u5f53\u524d\u9875\u9762\u5185\u5b58\uff08\u5237\u65b0\u5373\u6d88\u5931\uff09\n            confirmDeleteId: \"\",   // \u5df2\u8fdb\u5165\u300c\u786e\u5b9a\u300d\u4e8c\u6b21\u786e\u8ba4\u6001\u7684\u8282\u70b9 id\n            confirmDeleteTimer: 0, // \u4e8c\u6b21\u786e\u8ba4\u81ea\u52a8\u590d\u4f4d\u5b9a\u65f6\u5668\n            modalOpen: false,\n            mode: \"custom\",\n            checkPassed: false,\n            verifying: false,\n            verifyToken: 0,\n            checkToken: \"\",      // \u6700\u8fd1\u4e00\u6b21 /api/check \u6210\u529f\u540e\u670d\u52a1\u7aef\u7b7e\u53d1\u7684\u9a8c\u8bc1\u51ed\u636e\uff08\u514d\u91cd\u590d\u9a8c\u8bc1\uff09\uff0c\u8868\u5355\u53d8\u5316\u5373\u4f5c\u5e9f\n            submitting: false,\n            cmToken: 0,\n            cmLoading: false,\n            cmLoadFailed: false, // \u65e0\u53ef\u9009\u5730\u533a\uff08\u4e09\u6e90\u5168\u5931\u8d25\u6216\u5168\u90e8\u6761\u76ee\u4e0d\u53ef\u89e3\u6790\uff09\uff1a\u663e\u793a\u72b6\u6001\u6587\u6848\u800c\u975e\u300c\u8bf7\u5148\u9009\u5730\u533a\u300d\u5f15\u5bfc\n            cmEntries: [],\n            cmEls: [],\n            cmEmptyEl: null,\n            cmAdding: {},\n            cmOnlyUsable: false,\n            cmRegions: [],\n            cmRegion: \"\"\n        },\n        // \u5173\u4e8e / \u7248\u672c\u5347\u7ea7\u4e0e\u66f4\u65b0\u65e5\u5fd7\u5f39\u7a97\uff1a\u4ec5\u672c\u6b21\u4f1a\u8bdd\u5185\u5b58\u7f13\u5b58\uff08\u4e0d\u5199 localStorage\uff09\n        versionModal: {\n            open: false,\n            view: \"about\",        // about | changelog\n            lastFocus: null,\n            closeTimer: 0,\n            focusTimer: 0,\n            reqSeq: 0,            // \u4e0a\u6e38\u7248\u672c\u68c0\u67e5\u8bf7\u6c42\u5e8f\u53f7\uff1a\u53ea\u8ba9\u6700\u65b0\u4e00\u6b21\u8bf7\u6c42\u6539\u5199\u72b6\u6001\n            currentVersion: \"\",   // \u5f53\u524d\u5b8c\u6574\u7248\u672c\u53f7\uff08\u4e0d\u5e26 v \u524d\u7f00\uff09\n            latestVersion: \"\",    // \u4e0a\u6e38\u6700\u65b0\u5b8c\u6574\u7248\u672c\u53f7\uff08\u4e0d\u5e26 v \u524d\u7f00\uff09\n            workerSource: \"\",     // \u5df2\u6821\u9a8c\u8fc7\u7684\u4e0a\u6e38 _worker.js \u539f\u6587\u7f13\u5b58\uff08\u590d\u5236\u6309\u94ae\u76f4\u63a5\u590d\u7528\uff09\n            checkedAt: 0,         // \u6700\u8fd1\u4e00\u6b21\u6210\u529f\u68c0\u67e5\u65f6\u95f4\u6233\uff08TTL 5 \u5206\u949f\uff09\n            status: \"idle\",       // loading | outdated | latest | preview | error\n            clLoaded: false,      // \u672c\u6b21\u4f1a\u8bdd\u662f\u5426\u5df2\u6210\u529f\u62c9\u53d6\u66f4\u65b0\u65e5\u5fd7\n            clLoading: false,\n            clEntries: [],\n            clFlashTimer: 0,\n            clFlashEl: null,\n            copyResetTimer: 0\n        }\n    };\n\n    /* ------------------------------ DOM \u5f15\u7528 ------------------------------ */\n\n    function $(id) {\n        return document.getElementById(id);\n    }\n\n    var el = {\n        globalStatus: $(\"global-status\"),\n        globalStatusText: $(\"global-status-text\"),\n        btnRefresh: $(\"btn-refresh\"),\n        btnLogout: $(\"btn-logout\"),\n\n        statCredsCard: $(\"stat-creds-card\"),\n        statCredsValue: $(\"stat-creds-value\"),\n        statCredsUnit: $(\"stat-creds-unit\"),\n        statWg: $(\"stat-wg\"),\n        statMasque: $(\"stat-masque\"),\n\n        statSubCard: $(\"stat-sub-card\"),\n        statSubValue: $(\"stat-sub-value\"),\n        statSubText: $(\"stat-sub-text\"),\n        statSubMask: $(\"stat-sub-mask\"),\n\n        statInitCard: $(\"stat-init-card\"),\n        statInitValueWrap: $(\"stat-init-value-wrap\"),\n        statInitValue: $(\"stat-init-value\"),\n        statInitUnit: $(\"stat-init-unit\"),\n        statInitTime: $(\"stat-init-time\"),\n\n        statNodeTotal: $(\"stat-node-total\"),\n        statNodeAwg: $(\"stat-node-awg\"),\n        statNodeH2: $(\"stat-node-h2\"),\n        statNodeH3: $(\"stat-node-h3\"),\n        credWgNodes: $(\"cred-wg-nodes\"),\n        credMasqueNodes: $(\"cred-masque-nodes\"),\n\n        subBadge: $(\"sub-badge\"),\n        subBadgeText: $(\"sub-badge-text\"),\n        subUrl: $(\"sub-url\"),\n        btnCopySub: $(\"btn-copy-sub\"),\n        btnImportClash: $(\"btn-import-clash\"),\n        btnImportShadowrocket: $(\"btn-import-shadowrocket\"),\n        btnResetSub: $(\"btn-reset-sub\"),\n        qrFrame: $(\"qr-frame\"),\n        subQrBox: $(\"sub-qr-box\"),\n        qrCaptionText: $(\"qr-caption-text\"),\n\n        credBadge: $(\"cred-badge\"),\n        credBadgeText: $(\"cred-badge-text\"),\n        credActionNote: $(\"cred-action-note\"),\n        btnInit: $(\"btn-init\"),\n        btnInitIcon: $(\"btn-init-icon\"),\n        btnInitSpinner: $(\"btn-init-spinner\"),\n        btnInitText: $(\"btn-init-text\"),\n\n        logList: $(\"log-list\"),\n        logCount: $(\"log-count\"),\n        btnCopyLogs: $(\"btn-copy-logs\"),\n        btnClearLogs: $(\"btn-clear-logs\"),\n\n        footVersion: $(\"foot-version\"),\n        footVersionText: $(\"foot-version-text\"),\n        footVersionDot: $(\"foot-version-dot\"),\n\n        modalBackdrop: $(\"modal-backdrop\"),\n        modal: $(\"modal\"),\n        modalClose: $(\"modal-close\"),\n        modalIcon: $(\"modal-icon\"),\n        modalIconUse: $(\"modal-icon-use\"),\n        modalKicker: $(\"modal-kicker\"),\n        modalTitle: $(\"modal-title\"),\n        modalDesc: $(\"modal-desc\"),\n        modalImpact: $(\"modal-impact\"),\n        modalImpactTitle: $(\"modal-impact-title\"),\n        modalImpactList: $(\"modal-impact-list\"),\n        modalConsent: $(\"modal-consent\"),\n        modalConsentCheck: $(\"modal-consent-check\"),\n        modalCancel: $(\"modal-cancel\"),\n        modalConfirm: $(\"modal-confirm\"),\n\n        wfBackdrop: $(\"wf-backdrop\"),\n        wfModal: $(\"wf-modal\"),\n        wfTitle: $(\"wf-title\"),\n        wfDesc: $(\"wf-desc\"),\n        wfBadge: $(\"wf-badge\"),\n        wfBadgeText: $(\"wf-badge-text\"),\n        wfClose: $(\"wf-close\"),\n        wfSummary: $(\"wf-summary\"),\n        wfSummaryTitle: $(\"wf-summary-title\"),\n        wfPercent: $(\"wf-percent\"),\n        wfProgress: $(\"wf-progress\"),\n        wfProgressFill: $(\"wf-progress-fill\"),\n        wfStepCount: $(\"wf-step-count\"),\n        wfEstimate: $(\"wf-estimate\"),\n        wfSteps: $(\"wf-steps\"),\n        wfFootNote: $(\"wf-foot-note\"),\n        wfDone: $(\"wf-done\"),\n        wfDoneIcon: $(\"wf-done-icon\"),\n        wfDoneSpinner: $(\"wf-done-spinner\"),\n        wfDoneText: $(\"wf-done-text\"),\n\n        toastRegion: $(\"toast-region\")\n    };\n\n    /* \u4e24\u6b65\u6d41\u7a0b\u6b65\u9aa4\u8282\u70b9\uff08\u6309 data-step \u7d22\u5f15\uff09 */\n    var stepEls = {};\n    (function () {\n        var nodes = el.wfSteps ? el.wfSteps.querySelectorAll(\".wf-step\") : [];\n        for (var i = 0; i < nodes.length; i++) {\n            stepEls[nodes[i].getAttribute(\"data-step\")] = nodes[i];\n        }\n    })();\n\n    /* ------------------------------ \u5c0f\u5de5\u5177 ------------------------------ */\n\n    function pad2(n) {\n        return n < 10 ? \"0\" + n : String(n);\n    }\n\n    function setClass(node, className) {\n        if (node) node.className = className;\n    }\n\n    function fmtClock(ts) {\n        var d = new Date(ts);\n        return pad2(d.getHours()) + \":\" + pad2(d.getMinutes()) + \":\" + pad2(d.getSeconds());\n    }\n\n    function fmtDateTime(ts) {\n        var n = Number(ts);\n        if (!n) return \"\u2014\";\n        var d = new Date(n);\n        return d.getFullYear() + \"-\" + pad2(d.getMonth() + 1) + \"-\" + pad2(d.getDate())\n            + \" \" + pad2(d.getHours()) + \":\" + pad2(d.getMinutes());\n    }\n\n    function fmtHHMM(ts) {\n        var d = new Date(Number(ts));\n        return pad2(d.getHours()) + \":\" + pad2(d.getMinutes());\n    }\n\n    function fmtDate(ts) {\n        var d = new Date(Number(ts));\n        return d.getFullYear() + \"-\" + pad2(d.getMonth() + 1) + \"-\" + pad2(d.getDate());\n    }\n\n    function fmtShort(ts) {\n        var d = new Date(Number(ts));\n        return pad2(d.getMonth() + 1) + \"-\" + pad2(d.getDate())\n            + \" \" + pad2(d.getHours()) + \":\" + pad2(d.getMinutes());\n    }\n\n    /** \u8ba2\u9605\u94fe\u63a5\u91cc\u7684 token \u672b 4 \u4f4d\uff08\u4ec5\u7528\u4e8e\u754c\u9762\u663e\u793a\uff0c\u94fe\u63a5\u672c\u8eab\u4e0d\u8fdb\u65e5\u5fd7\uff09\u3002 */\n    function tokenTail(url) {\n        var idx = String(url || \"\").indexOf(\"token=\");\n        if (idx < 0) return \"\u00b7\u00b7\u00b7\u00b7\";\n        var token = String(url).slice(idx + 6);\n        return token ? token.slice(-4) : \"\u00b7\u00b7\u00b7\u00b7\";\n    }\n\n    /**\n     * \u590d\u5236\u6587\u672c\uff1a\u4f18\u5148 clipboard API\uff0c\u5931\u8d25\u56de\u9000 select + execCommand\u3002\n     * @param {string} textValue\n     * @returns {Promise<boolean>}\n     */\n    async function copyText(textValue) {\n        if (!textValue) return false;\n        try {\n            if (navigator.clipboard && navigator.clipboard.writeText) {\n                await navigator.clipboard.writeText(textValue);\n                return true;\n            }\n        } catch (e) {\n            /* \u843d\u5230\u4e0b\u9762\u7684\u56de\u9000\u5206\u652f */\n        }\n        try {\n            var ta = document.createElement(\"textarea\");\n            ta.value = textValue;\n            ta.setAttribute(\"readonly\", \"readonly\");\n            ta.style.position = \"fixed\";\n            ta.style.top = \"-1000px\";\n            ta.style.left = \"-1000px\";\n            ta.style.opacity = \"0\";\n            document.body.appendChild(ta);\n            ta.select();\n            ta.setSelectionRange(0, textValue.length);\n            var ok = document.execCommand(\"copy\");\n            document.body.removeChild(ta);\n            return !!ok;\n        } catch (e) {\n            return false;\n        }\n    }\n\n    /** \u590d\u5236\u6210\u529f\u540e\u6309\u94ae\u77ed\u6682\u53d8\u4e3a\u300c\u5df2\u590d\u5236\u300d\u3002 */\n    function flashCopied(btn) {\n        if (!btn) return;\n        var use = btn.querySelector(\"svg use\");\n        var span = btn.querySelector(\"span\");\n        var oldHref = use ? use.getAttribute(\"href\") : null;\n        var oldText = span ? span.textContent : null;\n        btn.classList.add(\"is-copied\");\n        if (use) use.setAttribute(\"href\", \"#i-check\");\n        if (span) span.textContent = \"\u5df2\u590d\u5236\";\n        window.setTimeout(function () {\n            btn.classList.remove(\"is-copied\");\n            if (use && oldHref) use.setAttribute(\"href\", oldHref);\n            if (span && oldText !== null) span.textContent = oldText;\n        }, 1300);\n    }\n\n    /* ------------------------------ Toast ------------------------------ */\n\n    var TOAST_ICON = { ok: \"i-check-circle\", err: \"i-alert-circle\", info: \"i-info\" };\n\n    /**\n     * \u53f3\u4e0b\u89d2\u8f7b\u63d0\u793a\uff08\u6700\u591a\u540c\u65f6 3 \u6761\uff0c\u9ed8\u8ba4 3.2 \u79d2\u540e\u81ea\u52a8\u6d88\u5931\uff09\u3002\n     * options.actionText + options.onAction \u53ef\u6302\u4e00\u4e2a\u64cd\u4f5c\u6309\u94ae\uff08\u5982\u6392\u5e8f / \u5220\u9664\u540e\u7684\u300c\u64a4\u9500\u300d\uff09\u3002\n     * @param {string} message \u6587\u6848\n     * @param {\"ok\"|\"err\"|\"info\"} [type]\n     * @param {{actionText?: string, onAction?: Function, duration?: number}} [options]\n     */\n    function toast(message, type, options) {\n        var kind = type === \"err\" || type === \"info\" ? type : \"ok\";\n        var opts = options && typeof options === \"object\" ? options : {};\n        if (!el.toastRegion) return;\n\n        var node = document.createElement(\"div\");\n        node.className = \"toast is-\" + kind;\n        node.setAttribute(\"role\", kind === \"err\" ? \"alert\" : \"status\");\n\n        var svg = document.createElementNS(SVG_NS, \"svg\");\n        svg.setAttribute(\"class\", \"icon\");\n        svg.setAttribute(\"aria-hidden\", \"true\");\n        var use = document.createElementNS(SVG_NS, \"use\");\n        use.setAttribute(\"href\", \"#\" + TOAST_ICON[kind]);\n        svg.appendChild(use);\n\n        var text = document.createElement(\"span\");\n        text.textContent = String(message == null ? \"\" : message);\n\n        node.appendChild(svg);\n        node.appendChild(text);\n\n        var timer = 0;\n        var actionFn = typeof opts.onAction === \"function\" ? opts.onAction : null;\n        if (opts.actionText && actionFn) {\n            var actionBtn = document.createElement(\"button\");\n            actionBtn.type = \"button\";\n            actionBtn.className = \"toast-action\";\n            actionBtn.appendChild(chainIcon(\"i-undo\"));\n            var actionLabel = document.createElement(\"span\");\n            actionLabel.textContent = String(opts.actionText);\n            actionBtn.appendChild(actionLabel);\n            actionBtn.addEventListener(\"click\", function (ev) {\n                if (ev && typeof ev.stopPropagation === \"function\") ev.stopPropagation();\n                window.clearTimeout(timer);\n                if (node.parentNode) node.parentNode.removeChild(node);\n                actionFn();\n            });\n            node.appendChild(actionBtn);\n        }\n\n        el.toastRegion.appendChild(node);\n\n        while (el.toastRegion.children.length > 3) {\n            el.toastRegion.removeChild(el.toastRegion.firstChild);\n        }\n\n        var duration = Number(opts.duration) > 0 ? Number(opts.duration) : 3200;\n        timer = window.setTimeout(function () {\n            node.classList.add(\"is-leaving\");\n            window.setTimeout(function () {\n                if (node.parentNode) node.parentNode.removeChild(node);\n            }, 200);\n        }, duration);\n        node.addEventListener(\"click\", function () {\n            window.clearTimeout(timer);\n            if (node.parentNode) node.parentNode.removeChild(node);\n        });\n    }\n\n    /* ------------------------------ \u65e5\u5fd7 ------------------------------ */\n\n    function logTag(level) {\n        return level === \"ok\" ? \"OK\" : (level === \"err\" ? \"ERR\" : \"INFO\");\n    }\n\n    function buildLogRow(item) {\n        var row = document.createElement(\"div\");\n        row.className = \"log-row\" + (item.level === \"err\" ? \" is-err\" : \"\");\n\n        var time = document.createElement(\"span\");\n        time.className = \"log-time\";\n        time.textContent = fmtClock(item.ts);\n\n        var tag = document.createElement(\"span\");\n        tag.className = \"log-tag is-\" + item.level;\n        tag.textContent = logTag(item.level);\n\n        var msg = document.createElement(\"span\");\n        msg.className = \"log-msg\";\n        msg.textContent = item.msg;\n\n        row.appendChild(time);\n        row.appendChild(tag);\n        row.appendChild(msg);\n        return row;\n    }\n\n    /**\n     * \u8ffd\u52a0\u4e00\u884c\u65e5\u5fd7\uff08\u4fdd\u7559\u6700\u8fd1 LOG_MAX \u6761\uff09\u3002\n     * @param {string} msg \u5185\u5bb9\n     * @param {\"info\"|\"ok\"|\"err\"} [level] \u7ea7\u522b\uff08\u4ec5\u5f71\u54cd\u989c\u8272\uff09\n     */\n    function log(msg, level) {\n        var item = {\n            msg: String(msg == null ? \"\" : msg),\n            level: level === \"ok\" || level === \"err\" ? level : \"info\",\n            ts: Date.now()\n        };\n        state.logs.push(item);\n        if (state.logs.length > LOG_MAX) state.logs.shift();\n\n        if (el.logList) {\n            el.logList.appendChild(buildLogRow(item));\n            while (el.logList.children.length > LOG_MAX) {\n                el.logList.removeChild(el.logList.firstChild);\n            }\n            el.logList.scrollTop = el.logList.scrollHeight;\n        }\n        if (el.logCount) el.logCount.textContent = state.logs.length + \" \u6761\";\n    }\n\n    function copyLogs() {\n        if (!state.logs.length) {\n            toast(\"\u6682\u65e0\u53ef\u590d\u5236\u7684\u65e5\u5fd7\", \"info\");\n            return;\n        }\n        var lines = [];\n        for (var i = 0; i < state.logs.length; i++) {\n            var item = state.logs[i];\n            lines.push(\"[\" + fmtClock(item.ts) + \"] [\" + logTag(item.level) + \"] \" + item.msg);\n        }\n        copyText(lines.join(\"\\n\")).then(function (ok) {\n            if (ok) {\n                toast(\"\u65e5\u5fd7\u5df2\u590d\u5236\", \"ok\");\n                flashCopied(el.btnCopyLogs);\n            } else {\n                toast(\"\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u9009\u62e9\u65e5\u5fd7\u590d\u5236\", \"err\");\n            }\n        });\n    }\n\n    function clearLogs() {\n        state.logs = [];\n        if (el.logList) el.logList.textContent = \"\";\n        if (el.logCount) el.logCount.textContent = \"0 \u6761\";\n        log(\"\u65e5\u5fd7\u5df2\u6e05\u7a7a\", \"info\");\n        toast(\"\u65e5\u5fd7\u5df2\u6e05\u7a7a\", \"info\");\n    }\n\n    /* ------------------------------ \u4e3b\u9898 ------------------------------ */\n\n    function initTheme() {\n        var root = document.documentElement;\n        var media = window.matchMedia ? window.matchMedia(\"(prefers-color-scheme: dark)\") : null;\n\n        function isTheme(v) {\n            return v === \"light\" || v === \"dark\";\n        }\n\n        function readStored() {\n            try {\n                var v = window.localStorage.getItem(THEME_KEY);\n                return isTheme(v) ? v : null;\n            } catch (e) {\n                return null;\n            }\n        }\n\n        function writeStored(theme) {\n            try {\n                window.localStorage.setItem(THEME_KEY, theme);\n            } catch (e) {\n                /* \u9690\u79c1\u6a21\u5f0f / \u7f13\u5b58\u88ab\u7981\u7528\u65f6\u4ec5\u672c\u6b21\u4f1a\u8bdd\u751f\u6548 */\n            }\n        }\n\n        function syncControls(theme) {\n            var next = theme === \"dark\" ? \"light\" : \"dark\";\n            var nextLabel = next === \"dark\" ? \"\u591c\u95f4\u6a21\u5f0f\" : \"\u65e5\u95f4\u6a21\u5f0f\";\n            var buttons = document.querySelectorAll(\"[data-theme-toggle]\");\n            for (var i = 0; i < buttons.length; i++) {\n                var btn = buttons[i];\n                btn.setAttribute(\"aria-label\", \"\u5207\u6362\u5230\" + nextLabel);\n                btn.setAttribute(\"title\", \"\u5207\u6362\u5230\" + nextLabel);\n                var label = btn.querySelector(\"[data-theme-label]\");\n                if (label) label.textContent = nextLabel;\n            }\n        }\n\n        function applyTheme(theme, persist) {\n            if (!isTheme(theme)) return;\n            root.setAttribute(\"data-theme\", theme);\n            root.style.colorScheme = theme;\n            if (persist) writeStored(theme);\n            syncControls(theme);\n        }\n\n        function toggleTheme() {\n            var current = root.getAttribute(\"data-theme\") === \"dark\" ? \"dark\" : \"light\";\n            applyTheme(current === \"dark\" ? \"light\" : \"dark\", true);\n        }\n\n        // \u9996\u6b21\u52a0\u8f7d\uff1a\u7f13\u5b58\u4f18\u5148\uff0c\u6ca1\u6709\u7f13\u5b58\u5219\u8ddf\u968f\u7cfb\u7edf\u5e76\u7acb\u5373\u5199\u5165\u7f13\u5b58\n        var initial = readStored();\n        if (!initial) {\n            initial = media && media.matches ? \"dark\" : \"light\";\n            writeStored(initial);\n        }\n        applyTheme(initial, false);\n\n        var buttons = document.querySelectorAll(\"[data-theme-toggle]\");\n        for (var i = 0; i < buttons.length; i++) {\n            buttons[i].addEventListener(\"click\", toggleTheme);\n        }\n\n        // \u540c\u6e90\u591a\u6807\u7b7e\u9875\u540c\u6b65\n        window.addEventListener(\"storage\", function (event) {\n            if (event.key !== THEME_KEY) return;\n            if (isTheme(event.newValue)) applyTheme(event.newValue, false);\n        });\n\n        // \u53ea\u6709\u5728\u6ca1\u6709\u663e\u5f0f\u8bb0\u5f55\u65f6\u624d\u8ddf\u968f\u7cfb\u7edf\u5207\u6362\n        if (media) {\n            var onChange = function (event) {\n                if (readStored()) return;\n                applyTheme(event.matches ? \"dark\" : \"light\", false);\n            };\n            if (media.addEventListener) media.addEventListener(\"change\", onChange);\n            else if (media.addListener) media.addListener(onChange);\n        }\n    }\n\n    /* ------------------------------ \u7f51\u7edc\u5c42 ------------------------------ */\n\n    function sessionExpired() {\n        if (state.redirected) return;\n        state.redirected = true;\n        log(\"\u4f1a\u8bdd\u5df2\u5931\u6548\uff0c\u8bf7\u91cd\u65b0\u767b\u5f55\", \"err\");\n        window.setTimeout(function () {\n            location.replace(\"/\");\n        }, 900);\n    }\n\n    function errOf(r) {\n        if (r && r.body && r.body.error) return r.body.error;\n        return \"HTTP \" + (r ? r.status : \"?\");\n    }\n\n    /**\n     * \u7edf\u4e00\u8bf7\u6c42\u5c01\u88c5\uff08/api/* \u4e1a\u52a1\u63a5\u53e3\u7684\u552f\u4e00 fetch \u8c03\u7528\u70b9\uff1b\u9875\u811a\u7528\u7684\u516c\u5f00 /version\n     * \u7531 loadVersion \u5355\u72ec\u53d1\u8bf7\u6c42\uff0c\u4e0d\u8d70\u8fd9\u91cc\uff0c\u907f\u514d 401 \u8bef\u5224\u6210\u4f1a\u8bdd\u5931\u6548\uff09\u3002\n     * @param {string} path \u63a5\u53e3\u8def\u5f84\uff08\u5fc5\u987b\u4ee5 /api/ \u5f00\u5934\uff09\n     * @param {{method?: string, body?: object}} [options]\n     * @returns {Promise<{status: number, ok: boolean, body: any}>}\n     */\n    async function api(path, options) {\n        var opts = options || {};\n        var init = {\n            method: opts.method || \"GET\",\n            credentials: \"same-origin\",\n            headers: {}\n        };\n        if (opts.body !== undefined) {\n            init.headers[\"content-type\"] = \"application/json\";\n            init.body = JSON.stringify(opts.body);\n        }\n\n        var res;\n        try {\n            res = await fetch(path, init);\n        } catch (e) {\n            throw new Error(\"\u7f51\u7edc\u8bf7\u6c42\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e));\n        }\n\n        var body = null;\n        try {\n            body = await res.json();\n        } catch (e) {\n            body = null;\n        }\n\n        if (res.status === 401) sessionExpired();\n\n        return { status: res.status, ok: res.status >= 200 && res.status < 300, body: body };\n    }\n\n    /** \u4e24\u6bb5\u51ed\u8bc1\u662f\u5426\u90fd\u5df2\u5c31\u7eea\uff08\u4ee5 /api/status \u7684\u8131\u654f\u6458\u8981\u4e3a\u51c6\uff09\u3002 */\n    function allReady() {\n        return !!(state.status && state.status.wg && state.status.masque);\n    }\n\n    function credCount() {\n        var s = state.status || {};\n        return (s.wg ? 1 : 0) + (s.masque ? 1 : 0);\n    }\n\n    /**\n     * \u4ece /api/keys \u7684\u5355\u6bb5\u8bb0\u5f55\u91cc\u53ea\u6458\u51fa\u516c\u94a5/\u79c1\u94a5\u3002\n     * token\u3001deviceId \u7b49\u5b57\u6bb5\u4e00\u5f8b\u4e22\u5f03\uff1atoken \u5c5e\u4e8e\u8ba2\u9605\u51ed\u636e\uff0c\u4e0d\u8be5\u7559\u5728\u9875\u9762\u5185\u5b58\u91cc\u3002\n     * @param {any} rec \u63a5\u53e3\u8fd4\u56de\u7684\u539f\u59cb\u8bb0\u5f55\n     * @returns {{privateKey: string, publicKey: string}|null}\n     */\n    function pickKeyPair(rec) {\n        if (!rec) return null;\n        return {\n            privateKey: typeof rec.privateKey === \"string\" ? rec.privateKey : \"\",\n            publicKey: typeof rec.publicKey === \"string\" ? rec.publicKey : \"\"\n        };\n    }\n\n    /**\n     * \u8bfb\u53d6\u5b8c\u6574\u51ed\u8bc1\u91cc\u7684\u516c\u94a5/\u79c1\u94a5\u5e76\u5237\u65b0\u6e32\u67d3\u3002\n     * \u5931\u8d25\u53ea\u964d\u7ea7\u4e3a\u300c\u65e0\u5bc6\u94a5\u300d\u5e76\u5199\u65e5\u5fd7\uff0c\u4e0d\u6253\u65ad\u72b6\u6001\u5237\u65b0\u6d41\u7a0b\u3002\n     * @returns {Promise<void>}\n     */\n    async function loadKeys() {\n        var r = null;\n        try {\n            r = await api(\"/api/keys\");\n        } catch (e) {\n            log(\"\u8bfb\u53d6\u51ed\u8bc1\u5bc6\u94a5\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e), \"err\");\n            state.keys = { wg: null, masque: null };\n            return;\n        }\n\n        if (!r.ok) {\n            log(\"\u8bfb\u53d6\u51ed\u8bc1\u5bc6\u94a5\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n            state.keys = { wg: null, masque: null };\n            return;\n        }\n\n        var body = r.body || {};\n        state.keys = {\n            wg: pickKeyPair(body.wg),\n            masque: pickKeyPair(body.masque)\n        };\n    }\n\n    /**\n     * \u8bfb\u53d6 /api/status \u5e76\u5237\u65b0\u754c\u9762\uff1b\u6bcf\u6b21\u5237\u65b0\u90fd\u91cd\u65b0\u53d6\u5bc6\u94a5\uff08\u6ce8\u518c\u5b8c\u6210\u540e\u79c1\u94a5\u4f1a\u53d8\uff09\u3002\n     * @param {boolean} [quiet] \u9759\u9ed8\u5237\u65b0\uff08\u4e0d\u5199\u300c\u72b6\u6001\u5df2\u5237\u65b0\u300d\u65e5\u5fd7\uff09\n     * @returns {Promise<any|null>} \u72b6\u6001\u5bf9\u8c61\uff1b\u5931\u8d25\u8fd4\u56de null\n     */\n    async function loadStatus(quiet) {\n        var r = await api(\"/api/status\");\n        if (!r.ok) {\n            log(\"\u8bfb\u53d6\u72b6\u6001\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n            return null;\n        }\n        state.status = r.body || {};\n\n        // \u5148\u6e05\u7a7a\u5e76\u6309\u300c\u65e0\u5bc6\u94a5\u300d\u964d\u7ea7\u6e32\u67d3\uff0c\u907f\u514d\u5237\u65b0\u77ac\u95f4\u8fd8\u5c55\u793a\u4e0a\u4e00\u8f6e\u7684\u65e7\u5bc6\u94a5\n        state.keys = { wg: null, masque: null };\n        renderData();\n\n        await loadKeys();\n        renderData();\n\n        if (!quiet) {\n            log(\"\u72b6\u6001\u5df2\u5237\u65b0\uff1ainitialized=\" + (state.status.initialized ? \"true\" : \"false\")\n                + \"\uff0crawBase=\" + (state.status.rawBase || \"-\"), \"info\");\n        }\n        return state.status;\n    }\n\n    /** \u8bfb\u53d6\u771f\u5b9e\u8ba2\u9605\u94fe\u63a5\u5e76\u5237\u65b0\u754c\u9762\u4e0e\u4e8c\u7ef4\u7801\u3002 */\n    async function loadSubToken() {\n        var r = await api(\"/api/subtoken\");\n        if (!r.ok) {\n            log(\"\u8bfb\u53d6\u8ba2\u9605\u94fe\u63a5\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n            return false;\n        }\n        state.subUrl = (r.body && r.body.subUrl) || \"\";\n        renderData();\n        renderQr();\n        return true;\n    }\n\n    /**\n     * \u6821\u9a8c\u516c\u5f00\u7edf\u8ba1\u63a5\u53e3\u7684\u54cd\u5e94\u4f53\uff0c\u4ea7\u51fa\u53ea\u542b\u56db\u4e2a\u8282\u70b9\u6570\u5b57\u6bb5\u7684\u5bf9\u8c61\u3002\n     * \u5fc5\u987b ok === true\uff0c\u4e14\u56db\u4e2a\u5b57\u6bb5\u90fd\u662f\u975e\u8d1f\u6709\u9650\u6570\u5b57\uff0c\u5426\u5219\u4e00\u5f8b\u89c6\u4e3a\u65e0\u6548\uff08\u8fd4\u56de null\uff09\u3002\n     * @param {any} body \u63a5\u53e3\u54cd\u5e94\u4f53\n     * @returns {{AmneziaWG: number, MASQUE_H2: number, MASQUE_H3: number, total: number}|null}\n     */\n    function pickStats(body) {\n        if (!body || body.ok !== true) return null;\n        var keys = [\"AmneziaWG\", \"MASQUE_H2\", \"MASQUE_H3\", \"total\"];\n        var out = {};\n        for (var i = 0; i < keys.length; i++) {\n            var value = body[keys[i]];\n            if (typeof value !== \"number\" || !isFinite(value) || value < 0) return null;\n            out[keys[i]] = value;\n        }\n        return out;\n    }\n\n    /**\n     * \u8bfb\u53d6\u516c\u5f00\u7edf\u8ba1\u63a5\u53e3\uff08GET /api/stats\uff0c\u514d\u9274\u6743\u3001\u4e0d\u8bfb KV\uff09\u5237\u65b0\u8282\u70b9\u89c4\u6a21\u6570\u5b57\u3002\n     * \u8be5\u63a5\u53e3\u4e0d\u4f1a 401\uff0c\u56e0\u6b64\u4e0d\u6d89\u53ca\u4f1a\u8bdd\u8df3\u8f6c\uff1b\u5931\u8d25 / \u5b57\u6bb5\u975e\u6cd5\u65f6\u9759\u9ed8\u4fdd\u7559\u5f53\u524d state.stats\n     * \uff08\u9996\u5c4f\u4e3a null \u65f6\u9875\u9762\u4fdd\u7559\u5185\u7f6e\u9759\u6001\u9ed8\u8ba4\u503c\uff09\uff0c\u4e0d\u5199\u65e5\u5fd7\u3001\u4e0d\u963b\u65ad\u9762\u677f\u5176\u5b83\u5237\u65b0\u3002\n     * @returns {Promise<void>}\n     */\n    async function loadStats() {\n        var r = null;\n        try {\n            r = await api(\"/api/stats\");\n        } catch (e) {\n            return;\n        }\n        if (!r || !r.ok) return;\n        var stats = pickStats(r.body);\n        if (!stats) return;\n        state.stats = stats;\n        renderData();\n    }\n\n    /** \u72b6\u6001 \u2192 \u5bc6\u94a5 \u2192 \u8ba2\u9605\u94fe\u63a5 \u7684\u6574\u8f6e\u5237\u65b0\u3002 */\n    async function refreshAll(quiet) {\n        await loadStatus(quiet);\n        await loadSubToken();\n        await loadStats();\n        renderData();\n    }\n\n    /* ------------------------------ \u9875\u811a\u7248\u672c\u53f7 ------------------------------ */\n\n    /* \u515c\u5e95\u7248\u672c\u53f7\uff1a/version \u62ff\u4e0d\u5230\u5408\u6cd5\u7248\u672c\u53f7\u65f6\u7edf\u4e00\u663e\u793a\u5b83\u3002\n       \u4e0e index.html \u9875\u811a\u91cc\u7684\u9759\u6001\u521d\u59cb\u6587\u672c\u4fdd\u6301\u4e00\u81f4\uff0cJS \u672a\u6267\u884c / \u8bf7\u6c42\u672a\u56de\u6765\u65f6\u7528\u6237\u770b\u5230\u7684\u5c31\u662f\u5b83\u3002 */\n    var DEFAULT_VERSION = \"v1.0.0\";\n\n    /**\n     * \u628a\u4e09\u6bb5\u5f0f\u7248\u672c\u4e32\uff08\u5f62\u5982 \"1.0.20261227160310\"\uff09\u538b\u7f29\u6210\u53ef\u5c55\u793a\u7684\u77ed\u7248\u672c\u53f7\uff1a\n     * \u524d\u4e24\u6bb5\u539f\u6837\u4fdd\u7559\uff0c\u7b2c\u4e09\u6bb5\uff08\u65f6\u95f4\u6233\uff09\u53ea\u53d6\u524d 8 \u4f4d\u6570\u5b57\uff0c\u524d\u9762\u52a0 v\u3002\n     * \u4f8b\uff1a\"1.0.20261227160310\" -> \"v1.0.20261227\"\uff08\u4e0e admin/login.html \u7684\u89c4\u5219\u4e00\u81f4\uff09\u3002\n     * @param {*} raw \u63a5\u53e3\u8fd4\u56de\u7684 Version \u503c\uff08\u671f\u671b\u662f\u5b57\u7b26\u4e32\uff09\n     * @returns {string} \u5408\u6cd5\u65f6\u8fd4\u56de\u5f62\u5982 \"v1.0.20261227\" \u7684\u6587\u672c\uff1b\u7c7b\u578b\u4e0d\u5bf9 / \u683c\u5f0f\u4e0d\u7b26 / \u65f6\u95f4\u6233\u4e0d\u8db3 8 \u4f4d\u65f6\u8fd4\u56de\u7a7a\u4e32\n     */\n    function shortVersion(raw) {\n        if (typeof raw !== \"string\") return \"\";\n        var parts = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(raw);\n        if (!parts) return \"\";\n        var build = parts[3];\n        if (build.length < 8) return \"\";\n        return \"v\" + parts[1] + \".\" + parts[2] + \".\" + build.slice(0, 8);\n    }\n\n    /**\n     * \u5199\u5165\u9875\u811a\u7248\u672c\u53f7\u6587\u672c\u8282\u70b9\uff1a\u53ea\u5199\u7248\u672c\u53f7\u672c\u8eab\uff08textContent\uff09\uff0c\u7a7a\u503c\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7\u3002\n     * @param {string} text \u5df2\u6821\u9a8c\u7684\u5c55\u793a\u6587\u672c\uff08\u77ed\u7248\u672c\u53f7\u6216\u515c\u5e95\u503c\uff09\n     */\n    function showVersion(text) {\n        var node = el.footVersionText || el.footVersion;\n        if (!node) return;\n        node.textContent = text || DEFAULT_VERSION;\n    }\n\n    /**\n     * \u8bfb\u53d6\u516c\u5f00\u7248\u672c\u63a5\u53e3\uff08GET /version\uff09\u5237\u65b0\u9875\u811a\u7248\u672c\u53f7\u3002\n     * /version \u662f\u514d\u9274\u6743\u7684\u516c\u5f00\u63a5\u53e3\uff0c401 \u4e5f\u4e0d\u8be5\u628a\u9875\u9762\u5224\u6210\u4f1a\u8bdd\u5931\u6548\uff0c\u6240\u4ee5\u4e0d\u8d70 api()\uff0c\n     * \u76f4\u63a5\u72ec\u7acb fetch\uff08\u5168\u6587\u4ef6\u7b2c 2 \u5904 fetch \u8c03\u7528\u70b9\uff0c\u540c\u6837\u5e26 credentials + cache: no-store\uff09\u3002\n     * \u5168\u94fe\u515c\u5e95\uff1a\u975e 2xx / res.ok \u4e3a\u5047 / json \u89e3\u6790\u5931\u8d25 / body \u4e3a\u7a7a / Version \u7f3a\u5931\u3001null\u3001\n     * \u975e\u5b57\u7b26\u4e32\u3001\u683c\u5f0f\u975e\u6cd5 / \u65f6\u95f4\u6233\u4e0d\u8db3 8 \u4f4d / \u7f51\u7edc\u62d2\u7edd / fetch \u540c\u6b65\u629b\u9519\u6216\u8fd4\u56de\u975e Promise\n     * \u2192 \u4e00\u5f8b\u9759\u9ed8\u4fdd\u6301\u515c\u5e95\u7248\u672c\u53f7 v1.0.0\uff0c\u4e0d\u5199\u65e5\u5fd7\u3001\u4e0d\u5f39\u9519\u3001\u4e0d\u89e6\u53d1\u4f1a\u8bdd\u5931\u6548\u3001\u4e0d\u963b\u65ad\u9762\u677f\u5176\u5b83\u52a0\u8f7d\u3002\n     */\n    /** \u516c\u5f00 /version \u8bf7\u6c42\u539f\u8bed\uff1a\u4f9b\u9875\u811a\u7248\u672c\u53f7\u4e0e\u5f39\u7a97\u5f53\u524d\u7248\u672c\u8865\u62c9\u5171\u7528\uff08\u975e Promise / \u629b\u9519 / \u62d2\u7edd\u4e00\u5f8b\u5f52\u4e00 null\uff09\u3002 */\n    function requestPublicVersionJson() {\n        try {\n            return fetch(\"/version\", {\n                method: \"GET\",\n                credentials: \"same-origin\",\n                cache: \"no-store\"\n            }).then(function (res) {\n                if (!res || !res.ok) return null;\n                return res.json().catch(function () { return null; });\n            }).catch(function () { return null; });\n        } catch (e) {\n            return Promise.resolve(null);\n        }\n    }\n\n    function loadVersion() {\n        /* \u5148\u590d\u4f4d\u4e3a\u515c\u5e95\u7248\u672c\u53f7\uff1a\u907f\u514d\u91cd\u8bd5 / \u6362\u6570\u636e\u6e90\u65f6\u6b8b\u7559\u4e0a\u4e00\u6b21\u7684\u65e7\u503c\u3002 */\n        showVersion(DEFAULT_VERSION);\n        /* \u6574\u6761\u94fe\u5305 try\uff1a\u540c\u6b65\u629b\u9519\u4e5f\u4e0d\u80fd\u4ece boot() \u5192\u51fa\u672a\u6355\u83b7\u5f02\u5e38\u3002 */\n        try {\n            requestPublicVersionJson().then(function (body) {\n                var versionText = body && typeof body.Version === \"string\" ? body.Version : \"\";\n                showVersion(body ? shortVersion(body.Version) : \"\");\n                state.chain.version = versionText;\n                state.chain.build = chainBuildNumber(versionText);\n                // \u7248\u672c\u95e8\u63a7\uff1a\u53ea\u6709\u540e\u7aef\u6784\u5efa\u53f7\u8fbe\u6807\u624d\u5c55\u793a\u5e76\u521d\u59cb\u5316\u94fe\u5f0f\u7ba1\u7406\uff1b\n                // /version \u5931\u8d25 / \u683c\u5f0f\u975e\u6cd5 / \u6700\u540e\u4e00\u6bb5\u975e\u6570\u5b57\u65f6\u4fdd\u6301\u9690\u85cf\uff0c\u4e14\u4e0d\u53d1\u8d77\u4efb\u4f55\u94fe\u5f0f\u8bf7\u6c42\u3002\n                if (state.chain.build >= CHAIN_MIN_BUILD) enableChainPanel();\n            }).catch(function () {\n                /* \u7f51\u7edc\u5f02\u5e38 / \u94fe\u4e0a\u629b\u9519\uff1a\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7 */\n                showVersion(DEFAULT_VERSION);\n            });\n        } catch (e) {\n            /* \u540c\u6b65\u629b\u9519\uff1a\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7\uff0c\u4e0d\u5f71\u54cd\u9762\u677f\u5176\u5b83\u52a0\u8f7d */\n            showVersion(DEFAULT_VERSION);\n        }\n    }\n\n    /* ------------------------------ \u6570\u636e\u6e32\u67d3 ------------------------------ */\n\n    /** \u300c\u6700\u8fd1\u521d\u59cb\u5316\u300d\u8fd9\u4e00\u5f20\u5361\uff1a\u8fd0\u884c\u4e2d / \u672c\u5730\u8bb0\u5f55\u7684\u771f\u5b9e\u8017\u65f6 / \u51ed\u8bc1\u65f6\u95f4\u6233 / \u672a\u521d\u59cb\u5316\u3002 */\n    function readLastInit() {\n        try {\n            var raw = window.localStorage.getItem(LAST_INIT_KEY);\n            if (!raw) return null;\n            var data = JSON.parse(raw);\n            if (!data || typeof data !== \"object\") return null;\n            var ms = Number(data.ms);\n            var at = Number(data.at);\n            if (!isFinite(ms) || ms <= 0 || !isFinite(at) || at <= 0) return null;\n            return { ms: ms, at: at };\n        } catch (e) {\n            return null;\n        }\n    }\n\n    /** \u6d4f\u89c8\u5668\u91cc\u6210\u529f\u8dd1\u5b8c\u4e00\u6b21\u521d\u59cb\u5316\u540e\uff0c\u628a\u771f\u5b9e\u8017\u65f6\u843d\u76d8\uff08\u65e0\u8bb0\u5f55\u65f6\u754c\u9762\u56de\u843d\u5230\u51ed\u8bc1\u65f6\u95f4\u6233\uff09\u3002 */\n    function saveLastInit(ms) {\n        if (!isFinite(ms) || ms <= 0) return;\n        try {\n            window.localStorage.setItem(LAST_INIT_KEY, JSON.stringify({ ms: Math.round(ms), at: Date.now() }));\n        } catch (e) {\n            /* \u7f13\u5b58\u4e0d\u53ef\u5199\uff1a\u672c\u6b21\u4ec5\u5728\u6d41\u7a0b\u5f39\u7a97\u91cc\u5c55\u793a\u8017\u65f6 */\n        }\n    }\n\n    function stepSummary(step) {\n        var idx = PHASES.indexOf(step);\n        if (idx < 0) return \"\u51c6\u5907\u521d\u59cb\u5316\u6d41\u7a0b\u2026\";\n        return \"\u7b2c \" + (idx + 1) + \" / 2 \u6b65 \u00b7 \" + STEP_LABEL[step];\n    }\n\n    /** \u6e32\u67d3\u67d0\u6bb5\u51ed\u8bc1\u5361\uff1a\u8bbe\u5907 ID / \u6ce8\u518c\u65f6\u95f4 / \u516c\u94a5 / \u79c1\u94a5\uff08\u660e\u6587\u5c55\u793a\uff09\u4e0e\u6309\u94ae\u53ef\u7528\u6027\u3002 */\n    function renderCred(stage) {\n        var card = document.querySelector('.cred[data-cred=\"' + stage + '\"]');\n        if (!card) return;\n\n        var summary = state.status ? state.status[stage] : null;\n        var has = !!summary;\n        var item = state.keys ? state.keys[stage] : null;\n        var pubKey = item ? item.publicKey : \"\";\n        var privKey = item ? item.privateKey : \"\";\n\n        card.classList.toggle(\"is-empty\", !has);\n\n        var chip = card.querySelector(\"[data-cred-state]\");\n        var chipText = card.querySelector(\"[data-cred-state-text]\");\n        if (chip) setClass(chip, \"chip \" + (has ? \"is-ok\" : \"is-warn\"));\n        if (chipText) chipText.textContent = has ? \"\u5df2\u5c31\u7eea\" : \"\u672a\u6ce8\u518c\";\n\n        var devNode = card.querySelector('[data-field=\"device\"]');\n        if (devNode) {\n            devNode.textContent = has ? (summary.deviceId || \"\u2014\") : \"\u672a\u6ce8\u518c\";\n            devNode.classList.toggle(\"is-muted\", !has);\n        }\n\n        var tsNode = card.querySelector('[data-field=\"ts\"]');\n        if (tsNode) {\n            tsNode.textContent = has ? fmtDateTime(summary.ts) : \"\u2014\";\n            tsNode.classList.toggle(\"is-muted\", !has);\n        }\n\n        var pubNode = card.querySelector('[data-field=\"pub\"]');\n        if (pubNode) {\n            pubNode.textContent = has ? (pubKey || \"\u2014\") : \"\u672a\u6ce8\u518c\";\n            pubNode.classList.toggle(\"is-empty\", !has || !pubKey);\n            /* \u5355\u884c\u7701\u7565\u53f7\u5c55\u793a\uff0c\u5b8c\u6574\u503c\u6302\u5728 title \u60ac\u505c\u53ef\u89c1\uff1b\u65e0\u5bc6\u94a5\u65f6\u6e05\u7a7a\u907f\u514d\u65e0\u610f\u4e49\u63d0\u793a */\n            if (has && pubKey) pubNode.title = pubKey;\n            else pubNode.removeAttribute(\"title\");\n        }\n\n        var privNode = card.querySelector('[data-field=\"priv\"]');\n        if (privNode) {\n            privNode.textContent = has ? (privKey || \"\u2014\") : \"\u672a\u6ce8\u518c\";\n            privNode.classList.toggle(\"is-empty\", !has || !privKey);\n            /* \u4e0e\u516c\u94a5\u540c\u6784\uff1a\u5355\u884c\u7701\u7565\u53f7\u5c55\u793a\uff0c\u5b8c\u6574\u660e\u6587\u6302\u5728 title \u60ac\u505c\u53ef\u89c1\uff1b\u65e0\u5bc6\u94a5\u65f6\u6e05\u7a7a\u907f\u514d\u65e0\u610f\u4e49\u63d0\u793a */\n            if (has && privKey) privNode.title = privKey;\n            else privNode.removeAttribute(\"title\");\n        }\n\n        var pubBtn = card.querySelector('[data-action=\"copy-pub\"]');\n        if (pubBtn) {\n            pubBtn.hidden = !has;\n            pubBtn.disabled = !(has && pubKey);\n        }\n        var privCopyBtn = card.querySelector('[data-action=\"copy-priv\"]');\n        if (privCopyBtn) {\n            privCopyBtn.hidden = !has;\n            privCopyBtn.disabled = !(has && privKey);\n        }\n    }\n\n    /** \u5168\u91cf\u6e32\u67d3\uff1a\u72b6\u6001\u80f6\u56ca \u2192 \u56db\u5f20\u6982\u89c8\u5361 \u2192 \u51ed\u8bc1\u9762\u677f \u2192 \u8ba2\u9605\u9762\u677f \u2192 \u521d\u59cb\u5316\u5165\u53e3\u3002 */\n    function renderData() {\n        var wg = state.status ? state.status.wg : null;\n        var masque = state.status ? state.status.masque : null;\n        var loaded = !!state.status;\n        var count = (wg ? 1 : 0) + (masque ? 1 : 0);\n        var ready = !!(wg && masque);\n        var subReady = ready && !!state.subUrl;\n\n        /* \u9875\u5934\u6807\u9898\u65c1\u7684\u72b6\u6001\u80f6\u56ca */\n        if (state.running) {\n            setClass(el.globalStatus, \"status-pill is-accent\");\n            el.globalStatusText.textContent = \"\u521d\u59cb\u5316\u6d41\u7a0b\u8fd0\u884c\u4e2d\";\n        } else if (!loaded) {\n            setClass(el.globalStatus, \"status-pill\");\n            el.globalStatusText.textContent = \"\u6b63\u5728\u8bfb\u53d6\u72b6\u6001\u2026\";\n        } else if (count === 0) {\n            setClass(el.globalStatus, \"status-pill is-warn\");\n            el.globalStatusText.textContent = \"\u7b49\u5f85\u521d\u59cb\u5316\";\n        } else if (!ready) {\n            setClass(el.globalStatus, \"status-pill is-warn\");\n            el.globalStatusText.textContent = \"\u51ed\u8bc1\u5f85\u8865\u9f50\";\n        } else {\n            setClass(el.globalStatus, \"status-pill is-ok\");\n            el.globalStatusText.textContent = \"\u670d\u52a1\u8fd0\u884c\u6b63\u5e38\";\n        }\n\n        /* \u6982\u89c8 1\uff1a\u51ed\u8bc1\u72b6\u6001 */\n        if (!loaded && !state.running) {\n            setClass(el.statCredsCard, \"stat\");\n            el.statCredsValue.textContent = \"\u2014 / 2\";\n            el.statCredsUnit.textContent = \"\u8bfb\u53d6\u4e2d\";\n            setClass(el.statWg, \"mini-state is-off\");\n            setClass(el.statMasque, \"mini-state is-off\");\n        } else {\n            setClass(el.statCredsCard, \"stat\" + (count === 2 ? \" is-ok\" : (state.running ? \" is-accent\" : \" is-warn\")));\n            el.statCredsValue.textContent = count + \" / 2\";\n            el.statCredsUnit.textContent = count === 2\n                ? \"\u5df2\u5c31\u7eea\"\n                : (count === 1 ? \"\u5f85\u8865\u9f50\" : (state.running ? \"\u6ce8\u518c\u4e2d\" : \"\u672a\u6ce8\u518c\"));\n            setClass(el.statWg, \"mini-state\" + (wg ? \"\" : \" is-off\"));\n            setClass(el.statMasque, \"mini-state\" + (masque ? \"\" : \" is-off\"));\n        }\n\n        /* \u6982\u89c8 2\uff1a\u8ba2\u9605\u94fe\u63a5\uff08\u94fe\u63a5\u672c\u8eab\u6709\u6548 \u21d4 \u4e24\u7c7b\u51ed\u8bc1\u9f50\u5168\u4e14\u5df2\u62ff\u5230 subUrl\uff09 */\n        if (subReady) {\n            setClass(el.statSubCard, \"stat is-ok\");\n            el.statSubValue.textContent = \"\u6709\u6548\";\n            el.statSubText.textContent = \"1 \u6761\u751f\u6548\u4e2d\";\n            el.statSubMask.textContent = \"token \u00b7\u00b7\u00b7\u00b7\" + tokenTail(state.subUrl);\n        } else if (!loaded && !state.subUrl) {\n            setClass(el.statSubCard, \"stat\");\n            el.statSubValue.textContent = \"\u8bfb\u53d6\u4e2d\";\n            el.statSubText.textContent = \"\u6b63\u5728\u8bfb\u53d6\u8ba2\u9605\u94fe\u63a5\";\n            el.statSubMask.textContent = \"token \u00b7\u00b7\u00b7\u00b7\";\n        } else {\n            setClass(el.statSubCard, \"stat is-warn\");\n            el.statSubValue.textContent = \"\u672a\u5c31\u7eea\";\n            el.statSubText.textContent = state.subUrl ? \"\u51ed\u8bc1\u8865\u9f50\u540e\u53ef\u62c9\u53d6\" : \"\u521d\u59cb\u5316\u540e\u751f\u6210\";\n            el.statSubMask.textContent = state.subUrl ? \"token \u00b7\u00b7\u00b7\u00b7\" + tokenTail(state.subUrl) : \"token \u00b7\u00b7\u00b7\u00b7\";\n        }\n\n        /* \u6982\u89c8 3\uff1a\u8282\u70b9\u89c4\u6a21\uff08/api/stats \u7684\u5b9e\u65f6\u6570\u5b57\uff1b\u672a\u53d6\u5230\u65f6\u4fdd\u7559 HTML \u5185\u7f6e\u9759\u6001\u9ed8\u8ba4\u503c\uff09 */\n        if (state.stats) {\n            if (el.statNodeTotal) el.statNodeTotal.textContent = String(state.stats.total);\n            if (el.statNodeAwg) el.statNodeAwg.textContent = \"AWG \" + state.stats.AmneziaWG;\n            if (el.statNodeH2) el.statNodeH2.textContent = \"H2 \" + state.stats.MASQUE_H2;\n            if (el.statNodeH3) el.statNodeH3.textContent = \"H3 \" + state.stats.MASQUE_H3;\n        }\n\n        /* \u6982\u89c8 4\uff1a\u6700\u8fd1\u521d\u59cb\u5316\uff08\u4e0d\u5199\u6b7b\u4efb\u4f55\u8017\u65f6\uff0c\u53ea\u7528\u771f\u5b9e\u6570\u636e\uff09 */\n        var lastInit = readLastInit();\n        var showDuration = !state.running && !!lastInit;\n        if (el.statInitValueWrap) el.statInitValueWrap.classList.toggle(\"is-text\", !showDuration);\n\n        if (state.running) {\n            setClass(el.statInitCard, \"stat is-accent\");\n            el.statInitValue.textContent = \"\u8fdb\u884c\u4e2d\";\n            el.statInitUnit.textContent = \"\";\n            el.statInitTime.textContent = stepSummary(state.activeStep);\n        } else if (lastInit) {\n            setClass(el.statInitCard, \"stat\");\n            el.statInitValue.textContent = (lastInit.ms / 1000).toFixed(1);\n            el.statInitUnit.textContent = \"\u79d2\";\n            el.statInitTime.textContent = fmtShort(lastInit.at) + \" \u5b8c\u6210\";\n        } else {\n            var ts = Math.max(Number(wg && wg.ts) || 0, Number(masque && masque.ts) || 0);\n            if (ts > 0) {\n                // \u6ca1\u6709\u672c\u673a\u8bb0\u5f55\u65f6\uff0c\u7528\u51ed\u8bc1\u81ea\u8eab\u7684\u6ce8\u518c\u65f6\u95f4\uff08\u53d6\u8f83\u65b0\u7684\u4e00\u6bb5\uff09\u8bda\u5b9e\u56de\u843d\n                setClass(el.statInitCard, \"stat\");\n                el.statInitValue.textContent = fmtHHMM(ts);\n                el.statInitUnit.textContent = \"\";\n                el.statInitTime.textContent = fmtDate(ts) + \" \u6ce8\u518c\";\n            } else {\n                setClass(el.statInitCard, \"stat is-warn\");\n                el.statInitValue.textContent = \"\u2014\";\n                el.statInitUnit.textContent = \"\u5c1a\u672a\u521d\u59cb\u5316\";\n                el.statInitTime.textContent = \"\u70b9\u51fb\u521d\u59cb\u5316\u5f00\u59cb\";\n            }\n        }\n\n        /* WARP \u51ed\u8bc1\u9762\u677f */\n        if (!loaded && !state.running) {\n            setClass(el.credBadge, \"chip is-muted\");\n            el.credBadgeText.textContent = \"\u8bfb\u53d6\u4e2d\";\n        } else {\n            setClass(el.credBadge, \"chip \" + (count === 2 ? \"is-ok\" : (count === 1 || state.running ? \"is-accent\" : \"is-warn\")));\n            el.credBadgeText.textContent = count + \" / 2 \" + (count === 2 ? \"\u5c31\u7eea\" : (count === 1 ? \"\u90e8\u5206\u5c31\u7eea\" : \"\u5f85\u6ce8\u518c\"));\n        }\n        renderCred(\"wg\");\n        renderCred(\"masque\");\n\n        /* \u51ed\u8bc1\u5361\u526f\u6807\u9898\u7684\u8282\u70b9\u6570\u6765\u81ea\u540c\u4e00\u4efd\u516c\u5f00\u7edf\u8ba1\uff08\u672a\u53d6\u5230\u65f6\u4fdd\u7559 HTML \u5185\u7f6e\u9759\u6001\u9ed8\u8ba4\u503c\uff09 */\n        if (state.stats) {\n            if (el.credWgNodes) {\n                el.credWgNodes.textContent = \"AmneziaWG \u00b7 \" + state.stats.AmneziaWG + \" \u4e2a\u8282\u70b9\";\n            }\n            if (el.credMasqueNodes) {\n                el.credMasqueNodes.textContent = \"MASQUE H2 / H3 \u00b7 \"\n                    + (state.stats.MASQUE_H2 + state.stats.MASQUE_H3) + \" \u4e2a\u8282\u70b9\";\n            }\n        }\n\n        /* \u8ba2\u9605\u5206\u53d1\u9762\u677f */\n        if (subReady) {\n            setClass(el.subBadge, \"chip is-ok\");\n            el.subBadgeText.textContent = \"\u6709\u6548\";\n        } else if (!loaded && !state.subUrl) {\n            setClass(el.subBadge, \"chip is-muted\");\n            el.subBadgeText.textContent = \"\u8bfb\u53d6\u4e2d\";\n        } else {\n            setClass(el.subBadge, \"chip is-warn\");\n            el.subBadgeText.textContent = \"\u672a\u5c31\u7eea\";\n        }\n        // \u53ea\u6709\u300c\u51ed\u8bc1\u9f50\u5168 + \u5df2\u62ff\u5230 subUrl\u300d\u624d\u5c55\u793a / \u5141\u8bb8\u590d\u5236\u8fd9\u6761\u94fe\u63a5\uff1a\n        // \u5426\u5219 /api/subtoken \u867d\u5df2\u751f\u6210 token\uff0c\u4f46 /sub \u5fc5\u7136 404\uff0c\u5c55\u793a\u51fa\u6765\u81ea\u76f8\u77db\u76fe\u3002\n        if (el.subUrl && document.activeElement !== el.subUrl) {\n            el.subUrl.value = subReady ? state.subUrl : \"\";\n        }\n        el.subUrl.placeholder = \"\u5b8c\u6210\u521d\u59cb\u5316\u540e\u751f\u6210\u8ba2\u9605\u94fe\u63a5\";\n        el.btnCopySub.disabled = !subReady;\n        el.btnImportClash.disabled = !subReady;\n        el.btnImportShadowrocket.disabled = !subReady;\n        el.btnResetSub.disabled = state.running || !subReady;\n\n        /* \u521d\u59cb\u5316\u5165\u53e3\uff08\u4f4d\u4e8e WARP \u51ed\u8bc1\u9762\u677f\u5e95\u90e8\uff09 */\n        if (state.running) {\n            el.credActionNote.textContent = \"\u521d\u59cb\u5316\u6d41\u7a0b\u8fd0\u884c\u4e2d\uff0c\u8bf7\u5728\u5f39\u51fa\u7684\u7a97\u53e3\u4e2d\u67e5\u770b\u8fdb\u5ea6\u3002\";\n        } else if (!loaded) {\n            el.credActionNote.textContent = \"\u6b63\u5728\u8bfb\u53d6\u5b9e\u4f8b\u72b6\u6001\u2026\";\n        } else if (ready) {\n            el.credActionNote.textContent = \"\u9700\u8981\u5237\u65b0\u51ed\u8bc1\u65f6\u518d\u6267\u884c\u521d\u59cb\u5316\uff0c\u6d41\u7a0b\u4f1a\u91cd\u65b0\u6ce8\u518c\u5e76\u8986\u76d6\u5f53\u524d\u51ed\u8bc1\u3002\";\n        } else {\n            el.credActionNote.textContent = \"\u5c1a\u672a\u521d\u59cb\u5316\uff1a\u5b8c\u6210\u6d41\u7a0b\u540e\u4f1a\u751f\u6210\u4e24\u7c7b\u51ed\u8bc1\u4e0e\u8ba2\u9605\u94fe\u63a5\u3002\";\n        }\n\n        el.btnInit.disabled = state.running || !loaded;\n        el.btnInitIcon.hidden = state.running;\n        el.btnInitSpinner.hidden = !state.running;\n        el.btnInitText.textContent = state.running ? \"\u521d\u59cb\u5316\u4e2d\u2026\" : (ready ? \"\u91cd\u65b0\u521d\u59cb\u5316\" : \"\u521d\u59cb\u5316\u6ce8\u518c\");\n        el.btnInit.setAttribute(\"aria-busy\", state.running ? \"true\" : \"false\");\n    }\n\n    /* ------------------------------ \u4e8c\u7ef4\u7801 ------------------------------ */\n\n    var lastQrUrl = \"\";\n\n    /**\n     * \u751f\u6210\u5e76\u5c55\u793a\u8ba2\u9605\u94fe\u63a5\u4e8c\u7ef4\u7801\uff08\u51ed\u8bc1\u9f50\u5168 + \u94fe\u63a5\u5c31\u7eea\u65f6\u624d\u51fa\u56fe\uff0c\u5426\u5219\u663e\u793a\u7a7a\u72b6\u6001\u5360\u4f4d\uff09\u3002\n     * \u94fe\u63a5\u53ea\u4ea4\u7ed9 WarpQR \u7f16\u7801\uff0c\u4e0d\u62fc\u8fdb\u4efb\u4f55 HTML \u5c5e\u6027\u3002\n     * @param {boolean} [force] \u5f3a\u5236\u91cd\u7ed8\uff08\u94fe\u63a5\u672a\u53d8\u4f46\u51ed\u8bc1\u72b6\u6001\u53d8\u4e86\u65f6\u7528\uff09\n     */\n    function renderQr(force) {\n        var qrReady = allReady() && !!state.subUrl;\n        if (!qrReady) {\n            lastQrUrl = \"\";\n            el.qrFrame.classList.add(\"is-empty\");\n            el.subQrBox.textContent = \"\";\n            el.qrCaptionText.textContent = \"\u521d\u59cb\u5316\u540e\u751f\u6210\";\n            return;\n        }\n\n        el.qrFrame.classList.remove(\"is-empty\");\n        el.qrCaptionText.textContent = \"\u624b\u673a\u626b\u7801\u5bfc\u5165\";\n        if (!force && lastQrUrl === state.subUrl) return;\n\n        el.subQrBox.textContent = \"\";\n        if (!window.WarpQR || typeof window.WarpQR.toSvg !== \"function\") {\n            lastQrUrl = \"\";\n            log(\"\u4e8c\u7ef4\u7801\u7ec4\u4ef6\u672a\u52a0\u8f7d\uff0c\u5df2\u8df3\u8fc7\u4e8c\u7ef4\u7801\u751f\u6210\", \"err\");\n            return;\n        }\n        try {\n            var svg = window.WarpQR.toSvg(state.subUrl, {\n                margin: 3,\n                scale: 8,\n                dark: \"#11171e\",\n                light: \"#ffffff\"\n            });\n            el.subQrBox.innerHTML = svg;\n            lastQrUrl = state.subUrl;\n        } catch (e) {\n            lastQrUrl = \"\";\n            log(\"\u751f\u6210\u4e8c\u7ef4\u7801\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e), \"err\");\n        }\n    }\n\n    /* ------------------------------ \u786e\u8ba4\u5f39\u7a97 ------------------------------ */\n\n    /* consented\uff1a\u7528\u6237\u662f\u5426\u5df2\u5728\u672c\u6b21\u5f39\u7a97\u91cc\u52fe\u9009\u540c\u610f\u6761\u6b3e\uff08\u7eaf\u524d\u7aef\u5e03\u5c14\u6807\u8bb0\uff0c\u53ea\u7528\u4e8e\u653e\u884c\u786e\u8ba4\u6309\u94ae\uff09\uff1b\n     * requireConsent\uff1a\u672c\u6b21\u5f39\u7a97\u662f\u5426\u8981\u6c42\u540c\u610f\u6761\u6b3e\uff1b\u6bcf\u6b21\u6253\u5f00\u90fd\u4f1a\u91cd\u7f6e\uff0c\u89c1 resetConsent\u3002\n     * \u6ce8\u610f\uff1a\u300c\u540c\u610f\u4e0e\u5426\u300d\u4ec5\u5728\u524d\u7aef\u5224\u65ad\uff0c\u4e0d\u968f /api/reg \u8bf7\u6c42\u53d1\u9001\uff08\u7ebf\u4e0a\u540e\u7aef\u7531\u7528\u6237\u81ea\u884c\u66f4\u65b0\uff0c\n     * \u524d\u7aef\u4e0d\u5f97\u6539\u53d8\u8bf7\u6c42\u5951\u7ea6\uff0c\u89c1 registerStage \u7684\u8bf7\u6c42\u4f53\u53ea\u6709 {stage}\uff09\u3002 */\n    var modalState = {\n        resolve: null,\n        lastFocus: null,\n        closeTimer: null,\n        requireConsent: false,\n        consented: false\n    };\n\n    /**\n     * \u91cd\u7f6e\u6761\u6b3e\u540c\u610f\u533a\uff1a\u6309\u9700\u663e\u9690\u5e76\u6e05\u7a7a\u4e0a\u4e00\u6b21\u7684\u52fe\u9009\u72b6\u6001\u3002\n     * \u6bcf\u6b21 openConfirm \u90fd\u8c03\u7528\uff0c\u4fdd\u8bc1\u91cd\u65b0\u6253\u5f00\u65f6\u590d\u9009\u6846\u4e00\u5b9a\u662f\u672a\u52fe\u9009\u3001\n     * \u786e\u8ba4\u6309\u94ae\u5728\u9700\u8981\u540c\u610f\u65f6\u4e00\u5b9a\u662f\u7981\u7528\u6001\uff08\u4e0d\u6b8b\u7559\u4e0a\u6b21\u7684\u540c\u610f\u7ed3\u679c\uff09\u3002\n     * @param {boolean} required \u672c\u6b21\u5f39\u7a97\u662f\u5426\u8981\u6c42\u7528\u6237\u540c\u610f Cloudflare WARP \u6761\u6b3e\n     */\n    function resetConsent(required) {\n        modalState.requireConsent = !!required;\n        modalState.consented = false;\n        if (el.modalConsent) el.modalConsent.hidden = !required;\n        if (el.modalConsentCheck) el.modalConsentCheck.checked = false;\n        // \u4ec5\u7528\u4e8e\u628a\u300c\u5f85\u540c\u610f\u300d\u7981\u7528\u6001\u4e0e\u300c\u6267\u884c\u4e2d\u300d\u7981\u7528\u6001\u7684\u9f20\u6807\u53cd\u9988\u533a\u5206\u5f00\uff08\u89c1 app.css\uff09\n        if (el.modal) el.modal.classList.toggle(\"is-consent-gated\", !!required);\n    }\n\n    /* \u53ef\u805a\u7126\u8282\u70b9\uff1a\u663e\u5f0f\u7528 a[href] \u800c\u4e0d\u662f [href]\uff0c\u5426\u5219\u4f1a\u547d\u4e2d SVG \u91cc\u7684 <use href>\uff08\u4e0d\u53ef\u805a\u7126\uff0c\n     * \u628a\u7126\u70b9\u9001\u8fdb\u53bb\u4f1a\u76f4\u63a5\u6389\u5230 body\uff0c\u7126\u70b9\u9677\u9631\u5c31\u5931\u6548\u4e86\uff09\u3002 */\n    function modalFocusable() {\n        var nodes = el.modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])');\n        var out = [];\n        for (var i = 0; i < nodes.length; i++) {\n            if (nodes[i].offsetParent !== null) out.push(nodes[i]);\n        }\n        return out;\n    }\n\n    function buildImpactItem(item) {\n        var li = document.createElement(\"li\");\n        if (item.tone) li.className = item.tone;\n\n        var svg = document.createElementNS(SVG_NS, \"svg\");\n        svg.setAttribute(\"class\", \"icon\");\n        svg.setAttribute(\"aria-hidden\", \"true\");\n        var use = document.createElementNS(SVG_NS, \"use\");\n        use.setAttribute(\"href\", \"#\" + (item.icon || \"i-info\"));\n        svg.appendChild(use);\n\n        var span = document.createElement(\"span\");\n        span.textContent = item.text;\n\n        li.appendChild(svg);\n        li.appendChild(span);\n        return li;\n    }\n\n    /**\n     * \u6253\u5f00\u786e\u8ba4\u5f39\u7a97\u5e76\u7b49\u5f85\u7528\u6237\u9009\u62e9\uff08\u4e0d\u7528\u539f\u751f confirm\uff09\u3002\n     * @param {{kicker?: string, icon?: string, iconClass?: string, title?: string, desc?: string,\n     *          impactTitle?: string, impact?: Array<{text: string, icon?: string, tone?: string}>,\n     *          confirmText?: string, confirmClass?: string, cancelText?: string,\n     *          requireConsent?: boolean}} opts\n     *        requireConsent=true \u65f6\u663e\u793a\u300cCloudflare 1.1.1.1/WARP \u6761\u6b3e\u540c\u610f\u533a\u300d\uff0c\n     *        \u672a\u52fe\u9009\u540c\u610f\u524d\u786e\u8ba4\u6309\u94ae\u4fdd\u6301\u7981\u7528\uff1b\u52fe\u9009\u7ed3\u679c\u53ea\u8bb0\u5728 modalState.consented\uff08\u7eaf\u524d\u7aef\u5224\u65ad\uff09\u3002\n     * @returns {Promise<boolean>} true = \u786e\u8ba4\uff0cfalse = \u53d6\u6d88 / \u5173\u95ed\n     */\n    function openConfirm(opts) {\n        return new Promise(function (resolve) {\n            if (modalState.resolve) {\n                var prev = modalState.resolve;\n                modalState.resolve = null;\n                prev(false);\n            }\n            window.clearTimeout(modalState.closeTimer);\n            modalState.lastFocus = document.activeElement && typeof document.activeElement.focus === \"function\"\n                ? document.activeElement : null;\n            modalState.resolve = resolve;\n\n            // \u6761\u6b3e\u540c\u610f\u533a\uff1a\u6bcf\u6b21\u6253\u5f00\u90fd\u5148\u91cd\u7f6e\uff08\u590d\u9009\u6846\u672a\u52fe\u9009\u3001\u4e0d\u6b8b\u7559\u4e0a\u6b21\u7684\u540c\u610f\u72b6\u6001\uff09\n            resetConsent(!!opts.requireConsent);\n\n            el.modalKicker.textContent = opts.kicker || \"Confirm\";\n            el.modalTitle.textContent = opts.title || \"\u786e\u8ba4\u64cd\u4f5c\";\n            el.modalDesc.textContent = opts.desc || \"\";\n            setClass(el.modalIcon, \"modal-icon\" + (opts.iconClass ? \" \" + opts.iconClass : \"\"));\n            el.modalIconUse.setAttribute(\"href\", \"#\" + (opts.icon || \"i-alert-triangle\"));\n\n            el.modalImpactList.textContent = \"\";\n            if (opts.impact && opts.impact.length) {\n                el.modalImpact.hidden = false;\n                el.modalImpactTitle.textContent = opts.impactTitle || \"\u5f71\u54cd\u8303\u56f4\";\n                for (var i = 0; i < opts.impact.length; i++) {\n                    el.modalImpactList.appendChild(buildImpactItem(opts.impact[i]));\n                }\n            } else {\n                el.modalImpact.hidden = true;\n            }\n\n            el.modalCancel.textContent = opts.cancelText || \"\u53d6\u6d88\";\n            el.modalConfirm.textContent = opts.confirmText || \"\u786e\u8ba4\";\n            setClass(el.modalConfirm, \"btn \" + (opts.confirmClass || \"btn-primary\"));\n            // \u9700\u8981\u540c\u610f\u6761\u6b3e\u65f6\u786e\u8ba4\u6309\u94ae\u521d\u59cb\u7981\u7528\uff0c\u52fe\u9009\u540e\u7531\u590d\u9009\u6846\u7684 change \u5904\u7406\u5668\u542f\u7528\n            el.modalConfirm.disabled = modalState.requireConsent;\n            el.modalCancel.disabled = false;\n            el.modalClose.disabled = false;\n\n            el.modalBackdrop.hidden = false;\n            document.body.classList.add(\"modal-open\");\n            // \u89e6\u53d1\u8fc7\u6e21\n            void el.modalBackdrop.offsetWidth;\n            el.modalBackdrop.classList.add(\"is-open\");\n            window.setTimeout(function () {\n                if (modalState.resolve && !el.modalCancel.disabled) {\n                    try { el.modalCancel.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n                }\n            }, 30);\n        });\n    }\n\n    function closeModal(confirmed) {\n        if (!modalState.resolve) return;\n        // \u672a\u52fe\u9009\u540c\u610f\u6761\u6b3e\u65f6\u4e0d\u5141\u8bb8\u786e\u8ba4\uff08\u6309\u94ae\u5df2\u7981\u7528\uff0c\u8fd9\u91cc\u518d\u515c\u4e00\u5c42\uff1a\u56de\u8f66 / \u811a\u672c\u89e6\u53d1\u4e5f\u62e6\u4f4f\uff09\n        if (confirmed && modalState.requireConsent && !modalState.consented) return;\n        var resolve = modalState.resolve;\n        modalState.resolve = null;\n        var lastFocus = modalState.lastFocus;\n        el.modalBackdrop.classList.remove(\"is-open\");\n        document.body.classList.remove(\"modal-open\");\n        modalState.closeTimer = window.setTimeout(function () {\n            el.modalBackdrop.hidden = true;\n            // \u786e\u8ba4\u540e\u7d27\u63a5\u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97\u65f6\uff0c\u4e0d\u518d\u628a\u7126\u70b9\u62a2\u56de\u540e\u53f0\u6309\u94ae\n            if (!wfModalState.open && lastFocus && document.contains(lastFocus)) {\n                try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n            }\n        }, 190);\n        resolve(!!confirmed);\n    }\n\n    function bindModal() {\n        el.modalConfirm.addEventListener(\"click\", function () {\n            closeModal(true);\n        });\n        el.modalCancel.addEventListener(\"click\", function () {\n            closeModal(false);\n        });\n        el.modalClose.addEventListener(\"click\", function () {\n            closeModal(false);\n        });\n        el.modalBackdrop.addEventListener(\"mousedown\", function (ev) {\n            if (ev.target === el.modalBackdrop) closeModal(false);\n        });\n        // \u6761\u6b3e\u540c\u610f\uff1a\u52fe\u9009\u65f6\u8bb0\u4e3a\u5df2\u540c\u610f\u5e76\u89e3\u9501\u786e\u8ba4\u6309\u94ae\uff0c\u53d6\u6d88\u52fe\u9009\u5219\u91cd\u65b0\u7981\u7528\uff08\u4ec5\u524d\u7aef\u72b6\u6001\uff0c\u4e0d\u53d1\u9001\u5230\u540e\u7aef\uff09\n        if (el.modalConsentCheck) {\n            el.modalConsentCheck.addEventListener(\"change\", function () {\n                var checked = !!el.modalConsentCheck.checked;\n                modalState.consented = !!(checked && modalState.requireConsent);\n                el.modalConfirm.disabled = modalState.requireConsent ? !checked : false;\n            });\n        }\n        document.addEventListener(\"keydown\", function (ev) {\n            if (!modalState.resolve) return;\n            if (ev.key === \"Escape\") {\n                ev.preventDefault();\n                closeModal(false);\n                return;\n            }\n            if (ev.key !== \"Tab\") return;\n            var list = modalFocusable();\n            if (!list.length) {\n                ev.preventDefault();\n                el.modal.focus();\n                return;\n            }\n            var first = list[0];\n            var last = list[list.length - 1];\n            var active = document.activeElement;\n            if (ev.shiftKey) {\n                if (active === first || !el.modal.contains(active)) {\n                    ev.preventDefault();\n                    last.focus();\n                }\n            } else if (active === last || !el.modal.contains(active)) {\n                ev.preventDefault();\n                first.focus();\n            }\n        });\n    }\n\n    /* ------------------------------ \u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97 ------------------------------ */\n\n    var wfModalState = { open: false, done: false, closeTimer: null };\n\n    function wfFocusable() {\n        var nodes = el.wfModal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])');\n        var out = [];\n        for (var i = 0; i < nodes.length; i++) {\n            if (nodes[i].offsetParent !== null) out.push(nodes[i]);\n        }\n        return out;\n    }\n\n    function setStep(id, status, metricText, stateText) {\n        var node = stepEls[id];\n        if (!node) return;\n        setClass(node, \"wf-step is-\" + status);\n        var stateNode = node.querySelector(\".wf-state\");\n        var metricNode = node.querySelector(\".wf-metric\");\n        var defaults = { pending: \"\u5f85\u6267\u884c\", active: \"\u8fdb\u884c\u4e2d\", done: \"\u5df2\u5b8c\u6210\", error: \"\u5931\u8d25\" };\n        if (stateNode) stateNode.textContent = stateText || defaults[status] || \"\u5f85\u6267\u884c\";\n        if (metricNode && metricText !== undefined) metricNode.textContent = metricText;\n    }\n\n    function resetSteps() {\n        setStep(\"wg\", \"pending\", \"\u7b49\u5f85\u5f00\u59cb\");\n        setStep(\"masque\", \"pending\", \"\u7b49\u5f85\u524d\u4e00\u6b65\u5b8c\u6210\");\n    }\n\n    function paintProgress(percent, title, stepCount, estimate) {\n        var p = Math.max(0, Math.min(100, Math.round(percent)));\n        el.wfPercent.textContent = p + \"%\";\n        el.wfProgressFill.style.width = p + \"%\";\n        el.wfProgress.setAttribute(\"aria-valuenow\", String(p));\n        if (title !== undefined) el.wfSummaryTitle.textContent = title;\n        if (stepCount !== undefined) el.wfStepCount.textContent = stepCount;\n        if (estimate !== undefined) el.wfEstimate.textContent = estimate;\n    }\n\n    function paintWfBadge(kind, text, running) {\n        setClass(el.wfBadge, \"chip is-\" + kind);\n        el.wfBadgeText.textContent = text;\n        el.wfSummary.classList.toggle(\"is-running\", !!running);\n    }\n\n    function setWfRunningChrome() {\n        el.wfClose.hidden = true;\n        el.wfDone.disabled = true;\n        el.wfDoneIcon.hidden = true;\n        el.wfDoneSpinner.hidden = false;\n        el.wfDoneText.textContent = \"\u6267\u884c\u4e2d\u2026\";\n    }\n\n    function openWorkflowModal() {\n        window.clearTimeout(wfModalState.closeTimer);\n        wfModalState.open = true;\n        wfModalState.done = false;\n\n        el.wfTitle.textContent = \"\u6b63\u5728\u521d\u59cb\u5316\";\n        el.wfDesc.textContent = \"\u4f9d\u6b21\u6ce8\u518c WireGuard \u4e0e MASQUE \u51ed\u8bc1\u3002\u6267\u884c\u671f\u95f4\u8bf7\u4fdd\u6301\u9875\u9762\u6253\u5f00\u3002\";\n        el.wfFootNote.textContent = \"\u6d41\u7a0b\u7ea6\u9700 10\u201340 \u79d2\uff0c\u8bf7\u4fdd\u6301\u9875\u9762\u6253\u5f00\uff1b\u5b8c\u6210\u540e\u7a97\u53e3\u4f1a\u4fdd\u7559\u7ed3\u679c\u4f9b\u4f60\u786e\u8ba4\u3002\";\n        setWfRunningChrome();\n\n        el.wfBackdrop.hidden = false;\n        document.body.classList.add(\"modal-open\");\n        void el.wfBackdrop.offsetWidth;\n        el.wfBackdrop.classList.add(\"is-open\");\n        window.setTimeout(function () {\n            if (wfModalState.open) {\n                try { el.wfModal.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n            }\n        }, 30);\n    }\n\n    /**\n     * \u6d41\u7a0b\u6536\u5c3e\uff1a\u6210\u529f \u2192 \u663e\u793a\u8017\u65f6\u4e0e\u300c\u5b8c\u6210\u300d\uff1b\u5931\u8d25 \u2192 \u5c55\u793a\u5931\u8d25\u9636\u6bb5\u4e0e\u539f\u56e0\u3001\u6309\u94ae\u53d8\u300c\u5173\u95ed\u300d\u3002\n     * \u8fd0\u884c\u4e2d\uff08\u672a done\uff09\u65f6\u7a97\u53e3\u4e0d\u53ef\u5173\u95ed\uff1a\u65e0 X\u3001Esc / \u906e\u7f69\u65e0\u6548\u3002\n     * @param {boolean} ok \u662f\u5426\u5168\u90e8\u6210\u529f\n     * @param {{ms: number}|string|{message: string, partial: boolean, okCount: number, total: number, allFailed: boolean, ms?: number}} info\n     *        \u6210\u529f\u65f6\u4f20 {ms}\uff1b\u5931\u8d25\u65f6\u4f20\u9519\u8bef\u6587\u6848\uff0c\u6216\u5e26\u5931\u8d25\u9636\u6bb5\u6c47\u603b\uff08\u542b\u771f\u5b9e\u8017\u65f6\uff09\u7684\u660e\u7ec6\u5bf9\u8c61\n     */\n    function finishWorkflowModal(ok, info) {\n        wfModalState.done = true;\n        el.wfClose.hidden = false;\n        el.wfDone.disabled = false;\n        el.wfDoneSpinner.hidden = true;\n\n        if (ok) {\n            var ms = info && typeof info.ms === \"number\" ? info.ms : 0;\n            el.wfDoneIcon.hidden = false;\n            var doneUse = el.wfDoneIcon.querySelector(\"use\");\n            if (doneUse) doneUse.setAttribute(\"href\", \"#i-check\");\n            el.wfDoneText.textContent = \"\u5b8c\u6210\";\n            el.wfTitle.textContent = \"\u521d\u59cb\u5316\u5b8c\u6210\";\n            el.wfDesc.textContent = \"\u4e24\u7c7b\u51ed\u8bc1\u4e0e\u8ba2\u9605\u94fe\u63a5\u5747\u5df2\u5c31\u7eea\uff0c\u53ef\u4ee5\u5173\u95ed\u7a97\u53e3\u7ee7\u7eed\u4f7f\u7528\u3002\";\n            el.wfFootNote.textContent = \"\u6d41\u7a0b\u5df2\u5b8c\u6210\uff1b\u5173\u95ed\u7a97\u53e3\u540e\u5373\u53ef\u590d\u5236\u6216\u626b\u7801\u5bfc\u5165\u8ba2\u9605\u3002\";\n            paintWfBadge(\"ok\", \"\u5df2\u5b8c\u6210\", false);\n            paintProgress(100, \"\u5168\u90e8\u6b65\u9aa4\u5df2\u5b8c\u6210\", \"2 / 2 \u6b65\", \"\u8017\u65f6 \" + (ms / 1000).toFixed(1) + \" \u79d2\");\n        } else {\n            // \u517c\u5bb9\u4e24\u79cd\u5165\u53c2\uff1a\u5b57\u7b26\u4e32\uff08\u4e2d\u65ad\u539f\u56e0\uff09\u4e0e\u660e\u7ec6\u5bf9\u8c61\uff08\u9010\u9636\u6bb5\u6ce8\u518c\u540e\u7684\u6c47\u603b\uff09\n            var detail = info && typeof info === \"object\"\n                ? info\n                : { message: info || \"\u672a\u77e5\u9519\u8bef\", partial: false, okCount: 0, total: 0, allFailed: false };\n            var message = detail.message || \"\u672a\u77e5\u9519\u8bef\";\n\n            el.wfDoneIcon.hidden = true;\n            el.wfDoneText.textContent = \"\u5173\u95ed\";\n            el.wfTitle.textContent = \"\u521d\u59cb\u5316\u672a\u5b8c\u6210\";\n\n            if (typeof detail.ms === \"number\" && detail.ms > 0) {\n                el.wfEstimate.textContent = \"\u8017\u65f6 \" + (detail.ms / 1000).toFixed(1) + \" \u79d2\";\n            } else {\n                el.wfEstimate.textContent = \"\u5df2\u4e2d\u65ad\";\n            }\n\n            if (detail.partial) {\n                // \u90e8\u5206\u9636\u6bb5\u6210\u529f\uff1a\u5982\u5b9e\u8bf4\u660e\u672c\u6b21\u5df2\u5199\u5165\u51e0\u4e2a\u9636\u6bb5\uff0c\u4e0d\u628a\u6210\u529f\u7684\u7ed3\u679c\u8bf4\u6210\u6ca1\u53d1\u751f\n                el.wfDesc.textContent = \"\u90e8\u5206\u9636\u6bb5\u672a\u5b8c\u6210\uff1a\" + message + \"\u3002\u672c\u6b21\u5df2\u6210\u529f\u5199\u5165 \"\n                    + detail.okCount + \" / \" + detail.total + \" \u4e2a\u9636\u6bb5\uff1b\u8bf7\u5173\u95ed\u7a97\u53e3\u67e5\u770b\u8fd0\u884c\u65e5\u5fd7\u540e\u91cd\u8bd5\u8865\u9f50\u3002\";\n                el.wfFootNote.textContent = \"\u53ef\u4ee5\u5173\u95ed\u7a97\u53e3\uff0c\u5728\u8fd0\u884c\u65e5\u5fd7\u4e2d\u67e5\u770b\u5931\u8d25\u539f\u56e0\u540e\u91cd\u8bd5\u8865\u9f50\u7f3a\u5931\u9636\u6bb5\u3002\";\n                paintWfBadge(\"warn\", \"\u90e8\u5206\u5b8c\u6210\", false);\n            } else {\n                el.wfDesc.textContent = \"\u6d41\u7a0b\u4e2d\u65ad\uff1a\" + message + \"\u3002\u8bf7\u5173\u95ed\u7a97\u53e3\u67e5\u770b\u8fd0\u884c\u65e5\u5fd7\u540e\u91cd\u8bd5\u3002\";\n                el.wfFootNote.textContent = \"\u53ef\u4ee5\u5173\u95ed\u7a97\u53e3\uff0c\u5728\u8fd0\u884c\u65e5\u5fd7\u4e2d\u67e5\u770b\u5931\u8d25\u539f\u56e0\u540e\u91cd\u8bd5\u3002\";\n                paintWfBadge(\"danger\", detail.allFailed ? \"\u672a\u5b8c\u6210\" : \"\u5df2\u4e2d\u65ad\", false);\n            }\n        }\n\n        window.setTimeout(function () {\n            if (wfModalState.open) {\n                try { el.wfDone.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n            }\n        }, 40);\n    }\n\n    function closeWorkflowModal() {\n        if (!wfModalState.open || !wfModalState.done) return;\n        wfModalState.open = false;\n        el.wfBackdrop.classList.remove(\"is-open\");\n        document.body.classList.remove(\"modal-open\");\n        wfModalState.closeTimer = window.setTimeout(function () {\n            el.wfBackdrop.hidden = true;\n            if (el.btnInit && typeof el.btnInit.focus === \"function\") {\n                try { el.btnInit.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n            }\n        }, 190);\n    }\n\n    function bindWorkflowModal() {\n        el.wfDone.addEventListener(\"click\", function () {\n            if (wfModalState.done) closeWorkflowModal();\n        });\n        el.wfClose.addEventListener(\"click\", function () {\n            if (wfModalState.done) closeWorkflowModal();\n        });\n        el.wfBackdrop.addEventListener(\"mousedown\", function (ev) {\n            if (ev.target === el.wfBackdrop && wfModalState.done) closeWorkflowModal();\n        });\n        document.addEventListener(\"keydown\", function (ev) {\n            if (!wfModalState.open) return;\n            if (ev.key === \"Escape\") {\n                ev.preventDefault();\n                if (wfModalState.done) closeWorkflowModal();\n                return;\n            }\n            if (ev.key !== \"Tab\") return;\n            var list = wfFocusable();\n            if (!list.length) {\n                ev.preventDefault();\n                el.wfModal.focus();\n                return;\n            }\n            var first = list[0];\n            var last = list[list.length - 1];\n            var active = document.activeElement;\n            if (ev.shiftKey) {\n                if (active === first || !el.wfModal.contains(active)) {\n                    ev.preventDefault();\n                    last.focus();\n                }\n            } else if (active === last || !el.wfModal.contains(active)) {\n                ev.preventDefault();\n                first.focus();\n            }\n        });\n    }\n\n    /* ------------------------------ \u521d\u59cb\u5316\u6d41\u7a0b\uff08\u771f\u5b9e\u8bf7\u6c42\uff09 ------------------------------ */\n\n    /**\n     * \u6ce8\u518c\u5355\u4e2a\u9636\u6bb5\uff08POST /api/reg\uff0cbody \u53ea\u6709 {stage}\uff09\u3002\n     * \u5931\u8d25\u65f6\u628a error / tries \u9010\u6761\u5199\u8fdb\u65e5\u5fd7\uff0c\u5e76\u629b\u51fa**\u539f\u59cb\u5931\u8d25\u539f\u56e0**\uff08\u4e0d\u91cd\u590d\u5305\u524d\u7f00\uff09\uff0c\n     * \u7531 autoInit \u7edf\u4e00\u6807\u8bb0\u6b65\u9aa4 error \u5e76\u62fc\u6210\u300cWireGuard\uff1a<\u539f\u56e0>\u300d\u8fd9\u6837\u7684\u6c47\u603b\u6587\u6848\u3002\n     * \u6ce8\u518c\u94fe\u8def\u7ec6\u8282\u7531\u540e\u7aef\u51b3\u5b9a\uff0c\u8fd9\u91cc\u53ea\u4f20\u9636\u6bb5\u540d\uff1b\u6761\u6b3e\u540c\u610f\u4ec5\u5728\u524d\u7aef\u5224\u65ad\uff0c\u4e0d\u968f\u8bf7\u6c42\u53d1\u9001\u3002\n     * @param {\"wg\"|\"masque\"} stage\n     * @returns {Promise<any>} /api/reg \u54cd\u5e94\u4f53\n     */\n    async function registerStage(stage) {\n        log(\"\u5f00\u59cb\u6ce8\u518c\u9636\u6bb5 \" + stage, \"info\");\n\n        var r;\n        try {\n            r = await api(\"/api/reg\", {\n                method: \"POST\",\n                body: { stage: stage }\n            });\n        } catch (e) {\n            // \u53ea\u4e0a\u629b\u539f\u59cb\u539f\u56e0\uff0c\u5f39\u7a97\u6587\u6848\u7edf\u4e00\u7531 autoInit \u62fc\u6210\u300cWireGuard\uff1a<\u539f\u56e0>\u300d\n            throw new Error(e && e.message ? e.message : String(e));\n        }\n\n        if (r.status === 401) throw new Error(\"\u4f1a\u8bdd\u5df2\u5931\u6548\uff0c\u8bf7\u91cd\u65b0\u767b\u5f55\");\n\n        if (!r.ok) {\n            var msg = errOf(r);\n            log(\"\u9636\u6bb5 \" + stage + \" \u5931\u8d25\uff1a\" + msg, \"err\");\n            if (r.body && r.body.tries && r.body.tries.length) {\n                for (var t = 0; t < r.body.tries.length; t++) {\n                    log(\"\u5c1d\u8bd5\u8bb0\u5f55\uff1a\" + r.body.tries[t], \"err\");\n                }\n            }\n            throw new Error(msg);\n        }\n\n        var b = r.body || {};\n        var summary = stage === \"wg\" ? b.wg : b.masque;\n        var elapsed = Number(b.elapsed) || 0;\n        log(\"\u9636\u6bb5 \" + stage + \" \u6210\u529f\uff1adeviceId=\" + ((summary && summary.deviceId) || \"?\")\n            + \"\uff0c\u4e0a\u6e38\u8bf7\u6c42 \" + (b.tried || 0) + \" \u6b21\uff0c\u8017\u65f6 \" + elapsed + \"ms\", \"ok\");\n        if (b.partial && b.errors && b.errors.length) {\n            for (var k = 0; k < b.errors.length; k++) {\n                log(\"\u90e8\u5206\u5931\u8d25[\" + b.errors[k].stage + \"]\uff1a\" + b.errors[k].message, \"err\");\n            }\n        }\n        return b;\n    }\n\n    /**\n     * \u521d\u59cb\u5316\u603b\u6d41\u7a0b\uff1a\u9010\u9636\u6bb5\u6ce8\u518c\uff08wg \u2192 masque\uff09\u2192 \u5237\u65b0\u6574\u4e2a\u9762\u677f\u6570\u636e\u3002\n     * \u6ce8\u518c\u9636\u6bb5\u9010\u6bb5\u5bb9\u9519\uff08\u4e0e\u539f\u7248 runRegister \u8bed\u4e49\u4e00\u81f4\uff09\uff1a\u67d0\u6bb5\u6ce8\u518c\u5931\u8d25\u4ecd\u4f1a\u7ee7\u7eed\u5176\u4f59\u5f85\u6ce8\u518c\u9636\u6bb5\uff0c\n     * \u6700\u540e\u6309\u300c\u5168\u90e8\u6210\u529f / \u90e8\u5206\u5931\u8d25 / \u5168\u90e8\u5931\u8d25\u300d\u6536\u5c3e\u3002\n     * \u6240\u6709\u5931\u8d25\u90fd\u5728\u5185\u90e8\u6d88\u5316\uff1a\u6807\u8bb0\u51fa\u9519\u6b65\u9aa4\u3001\u66f4\u65b0\u6d41\u7a0b\u5f39\u7a97\u3001\u5199\u65e5\u5fd7\uff0c\u7edd\u4e0d\u5411\u4e0a\u629b\u672a\u6355\u83b7\u5f02\u5e38\u3002\n     * @param {string[]} stages \u9700\u8981\u6ce8\u518c\u7684\u9636\u6bb5\uff08\u7f3a\u5931\u54ea\u6bb5\u8865\u54ea\u6bb5\uff1b\u4e24\u6bb5\u9f50\u5168\u65f6\u662f\u91cd\u65b0\u521d\u59cb\u5316\uff09\n     */\n    async function autoInit(stages) {\n        if (state.running) return;\n\n        var stagesToRun = stages.slice();\n        var startedAt = Date.now();\n        var currentStep = \"wg\";\n\n        state.running = true;\n        state.activeStep = PHASES[0];\n        renderData();\n        resetSteps();\n        openWorkflowModal();\n        paintWfBadge(\"accent\", \"\u8fdb\u884c\u4e2d\", true);\n        paintProgress(0, \"\u51c6\u5907\u521d\u59cb\u5316\u6d41\u7a0b\u2026\", \"0 / 2 \u6b65\", \"\u9884\u8ba1 10\u201340 \u79d2\");\n        log(\"\u521d\u59cb\u5316\u6d41\u7a0b\u5f00\u59cb\uff1a\" + (stagesToRun.length === 2\n            ? \"\u91cd\u65b0\u6ce8\u518c\u5168\u90e8\u51ed\u8bc1\"\n            : \"\u8865\u6ce8\u518c \" + (stagesToRun.length ? stagesToRun.join(\"\u3001\") : \"\u65e0\") + \" \u9636\u6bb5\"), \"info\");\n\n        try {\n            /* \u4e24\u6b65\u9010\u9636\u6bb5\u6ce8\u518c\uff1a\u5355\u9636\u6bb5\u5931\u8d25\u4e0d\u963b\u65ad\u53e6\u4e00\u6bb5 */\n            var regResults = [];\n            for (var i = 0; i < PHASES.length; i++) {\n                var st = PHASES[i];\n                var stepNo = i + 1;\n                var endPct = PHASE_PCT[st];\n\n                if (stagesToRun.indexOf(st) < 0) {\n                    // \u8be5\u9636\u6bb5\u5df2\u6709\u53ef\u7528\u51ed\u8bc1\uff1a\u8df3\u8fc7\u800c\u4e0d\u662f\u91cd\u590d\u6ce8\u518c\n                    setStep(st, \"done\", \"\u5df2\u6709\u51ed\u8bc1\uff0c\u65e0\u9700\u91cd\u590d\u6ce8\u518c\", \"\u5df2\u5b58\u5728\");\n                    paintProgress(endPct, undefined, stepNo + \" / 2 \u6b65\");\n                    log(\"\u9636\u6bb5 \" + st + \" \u5df2\u6709\u51ed\u8bc1\uff0c\u8df3\u8fc7\u6ce8\u518c\", \"info\");\n                    continue;\n                }\n\n                currentStep = st;\n                state.activeStep = st;\n                setStep(st, \"active\", \"\u6b63\u5728\u6ce8\u518c \"\n                    + (st === \"wg\" ? \"WireGuard\" : \"MASQUE\") + \" \u51ed\u8bc1\u2026\");\n                paintProgress(endPct - 25, \"\u6b63\u5728\u6267\u884c\u7b2c \" + stepNo + \" / 2 \u6b65\uff1a\" + STEP_LABEL[st], (stepNo - 1) + \" / 2 \u6b65\");\n                renderData();\n\n                try {\n                    var regBody = await registerStage(st);\n                    var regMs = Number(regBody && regBody.elapsed) || 0;\n                    setStep(st, \"done\", \"\u5df2\u5c31\u7eea \u00b7 \u8017\u65f6 \" + (regMs / 1000).toFixed(1) + \" \u79d2\");\n                    regResults.push({ stage: st, ok: true, message: \"\" });\n                    // \u6bcf\u5b8c\u6210\u4e00\u6bb5\u5c31\u5237\u65b0\u4e00\u6b21\uff0c\u9762\u677f\u4e0e\u65e5\u5fd7\u540c\u6b65\u53cd\u6620\u771f\u5b9e\u8fdb\u5ea6\n                    await loadStatus(true);\n                    renderData();\n                } catch (stepErr) {\n                    // \u4f1a\u8bdd\u5df2\u5931\u6548\u6ca1\u6709\u7ee7\u7eed\u7684\u610f\u4e49\uff1a\u4ea4\u7ed9\u5916\u5c42 catch \u7edf\u4e00\u6536\u5c3e\uff08\u90a3\u91cc\u4f1a\u8df3\u56de\u767b\u5f55\u9875\uff09\n                    if (state.redirected) throw stepErr;\n                    var stepMsg = stepErr && stepErr.message ? stepErr.message : String(stepErr);\n                    setStep(st, \"error\", \"\u6ce8\u518c\u5931\u8d25\uff0c\u8be6\u89c1\u8fd0\u884c\u65e5\u5fd7\");\n                    regResults.push({ stage: st, ok: false, message: stepMsg });\n                    log(\"\u9636\u6bb5 \" + st + \"\uff08\" + (st === \"wg\" ? \"WireGuard\" : \"MASQUE\")\n                        + \"\uff09\u672a\u80fd\u5b8c\u6210\uff1a\" + stepMsg + \"\uff1b\u7ee7\u7eed\u6267\u884c\u540e\u7eed\u9636\u6bb5\", \"err\");\n                }\n\n                // \u5931\u8d25\u4e5f\u63a8\u8fdb\u5230\u672c\u9636\u6bb5\u951a\u70b9\uff0c\u4fdd\u8bc1\u540e\u7eed\u9636\u6bb5\u8fdb\u5ea6\u4e0d\u5012\u9000\n                paintProgress(endPct, undefined, stepNo + \" / 2 \u6b65\");\n                renderData();\n            }\n\n            var failed = [];\n            var succeeded = [];\n            for (var r = 0; r < regResults.length; r++) {\n                if (regResults[r].ok) succeeded.push(regResults[r].stage);\n                else failed.push(regResults[r]);\n            }\n            var elapsedMs = Date.now() - startedAt;\n\n            if (!failed.length) {\n                /* \u5168\u90e8\u6210\u529f */\n                state.running = false;\n                state.activeStep = null;\n                saveLastInit(elapsedMs);\n                finishWorkflowModal(true, { ms: elapsedMs });\n                log(\"\u521d\u59cb\u5316\u6d41\u7a0b\u5b8c\u6210\uff1a\u8017\u65f6 \" + (elapsedMs / 1000).toFixed(1) + \" \u79d2\uff0c\u51ed\u8bc1\u4e0e\u8ba2\u9605\u94fe\u63a5\u5df2\u5237\u65b0\", \"ok\");\n            } else {\n                /* \u90e8\u5206\u6216\u5168\u90e8\u9636\u6bb5\u5931\u8d25\uff1a\u4e0d\u5199 warp.lastInit\uff0c\u5982\u5b9e\u5c55\u793a\u5df2\u6210\u529f/\u5931\u8d25\u7684\u9636\u6bb5 */\n                state.running = false;\n                state.activeStep = null;\n\n                var failText = \"\";\n                for (var f = 0; f < failed.length; f++) {\n                    failText += (f ? \"\uff1b\" : \"\") + (failed[f].stage === \"wg\" ? \"WireGuard\" : \"MASQUE\")\n                        + \"\uff1a\" + failed[f].message;\n                }\n                var okLabels = \"\";\n                for (var k = 0; k < succeeded.length; k++) {\n                    okLabels += (k ? \"\u3001\" : \"\") + (succeeded[k] === \"wg\" ? \"WireGuard\" : \"MASQUE\");\n                }\n\n                paintProgress(100, \"\u6d41\u7a0b\u5df2\u7ed3\u675f\uff0c\u5b58\u5728\u672a\u5b8c\u6210\u7684\u9636\u6bb5\", \"2 / 2 \u6b65\");\n                log(\"\u521d\u59cb\u5316\u6d41\u7a0b\u7ed3\u675f\uff1a\u6210\u529f \" + succeeded.length + \" / \" + regResults.length + \" \u9636\u6bb5\"\n                    + (okLabels ? \"\uff08\" + okLabels + \"\uff09\" : \"\") + \"\uff0c\u5931\u8d25 \" + failed.length + \" \u9636\u6bb5\uff0c\u8017\u65f6 \"\n                    + (elapsedMs / 1000).toFixed(1) + \" \u79d2\", \"err\");\n                finishWorkflowModal(false, {\n                    message: failText,\n                    partial: succeeded.length > 0,\n                    okCount: succeeded.length,\n                    total: regResults.length,\n                    allFailed: succeeded.length === 0,\n                    ms: elapsedMs\n                });\n            }\n\n            // \u6536\u5c3e\u5237\u65b0\u5355\u72ec\u515c\u5e95\uff1a\u5b83\u5931\u8d25\u4e5f\u4e0d\u80fd\u628a\u6d41\u7a0b\u5f39\u7a97\u7684\u7ed3\u8bba\u6539\u5199\u6210\u53e6\u4e00\u79cd\u72b6\u6001\n            try {\n                await refreshAll(true);\n                renderQr(true);\n            } catch (e3) {\n                log(\"\u5237\u65b0\u9762\u677f\u6570\u636e\u5931\u8d25\uff1a\" + (e3 && e3.message ? e3.message : e3), \"err\");\n            }\n            renderData();\n        } catch (e) {\n            var failMsg = e && e.message ? e.message : String(e);\n            state.running = false;\n            state.activeStep = null;\n            setStep(currentStep, \"error\", \"\u6267\u884c\u5931\u8d25\uff0c\u8bf7\u67e5\u770b\u8fd0\u884c\u65e5\u5fd7\");\n            el.wfSummaryTitle.textContent = \"\u6d41\u7a0b\u5df2\u4e2d\u65ad\uff0c\u672a\u5b8c\u6210\";\n            paintWfBadge(\"danger\", \"\u5df2\u4e2d\u65ad\", false);\n            log(\"\u521d\u59cb\u5316\u6d41\u7a0b\u4e2d\u65ad\uff1a\" + failMsg, \"err\");\n            finishWorkflowModal(false, failMsg);\n            try {\n                await refreshAll(true);\n                renderQr(true);\n            } catch (e2) {\n                log(\"\u5237\u65b0\u72b6\u6001\u5931\u8d25\uff1a\" + (e2 && e2.message ? e2.message : e2), \"err\");\n            }\n            renderData();\n        }\n    }\n\n    /**\n     * \u521d\u59cb\u5316\u5165\u53e3\uff1a\u4e24\u7c7b\u51ed\u8bc1\u9f50\u5168\u65f6\u6309\u300c\u91cd\u65b0\u521d\u59cb\u5316\u300d\u4e8c\u6b21\u786e\u8ba4\uff1b\u5426\u5219\u53ea\u8865\u7f3a\u5931\u9636\u6bb5\u3002\n     * \u72b6\u6001\u672a\u77e5\u65f6\u5148\u8865\u53d6\u4e00\u6b21\u72b6\u6001\uff0c\u4ecd\u62ff\u4e0d\u5230\u5c31\u63d0\u793a\u5e76\u4e2d\u6b62\u3002\n     */\n    async function onInit() {\n        if (state.running) return;\n\n        if (!state.status) {\n            try {\n                await loadStatus(true);\n            } catch (e) {\n                /* \u7f51\u7edc\u5f02\u5e38\u540c\u6837\u6309\u72b6\u6001\u672a\u77e5\u5904\u7406\uff0c\u7531\u4e0b\u9762\u7edf\u4e00\u63d0\u793a */\n            }\n            renderData();\n        }\n        if (!state.status) {\n            log(\"\u65e0\u6cd5\u8bfb\u53d6\u5f53\u524d\u72b6\u6001\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n            toast(\"\u65e0\u6cd5\u8bfb\u53d6\u5f53\u524d\u72b6\u6001\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n            return;\n        }\n\n        var s = state.status;\n        var stages = [];\n        var ok = false;\n\n        if (s.wg && s.masque) {\n            ok = await openConfirm({\n                kicker: \"Critical Operation\",\n                icon: \"i-refresh\",\n                iconClass: \"is-accent\",\n                title: \"\u91cd\u65b0\u521d\u59cb\u5316\u5168\u90e8\u51ed\u8bc1\uff1f\",\n                desc: \"\u8986\u76d6\u5f53\u524d\u7684 WireGuard \u4e0e MASQUE \u51ed\u8bc1\u3002\",\n                impactTitle: \"\u5f71\u54cd\u8303\u56f4\",\n                impact: [\n                    { text: \"WireGuard \u4e0e MASQUE \u51ed\u8bc1\u5c06\u88ab\u8986\u76d6\", icon: \"i-key\", tone: \"is-danger\" },\n                    { text: \"\u5df2\u5bfc\u5165\u7684\u5ba2\u6237\u7aef\u9700\u8981\u91cd\u65b0\u62c9\u53d6\u8ba2\u9605\", icon: \"i-refresh\", tone: \"is-accent\" },\n                    { text: \"\u6d41\u7a0b\u7ea6\u9700 10\u201340 \u79d2\uff0c\u53d6\u51b3\u4e8e\u6ce8\u518c\u670d\u52a1\u54cd\u5e94\u901f\u5ea6\", icon: \"i-clock\", tone: \"\" }\n                ],\n                confirmText: \"\u91cd\u65b0\u521d\u59cb\u5316\",\n                confirmClass: \"btn-primary\",\n                cancelText: \"\u53d6\u6d88\",\n                requireConsent: true\n            });\n            if (!ok) return;\n            stages = [\"wg\", \"masque\"];\n        } else {\n            if (!s.wg) stages.push(\"wg\");\n            if (!s.masque) stages.push(\"masque\");\n\n            ok = await openConfirm({\n                kicker: \"Initialization\",\n                icon: \"i-zap\",\n                iconClass: \"is-accent\",\n                title: \"\u5f00\u59cb\u521d\u59cb\u5316\u6ce8\u518c\uff1f\",\n                desc: \"\u5c06\u4f9d\u6b21\u6ce8\u518c WireGuard \u4e0e MASQUE \u51ed\u8bc1\uff0c\u6ce8\u518c\u8bf7\u6c42\u4f1a\u81ea\u52a8\u9009\u62e9\u53ef\u7528\u7684\u6ce8\u518c\u670d\u52a1\u3002\",\n                impactTitle: \"\u6d41\u7a0b\u8bf4\u660e\",\n                impact: [\n                    { text: \"\u6ce8\u518c\u8bf7\u6c42\u4f1a\u81ea\u52a8\u5207\u6362\u53ef\u7528\u901a\u9053\uff0c\u5931\u8d25\u65f6\u81ea\u52a8\u91cd\u8bd5\", icon: \"i-nodes\", tone: \"is-accent\" },\n                    { text: \"\u6ce8\u518c \" + stages.length + \" \u4e2a\u51ed\u8bc1\uff0c\u5b8c\u6210\u540e\u751f\u6210\u8ba2\u9605\u94fe\u63a5\", icon: \"i-shield\", tone: \"is-accent\" },\n                    { text: \"\u901a\u5e38\u9700\u8981 10\u201340 \u79d2\uff0c\u9875\u9762\u4f1a\u5206\u6b65\u663e\u793a\u8fdb\u5ea6\", icon: \"i-clock\", tone: \"\" }\n                ],\n                confirmText: \"\u5f00\u59cb\u521d\u59cb\u5316\",\n                confirmClass: \"btn-primary\",\n                cancelText: \"\u53d6\u6d88\",\n                requireConsent: true\n            });\n            if (!ok) return;\n        }\n\n        await autoInit(stages);\n    }\n\n    /* ------------------------------ \u8ba2\u9605\u64cd\u4f5c ------------------------------ */\n\n    async function copySub() {\n        if (!allReady() || !state.subUrl) {\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5148\u5b8c\u6210\u521d\u59cb\u5316\", \"info\");\n            return;\n        }\n        var ok = await copyText(state.subUrl);\n        if (ok) {\n            log(\"\u8ba2\u9605\u94fe\u63a5\u5df2\u590d\u5236\u5230\u526a\u8d34\u677f\", \"ok\");\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5df2\u590d\u5236\", \"ok\");\n            flashCopied(el.btnCopySub);\n        } else {\n            log(\"\u8ba2\u9605\u94fe\u63a5\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u9009\u4e2d\u8f93\u5165\u6846\u5185\u5bb9\u590d\u5236\", \"err\");\n            toast(\"\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u9009\u4e2d\u94fe\u63a5\u590d\u5236\", \"err\");\n        }\n    }\n\n    function importClash() {\n        if (!allReady() || !state.subUrl) {\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5148\u5b8c\u6210\u521d\u59cb\u5316\", \"info\");\n            return;\n        }\n        // \u8d70 clash:// \u534f\u8bae\u76f4\u63a5\u5524\u8d77\u5ba2\u6237\u7aef\u5bfc\u5165\uff0c\u4e0d\u65b0\u5f00\u6807\u7b7e\u9875\n        window.location.href = \"clash://install-config?url=\" + encodeURIComponent(state.subUrl);\n        log(\"\u6b63\u5728\u5524\u8d77 Clash \u5ba2\u6237\u7aef\u5bfc\u5165\u8ba2\u9605\", \"info\");\n    }\n\n    function importShadowrocket() {\n        if (!allReady() || !state.subUrl) {\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5148\u5b8c\u6210\u521d\u59cb\u5316\", \"info\");\n            return;\n        }\n        // \u8d70 shadowrocket://add/sub:// \u5524\u8d77\u5c0f\u706b\u7bad\u6dfb\u52a0\u8ba2\u9605\uff08\u540c\u4e00\u8ba2\u9605\u5730\u5740\uff0c\u670d\u52a1\u7aef\u6309 UA \u8fd4\u56de\u5c0f\u706b\u7bad\u683c\u5f0f\uff09\n        window.location.href = \"shadowrocket://add/sub://\" + window.btoa(state.subUrl);\n        log(\"\u6b63\u5728\u5524\u8d77\u5c0f\u706b\u7bad\uff08Shadowrocket\uff09\u5bfc\u5165\u8ba2\u9605\", \"info\");\n    }\n\n    async function resetSub() {\n        if (state.running) {\n            toast(\"\u521d\u59cb\u5316\u6d41\u7a0b\u8fd0\u884c\u4e2d\uff0c\u8bf7\u7a0d\u5019\u518d\u91cd\u7f6e\u8ba2\u9605\", \"info\");\n            return;\n        }\n        if (!allReady() || !state.subUrl) {\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5148\u5b8c\u6210\u521d\u59cb\u5316\", \"info\");\n            return;\n        }\n\n        var ok = await openConfirm({\n            kicker: \"Critical Operation\",\n            icon: \"i-alert-triangle\",\n            iconClass: \"is-danger\",\n            title: \"\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\uff1f\",\n            desc: \"\u5f53\u524d\u8ba2\u9605\u94fe\u63a5\u4f1a\u7acb\u5373\u5931\u6548\uff0c\u5df2\u5bfc\u5165\u7684\u5ba2\u6237\u7aef\u5c06\u65e0\u6cd5\u7ee7\u7eed\u62c9\u53d6\u914d\u7f6e\u3002\",\n            impactTitle: \"\u5f71\u54cd\u8303\u56f4\",\n            impact: [\n                { text: \"\u65e7\u94fe\u63a5\u7acb\u5373\u5931\u6548\uff0c\u65e0\u6cd5\u518d\u62c9\u53d6\u914d\u7f6e\", icon: \"i-alert-triangle\", tone: \"is-danger\" },\n                { text: \"\u5df2\u5bfc\u5165\u7684\u5ba2\u6237\u7aef\u9700\u8981\u91cd\u65b0\u6dfb\u52a0\u65b0\u94fe\u63a5\", icon: \"i-refresh\", tone: \"is-danger\" },\n                { text: \"\u65b0\u94fe\u63a5\u4f1a\u7acb\u5373\u751f\u6210\uff0c\u53ef\u91cd\u65b0\u590d\u5236\u6216\u626b\u7801\", icon: \"i-check-circle\", tone: \"is-accent\" }\n            ],\n            confirmText: \"\u786e\u8ba4\u91cd\u7f6e\",\n            confirmClass: \"btn-danger-solid\",\n            cancelText: \"\u53d6\u6d88\"\n        });\n        if (!ok) return;\n\n        el.btnResetSub.disabled = true;\n        var span = el.btnResetSub.querySelector(\"span\");\n        if (span) span.textContent = \"\u6b63\u5728\u91cd\u7f6e\u2026\";\n        log(\"\u6b63\u5728\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\u2026\", \"info\");\n\n        try {\n            var r = await api(\"/api/subtoken/reset\", { method: \"POST\" });\n            if (!r.ok) {\n                log(\"\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n                toast(\"\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n                return;\n            }\n            state.subUrl = (r.body && r.body.subUrl) || \"\";\n            renderData();\n            renderQr(true);\n            log(\"\u8ba2\u9605\u94fe\u63a5\u5df2\u91cd\u7f6e\uff0c\u65e7\u94fe\u63a5\u5df2\u5931\u6548\uff0c\u65b0\u94fe\u63a5\u5df2\u751f\u6210\", \"ok\");\n            toast(\"\u8ba2\u9605\u94fe\u63a5\u5df2\u91cd\u7f6e\uff0c\u65e7\u94fe\u63a5\u5df2\u5931\u6548\", \"ok\");\n            await loadStatus(true);\n            renderData();\n            renderQr(true);\n        } catch (e) {\n            log(\"\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e), \"err\");\n            toast(\"\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n        } finally {\n            if (span) span.textContent = \"\u91cd\u7f6e\u94fe\u63a5\";\n            el.btnResetSub.disabled = state.running || !state.subUrl;\n        }\n    }\n\n    async function logout() {\n        if (state.running) {\n            toast(\"\u521d\u59cb\u5316\u6d41\u7a0b\u8fd0\u884c\u4e2d\uff0c\u8bf7\u7b49\u5f85\u5b8c\u6210\u540e\u518d\u9000\u51fa\", \"info\");\n            return;\n        }\n\n        var ok = await openConfirm({\n            kicker: \"Session\",\n            icon: \"i-logout\",\n            iconClass: \"is-neutral\",\n            title: \"\u9000\u51fa\u5f53\u524d\u767b\u5f55\uff1f\",\n            desc: \"\u9000\u51fa\u540e\u9700\u8981\u91cd\u65b0\u8f93\u5165\u7ba1\u7406\u5458\u5bc6\u7801\u624d\u80fd\u8fdb\u5165\u63a7\u5236\u53f0\u3002\",\n            impact: [],\n            confirmText: \"\u9000\u51fa\u767b\u5f55\",\n            confirmClass: \"btn-dark\",\n            cancelText: \"\u53d6\u6d88\"\n        });\n        if (!ok) return;\n\n        state.redirected = true; // \u4e3b\u52a8\u9000\u51fa\uff1a\u4e0d\u518d\u89e6\u53d1\u4f1a\u8bdd\u5931\u6548\u7684\u4e8c\u6b21\u8df3\u8f6c\n        try {\n            await api(\"/api/logout\", { method: \"POST\" });\n        } catch (e) {\n            /* \u9000\u51fa\u5931\u8d25\u4e5f\u7167\u6837\u8df3\u8f6c\uff0cCookie \u7531\u670d\u52a1\u7aef\u4e0b\u53d1\u6e05\u9664 */\n        }\n        location.replace(\"/\");\n    }\n\n    /* ------------------------------ \u51ed\u8bc1\u64cd\u4f5c ------------------------------ */\n\n    /**\n     * \u590d\u5236\u67d0\u6bb5\u51ed\u8bc1\u7684\u516c\u94a5\u6216\u79c1\u94a5\u3002\u5bc6\u94a5\u503c\u53ea\u8fdb\u526a\u8d34\u677f\uff0c\u65e5\u5fd7\u53ea\u8bb0\u52a8\u4f5c\u4e0e\u7ed3\u679c\u3002\n     * @param {\"wg\"|\"masque\"} stage \u9636\u6bb5\u540d\n     * @param {\"pub\"|\"priv\"} which \u590d\u5236\u516c\u94a5\u8fd8\u662f\u79c1\u94a5\n     * @param {HTMLElement} [btn] \u89e6\u53d1\u6309\u94ae\uff08\u7528\u4e8e\u300c\u5df2\u590d\u5236\u300d\u53cd\u9988\uff09\n     */\n    async function copyKey(stage, which, btn) {\n        var item = state.keys ? state.keys[stage] : null;\n        var label = (stage === \"wg\" ? \"WireGuard\" : \"MASQUE\") + (which === \"pub\" ? \" \u516c\u94a5\" : \" \u79c1\u94a5\");\n        var value = item ? (which === \"pub\" ? item.publicKey : item.privateKey) : \"\";\n        if (!value) {\n            log(\"\u5c1a\u672a\u8bfb\u53d6\u5230 \" + label + \"\uff0c\u8bf7\u5148\u5237\u65b0\u72b6\u6001\", \"err\");\n            toast(\"\u5c1a\u672a\u8bfb\u53d6\u5230 \" + label, \"err\");\n            return;\n        }\n        var ok = await copyText(value);\n        if (ok) {\n            log(label + \"\u5df2\u590d\u5236\u5230\u526a\u8d34\u677f\", \"ok\");\n            toast(label + \"\u5df2\u590d\u5236\", \"ok\");\n            flashCopied(btn);\n        } else {\n            log(label + \"\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u9009\u4e2d\u6587\u672c\u590d\u5236\", \"err\");\n            toast(\"\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u9009\u4e2d\u6587\u672c\u590d\u5236\", \"err\");\n        }\n    }\n\n    /* ------------------------------ \u5237\u65b0 ------------------------------ */\n\n    async function refreshStatus() {\n        if (el.btnRefresh.disabled) return;\n        if (state.running) {\n            toast(\"\u521d\u59cb\u5316\u6d41\u7a0b\u8fd0\u884c\u4e2d\uff0c\u5b8c\u6210\u540e\u4f1a\u81ea\u52a8\u540c\u6b65\u72b6\u6001\", \"info\");\n            return;\n        }\n\n        var icon = el.btnRefresh.querySelector(\"svg\");\n        el.btnRefresh.disabled = true;\n        if (icon) icon.classList.add(\"spin\");\n\n        try {\n            await refreshAll(false);\n            renderQr(true);\n            var count = credCount();\n            if (allReady()) {\n                log(\"\u5b9e\u4f8b\u72b6\u6001\u5df2\u5237\u65b0\uff1a\u51ed\u8bc1 \" + count + \" / 2 \u5c31\u7eea\uff0c\u8ba2\u9605\u94fe\u63a5\u6709\u6548\", \"ok\");\n            } else {\n                log(\"\u5b9e\u4f8b\u72b6\u6001\u5df2\u5237\u65b0\uff1a\u51ed\u8bc1 \" + count + \" / 2\uff0c\u5c1a\u672a\u521d\u59cb\u5316\u5b8c\u6210\", \"info\");\n            }\n            toast(\"\u72b6\u6001\u5df2\u5237\u65b0\", \"ok\");\n        } catch (e) {\n            log(\"\u5237\u65b0\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e), \"err\");\n            toast(\"\u5237\u65b0\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n        } finally {\n            if (icon) icon.classList.remove(\"spin\");\n            el.btnRefresh.disabled = false;\n        }\n    }\n\n    /* ------------------------------ \u4e8b\u4ef6\u7ed1\u5b9a ------------------------------ */\n\n    /** \u628a\u5f02\u6b65\u5904\u7406\u51fd\u6570\u5305\u6210\u6c38\u4e0d\u5411\u5916\u629b\u9519\u7684\u70b9\u51fb\u56de\u8c03\u3002 */\n    function runSafely(fn) {\n        return function () {\n            try {\n                var out = fn();\n                if (out && typeof out.then === \"function\") {\n                    out.catch(function (e) {\n                        log(\"\u64cd\u4f5c\u5f02\u5e38\uff1a\" + (e && e.message ? e.message : e), \"err\");\n                    });\n                }\n            } catch (e) {\n                log(\"\u64cd\u4f5c\u5f02\u5e38\uff1a\" + (e && e.message ? e.message : e), \"err\");\n            }\n        };\n    }\n\n    /* ------------------------------ \u5173\u4e8e / \u7248\u672c\u5347\u7ea7\u4e0e\u66f4\u65b0\u65e5\u5fd7\u5f39\u7a97 ------------------------------ */\n\n    var WORKER_SRC_URL = \"https://raw.githubusercontent.com/CMToolbox/Warp.yaml/main/_worker.js\";\n    var CHANGELOG_URL = \"https://raw.githubusercontent.com/CMToolbox/Warp.yaml/main/CHANGELOG\";\n    var VERSION_CHECK_TTL = 5 * 60 * 1000; // \u4e0a\u6e38\u6700\u65b0\u7248\u672c\u7ed3\u679c\u7f13\u5b58 5 \u5206\u949f\uff08\u4ec5\u6210\u529f\u7ed3\u679c\u8ba1\u5165\uff09\n    var FULL_VERSION_RE = /^\\d+\\.\\d+\\.\\d{8,}$/;\n    var HTML_ERROR_PAGE_RE = /^\\s*<(!doctype|html)/i;\n    var PAGES_ZIP_URL = \"https://github.com/CMToolbox/Warp.yaml/archive/refs/heads/main.zip\";\n    var PAGES_ZIP_REPO_PATH = \"/CMToolbox/Warp.yaml/archive/refs/heads/main.zip\";\n\n    var versionModal = state.versionModal;\n    var vmEls = {};\n\n    /** \u7f13\u5b58\u7248\u672c\u5f39\u7a97\u76f8\u5173 DOM \u5f15\u7528\uff08\u811a\u672c\u5728 body \u5c3e\u90e8\u6267\u884c\uff0c\u8282\u70b9\u5df2\u5b58\u5728\uff09\u3002 */\n    function cacheVersionModalEls() {\n        vmEls = {\n            backdrop: $(\"version-modal-backdrop\"),\n            modal: $(\"version-modal\"),\n            aboutView: $(\"version-about-view\"),\n            clView: $(\"version-changelog-view\"),\n            titleAbout: $(\"version-modal-title\"),\n            titleCl: $(\"version-cl-title\"),\n            compare: $(\"version-compare\"),\n            copyBtn: $(\"version-copy-worker-btn\"),\n            copyUse: $(\"version-copy-worker-use\"),\n            zipBtn: $(\"version-dl-zip-btn\"),\n            openClBtn: $(\"version-open-changelog-btn\"),\n            backAboutBtn: $(\"version-back-about-btn\"),\n            jumpLatestBtn: $(\"version-jump-latest\"),\n            jumpCurrentBtn: $(\"version-jump-current\"),\n            legendNote: $(\"version-cl-legend-note\"),\n            clScroll: $(\"version-cl-scroll\")\n        };\n    }\n\n    function clearNode(node) {\n        if (!node) return;\n        while (node.firstChild) node.removeChild(node.firstChild);\n    }\n\n    function vmNode(tag, className, text) {\n        var node = document.createElement(tag);\n        if (className) node.className = className;\n        if (text !== undefined && text !== null) node.textContent = String(text);\n        return node;\n    }\n\n    /** \u805a\u7126\u5143\u7d20\u4f46\u4e0d\u5e26\u52a8\u9875\u9762\u6eda\u52a8\uff08\u65e7\u6d4f\u89c8\u5668\u4e0d\u652f\u6301 focus options \u65f6\u56de\u9000\u666e\u901a focus\uff09\u3002 */\n    function focusElementQuietly(node) {\n        if (!node || typeof node.focus !== \"function\") return;\n        try {\n            node.focus({ preventScroll: true });\n        } catch (e) {\n            try { node.focus(); } catch (e2) { /* \u5ffd\u7565\u4e0d\u53ef\u805a\u7126\u8282\u70b9 */ }\n        }\n    }\n\n    function stripVersionPrefix(raw) {\n        return typeof raw === \"string\" ? raw.trim().replace(/^v/i, \"\") : \"\";\n    }\n\n    /** \u5f52\u4e00\u5316 CHANGELOG \u5206\u7ec4\u5fbd\u6807\uff1aADD / Change / Debug \u5927\u5c0f\u5199\u4e0d\u654f\u611f\uff0c\u672a\u77e5\u6216\u7f3a\u5931\u5f52 Change\u3002 */\n    function changelogGroupMeta(tagRaw) {\n        var key = String(tagRaw || \"\").trim().toLowerCase();\n        if (key === \"add\") return { tag: \"ADD\", cls: \"is-add\" };\n        if (key === \"debug\") return { tag: \"Debug\", cls: \"is-debug\" };\n        return { tag: \"Change\", cls: \"is-change\" };\n    }\n\n    /* ---------- \u7248\u672c\u5bf9\u6bd4\u72b6\u6001 ---------- */\n\n    function buildVersionChip(className, text, withDot) {\n        var chip = vmNode(\"span\", className);\n        if (withDot) chip.appendChild(vmNode(\"span\", \"chip-dot\"));\n        chip.appendChild(document.createTextNode(text));\n        return chip;\n    }\n\n    /** \u5bf9\u6bd4\u5f53\u524d\u4e0e\u4e0a\u6e38\u5b8c\u6574\u6784\u5efa\u53f7\uff1a\u7edf\u4e00\u8d70 chainBuildNumber \u63d0\u53d6\u672b\u6bb5\u6570\u5b57\u6bd4\u8f83\uff0c\u4e0d\u76f4\u63a5\u6bd4\u5b57\u7b26\u4e32\u3002 */\n    function computeVersionStatus(currentRaw, latestRaw) {\n        var curBuild = chainBuildNumber(stripVersionPrefix(currentRaw));\n        var latestBuild = chainBuildNumber(latestRaw);\n        if (curBuild < latestBuild) return \"outdated\";\n        if (curBuild > latestBuild) return \"preview\";\n        return \"latest\";\n    }\n\n    /** \u4ece _worker.js \u9996 1000 \u5b57\u7b26\u89e3\u6790 const Version / Build \u62fc\u6210\u5b8c\u6574\u7248\u672c\u53f7\u5e76\u6821\u9a8c\u5408\u6cd5\u6027\u3002 */\n    function parseUpstreamVersion(sourceText) {\n        if (typeof sourceText !== \"string\" || !sourceText || HTML_ERROR_PAGE_RE.test(sourceText)) return \"\";\n        var head = sourceText.slice(0, 1000);\n        var verMatch = /\\bVersion\\s*=\\s*['\"]([^'\"]+)['\"]/.exec(head);\n        var buildMatch = /\\bBuild\\s*=\\s*['\"]([^'\"]+)['\"]/.exec(head);\n        if (!verMatch || !buildMatch) return \"\";\n        var majorMinor = stripVersionPrefix(verMatch[1]);\n        var buildDigits = buildMatch[1].replace(/\\D+/g, \"\");\n        var full = majorMinor + \".\" + buildDigits;\n        return FULL_VERSION_RE.test(full) ? full : \"\";\n    }\n\n    /** \u5f53\u524d\u5b8c\u6574\u7248\u672c\u53f7\uff1a\u4f18\u5148 state.chain.version\uff1b\u7f3a\u5931/\u975e\u6cd5\u65f6\u8865\u62c9 /version\uff0c\u518d\u515c\u5e95\u9875\u811a\u77ed\u53f7\u6216 1.0.0\u3002 */\n    async function ensureCurrentVersion() {\n        var fromChain = stripVersionPrefix(state.chain.version);\n        if (FULL_VERSION_RE.test(fromChain)) {\n            versionModal.currentVersion = fromChain;\n            return fromChain;\n        }\n        try {\n            var body = await requestPublicVersionJson();\n            var fromApi = stripVersionPrefix(body && typeof body.Version === \"string\" ? body.Version : \"\");\n            if (FULL_VERSION_RE.test(fromApi)) {\n                versionModal.currentVersion = fromApi;\n                return fromApi;\n            }\n        } catch (e) {\n            /* \u8865\u62c9\u5931\u8d25\u4e0d\u5f71\u54cd\u5f39\u7a97\u6253\u5f00\uff0c\u843d\u5230\u4e0b\u9762\u7684\u9875\u811a\u77ed\u53f7\u515c\u5e95 */\n        }\n        var footShort = stripVersionPrefix(el.footVersionText ? el.footVersionText.textContent : \"\");\n        versionModal.currentVersion = footShort || \"1.0.0\";\n        return versionModal.currentVersion;\n    }\n\n    /** \u9875\u811a\u5c0f\u5706\u70b9\u4e0e title\uff1a\u4ec5 outdated \u663e\u793a\u63d0\u793a\u70b9\uff0c\u5176\u4f59\u72b6\u6001\u9690\u85cf\u5e76\u6062\u590d\u9ed8\u8ba4 title\u3002 */\n    function updateFootVersionHint() {\n        var outdated = versionModal.status === \"outdated\";\n        if (el.footVersionDot) el.footVersionDot.hidden = !outdated;\n        if (el.footVersion) el.footVersion.title = outdated ? \"\u53d1\u73b0\u65b0\u7248\u672c\uff0c\u70b9\u51fb\u67e5\u770b\" : \"\u7248\u672c\u4fe1\u606f\u4e0e\u66f4\u65b0\";\n    }\n\n    /** \u6e32\u67d3\u7248\u672c\u5bf9\u6bd4\u5361\uff1a5 \u79cd\u72b6\u6001\uff08state-loading / outdated / latest / preview / error\uff09\uff0c\u7eaf DOM \u6784\u5efa\u3002 */\n    function renderVersionCompare() {\n        var box = vmEls.compare;\n        if (!box) return;\n        var status = versionModal.status === \"idle\" ? \"loading\" : versionModal.status;\n        clearNode(box);\n        box.className = \"vm-compare state-\" + status;\n\n        if (status === \"loading\") {\n            box.setAttribute(\"aria-busy\", \"true\");\n            var skelGrid = vmNode(\"div\", \"vm-compare-grid\");\n            var leftSkel = vmNode(\"div\", \"vm-ver-line\");\n            leftSkel.appendChild(vmNode(\"span\", \"vm-ver-k\", \"\u5f53\u524d\u7248\u672c\"));\n            leftSkel.appendChild(vmNode(\"span\", \"vm-skel\"));\n            var skelArrow = vmNode(\"div\", \"vm-ver-arrow\");\n            skelArrow.setAttribute(\"aria-hidden\", \"true\");\n            skelArrow.appendChild(chainIcon(\"i-arrow-right\"));\n            var rightSkel = vmNode(\"div\", \"vm-ver-line\");\n            rightSkel.appendChild(vmNode(\"span\", \"vm-ver-k\", \"\u6700\u65b0\u7248\u672c\"));\n            rightSkel.appendChild(vmNode(\"span\", \"vm-skel\"));\n            skelGrid.appendChild(leftSkel);\n            skelGrid.appendChild(skelArrow);\n            skelGrid.appendChild(rightSkel);\n            box.appendChild(skelGrid);\n            return;\n        }\n\n        box.removeAttribute(\"aria-busy\");\n        var metaMap = {\n            outdated: {\n                chipCls: \"chip is-warn\", chipText: \"\u9700\u8981\u66f4\u65b0\", chipDot: true,\n                hintCls: \"is-warn\", hintIcon: \"i-alert-circle\",\n                hint: \"\u6709\u65b0\u7248\u672c\u53ef\u7528\uff0c\u590d\u5236\u6e90\u7801\u6216\u4e0b\u8f7d\u538b\u7f29\u5305\u91cd\u65b0\u90e8\u7f72\u5373\u53ef\"\n            },\n            latest: {\n                chipCls: \"chip is-ok\", chipText: \"\u5df2\u662f\u6700\u65b0\", chipDot: true,\n                hintCls: \"is-ok\", hintIcon: \"i-check-circle\",\n                hint: \"\u5df2\u662f\u6700\u65b0\u7248\u672c\uff0c\u65e0\u9700\u64cd\u4f5c\"\n            },\n            preview: {\n                chipCls: \"chip is-info\", chipText: \"\u9886\u5148\u4e0a\u6e38\", chipDot: true,\n                hintCls: \"is-info\", hintIcon: \"i-info\",\n                hint: \"\u5f53\u524d\u4e3a\u9884\u89c8\u6216\u672c\u5730\u6784\u5efa\uff0c\u7248\u672c\u53f7\u9ad8\u4e8e\u7ebf\u4e0a\"\n            },\n            error: {\n                chipCls: \"chip is-muted\", chipText: \"\u68c0\u67e5\u5931\u8d25\", chipDot: false,\n                hintCls: \"is-muted\", hintIcon: \"i-alert-circle\",\n                hint: \"\u6682\u65f6\u65e0\u6cd5\u83b7\u53d6\u6700\u65b0\u7248\u672c\"\n            }\n        };\n        var m = metaMap[status] || metaMap.error;\n\n        var grid = vmNode(\"div\", \"vm-compare-grid\");\n        var curLine = vmNode(\"div\", \"vm-ver-line\");\n        var curKline = vmNode(\"div\", \"vm-ver-kline\");\n        curKline.appendChild(vmNode(\"span\", \"vm-ver-k\", \"\u5f53\u524d\u7248\u672c\"));\n        curKline.appendChild(buildVersionChip(m.chipCls, m.chipText, m.chipDot));\n        curLine.appendChild(curKline);\n        curLine.appendChild(vmNode(\"span\", \"vm-ver-v\", \"v\" + (versionModal.currentVersion || \"1.0.0\")));\n\n        var arrow = vmNode(\"div\", \"vm-ver-arrow\");\n        arrow.setAttribute(\"aria-hidden\", \"true\");\n        arrow.appendChild(chainIcon(\"i-arrow-right\"));\n\n        var latestLine = vmNode(\"div\", \"vm-ver-line\");\n        var latestKline = vmNode(\"div\", \"vm-ver-kline\");\n        latestKline.appendChild(vmNode(\"span\", \"vm-ver-k\", \"\u6700\u65b0\u7248\u672c\"));\n        latestLine.appendChild(latestKline);\n        latestLine.appendChild(vmNode(\"span\", \"vm-ver-v\", status === \"error\" ? \"\u83b7\u53d6\u5931\u8d25\" : \"v\" + versionModal.latestVersion));\n\n        grid.appendChild(curLine);\n        grid.appendChild(arrow);\n        grid.appendChild(latestLine);\n        box.appendChild(grid);\n\n        var hint = vmNode(\"div\", \"vm-hint \" + m.hintCls);\n        hint.appendChild(chainIcon(m.hintIcon));\n        var hintText = vmNode(\"span\", \"\", m.hint);\n        if (status === \"error\") {\n            var retryBtn = vmNode(\"button\", \"vm-inline-btn\", \"\u91cd\u8bd5\");\n            retryBtn.type = \"button\";\n            retryBtn.addEventListener(\"click\", function () {\n                checkUpstreamVersion(true);\n            });\n            hintText.appendChild(retryBtn);\n        }\n        hint.appendChild(hintText);\n        box.appendChild(hint);\n    }\n\n    /**\n     * \u68c0\u67e5\u4e0a\u6e38\u6700\u65b0\u7248\u672c\uff08\u4ec5\u70b9\u51fb\u6253\u5f00\u5f39\u7a97\u6216\u70b9\u300c\u91cd\u8bd5\u300d\u65f6\u89e6\u53d1\uff0c\u4e0d\u5728 boot \u53d1\u8d77\u8bf7\u6c42\uff09\u3002\n     * @param {boolean} force true \u65f6\u7ed5\u8fc7 5 \u5206\u949f TTL \u5e76\u52a0 ?_t= \u9632\u7f13\u5b58\n     */\n    async function checkUpstreamVersion(force) {\n        var now = Date.now();\n        if (!force && versionModal.status !== \"error\" && versionModal.latestVersion\n            && versionModal.checkedAt && now - versionModal.checkedAt < VERSION_CHECK_TTL) {\n            // 5 \u5206\u949f\u5185\u5df2\u6709\u6210\u529f\u7ed3\u679c\uff1a\u76f4\u63a5\u590d\u7528\u7acb\u5373\u6e32\u67d3\uff0c\u4e0d\u53d1\u8d77 GitHub \u8bf7\u6c42\n            versionModal.status = computeVersionStatus(versionModal.currentVersion || \"1.0.0\", versionModal.latestVersion);\n            renderVersionCompare();\n            updateFootVersionHint();\n            return;\n        }\n\n        var seq = ++versionModal.reqSeq;\n        versionModal.status = \"loading\";\n        renderVersionCompare();\n\n        var currentPromise = ensureCurrentVersion();\n        try {\n            var url = force ? WORKER_SRC_URL + \"?_t=\" + now : WORKER_SRC_URL;\n            var sourceText = await fetchWithAutoMirror(url, \"\u6700\u65b0\u7248\u672c\u6807\u8bc6\");\n            var latest = parseUpstreamVersion(sourceText);\n            var cur = await currentPromise;\n            // \u5e76\u53d1\u91cd\u8bd5\u65f6\u53ea\u6709\u6700\u65b0\u4e00\u6b21\u8bf7\u6c42\u5141\u8bb8\u843d\u72b6\u6001\uff1b\u5173\u95ed\u5f39\u7a97\u672c\u8eab\u4e0d\u9012\u589e reqSeq\uff0c\u4ec5\u5199\u7f13\u5b58\u4e0e\u72b6\u6001\u4e0d\u62a2\u7126\u70b9\n            if (seq !== versionModal.reqSeq) return;\n            if (!latest) {\n                versionModal.status = \"error\";\n            } else {\n                versionModal.latestVersion = latest;\n                versionModal.workerSource = sourceText;\n                versionModal.checkedAt = Date.now();\n                versionModal.status = computeVersionStatus(cur, latest);\n            }\n        } catch (e) {\n            try { await currentPromise; } catch (e2) { /* ensureCurrentVersion \u5185\u90e8\u5df2\u515c\u5e95 */ }\n            if (seq !== versionModal.reqSeq) return;\n            versionModal.status = \"error\";\n        }\n\n        renderVersionCompare();\n        updateFootVersionHint();\n        // \u82e5\u7528\u6237\u5df2\u5207\u5230\u65e5\u5fd7\u89c6\u56fe\u4e14\u65e5\u5fd7\u5c31\u7eea\uff0c\u540c\u6b65\u5237\u65b0\u300c\u6700\u65b0\u7248\u672c\u300d\u6807\u8bb0\uff08\u4fdd\u6301\u6eda\u52a8\u4f4d\u7f6e\uff09\n        if (versionModal.open && versionModal.view === \"changelog\" && versionModal.clLoaded) {\n            renderChangelogList(true);\n        }\n    }\n\n    /* ---------- \u66f4\u65b0\u65e5\u5fd7\u62c9\u53d6\u3001\u89e3\u6790\u4e0e\u5b89\u5168\u6e32\u67d3 ---------- */\n\n    /**\n     * \u89e3\u6790 CHANGELOG \u6587\u672c\uff1a\n     *   ## [1.0.xxx] - YYYY-MM-DD HH:mm:ss  \u2192 \u7248\u672c\u6761\u76ee\n     *   ### ADD / Change / Debug            \u2192 \u5206\u7ec4\uff08\u7f3a\u5206\u7ec4\u65f6\u6761\u76ee\u5f52\u5165\u9ed8\u8ba4 Change \u7ec4\uff09\n     *   - \u6761\u76ee\u6b63\u6587                          \u2192 \u5217\u8868\u9879\n     */\n    function parseChangelog(text) {\n        var lines = String(text || \"\").replace(/\\r\\n?/g, \"\\n\").split(\"\\n\");\n        var entries = [];\n        var curEntry = null;\n        var curGroup = null;\n\n        for (var i = 0; i < lines.length; i++) {\n            var line = lines[i];\n            var headMatch = /^##\\s+\\[([^\\]]+)\\]\\s*(?:-\\s*(.*))?\\s*$/.exec(line);\n            if (headMatch) {\n                curEntry = {\n                    v: stripVersionPrefix(headMatch[1]),\n                    date: (headMatch[2] || \"\").trim(),\n                    groups: []\n                };\n                entries.push(curEntry);\n                curGroup = null;\n                continue;\n            }\n            var groupMatch = /^###\\s+(.+?)\\s*$/.exec(line);\n            if (groupMatch && curEntry) {\n                var meta = changelogGroupMeta(groupMatch[1]);\n                curGroup = { tag: meta.tag, cls: meta.cls, items: [] };\n                curEntry.groups.push(curGroup);\n                continue;\n            }\n            var itemMatch = /^\\s*[-*]\\s+(\\S.*)$/.exec(line);\n            if (itemMatch && curEntry) {\n                if (!curGroup) {\n                    var fallbackMeta = changelogGroupMeta(\"Change\");\n                    curGroup = { tag: fallbackMeta.tag, cls: fallbackMeta.cls, items: [] };\n                    curEntry.groups.push(curGroup);\n                }\n                curGroup.items.push(itemMatch[1].trim());\n            }\n        }\n\n        var cleaned = [];\n        for (var e = 0; e < entries.length; e++) {\n            var entry = entries[e];\n            if (!entry.v) continue;\n            var validGroups = [];\n            for (var g = 0; g < entry.groups.length; g++) {\n                if (entry.groups[g].items.length) validGroups.push(entry.groups[g]);\n            }\n            if (validGroups.length) {\n                entry.groups = validGroups;\n                cleaned.push(entry);\n            }\n        }\n        return cleaned;\n    }\n\n    /**\n     * \u767d\u540d\u5355\u5185\u8054\u6392\u7248\uff1a\u53ea\u628a\u884c\u5185\u4ee3\u7801\uff08\u53cd\u5f15\u53f7\u5305\u88f9\uff09\u4e0e **bold** \u8f6c\u4e3a code / b \u8282\u70b9\uff0c\u5176\u4f59\u4e00\u5f8b textContent\uff0c\u96f6 innerHTML \u6ce8\u5165\u3002\n     */\n    function appendChangelogInline(parent, text) {\n        var parts = String(text || \"\").split(/(\\x60[^\\x60]+\\x60|\\*\\*[^*]+\\*\\*)/g);\n        for (var i = 0; i < parts.length; i++) {\n            var part = parts[i];\n            if (!part) continue;\n            if (part.length > 2 && part.charCodeAt(0) === 96 && part.charCodeAt(part.length - 1) === 96) {\n                var code = document.createElement(\"code\");\n                code.textContent = part.slice(1, -1);\n                parent.appendChild(code);\n            } else if (part.length > 4 && part.slice(0, 2) === \"**\" && part.slice(-2) === \"**\") {\n                var b = document.createElement(\"b\");\n                b.textContent = part.slice(2, -2);\n                parent.appendChild(b);\n            } else {\n                parent.appendChild(document.createTextNode(part));\n            }\n        }\n    }\n\n    /** \u6e32\u67d3\u65e5\u5fd7\u56fe\u4f8b\u80f6\u56ca\u7684\u53ef\u7528\u6001\u4e0e\u53f3\u4fa7\u63d0\u793a\u5c0f\u5b57\u3002 */\n    function updateChangelogLegend(hasLatest, hasCurrent) {\n        if (vmEls.jumpLatestBtn) vmEls.jumpLatestBtn.disabled = !hasLatest;\n        if (vmEls.jumpCurrentBtn) vmEls.jumpCurrentBtn.disabled = !hasCurrent;\n        if (vmEls.legendNote) vmEls.legendNote.textContent = hasCurrent ? \"\u70b9\u51fb\u5b9a\u4f4d\" : \"\u5f53\u524d\u4e3a\u672a\u53d1\u5e03\u6784\u5efa\";\n    }\n\n    function renderChangelogStatus(message, withRetry) {\n        var box = vmEls.clScroll;\n        if (!box) return;\n        clearNode(box);\n        updateChangelogLegend(false, false);\n        var status = vmNode(\"div\", \"vm-cl-status\");\n        status.appendChild(chainIcon(\"i-info\"));\n        status.appendChild(vmNode(\"span\", \"\", message));\n        if (withRetry) {\n            var retryBtn = vmNode(\"button\", \"vm-inline-btn\", \"\u91cd\u8bd5\");\n            retryBtn.type = \"button\";\n            retryBtn.addEventListener(\"click\", function () {\n                ensureChangelogLoaded(true);\n            });\n            status.appendChild(retryBtn);\n        }\n        box.appendChild(status);\n    }\n\n    /** \u628a\u5df2\u7f13\u5b58\u7684\u66f4\u65b0\u65e5\u5fd7\u6e32\u67d3\u8fdb\u65f6\u95f4\u7ebf\uff0c\u5e76\u540c\u6b65 is-latest / is-current \u5706\u70b9\u3001\u53cc chip \u4e0e\u5b9a\u4f4d\u6309\u94ae\u72b6\u6001\u3002 */\n    function renderChangelogList(preserveScroll) {\n        var box = vmEls.clScroll;\n        if (!box) return;\n        var savedScrollTop = box.scrollTop;\n        clearNode(box);\n\n        var entries = versionModal.clEntries;\n        var latestV = versionModal.latestVersion || \"\";\n        var curV = stripVersionPrefix(versionModal.currentVersion);\n        var hasLatest = false;\n        var hasCurrent = false;\n\n        for (var i = 0; i < entries.length; i++) {\n            var entry = entries[i];\n            var isLatest = latestV ? entry.v === latestV : i === 0;\n            var isCurrent = curV ? entry.v === curV : false;\n            if (isLatest) hasLatest = true;\n            if (isCurrent) hasCurrent = true;\n\n            var item = document.createElement(\"section\");\n            item.className = \"vm-cl-item\" + (isLatest ? \" is-latest\" : \"\") + (isCurrent ? \" is-current\" : \"\");\n\n            var row = vmNode(\"div\", \"vm-cl-row\");\n            row.appendChild(vmNode(\"span\", \"vm-cl-v\", entry.v));\n            if (entry.date) row.appendChild(vmNode(\"span\", \"vm-cl-date\", entry.date));\n\n            var chips = vmNode(\"span\", \"vm-cl-chips\");\n            // \u6700\u65b0 == \u5f53\u524d\u65f6\uff1aCSS \u53ea\u7ed9\u6a59\u8272\u5706\u70b9\uff08.is-latest \u4f18\u5148\u4e8e .is-current\uff09\uff0c\u4f46\u53f3\u4e0a\u89d2\u540c\u65f6\u4fdd\u7559\u4e24\u4e2a chip\n            if (isLatest) chips.appendChild(vmNode(\"span\", \"chip is-info\", \"\u6700\u65b0\"));\n            if (isCurrent) chips.appendChild(vmNode(\"span\", \"chip is-ok\", \"\u5f53\u524d\"));\n            row.appendChild(chips);\n            item.appendChild(row);\n\n            for (var g = 0; g < entry.groups.length; g++) {\n                var group = entry.groups[g];\n                var groupWrap = vmNode(\"div\", \"vm-cl-group\");\n                groupWrap.appendChild(vmNode(\"span\", \"vm-cl-tag \" + group.cls, group.tag));\n                var ul = vmNode(\"ul\", \"vm-cl-list\");\n                for (var it = 0; it < group.items.length; it++) {\n                    var li = document.createElement(\"li\");\n                    appendChangelogInline(li, group.items[it]);\n                    ul.appendChild(li);\n                }\n                groupWrap.appendChild(ul);\n                item.appendChild(groupWrap);\n            }\n            box.appendChild(item);\n        }\n\n        updateChangelogLegend(hasLatest, hasCurrent);\n        if (preserveScroll) box.scrollTop = savedScrollTop;\n        else box.scrollTop = 0;\n    }\n\n    /** \u53ea\u5728\u9996\u6b21\u8fdb\u5165\u65e5\u5fd7\u89c6\u56fe\u62c9\u53d6\uff08\u6210\u529f\u7ed3\u679c\u672c\u6b21\u4f1a\u8bdd\u7f13\u5b58\uff1b\u5931\u8d25\u5141\u8bb8\u70b9\u300c\u91cd\u8bd5\u300d\u91cd\u65b0\u62c9\u53d6\uff09\u3002 */\n    async function ensureChangelogLoaded(force) {\n        if (versionModal.clLoading) return;\n        if (versionModal.clLoaded && !force) {\n            renderChangelogList(false);\n            return;\n        }\n\n        versionModal.clLoading = true;\n        renderChangelogStatus(\"\u6b63\u5728\u52a0\u8f7d\u66f4\u65b0\u65e5\u5fd7\u2026\", false);\n        try {\n            var text = await fetchWithAutoMirror(CHANGELOG_URL, \"\u66f4\u65b0\u65e5\u5fd7\");\n            var entries = HTML_ERROR_PAGE_RE.test(text || \"\") ? [] : parseChangelog(text);\n            if (!entries.length) throw new Error(\"\u66f4\u65b0\u65e5\u5fd7\u5185\u5bb9\u4e3a\u7a7a\");\n            versionModal.clEntries = entries;\n            versionModal.clLoaded = true;\n            // \u62c9\u53d6\u671f\u95f4\u5f39\u7a97\u53ef\u80fd\u88ab\u5173\u95ed\uff1a\u53ea\u66f4\u65b0\u7f13\u5b58\u6570\u636e\uff0c\u4e0d\u5f3a\u884c\u5f39\u7a97\uff1b\u82e5\u4ecd\u5904\u4e8e\u65e5\u5fd7\u89c6\u56fe\u5219\u6e32\u67d3\n            if (versionModal.open && versionModal.view === \"changelog\") {\n                renderChangelogList(false);\n            }\n        } catch (e) {\n            versionModal.clLoaded = false;\n            if (versionModal.open && versionModal.view === \"changelog\") {\n                renderChangelogStatus(\"\u66f4\u65b0\u65e5\u5fd7\u52a0\u8f7d\u5931\u8d25\", true);\n            }\n        } finally {\n            versionModal.clLoading = false;\n        }\n    }\n\n    /** \u56fe\u4f8b\u5b9a\u4f4d\uff1a\u6eda\u52a8\u5230\u6700\u65b0 / \u5f53\u524d\u7248\u672c\u6761\u76ee\u5e76\u77ed\u6682\u95ea\u70c1\u9ad8\u4eae\u3002 */\n    function jumpChangelogTo(kind) {\n        var box = vmEls.clScroll;\n        if (!box) return;\n        var selector = kind === \"current\" ? \".vm-cl-item.is-current\" : \".vm-cl-item.is-latest\";\n        var target = box.querySelector(selector);\n        if (!target) return;\n\n        var top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 6;\n        var nextTop = Math.max(0, top);\n        if (typeof box.scrollTo === \"function\") {\n            try {\n                box.scrollTo({ top: nextTop, behavior: \"smooth\" });\n            } catch (e) {\n                box.scrollTop = nextTop;\n            }\n        } else {\n            box.scrollTop = nextTop;\n        }\n\n        window.clearTimeout(versionModal.clFlashTimer);\n        if (versionModal.clFlashEl) versionModal.clFlashEl.classList.remove(\"is-flash\");\n        target.classList.remove(\"is-flash\");\n        void target.offsetWidth;\n        target.classList.add(\"is-flash\");\n        versionModal.clFlashEl = target;\n        versionModal.clFlashTimer = window.setTimeout(function () {\n            target.classList.remove(\"is-flash\");\n            if (versionModal.clFlashEl === target) versionModal.clFlashEl = null;\n        }, 1000);\n    }\n\n    /* ---------- \u89c6\u56fe\u5207\u6362\u4e0e\u5f39\u7a97\u5f00\u5173 ---------- */\n\n    function switchVersionView(view, moveFocus) {\n        var toChangelog = view === \"changelog\";\n        versionModal.view = toChangelog ? \"changelog\" : \"about\";\n        if (vmEls.aboutView) vmEls.aboutView.hidden = toChangelog;\n        if (vmEls.clView) vmEls.clView.hidden = !toChangelog;\n        if (vmEls.modal) {\n            vmEls.modal.setAttribute(\"aria-labelledby\", toChangelog\n                ? (vmEls.titleCl ? vmEls.titleCl.id : \"version-cl-title\")\n                : (vmEls.titleAbout ? vmEls.titleAbout.id : \"version-modal-title\"));\n            vmEls.modal.scrollTop = 0;\n        }\n\n        if (toChangelog) {\n            // ensureChangelogLoaded \u5185\u90e8\u4f1a\u5728\u5df2\u7f13\u5b58\u6210\u529f\u65f6\u76f4\u63a5\u6e32\u67d3\u5217\u8868\n            ensureChangelogLoaded(false);\n        }\n        if (moveFocus) {\n            focusElementQuietly(toChangelog ? vmEls.modal : vmEls.openClBtn);\n        }\n    }\n\n    function openVersionModal() {\n        if (versionModal.open || !vmEls.backdrop || !vmEls.modal) return;\n        window.clearTimeout(versionModal.closeTimer);\n        window.clearTimeout(versionModal.copyResetTimer);\n        resetCopyWorkerButton();\n\n        versionModal.lastFocus = document.activeElement && typeof document.activeElement.focus === \"function\"\n            ? document.activeElement\n            : el.footVersion;\n        versionModal.open = true;\n        switchVersionView(\"about\", false);\n        renderVersionCompare();\n\n        vmEls.backdrop.hidden = false;\n        document.body.classList.add(\"modal-open\");\n        void vmEls.backdrop.offsetWidth;\n        vmEls.backdrop.classList.add(\"is-open\");\n        vmEls.modal.scrollTop = 0;\n\n        // \u5ef6\u65f6\u805a\u7126\u5f39\u7a97\u5bb9\u5668\uff08preventScroll\uff09\uff0c\u907f\u514d\u6253\u5f00\u77ac\u95f4\u9875\u9762\u8df3\u52a8\n        versionModal.focusTimer = window.setTimeout(function () {\n            if (versionModal.open) focusElementQuietly(vmEls.modal);\n        }, 40);\n\n        checkUpstreamVersion(false);\n    }\n\n    function closeVersionModal() {\n        if (!versionModal.open || !vmEls.backdrop) return;\n        versionModal.open = false;\n        window.clearTimeout(versionModal.focusTimer);\n        window.clearTimeout(versionModal.closeTimer);\n        window.clearTimeout(versionModal.clFlashTimer);\n\n        vmEls.backdrop.classList.remove(\"is-open\");\n        versionModal.closeTimer = window.setTimeout(function () {\n            if (!versionModal.open) vmEls.backdrop.hidden = true;\n        }, 180);\n\n        // \u82e5\u786e\u8ba4\u5f39\u7a97 / \u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97 / \u94fe\u5f0f\u5f39\u7a97\u4ecd\u5728\u6253\u5f00\uff0c\u4e0d\u7c97\u66b4\u79fb\u9664 body \u7684 modal-open\n        if (!modalState.resolve && !wfModalState.open && !(state.chain && state.chain.modalOpen)) {\n            document.body.classList.remove(\"modal-open\");\n        }\n\n        var restoreTo = versionModal.lastFocus;\n        versionModal.lastFocus = null;\n        if (!restoreTo || !document.contains(restoreTo)) restoreTo = el.footVersion;\n        focusElementQuietly(restoreTo);\n    }\n\n    function versionModalFocusable() {\n        var view = versionModal.view === \"changelog\" ? vmEls.clView : vmEls.aboutView;\n        if (!view) return [];\n        var nodes = view.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])');\n        var out = [];\n        for (var i = 0; i < nodes.length; i++) {\n            if (nodes[i].offsetParent !== null) out.push(nodes[i]);\n        }\n        return out;\n    }\n\n    /* ---------- \u590d\u5236 Worker \u6e90\u7801 ---------- */\n\n    function resetCopyWorkerButton() {\n        if (!vmEls.copyBtn) return;\n        window.clearTimeout(versionModal.copyResetTimer);\n        vmEls.copyBtn.classList.remove(\"is-done\");\n        vmEls.copyBtn.classList.remove(\"is-copied\");\n        if (vmEls.copyUse) vmEls.copyUse.setAttribute(\"href\", \"#i-code\");\n        var title = vmEls.copyBtn.querySelector(\".vm-deploy-tx b\");\n        if (title) title.textContent = \"\u590d\u5236 Worker \u6e90\u7801\";\n    }\n\n    function isInvalidWorkerSource(text) {\n        return typeof text !== \"string\" || !text.trim() || HTML_ERROR_PAGE_RE.test(text);\n    }\n\n    async function copyLatestWorkerSource() {\n        var btn = vmEls.copyBtn;\n        if (!btn || btn.disabled) return;\n\n        window.clearTimeout(versionModal.copyResetTimer);\n        resetCopyWorkerButton();\n        btn.disabled = true;\n        btn.setAttribute(\"aria-busy\", \"true\");\n\n        try {\n            // \u4f18\u5148\u590d\u7528\u7248\u672c\u68c0\u67e5\u65f6\u7f13\u5b58\u7684\u4e0a\u6e38 _worker.js \u539f\u6587\uff1b\u6ca1\u6709\u5219\u73b0\u573a\u591a\u955c\u50cf\u62a2\u5360\u62c9\u53d6\n            var text = versionModal.workerSource;\n            if (isInvalidWorkerSource(text)) {\n                text = await fetchWithAutoMirror(WORKER_SRC_URL + \"?_t=\" + Date.now(), \"\u6700\u65b0 Worker \u6e90\u7801\");\n            }\n            if (isInvalidWorkerSource(text)) {\n                resetCopyWorkerButton();\n                toast(\"\u83b7\u53d6\u6700\u65b0\u6e90\u7801\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n                return;\n            }\n            versionModal.workerSource = text;\n\n            var ok = await copyText(text);\n            if (!ok) {\n                resetCopyWorkerButton();\n                toast(\"\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5\", \"err\");\n                return;\n            }\n\n            btn.classList.add(\"is-done\");\n            btn.classList.add(\"is-copied\");\n            if (vmEls.copyUse) vmEls.copyUse.setAttribute(\"href\", \"#i-check\");\n            var title = btn.querySelector(\".vm-deploy-tx b\");\n            if (title) title.textContent = \"\u5df2\u590d\u5236\u6700\u65b0\u6e90\u7801\";\n            toast(\"\u5df2\u590d\u5236\u6700\u65b0 Worker \u6e90\u7801\", \"ok\");\n            versionModal.copyResetTimer = window.setTimeout(resetCopyWorkerButton, 1800);\n        } catch (e) {\n            resetCopyWorkerButton();\n            toast(\"\u83b7\u53d6\u6700\u65b0\u6e90\u7801\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n        } finally {\n            btn.disabled = false;\n            btn.removeAttribute(\"aria-busy\");\n        }\n    }\n\n    /* ---------- \u4e0b\u8f7d Pages.zip ---------- */\n\n    /** \u7531 RAW_MIRROR_DOMAINS \u590d\u7528\u955c\u50cf\u7ad9\u57df\u540d\uff1a\u628a /raw.githubusercontent.com \u524d\u7f00\u6362\u6210 /github.com \u6307\u5411\u4ed3\u5e93\u5f52\u6863\u3002 */\n    function buildPagesZipMirrorUrl(index) {\n        var rawMirror = RAW_MIRROR_DOMAINS[index] || \"\";\n        return rawMirror.replace(\"/raw.githubusercontent.com\", \"/github.com\") + PAGES_ZIP_REPO_PATH;\n    }\n\n    async function downloadLatestPagesZip() {\n        var btn = vmEls.zipBtn;\n        if (!btn || btn.disabled) return;\n\n        var title = btn.querySelector(\".vm-deploy-tx b\");\n        var controllers = [];\n        for (var i = 0; i < RAW_MIRROR_DOMAINS.length; i++) controllers.push(new AbortController());\n        var hasWinner = false;\n\n        btn.disabled = true;\n        btn.setAttribute(\"aria-busy\", \"true\");\n        if (title) title.textContent = \"\u6b63\u5728\u51c6\u5907 Pages.zip\u2026\";\n        toast(\"\u6b63\u5728\u51c6\u5907 Pages.zip\u2026\", \"info\");\n\n        try {\n            var requests = RAW_MIRROR_DOMAINS.map(function (_rawMirror, index) {\n                return (async function () {\n                    var response = await fetchMirrorCandidate(\n                        { url: buildPagesZipMirrorUrl(index) },\n                        controllers[index].signal\n                    );\n                    if (!response || !response.ok) throw new Error(\"HTTP \" + (response ? response.status : 0));\n                    var blob = await response.blob();\n                    if (!blob || !blob.size) throw new Error(\"\u54cd\u5e94\u5185\u5bb9\u4e3a\u7a7a\");\n                    // \u6821\u9a8c zip \u9b54\u6570 PK\uff080x50 0x4b\uff09\uff0c\u62e6\u622a\u8fd4\u56de 200 \u7684 HTML \u9519\u8bef\u9875\n                    var head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());\n                    if (head.length < 2 || head[0] !== 0x50 || head[1] !== 0x4b) {\n                        throw new Error(\"\u54cd\u5e94\u5185\u5bb9\u4e0d\u662f zip \u538b\u7f29\u5305\");\n                    }\n                    return { blob: blob, index: index };\n                })();\n            });\n\n            var winner = null;\n            try {\n                winner = await Promise.any(requests);\n            } catch (allFailed) {\n                // \u5168\u90e8\u955c\u50cf\u5931\u8d25\uff1a\u56de\u9000\u65b0\u7a97\u53e3\u6253\u5f00 GitHub \u539f\u59cb\u5f52\u6863\u5730\u5740\n                var opened = null;\n                try {\n                    opened = window.open(PAGES_ZIP_URL, \"_blank\");\n                    if (opened) {\n                        try { opened.opener = null; } catch (e) { /* \u8de8\u57df\u5ffd\u7565 */ }\n                    }\n                } catch (openErr) {\n                    opened = null;\n                }\n                if (opened === null) {\n                    toast(\"\u6d4f\u89c8\u5668\u62e6\u622a\u4e86\u65b0\u7a97\u53e3\uff0c\u8bf7\u5141\u8bb8\u5f39\u7a97\u540e\u91cd\u8bd5\", \"err\");\n                } else {\n                    toast(\"\u955c\u50cf\u4e0b\u8f7d\u5931\u8d25\uff0c\u5df2\u6253\u5f00 GitHub \u539f\u59cb\u4e0b\u8f7d\u94fe\u63a5\", \"info\");\n                }\n                return;\n            }\n\n            hasWinner = true;\n            for (var c = 0; c < controllers.length; c++) {\n                if (c !== winner.index) {\n                    try { controllers[c].abort(); } catch (e) { /* \u5ffd\u7565 */ }\n                }\n            }\n\n            var fileName = versionModal.latestVersion\n                ? \"Pages v\" + versionModal.latestVersion + \".zip\"\n                : \"Pages.zip\";\n            var blobUrl = URL.createObjectURL(winner.blob);\n            var link = document.createElement(\"a\");\n            link.href = blobUrl;\n            link.download = fileName;\n            link.style.display = \"none\";\n            document.body.appendChild(link);\n            link.click();\n            window.setTimeout(function () {\n                if (link.parentNode) link.parentNode.removeChild(link);\n                URL.revokeObjectURL(blobUrl);\n            }, 1000);\n            toast(\"\u5df2\u5f00\u59cb\u4e0b\u8f7d \" + fileName, \"ok\");\n        } catch (e) {\n            toast(\"Pages.zip \u4e0b\u8f7d\u51c6\u5907\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\", \"err\");\n        } finally {\n            if (!hasWinner) {\n                for (var a = 0; a < controllers.length; a++) {\n                    try { controllers[a].abort(); } catch (e2) { /* \u5ffd\u7565 */ }\n                }\n            }\n            btn.disabled = false;\n            btn.removeAttribute(\"aria-busy\");\n            if (title) title.textContent = \"\u4e0b\u8f7d Pages.zip \u538b\u7f29\u5305\";\n        }\n    }\n\n    /* ---------- \u4e8b\u4ef6\u7ed1\u5b9a\uff08\u53ea\u7ed1\u5b9a\uff0c\u4e0d\u5728 bind/boot \u53d1\u8d77\u4efb\u4f55\u4e0a\u6e38\u8bf7\u6c42\uff09 ---------- */\n\n    function bindVersionModal() {\n        cacheVersionModalEls();\n        if (!el.footVersion || !vmEls.backdrop || !vmEls.modal) return;\n\n        el.footVersion.addEventListener(\"click\", openVersionModal);\n\n        var closeBtns = vmEls.modal.querySelectorAll(\"[data-vm-close]\");\n        for (var i = 0; i < closeBtns.length; i++) {\n            closeBtns[i].addEventListener(\"click\", closeVersionModal);\n        }\n        vmEls.backdrop.addEventListener(\"mousedown\", function (ev) {\n            // \u4ec5\u906e\u7f69\u672c\u8eab\u963b\u6b62\u9ed8\u8ba4\u7126\u70b9\u8f6c\u79fb\uff0c\u907f\u514d mousedown \u9ed8\u8ba4\u884c\u4e3a\u628a\u521a\u5f52\u8fd8\u7684\u7126\u70b9\u8986\u76d6\u56de body\n            if (ev.target === vmEls.backdrop) {\n                ev.preventDefault();\n                closeVersionModal();\n            }\n        });\n\n        document.addEventListener(\"keydown\", function (ev) {\n            // \u53ea\u5904\u7406\u7248\u672c\u5f39\u7a97\u81ea\u8eab\uff0c\u4e0d\u5e72\u6270 modalState / wfModalState / state.chain.modalOpen \u7684\u5904\u7406\u5668\n            if (!versionModal.open) return;\n            if (ev.key === \"Escape\") {\n                ev.preventDefault();\n                closeVersionModal();\n                return;\n            }\n            if (ev.key !== \"Tab\") return;\n            var list = versionModalFocusable();\n            if (!list.length) {\n                ev.preventDefault();\n                focusElementQuietly(vmEls.modal);\n                return;\n            }\n            var first = list[0];\n            var last = list[list.length - 1];\n            var active = document.activeElement;\n            if (ev.shiftKey) {\n                if (active === first || list.indexOf(active) === -1) {\n                    ev.preventDefault();\n                    last.focus();\n                }\n            } else if (active === last || list.indexOf(active) === -1) {\n                ev.preventDefault();\n                first.focus();\n            }\n        });\n\n        if (vmEls.copyBtn) vmEls.copyBtn.addEventListener(\"click\", copyLatestWorkerSource);\n        if (vmEls.zipBtn) vmEls.zipBtn.addEventListener(\"click\", downloadLatestPagesZip);\n        if (vmEls.openClBtn) {\n            vmEls.openClBtn.addEventListener(\"click\", function () {\n                switchVersionView(\"changelog\", true);\n            });\n        }\n        if (vmEls.backAboutBtn) {\n            vmEls.backAboutBtn.addEventListener(\"click\", function () {\n                switchVersionView(\"about\", true);\n            });\n        }\n        if (vmEls.jumpLatestBtn) {\n            vmEls.jumpLatestBtn.addEventListener(\"click\", function () { jumpChangelogTo(\"latest\"); });\n        }\n        if (vmEls.jumpCurrentBtn) {\n            vmEls.jumpCurrentBtn.addEventListener(\"click\", function () { jumpChangelogTo(\"current\"); });\n        }\n    }\n\n    function bind() {\n        bindModal();\n        bindWorkflowModal();\n        bindChain();\n        bindVersionModal();\n\n        el.btnInit.addEventListener(\"click\", runSafely(onInit));\n        el.btnResetSub.addEventListener(\"click\", runSafely(resetSub));\n        el.btnLogout.addEventListener(\"click\", runSafely(logout));\n        el.btnRefresh.addEventListener(\"click\", runSafely(refreshStatus));\n        el.btnCopySub.addEventListener(\"click\", runSafely(copySub));\n        el.btnImportClash.addEventListener(\"click\", runSafely(importClash));\n        el.btnImportShadowrocket.addEventListener(\"click\", runSafely(importShadowrocket));\n        el.btnCopyLogs.addEventListener(\"click\", runSafely(copyLogs));\n        el.btnClearLogs.addEventListener(\"click\", runSafely(clearLogs));\n\n        var actions = document.querySelectorAll(\"[data-action]\");\n        for (var i = 0; i < actions.length; i++) {\n            (function (btn) {\n                var action = btn.getAttribute(\"data-action\");\n                var stage = btn.getAttribute(\"data-cred\");\n                btn.addEventListener(\"click\", function () {\n                    if (action === \"copy-pub\") copyKey(stage, \"pub\", btn);\n                    else if (action === \"copy-priv\") copyKey(stage, \"priv\", btn);\n                });\n            })(actions[i]);\n        }\n    }\n\n    /* ------------------------------ \u94fe\u5f0f\u7ba1\u7406 ------------------------------ */\n\n    /* \u7248\u672c\u95e8\u63a7\u9608\u503c\uff1a/version \u7684 Version \u6700\u540e\u4e00\u6bb5\u6570\u5b57 >= \u8be5\u503c\u624d\u5c55\u793a\u94fe\u5f0f\u7ba1\u7406\u3002\n       \u65e7\u7248\u540e\u7aef\u6ca1\u6709 /api/check\u3001/api/chain\uff0c\u9690\u85cf\u72b6\u6001\u4e0b\u4e0d\u53d1\u8d77\u4efb\u4f55\u94fe\u5f0f\u8bf7\u6c42\u3002 */\n    var CHAIN_MIN_BUILD = 20261227160310;\n\n    /* CM \u4ee3\u7406\u6c60\u4e09\u4e2a\u5217\u8868\uff08\u7b2c\u4e09\u65b9\u6e90\uff0c\u8d70 fetchWithAutoMirror \u591a\u6e90\u62a2\u5360\u62c9\u53d6\uff09\n       \u524d\u7aef\u81ea\u52a8\u6c47\u603b\u4e09\u79cd\u534f\u8bae\uff0c\u4e0d\u518d\u8ba9\u7528\u6237\u9009\u534f\u8bae */\n    var CHAIN_CM_LISTS = {\n        socks5: \"https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/socks5.json\",\n        http: \"https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/http.json\",\n        https: \"https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/https.json\"\n    };\n    var CHAIN_CM_PROTOCOLS = [\"socks5\", \"http\", \"https\"];\n    /* \u5730\u533a\u9009\u9879\u6309\u5927\u6d32\u5206\u7ec4\uff1b\u952e\u4e3a\u4e0a\u6e38\u6761\u76ee\u7684 continent \u5b57\u6bb5\uff08\u7f3a\u5931\u5f52\u4e3a OTHER\uff09 */\n    var CHAIN_CM_CONTINENTS = {\n        AS: { name: \"\u4e9a\u6d32\", emoji: \"\ud83c\udf0f\", order: 1 },\n        EU: { name: \"\u6b27\u6d32\", emoji: \"\ud83c\udf0d\", order: 2 },\n        NA: { name: \"\u5317\u7f8e\u6d32\", emoji: \"\ud83c\udf0e\", order: 3 },\n        SA: { name: \"\u5357\u7f8e\u6d32\", emoji: \"\ud83c\udf0e\", order: 4 },\n        AF: { name: \"\u975e\u6d32\", emoji: \"\ud83c\udf0d\", order: 5 },\n        OC: { name: \"\u5927\u6d0b\u6d32\", emoji: \"\ud83c\udf0f\", order: 6 },\n        AN: { name: \"\u5357\u6781\u6d32\", emoji: \"\u2744\ufe0f\", order: 7 },\n        OTHER: { name: \"\u5176\u4ed6\", emoji: \"\ud83c\udf0d\", order: 8 }\n    };\n    var RAW_GITHUB_PREFIX = \"https://raw.githubusercontent.com\";\n    var RAW_MIRROR_DOMAINS = [\n        \"https://github.090227.xyz/raw.githubusercontent.com\",\n        \"https://github.cmliussss.com/raw.githubusercontent.com\",\n        \"https://github.cmliussss.net/raw.githubusercontent.com\"\n    ];\n\n    /* \u4e0e\u540e\u7aef\u4e00\u81f4\uff1amihomo \u4fdd\u7559\u540d / WARP \u8282\u70b9\u540d\u5f62\u6001 / VPN Gate \u8282\u70b9\u540d\u5f62\u6001 */\n    var CHAIN_RESERVED_NAMES = [\"\ud83d\ude80 \u8282\u70b9\u9009\u62e9\", \"\u26a1 \u81ea\u52a8\u9009\u62e9\", \"\ud83c\udfe0 \u843d\u5730\u9009\u62e9\", \"DIRECT\", \"REJECT\", \"GLOBAL\", \"PASS\"];\n    var CHAIN_WARP_LABELS = [\"AmneziaWG\", \"MASQUE_H2\", \"MASQUE_H3\"];\n    var CHAIN_WARP_NAME_RE = /^(?:AmneziaWG|MASQUE_H2|MASQUE_H3)(?:-\\d+)+$/;\n    var CHAIN_VPNGATE_NAME_RE = /-(?:\u4f4f\u5b85|\u673a\u623f)-\\d+$/;\n    /* CM \u6c60\u6761\u76ee\u9a8c\u8bc1\u5e76\u53d1\u5ea6 / \u5df2\u6dfb\u52a0\u8282\u70b9\u5168\u90e8\u6d4b\u8bd5\u5e76\u53d1\u5ea6 */\n    var CHAIN_CM_CHECK_WORKERS = 6;\n    var CHAIN_TEST_ALL_WORKERS = 4;\n    /* \u5355\u8282\u70b9\u6d4b\u8bd5\u5bb9\u9519\uff1a\u540c\u4e00\u6b21\u6d4b\u8bd5\u6700\u591a\u5c1d\u8bd5 3 \u6b21\uff08\u4efb\u4e00\u6b21\u6210\u529f\u5373\u5224\u53ef\u7528\uff09\uff0c\u5931\u8d25\u95f4\u9694 400ms */\n    var CHAIN_TEST_MAX_ATTEMPTS = 3;\n    var CHAIN_TEST_RETRY_DELAY = 400;\n    /* \u6d4b\u8bd5\u7ed3\u679c\u6d4f\u89c8\u5668\u7f13\u5b58\uff1alocalStorage \u952e + \u6709\u6548\u671f 5 \u5206\u949f\uff08\u53ea\u5b58 ok / fail\uff0c\u4e0d\u5b58 testing\uff09 */\n    var CHAIN_TEST_CACHE_KEY = \"warp.chain.test.cache.v1\";\n    var CHAIN_TEST_CACHE_TTL = 5 * 60 * 1000;\n\n    var chainEl = {};\n    var chainKeydownBound = false;\n    var chainSortBound = false;\n\n    /* \u62d6\u62fd\u6392\u5e8f\uff08Pointer Events\uff09\uff1a\u957f\u6309\u63d0\u8d77\u9608\u503c / \u4f4d\u79fb\u9608\u503c / \u8d34\u8fb9\u81ea\u52a8\u6eda\u52a8 / \u6d6e\u5361\u907f\u8ba9 */\n    var CHAIN_HOLD_MS = 420;\n    var CHAIN_MOUSE_SLOP = 5;\n    var CHAIN_TOUCH_SLOP = 10;\n    var CHAIN_AUTOSCROLL_EDGE = 76;\n    var CHAIN_AUTOSCROLL_STEP = 16;\n    var CHAIN_GHOST_OFFSET = 28;\n    var CHAIN_FLIP_MS = 200;\n    /* \u884c\u5185\u4e8c\u6b21\u786e\u8ba4\uff1a\u70b9\u300c\u5220\u9664\u300d\u53d8\u300c\u786e\u5b9a\u300d\uff0c\u8d85\u8fc7\u8be5\u65f6\u957f\u672a\u518d\u70b9\u81ea\u52a8\u8fd8\u539f */\n    var CHAIN_DELETE_CONFIRM_MS = 4000;\n\n    /* \u6309\u538b\u6001\uff1a{pointerId, id, mode(mouse|touch), x0, y0, card, timer} */\n    var chainPress = null;\n    /* \u62d6\u62fd\u6001\uff1a{id, fromIndex, slot, mode(mouse|touch|long|keyboard), pointerId, ghost, ox, oy, lastX, lastY, card, slotEl} */\n    var chainDragState = null;\n    var chainAutoScrollRaf = 0;\n    var chainAnnounceTimer = 0;\n\n    /** \u7f13\u5b58\u94fe\u5f0f\u7ba1\u7406\u76f8\u5173 DOM\uff08\u811a\u672c\u4f4d\u4e8e body \u5c3e\u90e8\uff0c\u8c03\u7528\u65f6\u8282\u70b9\u5df2\u5b58\u5728\uff09\u3002 */\n    function cacheChainEls() {\n        chainEl = {\n            panel: $(\"chain-panel\"),\n            meta: $(\"chain-meta\"),\n            summary: $(\"chain-summary\"),\n            list: $(\"chain-list\"),\n            empty: $(\"chain-empty\"),\n            sortHud: $(\"sort-hud\"),\n            hudName: $(\"hud-name\"),\n            hudPos: $(\"hud-pos\"),\n            hudHint: $(\"hud-hint\"),\n            srLive: $(\"chain-sr-live\"),\n            btnAdd: $(\"btn-chain-add\"),\n            btnTestAll: $(\"btn-chain-test-all\"),\n            modalBackdrop: $(\"chain-modal-backdrop\"),\n            modal: $(\"chain-modal\"),\n            modalClose: $(\"chain-modal-close\"),\n            modeCustom: $(\"chain-mode-custom\"),\n            modeCm: $(\"chain-mode-cm\"),\n            paneCustom: $(\"chain-pane-custom\"),\n            paneCm: $(\"chain-pane-cm\"),\n            name: $(\"chain-name\"),\n            nameError: $(\"chain-name-error\"),\n            protocol: $(\"chain-protocol\"),\n            protocolHint: $(\"chain-protocol-hint\"),\n            port: $(\"chain-port\"),\n            host: $(\"chain-host\"),\n            username: $(\"chain-username\"),\n            password: $(\"chain-password\"),\n            passToggle: $(\"chain-pass-toggle\"),\n            formError: $(\"chain-form-error\"),\n            btnCheck: $(\"btn-chain-check\"),\n            btnCheckText: $(\"btn-chain-check-text\"),\n            btnSubmit: $(\"btn-chain-submit\"),\n            checkResult: $(\"chain-check-result\"),\n            preview: $(\"chain-url-preview\"),\n            previewCode: $(\"chain-preview-code\"),\n            previewExtra: $(\"chain-preview-extra\"),\n            cmRegion: $(\"chain-cm-region\"),\n            cmSummary: $(\"chain-cm-summary\"),\n            cmLoad: $(\"btn-chain-cm-load\"),\n            cmOnlyUsable: $(\"chain-cm-only-usable\"),\n            cmStatus: $(\"chain-cm-status\"),\n            cmEmpty: $(\"chain-cm-empty\"),\n            cmList: $(\"chain-cm-list\")\n        };\n    }\n\n    function chainErrText(err) {\n        if (!err) return \"\u672a\u77e5\u9519\u8bef\";\n        return err && err.message ? err.message : String(err);\n    }\n\n    /** \u53d6 Version \u6700\u540e\u4e00\u6bb5\u6570\u5b57\uff1b\u975e\u6570\u5b57 / \u7f3a\u5931\u8fd4\u56de 0\u3002 */\n    function chainBuildNumber(raw) {\n        if (typeof raw !== \"string\") return 0;\n        var parts = raw.split(\".\");\n        var tail = parts.length ? parts[parts.length - 1] : \"\";\n        if (!/^\\d+$/.test(tail)) return 0;\n        var num = Number(tail);\n        return isFinite(num) ? num : 0;\n    }\n\n    /** \u6784\u9020\u5c0f\u56fe\u6807\u8282\u70b9\uff08\u4e0e toast \u7528\u6cd5\u4e00\u81f4\uff0c\u907f\u514d innerHTML\uff09\u3002 */\n    function chainIcon(id) {\n        var svg = document.createElementNS(SVG_NS, \"svg\");\n        svg.setAttribute(\"class\", \"icon\");\n        svg.setAttribute(\"aria-hidden\", \"true\");\n        var use = document.createElementNS(SVG_NS, \"use\");\n        use.setAttribute(\"href\", \"#\" + id);\n        svg.appendChild(use);\n        return svg;\n    }\n\n    /** \u7248\u672c\u8fbe\u6807\u540e\u542f\u7528\u9762\u677f\uff1a\u79fb\u9664 hidden \u5e76\u52a0\u8f7d\u5217\u8868\uff08\u6b64\u524d\u4e0d\u5f97\u53d1\u4efb\u4f55\u94fe\u5f0f\u8bf7\u6c42\uff09\u3002 */\n    function enableChainPanel() {\n        if (state.chain.enabled) return;\n        state.chain.enabled = true;\n        if (chainEl.panel) chainEl.panel.hidden = false;\n        // \u5217\u8868\u5230\u4f4d\u524d\u5148\u6309\u7a7a\u6001\u5c55\u793a\uff1a\u6458\u8981\u884c\u6574\u884c\u9690\u85cf\uff0c\u907f\u514d\u4e0e #chain-empty \u51fa\u73b0\u4e24\u53e5\u540c\u4e49\u6587\u6848\n        if (chainEl.meta) chainEl.meta.hidden = true;\n        log(\"\u5df2\u542f\u7528\u94fe\u5f0f\u7ba1\u7406\uff08\u540e\u7aef\u7248\u672c \" + (state.chain.version || \"\u672a\u77e5\") + \"\uff09\", \"info\");\n        loadChainList();\n    }\n\n    /* ---------- \u6d4b\u8bd5\u7ed3\u679c\u7f13\u5b58\uff08localStorage\uff0c5 \u5206\u949f\u6709\u6548\u671f\uff09 ---------- */\n\n    /** \u8bfb\u53d6\u7f13\u5b58\u6620\u5c04\uff1blocalStorage \u4e0d\u53ef\u7528 / \u5185\u5bb9\u635f\u574f / \u975e\u666e\u901a\u5bf9\u8c61\u4e00\u5f8b\u964d\u7ea7\u4e3a\u7a7a\u6620\u5c04\uff08\u4e0d\u629b\u9519\uff09\u3002 */\n    function chainCacheReadAll() {\n        try {\n            if (!window || !window.localStorage) return {};\n            var raw = window.localStorage.getItem(CHAIN_TEST_CACHE_KEY);\n            if (!raw) return {};\n            var data = JSON.parse(raw);\n            if (!data || typeof data !== \"object\" || Array.isArray(data)) return {};\n            return data;\n        } catch (e) {\n            return {};\n        }\n    }\n\n    function chainCacheSaveAll(map) {\n        try {\n            if (!window || !window.localStorage) return;\n            window.localStorage.setItem(CHAIN_TEST_CACHE_KEY, JSON.stringify(map || {}));\n        } catch (e) {\n            /* \u9690\u79c1\u6a21\u5f0f / \u914d\u989d\u4e0d\u8db3\uff1a\u7f13\u5b58\u4ec5\u5728\u672c\u6b21\u5185\u5b58\u751f\u6548 */\n        }\n    }\n\n    /**\n     * \u628a\u4e00\u6761\u7f13\u5b58\u8bb0\u5f55\u5f52\u4e00\u5316\u6210\u6d4b\u8bd5\u72b6\u6001\uff1b\u8d85\u8fc7 5 \u5206\u949f\u6709\u6548\u671f\u3001\u65f6\u95f4\u6233\u5f02\u5e38\u6216\u7ed3\u6784\u975e\u6cd5\u8fd4\u56de null\u3002\n     * @param {any} entry \u7f13\u5b58\u6761\u76ee {ts, status}\n     * @param {number} [now] \u5f53\u524d\u65f6\u95f4\u6233\uff08\u6beb\u79d2\uff09\uff0c\u7f3a\u7701\u53d6 Date.now()\n     * @returns {object|null} \u53ef\u7528\u7684\u6d4b\u8bd5\u72b6\u6001\uff08\u4ec5 ok / fail\uff09\n     */\n    function chainCacheEntryStatus(entry, now) {\n        if (!entry || typeof entry !== \"object\") return null;\n        var ts = Number(entry.ts);\n        var current = typeof now === \"number\" ? now : Date.now();\n        if (!isFinite(ts) || ts <= 0) return null;\n        var age = current - ts;\n        if (age < 0 || age > CHAIN_TEST_CACHE_TTL) return null;\n        var st = entry.status;\n        if (!st || typeof st !== \"object\") return null;\n        if (st.state === \"ok\") {\n            return {\n                state: \"ok\",\n                ms: Number(st.ms) || 0,\n                error: \"\",\n                ip: typeof st.ip === \"string\" ? st.ip : \"\",\n                country: typeof st.country === \"string\" ? st.country : \"\",\n                /* \u65e7\u7f13\u5b58\u6761\u76ee\u6ca1\u6709 geo \u5b57\u6bb5\uff1a\u7f3a\u5931\u6309\u7a7a\u4e32\u5904\u7406\uff0c\u5361\u7247\u81ea\u52a8\u964d\u7ea7\u4e3a\u300c\u53ea\u6709 IP\u300d */\n                countryCode: typeof st.countryCode === \"string\" ? st.countryCode : \"\",\n                city: typeof st.city === \"string\" ? st.city : \"\"\n            };\n        }\n        if (st.state === \"fail\") {\n            return { state: \"fail\", ms: 0, error: st.error ? String(st.error) : \"\u9a8c\u8bc1\u5931\u8d25\" };\n        }\n        return null;\n    }\n\n    /** \u628a\u4e00\u6b21\u6d4b\u8bd5\u7ed3\u679c\u5199\u5165\u7f13\u5b58\uff08\u4ec5 ok / fail\uff1btesting \u72b6\u6001\u4e0d\u7f13\u5b58\uff09\u3002 */\n    function chainCacheStoreResult(id, status) {\n        if (!id || !status) return;\n        if (status.state !== \"ok\" && status.state !== \"fail\") return;\n        var map = chainCacheReadAll();\n        if (status.state === \"ok\") {\n            map[id] = {\n                ts: Date.now(),\n                status: {\n                    state: \"ok\",\n                    ms: Number(status.ms) || 0,\n                    error: \"\",\n                    ip: status.ip ? String(status.ip) : \"\",\n                    country: status.country ? String(status.country) : \"\",\n                    countryCode: status.countryCode ? String(status.countryCode) : \"\",\n                    city: status.city ? String(status.city) : \"\"\n                }\n            };\n        } else {\n            map[id] = {\n                ts: Date.now(),\n                status: { state: \"fail\", ms: 0, error: status.error ? String(status.error) : \"\u9a8c\u8bc1\u5931\u8d25\" }\n            };\n        }\n        chainCacheSaveAll(map);\n    }\n\n    /** \u5220\u9664\u5355\u4e2a\u8282\u70b9\u7684\u7f13\u5b58\uff08\u8282\u70b9\u88ab\u5220\u9664\u65f6\u8c03\u7528\uff09\u3002 */\n    function chainCacheDrop(id) {\n        if (!id) return;\n        var map = chainCacheReadAll();\n        if (!Object.prototype.hasOwnProperty.call(map, id)) return;\n        delete map[id];\n        chainCacheSaveAll(map);\n    }\n\n    /* ---------- \u5df2\u6dfb\u52a0\u8282\u70b9\u5217\u8868 ---------- */\n\n    function findChainNodeById(id) {\n        for (var i = 0; i < state.chain.nodes.length; i += 1) {\n            if (state.chain.nodes[i] && state.chain.nodes[i].id === id) return state.chain.nodes[i];\n        }\n        return null;\n    }\n\n    /**\n     * \u8282\u70b9\u6d4b\u8bd5\u72b6\u6001 \u2192 \u5c55\u793a\u4fe1\u606f\uff08\u4f9b\u72b6\u6001 chip\u3001aria-label\u3001title \u5171\u7528\uff09\u3002\n     * \u8bed\u4e49\u7ea6\u5b9a\uff1ams \u662f Cloudflare \u8fb9\u7f18\u8282\u70b9\u5230\u4ee3\u7406\u7684\u63a2\u6d4b\u8017\u65f6\uff0c\u53ea\u8868\u793a\u53ef\u7528\u6027\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\u3002\n     * @param {object} node \u94fe\u5f0f\u8282\u70b9\n     */\n    function chainStatusInfo(node) {\n        var st = node && node.id ? state.chain.statuses[node.id] : null;\n        if (!st || st.state === \"idle\") {\n            return { state: \"idle\", text: \"\u672a\u6d4b\u8bd5\", cls: \"is-muted\", full: \"\u5c1a\u672a\u6d4b\u8bd5\" };\n        }\n        if (st.state === \"testing\") {\n            var attempt = Number(st.attempt) || 0;\n            var retryFull = attempt > 1\n                ? \"\u6b63\u5728\u9a8c\u8bc1\u4ee3\u7406\u53ef\u7528\u6027\uff08\u7b2c \" + attempt + \"/\" + CHAIN_TEST_MAX_ATTEMPTS + \" \u6b21\u5c1d\u8bd5\uff09\"\n                : \"\u6b63\u5728\u9a8c\u8bc1\u4ee3\u7406\u53ef\u7528\u6027\";\n            return { state: \"testing\", text: \"\u6d4b\u8bd5\u4e2d\u2026\", cls: \"is-warn\", full: retryFull, spin: true };\n        }\n        if (st.state === \"ok\") {\n            var ms = Number(st.ms) || 0;\n            var geoParts = [];\n            if (st.country) geoParts.push(String(st.country));\n            if (st.city) geoParts.push(String(st.city));\n            var geoText = geoParts.join(\" \u00b7 \");\n            var ipPart = st.ip\n                ? \" \u00b7 \u843d\u5730 IP \" + String(st.ip) + (geoText ? \"\uff08\" + geoText + \"\uff09\" : \"\")\n                : \"\";\n            return {\n                state: \"ok\",\n                text: \"\u53ef\u7528 \u00b7 \" + ms + \" ms\",\n                cls: \"is-ok\",\n                full: \"\u53ef\u7528 \u00b7 \" + ms + \" \u6beb\u79d2\" + ipPart\n                    + \"\uff08Cloudflare \u8fb9\u7f18\u8282\u70b9\u5230\u4ee3\u7406\u7684\u63a2\u6d4b\u8017\u65f6\uff0c\u4ec5\u8868\u793a\u53ef\u7528\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\uff09\"\n            };\n        }\n        var reason = st.error ? String(st.error) : \"\u9a8c\u8bc1\u5931\u8d25\";\n        /* \u5361\u7247 chip \u53ea\u5199\u300c\u4e0d\u53ef\u7528\u300d\uff0c\u5b8c\u6574\u539f\u56e0\u4ea4\u7ed9 title / aria-label\uff0c\u907f\u514d\u6491\u5bbd\u6807\u7b7e\u884c */\n        return { state: \"fail\", text: \"\u4e0d\u53ef\u7528\", cls: \"is-danger\", full: \"\u4e0d\u53ef\u7528\uff1a\" + reason };\n    }\n\n    /** \u5361\u7247\u8bfb\u5c4f\u6587\u6848\uff1a\u4f4d\u6b21 + \u540d\u79f0 + \u72b6\u6001\u5168\u6587 + \u952e\u76d8\u6392\u5e8f\u63d0\u793a\u3002 */\n    function chainCardAria(node, index) {\n        var info = chainStatusInfo(node);\n        var pos = (typeof index === \"number\" && index >= 0 ? index : 0) + 1;\n        return \"\u7b2c \" + pos + \" \u4f4d \" + (node && node.name ? node.name : \"\") + \"\uff0c\" + info.full\n            + \"\u3002\u6309\u7a7a\u683c\u6216\u56de\u8f66\u63d0\u8d77\u5e76\u8c03\u6574\u987a\u5e8f\";\n    }\n\n    /**\n     * \u843d\u5730 IP \u80f6\u56ca\uff08\u70b9\u51fb\u590d\u5236\uff09\u3002\n     * @param {string} ip /api/check \u8fd4\u56de\u7684\u843d\u5730\u51fa\u53e3 IP\n     * @returns {HTMLElement}\n     */\n    function chainIpPill(ip) {\n        var text = String(ip || \"\");\n        var btn = document.createElement(\"button\");\n        btn.type = \"button\";\n        btn.className = \"ip-pill\";\n        btn.setAttribute(\"data-act\", \"copy-ip\");\n        btn.setAttribute(\"data-ip\", text);\n        btn.setAttribute(\"title\", \"\u70b9\u51fb\u590d\u5236\u843d\u5730 IP\");\n        btn.setAttribute(\"aria-label\", \"\u590d\u5236\u843d\u5730 IP \" + text);\n        var key = document.createElement(\"span\");\n        key.className = \"ip-pill-k\";\n        key.textContent = \"\u843d\u5730 IP\";\n        btn.appendChild(key);\n        var val = document.createElement(\"code\");\n        val.className = \"ip-pill-v\";\n        val.textContent = text;\n        btn.appendChild(val);\n        var icon = chainIcon(\"i-copy\");\n        icon.setAttribute(\"class\", \"icon ip-pill-copy\");\n        btn.appendChild(icon);\n        btn.addEventListener(\"click\", function () { chainCopyIp(btn); });\n        return btn;\n    }\n\n    /** \u843d\u5730\u5730\u533a\u5fbd\u6807\uff1a[countryCode] \u57ce\u5e02\uff1b\u4e09\u9879\u5168\u7f3a\u65f6\u8fd4\u56de null\uff08\u4e0d\u5360\u4f4d\uff09\u3002 */\n    function chainGeoNode(st) {\n        if (!st) return null;\n        if (!st.countryCode && !st.city && !st.country) return null;\n        var wrap = document.createElement(\"span\");\n        wrap.className = \"ip-geo\";\n        var titleParts = [];\n        if (st.country) titleParts.push(String(st.country));\n        if (st.city) titleParts.push(String(st.city));\n        var title = titleParts.join(\" \u00b7 \") + (st.countryCode ? \"\uff08\" + String(st.countryCode) + \"\uff09\" : \"\");\n        wrap.setAttribute(\"title\", title);\n        if (st.countryCode) {\n            var cc = document.createElement(\"span\");\n            cc.className = \"geo-cc\";\n            cc.textContent = String(st.countryCode);\n            wrap.appendChild(cc);\n        }\n        var city = document.createElement(\"span\");\n        city.className = \"geo-city\";\n        city.textContent = String(st.city || st.country || \"\");\n        wrap.appendChild(city);\n        return wrap;\n    }\n\n    /**\n     * \u843d\u5730 IP \u884c\uff08\u94fe\u5f0f\u5361\u7247 / CM \u6761\u76ee\u5171\u7528\uff09\uff1a\u53ef\u7528\u4e14\u6709 ip \u2192 \u80f6\u56ca\uff1b\u5176\u4f59\u6309\u72b6\u6001\u7ed9\u5360\u4f4d\u6587\u6848\u3002\n     * @param {HTMLElement} wrap \u5bb9\u5668\uff08\u4f1a\u88ab\u6e05\u7a7a\u540e\u91cd\u5efa\uff09\n     * @param {object|null} st \u6d4b\u8bd5\u72b6\u6001\n     * @param {string} [pendingText] \u672a\u6d4b\u8bd5 / \u5f85\u9a8c\u8bc1\u65f6\u7684\u5360\u4f4d\u6587\u6848\n     */\n    function chainFillIpLine(wrap, st, pendingText) {\n        if (!wrap) return;\n        wrap.textContent = \"\";\n        var phase = st && st.state ? String(st.state) : \"idle\";\n        if (phase === \"ok\" && st && st.ip) {\n            wrap.appendChild(chainIpPill(st.ip));\n            return;\n        }\n        if (phase === \"testing\") {\n            var testing = document.createElement(\"span\");\n            testing.className = \"ip-empty\";\n            var spin = document.createElement(\"span\");\n            spin.className = \"chip-spin\";\n            spin.setAttribute(\"aria-hidden\", \"true\");\n            testing.appendChild(spin);\n            var testingText = document.createElement(\"span\");\n            testingText.textContent = \"\u6b63\u5728\u83b7\u53d6\u843d\u5730 IP\u2026\";\n            testing.appendChild(testingText);\n            wrap.appendChild(testing);\n            return;\n        }\n        if (phase === \"fail\" || phase === \"ok\") {\n            var fail = document.createElement(\"span\");\n            fail.className = \"ip-empty is-fail\";\n            fail.setAttribute(\"title\", st && st.error ? String(st.error) : \"\u9a8c\u8bc1\u5931\u8d25\");\n            fail.textContent = \"\u672a\u83b7\u53d6\u5230\u843d\u5730 IP\";\n            wrap.appendChild(fail);\n            return;\n        }\n        var idle = document.createElement(\"span\");\n        idle.className = \"ip-empty\";\n        idle.textContent = pendingText || \"\u672a\u6d4b\u8bd5 \u00b7 \u6682\u65e0\u843d\u5730 IP\";\n        wrap.appendChild(idle);\n    }\n\n    /**\n     * \u5361\u7247\u7b2c\u4e8c\u884c\uff1a\u843d\u5730 IP \u80f6\u56ca\uff08+ \u5730\u533a\u5fbd\u6807\uff09\uff1b\u672a\u6d4b\u8bd5 / \u6d4b\u8bd5\u4e2d / \u4e0d\u53ef\u7528\u7ed9\u4e09\u6001\u5360\u4f4d\u3002\n     * @param {HTMLElement} wrap .chain-card-meta \u5bb9\u5668\uff08\u4f1a\u88ab\u6e05\u7a7a\u540e\u91cd\u5efa\uff09\n     * @param {object} node \u94fe\u5f0f\u8282\u70b9\n     */\n    function chainFillCardMeta(wrap, node) {\n        if (!wrap) return;\n        var st = node && node.id ? state.chain.statuses[node.id] : null;\n        chainFillIpLine(wrap, st);\n        if (st && st.state === \"ok\" && st.ip) {\n            var geo = chainGeoNode(st);\n            if (geo) wrap.appendChild(geo);\n        }\n    }\n\n    /** \u70b9\u51fb\u843d\u5730 IP \u80f6\u56ca\uff1a\u590d\u5236\u5230\u526a\u8d34\u677f\u5e76\u7ed9\u51fa\u300c\u5df2\u590d\u5236\u300d\u53cd\u9988\uff08\u526a\u8d34\u677f\u4e0d\u53ef\u7528\u4e5f\u4e0d\u62a5\u9519\uff09\u3002 */\n    function chainCopyIp(btn) {\n        if (!btn) return;\n        var ip = btn.getAttribute(\"data-ip\") || \"\";\n        if (!ip) return;\n        try {\n            if (typeof navigator !== \"undefined\" && navigator && navigator.clipboard && navigator.clipboard.writeText) {\n                var pr = navigator.clipboard.writeText(ip);\n                if (pr && typeof pr.catch === \"function\") pr.catch(function () { /* \u526a\u8d34\u677f\u4e0d\u53ef\u7528\u65f6\u4ecd\u7ed9\u51fa\u590d\u5236\u53cd\u9988 */ });\n            }\n        } catch (e) {\n            /* \u5ffd\u7565\uff1a\u6743\u9650\u88ab\u62d2 / \u975e\u5b89\u5168\u4e0a\u4e0b\u6587 */\n        }\n        if (btn.classList) btn.classList.add(\"is-copied\");\n        var key = null;\n        var use = null;\n        try {\n            key = typeof btn.querySelector === \"function\" ? btn.querySelector(\".ip-pill-k\") : null;\n            use = typeof btn.querySelector === \"function\" ? btn.querySelector(\"use\") : null;\n        } catch (e) {\n            key = null;\n            use = null;\n        }\n        if (key) key.textContent = \"\u5df2\u590d\u5236\";\n        if (use) use.setAttribute(\"href\", \"#i-check\");\n        if (btn._chainCopyTimer) window.clearTimeout(btn._chainCopyTimer);\n        btn._chainCopyTimer = window.setTimeout(function () {\n            if (btn.classList) btn.classList.remove(\"is-copied\");\n            if (key) key.textContent = \"\u843d\u5730 IP\";\n            if (use) use.setAttribute(\"href\", \"#i-copy\");\n        }, 1800);\n        toast(\"\u5df2\u590d\u5236\u843d\u5730 IP \" + ip, \"ok\");\n    }\n\n    /** \u5355\u5f20\u5361\u7247\u7684\u5c40\u90e8\u5237\u65b0\uff1a\u72b6\u6001 chip / \u843d\u5730 IP \u884c / \u6309\u94ae\u53ef\u7528\u6027 / \u8bfb\u5c4f\u6587\u6848\u3002 */\n    function updateChainItem(node) {\n        if (!node || !node.id) return;\n        var refs = state.chain.itemEls[node.id];\n        if (!refs) return;\n        var info = chainStatusInfo(node);\n        if (refs.status) {\n            setClass(refs.status, \"chip chain-status \" + info.cls);\n            refs.status.setAttribute(\"title\", info.full);\n            refs.status.setAttribute(\"aria-label\", info.full);\n            /* \u72b6\u6001\u56fe\u6807\u53ef\u80fd\u662f\u5706\u70b9\u6216 spinner\uff1a\u6574\u7ec4\u91cd\u5efa\u4fdd\u8bc1\u5207\u6362\u5e72\u51c0 */\n            refs.status.textContent = \"\";\n            var lead = document.createElement(\"span\");\n            lead.className = info.spin ? \"chip-spin\" : \"chip-dot\";\n            lead.setAttribute(\"aria-hidden\", \"true\");\n            refs.status.appendChild(lead);\n            refs.status.appendChild(refs.statusText);\n        }\n        if (refs.statusText) refs.statusText.textContent = info.text;\n        chainFillCardMeta(refs.meta, node);\n        var busy = info.state === \"testing\";\n        if (refs.btnTest) refs.btnTest.disabled = busy || state.chain.testingAll;\n        if (refs.btnDel) refs.btnDel.disabled = busy;\n        if (refs.root) {\n            var index = chainIndexOfNodeId(node.id);\n            refs.root.setAttribute(\"aria-label\", chainCardAria(node, index));\n        }\n    }\n\n    function updateChainSummary(extra) {\n        if (!chainEl.summary) return;\n        var nodes = state.chain.nodes;\n        var total = nodes.length;\n        var removedCount = Array.isArray(state.chain.removed) ? state.chain.removed.length : 0;\n        if (!total && !removedCount) {\n            // \u7a7a\u6001\u7531 #chain-empty \u627f\u8f7d\uff08\u56fe\u6807 + \u6807\u9898 + \u63cf\u8ff0\uff09\uff0c\u6458\u8981\u6574\u884c\u9690\u85cf\u4ee5\u907f\u514d\u4e24\u53e5\u540c\u4e49\u6587\u6848\u53e0\u52a0\n            if (chainEl.meta) chainEl.meta.hidden = true;\n            chainEl.summary.hidden = true;\n            chainEl.summary.textContent = \"\u5c1a\u672a\u6dfb\u52a0\u94fe\u5f0f\u843d\u5730\u8282\u70b9\";\n            return;\n        }\n        if (chainEl.meta) chainEl.meta.hidden = false;\n        chainEl.summary.hidden = false;\n        var tested = 0;\n        var ok = 0;\n        for (var i = 0; i < total; i += 1) {\n            var st = nodes[i] && nodes[i].id ? state.chain.statuses[nodes[i].id] : null;\n            if (st && (st.state === \"ok\" || st.state === \"fail\")) {\n                tested += 1;\n                if (st.state === \"ok\") ok += 1;\n            }\n        }\n        var text = total > 0 ? \"\u5df2\u6dfb\u52a0 \" + total + \" \u4e2a\u94fe\u5f0f\u843d\u5730\u8282\u70b9\" : \"\u6682\u65e0\u5728\u4f4d\u94fe\u5f0f\u8282\u70b9\";\n        if (extra) text += \" \u00b7 \" + extra;\n        else if (tested > 0) text += \" \u00b7 \u53ef\u7528 \" + ok + \"/\" + tested;\n        if (removedCount > 0) text += \" \u00b7 \u5df2\u5220\u9664 \" + removedCount + \" \u4e2a\u5f85\u64a4\u56de\";\n        chainEl.summary.textContent = text;\n    }\n\n    /* ---------- \u62d6\u62fd\u6392\u5e8f\uff08Pointer Events\uff1a\u957f\u6309\u63d0\u8d77 / \u9f20\u6807\u4f4d\u79fb / \u952e\u76d8 / FLIP / \u843d\u4f4d\u69fd / HUD\uff09 ---------- */\n\n    /** \u4e8b\u4ef6\u76ee\u6807\u662f\u5426\u843d\u5728\u6309\u94ae / \u94fe\u63a5 / \u8868\u5355\u63a7\u4ef6\u4e0a\uff08\u8fd9\u4e9b\u4f4d\u7f6e\u6309\u4e0b\u65f6\u4e0d\u5141\u8bb8\u8d77\u62d6\uff09\u3002 */\n    function chainIsControlTarget(target) {\n        if (!target) return false;\n        if (typeof target.closest === \"function\") {\n            return !!target.closest(\"button, a, input, select, textarea, label\");\n        }\n        return false;\n    }\n\n    /** \u62d6\u62fd\u624b\u67c4\uff1asprite \u56fe\u6807 i-grip\uff086 \u70b9\uff0c\u989c\u8272\u7ee7\u627f currentColor\uff09\u3002 */\n    function chainDragHandle() {\n        var wrap = document.createElement(\"span\");\n        wrap.className = \"chain-drag\";\n        wrap.setAttribute(\"aria-hidden\", \"true\");\n        wrap.setAttribute(\"title\", \"\u6309\u4f4f\u62d6\u52a8\u8c03\u6574\u987a\u5e8f\");\n        var svg = document.createElementNS(SVG_NS, \"svg\");\n        svg.setAttribute(\"viewBox\", \"0 0 24 24\");\n        svg.setAttribute(\"aria-hidden\", \"true\");\n        var use = document.createElementNS(SVG_NS, \"use\");\n        use.setAttribute(\"href\", \"#i-grip\");\n        svg.appendChild(use);\n        wrap.appendChild(svg);\n        return wrap;\n    }\n\n    /** \u8282\u70b9\u5728 state.chain.nodes \u4e2d\u7684\u4e0b\u6807\uff1b\u627e\u4e0d\u5230\u8fd4\u56de -1\u3002 */\n    function chainIndexOfNodeId(id) {\n        var nodes = Array.isArray(state.chain.nodes) ? state.chain.nodes : [];\n        for (var i = 0; i < nodes.length; i += 1) {\n            if (nodes[i] && nodes[i].id === id) return i;\n        }\n        return -1;\n    }\n\n    /** \u6309 data-chain-id \u627e\u5361\u7247\u5143\u7d20\u3002 */\n    function chainCardElById(id) {\n        if (!chainEl.list || !id || typeof chainEl.list.querySelector !== \"function\") return null;\n        var safe = String(id).replace(/[\"\\\\]/g, \"\");\n        return chainEl.list.querySelector('.chain-card[data-chain-id=\"' + safe + '\"]');\n    }\n\n    /** \u5217\u8868\u91cc\u5f53\u524d\u53ef\u89c1\u7684\u5361\u7247\uff08\u6392\u9664\u88ab\u62d6\u8d70\u7684\u9690\u85cf\u5361\u7247\u4e0e\u843d\u4f4d\u69fd\uff09\u3002 */\n    function chainVisibleCards() {\n        var out = [];\n        if (!chainEl.list) return out;\n        var kids = chainEl.list.children || [];\n        for (var i = 0; i < kids.length; i += 1) {\n            var node = kids[i];\n            if (!node || node.hidden) continue;\n            var isCard = node.classList && typeof node.classList.contains === \"function\"\n                ? node.classList.contains(\"chain-card\")\n                : String(node.className || \"\").indexOf(\"chain-card\") >= 0;\n            if (!isCard) continue;\n            /* \u5df2\u5220\u9664\u5f85\u64a4\u56de\u7684\u7070\u5361\u4e0d\u53c2\u4e0e\u62d6\u62fd / \u843d\u4f4d\u8ba1\u7b97 / FLIP */\n            if (node.classList && typeof node.classList.contains === \"function\" && node.classList.contains(\"is-removed\")) continue;\n            if (typeof node.getAttribute !== \"function\" || !node.getAttribute(\"data-chain-id\")) continue;\n            out.push(node);\n        }\n        return out;\n    }\n\n    /**\n     * \u5e03\u5c40\u5750\u6807\uff08\u89c6\u53e3\u5750\u6807\u7cfb\uff09\uff1aoffsetLeft/offsetTop \u4e0d\u542b CSS transform\uff0c\n     * \u907f\u514d FLIP \u52a8\u753b\u8fdb\u884c\u4e2d\u8bfb\u5230\u300c\u52a8\u753b\u4e2d\u95f4\u4f4d\u7f6e\u300d\u800c\u8bef\u5224\u843d\u70b9\u3002\n     */\n    function chainLayoutRect(el) {\n        if (!el || !chainEl.list) return null;\n        var baseLeft = 0;\n        var baseTop = 0;\n        try {\n            var lr = typeof chainEl.list.getBoundingClientRect === \"function\" ? chainEl.list.getBoundingClientRect() : null;\n            if (lr) {\n                baseLeft = Number(lr.left) || 0;\n                baseTop = Number(lr.top) || 0;\n            }\n        } catch (e) {\n            baseLeft = 0;\n            baseTop = 0;\n        }\n        var left = baseLeft + (Number(el.offsetLeft) || 0);\n        var top = baseTop + (Number(el.offsetTop) || 0);\n        var width = Number(el.offsetWidth) || 0;\n        var height = Number(el.offsetHeight) || 0;\n        return { left: left, top: top, width: width, height: height, right: left + width, bottom: top + height };\n    }\n\n    function chainCaptureRects() {\n        var map = {};\n        var cards = chainVisibleCards();\n        for (var i = 0; i < cards.length; i += 1) {\n            var id = cards[i].getAttribute(\"data-chain-id\");\n            if (!id) continue;\n            map[id] = chainLayoutRect(cards[i]);\n        }\n        return map;\n    }\n\n    /** FLIP \u8ba9\u4f4d\u52a8\u753b\uff1a\u4f4d\u79fb\u5dee\u7528 transform \u8865\u95f4\uff0c200ms cubic-bezier(.2,.8,.2,1)\u3002 */\n    function chainPlayFlip(first) {\n        if (!first || chainReduceMotion()) return;\n        var cards = chainVisibleCards();\n        for (var i = 0; i < cards.length; i += 1) {\n            var el = cards[i];\n            var prev = first[el.getAttribute(\"data-chain-id\")];\n            if (!prev) continue;\n            var now = chainLayoutRect(el);\n            if (!now) continue;\n            var dx = Math.round(prev.left - now.left);\n            var dy = Math.round(prev.top - now.top);\n            if (!dx && !dy) continue;\n            if (typeof el.animate === \"function\") {\n                try {\n                    el.animate(\n                        [{ transform: \"translate(\" + dx + \"px,\" + dy + \"px)\" }, { transform: \"translate(0,0)\" }],\n                        { duration: CHAIN_FLIP_MS, easing: \"cubic-bezier(.2,.8,.2,1)\" }\n                    );\n                } catch (e) {\n                    /* \u52a8\u753b\u4e0d\u53ef\u7528\uff1a\u76f4\u63a5\u843d\u5728\u65b0\u4f4d\u7f6e */\n                }\n            }\n        }\n    }\n\n    /** \u5217\u8868\u7f51\u683c\u5217\u6570\uff08\u6869\u73af\u5883 / \u53d6\u503c\u5931\u8d25\u4e00\u5f8b\u6309\u5355\u5217\u5904\u7406\uff09\u3002 */\n    function chainGridCols() {\n        try {\n            if (typeof window === \"undefined\" || typeof window.getComputedStyle !== \"function\") return 1;\n            var gtc = window.getComputedStyle(chainEl.list).gridTemplateColumns || \"\";\n            var parts = String(gtc).split(\" \").filter(function (t) { return t && t !== \"none\"; });\n            return Math.max(1, parts.length);\n        } catch (e) {\n            return 1;\n        }\n    }\n\n    function chainSlotIndexOf(items, id) {\n        for (var i = 0; i < items.length; i += 1) {\n            if (items[i].id === id) return i;\n        }\n        return 0;\n    }\n\n    /**\n     * \u6309\u6307\u9488\u4f4d\u7f6e\u7b97\u843d\u4f4d\u69fd\u4e0b\u6807\uff08\u5176\u4f59\u5361\u7247\u5e8f\u5217\u4e2d\u7684\u63d2\u5165\u4f4d\u7f6e\uff09\u3002\n     * \u884c\u4f18\u5148\u5206\u7ec4\uff1a\u5355\u5217\u6309\u7eb5\u5411\u4e2d\u7ebf\uff08\u4e0a\u534a\u63d2\u524d / \u4e0b\u534a\u63d2\u540e\uff09\uff1b\u591a\u5217\u884c\u5185\u6309\u6a2a\u5411\u4e2d\u7ebf\u3002\n     * @param {number} x \u89c6\u53e3\u5750\u6807 X\n     * @param {number} y \u89c6\u53e3\u5750\u6807 Y\n     * @returns {number} \u63d2\u5165\u4e0b\u6807\n     */\n    function chainComputeSlot(x, y) {\n        var cards = chainVisibleCards();\n        if (!cards.length) return 0;\n        var items = [];\n        for (var c = 0; c < cards.length; c += 1) {\n            var rect = chainLayoutRect(cards[c]);\n            if (!rect) continue;\n            items.push({ id: cards[c].getAttribute(\"data-chain-id\"), r: rect });\n        }\n        if (!items.length) return 0;\n        var rows = [];\n        for (var i = 0; i < items.length; i += 1) {\n            var it = items[i];\n            var tol = Math.min(24, it.r.height * 0.4);\n            var row = null;\n            for (var k = 0; k < rows.length; k += 1) {\n                if (Math.abs(rows[k].top - it.r.top) < tol) {\n                    row = rows[k];\n                    break;\n                }\n            }\n            if (!row) {\n                row = { top: it.r.top, bottom: it.r.bottom, items: [] };\n                rows.push(row);\n            }\n            row.top = Math.min(row.top, it.r.top);\n            row.bottom = Math.max(row.bottom, it.r.bottom);\n            row.items.push(it);\n        }\n        rows.sort(function (a, b) { return a.top - b.top; });\n        for (var g = 0; g < rows.length; g += 1) {\n            rows[g].items.sort(function (a, b) { return a.r.left - b.r.left; });\n        }\n        var firstRow = rows[0];\n        var lastRow = rows[rows.length - 1];\n        if (y < firstRow.top - 6) return 0;\n        if (y > lastRow.bottom + 6) return items.length;\n        var targetRow = null;\n        for (var t = 0; t < rows.length; t += 1) {\n            if (y >= rows[t].top && y <= rows[t].bottom) {\n                targetRow = rows[t];\n                break;\n            }\n        }\n        if (!targetRow) {\n            var best = rows[0];\n            var bestDist = Infinity;\n            for (var b = 0; b < rows.length; b += 1) {\n                var dist = y < rows[b].top ? rows[b].top - y : (y > rows[b].bottom ? y - rows[b].bottom : 0);\n                if (dist < bestDist) {\n                    bestDist = dist;\n                    best = rows[b];\n                }\n            }\n            targetRow = best;\n        }\n        if (chainGridCols() === 1) {\n            var only = targetRow.items[0];\n            if (!only) return 0;\n            var onlyIdx = chainSlotIndexOf(items, only.id);\n            return y < only.r.top + only.r.height / 2 ? onlyIdx : onlyIdx + 1;\n        }\n        for (var m = 0; m < targetRow.items.length; m += 1) {\n            var cur = targetRow.items[m];\n            if (x < cur.r.left + cur.r.width / 2) return chainSlotIndexOf(items, cur.id);\n        }\n        var lastItem = targetRow.items[targetRow.items.length - 1];\n        if (!lastItem) return items.length;\n        return chainSlotIndexOf(items, lastItem.id) + 1;\n    }\n\n    /** \u843d\u4f4d\u69fd\u5185\u5bb9\uff1a\u952e\u76d8\u6a21\u5f0f\u300c\u539f\u4f4d / \u79fb\u5230 \u7b2c N \u4f4d \u2191 \u2193\u300d\uff0c\u9f20\u6807\u89e6\u5c4f\u300c\u653e\u5230\u8fd9\u91cc \u7b2c N \u4f4d / \u539f\u4f4d \u00b7 \u677e\u5f00\u653e\u56de\u6b64\u5904\u300d\u3002 */\n    function chainFillSlot(slotEl) {\n        var d = chainDragState;\n        if (!slotEl || !d) return;\n        slotEl.textContent = \"\";\n        var isHome = d.slot === d.fromIndex;\n        var posLabel = \"\u7b2c \" + (d.slot + 1) + \" \u4f4d\";\n        if (d.mode === \"keyboard\") {\n            slotEl.className = \"drop-slot\" + (isHome ? \" is-home\" : \"\");\n            var kLabel = document.createElement(\"span\");\n            kLabel.className = \"slot-label\";\n            kLabel.textContent = isHome ? \"\u539f\u4f4d\" : \"\u79fb\u5230\";\n            slotEl.appendChild(kLabel);\n            if (!isHome) {\n                var kPos = document.createElement(\"b\");\n                kPos.textContent = posLabel;\n                slotEl.appendChild(kPos);\n            }\n            var keys = document.createElement(\"span\");\n            keys.className = \"slot-keys\";\n            var up = document.createElement(\"kbd\");\n            up.textContent = \"\u2191\";\n            var down = document.createElement(\"kbd\");\n            down.textContent = \"\u2193\";\n            keys.appendChild(up);\n            keys.appendChild(down);\n            slotEl.appendChild(keys);\n            return;\n        }\n        if (isHome) {\n            slotEl.className = \"drop-slot is-home\";\n            var homeLabel = document.createElement(\"span\");\n            homeLabel.className = \"slot-label\";\n            homeLabel.textContent = \"\u539f\u4f4d \u00b7 \u677e\u5f00\u653e\u56de\u6b64\u5904\";\n            slotEl.appendChild(homeLabel);\n            return;\n        }\n        slotEl.className = \"drop-slot\";\n        slotEl.appendChild(chainIcon(\"i-drop\"));\n        var label = document.createElement(\"span\");\n        label.className = \"slot-label\";\n        label.textContent = \"\u653e\u5230\u8fd9\u91cc\";\n        slotEl.appendChild(label);\n        var pos = document.createElement(\"b\");\n        pos.textContent = posLabel;\n        slotEl.appendChild(pos);\n    }\n\n    /** \u628a\u843d\u4f4d\u69fd\u63d2\u5230\u5217\u8868\u7f51\u683c\u91cc\u5bf9\u5e94\u4f4d\u7f6e\uff08\u88ab\u62d6\u5361\u7247\u6b64\u65f6\u5df2\u9690\u85cf\uff0c\u69fd\u4f4d\u5373\u9884\u89c8\u4f4d\u6b21\uff09\u3002 */\n    function chainPositionSlot() {\n        var d = chainDragState;\n        if (!d || !d.slotEl || !chainEl.list) return;\n        var others = chainVisibleCards();\n        var ref = d.slot >= 0 && d.slot < others.length ? others[d.slot] : null;\n        if (ref && ref.parentNode === chainEl.list && typeof chainEl.list.insertBefore === \"function\") {\n            chainEl.list.insertBefore(d.slotEl, ref);\n        } else {\n            chainEl.list.appendChild(d.slotEl);\n        }\n    }\n\n    function chainCreateSlot() {\n        var d = chainDragState;\n        if (!d) return;\n        if (!d.slotEl) {\n            d.slotEl = document.createElement(\"div\");\n            d.slotEl.className = \"drop-slot\";\n            d.slotEl.setAttribute(\"aria-hidden\", \"true\");\n        }\n        chainFillSlot(d.slotEl);\n        chainPositionSlot();\n    }\n\n    /** \u5207\u6362\u843d\u4f4d\u69fd\uff1a\u8bb0\u5f55\u65e7\u5e03\u5c40 \u2192 \u6362\u4f4d \u2192 FLIP \u8ba9\u4f4d \u2192 \u66f4\u65b0 HUD / \u64ad\u62a5\u3002 */\n    function chainApplySlot(slot) {\n        var d = chainDragState;\n        if (!d) return;\n        var count = Array.isArray(state.chain.nodes) ? state.chain.nodes.length : 1;\n        var max = Math.max(0, count - 1);\n        var next = Math.max(0, Math.min(max, Number(slot) || 0));\n        if (next === d.slot) return;\n        var first = chainCaptureRects();\n        d.slot = next;\n        chainFillSlot(d.slotEl);\n        chainPositionSlot();\n        chainPlayFlip(first);\n        chainUpdateHud();\n        chainAnnounce(\"\u7b2c \" + (next + 1) + \" \u4f4d\" + (next === d.fromIndex ? \"\uff0c\u539f\u4f4d\" : \"\"));\n    }\n\n    function chainUpdateSlotFromPointer(x, y) {\n        if (!chainDragState) return;\n        chainApplySlot(chainComputeSlot(x, y));\n    }\n\n    /** \u6d6e\u5361\u8ddf\u968f\u6307\u9488 / \u624b\u6307\uff08\u89e6\u5c4f\u65f6\u5361\u7247\u5e95\u8fb9\u5728\u89e6\u70b9\u4e0a\u65b9 28px\uff09\u3002 */\n    function chainMoveGhost(x, y) {\n        var d = chainDragState;\n        if (!d || !d.ghost) return;\n        var gx = x - d.ox;\n        var gy = y - d.oy;\n        try {\n            d.ghost.style.transform = \"translate3d(\" + gx + \"px,\" + gy + \"px,0) rotate(1.2deg) scale(1.02)\";\n        } catch (e) {\n            /* \u5ffd\u7565 */\n        }\n    }\n\n    /* ---------- \u73af\u5883\u80fd\u529b\uff08\u6869 / \u8001\u6d4f\u89c8\u5668\u4e00\u5f8b\u964d\u7ea7\uff0c\u4e0d\u629b\u9519\uff09 ---------- */\n\n    function chainRequestFrame(fn) {\n        try {\n            if (typeof window !== \"undefined\" && typeof window.requestAnimationFrame === \"function\") {\n                return window.requestAnimationFrame(fn);\n            }\n        } catch (e) {\n            /* \u5ffd\u7565 */\n        }\n        return 0;\n    }\n\n    function chainCancelFrame(handle) {\n        try {\n            if (handle && typeof window !== \"undefined\" && typeof window.cancelAnimationFrame === \"function\") {\n                window.cancelAnimationFrame(handle);\n            }\n        } catch (e) {\n            /* \u5ffd\u7565 */\n        }\n    }\n\n    function chainReduceMotion() {\n        try {\n            return !!(typeof window !== \"undefined\" && typeof window.matchMedia === \"function\"\n                && window.matchMedia(\"(prefers-reduced-motion: reduce)\").matches);\n        } catch (e) {\n            return false;\n        }\n    }\n\n    function chainVibrate(ms) {\n        try {\n            if (typeof navigator !== \"undefined\" && navigator && typeof navigator.vibrate === \"function\") {\n                navigator.vibrate(ms);\n            }\n        } catch (e) {\n            /* \u4e0d\u652f\u6301\u9707\u52a8\u7684\u73af\u5883 */\n        }\n    }\n\n    function chainSetRootVar(name, value) {\n        try {\n            var root = document.documentElement;\n            if (root && root.style && typeof root.style.setProperty === \"function\") root.style.setProperty(name, value);\n        } catch (e) {\n            /* \u5ffd\u7565 */\n        }\n    }\n\n    function chainClearRootVar(name) {\n        try {\n            var root = document.documentElement;\n            if (root && root.style && typeof root.style.removeProperty === \"function\") root.style.removeProperty(name);\n        } catch (e) {\n            /* \u5ffd\u7565 */\n        }\n    }\n\n    /** \u8d34\u8fb9\u81ea\u52a8\u6eda\u52a8\uff1a\u8ddd\u89c6\u53e3\u4e0a\u4e0b\u8fb9 76px \u5185\u6bcf\u5e27\u6700\u591a\u6eda 16px\uff0c\u5e76\u91cd\u7b97\u843d\u70b9\u3002 */\n    function chainAutoScrollTick() {\n        var d = chainDragState;\n        if (!d || d.mode === \"keyboard\") {\n            chainAutoScrollRaf = 0;\n            return;\n        }\n        var y = d.lastY;\n        var h = Number(window.innerHeight) || 0;\n        var dy = 0;\n        if (y < CHAIN_AUTOSCROLL_EDGE) {\n            dy = -Math.min(CHAIN_AUTOSCROLL_STEP, Math.ceil((CHAIN_AUTOSCROLL_EDGE - y) / 5) + 2);\n        } else if (h > 0 && y > h - CHAIN_AUTOSCROLL_EDGE) {\n            dy = Math.min(CHAIN_AUTOSCROLL_STEP, Math.ceil((y - (h - CHAIN_AUTOSCROLL_EDGE)) / 5) + 2);\n        }\n        if (dy && typeof window.scrollBy === \"function\") {\n            try {\n                window.scrollBy(0, dy);\n            } catch (e) {\n                /* \u5ffd\u7565 */\n            }\n            chainUpdateSlotFromPointer(d.lastX, d.lastY);\n        }\n        chainAutoScrollRaf = chainRequestFrame(chainAutoScrollTick);\n    }\n\n    function chainStartAutoScroll() {\n        if (!chainAutoScrollRaf && chainDragState && chainDragState.mode !== \"keyboard\") {\n            chainAutoScrollRaf = chainRequestFrame(chainAutoScrollTick);\n        }\n    }\n\n    function chainStopAutoScroll() {\n        if (chainAutoScrollRaf) {\n            chainCancelFrame(chainAutoScrollRaf);\n            chainAutoScrollRaf = 0;\n        }\n    }\n\n    /* ---------- \u8bfb\u5c4f\u64ad\u62a5 / \u6392\u5e8f HUD ---------- */\n\n    function chainAnnounce(text) {\n        if (!chainEl.srLive) return;\n        if (chainAnnounceTimer) window.clearTimeout(chainAnnounceTimer);\n        chainAnnounceTimer = window.setTimeout(function () {\n            if (!chainEl.srLive) return;\n            chainEl.srLive.textContent = \"\";\n            chainEl.srLive.textContent = String(text == null ? \"\" : text);\n        }, 30);\n    }\n\n    function chainKeycap(text) {\n        var k = document.createElement(\"kbd\");\n        k.textContent = String(text == null ? \"\" : text);\n        return k;\n    }\n\n    function chainKeycapIcon(iconId) {\n        var k = document.createElement(\"kbd\");\n        k.appendChild(chainIcon(iconId));\n        return k;\n    }\n\n    function chainTextNode(text) {\n        var span = document.createElement(\"span\");\n        span.textContent = String(text == null ? \"\" : text);\n        return span;\n    }\n\n    /** \u6392\u5e8f HUD\uff1a\u62d6\u52a8\u56fe\u6807 + \u8282\u70b9\u540d + \u4f4d\u6b21 pill + \u64cd\u4f5c\u63d0\u793a\uff08\u6309\u8f93\u5165\u65b9\u5f0f\u5207\u6362\uff09\u3002 */\n    function chainUpdateHud() {\n        var hud = chainEl.sortHud;\n        var d = chainDragState;\n        if (!hud) return;\n        if (!d) {\n            if (hud.classList) hud.classList.remove(\"is-on\");\n            return;\n        }\n        var moved = findChainNodeById(d.id);\n        var isHome = d.slot === d.fromIndex;\n        if (chainEl.hudName) chainEl.hudName.textContent = \"\u300c\" + (moved && moved.name ? moved.name : \"\") + \"\u300d\";\n        if (chainEl.hudPos) {\n            chainEl.hudPos.textContent = \"\u7b2c \" + (d.slot + 1) + \" \u4f4d\" + (isHome ? \" \u00b7 \u539f\u4f4d\" : \"\");\n            if (chainEl.hudPos.classList) chainEl.hudPos.classList.toggle(\"is-home\", isHome);\n        }\n        if (chainEl.hudHint) {\n            chainEl.hudHint.textContent = \"\";\n            if (d.mode === \"keyboard\") {\n                chainEl.hudHint.appendChild(chainKeycapIcon(\"i-arrow-up\"));\n                chainEl.hudHint.appendChild(chainKeycapIcon(\"i-arrow-down\"));\n                chainEl.hudHint.appendChild(chainTextNode(\"\u79fb\u52a8\"));\n                chainEl.hudHint.appendChild(chainKeycap(\"Enter\"));\n                chainEl.hudHint.appendChild(chainTextNode(\"\u786e\u8ba4\"));\n                chainEl.hudHint.appendChild(chainKeycap(\"Esc\"));\n                chainEl.hudHint.appendChild(chainTextNode(\"\u53d6\u6d88\"));\n            } else if (d.mode === \"touch\" || d.mode === \"long\") {\n                chainEl.hudHint.appendChild(chainTextNode(\"\u677e\u624b\u653e\u7f6e\"));\n            } else {\n                chainEl.hudHint.appendChild(chainTextNode(\"\u677e\u624b\u653e\u7f6e \u00b7\"));\n                chainEl.hudHint.appendChild(chainKeycap(\"Esc\"));\n                chainEl.hudHint.appendChild(chainTextNode(\"\u53d6\u6d88\"));\n            }\n        }\n        if (hud.classList) hud.classList.add(\"is-on\");\n    }\n\n    /* ---------- \u6309\u538b\u6001 / \u8d77\u62d6 / \u7ed3\u675f ---------- */\n\n    /** \u662f\u5426\u5141\u8bb8\u5bf9\u67d0\u8282\u70b9\u8d77\u62d6\uff08\u6d4b\u8bd5\u4e2d / \u5168\u90e8\u6d4b\u8bd5 / \u4fdd\u5b58\u987a\u5e8f\u4e2d\u4e00\u5f8b\u7981\u6b62\uff09\u3002 */\n    function chainCanStartSort(node) {\n        if (!state.chain.enabled) return false;\n        if (state.chain.testingAll || state.chain.reordering) return false;\n        if (node && node.id) {\n            var st = state.chain.statuses[node.id];\n            if (st && st.state === \"testing\") return false;\n        }\n        return true;\n    }\n\n    function chainCancelPress() {\n        var p = chainPress;\n        if (!p) return;\n        if (p.timer) window.clearTimeout(p.timer);\n        if (p.card && p.card.classList) p.card.classList.remove(\"is-pressing\");\n        chainPress = null;\n    }\n\n    /** \u5217\u8868 pointerdown\uff1a\u5361\u7247\u975e\u6309\u94ae\u533a\u6309\u4e0b \u2192 \u8fdb\u5165\u6309\u538b\u6001\uff08\u89e6\u5c4f / \u9f20\u6807\u90fd\u652f\u6301\u957f\u6309\u63d0\u8d77\uff09\u3002 */\n    function chainOnPointerDown(ev) {\n        if (!ev || chainDragState || chainPress) return;\n        if (!state.chain.enabled) return;\n        if (ev.pointerType === \"mouse\" && typeof ev.button === \"number\" && ev.button !== 0) return;\n        var t = ev.target;\n        if (!t || typeof t.closest !== \"function\") return;\n        if (chainIsControlTarget(t)) return;\n        var card = t.closest(\".chain-card\");\n        if (!card) return;\n        if (chainEl.list && typeof chainEl.list.contains === \"function\" && !chainEl.list.contains(card)) return;\n        if (card.classList && typeof card.classList.contains === \"function\" && card.classList.contains(\"is-removed\")) return;\n        chainClearDeleteConfirm();\n        var id = card.getAttribute(\"data-chain-id\");\n        var node = findChainNodeById(id);\n        if (!node) return;\n        if (!chainCanStartSort(node)) return;\n        var isTouch = ev.pointerType === \"touch\" || ev.pointerType === \"pen\";\n        chainPress = {\n            pointerId: ev.pointerId,\n            id: id,\n            mode: isTouch ? \"touch\" : \"mouse\",\n            x0: Number(ev.clientX) || 0,\n            y0: Number(ev.clientY) || 0,\n            card: card,\n            timer: 0\n        };\n        if (card.classList) card.classList.add(\"is-pressing\");\n        var pressRef = chainPress;\n        try {\n            pressRef.timer = window.setTimeout(function () {\n                if (chainPress === pressRef) {\n                    chainStartDragFromPress(pressRef.x0, pressRef.y0, pressRef.mode === \"touch\" ? \"touch\" : \"long\");\n                }\n            }, CHAIN_HOLD_MS);\n        } catch (e) {\n            pressRef.timer = 0;\n        }\n    }\n\n    /**\n     * \u4ece\u6309\u538b\u6001\u8fdb\u5165\u62d6\u62fd\uff1a\u9020\u6d6e\u5361 + \u843d\u4f4d\u69fd\u3001\u9690\u85cf\u88ab\u62d6\u5361\u7247\u3001FLIP \u8ba9\u4f4d\u3001\u9732\u51fa HUD\u3002\n     * @param {number} x \u8d77\u62d6\u70b9 X\uff08\u6307\u9488 / \u89e6\u70b9\uff09\n     * @param {number} y \u8d77\u62d6\u70b9 Y\n     * @param {\"mouse\"|\"touch\"|\"long\"} dragMode \u89e6\u53d1\u65b9\u5f0f\n     */\n    function chainStartDragFromPress(x, y, dragMode) {\n        var p = chainPress;\n        if (!p || chainDragState) return;\n        var fromIndex = chainIndexOfNodeId(p.id);\n        if (fromIndex < 0) {\n            chainCancelPress();\n            return;\n        }\n        if (p.timer) {\n            try { window.clearTimeout(p.timer); } catch (e) { /* \u5ffd\u7565 */ }\n            p.timer = 0;\n        }\n        chainPress = null;\n        var card = chainCardElById(p.id) || p.card;\n        if (card && card.classList) card.classList.remove(\"is-pressing\");\n        var layoutW = card && isFinite(Number(card.offsetWidth)) ? Number(card.offsetWidth) : 0;\n        var layoutH = card && isFinite(Number(card.offsetHeight)) ? Number(card.offsetHeight) : 0;\n        var rect = null;\n        try {\n            rect = card && typeof card.getBoundingClientRect === \"function\" ? card.getBoundingClientRect() : null;\n        } catch (e) {\n            rect = null;\n        }\n        var ghost = null;\n        var ox = layoutW / 2;\n        var oy = layoutH / 2;\n        if (dragMode === \"touch\" || dragMode === \"long\") {\n            /* \u5361\u7247\u60ac\u5728\u89e6\u70b9\u4e0a\u65b9 28px\u3001\u6c34\u5e73\u5c45\u4e2d\uff0c\u907f\u514d\u624b\u6307\u906e\u6321 */\n            ox = layoutW / 2;\n            oy = layoutH + CHAIN_GHOST_OFFSET;\n        } else if (rect) {\n            ox = x - (Number(rect.left) || 0);\n            oy = y - (Number(rect.top) || 0);\n        }\n        if (card && typeof card.cloneNode === \"function\") {\n            try {\n                ghost = card.cloneNode(true);\n                if (ghost.classList) {\n                    ghost.classList.remove(\"is-pressing\");\n                    ghost.classList.remove(\"is-just-moved\");\n                    ghost.classList.add(\"drag-ghost\");\n                }\n                ghost.removeAttribute(\"tabindex\");\n                /* \u6d6e\u5361\u662f\u514b\u9686\u4f53\uff1a\u53bb\u6389 data-chain-id\uff0c\u907f\u514d\u88ab\u5217\u8868\u67e5\u8be2 / \u6d4b\u8bd5\u9009\u62e9\u5668\u8bef\u8ba4\u6210\u5361\u7247 */\n                ghost.removeAttribute(\"data-chain-id\");\n                ghost.setAttribute(\"data-chain-ghost\", \"true\");\n                ghost.setAttribute(\"aria-hidden\", \"true\");\n                ghost.style.width = layoutW + \"px\";\n                ghost.style.height = layoutH + \"px\";\n                var ghostBtns = typeof ghost.querySelectorAll === \"function\" ? ghost.querySelectorAll(\"button\") : [];\n                for (var b = 0; b < ghostBtns.length; b += 1) ghostBtns[b].tabIndex = -1;\n                ghost.style.transform = \"translate3d(\" + (x - ox) + \"px,\" + (y - oy) + \"px,0) rotate(0deg) scale(0.98)\";\n                if (document.body && document.body.appendChild) document.body.appendChild(ghost);\n            } catch (e) {\n                ghost = null;\n            }\n        }\n        /* \u843d\u4f4d\u69fd\u4e0e\u300c\u88ab\u62d6\u5361\u7247\u300d\u7b49\u9ad8\uff1a\u539f\u4f4d\u69fd\u63a5\u66ff\u5361\u7247\u65f6\u4e0d\u5f15\u8d77\u4e0b\u65b9\u5361\u7247\u8df3\u52a8 */\n        chainSetRootVar(\"--slot-h\", layoutH + \"px\");\n        chainDragState = {\n            id: p.id,\n            fromIndex: fromIndex,\n            slot: fromIndex,\n            mode: dragMode,\n            pointerId: p.pointerId,\n            ghost: ghost,\n            ox: ox,\n            oy: oy,\n            lastX: x,\n            lastY: y,\n            card: card,\n            slotEl: null\n        };\n        if (document.body && document.body.classList) document.body.classList.add(\"is-sorting\");\n        var first = chainCaptureRects();\n        if (card) card.hidden = true;\n        chainCreateSlot();\n        chainPlayFlip(first);\n        chainUpdateHud();\n        if (dragMode === \"touch\" || dragMode === \"long\") chainVibrate(12);\n        /* \u63d0\u8d77\u52a8\u753b\uff1a\u4e0b\u4e00\u5e27\u628a\u6d6e\u5361\u6446\u5230\u503e\u659c 1.2\u00b0 / \u653e\u5927 1.02 \u7684\u300c\u63d0\u8d77\u300d\u59ff\u6001 */\n        var dragRef = chainDragState;\n        chainRequestFrame(function () {\n            if (chainDragState === dragRef) chainMoveGhost(x, y);\n        });\n        chainStartAutoScroll();\n        var movedNode = findChainNodeById(p.id);\n        chainAnnounce(\"\u5df2\u63d0\u8d77\u300c\" + (movedNode && movedNode.name ? movedNode.name : \"\") + \"\u300d\uff0c\u7b2c \"\n            + (fromIndex + 1) + \" \u4f4d\u3002\u677e\u624b\u653e\u7f6e\uff0cEsc \u53d6\u6d88\");\n    }\n\n    /** \u952e\u76d8\u63d0\u8d77\uff08\u5361\u7247\u805a\u7126\u540e Space / Enter\uff09\uff1a\u4e0d\u9020\u6d6e\u5361\uff0c\u53ea\u51fa\u843d\u4f4d\u69fd + HUD\u3002 */\n    function chainStartKeyboardDrag(id, index) {\n        if (chainDragState || chainPress) return;\n        var node = findChainNodeById(id);\n        if (!node) return;\n        chainClearDeleteConfirm();\n        var card = chainCardElById(id);\n        var h = card && isFinite(Number(card.offsetHeight)) ? Number(card.offsetHeight) : 0;\n        chainSetRootVar(\"--slot-h\", h + \"px\");\n        chainDragState = {\n            id: id,\n            fromIndex: index,\n            slot: index,\n            mode: \"keyboard\",\n            pointerId: -1,\n            ghost: null,\n            ox: 0,\n            oy: 0,\n            lastX: 0,\n            lastY: 0,\n            card: card,\n            slotEl: null\n        };\n        if (document.body && document.body.classList) document.body.classList.add(\"is-sorting\");\n        var first = chainCaptureRects();\n        if (card) card.hidden = true;\n        chainCreateSlot();\n        chainPlayFlip(first);\n        chainUpdateHud();\n        chainAnnounce(\"\u5df2\u63d0\u8d77\u300c\" + node.name + \"\u300d\uff0c\u7b2c \" + (index + 1) + \" \u4f4d\u3002\u65b9\u5411\u952e\u79fb\u52a8\uff0c\u56de\u8f66\u786e\u8ba4\uff0cEsc \u53d6\u6d88\");\n    }\n\n    function chainKeyboardMove(delta) {\n        var d = chainDragState;\n        if (!d) return;\n        var maxSlot = Math.max(0, (Array.isArray(state.chain.nodes) ? state.chain.nodes.length : 1) - 1);\n        var next = Math.max(0, Math.min(maxSlot, d.slot + delta));\n        if (next === d.slot) return;\n        chainApplySlot(next);\n        chainAnnounce(\"\u7b2c \" + (next + 1) + \" \u4f4d\" + (next === d.fromIndex ? \"\uff0c\u539f\u4f4d\" : \"\"));\n    }\n\n    /**\n     * \u7ed3\u675f\u62d6\u62fd\uff1a\u6e05\u7406\u6d6e\u5361 / \u843d\u4f4d\u69fd / \u72b6\u6001\u7c7b\uff1b\u6709\u53d8\u5316\u624d\u63d0\u4ea4\u4fdd\u5b58\uff0c\u5426\u5219\u65e0\u53d8\u66f4\u3002\n     * @param {boolean} commit \u662f\u5426\u63d0\u4ea4\u65b0\u987a\u5e8f\uff08Esc / pointercancel \u4f20 false\uff09\n     */\n    function chainFinishDrag(commit) {\n        var d = chainDragState;\n        if (!d) return;\n        chainDragState = null;\n        if (d.ghost) {\n            var ghost = d.ghost;\n            try {\n                ghost.style.transition = \"opacity .16s ease, transform .16s ease\";\n                ghost.style.opacity = \"0\";\n                if (d.mode === \"touch\" || d.mode === \"long\") {\n                    ghost.style.transform = \"translate3d(\" + (d.lastX - d.ox) + \"px,\" + (d.lastY - d.oy + 10) + \"px,0) rotate(0deg) scale(0.94)\";\n                }\n                window.setTimeout(function () {\n                    if (ghost.parentNode) ghost.parentNode.removeChild(ghost);\n                }, 180);\n            } catch (e) {\n                if (ghost.parentNode) ghost.parentNode.removeChild(ghost);\n            }\n        }\n        if (d.slotEl && d.slotEl.parentNode) d.slotEl.parentNode.removeChild(d.slotEl);\n        if (d.card) d.card.hidden = false;\n        if (document.body && document.body.classList) document.body.classList.remove(\"is-sorting\");\n        chainClearRootVar(\"--slot-h\");\n        chainStopAutoScroll();\n        chainUpdateHud();\n\n        var prevNodes = Array.isArray(state.chain.nodes) ? state.chain.nodes.slice() : [];\n        var moved = findChainNodeById(d.id);\n        var others = [];\n        for (var i = 0; i < prevNodes.length; i += 1) {\n            if (prevNodes[i] && prevNodes[i].id && prevNodes[i].id !== d.id) others.push(prevNodes[i]);\n        }\n        var slot = Math.max(0, Math.min(Number(d.slot) || 0, others.length));\n        var changed = !!(commit && moved && slot !== d.fromIndex);\n        if (changed) {\n            var nextNodes = others.slice();\n            nextNodes.splice(slot, 0, moved);\n            var pendingCommit = chainCommitOrder(prevNodes, nextNodes, moved.id);\n            if (d.mode === \"keyboard\" && pendingCommit && typeof pendingCommit.then === \"function\") {\n                /* \u4fdd\u5b58\u6210\u529f\u540e\u5217\u8868\u4f1a\u91cd\u6e32\u67d3\uff1a\u7b49\u5b83\u843d\u5b9a\u518d\u628a\u7126\u70b9\u8fd8\u7ed9\u8be5\u5361\u7247 */\n                pendingCommit.then(function () {\n                    chainFocusCard(d.id);\n                }, function () {\n                    chainFocusCard(d.id);\n                });\n                return;\n            }\n        }\n        if (d.mode === \"keyboard\") chainFocusCard(d.id);\n    }\n\n    /** \u952e\u76d8\u6392\u5e8f\u7ed3\u675f\u540e\u628a\u7126\u70b9\u8fd8\u7ed9\u6307\u5b9a\u5361\u7247\u3002 */\n    function chainFocusCard(id) {\n        var el = chainCardElById(id);\n        if (!el || typeof el.focus !== \"function\") return;\n        try {\n            el.focus({ preventScroll: true });\n        } catch (e) {\n            try { el.focus(); } catch (e2) { /* \u5ffd\u7565 */ }\n        }\n    }\n\n    /** \u7a97\u53e3 pointermove\uff1a\u6309\u538b\u6001\u9608\u503c\u5224\u5b9a\uff08\u89e6\u5c4f\u4f4d\u79fb > 10px \u53d6\u6d88 / \u9f20\u6807\u4f4d\u79fb > 5px \u7acb\u5373\u8d77\u62d6\uff09\u3002 */\n    function chainOnPointerMove(ev) {\n        if (!ev) return;\n        if (chainPress && ev.pointerId === chainPress.pointerId) {\n            var p = chainPress;\n            var dx = (Number(ev.clientX) || 0) - p.x0;\n            var dy = (Number(ev.clientY) || 0) - p.y0;\n            var dist = Math.sqrt(dx * dx + dy * dy);\n            if (p.mode === \"touch\") {\n                if (dist > CHAIN_TOUCH_SLOP) chainCancelPress();\n            } else if (dist > CHAIN_MOUSE_SLOP) {\n                chainStartDragFromPress(Number(ev.clientX) || 0, Number(ev.clientY) || 0, \"mouse\");\n            }\n            return;\n        }\n        var d = chainDragState;\n        if (d && d.mode !== \"keyboard\" && ev.pointerId === d.pointerId) {\n            d.lastX = Number(ev.clientX) || 0;\n            d.lastY = Number(ev.clientY) || 0;\n            chainMoveGhost(d.lastX, d.lastY);\n            chainUpdateSlotFromPointer(d.lastX, d.lastY);\n        }\n    }\n\n    function chainOnPointerUp(ev) {\n        if (!ev) return;\n        if (chainPress && ev.pointerId === chainPress.pointerId) {\n            chainCancelPress();\n            return;\n        }\n        var d = chainDragState;\n        if (d && d.mode !== \"keyboard\" && ev.pointerId === d.pointerId) chainFinishDrag(true);\n    }\n\n    function chainOnPointerCancel(ev) {\n        if (!ev) return;\n        if (chainPress && ev.pointerId === chainPress.pointerId) {\n            chainCancelPress();\n            return;\n        }\n        var d = chainDragState;\n        if (d && d.mode !== \"keyboard\" && ev.pointerId === d.pointerId) chainFinishDrag(false);\n    }\n\n    /** \u89e6\u5c4f\u62d6\u62fd\u6fc0\u6d3b\u671f\u95f4\u963b\u6b62\u9875\u9762\u6eda\u52a8\u3002 */\n    function chainOnTouchMove(ev) {\n        var d = chainDragState;\n        if (d && (d.mode === \"touch\" || d.mode === \"long\") && ev && typeof ev.preventDefault === \"function\") {\n            ev.preventDefault();\n        }\n    }\n\n    /** \u5361\u7247\u533a\u4e00\u5f8b\u5c4f\u853d\u7cfb\u7edf\u53f3\u952e / \u957f\u6309\u83dc\u5355\uff08\u907f\u514d\u4e0e\u957f\u6309\u63d0\u8d77\u51b2\u7a81\uff09\u3002 */\n    function chainOnContextMenu(ev) {\n        if (!ev) return;\n        var t = ev.target;\n        if (t && typeof t.closest === \"function\" && t.closest(\".chain-card\") && typeof ev.preventDefault === \"function\") {\n            ev.preventDefault();\n        }\n    }\n\n    /** \u5217\u8868 keydown\uff1a\u5361\u7247\u805a\u7126\u540e Space / Enter \u63d0\u8d77\uff08\u963b\u6b62\u5192\u6ce1\uff0c\u907f\u514d\u88ab\u540c\u4e00\u4e8b\u4ef6\u7acb\u5373\u786e\u8ba4\uff09\u3002 */\n    function chainOnListKeydown(ev) {\n        if (!ev || chainDragState || chainPress) return;\n        if (ev.key !== \" \" && ev.key !== \"Enter\" && ev.key !== \"Spacebar\") return;\n        var t = ev.target;\n        if (!t || typeof t.closest !== \"function\") return;\n        if (chainIsControlTarget(t)) return;\n        var card = t.closest(\".chain-card\");\n        if (!card) return;\n        var id = card.getAttribute(\"data-chain-id\");\n        var index = chainIndexOfNodeId(id);\n        if (index < 0) return;\n        var node = state.chain.nodes[index];\n        if (!chainCanStartSort(node)) return;\n        if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n        if (typeof ev.stopPropagation === \"function\") ev.stopPropagation();\n        chainStartKeyboardDrag(id, index);\n    }\n\n    /** \u5168\u5c40 keydown\uff1a\u62d6\u62fd\u4e2d\u7684\u65b9\u5411\u952e / \u786e\u8ba4 / \u53d6\u6d88\uff1b\u6309\u538b\u6001 Esc \u53d6\u6d88\u3002 */\n    function chainOnKeydown(ev) {\n        if (!ev) return;\n        var d = chainDragState;\n        if (!d) {\n            if (chainPress && (ev.key === \"Escape\" || ev.keyCode === 27)) chainCancelPress();\n            else if (state.chain.confirmDeleteId && (ev.key === \"Escape\" || ev.keyCode === 27)) chainClearDeleteConfirm();\n            return;\n        }\n        if (d.mode === \"keyboard\") {\n            if (ev.key === \"ArrowUp\" || ev.key === \"ArrowLeft\") {\n                if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n                chainKeyboardMove(-1);\n            } else if (ev.key === \"ArrowDown\" || ev.key === \"ArrowRight\") {\n                if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n                chainKeyboardMove(1);\n            } else if (ev.key === \"Enter\" || ev.key === \" \" || ev.key === \"Spacebar\") {\n                if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n                chainFinishDrag(true);\n            } else if (ev.key === \"Escape\" || ev.keyCode === 27) {\n                if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n                chainFinishDrag(false);\n            }\n            return;\n        }\n        if (ev.key === \"Escape\" || ev.keyCode === 27) {\n            if (typeof ev.preventDefault === \"function\") ev.preventDefault();\n            chainFinishDrag(false);\n        }\n    }\n\n    /**\n     * \u4e50\u89c2\u66f4\u65b0\u754c\u9762\u987a\u5e8f\u5e76 PATCH /api/chain \u4fdd\u5b58\u5b8c\u6574 id \u987a\u5e8f\uff1b\u5931\u8d25\u56de\u6eda\u65e7\u987a\u5e8f\u5e76\u63d0\u793a\u3002\n     * \u6210\u529f\u65f6\u5f39\u5e26\u300c\u64a4\u9500\u300d\u7684 toast\uff08\u64a4\u9500 = \u628a\u65e7\u987a\u5e8f\u91cd\u65b0\u63d0\u4ea4\u4fdd\u5b58\uff09\u3002\n     * @param {object[]} prevNodes \u62d6\u62fd\u524d\u987a\u5e8f\n     * @param {object[]} nextNodes \u65b0\u987a\u5e8f\n     * @param {string} [movedId] \u88ab\u79fb\u52a8\u7684\u8282\u70b9 id\uff08\u7528\u4e8e toast \u4e0e\u843d\u70b9\u8109\u51b2\uff1b\u64a4\u9500\u65f6\u7559\u7a7a\uff09\n     * @returns {Promise<boolean>} \u662f\u5426\u4fdd\u5b58\u6210\u529f\n     */\n    async function chainCommitOrder(prevNodes, nextNodes, movedId) {\n        if (!state.chain.enabled) return false;\n        if (state.chain.testingAll || state.chain.reordering) return false;\n        state.chain.reordering = true;\n        state.chain.nodes = nextNodes;\n        renderChainList();\n        var order = [];\n        for (var i = 0; i < nextNodes.length; i += 1) order.push(nextNodes[i].id);\n        var r = null;\n        var errText = \"\";\n        try {\n            r = await api(\"/api/chain\", { method: \"PATCH\", body: { order: order } });\n        } catch (e) {\n            errText = chainErrText(e);\n        }\n        state.chain.reordering = false;\n        if (!errText && r && r.ok && r.body && r.body.ok === true) {\n            renderChainList();\n            log(\"\u5df2\u4fdd\u5b58\u94fe\u5f0f\u8282\u70b9\u987a\u5e8f\", \"ok\");\n            var moved = movedId ? findChainNodeById(movedId) : null;\n            var pos = movedId ? chainIndexOfNodeId(movedId) : -1;\n            if (moved && pos >= 0) {\n                var movedEl = chainCardElById(movedId);\n                if (movedEl && movedEl.classList && !chainReduceMotion()) movedEl.classList.add(\"is-just-moved\");\n                toast(\"\u5df2\u5c06\u300c\" + moved.name + \"\u300d\u79fb\u5230\u7b2c \" + (pos + 1) + \" \u4f4d \u00b7 \u8282\u70b9\u987a\u5e8f\u5df2\u4fdd\u5b58\", \"ok\", {\n                    actionText: \"\u64a4\u9500\",\n                    onAction: function () { chainUndoOrder(nextNodes, prevNodes); },\n                    duration: 4200\n                });\n            } else {\n                toast(\"\u8282\u70b9\u987a\u5e8f\u5df2\u4fdd\u5b58\", \"ok\");\n            }\n            return true;\n        }\n        if (!errText) errText = r && r.body && r.body.error ? r.body.error : errOf(r || { status: \"?\" });\n        state.chain.nodes = prevNodes;\n        renderChainList();\n        log(\"\u4fdd\u5b58\u94fe\u5f0f\u8282\u70b9\u987a\u5e8f\u5931\u8d25\uff1a\" + errText, \"err\");\n        toast(\"\u4fdd\u5b58\u987a\u5e8f\u5931\u8d25\uff1a\" + errText, \"err\");\n        return false;\n    }\n\n    /** \u64a4\u9500\u6392\u5e8f\uff1a\u628a\u65e7\u987a\u5e8f\u91cd\u65b0\u63d0\u4ea4\u4fdd\u5b58\uff0c\u6210\u529f\u540e\u518d\u63d0\u793a\u300c\u5df2\u64a4\u9500\u6392\u5e8f\u300d\u3002 */\n    function chainUndoOrder(currentNodes, targetNodes) {\n        if (state.chain.testingAll || state.chain.reordering) return;\n        var pending = chainCommitOrder(currentNodes, targetNodes, \"\");\n        if (pending && typeof pending.then === \"function\") {\n            pending.then(function (ok) {\n                if (ok) toast(\"\u5df2\u64a4\u9500\u6392\u5e8f\", \"ok\");\n            }, function () {\n                /* chainCommitOrder \u5185\u90e8\u5df2\u5904\u7406\u5931\u8d25\u63d0\u793a */\n            });\n        }\n    }\n\n    function buildChainItem(node, displayIndex) {\n        var item = document.createElement(\"article\");\n        item.className = \"chain-card\";\n        item.setAttribute(\"data-chain-id\", node.id);\n        item.setAttribute(\"role\", \"listitem\");\n        item.setAttribute(\"tabindex\", \"0\");\n        item.setAttribute(\"aria-label\", chainCardAria(node, displayIndex));\n        item.appendChild(chainDragHandle());\n\n        var tile = document.createElement(\"span\");\n        tile.className = \"proto-tile\";\n        var protoText = String(node.protocol || \"\").toUpperCase();\n        tile.textContent = protoText;\n        tile.setAttribute(\"aria-label\", \"\u534f\u8bae \" + protoText);\n        item.appendChild(tile);\n\n        var body = document.createElement(\"div\");\n        body.className = \"chain-card-body\";\n\n        var top = document.createElement(\"div\");\n        top.className = \"chain-card-top\";\n        var name = document.createElement(\"span\");\n        name.className = \"chain-name\";\n        name.textContent = node.name;\n        top.appendChild(name);\n\n        var isCm = node.source === \"cm\";\n        var source = document.createElement(\"span\");\n        source.className = \"tag-src \" + (isCm ? \"is-cm\" : \"is-custom\");\n        source.appendChild(chainIcon(isCm ? \"i-pool\" : \"i-plug\"));\n        var sourceText = document.createElement(\"span\");\n        sourceText.textContent = isCm ? \"CM \u4ee3\u7406\u6c60\" : \"\u81ea\u5b9a\u4e49\";\n        source.appendChild(sourceText);\n        top.appendChild(source);\n\n        if (node.username) {\n            /* \u8d26\u5bc6\u8ba4\u8bc1\uff1a\u4ec5\u94a5\u5319\u56fe\u6807\u7684\u5c0f\u65b9\u5757\uff0c\u8bed\u4e49\u4ea4\u7ed9 title / aria-label */\n            var authTag = document.createElement(\"span\");\n            authTag.className = \"tag-src is-auth\";\n            authTag.setAttribute(\"title\", \"\u5df2\u914d\u7f6e\u8d26\u5bc6\u8ba4\u8bc1\");\n            authTag.setAttribute(\"aria-label\", \"\u8d26\u5bc6\u8ba4\u8bc1\");\n            authTag.appendChild(chainIcon(\"i-key\"));\n            top.appendChild(authTag);\n        }\n        body.appendChild(top);\n\n        var meta = document.createElement(\"div\");\n        meta.className = \"chain-card-meta\";\n        body.appendChild(meta);\n        item.appendChild(body);\n\n        var side = document.createElement(\"div\");\n        side.className = \"chain-side\";\n\n        var status = document.createElement(\"span\");\n        status.className = \"chip chain-status is-muted\";\n        var dot = document.createElement(\"span\");\n        dot.className = \"chip-dot\";\n        dot.setAttribute(\"aria-hidden\", \"true\");\n        status.appendChild(dot);\n        var statusText = document.createElement(\"span\");\n        statusText.className = \"chain-status-text\";\n        status.appendChild(statusText);\n        side.appendChild(status);\n\n        var btnTest = document.createElement(\"button\");\n        btnTest.type = \"button\";\n        btnTest.className = \"mini-btn\";\n        btnTest.setAttribute(\"aria-label\", \"\u6d4b\u8bd5 \" + String(node.name || \"\"));\n        btnTest.appendChild(chainIcon(\"i-refresh\"));\n        var btnTestText = document.createElement(\"span\");\n        btnTestText.textContent = \"\u6d4b\u8bd5\";\n        btnTest.appendChild(btnTestText);\n        btnTest.addEventListener(\"click\", runSafely(function () {\n            chainClearDeleteConfirm();\n            return testChainNode(node, true);\n        }));\n        side.appendChild(btnTest);\n\n        var btnDel = document.createElement(\"button\");\n        btnDel.type = \"button\";\n        btnDel.className = \"mini-btn is-danger\";\n        btnDel.setAttribute(\"aria-label\", \"\u5220\u9664 \" + String(node.name || \"\"));\n        btnDel.appendChild(chainIcon(\"i-trash\"));\n        var btnDelText = document.createElement(\"span\");\n        btnDelText.textContent = \"\u5220\u9664\";\n        btnDel.appendChild(btnDelText);\n        btnDel.addEventListener(\"click\", runSafely(function () { return chainOnDeleteClick(node); }));\n        side.appendChild(btnDel);\n\n        item.appendChild(side);\n\n        state.chain.itemEls[node.id] = {\n            root: item,\n            status: status,\n            statusText: statusText,\n            meta: meta,\n            btnTest: btnTest,\n            btnDel: btnDel\n        };\n        updateChainItem(node);\n        return item;\n    }\n\n    function renderChainList() {\n        if (!chainEl.list) return;\n        chainEl.list.textContent = \"\";\n        state.chain.itemEls = {};\n        var nodes = Array.isArray(state.chain.nodes) ? state.chain.nodes : [];\n        var removed = Array.isArray(state.chain.removed) ? state.chain.removed : [];\n        if (!nodes.length && !removed.length) {\n            if (chainEl.empty) chainEl.empty.hidden = false;\n            updateChainSummary();\n            return;\n        }\n        if (chainEl.empty) chainEl.empty.hidden = true;\n        var displayIndex = 0;\n        for (var i = 0; i < nodes.length; i += 1) {\n            var node = nodes[i];\n            if (!node || !node.id) continue;\n            chainEl.list.appendChild(buildChainItem(node, displayIndex));\n            displayIndex += 1;\n        }\n        /* \u5df2\u5220\u9664\u5f85\u64a4\u56de\u7684\u7070\u5361\uff1a\u6309\u5220\u9664\u524d\u7684\u4f4d\u7f6e\u6ce8\u5165\uff08\u4e0d\u53c2\u4e0e\u6392\u5e8f / \u4e0d\u5199\u5165 itemEls\uff09 */\n        chainInjectRemovedCards();\n        updateChainSummary();\n    }\n\n    /**\n     * \u8bfb\u53d6\u94fe\u5f0f\u8282\u70b9\u5217\u8868\uff08\u4ec5 enabled \u540e\u8c03\u7528\uff09\u3002\u56de\u586b 5 \u5206\u949f\u5185\u6709\u6548\u7684\u672c\u5730\u6d4b\u8bd5\u7f13\u5b58\uff0c\u9996\u6b21\u52a0\u8f7d\u81ea\u52a8\u6d4b\u8bd5\u672a\u7f13\u5b58\u8282\u70b9\u3002\n     * @returns {Promise<boolean>} \u662f\u5426\u6210\u529f\u8bfb\u5230\u670d\u52a1\u7aef\u5217\u8868\uff08\u7f51\u7edc\u5f02\u5e38 / \u54cd\u5e94\u975e\u6cd5 / \u672a\u542f\u7528\u65f6\u4e3a false\uff09\uff1b\n     *                             \u8c03\u7528\u65b9\u636e\u6b64\u51b3\u5b9a\u63d0\u793a\u6587\u6848\uff0c\u73b0\u6709\u8c03\u7528\u70b9\u53ef\u5ffd\u7565\u8fd4\u56de\u503c\n     */\n    async function loadChainList() {\n        if (!state.chain.enabled) return false;\n        var r;\n        try {\n            r = await api(\"/api/chain\");\n        } catch (e) {\n            log(\"\u8bfb\u53d6\u94fe\u5f0f\u8282\u70b9\u5931\u8d25\uff1a\" + chainErrText(e), \"err\");\n            renderChainList();\n            return false;\n        }\n        if (!r.ok || !r.body || r.body.ok !== true || !Array.isArray(r.body.nodes)) {\n            log(\"\u8bfb\u53d6\u94fe\u5f0f\u8282\u70b9\u5931\u8d25\uff1a\" + errOf(r), \"err\");\n            renderChainList();\n            return false;\n        }\n        state.chain.nodes = r.body.nodes;\n        var alive = {};\n        for (var i = 0; i < state.chain.nodes.length; i += 1) {\n            var node = state.chain.nodes[i];\n            if (node && node.id) alive[node.id] = true;\n        }\n        var nextStatuses = {};\n        for (var id in state.chain.statuses) {\n            if (Object.prototype.hasOwnProperty.call(state.chain.statuses, id) && alive[id]) {\n                nextStatuses[id] = state.chain.statuses[id];\n            }\n        }\n        state.chain.statuses = nextStatuses;\n\n        /* \u7f13\u5b58\u6e05\u7406\uff1a\u5df2\u5220\u9664\u8282\u70b9\u7684\u7f13\u5b58\u968f\u52a0\u8f7d\u4e22\u5f03\uff0c\u8fc7\u671f\u6761\u76ee\u4e00\u5e76\u4e22\u6389 */\n        var cacheMap = chainCacheReadAll();\n        var now = Date.now();\n        var cacheChanged = false;\n        for (var cid in cacheMap) {\n            if (!Object.prototype.hasOwnProperty.call(cacheMap, cid)) continue;\n            if (!alive[cid] || !chainCacheEntryStatus(cacheMap[cid], now)) {\n                delete cacheMap[cid];\n                cacheChanged = true;\n            }\n        }\n        if (cacheChanged) chainCacheSaveAll(cacheMap);\n\n        /* \u56de\u586b\u7f13\u5b58\uff1a\u672c\u6b21\u4f1a\u8bdd\u5df2\u6709\u7ed3\u679c\uff08\u542b\u6d4b\u8bd5\u4e2d\uff09\u7684\u8282\u70b9\u4fdd\u7559\u73b0\u72b6\uff0c\u5176\u4f59\u7528 5 \u5206\u949f\u5185\u6709\u6548\u7f13\u5b58\u56de\u586b */\n        var pending = [];\n        var cachedCount = 0;\n        for (var n = 0; n < state.chain.nodes.length; n += 1) {\n            var item = state.chain.nodes[n];\n            if (!item || !item.id) continue;\n            var cur = state.chain.statuses[item.id];\n            /* \u672c\u6b21\u4f1a\u8bdd\u5df2\u6709\u72b6\u6001\uff08\u542b\u6d4b\u8bd5\u4e2d\uff09\u7684\u8282\u70b9\u4fdd\u7559\u73b0\u72b6\uff0c\u4e0d\u7528\u7f13\u5b58\u8986\u76d6 */\n            if (cur) continue;\n            var cached = chainCacheEntryStatus(cacheMap[item.id], now);\n            if (cached) {\n                state.chain.statuses[item.id] = cached;\n                cachedCount += 1;\n                continue;\n            }\n            pending.push(item);\n        }\n        renderChainList();\n\n        /* \u9996\u6b21\u8bbf\u95ee\u81ea\u52a8\u6d4b\u8bd5\uff1a\u53ea\u5728\u672c\u6b21\u9875\u9762\u751f\u547d\u5468\u671f\u7684\u9996\u6b21\u52a0\u8f7d\u89e6\u53d1\u4e00\u6b21\uff08\u540e\u7eed\u589e\u5220\u89e6\u53d1\u7684\u52a0\u8f7d\u4e0d\u518d\u81ea\u52a8\u6d4b\uff09 */\n        if (!state.chain.autoTested) {\n            state.chain.autoTested = true;\n            if (pending.length > 0) {\n                log(\"\u9996\u6b21\u8bbf\u95ee\uff1a\u81ea\u52a8\u6d4b\u8bd5 \" + pending.length + \" \u4e2a\u94fe\u5f0f\u8282\u70b9\"\n                    + (cachedCount > 0 ? \"\uff08\" + cachedCount + \" \u4e2a\u4f7f\u7528 5 \u5206\u949f\u5185\u7f13\u5b58\u8df3\u8fc7\uff09\" : \"\"), \"info\");\n                runChainTestBatch(pending, { auto: true });\n            }\n        }\n        return true;\n    }\n\n    /** \u5355\u6b21\u91cd\u8bd5\u95f4\u9694\uff08\u6beb\u79d2\uff09\uff1b\u5b9a\u65f6\u5668\u4e0d\u53ef\u7528\u65f6\u7acb\u5373\u7ee7\u7eed\u3002 */\n    function chainRetryDelay(ms) {\n        return new Promise(function (resolve) {\n            try {\n                window.setTimeout(resolve, ms);\n            } catch (e) {\n                resolve();\n            }\n        });\n    }\n\n    /**\n     * \u8c03\u7528\u4e00\u6b21 /api/check\u3002\n     * \u8fd4\u56de {ok, retry, status}\uff1a\u7f51\u7edc\u5f02\u5e38 / 5xx / \u4e1a\u52a1\u5931\u8d25\uff08200 \u4e14 success:false\uff09\u53ef\u91cd\u8bd5\uff1b\n     * \u8bf7\u6c42\u4f53\u975e\u6cd5\uff08400\uff09\u4e0e\u4f1a\u8bdd\u5931\u6548\uff08401\uff0capi() \u5df2\u89e6\u53d1\u8df3\u8f6c\uff09\u5c5e\u786e\u5b9a\u6027\u5931\u8d25\uff0c\u4e0d\u518d\u91cd\u8bd5\u3002\n     */\n    async function chainCheckOnce(node) {\n        var r = null;\n        try {\n            r = await api(\"/api/check\", {\n                method: \"POST\",\n                body: {\n                    protocol: node.protocol,\n                    host: node.host,\n                    port: node.port,\n                    username: node.username || \"\",\n                    password: node.password || \"\"\n                }\n            });\n        } catch (e) {\n            return { ok: false, retry: true, status: { state: \"fail\", ms: 0, error: chainErrText(e) } };\n        }\n        if (r && r.ok && r.body && r.body.success === true) {\n            return {\n                ok: true,\n                retry: false,\n                status: {\n                    state: \"ok\",\n                    ms: Number(r.body.responseTime) || 0,\n                    error: \"\",\n                    ip: r.body.ip || \"\",\n                    country: r.body.country || \"\",\n                    countryCode: r.body.countryCode || \"\",\n                    city: r.body.city || \"\"\n                }\n            };\n        }\n        var err = r && r.body && r.body.error ? r.body.error : errOf(r || { status: \"?\" });\n        var deterministic = !!(r && (r.status === 400 || r.status === 401));\n        return { ok: false, retry: !deterministic, status: { state: \"fail\", ms: 0, error: err } };\n    }\n\n    /**\n     * \u5355\u8282\u70b9\u6d4b\u8bd5\u5165\u53e3\uff1a\u540c\u4e00\u8282\u70b9\u5df2\u6709\u6d4b\u8bd5\u5728\u9014\u65f6\u590d\u7528\u540c\u4e00\u4e2a Promise\uff0c\u907f\u514d\u5355\u8282\u70b9\u6d4b\u8bd5\u4e0e\u300c\u5168\u90e8\u6d4b\u8bd5\u300d\n     * \u5e76\u53d1\u6253\u540c\u4e00\u8282\u70b9\uff0c\u5bfc\u81f4\u540e\u8fd4\u56de\u7684\u7ed3\u679c\u8986\u76d6\u5148\u8fd4\u56de\u7684\u72b6\u6001\u4e0e\u7f13\u5b58\u3002\n     * @param {object} node \u94fe\u5f0f\u8282\u70b9\n     * @param {boolean} notify \u662f\u5426\u5f39 toast\n     * @returns {Promise<boolean>} \u662f\u5426\u53ef\u7528\n     */\n    function testChainNode(node, notify) {\n        if (!node || !node.id) return Promise.resolve(false);\n        var running = state.chain.inflight[node.id];\n        if (running) return running;\n        var task = runChainNodeTest(node, notify);\n        var cleanup = function () {\n            if (state.chain.inflight[node.id] === task) delete state.chain.inflight[node.id];\n        };\n        task.then(cleanup, cleanup);\n        state.chain.inflight[node.id] = task;\n        return task;\n    }\n\n    /**\n     * \u5bf9\u5355\u4e2a\u5df2\u4fdd\u5b58\u8282\u70b9\u505a\u53ef\u7528\u6027\u6d4b\u8bd5\uff1a\u5931\u8d25\u6700\u591a\u5c1d\u8bd5 CHAIN_TEST_MAX_ATTEMPTS\uff083\uff09\u6b21\uff0c\n     * \u4efb\u4e00\u6b21\u6210\u529f\u5373\u5224\u53ef\u7528\uff0c\u4e09\u6b21\u90fd\u5931\u8d25\u624d\u5199\u5165 fail\uff08\u9519\u8bef\u53d6\u6700\u540e\u4e00\u6b21\u5931\u8d25\u539f\u56e0\uff09\u3002\n     * \u7ed3\u679c\uff08ok / fail\uff09\u5199\u5165 5 \u5206\u949f localStorage \u7f13\u5b58\uff1bnotify=true \u65f6\u5f39 toast\u3002\n     * @param {object} node \u94fe\u5f0f\u8282\u70b9\n     * @param {boolean} notify \u662f\u5426\u5f39 toast\n     * @returns {Promise<boolean>} \u662f\u5426\u53ef\u7528\n     */\n    async function runChainNodeTest(node, notify) {\n        if (!node || !state.chain.enabled) return false;\n        var attempt = 1;\n        var last = null;\n        var ok = false;\n        state.chain.statuses[node.id] = {\n            state: \"testing\", ms: 0, error: \"\", attempt: attempt, maxAttempts: CHAIN_TEST_MAX_ATTEMPTS\n        };\n        updateChainItem(node);\n        while (attempt <= CHAIN_TEST_MAX_ATTEMPTS) {\n            var outcome = await chainCheckOnce(node);\n            last = outcome;\n            if (outcome.ok) {\n                ok = true;\n                break;\n            }\n            if (!outcome.retry) break;\n            if (attempt >= CHAIN_TEST_MAX_ATTEMPTS) break;\n            if (!findChainNodeById(node.id)) return false;\n            attempt += 1;\n            /* \u6d4b\u8bd5\u4e2d\u72b6\u6001\u5e26\u4e0a\u91cd\u8bd5\u6b21\u6570\uff0c\u8ba9\u7528\u6237\u611f\u77e5\u6b63\u5728\u91cd\u8bd5\uff08\u4e0d\u5199\u5165\u7f13\u5b58\uff09 */\n            state.chain.statuses[node.id] = {\n                state: \"testing\", ms: 0, error: \"\", attempt: attempt, maxAttempts: CHAIN_TEST_MAX_ATTEMPTS\n            };\n            updateChainItem(node);\n            await chainRetryDelay(CHAIN_TEST_RETRY_DELAY);\n            if (!findChainNodeById(node.id)) return false;\n        }\n        if (!findChainNodeById(node.id)) return false;\n        var finalStatus = ok && last && last.status\n            ? last.status\n            : { state: \"fail\", ms: 0, error: last && last.status && last.status.error ? last.status.error : \"\u9a8c\u8bc1\u5931\u8d25\" };\n        state.chain.statuses[node.id] = finalStatus;\n        chainCacheStoreResult(node.id, finalStatus);\n        updateChainItem(node);\n        if (!state.chain.testingAll) updateChainSummary();\n        if (notify) toast(ok ? \"\u300c\" + node.name + \"\u300d\u53ef\u7528\" : \"\u300c\" + node.name + \"\u300d\u4e0d\u53ef\u7528\", ok ? \"ok\" : \"err\");\n        return ok;\n    }\n\n    /**\n     * \u6279\u91cf\u6d4b\u8bd5\u8282\u70b9\uff08\u5e76\u53d1 \u2264 CHAIN_TEST_ALL_WORKERS\uff09\uff1bauto=true \u4e3a\u9996\u6b21\u52a0\u8f7d\u81ea\u52a8\u6d4b\u8bd5\uff1a\n     * \u4e0d\u5f39\u6253\u6270\u5f0f toast\uff0c\u4ec5\u5728\u8fd0\u884c\u65e5\u5fd7\u91cc\u8bb0\u5f55\u5b8c\u6210\u7ed3\u679c\u3002\n     * @param {object[]} nodes \u5f85\u6d4b\u8bd5\u8282\u70b9\n     * @param {{auto?: boolean}} [opts]\n     */\n    async function runChainTestBatch(nodes, opts) {\n        var options = opts || {};\n        var auto = !!options.auto;\n        if (!state.chain.enabled || state.chain.testingAll) return;\n        var list = Array.isArray(nodes) ? nodes.slice() : [];\n        if (!list.length) return;\n        state.chain.testingAll = true;\n        if (chainEl.btnTestAll) chainEl.btnTestAll.disabled = true;\n        for (var j = 0; j < list.length; j += 1) updateChainItem(list[j]);\n        var index = 0;\n        var done = 0;\n        var okCount = 0;\n        var total = list.length;\n        var workers = [];\n        async function worker() {\n            while (index < list.length) {\n                var node = list[index];\n                index += 1;\n                var ok = await testChainNode(node, false);\n                done += 1;\n                if (ok) okCount += 1;\n                updateChainSummary(\"\u5df2\u6d4b \" + done + \"/\" + total + \" \u00b7 \u53ef\u7528 \" + okCount);\n            }\n        }\n        try {\n            var workerCount = Math.min(CHAIN_TEST_ALL_WORKERS, total);\n            for (var w = 0; w < workerCount; w += 1) workers.push(worker());\n            await Promise.all(workers);\n        } catch (e) {\n            log(\"\u6279\u91cf\u6d4b\u8bd5\u94fe\u5f0f\u8282\u70b9\u5f02\u5e38\uff1a\" + chainErrText(e), \"err\");\n        } finally {\n            state.chain.testingAll = false;\n            if (chainEl.btnTestAll) chainEl.btnTestAll.disabled = false;\n            renderChainList();\n            if (auto) updateChainSummary();\n            else updateChainSummary(\"\u53ef\u7528 \" + okCount + \"/\" + total);\n        }\n        log(\"\u94fe\u5f0f\u8282\u70b9\" + (auto ? \"\u81ea\u52a8\" : \"\u5168\u90e8\") + \"\u6d4b\u8bd5\u5b8c\u6210\uff1a\u53ef\u7528 \" + okCount + \"/\" + total, okCount > 0 ? \"ok\" : \"err\");\n        if (!auto) toast(\"\u6d4b\u8bd5\u5b8c\u6210\uff1a\u53ef\u7528 \" + okCount + \"/\" + total, okCount > 0 ? \"ok\" : \"err\");\n    }\n\n    /** \u5168\u90e8\u6d4b\u8bd5\uff1a\u5ffd\u7565\u7f13\u5b58\u5f3a\u5236\u91cd\u6d4b\u5168\u90e8\u5df2\u6dfb\u52a0\u8282\u70b9\uff08\u5e76\u53d1 \u2264 4\uff09\u3002 */\n    async function testAllChainNodes() {\n        if (!state.chain.enabled) return;\n        if (state.chain.testingAll) {\n            toast(\"\u6b63\u5728\u6d4b\u8bd5\u4e2d\uff0c\u8bf7\u7a0d\u5019\", \"info\");\n            return;\n        }\n        var nodes = state.chain.nodes.slice();\n        if (!nodes.length) {\n            toast(\"\u8fd8\u6ca1\u6709\u53ef\u6d4b\u8bd5\u7684\u94fe\u5f0f\u8282\u70b9\", \"info\");\n            return;\n        }\n        await runChainTestBatch(nodes, { auto: false });\n    }\n\n    /* ---------- \u5220\u9664\uff1a\u884c\u5185\u4e8c\u6b21\u786e\u8ba4\uff08\u5220\u9664 \u2192 \u786e\u5b9a\uff09\u2192 \u7070\u5361\u4fdd\u7559 \u2192 \u64a4\u56de\u56fe\u6807\u6062\u590d ---------- */\n\n    /** \u628a\u67d0\u8282\u70b9\u7684\u5220\u9664\u6309\u94ae\u8fd8\u539f\u4e3a\u9ed8\u8ba4\u300c\u5220\u9664\u300d\u6837\u5f0f\uff08\u7ea2\u8272\u63cf\u8fb9 + i-trash\uff09\u3002 */\n    function chainResetDeleteButton(id) {\n        var refs = state.chain.itemEls[id];\n        if (!refs || !refs.btnDel) return;\n        var btn = refs.btnDel;\n        btn.className = \"mini-btn is-danger\";\n        btn.textContent = \"\";\n        btn.appendChild(chainIcon(\"i-trash\"));\n        var label = document.createElement(\"span\");\n        label.textContent = \"\u5220\u9664\";\n        btn.appendChild(label);\n        btn.disabled = false;\n        var node = findChainNodeById(id);\n        if (node) btn.setAttribute(\"aria-label\", \"\u5220\u9664 \" + String(node.name || \"\"));\n    }\n\n    /** \u628a\u67d0\u8282\u70b9\u7684\u5220\u9664\u6309\u94ae\u5207\u6362\u4e3a\u786e\u8ba4\u6001\u300c\u786e\u5b9a\u300d\uff08\u7ea2\u8272\u5b9e\u5fc3 + i-check\uff09\u3002 */\n    function chainSetDeleteBtnConfirm(node) {\n        var refs = node && node.id ? state.chain.itemEls[node.id] : null;\n        if (!refs || !refs.btnDel) return;\n        var btn = refs.btnDel;\n        btn.className = \"mini-btn is-confirm\";\n        btn.textContent = \"\";\n        btn.appendChild(chainIcon(\"i-check\"));\n        var label = document.createElement(\"span\");\n        label.textContent = \"\u786e\u5b9a\";\n        btn.appendChild(label);\n        btn.disabled = false;\n        btn.setAttribute(\"aria-label\", \"\u786e\u8ba4\u5220\u9664 \" + String(node.name || \"\"));\n    }\n\n    /** \u53d6\u6d88\u300c\u786e\u5b9a\u300d\u4e8c\u6b21\u786e\u8ba4\u6001\uff08\u590d\u4f4d\u6309\u94ae\u5e76\u6e05\u9664\u5b9a\u65f6\u5668\uff09\u3002 */\n    function chainClearDeleteConfirm() {\n        if (state.chain.confirmDeleteTimer) {\n            try { window.clearTimeout(state.chain.confirmDeleteTimer); } catch (e) { /* \u5ffd\u7565 */ }\n            state.chain.confirmDeleteTimer = 0;\n        }\n        var id = state.chain.confirmDeleteId;\n        state.chain.confirmDeleteId = \"\";\n        if (!id) return;\n        chainResetDeleteButton(id);\n    }\n\n    /**\n     * \u70b9\u51fb\u300c\u5220\u9664\u300d\u6309\u94ae\uff1a\u7b2c\u4e00\u6b21\u53ea\u628a\u6309\u94ae\u53d8\u300c\u786e\u5b9a\u300d\uff08\u4e0d\u53d1\u8bf7\u6c42\uff0c4s \u672a\u518d\u70b9\u81ea\u52a8\u8fd8\u539f\uff09\uff1b\n     * \u7b2c\u4e8c\u6b21\u70b9\u51fb\u300c\u786e\u5b9a\u300d\u624d\u771f\u6b63\u5220\u9664\u3002\n     */\n    function chainOnDeleteClick(node) {\n        if (!state.chain.enabled || !node || !node.id) return;\n        if (chainDragState || chainPress) return;\n        if (state.chain.confirmDeleteId !== node.id) {\n            chainClearDeleteConfirm();\n            state.chain.confirmDeleteId = node.id;\n            chainSetDeleteBtnConfirm(node);\n            var targetId = node.id;\n            try {\n                state.chain.confirmDeleteTimer = window.setTimeout(function () {\n                    if (state.chain.confirmDeleteId === targetId) chainClearDeleteConfirm();\n                }, CHAIN_DELETE_CONFIRM_MS);\n            } catch (e) {\n                state.chain.confirmDeleteTimer = 0;\n            }\n            return;\n        }\n        chainClearDeleteConfirm();\n        deleteChainNode(node);\n    }\n\n    /**\n     * \u771f\u6b63\u5220\u9664\u8282\u70b9\uff1a\u53d1 DELETE \u5230\u540e\u7aef\uff1b\u6210\u529f\u540e**\u4e0d\u4ece\u5217\u8868\u79fb\u9664**\uff0c\u800c\u662f\u8f6c\u4e3a\u300c\u5df2\u5220\u9664\u5f85\u64a4\u56de\u300d\u7070\u5361\u3002\n     * \u5f85\u64a4\u56de\u4fe1\u606f\u53ea\u4fdd\u5b58\u5728\u5f53\u524d\u9875\u9762\u5185\u5b58\uff08state.chain.removed\uff09\uff0c\u5237\u65b0\u9875\u9762\u540e\u81ea\u7136\u6d88\u5931\u3002\n     */\n    async function deleteChainNode(node) {\n        if (!state.chain.enabled || !node || !node.id) return;\n        var idx = chainIndexOfNodeId(node.id);\n        if (idx < 0) return;\n        var refs = state.chain.itemEls[node.id];\n        if (refs && refs.btnDel) refs.btnDel.disabled = true;\n        var r;\n        try {\n            r = await api(\"/api/chain?id=\" + encodeURIComponent(node.id), { method: \"DELETE\" });\n        } catch (e) {\n            var failMsg = chainErrText(e);\n            toast(\"\u5220\u9664\u5931\u8d25\uff1a\" + failMsg, \"err\");\n            log(\"\u5220\u9664\u94fe\u5f0f\u8282\u70b9\u5931\u8d25\uff1a\" + failMsg, \"err\");\n            chainResetDeleteButton(node.id);\n            updateChainItem(node);\n            return;\n        }\n        if (!r.ok || !r.body || r.body.ok !== true) {\n            var msg = r.body && r.body.error ? r.body.error : errOf(r);\n            toast(\"\u5220\u9664\u5931\u8d25\uff1a\" + msg, \"err\");\n            log(\"\u5220\u9664\u94fe\u5f0f\u8282\u70b9\u5931\u8d25\uff1a\" + msg, \"err\");\n            chainResetDeleteButton(node.id);\n            updateChainItem(node);\n            return;\n        }\n        /* \u540e\u7aef\u5df2\u5220\uff1a\u524d\u7aef\u4fdd\u7559\u4e3a\u7070\u5361\uff08\u53ef\u64a4\u56de\uff09\uff0c\u4e0d\u8c03\u7528 loadChainList\uff08\u907f\u514d\u7070\u5361\u88ab\u6e05\u6389\uff09 */\n        var curIdx = chainIndexOfNodeId(node.id);\n        if (curIdx < 0) curIdx = idx;\n        var st = state.chain.statuses[node.id] || null;\n        var snapshot = null;\n        if (st && (st.state === \"ok\" || st.state === \"fail\")) {\n            snapshot = {};\n            for (var k in st) {\n                if (Object.prototype.hasOwnProperty.call(st, k)) snapshot[k] = st[k];\n            }\n        }\n        state.chain.nodes = state.chain.nodes.filter(function (n) { return !n || n.id !== node.id; });\n        state.chain.removed.push({ node: node, index: curIdx, status: snapshot, restoring: false });\n        delete state.chain.statuses[node.id];\n        chainCacheDrop(node.id);\n        log(\"\u5df2\u5220\u9664\u94fe\u5f0f\u8282\u70b9\u300c\" + node.name + \"\u300d\uff08\u53ef\u5728\u5361\u7247\u4e0a\u64a4\u56de\uff09\", \"ok\");\n        toast(\"\u5df2\u5220\u9664\u300c\" + node.name + \"\u300d\u00b7 \u70b9\u5361\u7247\u53f3\u4fa7\u64a4\u56de\u6309\u94ae\u53ef\u6062\u590d\", \"ok\");\n        renderChainList();\n        renderCmList();\n    }\n\n    /** \u628a\u5df2\u5220\u9664\u5f85\u64a4\u56de\u7684\u7070\u5361\u6309\u539f\u4f4d\u7f6e\u6ce8\u5165\u5217\u8868\uff08\u4e0d\u53c2\u4e0e\u62d6\u62fd / \u843d\u4f4d\u8ba1\u7b97 / itemEls\uff09\u3002 */\n    function chainInjectRemovedCards() {\n        if (!chainEl.list) return;\n        var removed = Array.isArray(state.chain.removed) ? state.chain.removed : [];\n        if (!removed.length) return;\n        var ordered = removed.slice().sort(function (a, b) { return (Number(a.index) || 0) - (Number(b.index) || 0); });\n        for (var i = 0; i < ordered.length; i += 1) {\n            var entry = ordered[i];\n            if (!entry || !entry.node) continue;\n            var el = buildRemovedChainCard(entry);\n            if (!el) continue;\n            var kids = chainEl.list.children || [];\n            var at = Math.max(0, Math.min(Number(entry.index) || 0, kids.length));\n            var ref = kids[at] || null;\n            if (typeof chainEl.list.insertBefore === \"function\") chainEl.list.insertBefore(el, ref);\n            else chainEl.list.appendChild(el);\n        }\n    }\n\n    /** \u6784\u5efa\u300c\u5df2\u5220\u9664\u5f85\u64a4\u56de\u300d\u7070\u5361\uff1a\u6574\u5361\u7070\u663e\u3001\u4e0d\u53ef\u62d6 / \u4e0d\u53ef\u6d4b / \u4e0d\u53ef\u590d\u5236\uff0c\u4ec5\u4fdd\u7559\u64a4\u56de\u56fe\u6807\u6309\u94ae\u3002 */\n    function buildRemovedChainCard(entry) {\n        var node = entry && entry.node ? entry.node : null;\n        if (!node || !node.id) return null;\n        var item = document.createElement(\"article\");\n        item.className = \"chain-card is-removed\";\n        item.setAttribute(\"data-chain-id\", node.id);\n        item.setAttribute(\"data-chain-removed\", \"1\");\n        item.setAttribute(\"role\", \"listitem\");\n        /* \u6ce8\u610f\uff1a\u4e0d\u80fd\u5728\u6574\u5361\u4e0a\u8bbe aria-disabled=\"true\"\u2014\u2014\u4f1a\u4f20\u64ad\u7ed9\u5361\u7247\u5185\u4ecd\u53ef\u7528\u7684\u300c\u64a4\u56de\u300d\u6309\u94ae\uff0c\u5bfc\u81f4\u8bfb\u5c4f / \u81ea\u52a8\u5316\u628a\u64a4\u56de\u4e5f\u5f53\u6210\u7981\u7528 */\n        item.setAttribute(\"aria-label\", \"\u5df2\u5220\u9664\u300c\" + String(node.name || \"\") + \"\u300d\uff0c\u53ef\u70b9\u51fb\u64a4\u56de\u6309\u94ae\u6062\u590d\");\n        var handle = chainDragHandle();\n        if (handle.removeAttribute) handle.removeAttribute(\"title\");\n        item.appendChild(handle);\n\n        var tile = document.createElement(\"span\");\n        tile.className = \"proto-tile\";\n        var protoText = String(node.protocol || \"\").toUpperCase();\n        tile.textContent = protoText;\n        tile.setAttribute(\"aria-label\", \"\u534f\u8bae \" + protoText);\n        item.appendChild(tile);\n\n        var body = document.createElement(\"div\");\n        body.className = \"chain-card-body\";\n        var top = document.createElement(\"div\");\n        top.className = \"chain-card-top\";\n        var name = document.createElement(\"span\");\n        name.className = \"chain-name\";\n        name.textContent = node.name;\n        top.appendChild(name);\n\n        var isCm = node.source === \"cm\";\n        var source = document.createElement(\"span\");\n        source.className = \"tag-src \" + (isCm ? \"is-cm\" : \"is-custom\");\n        source.appendChild(chainIcon(isCm ? \"i-pool\" : \"i-plug\"));\n        var sourceText = document.createElement(\"span\");\n        sourceText.textContent = isCm ? \"CM \u4ee3\u7406\u6c60\" : \"\u81ea\u5b9a\u4e49\";\n        source.appendChild(sourceText);\n        top.appendChild(source);\n\n        if (node.username) {\n            var authTag = document.createElement(\"span\");\n            authTag.className = \"tag-src is-auth\";\n            authTag.setAttribute(\"title\", \"\u5df2\u914d\u7f6e\u8d26\u5bc6\u8ba4\u8bc1\");\n            authTag.setAttribute(\"aria-label\", \"\u8d26\u5bc6\u8ba4\u8bc1\");\n            authTag.appendChild(chainIcon(\"i-key\"));\n            top.appendChild(authTag);\n        }\n        body.appendChild(top);\n\n        var meta = document.createElement(\"div\");\n        meta.className = \"chain-card-meta\";\n        var st = entry.status || null;\n        chainFillIpLine(meta, st);\n        if (st && st.state === \"ok\" && st.ip) {\n            var geo = chainGeoNode(st);\n            if (geo) meta.appendChild(geo);\n        }\n        /* \u7070\u5361\u91cc\u7684\u590d\u5236\u80f6\u56ca\u4e0d\u53ef\u70b9 */\n        var metaBtns = typeof meta.querySelectorAll === \"function\" ? meta.querySelectorAll(\"button\") : [];\n        for (var mb = 0; mb < metaBtns.length; mb += 1) {\n            metaBtns[mb].disabled = true;\n            metaBtns[mb].tabIndex = -1;\n            if (metaBtns[mb].removeAttribute) metaBtns[mb].removeAttribute(\"data-ip\");\n        }\n        body.appendChild(meta);\n        item.appendChild(body);\n\n        var side = document.createElement(\"div\");\n        side.className = \"chain-side\";\n\n        var status = document.createElement(\"span\");\n        status.className = \"chip chain-status is-muted\";\n        status.setAttribute(\"title\", \"\u5df2\u5220\u9664\uff0c\u53ef\u70b9\u53f3\u4fa7\u64a4\u56de\u6309\u94ae\u6062\u590d\");\n        var dot = document.createElement(\"span\");\n        dot.className = \"chip-dot\";\n        dot.setAttribute(\"aria-hidden\", \"true\");\n        status.appendChild(dot);\n        var statusText = document.createElement(\"span\");\n        statusText.className = \"chain-status-text\";\n        statusText.textContent = \"\u5df2\u5220\u9664\";\n        status.appendChild(statusText);\n        side.appendChild(status);\n\n        var btnTest = document.createElement(\"button\");\n        btnTest.type = \"button\";\n        btnTest.className = \"mini-btn\";\n        btnTest.disabled = true;\n        btnTest.tabIndex = -1;\n        btnTest.setAttribute(\"aria-label\", \"\u6d4b\u8bd5\uff08\u5df2\u5220\u9664\uff0c\u4e0d\u53ef\u7528\uff09\");\n        btnTest.appendChild(chainIcon(\"i-refresh\"));\n        var btnTestText = document.createElement(\"span\");\n        btnTestText.textContent = \"\u6d4b\u8bd5\";\n        btnTest.appendChild(btnTestText);\n        side.appendChild(btnTest);\n\n        var btnUndo = document.createElement(\"button\");\n        btnUndo.type = \"button\";\n        btnUndo.className = \"mini-btn is-undo\";\n        btnUndo.setAttribute(\"data-chain-undo\", \"1\");\n        btnUndo.setAttribute(\"aria-label\", \"\u64a4\u56de\u5220\u9664 \" + String(node.name || \"\"));\n        btnUndo.setAttribute(\"title\", entry.restoring ? \"\u6b63\u5728\u64a4\u56de\u2026\" : \"\u64a4\u56de\u5220\u9664\");\n        if (entry.restoring) {\n            btnUndo.disabled = true;\n            var spin = document.createElement(\"span\");\n            spin.className = \"chip-spin\";\n            spin.setAttribute(\"aria-hidden\", \"true\");\n            btnUndo.appendChild(spin);\n            var restoringText = document.createElement(\"span\");\n            restoringText.textContent = \"\u64a4\u56de\u4e2d\u2026\";\n            btnUndo.appendChild(restoringText);\n        } else {\n            btnUndo.appendChild(chainIcon(\"i-undo\"));\n            var undoText = document.createElement(\"span\");\n            undoText.textContent = \"\u64a4\u56de\";\n            btnUndo.appendChild(undoText);\n            btnUndo.addEventListener(\"click\", runSafely(function () { return restoreChainNode(entry); }));\n        }\n        side.appendChild(btnUndo);\n\n        item.appendChild(side);\n        return item;\n    }\n\n    /**\n     * \u64a4\u56de\u5220\u9664\uff1a\u7528\u539f\u8282\u70b9\u6570\u636e\u91cd\u65b0 POST /api/chain \u6062\u590d\uff08custom \u4f1a\u7531\u540e\u7aef\u91cd\u65b0\u9a8c\u8bc1\uff1bcm \u7528\u53bb\u6389\u5c3e\u90e8\u5e8f\u53f7\u7684\u540d\u5b57\u4f5c baseName\uff09\u3002\n     * \u6210\u529f\u540e\u6309\u539f\u4f4d\u7f6e\u63d2\u56de state.chain.nodes \u5e76\u6cbf\u7528\u5df2\u4fdd\u5b58\u7684\u6d4b\u8bd5\u72b6\u6001\uff1b\u975e\u672b\u5c3e\u65f6\u518d PATCH \u987a\u5e8f\u56de\u5230\u539f\u4f4d\u3002\n     */\n    async function restoreChainNode(entry) {\n        if (!state.chain.enabled || !entry || !entry.node || entry.restoring) return;\n        var node = entry.node;\n        var payload;\n        if (node.source === \"cm\") {\n            var baseName = String(node.name || \"\").replace(/-\\d+$/, \"\").trim();\n            if (!baseName) {\n                toast(\"\u64a4\u56de\u5931\u8d25\uff1a\u65e0\u6cd5\u8fd8\u539f CM \u8282\u70b9\u540d\u79f0\", \"err\");\n                return;\n            }\n            payload = {\n                source: \"cm\",\n                baseName: baseName,\n                protocol: node.protocol,\n                host: node.host,\n                port: node.port,\n                username: node.username || \"\",\n                password: node.password || \"\"\n            };\n        } else {\n            payload = {\n                source: \"custom\",\n                name: node.name,\n                protocol: node.protocol,\n                host: node.host,\n                port: node.port,\n                username: node.username || \"\",\n                password: node.password || \"\"\n            };\n        }\n        entry.restoring = true;\n        renderChainList();\n        var r = null;\n        var failed = \"\";\n        try {\n            r = await api(\"/api/chain\", { method: \"POST\", body: payload });\n        } catch (e) {\n            failed = chainErrText(e);\n        }\n        if (failed || !r || !r.ok || !r.body || r.body.ok !== true) {\n            var msg = failed || (r && r.body && r.body.error ? r.body.error : errOf(r || { status: \"?\" }));\n            entry.restoring = false;\n            renderChainList();\n            toast(\"\u64a4\u56de\u5931\u8d25\uff1a\" + msg, \"err\");\n            log(\"\u64a4\u56de\u5220\u9664\u8282\u70b9\u5931\u8d25\uff1a\" + msg, \"err\");\n            return;\n        }\n        var saved = r.body.node;\n        if (!saved || !saved.id) {\n            entry.restoring = false;\n            renderChainList();\n            toast(\"\u64a4\u56de\u5931\u8d25\uff1a\u540e\u7aef\u8fd4\u56de\u5f02\u5e38\", \"err\");\n            return;\n        }\n        state.chain.removed = state.chain.removed.filter(function (it) { return it !== entry; });\n        var pos = Math.max(0, Math.min(Number(entry.index) || 0, state.chain.nodes.length));\n        state.chain.nodes.splice(pos, 0, saved);\n        if (entry.status) state.chain.statuses[saved.id] = entry.status;\n        log(\"\u5df2\u64a4\u56de\u5220\u9664\u5e76\u6062\u590d\u94fe\u5f0f\u8282\u70b9\u300c\" + saved.name + \"\u300d\", \"ok\");\n        toast(\"\u5df2\u6062\u590d\u300c\" + saved.name + \"\u300d\", \"ok\");\n        renderChainList();\n        renderCmList();\n        /* \u540e\u7aef\u628a\u6062\u590d\u7684\u8282\u70b9\u8ffd\u52a0\u5728\u672b\u5c3e\uff1a\u4e0d\u5728\u672b\u5c3e\u65f6 PATCH \u987a\u5e8f\u56de\u5230\u539f\u4f4d\u7f6e\uff1b\n           PATCH \u5931\u8d25\u65f6\u5fc5\u987b\u4ece\u670d\u52a1\u7aef\u91cd\u65b0\u5bf9\u9f50\uff08\u8282\u70b9\u56de\u5230\u672b\u5c3e\uff09\uff0c\u5426\u5219\u9762\u677f\u987a\u5e8f\u4e0e\u8ba2\u9605 YAML \u957f\u671f\u4e0d\u4e00\u81f4 */\n        if (pos < state.chain.nodes.length - 1) {\n            var order = [];\n            for (var i = 0; i < state.chain.nodes.length; i += 1) order.push(state.chain.nodes[i].id);\n            var patchFailed = false;\n            try {\n                var pr = await api(\"/api/chain\", { method: \"PATCH\", body: { order: order } });\n                if (!pr || !pr.ok || !pr.body || pr.body.ok !== true) {\n                    log(\"\u6062\u590d\u8282\u70b9\u539f\u4f4d\u7f6e\u5931\u8d25\uff1a\u987a\u5e8f\u5df2\u9000\u5316\u4e3a\u672b\u5c3e\", \"err\");\n                    patchFailed = true;\n                }\n            } catch (e2) {\n                log(\"\u6062\u590d\u8282\u70b9\u539f\u4f4d\u7f6e\u5931\u8d25\uff1a\" + chainErrText(e2), \"err\");\n                patchFailed = true;\n            }\n            if (patchFailed) {\n                /* loadChainList \u53ea\u91cd\u5199 state.chain.nodes / statuses\uff0c\u5f85\u64a4\u56de\u5361\u7247\u903b\u8f91\u4e0d\u53d7\u5f71\u54cd\uff1b\n                   \u5148\u5bf9\u9f50\u518d\u63d0\u793a\uff1a\u8bfb\u5931\u8d25\u65f6\u9762\u677f\u4ecd\u505c\u5728\u672c\u5730\u987a\u5e8f\uff0c\u63d0\u793a\u6587\u6848\u5fc5\u987b\u5982\u5b9e\u53cd\u6620 */\n                var synced = await loadChainList();\n                renderCmList();\n                toast(synced ? \"\u987a\u5e8f\u4fdd\u5b58\u5931\u8d25\uff0c\u5df2\u6309\u670d\u52a1\u7aef\u987a\u5e8f\u5237\u65b0\" : \"\u987a\u5e8f\u4fdd\u5b58\u5931\u8d25\uff0c\u4e14\u5237\u65b0\u5931\u8d25\uff0c\u8bf7\u624b\u52a8\u5237\u65b0\u9875\u9762\", \"err\");\n            }\n        }\n    }\n\n    /* ---------- \u6821\u9a8c / \u63d0\u793a\u5de5\u5177\uff08\u8868\u5355\uff09 ---------- */\n\n    /** \u8282\u70b9\u540d\u5f62\u6001 / \u91cd\u540d\u68c0\u67e5\uff08\u4e0e\u540e\u7aef\u4e00\u81f4\u7684\u89c4\u5219\uff09\uff1b\u8fd4\u56de\u9519\u8bef\u6587\u6848\u6216\u7a7a\u4e32\u3002 */\n    function chainNameErrorText(name) {\n        var text = String(name || \"\").trim();\n        if (!text) return \"\";\n        for (var i = 0; i < CHAIN_RESERVED_NAMES.length; i += 1) {\n            if (text === CHAIN_RESERVED_NAMES[i]) return \"\u8be5\u540d\u79f0\u662f mihomo \u4fdd\u7559\u540d\uff0c\u4e0d\u80fd\u4f7f\u7528\";\n        }\n        for (var j = 0; j < CHAIN_WARP_LABELS.length; j += 1) {\n            if (text === CHAIN_WARP_LABELS[j]) return \"\u8be5\u540d\u79f0\u4e0e WARP \u8282\u70b9\u547d\u540d\u51b2\u7a81\";\n        }\n        if (CHAIN_WARP_NAME_RE.test(text)) return \"\u8be5\u540d\u79f0\u4e0e WARP \u8282\u70b9\u547d\u540d\u51b2\u7a81\uff08<\u534f\u8bae>-<\u5e8f\u53f7> \u5f62\u6001\uff09\";\n        if (CHAIN_VPNGATE_NAME_RE.test(text)) return \"\u8be5\u540d\u79f0\u4e0e VPN Gate \u8282\u70b9\u547d\u540d\u51b2\u7a81\uff08-\u4f4f\u5b85-\u5e8f\u53f7 / -\u673a\u623f-\u5e8f\u53f7 \u7ed3\u5c3e\uff09\";\n        for (var k = 0; k < state.chain.nodes.length; k += 1) {\n            var node = state.chain.nodes[k];\n            if (node && node.name === text) return \"\u5df2\u5b58\u5728\u540c\u540d\u94fe\u5f0f\u8282\u70b9\";\n        }\n        return \"\";\n    }\n\n    function chainHostLooksValid(host) {\n        if (!host || host.length > 253) return false;\n        return /^[A-Za-z0-9._:\\-]+$/.test(host);\n    }\n\n    /** \u6821\u9a8c\u81ea\u5b9a\u4e49\u8868\u5355\u91cc\u7684\u4ee3\u7406\u5b57\u6bb5\uff08\u4e0d\u542b\u540d\u79f0\uff09\uff1b\u8fd4\u56de {error, payload}\u3002 */\n    function collectCustomProxy() {\n        var protocol = chainEl.protocol ? String(chainEl.protocol.value || \"\").toLowerCase() : \"\";\n        if (protocol !== \"socks5\" && protocol !== \"http\" && protocol !== \"https\") return { error: \"\u8bf7\u9009\u62e9\u4ee3\u7406\u534f\u8bae\" };\n        var host = chainEl.host ? chainEl.host.value.trim() : \"\";\n        if (host.charAt(0) === \"[\" && host.charAt(host.length - 1) === \"]\") host = host.slice(1, -1).trim();\n        if (!chainHostLooksValid(host)) return { error: \"\u8bf7\u586b\u5199\u5408\u6cd5\u7684\u4ee3\u7406\u670d\u52a1\u5668\u5730\u5740\" };\n        var portText = chainEl.port ? chainEl.port.value.trim() : \"\";\n        if (!/^\\d{1,5}$/.test(portText)) return { error: \"\u7aef\u53e3\u5fc5\u987b\u662f 1\u201365535 \u7684\u6574\u6570\" };\n        var port = Number(portText);\n        if (!isFinite(port) || port < 1 || port > 65535) return { error: \"\u7aef\u53e3\u5fc5\u987b\u662f 1\u201365535 \u7684\u6574\u6570\" };\n        var username = chainEl.username ? chainEl.username.value.trim() : \"\";\n        var password = chainEl.password ? chainEl.password.value : \"\";\n        if ((username.length > 0) !== (password.length > 0)) return { error: \"\u7528\u6237\u540d\u4e0e\u5bc6\u7801\u5fc5\u987b\u540c\u65f6\u586b\u5199\u6216\u540c\u65f6\u7559\u7a7a\" };\n        if (username.length > 255 || password.length > 255) return { error: \"\u7528\u6237\u540d\u6216\u5bc6\u7801\u8fc7\u957f\" };\n        return {\n            error: \"\",\n            payload: { protocol: protocol, host: host, port: port, username: username, password: password }\n        };\n    }\n\n    function chainSetFormError(msg) {\n        if (!chainEl.formError) return;\n        if (msg) {\n            chainEl.formError.textContent = String(msg);\n            chainEl.formError.hidden = false;\n        } else {\n            chainEl.formError.textContent = \"\";\n            chainEl.formError.hidden = true;\n        }\n    }\n\n    function chainSetCheckResult(res) {\n        if (!chainEl.checkResult) return;\n        chainEl.checkResult.textContent = \"\";\n        if (!res) {\n            chainEl.checkResult.hidden = true;\n            setClass(chainEl.checkResult, \"chain-check-result\");\n            return;\n        }\n        chainEl.checkResult.hidden = false;\n        var cls = \"chain-check-result\";\n        var iconId = \"i-info\";\n        if (res.state === \"ok\") {\n            cls += \" is-ok\";\n            iconId = \"i-check-circle\";\n        } else if (res.state === \"fail\") {\n            cls += \" is-fail\";\n            iconId = \"i-alert-circle\";\n        } else {\n            cls += \" is-wait\";\n            iconId = \"i-refresh\";\n        }\n        setClass(chainEl.checkResult, cls);\n        chainEl.checkResult.appendChild(chainIcon(iconId));\n        var text = document.createElement(\"span\");\n        text.textContent = res.text || \"\";\n        chainEl.checkResult.appendChild(text);\n    }\n\n    function chainUpdateNameError() {\n        if (!chainEl.nameError) return;\n        var name = chainEl.name ? chainEl.name.value.trim() : \"\";\n        var err = name ? chainNameErrorText(name) : \"\";\n        if (err) {\n            chainEl.nameError.textContent = err;\n            chainEl.nameError.hidden = false;\n        } else {\n            chainEl.nameError.textContent = \"\";\n            chainEl.nameError.hidden = true;\n        }\n    }\n\n    function chainUpdateProtocolHint() {\n        if (!chainEl.protocolHint) return;\n        var protocol = chainEl.protocol ? String(chainEl.protocol.value || \"\").toLowerCase() : \"\";\n        chainEl.protocolHint.hidden = protocol !== \"https\";\n    }\n\n    /** \u9884\u89c8\u91cc\u7684 host \u5f62\u6001\uff1aIPv6 \u81ea\u52a8\u8865\u65b9\u62ec\u53f7\uff08\u4ec5\u7528\u4e8e\u9884\u89c8\uff0c\u4e0d\u56de\u5199\u8f93\u5165\u6846\uff09\u3002 */\n    function chainPreviewHost(raw) {\n        var host = String(raw || \"\").trim();\n        if (!host) return \"\";\n        if (host.charAt(0) === \"[\" && host.charAt(host.length - 1) === \"]\") host = host.slice(1, -1);\n        if (host.indexOf(\":\") >= 0) host = \"[\" + host + \"]\";\n        return host;\n    }\n\n    /** \u5b9e\u65f6\u89e3\u6790\u9884\u89c8\uff1aprotocol://host:port\uff1b\u672a\u586b\u5b8c\u6574\u7528\u5360\u4f4d\u7b26\uff0c\u8d26\u5bc6\u4e0d\u6210\u5bf9\u65f6\u8b66\u793a\u3002 */\n    function chainRenderPreview() {\n        if (!chainEl.previewCode) return;\n        var protocol = chainEl.protocol ? String(chainEl.protocol.value || \"\").toLowerCase() : \"socks5\";\n        var host = chainPreviewHost(chainEl.host ? chainEl.host.value : \"\");\n        var port = chainEl.port ? String(chainEl.port.value || \"\").trim() : \"\";\n        var complete = host.length > 0 && port.length > 0;\n        chainEl.previewCode.textContent = protocol + \"://\" + (host || \"<\u670d\u52a1\u5668>\") + \":\" + (port || \"<\u7aef\u53e3>\");\n        if (chainEl.preview) chainEl.preview.classList.toggle(\"is-empty\", !complete);\n        var hasUser = chainEl.username ? chainEl.username.value.trim().length > 0 : false;\n        var hasPass = chainEl.password ? chainEl.password.value.length > 0 : false;\n        var mismatch = hasUser !== hasPass;\n        var extra = \"\";\n        if (mismatch) extra = \"\u00b7 \u7528\u6237\u540d\u4e0e\u5bc6\u7801\u9700\u540c\u65f6\u586b\u5199\";\n        else if (hasUser && hasPass) extra = \"\u00b7 \u5df2\u586b\u5199\u8d26\u5bc6\u8ba4\u8bc1\";\n        if (chainEl.previewExtra) {\n            chainEl.previewExtra.textContent = extra;\n            chainEl.previewExtra.classList.toggle(\"is-warn\", mismatch);\n        }\n    }\n\n    /** \u540c\u6b65\u5bc6\u7801\u663e\u9690\u6309\u94ae\uff1a\u56fe\u6807\u3001aria-label \u4e0e aria-pressed \u8ddf\u968f\u5bc6\u7801\u6846\u7c7b\u578b\u3002 */\n    function chainSyncPassToggle() {\n        if (!chainEl.passToggle || !chainEl.password) return;\n        var showing = chainEl.password.type === \"text\";\n        chainEl.passToggle.setAttribute(\"aria-label\", showing ? \"\u9690\u85cf\u5bc6\u7801\" : \"\u663e\u793a\u5bc6\u7801\");\n        chainEl.passToggle.setAttribute(\"aria-pressed\", showing ? \"true\" : \"false\");\n        var use = chainEl.passToggle.querySelector(\"use\");\n        if (use) use.setAttribute(\"href\", showing ? \"#i-eye-off\" : \"#i-eye\");\n    }\n\n    /** \u7528\u6237\u540d\u4e0e\u5bc6\u7801\u662f\u5426\u53ea\u586b\u4e86\u4e00\u4e2a\uff08\u524d\u7aef\u5373\u65f6\u63d0\u793a\u4e0e\u7981\u7528\u300c\u53ef\u7528\u6027\u9a8c\u8bc1\u300d\uff09\u3002 */\n    function chainCredentialsMismatch() {\n        var username = chainEl.username ? chainEl.username.value.trim() : \"\";\n        var password = chainEl.password ? chainEl.password.value : \"\";\n        return (username.length > 0) !== (password.length > 0);\n    }\n\n    function chainUpdateCheckButton() {\n        if (chainEl.btnSubmit) {\n            var name = chainEl.name ? chainEl.name.value.trim() : \"\";\n            var nameError = chainNameErrorText(name);\n            var canSubmit = state.chain.checkPassed && !state.chain.submitting && !!name && !nameError;\n            chainEl.btnSubmit.disabled = !canSubmit;\n            chainEl.btnSubmit.textContent = state.chain.submitting ? \"\u6dfb\u52a0\u4e2d\u2026\" : \"\u6dfb\u52a0\";\n        }\n        if (chainEl.btnCheck) {\n            chainEl.btnCheck.disabled = state.chain.verifying || state.chain.submitting || chainCredentialsMismatch();\n        }\n        if (chainEl.btnCheckText) chainEl.btnCheckText.textContent = state.chain.verifying ? \"\u9a8c\u8bc1\u4e2d\u2026\" : \"\u53ef\u7528\u6027\u9a8c\u8bc1\";\n    }\n\n    /** \u4efb\u610f\u8868\u5355\u5b57\u6bb5\u53d8\u5316\uff1a\u4f5c\u5e9f\u8fdb\u884c\u4e2d\u7684\u9a8c\u8bc1\u7ed3\u679c\u5e76\u7981\u7528\u300c\u6dfb\u52a0\u300d\u3002 */\n    function onChainFormInput() {\n        state.chain.verifyToken += 1;\n        state.chain.verifying = false;\n        state.chain.checkPassed = false;\n        state.chain.checkToken = \"\";\n        chainSetCheckResult(null);\n        chainSetFormError(chainCredentialsMismatch() ? \"\u7528\u6237\u540d\u4e0e\u5bc6\u7801\u5fc5\u987b\u540c\u65f6\u586b\u5199\u6216\u540c\u65f6\u7559\u7a7a\" : \"\");\n        chainUpdateProtocolHint();\n        chainUpdateNameError();\n        chainRenderPreview();\n        chainUpdateCheckButton();\n    }\n\n    /* ---------- \u5f39\u7a97\u5f00\u5173 / \u6a21\u5f0f\u5207\u6362 ---------- */\n\n    function resetChainCustomForm() {\n        if (chainEl.name) chainEl.name.value = \"\";\n        if (chainEl.protocol) chainEl.protocol.value = \"socks5\";\n        if (chainEl.port) chainEl.port.value = \"\";\n        if (chainEl.host) chainEl.host.value = \"\";\n        if (chainEl.username) chainEl.username.value = \"\";\n        if (chainEl.password) {\n            chainEl.password.value = \"\";\n            chainEl.password.type = \"password\";\n        }\n        if (chainEl.passToggle) chainSyncPassToggle();\n        state.chain.checkPassed = false;\n        state.chain.verifying = false;\n        state.chain.submitting = false;\n        state.chain.verifyToken += 1;\n        state.chain.checkToken = \"\";\n        chainSetFormError(\"\");\n        chainSetCheckResult(null);\n        chainUpdateProtocolHint();\n        chainUpdateNameError();\n        chainRenderPreview();\n        chainUpdateCheckButton();\n    }\n\n    function setChainMode(mode) {\n        var next = mode === \"cm\" ? \"cm\" : \"custom\";\n        state.chain.mode = next;\n        if (chainEl.modeCustom && chainEl.modeCm) {\n            chainEl.modeCustom.classList.toggle(\"is-active\", next === \"custom\");\n            chainEl.modeCm.classList.toggle(\"is-active\", next === \"cm\");\n            chainEl.modeCustom.setAttribute(\"aria-selected\", next === \"custom\" ? \"true\" : \"false\");\n            chainEl.modeCm.setAttribute(\"aria-selected\", next === \"cm\" ? \"true\" : \"false\");\n        }\n        if (chainEl.paneCustom) chainEl.paneCustom.hidden = next !== \"custom\";\n        if (chainEl.paneCm) chainEl.paneCm.hidden = next !== \"cm\";\n        if (next === \"cm\" && state.chain.enabled && !state.chain.cmEntries.length && !state.chain.cmLoading) {\n            loadCmProxyList();\n        }\n    }\n\n    function openChainModal() {\n        if (!state.chain.enabled) return;\n        cacheChainEls();\n        resetChainCustomForm();\n        setChainMode(\"custom\");\n        if (chainEl.cmOnlyUsable) chainEl.cmOnlyUsable.checked = !!state.chain.cmOnlyUsable;\n        state.chain.modalOpen = true;\n        if (chainEl.modalBackdrop) {\n            chainEl.modalBackdrop.hidden = false;\n            void chainEl.modalBackdrop.offsetWidth;\n            chainEl.modalBackdrop.classList.add(\"is-open\");\n        }\n        document.body.classList.add(\"modal-open\");\n        window.setTimeout(function () {\n            if (chainEl.name && typeof chainEl.name.focus === \"function\") {\n                try { chainEl.name.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n            }\n        }, 60);\n    }\n\n    function closeChainModal() {\n        if (!state.chain.modalOpen) return;\n        state.chain.modalOpen = false;\n        // \u4e22\u5f03\u8fdb\u884c\u4e2d\u7684\u9a8c\u8bc1\uff08\u81ea\u5b9a\u4e49 / CM \u6c60\uff09\uff0c\u9632\u6b62\u5173\u95ed\u540e\u65e7\u7ed3\u679c\u56de\u5199\u754c\u9762\n        state.chain.verifyToken += 1;\n        state.chain.cmToken += 1;\n        state.chain.verifying = false;\n        state.chain.cmLoading = false;\n        state.chain.cmLoadFailed = false;\n        // \u6e05\u7a7a CM \u6c60\u4e34\u65f6\u72b6\u6001\uff1a\u4e0b\u6b21\u6253\u5f00\u5f39\u7a97\u5207\u5230 CM \u6807\u7b7e\u65f6\u91cd\u65b0\u62c9\u53d6\u5e76\u9a8c\u8bc1\uff0c\u907f\u514d\u6b8b\u7559\u300c\u9a8c\u8bc1\u4e2d\u2026\u300d\n        state.chain.cmEntries = [];\n        state.chain.cmEls = [];\n        state.chain.cmEmptyEl = null;\n        state.chain.cmAdding = {};\n        state.chain.cmRegions = [];\n        state.chain.cmRegion = \"\";\n        renderCmRegionOptions([]);\n        if (chainEl.cmList) chainEl.cmList.textContent = \"\";\n        if (chainEl.cmSummary) {\n            chainEl.cmSummary.textContent = \"\u9009\u62e9\u5730\u533a\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406 \u00b7 \" + CHAIN_MS_NOTE;\n        }\n        if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u52a0\u8f7d\u540e\u8bf7\u5148\u5728\u4e0a\u65b9\u9009\u62e9\u5730\u533a\";\n        if (chainEl.cmLoad) chainEl.cmLoad.disabled = false;\n        if (chainEl.modalBackdrop) {\n            chainEl.modalBackdrop.classList.remove(\"is-open\");\n            window.setTimeout(function () {\n                if (!state.chain.modalOpen && chainEl.modalBackdrop) chainEl.modalBackdrop.hidden = true;\n                // \u5173\u95ed\u540e\u628a\u7126\u70b9\u8fd8\u7ed9\u300c\u6dfb\u52a0\u4ee3\u7406\u300d\u6309\u94ae\uff0c\u4fbf\u4e8e\u952e\u76d8\u7528\u6237\u7ee7\u7eed\u64cd\u4f5c\n                if (!state.chain.modalOpen && chainEl.btnAdd && document.contains(chainEl.btnAdd)) {\n                    try { chainEl.btnAdd.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n                }\n            }, 180);\n        }\n        document.body.classList.remove(\"modal-open\");\n    }\n\n    /**\n     * \u81ea\u5b9a\u4e49\u4ee3\u7406\u9a8c\u8bc1\u6210\u529f\u7684\u63d0\u793a\u6587\u6848\uff1a\u53ef\u7528 \u00b7 CF \u8fb9\u7f18\u8282\u70b9 \u2192 \u4ee3\u7406 N ms \u00b7 \u843d\u5730 IP <ip>\uff08<\u56fd\u5bb6> \u00b7 <\u57ce\u5e02>\uff09\u3002\n     * \u5b57\u6bb5\u7f3a\u5931\u65f6\u9010\u7ea7\u964d\u7ea7\uff08\u53ea\u663e\u793a ip \u6216\u53ea\u663e\u793a ms\uff09\uff1b\u6beb\u79d2\u7edf\u4e00\u79f0\u300c\u63a2\u6d4b\u8017\u65f6\u300d\u3002\n     * @param {any} body /api/check \u54cd\u5e94\u4f53\n     * @returns {string}\n     */\n    function chainCheckOkText(body) {\n        var b = body || {};\n        var ms = Number(b.responseTime) || 0;\n        var geoParts = [];\n        if (b.country) geoParts.push(String(b.country));\n        if (b.city) geoParts.push(String(b.city));\n        var geo = geoParts.join(\" \u00b7 \");\n        var parts = [];\n        if (ms > 0) parts.push(\"CF \u8fb9\u7f18\u8282\u70b9 \u2192 \u4ee3\u7406 \" + ms + \" ms\");\n        if (b.ip) parts.push(\"\u843d\u5730 IP \" + String(b.ip) + (geo ? \"\uff08\" + geo + \"\uff09\" : \"\"));\n        else if (geo) parts.push(geo);\n        if (!parts.length) return \"\u53ef\u7528\uff08CF \u8fb9\u7f18\u8282\u70b9\u5230\u4ee3\u7406\u63a2\u6d4b\u6210\u529f\uff09\";\n        return \"\u53ef\u7528 \u00b7 \" + parts.join(\" \u00b7 \");\n    }\n\n    /* ---------- \u81ea\u5b9a\u4e49\u4ee3\u7406\uff1a\u9a8c\u8bc1 / \u6dfb\u52a0 ---------- */\n\n    async function onChainVerify() {\n        if (state.chain.verifying || state.chain.submitting) return;\n        var name = chainEl.name ? chainEl.name.value.trim() : \"\";\n        if (!name) {\n            chainSetFormError(\"\u8bf7\u8f93\u5165\u8282\u70b9\u540d\u79f0\");\n            state.chain.checkPassed = false;\n            state.chain.checkToken = \"\";\n            chainUpdateCheckButton();\n            return;\n        }\n        var nameError = chainNameErrorText(name);\n        if (nameError) {\n            chainSetFormError(nameError);\n            state.chain.checkPassed = false;\n            state.chain.checkToken = \"\";\n            chainUpdateCheckButton();\n            return;\n        }\n        var collected = collectCustomProxy();\n        if (collected.error) {\n            chainSetFormError(collected.error);\n            state.chain.checkPassed = false;\n            state.chain.checkToken = \"\";\n            chainUpdateCheckButton();\n            return;\n        }\n        chainSetFormError(\"\");\n        var token = state.chain.verifyToken + 1;\n        state.chain.verifyToken = token;\n        state.chain.verifying = true;\n        state.chain.checkPassed = false;\n        state.chain.checkToken = \"\";\n        chainSetCheckResult({ state: \"wait\", text: \"\u6b63\u5728\u9a8c\u8bc1\u4ee3\u7406\u53ef\u7528\u6027\u2026\" });\n        chainUpdateCheckButton();\n        var r = null;\n        var failed = \"\";\n        try {\n            r = await api(\"/api/check\", { method: \"POST\", body: collected.payload });\n        } catch (e) {\n            failed = chainErrText(e);\n        }\n        if (token !== state.chain.verifyToken) return;\n        state.chain.verifying = false;\n        if (failed) {\n            state.chain.checkToken = \"\";\n            chainSetCheckResult({ state: \"fail\", text: \"\u9a8c\u8bc1\u5931\u8d25\uff1a\" + failed });\n            chainUpdateCheckButton();\n            return;\n        }\n        if (r && r.ok && r.body && r.body.success === true) {\n            state.chain.checkPassed = true;\n            /* \u670d\u52a1\u7aef\u7b7e\u53d1\u7684\u9a8c\u8bc1\u51ed\u636e\uff1a\u5e26\u4e0a\u540e\u6dfb\u52a0\u65f6\u514d\u91cd\u590d\u9a8c\u8bc1\uff1b\u7f3a\u5931\u5219\u4e3a\u7a7a\u4e32\uff0c\u540e\u7aef\u4f1a\u56de\u9000\u4e3a\u91cd\u65b0\u9a8c\u8bc1 */\n            state.chain.checkToken = r.body.verifyToken ? String(r.body.verifyToken) : \"\";\n            chainSetCheckResult({ state: \"ok\", text: chainCheckOkText(r.body) });\n        } else {\n            state.chain.checkToken = \"\";\n            var reason = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : \"\u672a\u77e5\u9519\u8bef\");\n            chainSetCheckResult({ state: \"fail\", text: \"\u9a8c\u8bc1\u5931\u8d25\uff1a\" + reason });\n        }\n        chainUpdateCheckButton();\n    }\n\n    async function onChainSubmit() {\n        if (!state.chain.checkPassed || state.chain.submitting) return;\n        var collected = collectCustomProxy();\n        if (collected.error) {\n            chainSetFormError(collected.error);\n            state.chain.checkPassed = false;\n            chainUpdateCheckButton();\n            return;\n        }\n        var name = chainEl.name ? chainEl.name.value.trim() : \"\";\n        var nameError = chainNameErrorText(name);\n        if (!name) {\n            chainSetFormError(\"\u8bf7\u8f93\u5165\u8282\u70b9\u540d\u79f0\");\n            chainUpdateCheckButton();\n            return;\n        }\n        if (nameError) {\n            chainSetFormError(nameError);\n            chainUpdateCheckButton();\n            return;\n        }\n        chainSetFormError(\"\");\n        var payload = {\n            source: \"custom\",\n            name: name,\n            protocol: collected.payload.protocol,\n            host: collected.payload.host,\n            port: collected.payload.port,\n            username: collected.payload.username,\n            password: collected.payload.password,\n            verifyToken: state.chain.checkToken || \"\"\n        };\n        state.chain.submitting = true;\n        chainUpdateCheckButton();\n        var r = null;\n        var failed = \"\";\n        try {\n            r = await api(\"/api/chain\", { method: \"POST\", body: payload });\n        } catch (e) {\n            failed = chainErrText(e);\n        }\n        state.chain.submitting = false;\n        if (failed) {\n            chainSetFormError(\"\u6dfb\u52a0\u5931\u8d25\uff1a\" + failed);\n            toast(\"\u6dfb\u52a0\u5931\u8d25\", \"err\");\n            chainUpdateCheckButton();\n            return;\n        }\n        if (r && r.ok && r.body && r.body.ok === true) {\n            var saved = r.body.node;\n            var label = saved && saved.name ? saved.name : name;\n            toast(\"\u5df2\u6dfb\u52a0\u300c\" + label + \"\u300d\", \"ok\");\n            log(\"\u5df2\u6dfb\u52a0\u81ea\u5b9a\u4e49\u94fe\u5f0f\u8282\u70b9\u300c\" + label + \"\u300d\", \"ok\");\n            closeChainModal();\n            await loadChainList();\n            return;\n        }\n        var msg = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : \"\u672a\u77e5\u9519\u8bef\");\n        var code = r && r.body && r.body.code ? r.body.code : \"\";\n        chainSetFormError(\"\u6dfb\u52a0\u5931\u8d25\uff1a\" + msg);\n        toast(\"\u6dfb\u52a0\u5931\u8d25\uff1a\" + msg, \"err\");\n        if (code === \"CHECK_FAILED\") state.chain.checkPassed = false;\n        chainUpdateCheckButton();\n    }\n\n    /* ---------- CM \u4ee3\u7406\u6c60 ---------- */\n\n    /**\n     * \u4e0e\u539f\u59cb\u5730\u5740 + 3 \u4e2a\u955c\u50cf\u5e76\u53d1\u62c9\u53d6\u6587\u672c\uff0cPromise.any \u53d6\u5148\u6210\u529f\u8005\u5e76\u4e2d\u6b62\u5176\u4f59\u8bf7\u6c42\u3002\n     * @param {string} originalUrl \u539f\u59cb\u5730\u5740\n     * @param {string} [description] \u65e5\u5fd7\u91cc\u7684\u8d44\u6e90\u63cf\u8ff0\n     * @returns {Promise<string>}\n     */\n    async function fetchWithAutoMirror(originalUrl, description) {\n        var desc = description || \"\u8d44\u6e90\";\n        var candidates = [{ url: originalUrl, label: \"\u539f\u59cb\u94fe\u63a5\" }];\n        if (typeof originalUrl === \"string\" && originalUrl.indexOf(RAW_GITHUB_PREFIX) === 0) {\n            for (var i = 0; i < RAW_MIRROR_DOMAINS.length; i += 1) {\n                candidates.push({\n                    url: RAW_MIRROR_DOMAINS[i] + originalUrl.slice(RAW_GITHUB_PREFIX.length),\n                    label: \"\u5907\u7528\u955c\u50cf \" + (i + 1)\n                });\n            }\n        }\n        console.log(\"[\u8bf7\u6c42RAW] \u8fdb\u5ea6: \u5e76\u53d1\u62c9\u53d6 \" + desc + \"\uff0c\u5019\u9009\u6e90\u6570\u91cf=\" + candidates.length);\n        var controllers = [];\n        for (var c = 0; c < candidates.length; c += 1) controllers.push(new AbortController());\n        var hasWinner = false;\n        var requests = candidates.map(function (candidate, index) {\n            return (async function () {\n                try {\n                    console.log(\"[\u8bf7\u6c42RAW] \u8fdb\u5ea6: \u53d1\u8d77\" + candidate.label + \"\u8bf7\u6c42 URL=\" + candidate.url);\n                    var response = await fetchMirrorCandidate(candidate, controllers[index].signal);\n                    if (!response.ok) throw new Error(\"HTTP \" + response.status);\n                    var text = await response.text();\n                    return { url: candidate.url, label: candidate.label, index: index, text: text };\n                } catch (error) {\n                    if (!(hasWinner && error && error.name === \"AbortError\")) {\n                        console.warn(\"[\u8bf7\u6c42RAW] \u274c \" + candidate.label + \"\u62c9\u53d6\u5931\u8d25: \" + (error && error.message ? error.message : error));\n                    }\n                    throw error;\n                }\n            })();\n        });\n        try {\n            var winner = await Promise.any(requests);\n            hasWinner = true;\n            for (var w = 0; w < controllers.length; w += 1) {\n                if (w !== winner.index) {\n                    try { controllers[w].abort(); } catch (e) { /* \u5ffd\u7565 */ }\n                }\n            }\n            console.log(\"[\u8bf7\u6c42RAW] \u6210\u529f: \u4ece\" + winner.label + \"\u62c9\u53d6 \" + desc + \"\uff0c\u957f\u5ea6=\" + winner.text.length + \" \u5b57\u7b26\");\n            return winner.text;\n        } catch (error) {\n            var mirrorCount = Math.max(candidates.length - 1, 0);\n            throw new Error(mirrorCount > 0\n                ? desc + \"\u62c9\u53d6\u5931\u8d25\uff0c\u5df2\u5c1d\u8bd5\u539f\u59cb\u94fe\u63a5\u548c\u5168\u90e8\" + mirrorCount + \"\u4e2a\u5907\u7528\u955c\u50cf\"\n                : desc + \"\u62c9\u53d6\u5931\u8d25\uff0c\u539f\u59cb\u94fe\u63a5\u4e0d\u53ef\u7528\");\n        }\n    }\n\n    /** \u5019\u9009\u6e90\u8bf7\u6c42\u539f\u8bed\uff1araw \u591a\u955c\u50cf\u62c9\u53d6\u4e0e Pages.zip \u5f52\u6863\u955c\u50cf\u5e76\u53d1\u5171\u7528\uff08\u5e26 signal \u652f\u6301\u53d6\u6d88\u5176\u4f59\u5019\u9009\uff09\u3002 */\n    function fetchMirrorCandidate(candidate, signal) {\n        return fetch(candidate.url, { signal: signal, credentials: \"same-origin\" });\n    }\n\n    function safeDecodeText(value) {\n        try {\n            return decodeURIComponent(value);\n        } catch (e) {\n            return value;\n        }\n    }\n\n    /** \u89e3\u6790 CM \u6c60\u6761\u76ee\u7684 proxy \u5b57\u7b26\u4e32\uff08\u652f\u6301 socks5:// http:// https://\u3001user:pass@\u3001IPv6 \u65b9\u62ec\u53f7\uff09\u3002 */\n    function parseCmProxyUrl(rawProxy, fallbackProtocol) {\n        var text = typeof rawProxy === \"string\" ? rawProxy.trim() : \"\";\n        if (!text) return null;\n        var protocol = fallbackProtocol === \"http\" || fallbackProtocol === \"https\" ? fallbackProtocol : \"socks5\";\n        var rest = text;\n        var match = /^(socks5|http|https):\\/\\/(.+)$/i.exec(text);\n        if (match) {\n            protocol = match[1].toLowerCase();\n            rest = match[2];\n        }\n        var hashIndex = rest.indexOf(\"#\");\n        if (hashIndex >= 0) rest = rest.slice(0, hashIndex);\n        var atIndex = rest.lastIndexOf(\"@\");\n        var username = \"\";\n        var password = \"\";\n        var hostPart = rest;\n        if (atIndex >= 0) {\n            var auth = rest.slice(0, atIndex);\n            hostPart = rest.slice(atIndex + 1);\n            var colonIndex = auth.indexOf(\":\");\n            if (colonIndex >= 0) {\n                username = safeDecodeText(auth.slice(0, colonIndex));\n                password = safeDecodeText(auth.slice(colonIndex + 1));\n            } else {\n                username = safeDecodeText(auth);\n                password = \"\";\n            }\n        }\n        if ((username.length > 0) !== (password.length > 0)) return null;\n        hostPart = hostPart.split(\"/\")[0].trim();\n        var host = \"\";\n        var portText = \"\";\n        if (hostPart.charAt(0) === \"[\") {\n            var closeIndex = hostPart.indexOf(\"]\");\n            if (closeIndex < 0) return null;\n            host = hostPart.slice(1, closeIndex);\n            if (hostPart.charAt(closeIndex + 1) === \":\") portText = hostPart.slice(closeIndex + 2);\n        } else {\n            var lastColon = hostPart.lastIndexOf(\":\");\n            if (lastColon < 0) return null;\n            host = hostPart.slice(0, lastColon);\n            portText = hostPart.slice(lastColon + 1);\n        }\n        host = host.trim();\n        if (!chainHostLooksValid(host)) return null;\n        if (!/^\\d{1,5}$/.test(portText)) return null;\n        var port = Number(portText);\n        if (!isFinite(port) || port < 1 || port > 65535) return null;\n        return { protocol: protocol, host: host, port: port, username: username, password: password };\n    }\n\n    function parseCmProxyEntry(item, fallbackProtocol, index) {\n        if (!item || typeof item !== \"object\") return null;\n        var parsed = parseCmProxyUrl(item.proxy, fallbackProtocol);\n        if (!parsed) return null;\n        var countryCn = typeof item.country_cn === \"string\" ? item.country_cn : \"\";\n        var country = typeof item.country === \"string\" ? item.country : \"\";\n        var countryEmoji = typeof item.country_emoji === \"string\" ? item.country_emoji : \"\";\n        // \u5730\u533a\u952e\uff1a\u4f18\u5148 country_cn\uff0c\u7f3a\u5931\u56de\u9000 country\uff0c\u518d\u56de\u9000\u300c\u672a\u77e5\u5730\u533a\u300d\uff1bemoji \u4ec5\u7528\u4e8e\u5c55\u793a\n        var regionName = countryCn.trim() || country.trim() || \"\u672a\u77e5\u5730\u533a\";\n        var continent = typeof item.continent === \"string\" ? item.continent.trim().toUpperCase() : \"\";\n        var continentCn = typeof item.continent_cn === \"string\" ? item.continent_cn.trim() : \"\";\n        return {\n            index: index,\n            protocol: parsed.protocol,\n            host: parsed.host,\n            port: parsed.port,\n            username: parsed.username,\n            password: parsed.password,\n            rawProxy: String(item.proxy || \"\"),\n            countryEmoji: countryEmoji,\n            countryCn: countryCn,\n            countryEn: typeof item.country_en === \"string\" ? item.country_en : \"\",\n            country: country,\n            // \u4e0a\u6e38\u82e5\u7ed9\u51fa\u56fd\u5bb6\u7801\u5219\u8bb0\u5f55\uff0c\u7f3a\u5931\u65f6\u7531 country_emoji \u53cd\u63a8\uff08\u89c1 cmEntryFlagText\uff09\n            countryCode: typeof item.country_code === \"string\"\n                ? item.country_code\n                : (typeof item.countryCode === \"string\" ? item.countryCode : \"\"),\n            city: typeof item.city === \"string\" ? item.city : \"\",\n            regionKey: regionName,\n            regionEmoji: countryEmoji.trim(),\n            continent: cmNormalizeContinent(continent, continentCn),\n            status: { state: \"pending\" }\n        };\n    }\n\n    /** \u5927\u6d32\u7801\u5f52\u4e00\uff1a\u4e0a\u6e38 continent \u4e0d\u5728\u5df2\u77e5\u8868\u91cc\u65f6\uff0c\u6309 continent_cn \u4e2d\u6587\u540d\u53cd\u67e5\uff0c\u6700\u540e\u5f52\u5165 OTHER\u3002 */\n    function cmNormalizeContinent(code, nameCn) {\n        var key = String(code || \"\").trim().toUpperCase();\n        if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, key)) return key;\n        var cn = String(nameCn || \"\").trim();\n        if (cn) {\n            for (var c in CHAIN_CM_CONTINENTS) {\n                if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, c) && CHAIN_CM_CONTINENTS[c].name === cn) return c;\n            }\n        }\n        return \"OTHER\";\n    }\n\n    function cmContinentMeta(code) {\n        var key = String(code || \"\").trim().toUpperCase();\n        if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, key)) return CHAIN_CM_CONTINENTS[key];\n        return CHAIN_CM_CONTINENTS.OTHER;\n    }\n\n    function cmEntryCountryText(entry) {\n        return entry.countryCn || entry.countryEn || entry.country || entry.city || \"\u672a\u77e5\";\n    }\n\n    /**\n     * \u7531\u56fd\u65d7 emoji\uff08\u533a\u57df\u6307\u793a\u7b26 U+1F1E6\u2013U+1F1FF \u4e24\u4e24\u6210\u5bf9\uff09\u53cd\u63a8\u4e24\u5b57\u6bcd\u56fd\u5bb6\u7801\u3002\n     * @param {string} emoji \u4f8b\u5982 \"\ud83c\uddef\ud83c\uddf5\"\n     * @returns {string} \u4f8b\u5982 \"JP\"\uff1b\u65e0\u6cd5\u53cd\u63a8\u8fd4\u56de\u7a7a\u4e32\n     */\n    function cmFlagCodeFromEmoji(emoji) {\n        var text = typeof emoji === \"string\" ? emoji.trim() : \"\";\n        if (!text) return \"\";\n        var code = \"\";\n        var i = 0;\n        while (i < text.length) {\n            var cp = text.codePointAt(i);\n            if (cp < 0x1F1E6 || cp > 0x1F1FF) return \"\";\n            code += String.fromCharCode(cp - 0x1F1E6 + 65);\n            i += cp > 0xFFFF ? 2 : 1;\n        }\n        return code.length === 2 ? code : \"\";\n    }\n\n    /**\n     * CM \u6761\u76ee\u7684\u53cc\u5b57\u6bcd\u56fd\u5bb6\u7801\uff08\u5fbd\u6807\u6587\u6848\uff09\uff1a\u4f18\u5148\u4e0a\u6e38\u53ef\u80fd\u7ed9\u51fa\u7684 code \u5b57\u6bb5\uff0c\n     * \u5176\u6b21\u7531 country_emoji \u53cd\u63a8\uff1b\u90fd\u53d6\u4e0d\u5230\u8fd4\u56de\u7a7a\u4e32\uff08\u8c03\u7528\u65b9\u964d\u7ea7\u4e3a\u539f emoji\uff09\u3002\n     */\n    function cmEntryFlagText(entry) {\n        var explicit = String(entry.countryCode || \"\").replace(/[^A-Za-z]/g, \"\");\n        if (explicit.length >= 2) return explicit.slice(0, 2).toUpperCase();\n        return cmFlagCodeFromEmoji(entry.countryEmoji);\n    }\n\n    /** \u94fe\u5f0f\u8282\u70b9 / CM \u6761\u76ee\u7684\u53bb\u91cd\u952e\uff08\u4e0e\u540e\u7aef chainProxyKey \u4e00\u81f4\uff09\u3002 */\n    function chainProxyKeyOf(obj) {\n        return String(obj && obj.protocol ? obj.protocol : \"\").toLowerCase()\n            + \"|\" + String(obj && obj.host ? obj.host : \"\").toLowerCase()\n            + \"|\" + String(obj && obj.port ? Number(obj.port) : \"\")\n            + \"|\" + String(obj && obj.username ? obj.username : \"\");\n    }\n\n    function isCmEntryAdded(entry) {\n        var key = chainProxyKeyOf(entry);\n        for (var i = 0; i < state.chain.nodes.length; i += 1) {\n            if (chainProxyKeyOf(state.chain.nodes[i]) === key) return true;\n        }\n        return false;\n    }\n\n    function cmEntryBaseName(entry) {\n        var emoji = entry.countryEmoji || \"\ud83c\udf10\";\n        var country = entry.countryCn || entry.countryEn || entry.country || entry.city || \"\u672a\u77e5\";\n        return emoji + \" \" + country + \"-\" + String(entry.protocol || \"\").toUpperCase();\n    }\n\n    /** \u5f53\u524d\u5730\u533a\u4e0b\u7684\u5168\u90e8\u6761\u76ee\uff08\u6309\u539f\u5217\u8868\u987a\u5e8f\uff09\u3002 */\n    function cmRegionEntries(regionKey) {\n        var out = [];\n        var entries = state.chain.cmEntries || [];\n        for (var i = 0; i < entries.length; i += 1) {\n            var entry = entries[i];\n            if (entry && entry.regionKey === regionKey) out.push(entry);\n        }\n        return out;\n    }\n\n    /** \u6309\u5730\u533a\u805a\u5408 CM \u6761\u76ee\uff1a\u8fd4\u56de\u6309\u6570\u91cf\u964d\u5e8f\u3001\u540c\u6570\u91cf\u6309\u540d\u79f0\u5347\u5e8f\uff08\u7801\u70b9\u7a33\u5b9a\uff09\u6392\u5217\u7684\u5730\u533a\u5217\u8868\u3002 */\n    function buildCmRegions(entries) {\n        var map = {};\n        var list = [];\n        for (var i = 0; i < entries.length; i += 1) {\n            var entry = entries[i];\n            if (!entry) continue;\n            var key = entry.regionKey || \"\u672a\u77e5\u5730\u533a\";\n            if (!Object.prototype.hasOwnProperty.call(map, key)) {\n                map[key] = { key: key, label: key, emoji: entry.regionEmoji || \"\", count: 0, continent: entry.continent || \"OTHER\" };\n                list.push(map[key]);\n            }\n            map[key].count += 1;\n            if (!map[key].emoji && entry.regionEmoji) map[key].emoji = entry.regionEmoji;\n        }\n        list.sort(function (a, b) {\n            if (b.count !== a.count) return b.count - a.count;\n            if (a.key < b.key) return -1;\n            if (a.key > b.key) return 1;\n            return 0;\n        });\n        return list;\n    }\n\n    /** \u5730\u533a\u4e0b\u62c9\u9009\u9879\u6587\u6848\uff1a<\u56fd\u65d7> <\u5730\u533a\u540d>\uff08N \u4e2a\uff09\u3002 */\n    function cmRegionLabel(region) {\n        var prefix = region.emoji ? region.emoji + \" \" : \"\";\n        return prefix + region.label + \"\uff08\" + region.count + \" \u4e2a\uff09\";\n    }\n\n    /** \u91cd\u5efa\u5730\u533a\u4e0b\u62c9\u9009\u9879\uff1a\u9996\u9879\u56fa\u5b9a\u4e3a\u63d0\u9192\u9009\u62e9\u7684\u5360\u4f4d\u9879\uff0c\u5176\u4f59\u9009\u9879\u6309\u5927\u6d32 optgroup \u5206\u7ec4\u3002 */\n    function renderCmRegionOptions(regions, placeholderText) {\n        if (!chainEl.cmRegion) return;\n        chainEl.cmRegion.textContent = \"\";\n        var placeholder = document.createElement(\"option\");\n        placeholder.value = \"\";\n        placeholder.textContent = placeholderText || ((regions && regions.length) ? \"\u8bf7\u9009\u62e9\u5730\u533a\" : \"\u6682\u65e0\u5730\u533a\");\n        chainEl.cmRegion.appendChild(placeholder);\n        if (!regions || !regions.length) {\n            chainEl.cmRegion.value = \"\";\n            chainEl.cmRegion.disabled = true;\n            return;\n        }\n        // \u6309\u5927\u6d32\u5f52\u7ec4\uff1a\u7ec4\u987a\u5e8f\u56fa\u5b9a\uff08\u4e9a\u6d32 \u2192 \u6b27\u6d32 \u2192 \u5317\u7f8e\u6d32 \u2192 \u2026\uff09\uff0c\u7ec4\u5185\u4fdd\u6301\u5730\u533a\u539f\u6709\u6392\u5e8f\uff08\u6570\u91cf\u964d\u5e8f\uff09\n        var groupMap = {};\n        var groupCodes = [];\n        for (var i = 0; i < regions.length; i += 1) {\n            var code = cmNormalizeContinent(regions[i].continent, \"\");\n            if (!groupMap[code]) {\n                groupMap[code] = [];\n                groupCodes.push(code);\n            }\n            groupMap[code].push(regions[i]);\n        }\n        groupCodes.sort(function (a, b) { return cmContinentMeta(a).order - cmContinentMeta(b).order; });\n        for (var g = 0; g < groupCodes.length; g += 1) {\n            var meta = cmContinentMeta(groupCodes[g]);\n            var group = document.createElement(\"optgroup\");\n            group.label = meta.emoji + \" \" + meta.name;\n            var groupRegions = groupMap[groupCodes[g]];\n            for (var j = 0; j < groupRegions.length; j += 1) {\n                var option = document.createElement(\"option\");\n                option.value = groupRegions[j].key;\n                option.textContent = cmRegionLabel(groupRegions[j]);\n                group.appendChild(option);\n            }\n            chainEl.cmRegion.appendChild(group);\n        }\n        chainEl.cmRegion.disabled = false;\n        chainEl.cmRegion.value = \"\";\n        chainSyncCmRegionUi();\n    }\n\n    /** \u63a2\u6d4b\u8017\u65f6\u8bf4\u660e\uff08CM \u9762\u677f\u4e0e\u94fe\u5f0f\u9762\u677f\u5171\u7528\u53e3\u5f84\uff1a\u53ea\u8868\u793a\u53ef\u7528\u6027\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\uff09\u3002 */\n    var CHAIN_MS_NOTE = \"\u6beb\u79d2\u6570\u4ec5\u8868\u793a\u53ef\u7528\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\u3002\";\n\n    /** \u9876\u90e8\u6c47\u603b\uff1a\u5171 N \u4e2a\u4ee3\u7406 \u00b7 M \u4e2a\u5730\u533a\uff1b\u5e76\u5e38\u9a7b\u63a2\u6d4b\u8017\u65f6\u8bf4\u660e\u3002 */\n    function updateCmSummary(total, regionCount, failedProtocols) {\n        if (!chainEl.cmSummary) return;\n        if (!total) {\n            chainEl.cmSummary.textContent = \"\u5171 0 \u4e2a\u4ee3\u7406 \u00b7 0 \u4e2a\u5730\u533a \u00b7 \" + CHAIN_MS_NOTE;\n            return;\n        }\n        var text = \"\u5171 \" + total + \" \u4e2a\u4ee3\u7406 \u00b7 \" + regionCount + \" \u4e2a\u5730\u533a \u00b7 \u9009\u62e9\u5730\u533a\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\";\n        if (failedProtocols && failedProtocols.length) {\n            text += \"\uff08\" + failedProtocols.join(\" / \") + \" \u5217\u8868\u52a0\u8f7d\u5931\u8d25\uff09\";\n        }\n        chainEl.cmSummary.textContent = text + \" \u00b7 \" + CHAIN_MS_NOTE;\n    }\n\n    function updateCmStatus(done, total, okCount) {\n        if (!chainEl.cmStatus) return;\n        var ok = typeof okCount === \"number\" ? okCount : 0;\n        chainEl.cmStatus.textContent = \"\u5df2\u9a8c\u8bc1 \" + done + \" / \" + total + \" \u00b7 \u53ef\u7528 \" + ok;\n    }\n\n    /**\n     * \u6309\u300c\u662f\u5426\u5df2\u9009\u5730\u533a\u300d\u5207\u6362 CM \u9762\u677f\u663e\u9690\uff1a\u672a\u9009\u5730\u533a\u65f6\u53ea\u663e\u793a\u5f15\u5bfc\u7a7a\u6001\uff0c\n     * \u9009\u4e2d\u5730\u533a\u540e\u663e\u793a\u8ba1\u6570\u4e0e\u5217\u8868\uff1b\u52a0\u8f7d\u4e2d\u8ba9\u5217\u8868\u4e0e\u72b6\u6001\u53ef\u89c1\uff0c\u4fbf\u4e8e\u770b\u5230\u52a0\u8f7d\u63d0\u793a\uff1b\n     * \u4e09\u6e90\u5168\u5931\u8d25\u65f6\u9690\u85cf\u5f15\u5bfc\u7a7a\u6001\u3001\u6539\u4e3a\u663e\u793a\u5931\u8d25\u72b6\u6001\u6587\u6848\uff08\u6b64\u65f6\u4e0b\u62c9\u662f\u7981\u7528\u7684\u300c\u52a0\u8f7d\u5931\u8d25\u300d\uff09\u3002\n     */\n    function chainSyncCmRegionUi() {\n        var hasRegion = !!state.chain.cmRegion;\n        var loading = !!state.chain.cmLoading;\n        var loadFailed = !!state.chain.cmLoadFailed;\n        if (chainEl.cmRegion) chainEl.cmRegion.classList.toggle(\"is-placeholder\", !hasRegion);\n        if (chainEl.cmEmpty) chainEl.cmEmpty.hidden = hasRegion || loading || loadFailed;\n        if (chainEl.cmList) chainEl.cmList.hidden = !hasRegion && !loading;\n        if (chainEl.cmStatus) chainEl.cmStatus.hidden = !hasRegion && !loading && !loadFailed;\n    }\n\n    function updateCmButton(entry, refs) {\n        if (!refs || !refs.btn) return;\n        var btn = refs.btn;\n        var status = entry.status || { state: \"pending\" };\n        var key = chainProxyKeyOf(entry);\n        var label = \"\u6dfb\u52a0\";\n        var iconId = \"\";\n        var hidden = false;\n        var disabled = true;\n        var added = false;\n        var primary = false;\n        if (status.state === \"pending\" || status.state === \"testing\") {\n            label = status.state === \"testing\" ? \"\u9a8c\u8bc1\u4e2d\u2026\" : \"\u7b49\u5f85\u9a8c\u8bc1\";\n        } else if (status.state !== \"ok\") {\n            hidden = true;\n            label = \"\u4e0d\u53ef\u7528\";\n        } else if (isCmEntryAdded(entry)) {\n            added = true;\n            label = \"\u5df2\u6dfb\u52a0\";\n            iconId = \"i-check\";\n        } else if (state.chain.cmAdding[key]) {\n            label = \"\u6dfb\u52a0\u4e2d\u2026\";\n        } else {\n            label = \"\u6dfb\u52a0\";\n            disabled = false;\n            primary = true;\n        }\n        btn.hidden = hidden;\n        btn.disabled = disabled;\n        if (btn.classList) {\n            btn.classList.toggle(\"is-added\", added);\n            btn.classList.toggle(\"btn-primary\", primary && !added);\n        }\n        btn.textContent = \"\";\n        if (iconId) btn.appendChild(chainIcon(iconId));\n        var text = document.createElement(\"span\");\n        text.textContent = label;\n        btn.appendChild(text);\n    }\n\n    function updateCmItem(entry, skipHint) {\n        if (!entry || typeof entry.index !== \"number\") return;\n        var refs = state.chain.cmEls[entry.index];\n        if (!refs) return;\n        var status = entry.status || { state: \"pending\" };\n        var itemClass = \"cm-item\";\n        var statusCls = \"chip cm-state is-muted\";\n        var statusText = \"\u5f85\u9a8c\u8bc1\";\n        var title = \"\u5c1a\u672a\u9a8c\u8bc1\";\n        var spin = false;\n        if (status.state === \"testing\") {\n            itemClass += \" is-testing\";\n            statusCls = \"chip cm-state is-warn\";\n            statusText = \"\u6d4b\u8bd5\u4e2d\u2026\";\n            title = \"\u6b63\u5728\u9a8c\u8bc1\u4ee3\u7406\u53ef\u7528\u6027\";\n            spin = true;\n        } else if (status.state === \"ok\") {\n            var ms = Number(status.ms) || 0;\n            itemClass += \" is-ok\";\n            if (isCmEntryAdded(entry)) itemClass += \" is-added\";\n            statusCls = \"chip cm-state is-ok\";\n            statusText = \"\u53ef\u7528 \u00b7 \" + ms + \" ms\";\n            /* \u6beb\u79d2\u8bed\u4e49\uff1aCF \u8fb9\u7f18\u8282\u70b9\u5230\u4ee3\u7406\u7684\u63a2\u6d4b\u8017\u65f6\uff0c\u53ea\u8868\u793a\u53ef\u7528\u6027 */\n            title = \"CF \u8fb9\u7f18\u8282\u70b9\u5230\u8be5\u4ee3\u7406\u7684\u63a2\u6d4b\u8017\u65f6 \" + ms + \" ms\uff0c\u4ec5\u8868\u793a\u53ef\u7528\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\";\n        } else if (status.state === \"fail\") {\n            itemClass += \" is-dim\";\n            statusCls = \"chip cm-state is-danger\";\n            statusText = \"\u4e0d\u53ef\u7528\";\n            title = status.error ? String(status.error) : \"\u4ee3\u7406\u9a8c\u8bc1\u5931\u8d25\";\n        }\n        setClass(refs.root, itemClass);\n        if (refs.status) {\n            setClass(refs.status, statusCls);\n            refs.status.setAttribute(\"title\", title);\n            refs.status.setAttribute(\"aria-label\", title);\n            /* \u72b6\u6001\u56fe\u6807\u53ef\u80fd\u662f\u5706\u70b9\u6216 spinner\uff1a\u6574\u7ec4\u91cd\u5efa\u4fdd\u8bc1\u5207\u6362\u5e72\u51c0 */\n            refs.status.textContent = \"\";\n            var lead = document.createElement(\"span\");\n            lead.className = spin ? \"chip-spin\" : \"chip-dot\";\n            lead.setAttribute(\"aria-hidden\", \"true\");\n            refs.status.appendChild(lead);\n            refs.status.appendChild(refs.statusText);\n        }\n        if (refs.statusText) refs.statusText.textContent = statusText;\n        chainFillIpLine(refs.ipRow, status);\n        updateCmButton(entry, refs);\n        // \u300c\u4ec5\u663e\u793a\u53ef\u7528\u300d\u53ea\u7528 hidden \u9690\u85cf\uff08\u4fdd\u7559\u6761\u76ee DOM\uff09\uff0c\u9a8c\u8bc1\u4e2d\u6d4b\u51fa\u53ef\u7528\u5373\u53ef\u7acb\u5373\u663e\u793a\n        refs.root.hidden = !!state.chain.cmOnlyUsable && status.state !== \"ok\";\n        if (!skipHint) syncCmListEmptyHint();\n    }\n\n    /** \u7ef4\u62a4\u300c\u5f53\u524d\u5730\u533a\u5217\u8868\u6ca1\u6709\u53ef\u89c1\u9879\u300d\u65f6\u7684\u63d0\u793a\uff0c\u4e0d\u91cd\u5efa\u6761\u76ee DOM\u3002 */\n    function syncCmListEmptyHint() {\n        if (!chainEl.cmList || !state.chain.cmRegion) return;\n        var els = state.chain.cmEls || {};\n        var keys = Object.keys(els);\n        var visible = 0;\n        for (var i = 0; i < keys.length; i += 1) {\n            var refs = els[keys[i]];\n            if (refs && refs.root && !refs.root.hidden) {\n                visible += 1;\n                break;\n            }\n        }\n        var hint = state.chain.cmEmptyEl;\n        if (hint && hint.parentNode !== chainEl.cmList) hint = null;\n        if (visible > 0) {\n            if (hint && hint.parentNode) hint.parentNode.removeChild(hint);\n            state.chain.cmEmptyEl = null;\n            return;\n        }\n        if (!hint) {\n            hint = document.createElement(\"p\");\n            hint.className = \"cm-list-hint\";\n            state.chain.cmEmptyEl = hint;\n            chainEl.cmList.appendChild(hint);\n        }\n        var pending = 0;\n        var entries = cmRegionEntries(state.chain.cmRegion);\n        for (var j = 0; j < entries.length; j += 1) {\n            var st = entries[j].status || { state: \"pending\" };\n            if (st.state === \"pending\" || st.state === \"testing\") {\n                pending += 1;\n                break;\n            }\n        }\n        if (state.chain.cmOnlyUsable) {\n            hint.textContent = pending ? \"\u6b63\u5728\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\uff0c\u6682\u65e0\u53ef\u7528\u4ee3\u7406\u2026\" : \"\u8be5\u5730\u533a\u8fd8\u6ca1\u6709\u9a8c\u8bc1\u4e3a\u53ef\u7528\u7684\u4ee3\u7406\";\n        } else {\n            hint.textContent = \"\u8be5\u5730\u533a\u6682\u65e0\u53ef\u5c55\u793a\u7684\u4ee3\u7406\";\n        }\n    }\n\n    /** \u52a0\u8f7d\u9aa8\u67b6\u5c4f\uff1a3 \u6761\u5360\u4f4d\uff08aria-hidden\uff0c\u7eaf\u88c5\u9970\uff09\u3002 */\n    function cmSkeletonNodes() {\n        var out = [];\n        for (var i = 0; i < 3; i += 1) {\n            var row = document.createElement(\"div\");\n            row.className = \"cm-skel\";\n            row.setAttribute(\"aria-hidden\", \"true\");\n            var flag = document.createElement(\"span\");\n            flag.className = \"sk-flag\";\n            row.appendChild(flag);\n            var main = document.createElement(\"div\");\n            main.className = \"sk-main\";\n            var l1 = document.createElement(\"span\");\n            l1.className = \"sk-line w60\";\n            main.appendChild(l1);\n            var l2 = document.createElement(\"span\");\n            l2.className = \"sk-line w40\";\n            main.appendChild(l2);\n            row.appendChild(main);\n            var btn = document.createElement(\"span\");\n            btn.className = \"sk-btn\";\n            row.appendChild(btn);\n            out.push(row);\n        }\n        return out;\n    }\n\n    function renderCmList() {\n        if (!chainEl.cmList) return;\n        chainEl.cmList.textContent = \"\";\n        state.chain.cmEls = [];\n        state.chain.cmEmptyEl = null;\n        chainSyncCmRegionUi();\n        if (state.chain.cmLoading) {\n            var skeletons = cmSkeletonNodes();\n            for (var s = 0; s < skeletons.length; s += 1) chainEl.cmList.appendChild(skeletons[s]);\n            return;\n        }\n        var allEntries = state.chain.cmEntries || [];\n        if (!allEntries.length) {\n            var empty = document.createElement(\"p\");\n            empty.className = \"cm-list-hint\";\n            empty.textContent = \"\u6682\u65e0\u53ef\u5c55\u793a\u7684\u4ee3\u7406\uff0c\u70b9\u51fb\u300c\u91cd\u65b0\u52a0\u8f7d\u300d\u91cd\u8bd5\";\n            chainEl.cmList.appendChild(empty);\n            return;\n        }\n        // \u53ea\u6e32\u67d3\u5f53\u524d\u9009\u4e2d\u5730\u533a\u7684\u4ee3\u7406\uff08\u907f\u514d\u4e0a\u5343\u884c DOM\uff09\uff1b\u672a\u9009\u5730\u533a\u65f6\u53ea\u663e\u793a\u63d0\u793a\n        var regionKey = state.chain.cmRegion;\n        if (!regionKey) {\n            var pick = document.createElement(\"p\");\n            pick.className = \"cm-list-hint\";\n            pick.textContent = \"\u8bf7\u5148\u5728\u4e0a\u65b9\u9009\u62e9\u5730\u533a\uff0c\u9009\u62e9\u540e\u4f1a\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\";\n            chainEl.cmList.appendChild(pick);\n            return;\n        }\n        var entries = [];\n        for (var r = 0; r < allEntries.length; r += 1) {\n            if (allEntries[r].regionKey === regionKey) entries.push(allEntries[r]);\n        }\n        if (!entries.length) {\n            var noRegion = document.createElement(\"p\");\n            noRegion.className = \"cm-list-hint\";\n            noRegion.textContent = \"\u8be5\u5730\u533a\u6682\u65e0\u53ef\u5c55\u793a\u7684\u4ee3\u7406\";\n            chainEl.cmList.appendChild(noRegion);\n            return;\n        }\n        for (var i = 0; i < entries.length; i += 1) {\n            var entry = entries[i];\n            var item = document.createElement(\"div\");\n            item.className = \"cm-item\";\n\n            var flag = document.createElement(\"span\");\n            var flagText = cmEntryFlagText(entry);\n            // \u53d6\u4e0d\u5230\u4e24\u5b57\u6bcd\u56fd\u5bb6\u7801\u65f6\u964d\u7ea7\uff1a\u4fdd\u7559\u539f emoji\uff0c\u4ec5\u6362\u5bb9\u5668\u5b57\u4f53\u6837\u5f0f\n            if (flagText) {\n                flag.className = \"cm-flag\";\n                flag.textContent = flagText;\n            } else {\n                flag.className = \"cm-flag is-emoji\";\n                flag.textContent = entry.countryEmoji || \"\ud83c\udf10\";\n            }\n            flag.setAttribute(\"aria-hidden\", \"true\");\n            item.appendChild(flag);\n\n            var main = document.createElement(\"div\");\n            main.className = \"cm-main\";\n\n            var title = document.createElement(\"div\");\n            title.className = \"cm-title\";\n            var country = document.createElement(\"span\");\n            country.className = \"cm-country\";\n            country.textContent = cmEntryCountryText(entry);\n            title.appendChild(country);\n            var protoChip = document.createElement(\"span\");\n            protoChip.className = \"cm-proto\";\n            protoChip.textContent = String(entry.protocol || \"\").toUpperCase();\n            title.appendChild(protoChip);\n            var st = document.createElement(\"span\");\n            st.className = \"chip cm-state is-muted\";\n            var stDot = document.createElement(\"span\");\n            stDot.className = \"chip-dot\";\n            stDot.setAttribute(\"aria-hidden\", \"true\");\n            st.appendChild(stDot);\n            var stText = document.createElement(\"span\");\n            stText.className = \"cm-state-text\";\n            st.appendChild(stText);\n            title.appendChild(st);\n            main.appendChild(title);\n\n            /* \u7b2c\u4e8c\u884c\uff1a\u843d\u5730 IP \u80f6\u56ca\uff08\u4e0d\u518d\u5c55\u793a\u4ee3\u7406\u5730\u5740\uff09 */\n            var ipRow = document.createElement(\"div\");\n            ipRow.className = \"cm-ip-row\";\n            main.appendChild(ipRow);\n            item.appendChild(main);\n\n            var btn = document.createElement(\"button\");\n            btn.type = \"button\";\n            btn.className = \"btn cm-add\";\n            btn.textContent = \"\u6dfb\u52a0\";\n            (function (boundEntry, boundBtn) {\n                boundBtn.addEventListener(\"click\", runSafely(function () { return addCmEntry(boundEntry); }));\n            })(entry, btn);\n            item.appendChild(btn);\n\n            state.chain.cmEls[entry.index] = {\n                root: item,\n                status: st,\n                statusText: stText,\n                ipRow: ipRow,\n                btn: btn\n            };\n            chainEl.cmList.appendChild(item);\n            updateCmItem(entry, true);\n        }\n        syncCmListEmptyHint();\n    }\n\n    /** \u52a0\u8f7d CM \u4ee3\u7406\u6c60\uff08\u81ea\u52a8\u6c47\u603b socks5 / http / https \u4e09\u4e2a\u5217\u8868\uff09\uff0c\u4e0d\u81ea\u52a8\u9009\u5730\u533a\uff0c\u7b49\u7528\u6237\u9009\u62e9\u3002 */\n    async function loadCmProxyList() {\n        if (!state.chain.enabled) return;\n        var token = state.chain.cmToken + 1;\n        state.chain.cmToken = token;\n        state.chain.cmLoading = true;\n        state.chain.cmLoadFailed = false;\n        state.chain.cmEntries = [];\n        state.chain.cmEls = [];\n        state.chain.cmEmptyEl = null;\n        state.chain.cmAdding = {};\n        state.chain.cmRegions = [];\n        state.chain.cmRegion = \"\";\n        renderCmRegionOptions([], \"\u52a0\u8f7d\u4e2d\u2026\");\n        if (chainEl.cmList) chainEl.cmList.textContent = \"\";\n        renderCmList();\n        if (chainEl.cmSummary) {\n            chainEl.cmSummary.textContent = \"\u6b63\u5728\u6c47\u603b\u4ee3\u7406\u5217\u8868\uff1b\u9009\u62e9\u5730\u533a\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406 \u00b7 \" + CHAIN_MS_NOTE;\n        }\n        if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u6b63\u5728\u52a0\u8f7d CM \u4ee3\u7406\u6c60\uff08SOCKS5 / HTTP / HTTPS\uff09\u2026\";\n        if (chainEl.cmLoad) chainEl.cmLoad.disabled = true;\n        var results = await Promise.all(CHAIN_CM_PROTOCOLS.map(function (protocol) {\n            return fetchWithAutoMirror(CHAIN_CM_LISTS[protocol], \"CM \" + protocol.toUpperCase() + \" \u5217\u8868\").then(function (text) {\n                return { protocol: protocol, text: text, error: \"\" };\n            }, function (err) {\n                return { protocol: protocol, text: null, error: chainErrText(err) };\n            });\n        }));\n        if (token !== state.chain.cmToken) return;\n        var entries = [];\n        var seen = {};\n        var failed = [];\n        for (var r = 0; r < results.length; r += 1) {\n            var result = results[r];\n            var list = null;\n            if (!result.error) {\n                try {\n                    list = JSON.parse(result.text);\n                } catch (e) {\n                    list = null;\n                }\n            }\n            if (!Array.isArray(list)) {\n                failed.push(result.protocol.toUpperCase());\n                continue;\n            }\n            for (var i = 0; i < list.length; i += 1) {\n                var parsed = parseCmProxyEntry(list[i], result.protocol, entries.length);\n                if (!parsed) continue;\n                var key = chainProxyKeyOf(parsed);\n                if (seen[key]) continue;\n                seen[key] = true;\n                entries.push(parsed);\n            }\n        }\n        state.chain.cmLoading = false;\n        if (chainEl.cmLoad) chainEl.cmLoad.disabled = false;\n        if (failed.length === CHAIN_CM_PROTOCOLS.length) {\n            // \u4e09\u4e2a\u534f\u8bae\u5217\u8868\u5168\u90e8\u5931\u8d25 / \u683c\u5f0f\u975e\u6cd5\uff1a\u7f6e\u5931\u8d25\u6807\u8bb0\u540e\u518d\u6e32\u67d3\uff0c\u907f\u514d\u5f15\u5bfc\u7a7a\u6001\u4e0e\u7981\u7528\u7684\u4e0b\u62c9\u77db\u76fe\n            state.chain.cmLoadFailed = true;\n            renderCmRegionOptions([], \"\u52a0\u8f7d\u5931\u8d25\");\n            state.chain.cmRegions = [];\n            renderCmList();\n            if (chainEl.cmSummary) chainEl.cmSummary.textContent = \"\u52a0\u8f7d\u5931\u8d25\uff0c\u6682\u65e0\u4ee3\u7406\u6570\u636e \u00b7 \" + CHAIN_MS_NOTE;\n            if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u52a0\u8f7d\u5931\u8d25\uff1aSOCKS5 / HTTP / HTTPS \u5217\u8868\u5747\u4e0d\u53ef\u7528\";\n            toast(\"CM \u4ee3\u7406\u6c60\u52a0\u8f7d\u5931\u8d25\", \"err\");\n            log(\"CM \u4ee3\u7406\u6c60\u52a0\u8f7d\u5931\u8d25\uff1a\u4e09\u4e2a\u534f\u8bae\u5217\u8868\u5747\u4e0d\u53ef\u7528\", \"err\");\n            return;\n        }\n        state.chain.cmEntries = entries;\n        var regions = buildCmRegions(entries);\n        state.chain.cmRegions = regions;\n        renderCmRegionOptions(regions, regions.length ? \"\u8bf7\u9009\u62e9\u5730\u533a\" : \"\u6682\u65e0\u5730\u533a\");\n        updateCmSummary(entries.length, regions.length, failed);\n        if (!entries.length) {\n            // \u4e09\u4e2a\u5217\u8868\u90fd\u62c9\u5230\u4e86\u4f46\u6ca1\u6709\u4efb\u4f55\u53ef\u89e3\u6790\u6761\u76ee\uff1a\u540c\u6837\u65e0\u5730\u533a\u53ef\u9009\uff0c\u6309\u5931\u8d25\u6001\u663e\u793a\u72b6\u6001\u6587\u6848\n            state.chain.cmLoadFailed = true;\n            state.chain.cmRegion = \"\";\n            if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u5217\u8868\u4e3a\u7a7a\u6216\u6ca1\u6709\u53ef\u89e3\u6790\u7684\u4ee3\u7406\";\n            renderCmList();\n            return;\n        }\n        if (chainEl.cmRegion) chainEl.cmRegion.value = \"\";\n        if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u8bf7\u5728\u4e0a\u65b9\u9009\u62e9\u5730\u533a\uff0c\u9009\u62e9\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\";\n        if (failed.length) log(\"CM \u4ee3\u7406\u6c60\u90e8\u5206\u5217\u8868\u52a0\u8f7d\u5931\u8d25\uff1a\" + failed.join(\"\u3001\"), \"err\");\n        renderCmList();\n    }\n\n    /**\n     * \u5207\u6362\u5730\u533a\u5e76\u9a8c\u8bc1\u8be5\u5730\u533a\uff1atoken \u5df2\u7531\u8c03\u7528\u65b9\u66f4\u65b0\uff1b\u65e7\u5730\u533a\u7684\u5728\u9014\u9a8c\u8bc1\u7ed3\u679c\u4f1a\u88ab\u4e22\u5f03\uff0c\n     * \u6b8b\u7559\u7684\u300c\u9a8c\u8bc1\u4e2d\u300d\u72b6\u6001\u590d\u4f4d\u4e3a\u5f85\u9a8c\u8bc1\u3002\n     * @param {number} token \u5f53\u524d\u9a8c\u8bc1\u4ee4\u724c\n     * @param {string} regionKey \u5730\u533a\u952e\n     */\n    async function verifyCmRegion(token, regionKey) {\n        if (token !== state.chain.cmToken) return;\n        var entries = state.chain.cmEntries || [];\n        for (var i = 0; i < entries.length; i += 1) {\n            var item = entries[i];\n            if (item && item.status && item.status.state === \"testing\") item.status = { state: \"pending\" };\n            if (item) item.verifyToken = \"\";\n        }\n        state.chain.cmRegion = regionKey;\n        if (chainEl.cmRegion) chainEl.cmRegion.value = regionKey;\n        var regionEntries = cmRegionEntries(regionKey);\n        for (var j = 0; j < regionEntries.length; j += 1) {\n            regionEntries[j].status = { state: \"pending\" };\n            regionEntries[j].verifyToken = \"\";\n        }\n        renderCmList();\n        updateCmStatus(0, regionEntries.length, 0);\n        await verifyCmEntries(token, regionEntries);\n    }\n\n    async function verifyCmEntries(token, entries) {\n        var list = Array.isArray(entries) ? entries : [];\n        var total = list.length;\n        if (!total) {\n            updateCmStatus(0, 0, 0);\n            renderCmList();\n            return;\n        }\n        var index = 0;\n        var done = 0;\n        var okCount = 0;\n        var workers = [];\n        async function worker() {\n            while (index < list.length) {\n                if (token !== state.chain.cmToken) return;\n                var current = list[index];\n                index += 1;\n                current.status = { state: \"testing\" };\n                current.verifyToken = \"\";\n                updateCmItem(current);\n                var result = { state: \"fail\", ms: 0, error: \"\" };\n                try {\n                    var r = await api(\"/api/check\", {\n                        method: \"POST\",\n                        body: {\n                            protocol: current.protocol,\n                            host: current.host,\n                            port: current.port,\n                            username: current.username,\n                            password: current.password\n                        }\n                    });\n                    if (r.ok && r.body && r.body.success === true) {\n                        result = {\n                            state: \"ok\",\n                            ms: Number(r.body.responseTime) || 0,\n                            error: \"\",\n                            ip: r.body.ip || \"\",\n                            country: r.body.country || \"\",\n                            countryCode: r.body.countryCode || \"\",\n                            city: r.body.city || \"\"\n                        };\n                        /* \u670d\u52a1\u7aef\u7b7e\u53d1\u7684\u9a8c\u8bc1\u51ed\u636e\uff1a\u6dfb\u52a0\u65f6\u5e26\u4e0a\u53ef\u514d\u91cd\u590d\u9a8c\u8bc1\uff1b\u7f3a\u5931\u5219\u540e\u7aef\u91cd\u65b0\u9a8c\u8bc1 */\n                        current.verifyToken = r.body.verifyToken ? String(r.body.verifyToken) : \"\";\n                    } else {\n                        current.verifyToken = \"\";\n                        result = { state: \"fail\", ms: 0, error: r.body && r.body.error ? r.body.error : errOf(r) };\n                    }\n                } catch (e) {\n                    current.verifyToken = \"\";\n                    result = { state: \"fail\", ms: 0, error: chainErrText(e) };\n                }\n                if (token !== state.chain.cmToken) return;\n                current.status = result;\n                done += 1;\n                if (result.state === \"ok\") okCount += 1;\n                updateCmItem(current);\n                updateCmStatus(done, total, okCount);\n            }\n        }\n        var workerCount = Math.min(CHAIN_CM_CHECK_WORKERS, total);\n        for (var w = 0; w < workerCount; w += 1) workers.push(worker());\n        await Promise.all(workers);\n        if (token !== state.chain.cmToken) return;\n        updateCmStatus(total, total, okCount);\n        renderCmList();\n        log(\"CM \u4ee3\u7406\u6c60\u9a8c\u8bc1\u5b8c\u6210\uff1a\" + (state.chain.cmRegion || \"\u672a\u77e5\u5730\u533a\")\n            + \" \u53ef\u7528 \" + okCount + \"/\" + total, okCount > 0 ? \"ok\" : \"info\");\n    }\n\n    async function addCmEntry(entry) {\n        if (!state.chain.enabled || !entry) return;\n        var status = entry.status || { state: \"pending\" };\n        if (status.state !== \"ok\") return;\n        if (isCmEntryAdded(entry)) return;\n        var key = chainProxyKeyOf(entry);\n        if (state.chain.cmAdding[key]) return;\n        state.chain.cmAdding[key] = true;\n        updateCmItem(entry);\n        var baseName = cmEntryBaseName(entry);\n        var body = {\n            source: \"cm\",\n            baseName: baseName,\n            protocol: entry.protocol,\n            host: entry.host,\n            port: entry.port,\n            username: entry.username,\n            password: entry.password,\n            verifyToken: entry.verifyToken || \"\"\n        };\n        var r = null;\n        var failed = \"\";\n        try {\n            r = await api(\"/api/chain\", { method: \"POST\", body: body });\n        } catch (e) {\n            failed = chainErrText(e);\n        }\n        delete state.chain.cmAdding[key];\n        if (failed) {\n            toast(\"\u6dfb\u52a0\u5931\u8d25\uff1a\" + failed, \"err\");\n            log(\"CM \u4ee3\u7406\u6dfb\u52a0\u5931\u8d25\uff1a\" + failed, \"err\");\n            updateCmItem(entry);\n            return;\n        }\n        if (r && r.ok && r.body && r.body.ok === true) {\n            var saved = r.body.node;\n            var label = saved && saved.name ? saved.name : baseName;\n            toast(\"\u5df2\u6dfb\u52a0\u300c\" + label + \"\u300d\", \"ok\");\n            log(\"\u5df2\u4ece CM \u4ee3\u7406\u6c60\u6dfb\u52a0\u94fe\u5f0f\u8282\u70b9\u300c\" + label + \"\u300d\", \"ok\");\n            await loadChainList();\n            renderCmList();\n            return;\n        }\n        var msg = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : \"\u672a\u77e5\u9519\u8bef\");\n        toast(\"\u6dfb\u52a0\u5931\u8d25\uff1a\" + msg, \"err\");\n        log(\"CM \u4ee3\u7406\u6dfb\u52a0\u5931\u8d25\uff1a\" + msg, \"err\");\n        updateCmItem(entry);\n    }\n\n    /* ---------- \u4e8b\u4ef6\u7ed1\u5b9a ---------- */\n\n    function bindChain() {\n        cacheChainEls();\n\n        if (chainEl.btnAdd) {\n            chainEl.btnAdd.addEventListener(\"click\", function () {\n                try {\n                    openChainModal();\n                } catch (e) {\n                    toast(\"\u6253\u5f00\u6dfb\u52a0\u5f39\u7a97\u5931\u8d25\", \"err\");\n                }\n            });\n        }\n        if (chainEl.btnTestAll) chainEl.btnTestAll.addEventListener(\"click\", runSafely(testAllChainNodes));\n\n        if (chainEl.modalClose) {\n            chainEl.modalClose.addEventListener(\"click\", function () {\n                closeChainModal();\n            });\n        }\n        if (chainEl.modalBackdrop) {\n            chainEl.modalBackdrop.addEventListener(\"mousedown\", function (ev) {\n                if (ev.target === chainEl.modalBackdrop) closeChainModal();\n            });\n        }\n        if (chainEl.modeCustom) {\n            chainEl.modeCustom.addEventListener(\"click\", function () {\n                setChainMode(\"custom\");\n            });\n        }\n        if (chainEl.modeCm) {\n            chainEl.modeCm.addEventListener(\"click\", function () {\n                setChainMode(\"cm\");\n            });\n        }\n\n        var formFields = [chainEl.name, chainEl.protocol, chainEl.port, chainEl.host, chainEl.username, chainEl.password];\n        for (var i = 0; i < formFields.length; i += 1) {\n            var field = formFields[i];\n            if (!field) continue;\n            field.addEventListener(\"input\", onChainFormInput);\n            field.addEventListener(\"change\", onChainFormInput);\n        }\n        if (chainEl.passToggle) {\n            chainEl.passToggle.addEventListener(\"click\", function () {\n                if (!chainEl.password) return;\n                var showing = chainEl.password.type === \"text\";\n                chainEl.password.type = showing ? \"password\" : \"text\";\n                chainSyncPassToggle();\n            });\n        }\n        if (chainEl.btnCheck) chainEl.btnCheck.addEventListener(\"click\", runSafely(onChainVerify));\n        if (chainEl.btnSubmit) chainEl.btnSubmit.addEventListener(\"click\", runSafely(onChainSubmit));\n\n        if (chainEl.cmLoad) {\n            chainEl.cmLoad.addEventListener(\"click\", runSafely(function () { return loadCmProxyList(); }));\n        }\n        if (chainEl.cmRegion) {\n            chainEl.cmRegion.addEventListener(\"change\", function () {\n                if (!state.chain.enabled || state.chain.cmLoading) return;\n                var key = String(chainEl.cmRegion.value || \"\");\n                // \u5207\u6362\u5730\u533a\uff1a\u4ee4\u724c +1 \u4e22\u5f03\u65e7\u5730\u533a\u5728\u9014\u9a8c\u8bc1\u7ed3\u679c\uff0c\u7acb\u5373\u81ea\u52a8\u9a8c\u8bc1\u65b0\u5730\u533a\n                state.chain.cmToken += 1;\n                var token = state.chain.cmToken;\n                if (!key) {\n                    // \u56de\u5230\u300c\u8bf7\u9009\u62e9\u5730\u533a\u300d\u5360\u4f4d\u9879\uff1a\u505c\u6b62\u9a8c\u8bc1\u5e76\u6e05\u7a7a\u5217\u8868\n                    state.chain.cmRegion = \"\";\n                    var entries = state.chain.cmEntries || [];\n                    for (var i = 0; i < entries.length; i += 1) {\n                        if (entries[i] && entries[i].status && entries[i].status.state === \"testing\") entries[i].status = { state: \"pending\" };\n                    }\n                    renderCmList();\n                    if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u8bf7\u5728\u4e0a\u65b9\u9009\u62e9\u5730\u533a\uff0c\u9009\u62e9\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\";\n                    return;\n                }\n                if (chainEl.cmStatus) chainEl.cmStatus.textContent = \"\u6b63\u5728\u9a8c\u8bc1\u6240\u9009\u5730\u533a\u2026\";\n                runSafely(function () { return verifyCmRegion(token, key); })();\n            });\n        }\n        if (chainEl.cmOnlyUsable) {\n            chainEl.cmOnlyUsable.addEventListener(\"change\", function () {\n                state.chain.cmOnlyUsable = !!chainEl.cmOnlyUsable.checked;\n                renderCmList();\n            });\n        }\n\n        if (!chainSortBound) {\n            chainSortBound = true;\n            if (chainEl.list) {\n                chainEl.list.addEventListener(\"pointerdown\", chainOnPointerDown);\n                chainEl.list.addEventListener(\"contextmenu\", chainOnContextMenu);\n                chainEl.list.addEventListener(\"keydown\", chainOnListKeydown);\n            }\n            /* \u62d6\u62fd\u4e2d\u7684\u79fb\u52a8 / \u62ac\u624b / \u53d6\u6d88\uff1a\u6302\u5230 window\uff08\u6355\u83b7\u9875\u9762\u5916\u7684\u6307\u9488\u79fb\u52a8\uff09 */\n            if (typeof window.addEventListener === \"function\") {\n                window.addEventListener(\"pointermove\", chainOnPointerMove);\n                window.addEventListener(\"pointerup\", chainOnPointerUp);\n                window.addEventListener(\"pointercancel\", chainOnPointerCancel);\n            }\n            /* \u89e6\u5c4f\u62d6\u62fd\u6fc0\u6d3b\u671f\u95f4\u963b\u6b62\u9875\u9762\u6eda\u52a8\uff08\u4ec5\u62d6\u62fd\u65f6\u751f\u6548\uff0cpassive: false\uff09 */\n            try {\n                document.addEventListener(\"touchmove\", chainOnTouchMove, { passive: false });\n            } catch (e) {\n                document.addEventListener(\"touchmove\", chainOnTouchMove, false);\n            }\n            /* \u62d6\u62fd\u4e2d\u7684\u65b9\u5411\u952e / \u786e\u8ba4 / \u53d6\u6d88\uff08\u5361\u7247\u4e0a\u7684 Space / Enter \u5df2\u5728\u5217\u8868\u5904\u7406\u5668\u91cc stopPropagation\uff09 */\n            document.addEventListener(\"keydown\", chainOnKeydown);\n        }\n\n        if (!chainKeydownBound) {\n            chainKeydownBound = true;\n            document.addEventListener(\"keydown\", function (ev) {\n                if (!state.chain.modalOpen) return;\n                if (ev.key === \"Escape\" || ev.keyCode === 27) {\n                    ev.preventDefault();\n                    closeChainModal();\n                }\n            });\n        }\n    }\n\n    /* ------------------------------ \u542f\u52a8 ------------------------------ */\n\n    async function loadInitial() {\n        try {\n            var loaded = await Promise.all([loadStatus(false), loadStats()]);\n            var body = loaded[0];\n            if (body && body.wg && body.masque) {\n                log(\"\u5df2\u68c0\u6d4b\u5230\u5b8c\u6574\u51ed\u8bc1\uff0c\u53ef\u76f4\u63a5\u62c9\u53d6\u8ba2\u9605\", \"ok\");\n            } else if (body && (body.wg || body.masque)) {\n                log(\"\u51ed\u8bc1\u4e0d\u5b8c\u6574\uff0c\u70b9\u51fb\u300c\u521d\u59cb\u5316\u6ce8\u518c\u300d\u8865\u9f50\u7f3a\u5931\u9636\u6bb5\", \"info\");\n            } else if (body) {\n                log(\"\u51ed\u8bc1\u5c1a\u672a\u6ce8\u518c\uff0c\u70b9\u51fb\u300c\u521d\u59cb\u5316\u6ce8\u518c\u300d\u5f00\u59cb\u521d\u59cb\u5316\", \"info\");\n            }\n            await loadSubToken();\n            renderQr(true);\n            renderData();\n        } catch (e) {\n            log(\"\u52a0\u8f7d\u9762\u677f\u6570\u636e\u5931\u8d25\uff1a\" + (e && e.message ? e.message : e), \"err\");\n            renderData();\n        }\n    }\n\n    function boot() {\n        initTheme();\n        bind();\n        log(\"\u8ba2\u9605\u63a7\u5236\u53f0\u5df2\u52a0\u8f7d\", \"info\");\n        renderData();\n        loadInitial();\n        loadVersion();\n    }\n\n    if (document.readyState === \"loading\") {\n        document.addEventListener(\"DOMContentLoaded\", boot);\n    } else {\n        boot();\n    }\n})();\n","index.html":"<!doctype html>\n<html lang=\"zh-CN\" data-theme=\"light\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"color-scheme\" content=\"light dark\">\n<title>\u8ba2\u9605\u63a7\u5236\u53f0 \u00b7 WARP.yaml</title>\n<script>\n/* \u4e3b\u9898\u5728\u6837\u5f0f\u89e3\u6790\u524d\u786e\u5b9a\uff0c\u907f\u514d\u9996\u5c4f\u95ea\u4e00\u5e27\u65e7\u4e3b\u9898\uff1a\u7f13\u5b58\u4f18\u5148\uff0c\u9996\u6b21\u52a0\u8f7d\u8ddf\u968f\u7cfb\u7edf\u5e76\u7acb\u5373\u5199\u5165\u7f13\u5b58\u3002 */\n(function () {\n    var KEY = \"warp.theme\";\n    var theme = null;\n    try { theme = window.localStorage.getItem(KEY); } catch (e) { /* \u7f13\u5b58\u4e0d\u53ef\u8bfb */ }\n    if (theme !== \"light\" && theme !== \"dark\") {\n        theme = window.matchMedia && window.matchMedia(\"(prefers-color-scheme: dark)\").matches ? \"dark\" : \"light\";\n        try { window.localStorage.setItem(KEY, theme); } catch (e) { /* \u7f13\u5b58\u4e0d\u53ef\u5199 */ }\n    }\n    document.documentElement.setAttribute(\"data-theme\", theme);\n})();\n</script>\n<link rel=\"stylesheet\" href=\"/admin/app.css\">\n</head>\n<body>\n\n<a class=\"skip-link\" href=\"#main-content\">\u8df3\u5230\u4e3b\u8981\u5185\u5bb9</a>\n\n<!-- SVG icon sprite\uff08\u5185\u8054\uff0c\u65e0\u5916\u94fe\uff09 -->\n<svg xmlns=\"http://www.w3.org/2000/svg\" style=\"display:none\" aria-hidden=\"true\">\n    <symbol id=\"i-sun\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4\"/></symbol>\n    <symbol id=\"i-moon\" viewBox=\"0 0 24 24\"><path d=\"M20.5 13.2A8.6 8.6 0 1 1 10.8 3.5a7 7 0 0 0 9.7 9.7z\"/></symbol>\n    <symbol id=\"i-refresh\" viewBox=\"0 0 24 24\"><path d=\"M20.5 12a8.5 8.5 0 0 1-14.6 5.9L3 15.5\"/><path d=\"M3.5 12a8.5 8.5 0 0 1 14.6-5.9L21 8.5\"/><path d=\"M3 20.5v-5h5\"/><path d=\"M21 3.5v5h-5\"/></symbol>\n    <symbol id=\"i-logout\" viewBox=\"0 0 24 24\"><path d=\"M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4\"/><path d=\"m16 17 5-5-5-5\"/><path d=\"M21 12H9\"/></symbol>\n    <symbol id=\"i-zap\" viewBox=\"0 0 24 24\"><path d=\"M13 2 3 14h8l-1 8 11-13h-8l0-7z\"/></symbol>\n    <symbol id=\"i-key\" viewBox=\"0 0 24 24\"><circle cx=\"7.5\" cy=\"15.5\" r=\"3.8\"/><path d=\"m10.3 12.7 9.2-9.2\"/><path d=\"m16.5 6.5 2.6 2.6\"/><path d=\"m13.8 9.2 2.2 2.2\"/></symbol>\n    <symbol id=\"i-link\" viewBox=\"0 0 24 24\"><path d=\"M10 13.5a4.5 4.5 0 0 0 6.7.4l2.6-2.6a4.5 4.5 0 0 0-6.4-6.4l-1.5 1.5\"/><path d=\"M14 10.5a4.5 4.5 0 0 0-6.7-.4l-2.6 2.6a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5\"/></symbol>\n    <symbol id=\"i-terminal\" viewBox=\"0 0 24 24\"><path d=\"m4 17 6-5-6-5\"/><path d=\"M12 19h8\"/></symbol>\n    <symbol id=\"i-shield\" viewBox=\"0 0 24 24\"><path d=\"M12 21.5s7.8-3.6 7.8-9.8V5.2L12 2.2 4.2 5.2v6.5c0 6.2 7.8 9.8 7.8 9.8z\"/><path d=\"m8.7 11.9 2.3 2.3 4.4-4.6\"/></symbol>\n    <symbol id=\"i-nodes\" viewBox=\"0 0 24 24\"><circle cx=\"5\" cy=\"6\" r=\"2.2\"/><circle cx=\"19\" cy=\"6\" r=\"2.2\"/><circle cx=\"12\" cy=\"18\" r=\"2.2\"/><path d=\"m6.9 7.3 3.8 8.6\"/><path d=\"m17.1 7.3-3.8 8.6\"/><path d=\"M7.2 6h9.6\"/></symbol>\n    <symbol id=\"i-clock\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7.2V12l3.2 1.9\"/></symbol>\n    <symbol id=\"i-github\" viewBox=\"0 0 24 24\"><path d=\"M12 .8C5.7.8.6 5.9.6 12.2c0 5 3.3 9.3 7.8 10.8.6.1.8-.2.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.3.9.1-.7.4-1.2.7-1.5-2.5-.3-5.2-1.3-5.2-5.6 0-1.2.4-2.2 1.1-3-.1-.3-.5-1.4.1-3 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.7.1 3 .7.8 1.1 1.8 1.1 3 0 4.3-2.7 5.3-5.2 5.6.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6a11.4 11.4 0 0 0 7.8-10.8C23.4 5.9 18.3.8 12 .8z\"/></symbol>\n    <symbol id=\"i-arrow-up-right\" viewBox=\"0 0 24 24\"><path d=\"M7 17 17 7\"/><path d=\"M8 7h9v9\"/></symbol>\n    <!-- Telegram \u5b98\u65b9 Logo \u9020\u578b\uff08Simple Icons \u6536\u5f55\u7684\u5b98\u65b9 mark\uff0c24\u00d724\uff09\uff1a\u5b9e\u5fc3\u5706\u5fbd\u6807 + \u4e2d\u95f4\u7eb8\u98de\u673a\u9542\u7a7a\u3002\n         \u586b\u5145\u578b\u56fe\u6807\uff0c\u5f15\u7528\u5904\u9700\u914d class=\"icon icon-fill\"\uff0c\u8ba9\u5706\u5e95\u4ee5 currentColor \u5b9e\u5fc3\u3001\u7eb8\u98de\u673a\u900f\u51fa\u80cc\u666f\u3002 -->\n    <symbol id=\"i-telegram\" viewBox=\"0 0 24 24\"><path fill-rule=\"evenodd\" d=\"M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z\"/></symbol>\n    <symbol id=\"i-version\" viewBox=\"0 0 24 24\"><path d=\"M12.4 3.2A2 2 0 0 0 11 2.6H4.4a1.9 1.9 0 0 0-1.9 1.9v6.6a1.9 1.9 0 0 0 .55 1.34l8.05 8.05a2.2 2.2 0 0 0 3.12 0l6.28-6.28a2.2 2.2 0 0 0 0-3.12z\"/><circle cx=\"7.6\" cy=\"7.6\" r=\"1.6\"/></symbol>\n    <!-- \u5173\u4e8e / \u7248\u672c\u5347\u7ea7\u4e0e\u66f4\u65b0\u65e5\u5fd7\u5f39\u7a97\uff1a\u5de6\u53f3\u7bad\u5934 / \u5217\u8868 / \u6e90\u7801 / \u4e0b\u8f7d -->\n    <symbol id=\"i-arrow-right\" viewBox=\"0 0 24 24\"><path d=\"M4.5 12h14\"/><path d=\"m13 6.5 5.5 5.5L13 17.5\"/></symbol>\n    <symbol id=\"i-arrow-left\" viewBox=\"0 0 24 24\"><path d=\"M19.5 12h-14\"/><path d=\"m11 6.5-5.5 5.5L11 17.5\"/></symbol>\n    <symbol id=\"i-list\" viewBox=\"0 0 24 24\"><path d=\"M9 6h11M9 12h11M9 18h11\"/><path d=\"M4.4 6h.01M4.4 12h.01M4.4 18h.01\" stroke-width=\"2.6\"/></symbol>\n    <symbol id=\"i-code\" viewBox=\"0 0 24 24\"><path d=\"m8 8-3.6 4L8 16\"/><path d=\"m16 8 3.6 4L16 16\"/><path d=\"m13.4 5-2.8 14\"/></symbol>\n    <symbol id=\"i-download\" viewBox=\"0 0 24 24\"><path d=\"M12 3.5v9.6\"/><path d=\"m8.5 9.3 3.5 3.5 3.5-3.5\"/><path d=\"M4.5 15.6V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.4\"/></symbol>\n    <symbol id=\"i-copy\" viewBox=\"0 0 24 24\"><rect x=\"9\" y=\"9\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1\"/></symbol>\n    <symbol id=\"i-check\" viewBox=\"0 0 24 24\"><path d=\"M20 6 9 17l-5-5\"/></symbol>\n    <symbol id=\"i-check-circle\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"m8.2 12.3 2.5 2.5 5.1-5.4\"/></symbol>\n    <symbol id=\"i-alert-circle\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7.5v5.2\"/><path d=\"M12 16.3h.01\"/></symbol>\n    <symbol id=\"i-alert-triangle\" viewBox=\"0 0 24 24\"><path d=\"M10.3 4 2.2 18a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0z\"/><path d=\"M12 9v4.2\"/><path d=\"M12 16.8h.01\"/></symbol>\n    <symbol id=\"i-info\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 11v5\"/><path d=\"M12 7.8h.01\"/></symbol>\n    <symbol id=\"i-x\" viewBox=\"0 0 24 24\"><path d=\"M6 6l12 12M18 6 6 18\"/></symbol>\n    <symbol id=\"i-lock\" viewBox=\"0 0 24 24\"><rect x=\"4\" y=\"10.5\" width=\"16\" height=\"10.5\" rx=\"2.2\"/><path d=\"M8 10.5V7.5a4 4 0 0 1 8 0v3\"/><path d=\"M12 14.8v2.4\"/></symbol>\n    <symbol id=\"i-qr\" viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.2\"/><rect x=\"14\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.2\"/><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1.2\"/><path d=\"M14 14h3v3h-3z\"/><path d=\"M20 14h1v1\"/><path d=\"M14 20h1\"/><path d=\"M18.5 18.5h2.5v2.5h-2.5z\"/></symbol>\n    <symbol id=\"i-import\" viewBox=\"0 0 24 24\"><path d=\"M12 3v11\"/><path d=\"m8 10 4 4 4-4\"/><path d=\"M4 19.5h16\"/></symbol>\n    <symbol id=\"i-trash\" viewBox=\"0 0 24 24\"><path d=\"M4 7h16\"/><path d=\"M10 11v6M14 11v6\"/><path d=\"M6.5 7 7.4 19a2 2 0 0 0 2 1.8h5.2a2 2 0 0 0 2-1.8L17.5 7\"/><path d=\"M9 7V4.5h6V7\"/></symbol>\n    <symbol id=\"i-rotate\" viewBox=\"0 0 24 24\"><path d=\"M3.5 12a8.5 8.5 0 1 0 2.7-6.2L3 8.5\"/><path d=\"M3 3.5v5h5\"/></symbol>\n    <!-- \u94fe\u5f0f\u7ba1\u7406\u91cd\u8bbe\u8ba1\u65b0\u589e\uff1a\u5bc6\u7801\u663e\u9690 / \u4e0b\u62c9\u7bad\u5934\uff08i-pin \u968f CM \u7a7a\u6001\u6539\u7528 i-pool \u4e00\u5e76\u79fb\u9664\uff09 -->\n    <symbol id=\"i-eye\" viewBox=\"0 0 24 24\"><path d=\"M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/></symbol>\n    <symbol id=\"i-eye-off\" viewBox=\"0 0 24 24\"><path d=\"M3 3l18 18\"/><path d=\"M10.6 6.1A9.6 9.6 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.9 3.6\"/><path d=\"M6.3 7.9A16.7 16.7 0 0 0 2.5 12S6 18 12 18c1.4 0 2.7-.3 3.9-.8\"/><path d=\"M9.9 9.9a3 3 0 0 0 4.2 4.2\"/></symbol>\n    <symbol id=\"i-chevron\" viewBox=\"0 0 24 24\"><path d=\"m6 9 6 6 6-6\"/></symbol>\n    <!-- \u94fe\u5f0f\u7ba1\u7406 v2 \u65b0\u589e\uff1a\u9875\u7b7e\u56fe\u6807 / \u62d6\u62fd\u624b\u67c4 / \u843d\u4f4d\u7bad\u5934 / \u624b\u52bf / \u64a4\u9500\uff08\u5b9e\u5fc3\u5706\u70b9\u7ec4\u7531 symbol \u5185\u90e8\u663e\u5f0f\u58f0\u660e fill\uff09 -->\n    <symbol id=\"i-plug\" viewBox=\"0 0 24 24\"><path d=\"M9 2.5v4\"/><path d=\"M15 2.5v4\"/><path d=\"M6.5 6.5h11v3.3a5.5 5.5 0 0 1-11 0V6.5z\"/><path d=\"M12 15.3v6.2\"/></symbol>\n    <symbol id=\"i-pool\" viewBox=\"0 0 24 24\"><ellipse cx=\"12\" cy=\"5.5\" rx=\"7.5\" ry=\"3\"/><path d=\"M4.5 5.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6\"/><path d=\"M4.5 11.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6\"/></symbol>\n    <symbol id=\"i-grip\" viewBox=\"0 0 24 24\"><g fill=\"currentColor\" stroke=\"none\"><circle cx=\"9\" cy=\"6.5\" r=\"1.6\"/><circle cx=\"15\" cy=\"6.5\" r=\"1.6\"/><circle cx=\"9\" cy=\"12\" r=\"1.6\"/><circle cx=\"15\" cy=\"12\" r=\"1.6\"/><circle cx=\"9\" cy=\"17.5\" r=\"1.6\"/><circle cx=\"15\" cy=\"17.5\" r=\"1.6\"/></g></symbol>\n    <symbol id=\"i-arrow-up\" viewBox=\"0 0 24 24\"><path d=\"M12 19V5\"/><path d=\"m6 11 6-6 6 6\"/></symbol>\n    <symbol id=\"i-arrow-down\" viewBox=\"0 0 24 24\"><path d=\"M12 5v14\"/><path d=\"m6 13 6 6 6-6\"/></symbol>\n    <symbol id=\"i-drop\" viewBox=\"0 0 24 24\"><path d=\"M12 4.5v13\"/><path d=\"m6.8 12.3 5.2 5.2 5.2-5.2\"/></symbol>\n    <symbol id=\"i-hand\" viewBox=\"0 0 24 24\"><path d=\"M18 11V6a2 2 0 0 0-4 0\"/><path d=\"M14 10V4a2 2 0 0 0-4 0v2\"/><path d=\"M10 10.5V6a2 2 0 0 0-4 0v8\"/><path d=\"M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15\"/></symbol>\n    <symbol id=\"i-undo\" viewBox=\"0 0 24 24\"><path d=\"M9 14 4 9l5-5\"/><path d=\"M4 9h10.5a5.5 5.5 0 0 1 0 11H11\"/></symbol>\n</svg>\n\n<div class=\"app-frame\">\n\n    <!-- \u9876\u90e8\u680f\uff1a\u54c1\u724c + \u5e38\u7528\u64cd\u4f5c\uff0c\u79fb\u52a8\u7aef\u81ea\u52a8\u6536\u4e3a\u56fe\u6807 -->\n    <header class=\"topbar\">\n        <div class=\"topbar-inner\">\n            <a class=\"brand\" href=\"#main-content\" aria-label=\"\u56de\u5230\u9875\u9996\">\n                <span class=\"brand-mark\" aria-hidden=\"true\">\n                    <svg viewBox=\"0 0 24 24\"><path d=\"M4.5 8.5 8 16l4-7 4 7 3.5-7.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>\n                </span>\n                <span class=\"brand-word\">WARP<em>.yaml</em></span>\n            </a>\n\n            <div class=\"topbar-actions\">\n                <a class=\"topbar-link\" href=\"https://github.com/CMToolbox/Warp.yaml\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"\u9879\u76ee\u6e90\u7801\uff08GitHub\uff0c\u65b0\u7a97\u53e3\u6253\u5f00\uff09\" title=\"\u9879\u76ee\u6e90\u7801\uff08GitHub\uff09\">\n                    <svg class=\"icon icon-fill\" aria-hidden=\"true\"><use href=\"#i-github\"></use></svg>\n                    <span>\u9879\u76ee\u6e90\u7801</span>\n                    <svg class=\"icon icon-external\" aria-hidden=\"true\"><use href=\"#i-arrow-up-right\"></use></svg>\n                </a>\n                <span class=\"topbar-sep\" aria-hidden=\"true\"></span>\n                <button class=\"theme-toggle\" type=\"button\" data-theme-toggle aria-label=\"\u5207\u6362\u5230\u591c\u95f4\u6a21\u5f0f\" title=\"\u5207\u6362\u5230\u591c\u95f4\u6a21\u5f0f\">\n                    <svg class=\"icon icon-moon\" aria-hidden=\"true\"><use href=\"#i-moon\"></use></svg>\n                    <svg class=\"icon icon-sun\" aria-hidden=\"true\"><use href=\"#i-sun\"></use></svg>\n                    <span class=\"theme-label\" data-theme-label>\u591c\u95f4\u6a21\u5f0f</span>\n                </button>\n                <button class=\"btn topbar-btn\" id=\"btn-refresh\" type=\"button\" aria-label=\"\u5237\u65b0\u72b6\u6001\" title=\"\u5237\u65b0\u72b6\u6001\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-refresh\"></use></svg>\n                    <span class=\"btn-label\">\u5237\u65b0\u72b6\u6001</span>\n                </button>\n                <button class=\"btn topbar-btn\" id=\"btn-logout\" type=\"button\" aria-label=\"\u9000\u51fa\u767b\u5f55\" title=\"\u9000\u51fa\u767b\u5f55\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-logout\"></use></svg>\n                    <span class=\"btn-label\">\u9000\u51fa</span>\n                </button>\n            </div>\n        </div>\n    </header>\n\n    <div class=\"frame-content\">\n        <main id=\"main-content\">\n\n            <!-- \u9875\u5934\uff1a\u72b6\u6001\u80f6\u56ca\u4e0e\u6807\u9898\u540c\u4e00\u884c\u7ec4 -->\n            <header class=\"page-head\">\n                <div class=\"title-row\">\n                    <p class=\"eyebrow\">WARP.YAML / CONSOLE</p>\n                    <span class=\"status-pill\" id=\"global-status\" role=\"status\">\n                        <span class=\"live-dot\" aria-hidden=\"true\"></span>\n                        <span id=\"global-status-text\">\u6b63\u5728\u8bfb\u53d6\u72b6\u6001\u2026</span>\n                    </span>\n                </div>\n                <h1>\u8ba2\u9605\u63a7\u5236\u53f0</h1>\n                <p>\u590d\u5236\u6216\u626b\u7801\u5bfc\u5165\u8ba2\u9605\uff1b\u521d\u59cb\u5316\u4e0e\u51ed\u8bc1\u7ba1\u7406\u6309\u9700\u4f7f\u7528\u3002</p>\n            </header>\n\n            <!-- \u6982\u89c8\uff1a\u56db\u5f20\u72b6\u6001\u5361\u7247\u7f6e\u9876 -->\n            <section class=\"stats-grid\" aria-label=\"\u5b9e\u4f8b\u6982\u89c8\">\n                <article class=\"stat\" id=\"stat-creds-card\">\n                    <div class=\"stat-top\">\n                        <span class=\"stat-label\">\u51ed\u8bc1\u72b6\u6001</span>\n                        <span class=\"stat-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-shield\"></use></svg></span>\n                    </div>\n                    <div class=\"stat-value\">\n                        <span id=\"stat-creds-value\">\u2014 / 2</span>\n                        <span class=\"unit\" id=\"stat-creds-unit\">\u8bfb\u53d6\u4e2d</span>\n                    </div>\n                    <div class=\"stat-sub\">\n                        <span class=\"mini-state is-off\" id=\"stat-wg\">WireGuard</span>\n                        <span class=\"dot-sep\" aria-hidden=\"true\"></span>\n                        <span class=\"mini-state is-off\" id=\"stat-masque\">MASQUE</span>\n                    </div>\n                </article>\n\n                <article class=\"stat\" id=\"stat-sub-card\">\n                    <div class=\"stat-top\">\n                        <span class=\"stat-label\">\u8ba2\u9605\u94fe\u63a5</span>\n                        <span class=\"stat-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-link\"></use></svg></span>\n                    </div>\n                    <div class=\"stat-value is-text\">\n                        <span id=\"stat-sub-value\">\u8bfb\u53d6\u4e2d</span>\n                    </div>\n                    <div class=\"stat-sub\">\n                        <span id=\"stat-sub-text\">\u6b63\u5728\u8bfb\u53d6\u8ba2\u9605\u94fe\u63a5</span>\n                        <span class=\"mono\" id=\"stat-sub-mask\">token \u00b7\u00b7\u00b7\u00b7</span>\n                    </div>\n                </article>\n\n                <article class=\"stat\">\n                    <div class=\"stat-top\">\n                        <span class=\"stat-label\">\u8282\u70b9\u89c4\u6a21</span>\n                        <span class=\"stat-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-nodes\"></use></svg></span>\n                    </div>\n                    <div class=\"stat-value\">\n                        <span id=\"stat-node-total\">98</span>\n                        <span class=\"unit\">\u4e2a\u8282\u70b9</span>\n                    </div>\n                    <div class=\"stat-sub\">\n                        <span id=\"stat-node-awg\">AWG 42</span>\n                        <span class=\"dot-sep\" aria-hidden=\"true\"></span>\n                        <span id=\"stat-node-h2\">H2 28</span>\n                        <span class=\"dot-sep\" aria-hidden=\"true\"></span>\n                        <span id=\"stat-node-h3\">H3 28</span>\n                    </div>\n                </article>\n\n                <article class=\"stat\" id=\"stat-init-card\">\n                    <div class=\"stat-top\">\n                        <span class=\"stat-label\">\u6700\u8fd1\u521d\u59cb\u5316</span>\n                        <span class=\"stat-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-clock\"></use></svg></span>\n                    </div>\n                    <div class=\"stat-value\" id=\"stat-init-value-wrap\">\n                        <span id=\"stat-init-value\">\u2014</span>\n                        <span class=\"unit\" id=\"stat-init-unit\">\u8bfb\u53d6\u4e2d</span>\n                    </div>\n                    <div class=\"stat-sub\">\n                        <span id=\"stat-init-time\">\u6b63\u5728\u8bfb\u53d6\u72b6\u6001</span>\n                    </div>\n                </article>\n            </section>\n\n            <!-- \u8ba2\u9605\u5206\u53d1\uff1a\u7d27\u63a5\u6982\u89c8\u5361\u7247\uff0c\u9996\u5c4f\u4e3b\u8981\u64cd\u4f5c -->\n            <section class=\"panel panel-hero\" aria-label=\"\u8ba2\u9605\u5206\u53d1\">\n                <div class=\"panel-head\">\n                    <div class=\"panel-title\">\n                        <span class=\"panel-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-link\"></use></svg></span>\n                        <div>\n                            <h2>\u8ba2\u9605\u5206\u53d1</h2>\n                            <p>\u590d\u5236\u94fe\u63a5\u6216\u626b\u7801\u5bfc\u5165 mihomo / Clash Meta \u5ba2\u6237\u7aef</p>\n                        </div>\n                    </div>\n                    <span class=\"chip is-muted\" id=\"sub-badge\"><span class=\"chip-dot\"></span><span id=\"sub-badge-text\">\u8bfb\u53d6\u4e2d</span></span>\n                </div>\n\n                <div class=\"sub-layout\">\n                    <div class=\"sub-main\">\n                        <label class=\"url-label\" for=\"sub-url\">\u8ba2\u9605\u5730\u5740</label>\n                        <div class=\"url-box\">\n                            <input id=\"sub-url\" type=\"text\" readonly spellcheck=\"false\" placeholder=\"\u6b63\u5728\u8bfb\u53d6\u8ba2\u9605\u94fe\u63a5\u2026\" aria-label=\"\u8ba2\u9605\u5730\u5740\">\n                            <button class=\"btn btn-dark\" id=\"btn-copy-sub\" type=\"button\" disabled>\n                                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236\u94fe\u63a5</span>\n                            </button>\n                        </div>\n\n                        <div class=\"sub-toolbar\">\n                            <div class=\"sub-actions\">\n                                <button class=\"btn\" id=\"btn-import-clash\" type=\"button\" disabled>\n                                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-import\"></use></svg><span>\u5bfc\u5165 Clash</span>\n                                </button>\n                                <button class=\"btn\" id=\"btn-import-shadowrocket\" type=\"button\" disabled>\n                                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-import\"></use></svg><span>\u5bfc\u5165\u5c0f\u706b\u7bad</span>\n                                </button>\n                            </div>\n                            <p class=\"sub-hint\">\n                                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                                <span>\u8ba2\u9605\u94fe\u63a5\u5305\u542b\u8bbf\u95ee\u51ed\u636e\uff0c\u8bf7\u52ff\u516c\u5f00\u5206\u4eab\uff1b\u91cd\u7f6e\u540e\u8bf7\u91cd\u65b0\u5bfc\u5165\u5ba2\u6237\u7aef\u3002</span>\n                            </p>\n                        </div>\n                    </div>\n\n                    <div class=\"qr-col\">\n                        <div class=\"qr-frame sub-qr is-empty\" id=\"qr-frame\">\n                            <div class=\"qr-placeholder\">\n                                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-qr\"></use></svg>\n                                <span>\u521d\u59cb\u5316\u540e\u751f\u6210</span>\n                            </div>\n                            <div class=\"sub-qr-box\" id=\"sub-qr-box\"></div>\n                        </div>\n                        <div class=\"qr-caption\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-qr\"></use></svg>\n                            <span id=\"qr-caption-text\">\u521d\u59cb\u5316\u540e\u751f\u6210</span>\n                        </div>\n                    </div>\n                </div>\n\n                <div class=\"danger-zone\">\n                    <div class=\"danger-copy\">\n                        <strong>\u91cd\u7f6e\u8ba2\u9605\u94fe\u63a5</strong>\n                        <span>\u65e7\u94fe\u63a5\u4f1a\u7acb\u5373\u5931\u6548\uff0c\u6240\u6709\u5df2\u5bfc\u5165\u7684\u5ba2\u6237\u7aef\u90fd\u9700\u8981\u91cd\u65b0\u6dfb\u52a0\u3002</span>\n                    </div>\n                    <button class=\"btn btn-danger\" id=\"btn-reset-sub\" type=\"button\" disabled>\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-rotate\"></use></svg><span>\u91cd\u7f6e\u94fe\u63a5</span>\n                    </button>\n                </div>\n            </section>\n\n            <!-- WARP \u51ed\u8bc1\uff1a\u521d\u59cb\u5316\u5165\u53e3\u6536\u5728\u6b64\u9762\u677f\u5e95\u90e8 -->\n            <section class=\"panel\" aria-label=\"WARP \u51ed\u8bc1\">\n                <div class=\"panel-head\">\n                    <div class=\"panel-title\">\n                        <span class=\"panel-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-key\"></use></svg></span>\n                        <div>\n                            <h2>WARP \u51ed\u8bc1</h2>\n                            <p>\u8bbe\u5907\u6807\u8bc6\u4e0e\u5bc6\u94a5\uff0c\u660e\u6587\u5c55\u793a\u4fbf\u4e8e\u590d\u5236</p>\n                        </div>\n                    </div>\n                    <span class=\"chip is-muted\" id=\"cred-badge\"><span class=\"chip-dot\"></span><span id=\"cred-badge-text\">\u8bfb\u53d6\u4e2d</span></span>\n                </div>\n\n                <div class=\"cred-list\">\n                    <article class=\"cred is-empty\" data-cred=\"wg\" aria-label=\"WireGuard \u51ed\u8bc1\">\n                        <div class=\"cred-head\">\n                            <span class=\"cred-badge\" aria-hidden=\"true\">WG</span>\n                            <div class=\"cred-name-wrap\">\n                                <h3 class=\"cred-name\">WireGuard</h3>\n                                <p class=\"cred-sub\" id=\"cred-wg-nodes\">AmneziaWG \u00b7 42 \u4e2a\u8282\u70b9</p>\n                            </div>\n                            <span class=\"chip is-warn\" data-cred-state><span class=\"chip-dot\"></span><span data-cred-state-text>\u672a\u6ce8\u518c</span></span>\n                        </div>\n                        <p class=\"cred-empty\">\u5c1a\u672a\u6ce8\u518c\uff0c\u5b8c\u6210\u521d\u59cb\u5316\u540e\u751f\u6210\u51ed\u8bc1\u4e0e\u5bc6\u94a5\u3002</p>\n                        <div class=\"cred-meta\">\n                            <div class=\"meta-item\">\n                                <span class=\"meta-label\">\u8bbe\u5907 ID</span>\n                                <span class=\"meta-value\" data-field=\"device\">\u672a\u6ce8\u518c</span>\n                            </div>\n                            <div class=\"meta-item\">\n                                <span class=\"meta-label\">\u6ce8\u518c\u65f6\u95f4</span>\n                                <span class=\"meta-value\" data-field=\"ts\">\u2014</span>\n                            </div>\n                        </div>\n                        <div class=\"key-group\">\n                            <div class=\"key-label-row\">\n                                <span class=\"key-label\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-key\"></use></svg>\u516c\u94a5<span class=\"key-label-en\" lang=\"en\">Public-Key</span></span>\n                                <div class=\"key-actions\">\n                                    <button class=\"mini-btn\" type=\"button\" data-action=\"copy-pub\" data-cred=\"wg\" aria-label=\"\u590d\u5236 WireGuard \u516c\u94a5\">\n                                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236</span>\n                                    </button>\n                                </div>\n                            </div>\n                            <code class=\"key-value is-empty\" data-field=\"pub\">\u672a\u6ce8\u518c</code>\n                        </div>\n                        <div class=\"key-group\">\n                            <div class=\"key-label-row\">\n                                <span class=\"key-label\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-lock\"></use></svg>\u79c1\u94a5<span class=\"key-label-en\" lang=\"en\">Private-Key</span></span>\n                                <div class=\"key-actions\">\n                                    <button class=\"mini-btn\" type=\"button\" data-action=\"copy-priv\" data-cred=\"wg\" aria-label=\"\u590d\u5236 WireGuard \u79c1\u94a5\">\n                                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236</span>\n                                    </button>\n                                </div>\n                            </div>\n                            <code class=\"key-value is-empty\" data-field=\"priv\">\u672a\u6ce8\u518c</code>\n                        </div>\n                    </article>\n\n                    <article class=\"cred is-empty\" data-cred=\"masque\" aria-label=\"MASQUE \u51ed\u8bc1\">\n                        <div class=\"cred-head\">\n                            <span class=\"cred-badge is-masque\" aria-hidden=\"true\">MQ</span>\n                            <div class=\"cred-name-wrap\">\n                                <h3 class=\"cred-name\">MASQUE</h3>\n                                <p class=\"cred-sub\" id=\"cred-masque-nodes\">MASQUE H2 / H3 \u00b7 56 \u4e2a\u8282\u70b9</p>\n                            </div>\n                            <span class=\"chip is-warn\" data-cred-state><span class=\"chip-dot\"></span><span data-cred-state-text>\u672a\u6ce8\u518c</span></span>\n                        </div>\n                        <p class=\"cred-empty\">\u5c1a\u672a\u6ce8\u518c\uff0c\u5b8c\u6210\u521d\u59cb\u5316\u540e\u751f\u6210\u51ed\u8bc1\u4e0e\u5bc6\u94a5\u3002</p>\n                        <div class=\"cred-meta\">\n                            <div class=\"meta-item\">\n                                <span class=\"meta-label\">\u8bbe\u5907 ID</span>\n                                <span class=\"meta-value\" data-field=\"device\">\u672a\u6ce8\u518c</span>\n                            </div>\n                            <div class=\"meta-item\">\n                                <span class=\"meta-label\">\u6ce8\u518c\u65f6\u95f4</span>\n                                <span class=\"meta-value\" data-field=\"ts\">\u2014</span>\n                            </div>\n                        </div>\n                        <div class=\"key-group\">\n                            <div class=\"key-label-row\">\n                                <span class=\"key-label\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-key\"></use></svg>\u516c\u94a5<span class=\"key-label-en\" lang=\"en\">Public-Key</span></span>\n                                <div class=\"key-actions\">\n                                    <button class=\"mini-btn\" type=\"button\" data-action=\"copy-pub\" data-cred=\"masque\" aria-label=\"\u590d\u5236 MASQUE \u516c\u94a5\">\n                                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236</span>\n                                    </button>\n                                </div>\n                            </div>\n                            <code class=\"key-value is-empty\" data-field=\"pub\">\u672a\u6ce8\u518c</code>\n                        </div>\n                        <div class=\"key-group\">\n                            <div class=\"key-label-row\">\n                                <span class=\"key-label\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-lock\"></use></svg>\u79c1\u94a5<span class=\"key-label-en\" lang=\"en\">Private-Key</span></span>\n                                <div class=\"key-actions\">\n                                    <button class=\"mini-btn\" type=\"button\" data-action=\"copy-priv\" data-cred=\"masque\" aria-label=\"\u590d\u5236 MASQUE \u79c1\u94a5\">\n                                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236</span>\n                                    </button>\n                                </div>\n                            </div>\n                            <code class=\"key-value is-empty\" data-field=\"priv\">\u672a\u6ce8\u518c</code>\n                        </div>\n                    </article>\n                </div>\n\n                <div class=\"cred-actions\">\n                    <p class=\"cred-action-note\">\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                        <span id=\"cred-action-note\">\u6b63\u5728\u8bfb\u53d6\u5b9e\u4f8b\u72b6\u6001\u2026</span>\n                    </p>\n                    <button class=\"btn btn-primary\" id=\"btn-init\" type=\"button\" disabled aria-busy=\"false\">\n                        <svg class=\"icon\" id=\"btn-init-icon\" aria-hidden=\"true\"><use href=\"#i-refresh\"></use></svg>\n                        <span class=\"spinner\" id=\"btn-init-spinner\" aria-hidden=\"true\" hidden></span>\n                        <span id=\"btn-init-text\">\u521d\u59cb\u5316\u6ce8\u518c</span>\n                    </button>\n                </div>\n            </section>\n\n            <!-- \u94fe\u5f0f\u7ba1\u7406\uff1a\u7531 app.js \u5728 /version \u6784\u5efa\u53f7\u8fbe\u6807\u540e\u79fb\u9664 hidden \u5e76\u521d\u59cb\u5316\uff08\u4f4e\u7248\u672c\u540e\u7aef\u4fdd\u6301\u9690\u85cf\uff09 -->\n            <section class=\"panel\" aria-label=\"\u94fe\u5f0f\u7ba1\u7406\" id=\"chain-panel\" hidden>\n                <div class=\"panel-head\">\n                    <div class=\"panel-title\">\n                        <span class=\"panel-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-zap\"></use></svg></span>\n                        <div>\n                            <h2>\u94fe\u5f0f\u7ba1\u7406</h2>\n                            <p>\u5df2\u5185\u7f6e VPN Gate \u4f4f\u5b85\u8282\u70b9\u94fe\u5f0f\u4ee3\u7406</p>\n                        </div>\n                    </div>\n                    <div class=\"chain-head-actions\">\n                        <button class=\"btn\" id=\"btn-chain-test-all\" type=\"button\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-refresh\"></use></svg><span>\u5168\u90e8\u6d4b\u8bd5</span>\n                        </button>\n                        <button class=\"btn btn-primary\" id=\"btn-chain-add\" type=\"button\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-zap\"></use></svg><span>\u6dfb\u52a0\u4ee3\u7406</span>\n                        </button>\n                    </div>\n                </div>\n                <div class=\"chain-meta\" id=\"chain-meta\">\n                    <p class=\"chain-summary\" id=\"chain-summary\">\u5c1a\u672a\u6dfb\u52a0\u94fe\u5f0f\u843d\u5730\u8282\u70b9</p>\n                    <span class=\"chain-order-tip\">\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-hand\"></use></svg>\n                        <span class=\"tip-desktop\">\u6309\u4f4f\u5361\u7247\u62d6\u52a8\u6392\u5e8f \u00b7 \u952e\u76d8\u6309\u7a7a\u683c\u63d0\u8d77</span>\n                        <span class=\"tip-touch\">\u957f\u6309\u5361\u7247 0.4 \u79d2\u5373\u53ef\u62d6\u52a8\u6392\u5e8f</span>\n                    </span>\n                </div>\n                <div class=\"chain-list\" id=\"chain-list\" role=\"list\" aria-label=\"\u94fe\u5f0f\u843d\u5730\u8282\u70b9\uff08\u53ef\u62d6\u52a8\u6392\u5e8f\uff09\"></div>\n                <div class=\"chain-empty\" id=\"chain-empty\">\n                    <span class=\"empty-ico\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-link\"></use></svg></span>\n                    <p class=\"empty-title\">\u8fd8\u6ca1\u6709\u94fe\u5f0f\u843d\u5730\u8282\u70b9</p>\n                    <p class=\"empty-desc\">\u70b9\u51fb\u53f3\u4e0a\u89d2\u300c\u6dfb\u52a0\u4ee3\u7406\u300d\uff0c\u652f\u6301\u81ea\u5b9a\u4e49\u4ee3\u7406\u6216\u4ece CM \u4ee3\u7406\u6c60\u6311\u9009\u3002</p>\n                </div>\n                <p class=\"chain-note\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                    <span>\u5ef6\u8fdf\u662f Cloudflare \u8fb9\u7f18\u8282\u70b9\u5230\u4ee3\u7406\u7684\u63a2\u6d4b\u8017\u65f6\uff0c\u4ec5\u7528\u4e8e\u5224\u65ad\u8282\u70b9\u662f\u5426\u53ef\u7528\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u4f7f\u7528\u901f\u5ea6\uff1b\u70b9\u51fb\u5361\u7247\u4e0a\u7684 IP \u53ef\u590d\u5236\u3002</span>\n                </p>\n            </section>\n\n            <!-- \u8fd0\u884c\u65e5\u5fd7 -->\n            <section class=\"panel panel-logs\" aria-label=\"\u8fd0\u884c\u65e5\u5fd7\">\n                <div class=\"panel-head\">\n                    <div class=\"panel-title\">\n                        <span class=\"panel-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-terminal\"></use></svg></span>\n                        <div>\n                            <h2>\u8fd0\u884c\u65e5\u5fd7</h2>\n                            <p>\u4fdd\u7559\u6700\u8fd1 300 \u6761\u8fd0\u884c\u8bb0\u5f55</p>\n                        </div>\n                    </div>\n                    <div class=\"log-actions\">\n                        <button class=\"btn\" id=\"btn-copy-logs\" type=\"button\" aria-label=\"\u590d\u5236\u65e5\u5fd7\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-copy\"></use></svg><span>\u590d\u5236</span>\n                        </button>\n                        <button class=\"btn\" id=\"btn-clear-logs\" type=\"button\" aria-label=\"\u6e05\u7a7a\u65e5\u5fd7\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-trash\"></use></svg><span>\u6e05\u7a7a</span>\n                        </button>\n                    </div>\n                </div>\n\n                <div class=\"log-terminal\">\n                    <div class=\"log-terminal-bar\">\n                        <span class=\"live-dot\" aria-hidden=\"true\"></span>\n                        <span>Log Stream</span>\n                        <span class=\"log-count\" id=\"log-count\">0 \u6761</span>\n                    </div>\n                    <div class=\"log-list\" id=\"log-list\" role=\"log\" aria-live=\"polite\" aria-label=\"\u8fd0\u884c\u65e5\u5fd7\" tabindex=\"0\"></div>\n                </div>\n            </section>\n        </main>\n\n        <footer class=\"page-foot\">\n            <div class=\"foot-brand\">\n                <span>WARP.yaml</span>\n                <span class=\"dot-sep\" aria-hidden=\"true\"></span>\n                <span>WARP \u2192 mihomo \u8ba2\u9605\u751f\u6210</span>\n            </div>\n            <!-- \u9875\u811a\u53f3\u4fa7\uff1aTG \u6280\u672f\u4ea4\u6d41\u7fa4\uff08\u5de6\uff09 + \u7248\u672c\u53f7\uff08\u53f3\uff0c\u70b9\u51fb\u6253\u5f00\u7248\u672c\u4fe1\u606f\u4e0e\u66f4\u65b0\u5f39\u7a97\uff09 -->\n            <div class=\"foot-links\">\n                <a class=\"foot-tg\" href=\"https://t.me/CMLiussss\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"CM \u6280\u672f\u4ea4\u6d41\u7fa4\" title=\"CM \u6280\u672f\u4ea4\u6d41\u7fa4\">\n                    <svg class=\"icon icon-fill\" aria-hidden=\"true\"><use href=\"#i-telegram\"></use></svg>\n                </a>\n                <button type=\"button\" class=\"foot-version\" id=\"foot-version\" title=\"\u7248\u672c\u4fe1\u606f\u4e0e\u66f4\u65b0\" aria-haspopup=\"dialog\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-version\"></use></svg>\n                    <span class=\"foot-version-text\" id=\"foot-version-text\">v1.0.0</span>\n                    <span class=\"foot-version-dot\" id=\"foot-version-dot\" hidden aria-hidden=\"true\"></span>\n                </button>\n            </div>\n        </footer>\n    </div>\n</div>\n\n<!-- \u786e\u8ba4\u5f39\u7a97\uff08\u5173\u952e\u64cd\u4f5c\u4e8c\u6b21\u786e\u8ba4\uff09 -->\n<div class=\"modal-backdrop\" id=\"modal-backdrop\" hidden>\n    <div class=\"modal\" id=\"modal\" role=\"alertdialog\" aria-modal=\"true\" aria-labelledby=\"modal-title\" aria-describedby=\"modal-desc\" tabindex=\"-1\">\n        <button class=\"modal-close\" id=\"modal-close\" type=\"button\" aria-label=\"\u5173\u95ed\u5f39\u7a97\">\n            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-x\"></use></svg>\n        </button>\n        <div class=\"modal-head\">\n            <div class=\"modal-icon\" id=\"modal-icon\" aria-hidden=\"true\">\n                <svg class=\"icon\"><use href=\"#i-alert-triangle\" id=\"modal-icon-use\"></use></svg>\n            </div>\n            <div class=\"modal-head-text\">\n                <span class=\"modal-kicker\" id=\"modal-kicker\">Confirm</span>\n                <h2 class=\"modal-title\" id=\"modal-title\"></h2>\n            </div>\n        </div>\n        <p class=\"modal-desc\" id=\"modal-desc\"></p>\n        <div class=\"impact-box\" id=\"modal-impact\">\n            <p class=\"impact-title\" id=\"modal-impact-title\">\u5f71\u54cd\u8303\u56f4</p>\n            <ul class=\"impact-list\" id=\"modal-impact-list\"></ul>\n        </div>\n        <!-- \u6761\u6b3e\u540c\u610f\u533a\uff1a\u4ec5\u521d\u59cb\u5316\u6ce8\u518c\u7c7b\u786e\u8ba4\u5f39\u7a97\u5c55\u793a\uff08openConfirm({requireConsent:true})\uff09\uff0c\n             \u5176\u5b83\u786e\u8ba4\u5f39\u7a97\u4fdd\u6301\u9690\u85cf\uff0c\u907f\u514d\u7528\u6237\u5bf9\u65e0\u5173\u64cd\u4f5c\u505a\u51fa\u300c\u5df2\u540c\u610f\u6761\u6b3e\u300d\u7684\u610f\u601d\u8868\u793a -->\n        <div class=\"consent-box\" id=\"modal-consent\" hidden>\n            <p class=\"consent-title\">Cloudflare 1.1.1.1/WARP \u6761\u6b3e\u540c\u610f</p>\n            <ul class=\"consent-points\">\n                <li>\u521d\u59cb\u5316\u4f1a\u4e3a\u8bbe\u5907\u751f\u6210 WireGuard / MASQUE \u914d\u7f6e\uff0c\u5bfc\u5165\u5ba2\u6237\u7aef\u540e\u7531 VPN \u63a5\u7ba1\u5e76\u52a0\u5bc6\u8bbe\u5907\u7684\u7f51\u7edc\u6d41\u91cf\u3002</li>\n                <li>\u6ce8\u518c\u4f1a\u5411 Cloudflare \u7684 WARP \u6ce8\u518c\u670d\u52a1\u7533\u8bf7\u8bbe\u5907\u51ed\u8bc1\uff0c\u5e76\u628a\u51ed\u8bc1\u4fdd\u5b58\u5230\u672c\u5b9e\u4f8b\u5b58\u50a8\uff0c\u7528\u4e8e\u751f\u6210\u8ba2\u9605\u94fe\u63a5\u3002</li>\n                <li>\u5b98\u65b9\u6761\u6b3e\u4e0e\u9690\u79c1\u653f\u7b56\u4ec5\u6709\u82f1\u6587\u539f\u7248\uff0c\u4e2d\u6587\u4ec5\u4e3a\u8981\u70b9\u6458\u8981\uff0c\u4e0d\u6784\u6210\u6761\u6587\u6539\u5199\uff1b\u8bf7\u4ee5\u5b98\u7f51\u539f\u6587\u4e3a\u51c6\u3002</li>\n            </ul>\n            <p class=\"consent-links\">\n                <a class=\"consent-link\" href=\"https://www.cloudflare.com/application/terms/\" target=\"_blank\" rel=\"noopener noreferrer\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-link\"></use></svg>\n                    <span>\u5e94\u7528\u7a0b\u5e8f\u670d\u52a1\u6761\u6b3e</span>\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-up-right\"></use></svg>\n                </a>\n                <a class=\"consent-link\" href=\"https://www.cloudflare.com/application/privacypolicy/\" target=\"_blank\" rel=\"noopener noreferrer\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-link\"></use></svg>\n                    <span>\u5e94\u7528\u7a0b\u5e8f\u9690\u79c1\u653f\u7b56</span>\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-up-right\"></use></svg>\n                </a>\n            </p>\n            <label class=\"consent-check\" for=\"modal-consent-check\">\n                <input class=\"consent-checkbox\" id=\"modal-consent-check\" type=\"checkbox\">\n                <span class=\"consent-check-text\">\u6211\u5df2\u9605\u8bfb\u5e76\u540c\u610f Cloudflare 1.1.1.1/WARP \u7684\u5e94\u7528\u7a0b\u5e8f\u670d\u52a1\u6761\u6b3e\u4e0e\u9690\u79c1\u653f\u7b56</span>\n            </label>\n        </div>\n        <div class=\"modal-actions\">\n            <button class=\"btn\" id=\"modal-cancel\" type=\"button\">\u53d6\u6d88</button>\n            <button class=\"btn btn-primary\" id=\"modal-confirm\" type=\"button\">\u786e\u8ba4</button>\n        </div>\n    </div>\n</div>\n\n<!-- \u5173\u4e8e / \u7248\u672c\u5347\u7ea7\u5f39\u7a97\uff08\u540c\u4e00\u6d6e\u5c42\u5185\u4e92\u5207\u300c\u5173\u4e8e\u89c6\u56fe\u300d\u4e0e\u300c\u66f4\u65b0\u65e5\u5fd7\u89c6\u56fe\u300d\uff0c\u76f4\u63a5\u5b50\u5143\u7d20\u5373 .modal\uff09 -->\n<div class=\"modal-backdrop\" id=\"version-modal-backdrop\" hidden>\n    <div class=\"modal vm-modal\" id=\"version-modal\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"version-modal-title\" tabindex=\"-1\">\n        <!-- \u5173\u4e8e\u89c6\u56fe -->\n        <div class=\"vm-view\" id=\"version-about-view\">\n            <button type=\"button\" class=\"modal-close\" data-vm-close aria-label=\"\u5173\u95ed\u5f39\u7a97\">\n                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-x\"></use></svg>\n            </button>\n            <div class=\"vm-head\">\n                <div class=\"vm-brand-tile\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-version\"></use></svg></div>\n                <div class=\"vm-head-text\">\n                    <h2 class=\"vm-title\" id=\"version-modal-title\">\u5173\u4e8e <span class=\"mono-brand\">WARP.yaml</span></h2>\n                    <p class=\"vm-sub\">\u7248\u672c\u4fe1\u606f\u4e0e\u5347\u7ea7\u5165\u53e3</p>\n                </div>\n            </div>\n\n            <!-- \u7248\u672c\u5bf9\u6bd4\u5361\uff1a\u7531 JS \u6309 5 \u79cd\u72b6\u6001\u6e32\u67d3\uff08\u521d\u59cb\u4e3a\u9aa8\u67b6\u5c4f\uff09 -->\n            <div class=\"vm-compare state-loading\" id=\"version-compare\" aria-live=\"polite\" aria-busy=\"true\">\n                <div class=\"vm-compare-grid\">\n                    <div class=\"vm-ver-line\"><span class=\"vm-ver-k\">\u5f53\u524d\u7248\u672c</span><span class=\"vm-skel\"></span></div>\n                    <div class=\"vm-ver-arrow\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-arrow-right\"></use></svg></div>\n                    <div class=\"vm-ver-line\"><span class=\"vm-ver-k\">\u6700\u65b0\u7248\u672c</span><span class=\"vm-skel\"></span></div>\n                </div>\n            </div>\n\n            <div class=\"vm-upgrade\">\n                <p class=\"vm-label\"><span>\u5347\u7ea7\u65b9\u5f0f</span></p>\n                <div class=\"vm-deploy-list\">\n                    <button type=\"button\" class=\"vm-deploy-item\" id=\"version-copy-worker-btn\">\n                        <span class=\"vm-deploy-ic\" aria-hidden=\"true\"><svg class=\"icon\"><use id=\"version-copy-worker-use\" href=\"#i-code\"></use></svg></span>\n                        <span class=\"vm-deploy-tx\"><b class=\"vm-act-title\">\u590d\u5236 Worker \u6e90\u7801</b><small>\u7c98\u8d34\u5230 Cloudflare Workers</small></span>\n                        <span class=\"vm-chevron\" aria-hidden=\"true\"></span>\n                    </button>\n                    <button type=\"button\" class=\"vm-deploy-item\" id=\"version-dl-zip-btn\">\n                        <span class=\"vm-deploy-ic\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-download\"></use></svg></span>\n                        <span class=\"vm-deploy-tx\"><b class=\"vm-act-title\">\u4e0b\u8f7d Pages.zip \u538b\u7f29\u5305</b><small>\u4e0a\u4f20\u5230 Cloudflare Pages</small></span>\n                        <span class=\"vm-chevron\" aria-hidden=\"true\"></span>\n                    </button>\n                </div>\n            </div>\n\n            <div class=\"vm-foot\">\n                <button type=\"button\" class=\"vm-foot-link\" id=\"version-open-changelog-btn\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-list\"></use></svg><span>\u67e5\u770b\u66f4\u65b0\u65e5\u5fd7</span>\n                </button>\n                <button type=\"button\" class=\"btn\" data-vm-close>\u5173\u95ed</button>\n            </div>\n        </div>\n\n        <!-- \u66f4\u65b0\u65e5\u5fd7\u89c6\u56fe\uff08\u4e0e\u5173\u4e8e\u89c6\u56fe\u4e92\u5207 hidden\uff0c\u4e0d\u53e0\u7b2c\u4e8c\u5c42\u906e\u7f69\uff09 -->\n        <div class=\"vm-view\" id=\"version-changelog-view\" hidden>\n            <button type=\"button\" class=\"modal-close\" data-vm-close aria-label=\"\u5173\u95ed\u5f39\u7a97\">\n                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-x\"></use></svg>\n            </button>\n            <div class=\"vm-head\">\n                <div class=\"vm-brand-tile\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-list\"></use></svg></div>\n                <div class=\"vm-head-text\">\n                    <h2 class=\"vm-title\" id=\"version-cl-title\">\u66f4\u65b0\u65e5\u5fd7</h2>\n                    <p class=\"vm-sub\">\u6bcf\u6b21\u53d1\u5e03\u81ea\u52a8\u540c\u6b65 \u00b7 \u7531\u65b0\u5230\u65e7\u6392\u5217</p>\n                </div>\n            </div>\n\n            <div class=\"vm-cl-legend\">\n                <button type=\"button\" class=\"vm-legend-btn\" id=\"version-jump-latest\" data-jump=\"latest\">\n                    <i aria-hidden=\"true\"></i><span>\u6700\u65b0\u7248\u672c</span><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-right\"></use></svg>\n                </button>\n                <button type=\"button\" class=\"vm-legend-btn\" id=\"version-jump-current\" data-jump=\"current\">\n                    <i aria-hidden=\"true\"></i><span>\u5f53\u524d\u4f7f\u7528</span><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-right\"></use></svg>\n                </button>\n                <span class=\"vm-legend-note\" id=\"version-cl-legend-note\">\u70b9\u51fb\u5b9a\u4f4d</span>\n            </div>\n\n            <div class=\"vm-cl-box\">\n                <div class=\"vm-cl-scroll\" id=\"version-cl-scroll\" aria-live=\"polite\"></div>\n            </div>\n\n            <div class=\"vm-foot\">\n                <button type=\"button\" class=\"vm-foot-link\" id=\"version-back-about-btn\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-left\"></use></svg><span>\u8fd4\u56de\u7248\u672c\u4fe1\u606f</span>\n                </button>\n                <button type=\"button\" class=\"btn\" data-vm-close>\u5173\u95ed</button>\n            </div>\n        </div>\n    </div>\n</div>\n\n<!-- \u521d\u59cb\u5316\u6d41\u7a0b\u5f39\u7a97\uff1a\u59cb\u7ec8\u5728 DOM\uff0c\u4f46\u4ec5\u6267\u884c\u671f\u95f4\u51fa\u73b0\uff08\u8fd0\u884c\u4e2d\u4e0d\u53ef\u5173\u95ed\uff09 -->\n<div class=\"modal-backdrop modal-backdrop--wf\" id=\"wf-backdrop\" hidden>\n    <div class=\"modal modal-wf\" id=\"wf-modal\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"wf-title\" aria-describedby=\"wf-desc\" tabindex=\"-1\">\n        <div class=\"wf-modal-head\">\n            <div class=\"panel-title\">\n                <span class=\"panel-icon\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-zap\"></use></svg></span>\n                <div>\n                    <span class=\"modal-kicker\">Initialization Workflow</span>\n                    <h2 class=\"modal-title\" id=\"wf-title\">\u6b63\u5728\u521d\u59cb\u5316</h2>\n                </div>\n            </div>\n            <div class=\"wf-modal-tools\">\n                <span class=\"chip is-accent\" id=\"wf-badge\"><span class=\"chip-dot\"></span><span id=\"wf-badge-text\">\u8fdb\u884c\u4e2d</span></span>\n                <button class=\"modal-close modal-close--inline\" id=\"wf-close\" type=\"button\" aria-label=\"\u5173\u95ed\u521d\u59cb\u5316\u7a97\u53e3\" hidden>\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-x\"></use></svg>\n                </button>\n            </div>\n        </div>\n\n        <div class=\"wf-modal-body\">\n            <p class=\"wf-modal-desc\" id=\"wf-desc\">\u4f9d\u6b21\u6ce8\u518c WireGuard \u4e0e MASQUE \u51ed\u8bc1\u3002\u6267\u884c\u671f\u95f4\u8bf7\u4fdd\u6301\u9875\u9762\u6253\u5f00\u3002</p>\n\n            <div class=\"wf-summary\" id=\"wf-summary\">\n                <div class=\"wf-summary-top\">\n                    <span class=\"wf-summary-title\" id=\"wf-summary-title\">\u51c6\u5907\u521d\u59cb\u5316\u6d41\u7a0b\u2026</span>\n                    <span class=\"wf-percent\" id=\"wf-percent\">0%</span>\n                </div>\n                <div class=\"progress-track\" role=\"progressbar\" id=\"wf-progress\" aria-label=\"\u521d\u59cb\u5316\u6d41\u7a0b\u8fdb\u5ea6\" aria-valuemin=\"0\" aria-valuemax=\"100\" aria-valuenow=\"0\">\n                    <div class=\"progress-fill\" id=\"wf-progress-fill\" style=\"width: 0%\"></div>\n                </div>\n                <div class=\"wf-summary-meta\">\n                    <span id=\"wf-step-count\">0 / 2 \u6b65</span>\n                    <span class=\"wf-meta-right\">\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-clock\"></use></svg>\n                        <span id=\"wf-estimate\">\u9884\u8ba1 10\u201340 \u79d2</span>\n                    </span>\n                </div>\n            </div>\n\n            <ol class=\"wf-steps\" id=\"wf-steps\">\n                <li class=\"wf-step is-pending\" data-step=\"wg\">\n                    <div class=\"wf-rail\" aria-hidden=\"true\">\n                        <span class=\"wf-node\">\n                            <span class=\"node-num\">1</span>\n                            <svg class=\"icon node-check\"><use href=\"#i-check\"></use></svg>\n                            <span class=\"spinner node-spin\"></span>\n                        </span>\n                        <span class=\"wf-line\"></span>\n                    </div>\n                    <div class=\"wf-body\">\n                        <div class=\"wf-row\">\n                            <span class=\"wf-index\">01</span>\n                            <h3 class=\"wf-title\">\u6ce8\u518c WireGuard \u51ed\u8bc1</h3>\n                            <span class=\"wf-state\">\u5f85\u6267\u884c</span>\n                        </div>\n                        <p class=\"wf-desc\">\u901a\u8fc7\u6ce8\u518c\u670d\u52a1\u6ce8\u518c AmneziaWG \u8bbe\u5907\u51ed\u8bc1\u5e76\u5199\u5165\u5b58\u50a8\u3002</p>\n                        <div class=\"wf-metric\">\u7b49\u5f85\u5f00\u59cb</div>\n                    </div>\n                </li>\n\n                <li class=\"wf-step is-pending\" data-step=\"masque\">\n                    <div class=\"wf-rail\" aria-hidden=\"true\">\n                        <span class=\"wf-node\">\n                            <span class=\"node-num\">2</span>\n                            <svg class=\"icon node-check\"><use href=\"#i-check\"></use></svg>\n                            <span class=\"spinner node-spin\"></span>\n                        </span>\n                        <span class=\"wf-line\"></span>\n                    </div>\n                    <div class=\"wf-body\">\n                        <div class=\"wf-row\">\n                            <span class=\"wf-index\">02</span>\n                            <h3 class=\"wf-title\">\u6ce8\u518c MASQUE \u51ed\u8bc1</h3>\n                            <span class=\"wf-state\">\u5f85\u6267\u884c</span>\n                        </div>\n                        <p class=\"wf-desc\">\u7ee7\u7eed\u6ce8\u518c MASQUE \u8bbe\u5907\u51ed\u8bc1\u5e76\u5199\u5165\u5b58\u50a8\u3002</p>\n                        <div class=\"wf-metric\">\u7b49\u5f85\u524d\u4e00\u6b65\u5b8c\u6210</div>\n                    </div>\n                </li>\n            </ol>\n        </div>\n\n        <div class=\"wf-modal-foot\">\n            <p class=\"wf-note\">\n                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                <span id=\"wf-foot-note\">\u6d41\u7a0b\u7ea6\u9700 10\u201340 \u79d2\uff0c\u8bf7\u4fdd\u6301\u9875\u9762\u6253\u5f00\uff1b\u5b8c\u6210\u540e\u7a97\u53e3\u4f1a\u4fdd\u7559\u7ed3\u679c\u4f9b\u4f60\u786e\u8ba4\u3002</span>\n            </p>\n            <button class=\"btn btn-primary\" id=\"wf-done\" type=\"button\" disabled>\n                <svg class=\"icon\" id=\"wf-done-icon\" aria-hidden=\"true\" hidden><use href=\"#i-check\"></use></svg>\n                <span class=\"spinner\" id=\"wf-done-spinner\" aria-hidden=\"true\"></span>\n                <span id=\"wf-done-text\">\u6267\u884c\u4e2d\u2026</span>\n            </button>\n        </div>\n    </div>\n</div>\n\n<!-- \u94fe\u5f0f\u4ee3\u7406\u6dfb\u52a0\u5f39\u7a97\uff08\u4ec5\u7248\u672c\u8fbe\u6807\u540e\u7531 app.js \u6253\u5f00\uff09 -->\n<div class=\"modal-backdrop\" id=\"chain-modal-backdrop\" hidden>\n    <div class=\"modal modal-chain\" id=\"chain-modal\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"chain-modal-title\" tabindex=\"-1\">\n        <button class=\"modal-close\" id=\"chain-modal-close\" type=\"button\" aria-label=\"\u5173\u95ed\u5f39\u7a97\">\n            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-x\"></use></svg>\n        </button>\n        <div class=\"modal-head\">\n            <div class=\"modal-icon is-accent\" aria-hidden=\"true\">\n                <svg class=\"icon\"><use href=\"#i-zap\"></use></svg>\n            </div>\n            <div class=\"modal-head-text\">\n                <span class=\"modal-kicker\">Chain Proxy</span>\n                <h2 class=\"modal-title\" id=\"chain-modal-title\">\u6dfb\u52a0\u4ee3\u7406</h2>\n            </div>\n        </div>\n\n        <div class=\"mode-tabs\" role=\"tablist\" aria-label=\"\u6dfb\u52a0\u65b9\u5f0f\">\n            <button class=\"mode-tab is-active\" id=\"chain-mode-custom\" type=\"button\" role=\"tab\" aria-selected=\"true\" aria-controls=\"chain-pane-custom\">\n                <span class=\"mode-tab-ico\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-plug\"></use></svg></span>\n                <span class=\"mode-tab-copy\">\n                    <span class=\"mode-tab-name\">\u81ea\u5b9a\u4e49\u4ee3\u7406</span>\n                    <span class=\"mode-tab-sub\">\u624b\u5de5\u586b\u5199\u534f\u8bae\u4e0e\u5730\u5740</span>\n                </span>\n            </button>\n            <button class=\"mode-tab\" id=\"chain-mode-cm\" type=\"button\" role=\"tab\" aria-selected=\"false\" aria-controls=\"chain-pane-cm\">\n                <span class=\"mode-tab-ico\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-pool\"></use></svg></span>\n                <span class=\"mode-tab-copy\">\n                    <span class=\"mode-tab-name\">CM \u4ee3\u7406\u6c60</span>\n                    <span class=\"mode-tab-sub\">\u6309\u5730\u533a\u6311\u9009\uff0c\u81ea\u52a8\u9a8c\u8bc1</span>\n                </span>\n            </button>\n        </div>\n\n        <!-- ---------- \u81ea\u5b9a\u4e49\u4ee3\u7406 ---------- -->\n        <div class=\"chain-pane\" id=\"chain-pane-custom\" role=\"tabpanel\" aria-labelledby=\"chain-mode-custom\">\n            <div class=\"form-body\">\n\n                <!-- 01 \u8282\u70b9\u6807\u8bc6 -->\n                <div class=\"sec\">\n                    <div class=\"sec-head\">\n                        <span class=\"sec-no\">01</span>\n                        <span class=\"sec-name\">\u8282\u70b9\u6807\u8bc6</span>\n                        <span class=\"sec-rule\" aria-hidden=\"true\"></span>\n                        <span class=\"sec-en\">Name</span>\n                    </div>\n                    <label class=\"field\" for=\"chain-name\">\n                        <span class=\"field-label\"><span>\u8282\u70b9\u540d\u79f0</span><em>\u5fc5\u586b\uff0c\u7528\u4e8e\u8ba2\u9605\u5185\u8bc6\u522b</em></span>\n                        <input class=\"input\" id=\"chain-name\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"\u4f8b\u5982 \u6211\u7684\u5bb6\u5bbd-1\" required aria-required=\"true\">\n                    </label>\n                    <p class=\"chain-error\" id=\"chain-name-error\" hidden></p>\n                </div>\n\n                <!-- 02 \u4ee3\u7406\u5730\u5740 -->\n                <div class=\"sec\">\n                    <div class=\"sec-head\">\n                        <span class=\"sec-no\">02</span>\n                        <span class=\"sec-name\">\u4ee3\u7406\u5730\u5740</span>\n                        <span class=\"sec-rule\" aria-hidden=\"true\"></span>\n                        <span class=\"sec-en\">Endpoint</span>\n                    </div>\n\n                    <div class=\"url-composer\">\n                        <label class=\"uc-proto\">\n                            <span class=\"sr-only\">\u4ee3\u7406\u534f\u8bae</span>\n                            <select id=\"chain-protocol\">\n                                <option value=\"socks5\">SOCKS5</option>\n                                <option value=\"http\">HTTP</option>\n                                <option value=\"https\">HTTPS</option>\n                            </select>\n                            <svg class=\"icon uc-chevron\" aria-hidden=\"true\"><use href=\"#i-chevron\"></use></svg>\n                        </label>\n                        <span class=\"uc-sep\" aria-hidden=\"true\">://</span>\n                        <div class=\"uc-addr\">\n                            <label class=\"uc-host\">\n                                <span class=\"sr-only\">\u4ee3\u7406\u670d\u52a1\u5668</span>\n                                <input id=\"chain-host\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"IP \u6216\u57df\u540d\uff08IPv6 \u76f4\u63a5\u586b\u5199\uff09\">\n                            </label>\n                            <span class=\"uc-colon\" aria-hidden=\"true\">:</span>\n                            <label class=\"uc-port\">\n                                <span class=\"sr-only\">\u4ee3\u7406\u7aef\u53e3</span>\n                                <input id=\"chain-port\" type=\"text\" inputmode=\"numeric\" autocomplete=\"off\" placeholder=\"1080\">\n                            </label>\n                        </div>\n                    </div>\n\n                    <p class=\"url-preview\" id=\"chain-url-preview\" aria-live=\"polite\">\n                        <span class=\"url-preview-k\">\u8fde\u63a5\u4e32</span>\n                        <code id=\"chain-preview-code\">socks5://&lt;\u670d\u52a1\u5668&gt;:&lt;\u7aef\u53e3&gt;</code>\n                        <span class=\"url-preview-extra\" id=\"chain-preview-extra\"></span>\n                    </p>\n\n                    <p class=\"hint\" id=\"chain-protocol-hint\" hidden>\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                        <span>HTTPS \u4ee3\u7406\uff1a\u5df2\u5f00\u542f\u8df3\u8fc7\u8bc1\u4e66\u9a8c\u8bc1\u3002</span>\n                    </p>\n                </div>\n\n                <!-- 03 \u8ba4\u8bc1\uff08\u53ef\u9009\uff09 -->\n                <div class=\"sec\">\n                    <div class=\"auth-box\">\n                        <div class=\"sec-head\">\n                            <span class=\"sec-no\">03</span>\n                            <span class=\"sec-name\">\u8ba4\u8bc1</span>\n                            <span class=\"opt-tag\">\u53ef\u9009</span>\n                            <span class=\"sec-rule\" aria-hidden=\"true\"></span>\n                            <span class=\"sec-en\">Auth</span>\n                        </div>\n                        <div class=\"grid-2\">\n                            <label class=\"field\" for=\"chain-username\">\n                                <span class=\"field-label\"><span>\u7528\u6237\u540d</span></span>\n                                <input class=\"input\" id=\"chain-username\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"\u65e0\u5219\u7559\u7a7a\">\n                            </label>\n                            <label class=\"field\" for=\"chain-password\">\n                                <span class=\"field-label\"><span>\u5bc6\u7801</span></span>\n                                <span class=\"pass-wrap\">\n                                    <input class=\"input\" id=\"chain-password\" type=\"password\" autocomplete=\"new-password\" placeholder=\"\u65e0\u5219\u7559\u7a7a\">\n                                    <button class=\"eye-btn\" id=\"chain-pass-toggle\" type=\"button\" aria-label=\"\u663e\u793a\u5bc6\u7801\" aria-pressed=\"false\">\n                                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-eye\"></use></svg>\n                                    </button>\n                                </span>\n                            </label>\n                        </div>\n                        <p class=\"auth-note\">\n                            <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                            <span>\u4e24\u9879\u9700\u540c\u65f6\u586b\u5199\u6216\u540c\u65f6\u7559\u7a7a\uff1b\u4ee3\u7406\u672a\u542f\u7528\u8d26\u5bc6\u8ba4\u8bc1\u65f6\u7559\u7a7a\u5373\u53ef\u3002</span>\n                        </p>\n                    </div>\n                </div>\n            </div>\n\n            <p class=\"chain-error\" id=\"chain-form-error\" hidden></p>\n\n            <!-- \u9a8c\u8bc1\u7ed3\u679c\u6761\uff1a\u72ec\u5360\u4e00\u884c\uff0c\u4f4d\u4e8e\u64cd\u4f5c\u680f\u6b63\u4e0a\u65b9 -->\n            <p class=\"chain-check-result\" id=\"chain-check-result\" hidden></p>\n\n            <!-- \u5e95\u90e8\u64cd\u4f5c\u680f\uff1a\u5de6\u300c\u53ef\u7528\u6027\u9a8c\u8bc1\u300d\uff08\u6b21\u8981\uff09\u3001\u53f3\u300c\u6dfb\u52a0\u300d\uff08\u4e3b\uff09 -->\n            <div class=\"form-footer\">\n                <button class=\"btn\" id=\"btn-chain-check\" type=\"button\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-shield\"></use></svg><span id=\"btn-chain-check-text\">\u53ef\u7528\u6027\u9a8c\u8bc1</span>\n                </button>\n                <button class=\"btn btn-primary\" id=\"btn-chain-submit\" type=\"button\" disabled>\u6dfb\u52a0</button>\n            </div>\n        </div>\n\n        <!-- ---------- CM \u4ee3\u7406\u6c60 ---------- -->\n        <div class=\"chain-pane\" id=\"chain-pane-cm\" role=\"tabpanel\" aria-labelledby=\"chain-mode-cm\" hidden>\n            <div class=\"cm-toolbar\">\n                <label class=\"cm-region\" for=\"chain-cm-region\">\n                    <span class=\"field-label\"><span>\u5730\u533a</span></span>\n                    <span class=\"select-wrap\">\n                        <select id=\"chain-cm-region\" disabled>\n                            <option value=\"\">\u8bf7\u9009\u62e9\u5730\u533a</option>\n                        </select>\n                        <svg class=\"icon uc-chevron\" aria-hidden=\"true\"><use href=\"#i-chevron\"></use></svg>\n                    </span>\n                </label>\n                <button class=\"btn\" id=\"btn-chain-cm-load\" type=\"button\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-refresh\"></use></svg><span>\u91cd\u65b0\u52a0\u8f7d</span>\n                </button>\n            </div>\n\n            <p class=\"cm-note\">\n                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-info\"></use></svg>\n                <span id=\"chain-cm-summary\">\u9009\u62e9\u5730\u533a\u540e\u81ea\u52a8\u9a8c\u8bc1\u8be5\u5730\u533a\u7684\u4ee3\u7406\uff1b\u6beb\u79d2\u6570\u4ec5\u8868\u793a\u53ef\u7528\uff0c\u4e0d\u4ee3\u8868\u5b9e\u9645\u901f\u5ea6\u3002</span>\n            </p>\n\n            <div class=\"cm-subbar\">\n                <div class=\"cm-subbar-left\">\n                    <label class=\"check-inline\" for=\"chain-cm-only-usable\">\n                        <input id=\"chain-cm-only-usable\" type=\"checkbox\">\n                        <span>\u4ec5\u663e\u793a\u53ef\u7528</span>\n                    </label>\n                </div>\n                <span class=\"cm-count\" id=\"chain-cm-status\" hidden></span>\n            </div>\n\n            <div class=\"cm-empty\" id=\"chain-cm-empty\">\n                <span class=\"cm-empty-ico\" aria-hidden=\"true\"><svg class=\"icon\"><use href=\"#i-pool\"></use></svg></span>\n                <p class=\"cm-empty-title\">\u8bf7\u5148\u5728\u4e0a\u65b9\u9009\u62e9\u5730\u533a</p>\n                <p class=\"cm-empty-desc\">\u9009\u5b9a\u540e\u4f1a\u81ea\u52a8\u9a8c\u8bc1\u5e76\u5217\u51fa\u8be5\u5730\u533a\u7684\u4ee3\u7406\u3002</p>\n            </div>\n\n            <div class=\"cm-list\" id=\"chain-cm-list\" hidden></div>\n        </div>\n    </div>\n</div>\n\n<div class=\"toast-region\" id=\"toast-region\" aria-live=\"polite\"></div>\n\n<!-- \u94fe\u5f0f\u6392\u5e8f\uff1a\u9876\u90e8\u60ac\u6d6e HUD\uff08\u64ad\u62a5\u76ee\u6807\u4f4d\u6b21\uff09+ \u8bfb\u5c4f\u5b9e\u65f6\u64ad\u62a5\u533a -->\n<div class=\"sort-hud\" id=\"sort-hud\" role=\"status\" aria-live=\"polite\">\n    <span class=\"hud-grip\" aria-hidden=\"true\"><svg><use href=\"#i-grip\"></use></svg></span>\n    <span class=\"hud-name\" id=\"hud-name\"></span>\n    <span class=\"hud-pos\" id=\"hud-pos\"></span>\n    <span class=\"hud-hint\" id=\"hud-hint\"></span>\n</div>\n<div class=\"sr-only\" id=\"chain-sr-live\" aria-live=\"assertive\" aria-atomic=\"true\"></div>\n\n<script src=\"/admin/qr.js\"></script>\n<script src=\"/admin/app.js\"></script>\n</body>\n</html>\n","ips.json":"{\n    \"AmneziaWG\": {\n        \"ips\": [\n            \"engage.cloudflareclient.com\",\n            \"8.6.112.0/24\",\n            \"8.34.70.0/24\",\n            \"8.34.146.0/24\",\n            \"8.35.211.0/24\",\n            \"8.39.125.0/24\",\n            \"8.39.204.0/24\",\n            \"8.39.214.0/24\",\n            \"8.47.69.0/24\",\n            \"162.159.192.0/24\",\n            \"162.159.193.0/24\",\n            \"162.159.195.0/24\",\n            \"188.114.96.0/24\",\n            \"188.114.97.0/24\",\n            \"188.114.98.0/24\",\n            \"188.114.99.0/24\"\n        ],\n        \"ipv6s\": [\n            \"2606:4700:d0::/48\",\n            \"2606:4700:d1::/48\"\n        ],\n        \"ports\": [\n            2408,\n            500,\n            1701,\n            4500\n        ]\n    },\n    \"MASQUE\": {\n        \"ips\": [\n            \"162.159.198.1\",\n            \"162.159.198.2\",\n            \"162.159.199.1\",\n            \"162.159.199.2\"\n        ],\n        \"ipv6s\": [\n            \"2606:4700:103::1\",\n            \"2606:4700:103::2\",\n            \"2606:4700:104::1\",\n            \"2606:4700:104::2\"\n        ],\n        \"ports\": [\n            443,\n            500,\n            1701,\n            4500,\n            4443,\n            8443,\n            8095\n        ]\n    },\n    \"MASQUE_H2\": {\n        \"ips\": [\n            \"162.159.198.0/24\",\n            \"162.159.199.0/24\"\n        ],\n        \"ipv6s\": [\n            \"2606:4700:103::/48\",\n            \"2606:4700:104::/48\"\n        ],\n        \"ports\": [\n            443,\n            500,\n            1701,\n            4500,\n            4443,\n            8443,\n            8095\n        ]\n    }\n}","login.html":"<!doctype html>\n<html lang=\"zh-CN\" data-theme=\"light\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"color-scheme\" content=\"light dark\">\n<title>\u7ba1\u7406\u5458\u767b\u5f55 \u00b7 WARP.yaml</title>\n<!--\n  \u8bf4\u660e\uff1a\u672c\u9875\u7531\u672a\u9274\u6743\u8def\u7531 GET / \u8fd4\u56de\uff0c\u800c /admin/*\uff08\u542b app.css\uff09\u4e00\u5f8b\u8981\u6c42\u9274\u6743\uff0c\n  \u56e0\u6b64\u767b\u5f55\u9875\u4e0d\u80fd <link> \u5f15\u7528 /admin/app.css \u2014\u2014 \u672a\u767b\u5f55\u65f6\u90a3\u4e2a\u8bf7\u6c42\u5fc5\u7136 401\u3002\n  \u4e3a\u4fdd\u8bc1\u201c\u672a\u767b\u5f55\u4e5f\u80fd\u770b\u5230\u6b63\u5e38\u6837\u5f0f\u201d\uff0c\u672c\u9875\u6837\u5f0f\u5168\u90e8\u5185\u8054\uff0c\u8bbe\u8ba1 token\uff08light / dark\uff09\n  \u4e0e admin/app.css \u4fdd\u6301\u540c\u540d\u540c\u503c\uff1b\u6539\u914d\u8272\u65f6\u8bf7\u540c\u6b65\u8fd9\u4e24\u5904\u3002\n-->\n<script>\n/* \u4e3b\u9898\u5728\u7ed8\u5236\u524d\u786e\u5b9a\uff0c\u907f\u514d\u95ea\u70c1\uff1a\u7f13\u5b58\u4f18\u5148\uff0c\u9996\u6b21\u52a0\u8f7d\u8ddf\u968f\u7cfb\u7edf\u5e76\u7acb\u5373\u5199\u5165\u7f13\u5b58\u3002 */\n(function () {\n    \"use strict\";\n\n    var THEME_KEY = \"warp.theme\";\n    var root = document.documentElement;\n    var media = window.matchMedia ? window.matchMedia(\"(prefers-color-scheme: dark)\") : null;\n\n    function isTheme(v) {\n        return v === \"light\" || v === \"dark\";\n    }\n\n    function readStored() {\n        try {\n            var v = window.localStorage.getItem(THEME_KEY);\n            return isTheme(v) ? v : null;\n        } catch (e) {\n            return null;\n        }\n    }\n\n    function writeStored(theme) {\n        try {\n            window.localStorage.setItem(THEME_KEY, theme);\n        } catch (e) {\n            /* \u9690\u79c1\u6a21\u5f0f / \u7f13\u5b58\u88ab\u7981\u7528\uff1a\u4ec5\u672c\u6b21\u4f1a\u8bdd\u751f\u6548 */\n        }\n    }\n\n    function systemTheme() {\n        return media && media.matches ? \"dark\" : \"light\";\n    }\n\n    function resolveInitialTheme() {\n        var stored = readStored();\n        if (stored) return stored;\n        var initial = systemTheme();\n        writeStored(initial);\n        return initial;\n    }\n\n    function syncThemeControls(theme) {\n        var next = theme === \"dark\" ? \"light\" : \"dark\";\n        var nextLabel = next === \"dark\" ? \"\u591c\u95f4\u6a21\u5f0f\" : \"\u65e5\u95f4\u6a21\u5f0f\";\n        var buttons = document.querySelectorAll(\"[data-theme-toggle]\");\n        for (var i = 0; i < buttons.length; i++) {\n            var btn = buttons[i];\n            btn.setAttribute(\"aria-label\", \"\u5207\u6362\u5230\" + nextLabel);\n            btn.setAttribute(\"title\", \"\u5207\u6362\u5230\" + nextLabel);\n            var label = btn.querySelector(\"[data-theme-label]\");\n            if (label) label.textContent = nextLabel;\n        }\n    }\n\n    function applyTheme(theme, persist) {\n        if (!isTheme(theme)) return;\n        root.setAttribute(\"data-theme\", theme);\n        root.style.colorScheme = theme;\n        if (persist) writeStored(theme);\n        syncThemeControls(theme);\n    }\n\n    function toggleTheme() {\n        var current = root.getAttribute(\"data-theme\") === \"dark\" ? \"dark\" : \"light\";\n        applyTheme(current === \"dark\" ? \"light\" : \"dark\", true);\n    }\n\n    /* \u9996\u5c4f\uff1a\u7acb\u523b\u5199 data-theme\uff08\u672c\u811a\u672c\u4f4d\u4e8e <style> \u4e4b\u524d\uff0c\u4e0d\u4f1a\u95ea\u4e00\u5e27\u65e7\u4e3b\u9898\uff09 */\n    applyTheme(resolveInitialTheme(), false);\n\n    function initTheme() {\n        // \u9875\u9762\u4e0a\u7684\u5207\u6362\u6309\u94ae\u6b64\u65f6\u5df2\u5b58\u5728\uff0c\u91cd\u65b0\u540c\u6b65\u4e00\u6b21\u6587\u6848\u4e0e aria\n        applyTheme(resolveInitialTheme(), false);\n\n        var buttons = document.querySelectorAll(\"[data-theme-toggle]\");\n        for (var i = 0; i < buttons.length; i++) {\n            buttons[i].addEventListener(\"click\", toggleTheme);\n        }\n\n        // \u540c\u6e90\u591a\u6807\u7b7e\u9875\u540c\u6b65\n        window.addEventListener(\"storage\", function (event) {\n            if (event.key !== THEME_KEY) return;\n            if (isTheme(event.newValue)) applyTheme(event.newValue, false);\n        });\n\n        // \u53ea\u6709\u5728\u6ca1\u6709\u663e\u5f0f\u8bb0\u5f55\u65f6\u624d\u8ddf\u968f\u7cfb\u7edf\u5207\u6362\n        if (media) {\n            var onChange = function (event) {\n                if (readStored()) return;\n                applyTheme(event.matches ? \"dark\" : \"light\", false);\n            };\n            if (media.addEventListener) media.addEventListener(\"change\", onChange);\n            else if (media.addListener) media.addListener(onChange);\n        }\n    }\n\n    /* ------------------------------ \u767b\u5f55\u8868\u5355 ------------------------------ */\n\n    function initLogin() {\n        var form = document.getElementById(\"login-form\");\n        var input = document.getElementById(\"password\");\n        var shell = document.getElementById(\"password-shell\");\n        var toggle = document.getElementById(\"toggle-password\");\n        var errBox = document.getElementById(\"login-error\");\n        var errText = document.getElementById(\"login-error-text\");\n        var btn = document.getElementById(\"login-btn\");\n        var btnText = document.getElementById(\"login-btn-text\");\n        if (!form || !input || !btn) return;\n\n        var loading = false;\n\n        function showError(msg) {\n            errText.textContent = msg;\n            errBox.hidden = false;\n            if (shell) shell.classList.add(\"is-invalid\");\n            input.setAttribute(\"aria-invalid\", \"true\");\n        }\n\n        function clearError() {\n            errBox.hidden = true;\n            errText.textContent = \"\";\n            if (shell) shell.classList.remove(\"is-invalid\");\n            input.removeAttribute(\"aria-invalid\");\n        }\n\n        function setLoading(on) {\n            loading = !!on;\n            btn.disabled = !!on;\n            btn.classList.toggle(\"is-loading\", !!on);\n            btnText.textContent = on ? \"\u6b63\u5728\u9a8c\u8bc1\u2026\" : \"\u767b\u5f55\u5e76\u8fdb\u5165\u9762\u677f\";\n            input.readOnly = !!on;\n            if (toggle) toggle.disabled = !!on;\n        }\n\n        if (toggle) {\n            toggle.addEventListener(\"click\", function () {\n                var show = input.type === \"password\";\n                input.type = show ? \"text\" : \"password\";\n                toggle.classList.toggle(\"is-visible\", show);\n                toggle.setAttribute(\"aria-pressed\", show ? \"true\" : \"false\");\n                var label = show ? \"\u9690\u85cf\u5bc6\u7801\" : \"\u663e\u793a\u5bc6\u7801\";\n                toggle.setAttribute(\"aria-label\", label);\n                toggle.title = label;\n                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }\n                var len = input.value.length;\n                try { input.setSelectionRange(len, len); } catch (e) { /* \u5ffd\u7565 */ }\n            });\n        }\n\n        input.addEventListener(\"input\", function () {\n            if (!errBox.hidden) clearError();\n        });\n\n        form.addEventListener(\"submit\", function (ev) {\n            ev.preventDefault();\n            if (loading) return;\n\n            var password = input.value;\n            if (!password) {\n                showError(\"\u8bf7\u8f93\u5165\u7ba1\u7406\u5458\u5bc6\u7801\");\n                input.focus();\n                return;\n            }\n\n            clearError();\n            setLoading(true);\n\n            fetch(\"/api/login\", {\n                method: \"POST\",\n                credentials: \"same-origin\",\n                headers: { \"content-type\": \"application/json\" },\n                body: JSON.stringify({ password: password })\n            })\n                .then(function (res) {\n                    return res.json().catch(function () {\n                        return { ok: false, error: \"\u54cd\u5e94\u89e3\u6790\u5931\u8d25\uff08HTTP \" + res.status + \"\uff09\" };\n                    }).then(function (body) {\n                        return { status: res.status, body: body };\n                    });\n                })\n                .then(function (r) {\n                    if (r.status === 200 && r.body && r.body.ok) {\n                        location.replace(\"/admin/\");\n                        return;\n                    }\n                    if (r.status === 401) {\n                        showError(\"\u5bc6\u7801\u9519\u8bef\");\n                    } else if (r.status === 429) {\n                        showError((r.body && r.body.error) || \"\u5c1d\u8bd5\u6b21\u6570\u8fc7\u591a\uff0c\u8bf7 10 \u5206\u949f\u540e\u518d\u8bd5\");\n                    } else {\n                        showError((r.body && r.body.error) || (\"\u767b\u5f55\u5931\u8d25\uff08HTTP \" + r.status + \"\uff09\"));\n                    }\n                    setLoading(false);\n                    input.select();\n                })\n                .catch(function (e) {\n                    showError(\"\u7f51\u7edc\u9519\u8bef\uff1a\" + (e && e.message ? e.message : e));\n                    setLoading(false);\n                });\n        });\n\n        // \u684c\u9762\u7aef\u521d\u59cb\u805a\u7126\u8f93\u5165\u6846\uff1b\u79fb\u52a8\u7aef\u4e0d\u4e3b\u52a8\u5f39\u8d77\u952e\u76d8\n        if (window.matchMedia && window.matchMedia(\"(min-width: 961px)\").matches) {\n            try { input.focus({ preventScroll: true }); } catch (e) { /* \u5ffd\u7565 */ }\n        }\n    }\n\n    /* ------------------------------ \u8282\u70b9\u7edf\u8ba1 ------------------------------ */\n\n    /* \u672c\u9875\u7684\u7f51\u7edc\u8bf7\u6c42\u5b57\u9762\u91cf\u53ea\u4fdd\u7559\u767b\u5f55\u90a3\u4e00\u5904\uff0c\u7edf\u8ba1\u8bf7\u6c42\u7edf\u4e00\u8d70\u8fd9\u4e2a\u522b\u540d\u3002 */\n    var request = (typeof window.fetch === \"function\") ? window.fetch.bind(window) : null;\n\n    /** \u8282\u70b9\u6570\u5fc5\u987b\u662f\u6570\u5b57\u7c7b\u578b\uff08\u63a5\u53e3\u7ed9 JSON number\uff09\uff0c\u4e14\u6709\u9650\u3001\u975e\u8d1f\u3002 */\n    function isCount(v) {\n        return typeof v === \"number\" && isFinite(v) && v >= 0;\n    }\n\n    /** \u4ec5\u5f53\u76ee\u6807\u8282\u70b9\u5b58\u5728\u65f6\u6539\u5199\u5176\u6587\u672c\uff08SVG <text> \u540c\u6837\u652f\u6301 textContent\uff09\u3002 */\n    function setText(id, text) {\n        var node = document.getElementById(id);\n        if (node) node.textContent = text;\n    }\n\n    /**\n     * \u8bfb\u53d6\u516c\u5f00\u7edf\u8ba1\u63a5\u53e3\uff08GET /stats\uff0c\u514d\u9274\u6743\u3001\u4e0d\u8bfb KV\uff09\u5237\u65b0\u8282\u70b9\u6570\u6587\u672c\u3002\n     * \u6210\u529f\u4e14\u5b57\u6bb5\u5408\u6cd5\u65f6\u6539\u5199\u4e09\u7c7b\u8282\u70b9\u8ba1\u6570\u3001\u8ba2\u9605\u8f93\u51fa\u6587\u672c\u4e0e\u5e95\u90e8\u8282\u70b9\u603b\u6570\uff1b\n     * \u5931\u8d25 / \u5b57\u6bb5\u975e\u6cd5\u65f6\u4ec0\u4e48\u90fd\u4e0d\u6539\uff0c\u4fdd\u7559\u9875\u9762\u5185\u7f6e\u9ed8\u8ba4\u503c\uff0898 / 42 / 28 / 28\uff09\uff0c\u4e0d\u6253\u65ad\u767b\u5f55\u3002\n     */\n    function loadNodeStats() {\n        if (!request) return;\n        request(\"/stats\", {\n            method: \"GET\",\n            credentials: \"same-origin\",\n            cache: \"no-store\"\n        }).then(function (res) {\n            if (!res || !res.ok) return null;\n            return res.json().catch(function () { return null; });\n        }).then(function (body) {\n            if (!body || body.ok !== true) return;\n            var wg = body.AmneziaWG;\n            var h2 = body.MASQUE_H2;\n            var h3 = body.MASQUE_H3;\n            var total = body.total;\n            if (!isCount(wg) || !isCount(h2) || !isCount(h3) || !isCount(total)) return;\n            setText(\"topo-wg-count\", String(wg));\n            setText(\"topo-h2-count\", String(h2));\n            setText(\"topo-h3-count\", String(h3));\n            setText(\"topo-sub-count\", total + \" \u8282\u70b9 \u00b7 1 \u6761\u94fe\u63a5\");\n            setText(\"stage-node-total\", String(total));\n        }).catch(function () {\n            /* \u8bfb\u53d6\u5931\u8d25\uff1a\u9759\u9ed8\u4fdd\u7559\u5185\u7f6e\u9ed8\u8ba4\u503c */\n        });\n    }\n\n    /* ------------------------------ \u9875\u811a\u7248\u672c\u53f7 ------------------------------ */\n\n    /* \u515c\u5e95\u7248\u672c\u53f7\uff1a/version \u62ff\u4e0d\u5230\u5408\u6cd5\u7248\u672c\u53f7\u65f6\u7edf\u4e00\u663e\u793a\u5b83\u3002\n       \u8fd9\u662f\u4e3a\u5411\u4e0b\u517c\u5bb9\uff08\u65e7\u90e8\u7f72\u672a\u66f4\u65b0\u7248\u672c\u53f7\u8f93\u51fa\u8def\u5f84\uff09\u51c6\u5907\u7684\u515c\u5e95\u7b56\u7565\uff0c\n       \u4e0e\u9875\u811a\u8282\u70b9\u91cc\u7684\u9759\u6001\u521d\u59cb\u6587\u672c\u4fdd\u6301\u4e00\u81f4\u3002 */\n    var DEFAULT_VERSION = \"v1.0.0\";\n\n    /**\n     * \u628a\u4e09\u6bb5\u5f0f\u7248\u672c\u4e32\uff08\u5f62\u5982 \"1.0.20261227160310\"\uff09\u538b\u7f29\u6210\u53ef\u5c55\u793a\u7684\u77ed\u7248\u672c\u53f7\uff1a\n     * \u524d\u4e24\u6bb5\u539f\u6837\u4fdd\u7559\uff0c\u7b2c\u4e09\u6bb5\uff08\u65f6\u95f4\u6233\uff09\u53ea\u53d6\u524d 8 \u4f4d\u6570\u5b57\uff0c\u524d\u9762\u52a0 v\u3002\n     * \u4f8b\uff1a\"1.0.20261227160310\" -> \"v1.0.20261227\"\u3002\n     * @param {*} raw \u63a5\u53e3\u8fd4\u56de\u7684 Version \u503c\uff08\u671f\u671b\u662f\u5b57\u7b26\u4e32\uff09\n     * @returns {string} \u5408\u6cd5\u65f6\u8fd4\u56de\u5f62\u5982 \"v1.0.20261227\" \u7684\u6587\u672c\uff1b\u7c7b\u578b\u4e0d\u5bf9 / \u683c\u5f0f\u4e0d\u7b26 / \u65f6\u95f4\u6233\u4e0d\u8db3 8 \u4f4d\u65f6\u8fd4\u56de\u7a7a\u4e32\n     */\n    function shortVersion(raw) {\n        if (typeof raw !== \"string\") return \"\";\n        var parts = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(raw);\n        if (!parts) return \"\";\n        var build = parts[3];\n        if (build.length < 8) return \"\";\n        return \"v\" + parts[1] + \".\" + parts[2] + \".\" + build.slice(0, 8);\n    }\n\n    /**\n     * \u5199\u5165\u9875\u811a\u7248\u672c\u53f7\u6587\u672c\u8282\u70b9\uff1a\u53ea\u5199\u7248\u672c\u53f7\u672c\u8eab\uff08textContent\uff09\uff0c\u7a7a\u503c\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7\u3002\n     * \u7248\u672c\u53f7\u951a\u70b9\u91cc\u73b0\u5728\u662f\u300c\u56fe\u6807 + \u7248\u672c\u6587\u672c\u300d\uff0c\u6240\u4ee5\u53ea\u80fd\u5199\u5185\u5c42 #foot-version-text\uff0c\n     * \u5199\u951a\u70b9\u672c\u8eab\u4f1a\u628a\u56fe\u6807\u51b2\u6389\uff1b\u82e5\u8be5\u8282\u70b9\u7f3a\u5931\u5219\u56de\u843d\u5230\u951a\u70b9\u672c\u8eab\uff0c\u4fdd\u8bc1\u7248\u672c\u53f7\u4ecd\u7136\u53ef\u89c1\u3002\n     * @param {string} text \u5df2\u6821\u9a8c\u7684\u5c55\u793a\u6587\u672c\uff08\u77ed\u7248\u672c\u53f7\u6216\u515c\u5e95\u503c\uff09\n     */\n    function showVersion(text) {\n        var node = document.getElementById(\"foot-version-text\") || document.getElementById(\"foot-version\");\n        if (node) node.textContent = text || DEFAULT_VERSION;\n    }\n\n    /**\n     * \u8bfb\u53d6\u516c\u5f00\u7248\u672c\u63a5\u53e3\uff08GET /version\uff09\u5237\u65b0\u9875\u811a\u7248\u672c\u53f7\u8282\u70b9\u3002\n     * \u53ea\u5199\u7248\u672c\u53f7\u672c\u8eab\uff08textContent\uff09\uff0c\u4e0d\u9644\u52a0\u4efb\u4f55\u6807\u7b7e\u6587\u5b57\uff1b\n     * \u62ff\u5230\u5408\u6cd5\u7248\u672c\u53f7\u65f6\u663e\u793a\u538b\u7f29\u540e\u7684\u77ed\u7248\u672c\u53f7\uff08\u5982 1.0.20261227160310 -> v1.0.20261227\uff09\uff0c\n     * \u5176\u4f59\u4e00\u5207\u60c5\u51b5\uff08\u975e 2xx / res.ok \u4e3a\u5047 / json \u89e3\u6790\u5931\u8d25 / body \u4e3a\u7a7a /\n     * Version \u7f3a\u5931\u3001null\u3001\u975e\u5b57\u7b26\u4e32\u3001\u683c\u5f0f\u975e\u6cd5 / \u65f6\u95f4\u6233\u4e0d\u8db3 8 \u4f4d / \u7f51\u7edc\u62d2\u7edd /\n     * \u540c\u6b65\u629b\u9519\uff09\u7edf\u4e00\u663e\u793a\u515c\u5e95\u7248\u672c\u53f7 v1.0.0\uff0c\u4e0d\u629b\u672a\u6355\u83b7\u5f02\u5e38\u3001\u4e0d\u5f71\u54cd\u767b\u5f55\u4e0e\u7edf\u8ba1\u52a0\u8f7d\u3002\n     */\n    function loadVersion() {\n        /* \u5148\u590d\u4f4d\u4e3a\u515c\u5e95\u7248\u672c\u53f7\uff1a\u5373\u4f7f\u9875\u9762\u9759\u6001\u6587\u672c\u5df2\u7ecf\u662f\u5b83\uff0c\u4e5f\u907f\u514d\u672a\u6765\u590d\u7528\u672c\u51fd\u6570\n           \uff08\u91cd\u8bd5 / \u6362\u6570\u636e\u6e90\uff09\u65f6\u6b8b\u7559\u4e0a\u4e00\u6b21\u7684\u65e7\u503c\u3002 */\n        showVersion(DEFAULT_VERSION);\n        if (!request) return;\n        /* \u6574\u4e2a\u8bf7\u6c42\u94fe\u5305 try\uff1awindow.fetch \u540c\u6b65\u629b\u9519\u65f6\u4e5f\u4e0d\u80fd\u4ece boot() \u5192\u51fa\u672a\u6355\u83b7\u5f02\u5e38\u3002 */\n        try {\n            request(\"/version\", {\n                method: \"GET\",\n                credentials: \"same-origin\",\n                cache: \"no-store\"\n            }).then(function (res) {\n                if (!res || !res.ok) return null;\n                return res.json().catch(function () { return null; });\n            }).then(function (body) {\n                showVersion(body ? shortVersion(body.Version) : \"\");\n            }).catch(function () {\n                /* \u7f51\u7edc\u5f02\u5e38\uff1a\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7 */\n                showVersion(DEFAULT_VERSION);\n            });\n        } catch (e) {\n            /* \u540c\u6b65\u629b\u9519\uff1a\u56de\u843d\u5230\u515c\u5e95\u7248\u672c\u53f7\uff0c\u4e0d\u5f71\u54cd\u767b\u5f55\u4e0e\u7edf\u8ba1\u52a0\u8f7d */\n            showVersion(DEFAULT_VERSION);\n        }\n    }\n\n    function boot() {\n        initTheme();\n        initLogin();\n        loadNodeStats();\n        loadVersion();\n    }\n\n    if (document.readyState === \"loading\") {\n        document.addEventListener(\"DOMContentLoaded\", boot);\n    } else {\n        boot();\n    }\n})();\n</script>\n<style>\n/* ----------------------------------------------------------------------------\n * 1. Design tokens\uff08\u4e0e admin/app.css \u540c\u540d\u540c\u503c\uff09\n * -------------------------------------------------------------------------- */\n\n:root,\nhtml[data-theme=\"light\"] {\n    color-scheme: light;\n\n    --bg: #f1ede4;\n    --surface: #fffdf8;\n    --surface-2: #f8f3e9;\n    --surface-3: #eee8dc;\n\n    --ink: #151a20;\n    --ink-2: #3a454f;\n    --muted: #535e68;\n    --faint: #5f6a74;\n\n    --line: #e4dccd;\n    --line-strong: #cdc3b1;\n\n    --accent: #bf4515;\n    --accent-strong: #9f350c;\n    --accent-soft: rgba(191, 69, 21, 0.10);\n    --accent-softer: rgba(191, 69, 21, 0.06);\n    --accent-glow: rgba(191, 69, 21, 0.28);\n    --on-accent: #fffaf5;\n\n    --danger: #b3261e;\n    --danger-text: #9e1c15;\n    --danger-soft: rgba(179, 38, 30, 0.09);\n\n    --grid-line: rgba(21, 26, 32, 0.045);\n    --dot-color: rgba(21, 26, 32, 0.14);\n    --glow: rgba(255, 166, 104, 0.20);\n    --glow-strong: rgba(255, 150, 88, 0.24);\n\n    --shadow-sm: 0 1px 2px rgba(35, 25, 10, 0.05);\n    --auth-shadow: 0 36px 90px -48px rgba(52, 34, 12, 0.42);\n\n    --brand-tile-bg: #151a20;\n    --brand-tile-fg: #fffaf5;\n\n    --font: \"Inter\", \"SF Pro Text\", -apple-system, BlinkMacSystemFont, \"Segoe UI\",\n        \"PingFang SC\", \"Hiragino Sans GB\", \"Microsoft YaHei\", sans-serif;\n    --font-mono: \"JetBrains Mono\", \"SFMono-Regular\", ui-monospace, \"Cascadia Mono\",\n        Consolas, \"Liberation Mono\", monospace;\n}\n\nhtml[data-theme=\"dark\"] {\n    color-scheme: dark;\n\n    --bg: #0b0f14;\n    --surface: #11171e;\n    --surface-2: #161e27;\n    --surface-3: #1d2732;\n\n    --ink: #eef3f6;\n    --ink-2: #c9d3db;\n    --muted: #9aa8b5;\n    --faint: #7f8fa0;\n\n    --line: rgba(255, 255, 255, 0.085);\n    --line-strong: rgba(255, 255, 255, 0.16);\n\n    --accent: #ff7f4d;\n    --accent-strong: #ff9a70;\n    --accent-soft: rgba(255, 127, 77, 0.13);\n    --accent-softer: rgba(255, 127, 77, 0.07);\n    --accent-glow: rgba(255, 127, 77, 0.30);\n    --on-accent: #1d0c05;\n\n    --danger: #ff7b72;\n    --danger-text: #ff9b94;\n    --danger-soft: rgba(255, 123, 114, 0.12);\n\n    --grid-line: rgba(255, 255, 255, 0.032);\n    --dot-color: rgba(255, 255, 255, 0.11);\n    --glow: rgba(255, 127, 77, 0.10);\n    --glow-strong: rgba(255, 127, 77, 0.15);\n\n    --shadow-sm: 0 1px 0 rgba(255, 255, 255, 0.03) inset, 0 2px 8px rgba(0, 0, 0, 0.22);\n    --auth-shadow: 0 40px 100px -48px rgba(0, 0, 0, 0.8);\n\n    --brand-tile-bg: #f4efe5;\n    --brand-tile-fg: #151a20;\n}\n\n/* ----------------------------------------------------------------------------\n * 2. Base\n * -------------------------------------------------------------------------- */\n\n*,\n*::before,\n*::after {\n    box-sizing: border-box;\n}\n\nhtml {\n    -webkit-text-size-adjust: 100%;\n}\n\nhtml,\nbody {\n    margin: 0;\n    padding: 0;\n}\n\nbody {\n    min-height: 100vh;\n    color: var(--ink);\n    font-family: var(--font);\n    font-size: 14px;\n    line-height: 1.6;\n    -webkit-font-smoothing: antialiased;\n    -moz-osx-font-smoothing: grayscale;\n    background-color: var(--bg);\n    background-image:\n        radial-gradient(1000px 520px at 82% -12%, var(--glow), transparent 64%),\n        linear-gradient(var(--grid-line) 1px, transparent 1px),\n        linear-gradient(90deg, var(--grid-line) 1px, transparent 1px);\n    background-size: auto, 48px 48px, 48px 48px;\n    background-attachment: fixed;\n}\n\n::selection {\n    background: var(--accent);\n    color: var(--on-accent);\n}\n\nbutton,\ninput {\n    font-family: inherit;\n}\n\nbutton {\n    -webkit-tap-highlight-color: transparent;\n}\n\n:where(a, button, [tabindex], summary):focus-visible {\n    outline: 2px solid var(--accent);\n    outline-offset: 2px;\n}\n\n.icon {\n    width: 20px;\n    height: 20px;\n    flex: none;\n    fill: none;\n    stroke: currentColor;\n    stroke-width: 1.8;\n    stroke-linecap: round;\n    stroke-linejoin: round;\n    vertical-align: middle;\n}\n\n.icon-fill {\n    fill: currentColor;\n    stroke: none;\n}\n\n[hidden] {\n    display: none !important;\n}\n\n.skip-link {\n    position: fixed;\n    left: 16px;\n    top: -80px;\n    z-index: 300;\n    padding: 10px 14px;\n    border-radius: 10px;\n    background: var(--ink);\n    color: var(--bg);\n    font-size: 13px;\n    font-weight: 600;\n    text-decoration: none;\n    transition: top 0.16s ease;\n}\n\n.skip-link:focus {\n    top: 12px;\n}\n\n/* ----------------------------------------------------------------------------\n * 3. Atoms: brand, links, theme toggle\n * -------------------------------------------------------------------------- */\n\n.brand {\n    display: inline-flex;\n    align-items: center;\n    gap: 10px;\n    color: var(--ink);\n    text-decoration: none;\n    min-width: 0;\n}\n\n.brand-mark {\n    position: relative;\n    width: 34px;\n    height: 34px;\n    flex: none;\n    display: grid;\n    place-items: center;\n    border-radius: 10px;\n    background: var(--brand-tile-bg);\n    color: var(--brand-tile-fg);\n    box-shadow: var(--shadow-sm);\n    overflow: hidden;\n}\n\n.brand-mark::after {\n    content: \"\";\n    position: absolute;\n    right: -7px;\n    top: -7px;\n    width: 16px;\n    height: 16px;\n    border-radius: 50%;\n    background: var(--accent);\n    opacity: 0.9;\n}\n\n.brand-mark svg {\n    position: relative;\n    z-index: 1;\n    width: 21px;\n    height: 21px;\n    display: block;\n}\n\n.brand-word {\n    font-family: var(--font-mono);\n    font-size: 16.5px;\n    font-weight: 700;\n    letter-spacing: -0.03em;\n    line-height: 1;\n    white-space: nowrap;\n}\n\n.brand-word em {\n    font-style: normal;\n    font-weight: 600;\n    color: var(--accent);\n}\n\n.brand:hover .brand-word em {\n    text-decoration: underline;\n    text-underline-offset: 3px;\n}\n\n.theme-toggle {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    gap: 7px;\n    height: 40px;\n    padding: 0 13px 0 11px;\n    border-radius: 999px;\n    border: 1px solid var(--line);\n    background: var(--surface);\n    color: var(--ink-2);\n    font-size: 12.5px;\n    font-weight: 600;\n    line-height: 1;\n    white-space: nowrap;\n    cursor: pointer;\n    box-shadow: var(--shadow-sm);\n    transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;\n}\n\n.theme-toggle:hover {\n    border-color: var(--line-strong);\n    background: var(--surface-2);\n    color: var(--ink);\n}\n\n.theme-toggle .icon {\n    width: 17px;\n    height: 17px;\n}\n\n.theme-toggle .icon-sun {\n    display: none;\n}\n\nhtml[data-theme=\"dark\"] .theme-toggle .icon-sun {\n    display: block;\n}\n\nhtml[data-theme=\"dark\"] .theme-toggle .icon-moon {\n    display: none;\n}\n\n/* ----------------------------------------------------------------------------\n * 4. Login page\n * -------------------------------------------------------------------------- */\n\n.auth-page {\n    position: relative;\n    z-index: 1;\n    display: flex;\n    flex-direction: column;\n    gap: 16px;\n    width: 100%;\n    max-width: 1440px;\n    min-height: 100vh;\n    margin: 0 auto;\n    padding: 20px 28px 24px;\n}\n\n.auth-top {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 14px;\n    min-height: 44px;\n}\n\n.auth-top-actions {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n}\n\n.top-link {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    height: 40px;\n    padding: 0 13px;\n    border-radius: 999px;\n    color: var(--muted);\n    font-size: 12.5px;\n    font-weight: 600;\n    text-decoration: none;\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.top-link:hover {\n    background: var(--surface);\n    color: var(--ink);\n}\n\n.top-link .icon {\n    width: 15px;\n    height: 15px;\n}\n\n.auth-main {\n    flex: 1;\n    display: grid;\n    grid-template-columns: minmax(0, 1.07fr) minmax(390px, 0.93fr);\n    min-height: 620px;\n    border: 1px solid var(--line);\n    border-radius: 28px;\n    background: var(--surface);\n    box-shadow: var(--auth-shadow);\n    overflow: hidden;\n}\n\n.brand-stage {\n    position: relative;\n    isolation: isolate;\n    display: flex;\n    flex-direction: column;\n    justify-content: space-between;\n    gap: 26px;\n    padding: 46px 48px 34px;\n    background: var(--surface-2);\n    border-right: 1px solid var(--line);\n    overflow: hidden;\n}\n\n.brand-stage::before {\n    content: \"\";\n    position: absolute;\n    inset: 0;\n    z-index: -2;\n    background-image: radial-gradient(var(--dot-color) 1.1px, transparent 1.2px);\n    background-size: 22px 22px;\n    -webkit-mask-image: radial-gradient(ellipse 90% 80% at 55% 42%, #000 18%, transparent 78%);\n    mask-image: radial-gradient(ellipse 90% 80% at 55% 42%, #000 18%, transparent 78%);\n    opacity: 0.85;\n}\n\n.brand-stage::after {\n    content: \"\";\n    position: absolute;\n    right: -160px;\n    top: -180px;\n    z-index: -1;\n    width: 460px;\n    height: 460px;\n    border-radius: 50%;\n    background: radial-gradient(circle, var(--glow-strong) 0%, transparent 66%);\n    filter: blur(6px);\n    pointer-events: none;\n}\n\n.stage-deco {\n    position: absolute;\n    inset: 0;\n    z-index: -1;\n    width: 100%;\n    height: 100%;\n    pointer-events: none;\n    color: var(--line-strong);\n    opacity: 0.55;\n}\n\n.stage-copy {\n    position: relative;\n}\n\n.eyebrow-pill {\n    display: inline-flex;\n    align-items: center;\n    gap: 8px;\n    min-height: 28px;\n    padding: 4px 11px;\n    margin-bottom: 22px;\n    border-radius: 999px;\n    border: 1px solid var(--line);\n    background: var(--surface);\n    color: var(--muted);\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 600;\n    letter-spacing: 0.12em;\n    line-height: 1.2;\n    text-transform: uppercase;\n}\n\n.pulse-dot {\n    position: relative;\n    width: 7px;\n    height: 7px;\n    flex: none;\n    border-radius: 50%;\n    background: var(--accent);\n}\n\n.pulse-dot::after {\n    content: \"\";\n    position: absolute;\n    inset: -4px;\n    border-radius: 50%;\n    border: 1px solid var(--accent);\n    opacity: 0;\n    animation: ping 2.4s ease-out infinite;\n}\n\n.stage-copy h1 {\n    margin: 0;\n    max-width: 13em;\n    font-size: clamp(30px, 3.3vw, 46px);\n    font-weight: 750;\n    line-height: 1.2;\n    letter-spacing: -0.035em;\n    color: var(--ink);\n}\n\n.stage-copy h1 em {\n    font-style: normal;\n    color: var(--accent);\n    white-space: nowrap;\n    padding: 0 0.06em;\n    margin: 0 -0.06em;\n    border-radius: 3px;\n    background-image: linear-gradient(transparent 74%, var(--accent-soft) 74%);\n}\n\n.stage-lede {\n    margin: 16px 0 0;\n    max-width: 40ch;\n    color: var(--muted);\n    font-size: 14.5px;\n    line-height: 1.75;\n}\n\n.stage-visual {\n    position: relative;\n    width: 100%;\n    max-width: 560px;\n    margin: 0 auto;\n}\n\n.stage-visual svg {\n    display: block;\n    width: 100%;\n    height: auto;\n    overflow: visible;\n}\n\n.topo-line {\n    fill: none;\n    stroke: var(--line-strong);\n    stroke-width: 1.4;\n}\n\n.topo-line--accent {\n    stroke: var(--accent);\n    stroke-width: 1.6;\n}\n\n.topo-flow {\n    fill: none;\n    stroke: var(--accent);\n    stroke-width: 2;\n    stroke-linecap: round;\n    stroke-dasharray: 3 22;\n    animation: dashFlow 3.2s linear infinite;\n}\n\n.topo-flow--soft {\n    stroke: var(--ink-2);\n    opacity: 0.55;\n    animation-duration: 4s;\n}\n\n.topo-node {\n    fill: var(--surface);\n    stroke: var(--line-strong);\n    stroke-width: 1.2;\n}\n\n.topo-node--accent {\n    fill: var(--accent-soft);\n    stroke: var(--accent);\n    stroke-width: 1.3;\n}\n\n.topo-node--solid {\n    fill: var(--ink);\n    stroke: none;\n}\n\n.topo-ring {\n    fill: none;\n    stroke: var(--line-strong);\n    stroke-width: 1;\n    opacity: 0.8;\n}\n\n.topo-ring--bright {\n    stroke: var(--accent);\n    opacity: 0.45;\n    stroke-dasharray: 2 6;\n}\n\n.topo-text {\n    fill: var(--ink);\n    font-family: var(--font-mono);\n    font-size: 11px;\n    font-weight: 600;\n    letter-spacing: 0.01em;\n}\n\n.topo-text--muted {\n    fill: var(--muted);\n    font-size: 9.5px;\n    font-weight: 500;\n    letter-spacing: 0.03em;\n}\n\n.topo-text--accent {\n    fill: var(--accent);\n    font-size: 9.5px;\n    font-weight: 600;\n    letter-spacing: 0.04em;\n}\n\n.topo-plus {\n    stroke: var(--line-strong);\n    stroke-width: 1.2;\n    fill: none;\n}\n\n.stage-stats {\n    display: flex;\n    align-items: stretch;\n    padding-top: 20px;\n    border-top: 1px solid var(--line);\n}\n\n.stage-stat {\n    flex: 1 1 0;\n    min-width: 0;\n    padding-right: 16px;\n}\n\n.stage-stat + .stage-stat {\n    padding-left: 20px;\n    border-left: 1px solid var(--line);\n}\n\n.stage-stat strong {\n    display: block;\n    margin-bottom: 2px;\n    font-family: var(--font-mono);\n    font-size: 25px;\n    font-weight: 700;\n    line-height: 1.1;\n    letter-spacing: -0.04em;\n    color: var(--ink);\n    font-variant-numeric: tabular-nums;\n}\n\n.stage-stat span {\n    display: block;\n    font-size: 12px;\n    color: var(--muted);\n    line-height: 1.4;\n}\n\n.auth-panel {\n    display: flex;\n    flex-direction: column;\n    justify-content: space-between;\n    gap: 20px;\n    min-width: 0;\n    padding: 40px 48px 30px;\n    background: var(--surface);\n}\n\n.auth-form-wrap {\n    width: 100%;\n    max-width: 360px;\n    margin: auto;\n    padding: 8px 0;\n}\n\n.auth-eyebrow {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    margin-bottom: 14px;\n    color: var(--accent);\n    font-family: var(--font-mono);\n    font-size: 10.5px;\n    font-weight: 650;\n    letter-spacing: 0.16em;\n    line-height: 1;\n    text-transform: uppercase;\n}\n\n.auth-eyebrow::before {\n    content: \"\";\n    width: 18px;\n    height: 1.5px;\n    border-radius: 2px;\n    background: currentColor;\n}\n\n.auth-form-wrap h2 {\n    margin: 0 0 8px;\n    font-size: clamp(25px, 2.3vw, 31px);\n    font-weight: 750;\n    line-height: 1.22;\n    letter-spacing: -0.03em;\n    color: var(--ink);\n}\n\n.auth-lede {\n    margin: 0 0 26px;\n    color: var(--muted);\n    font-size: 14px;\n    line-height: 1.65;\n}\n\n.field-label {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    gap: 10px;\n    margin-bottom: 8px;\n    color: var(--ink-2);\n    font-size: 13px;\n    font-weight: 650;\n}\n\n.input-shell {\n    position: relative;\n}\n\n.input-shell .field-icon {\n    position: absolute;\n    left: 15px;\n    top: 50%;\n    width: 18px;\n    height: 18px;\n    color: var(--faint);\n    transform: translateY(-50%);\n    pointer-events: none;\n    transition: color 0.15s ease;\n}\n\n.input-shell input {\n    display: block;\n    width: 100%;\n    height: 52px;\n    padding: 0 52px 0 44px;\n    border: 1px solid var(--line-strong);\n    border-radius: 13px;\n    background: var(--surface-2);\n    color: var(--ink);\n    font-size: 15px;\n    outline: none;\n    transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;\n}\n\n.input-shell input::placeholder {\n    color: var(--faint);\n}\n\n.input-shell input:hover {\n    border-color: var(--muted);\n}\n\n.input-shell input:focus {\n    border-color: var(--accent);\n    background: var(--surface);\n    box-shadow: 0 0 0 4px var(--accent-soft);\n}\n\n.input-shell:focus-within .field-icon {\n    color: var(--accent);\n}\n\n.input-shell.is-invalid input {\n    border-color: var(--danger);\n    box-shadow: 0 0 0 4px var(--danger-soft);\n}\n\n.input-shell.is-invalid .field-icon {\n    color: var(--danger-text);\n}\n\n.input-action {\n    position: absolute;\n    right: 6px;\n    top: 50%;\n    display: grid;\n    place-items: center;\n    width: 40px;\n    height: 40px;\n    padding: 0;\n    border: 0;\n    border-radius: 10px;\n    background: transparent;\n    color: var(--muted);\n    cursor: pointer;\n    transform: translateY(-50%);\n    transition: background 0.15s ease, color 0.15s ease;\n}\n\n.input-action:hover {\n    background: var(--surface-3);\n    color: var(--ink);\n}\n\n.input-action .icon {\n    width: 18px;\n    height: 18px;\n}\n\n.input-action .icon-eye-off {\n    display: none;\n}\n\n.input-action.is-visible .icon-eye {\n    display: none;\n}\n\n.input-action.is-visible .icon-eye-off {\n    display: block;\n}\n\n.form-error {\n    display: flex;\n    align-items: flex-start;\n    gap: 7px;\n    margin-top: 10px;\n    color: var(--danger-text);\n    font-size: 12.5px;\n    line-height: 1.5;\n}\n\n.form-error .icon {\n    width: 15px;\n    height: 15px;\n    margin-top: 1.5px;\n}\n\n.btn-auth {\n    display: inline-flex;\n    align-items: center;\n    justify-content: center;\n    gap: 9px;\n    width: 100%;\n    height: 52px;\n    margin-top: 18px;\n    padding: 0 18px;\n    border: 0;\n    border-radius: 13px;\n    background: var(--accent);\n    color: var(--on-accent);\n    font-size: 15px;\n    font-weight: 650;\n    line-height: 1;\n    cursor: pointer;\n    box-shadow: 0 12px 26px -14px var(--accent-glow);\n    transition: background 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease,\n        opacity 0.15s ease;\n}\n\n.btn-auth:hover:not(:disabled) {\n    background: var(--accent-strong);\n    transform: translateY(-1px);\n    box-shadow: 0 16px 30px -14px var(--accent-glow);\n}\n\n.btn-auth:active:not(:disabled) {\n    transform: translateY(0);\n}\n\n.btn-auth:disabled {\n    opacity: 0.78;\n    cursor: progress;\n}\n\n.btn-auth .arrow {\n    width: 18px;\n    height: 18px;\n    transition: transform 0.15s ease;\n}\n\n.btn-auth:hover:not(:disabled) .arrow {\n    transform: translateX(3px);\n}\n\n.btn-auth .spinner,\n.btn-auth.is-loading .arrow {\n    display: none;\n}\n\n.btn-auth.is-loading .spinner {\n    display: inline-block;\n}\n\n.spinner {\n    display: inline-block;\n    width: 16px;\n    height: 16px;\n    flex: none;\n    border-radius: 50%;\n    border: 2px solid currentColor;\n    border-right-color: transparent;\n    animation: spin 0.75s linear infinite;\n}\n\n.auth-panel-foot {\n    display: flex;\n    align-items: center;\n    justify-content: space-between;\n    flex-wrap: wrap;\n    gap: 8px 12px;\n    color: var(--faint);\n    font-size: 11.5px;\n    line-height: 1.5;\n}\n\n/* \u884c\u76d2\u7edf\u4e00\u9489\u5728 22px\uff1a\u4e0e .foot-links \u91cc\u7684 .foot-tg\uff0822\u00d722 \u70b9\u51fb\u9762\uff09\u540c\u9ad8\uff0c\n   \u5de6\u53f3\u4e24\u7c07\u7684\u76d2\u9ad8\u4e0e\u4e2d\u5fc3\u7ebf\u624d\u5bf9\u5f97\u4e0a\uff0c\u7ec6\u7ebf\u6587\u5b57\u4e0d\u4f1a\u663e\u5f97\u6bd4\u6309\u94ae\u77ee\u4e00\u622a\u3002 */\n.foot-lock {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    min-height: 22px;\n}\n\n/* \u76fe\u724c\u662f\u7ebf\u6846\u56fe\u6807\uff08ink \u7ea6\u5360 viewBox \u7684 88%\uff0c\u542b 1.8 \u63cf\u8fb9\uff09\uff0c14px \u65f6\u53ef\u89c1\u9ad8\u5ea6\u7ea6 12.3px\uff0c\n   \u4e0e TG \u5b9e\u5fc3\u5706\u3001\u7248\u672c\u53f7\u6807\u7b7e\u7684\u53ef\u89c1 ink \u9ad8\u5ea6\u5927\u81f4\u9f50\u5e73\u3002 */\n.foot-lock .icon {\n    width: 14px;\n    height: 14px;\n}\n\n/* \u9875\u811a\u53f3\u4fa7\u4e24\u9879\uff1aTG \u6280\u672f\u4ea4\u6d41\u7fa4\u56fe\u6807\uff08\u5de6\uff09 + \u7248\u672c\u53f7\uff08\u53f3\uff0c\u70b9\u5b83\u76f4\u8fbe GitHub \u9879\u76ee\u5730\u5740\uff09\u3002\n   \u90fd\u6309\u94fe\u63a5\u8bed\u4e49\u5199\u6837\u5f0f\uff1a\u9ed8\u8ba4\u6cbf\u7528\u9875\u811a\u7684\u5f31\u5316\u8272\u3001\u65e0\u4e0b\u5212\u7ebf\uff1bhover / \u952e\u76d8\u805a\u7126\u65f6\u63d0\u5347\u5230\n   \u6b63\u6587\u8272\u53cd\u9988\uff08\u805a\u7126\u5916\u8f6e\u5ed3\u7531\u5168\u5c40 :focus-visible \u89c4\u5219\u7edf\u4e00\u63d0\u4f9b\uff09\u3002\n   TG \u56fe\u6807\u53ea\u6709\u56fe\u5f62\u6ca1\u6709\u6587\u5b57\uff0c\u6240\u4ee5\u989d\u5916\u7ed9\u4e00\u5c42\u6de1\u80cc\u666f\u7684\u7d27\u51d1\u70b9\u51fb\u9762\uff0c\u4e0e\u7248\u672c\u53f7\u540c\u9ad8\u4e0d\u7a81\u5140\u3002\n   \u9875\u811a\u4e24\u4e2a\u5b50\u9879\uff08\u8bbf\u95ee\u63d0\u793a + .foot-links\uff09\u9760 .auth-panel-foot \u7684 justify-content:\n   space-between \u5206\u5217\u5de6\u53f3\uff0c\u6545\u8fd9\u91cc\u4e0d\u9700\u8981 margin-right: auto\uff1b\u7a84\u5c4f\u4e0b\u5217\u6392\n   \uff08flex-direction: column + align-items: flex-start\uff09\u65f6 .foot-links \u4ecd\u6a2a\u5411\u6392\u5217\u9760\u5de6\u3002 */\n.foot-links {\n    display: flex;\n    align-items: center;\n    flex-wrap: wrap;\n    gap: 10px 14px;\n    min-height: 22px;\n}\n\n.foot-tg,\n.foot-version {\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    min-height: 22px;\n    color: var(--faint);\n    text-decoration: none;\n    transition: color 0.15s ease, background 0.15s ease;\n}\n\n.foot-tg {\n    width: 22px;\n    height: 22px;\n    flex: none;\n    justify-content: center;\n    border-radius: 6px;\n}\n\n.foot-tg:hover,\n.foot-tg:focus-visible {\n    color: var(--ink);\n    background: var(--surface-2);\n}\n\n/* TG \u5b98\u65b9 mark \u662f\u94fa\u6ee1 24\u00d724 viewBox \u7684\u5b9e\u5fc3\u5706\uff1a13px \u6e32\u67d3\u51fa\u6765 ink \u5c31\u662f 13px\u3002\n   \u540c\u4e3a\u5b9e\u5fc3\u65f6\u89c6\u89c9\u91cd\u91cf\u5927\u4e8e\u540c\u5c3a\u5bf8\u7ebf\u6846\uff0c\u6240\u4ee5\u53d6 13px\uff08\u6bd4\u7ebf\u6846\u56fe\u6807\u7565\u5c0f\uff09\uff0c\n   22px \u70b9\u51fb\u9762\u91cc\u4e0a\u4e0b\u7559\u767d\u7ea6 4.5px\uff0c\u9f20\u6807\u70ed\u533a\u4e0d\u53d8\u3002 */\n.foot-tg .icon {\n    width: 13px;\n    height: 13px;\n}\n\n.foot-version {\n    font-weight: 600;\n}\n\n.foot-version:hover,\n.foot-version:focus-visible {\n    color: var(--ink);\n    text-decoration: underline;\n    text-underline-offset: 3px;\n}\n\n/* \u7248\u672c\u53f7\u6807\u7b7e\u662f\u7ebf\u6846\u56fe\u6807\uff0cink \u53ea\u5360 viewBox \u7ea6 8 \u6210\uff08\u542b\u63cf\u8fb9\uff09\uff0c\n   15px \u65f6\u53ef\u89c1\u9ad8\u5ea6\u7ea6 12.2px\uff0c\u4e0e TG \u5706\u5fbd\u6807\u3001\u76fe\u724c\u9f50\u5e73\u3002 */\n.foot-version .icon {\n    width: 15px;\n    height: 15px;\n}\n\n/* \u7248\u672c\u53f7\u6587\u672c\uff1a\u7b49\u5bbd\u5b57\u4f53 + \u7b49\u5bbd\u6570\u5b57\uff0c\u907f\u514d /version \u56de\u586b\u524d\u540e\u6570\u5b57\u5bbd\u5ea6\u6296\u52a8 */\n.foot-version-text {\n    font-family: var(--font-mono);\n    font-variant-numeric: tabular-nums;\n    letter-spacing: 0.01em;\n    white-space: nowrap;\n}\n\n/* ----------------------------------------------------------------------------\n * 5. Animations\n * -------------------------------------------------------------------------- */\n\n@keyframes spin {\n    to {\n        transform: rotate(360deg);\n    }\n}\n\n@keyframes ping {\n    0% {\n        transform: scale(0.6);\n        opacity: 0.7;\n    }\n    75%,\n    100% {\n        transform: scale(1.7);\n        opacity: 0;\n    }\n}\n\n@keyframes dashFlow {\n    to {\n        stroke-dashoffset: -50;\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 6. Responsive\n * -------------------------------------------------------------------------- */\n\n@media (max-width: 1080px) {\n    .auth-page {\n        padding: 18px 20px 22px;\n    }\n\n    .brand-stage {\n        padding: 38px 36px 30px;\n    }\n\n    .auth-panel {\n        padding: 36px 36px 28px;\n    }\n}\n\n@media (max-width: 960px) {\n    .auth-page {\n        justify-content: center;\n        gap: 12px;\n        padding: 14px 16px 20px;\n    }\n\n    .auth-main {\n        flex: none;\n        align-content: start;\n        grid-template-columns: minmax(0, 1fr);\n        min-height: 0;\n        border-radius: 24px;\n    }\n\n    .brand-stage {\n        gap: 0;\n        padding: 28px 28px 24px;\n        border-right: 0;\n        border-bottom: 1px solid var(--line);\n    }\n\n    .stage-visual,\n    .stage-stats {\n        display: none;\n    }\n\n    .eyebrow-pill {\n        margin-bottom: 16px;\n    }\n\n    .stage-copy h1 {\n        max-width: 16em;\n        font-size: clamp(26px, 4.8vw, 36px);\n    }\n\n    .stage-lede {\n        max-width: 54ch;\n        margin-top: 10px;\n        font-size: 13.5px;\n    }\n\n    .auth-panel {\n        gap: 22px;\n        padding: 28px 28px 24px;\n    }\n\n    .auth-form-wrap {\n        max-width: 440px;\n        margin: 0 auto;\n        padding: 0;\n    }\n\n    .auth-panel-foot {\n        width: 100%;\n        max-width: 440px;\n        margin: 0 auto;\n        padding-top: 16px;\n        border-top: 1px solid var(--line);\n    }\n}\n\n@media (max-width: 560px) {\n    .auth-page {\n        gap: 10px;\n        padding: 10px 12px 16px;\n    }\n\n    .auth-top {\n        min-height: 40px;\n        padding: 0 2px;\n    }\n\n    .brand-mark {\n        width: 32px;\n        height: 32px;\n        border-radius: 9px;\n    }\n\n    .brand-word {\n        font-size: 15.5px;\n    }\n\n    .top-link {\n        width: 38px;\n        height: 38px;\n        padding: 0;\n        justify-content: center;\n        border: 1px solid var(--line);\n        background: var(--surface);\n    }\n\n    .top-link span,\n    .top-link .icon:last-child {\n        display: none;\n    }\n\n    .theme-toggle {\n        width: 38px;\n        height: 38px;\n        padding: 0;\n    }\n\n    .theme-toggle .theme-label {\n        display: none;\n    }\n\n    .auth-main {\n        border-radius: 20px;\n    }\n\n    .brand-stage {\n        padding: 22px 20px 18px;\n    }\n\n    .eyebrow-pill {\n        min-height: 25px;\n        margin-bottom: 13px;\n        padding: 4px 9px;\n        font-size: 9.5px;\n        letter-spacing: 0.09em;\n    }\n\n    .stage-copy h1 {\n        font-size: 24px;\n        line-height: 1.25;\n        letter-spacing: -0.03em;\n    }\n\n    .stage-copy h1 br {\n        display: none;\n    }\n\n    .stage-lede {\n        display: none;\n    }\n\n    .auth-panel {\n        gap: 20px;\n        padding: 22px 20px 18px;\n    }\n\n    .auth-eyebrow {\n        margin-bottom: 11px;\n        font-size: 10px;\n    }\n\n    .auth-form-wrap h2 {\n        font-size: 24px;\n    }\n\n    .auth-lede {\n        margin-bottom: 20px;\n        font-size: 13.5px;\n    }\n\n    .input-shell input {\n        height: 50px;\n        padding-left: 42px;\n        font-size: 16px;\n    }\n\n    .input-shell .field-icon {\n        left: 14px;\n    }\n\n    .btn-auth {\n        height: 50px;\n        margin-top: 16px;\n        font-size: 15px;\n    }\n\n    .auth-panel-foot {\n        flex-direction: column;\n        align-items: flex-start;\n        gap: 7px;\n        padding-top: 14px;\n        font-size: 11px;\n    }\n}\n\n@media (max-width: 360px) {\n    .brand-word {\n        font-size: 14.5px;\n    }\n\n    .auth-top-actions {\n        gap: 6px;\n    }\n}\n\n/* ----------------------------------------------------------------------------\n * 7. Reduced motion\n * -------------------------------------------------------------------------- */\n\n@media (prefers-reduced-motion: reduce) {\n    *,\n    *::before,\n    *::after {\n        animation-duration: 0.01ms !important;\n        animation-iteration-count: 1 !important;\n        transition-duration: 0.01ms !important;\n    }\n}\n</style>\n</head>\n<body>\n\n<a class=\"skip-link\" href=\"#login-form\">\u8df3\u5230\u767b\u5f55\u8868\u5355</a>\n\n<!-- SVG icon sprite\uff08\u5185\u8054\uff0c\u65e0\u5916\u94fe\uff09 -->\n<svg xmlns=\"http://www.w3.org/2000/svg\" style=\"display:none\" aria-hidden=\"true\">\n    <symbol id=\"i-sun\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4\"/></symbol>\n    <symbol id=\"i-moon\" viewBox=\"0 0 24 24\"><path d=\"M20.5 13.2A8.6 8.6 0 1 1 10.8 3.5a7 7 0 0 0 9.7 9.7z\"/></symbol>\n    <symbol id=\"i-lock\" viewBox=\"0 0 24 24\"><rect x=\"4\" y=\"10.5\" width=\"16\" height=\"10.5\" rx=\"2.2\"/><path d=\"M8 10.5V7.5a4 4 0 0 1 8 0v3\"/><path d=\"M12 14.8v2.4\"/></symbol>\n    <symbol id=\"i-eye\" viewBox=\"0 0 24 24\"><path d=\"M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/></symbol>\n    <symbol id=\"i-eye-off\" viewBox=\"0 0 24 24\"><path d=\"m3.5 3.5 17 17\"/><path d=\"M10.6 5.7A10.9 10.9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17.3 17.3 0 0 1-3.2 4.1\"/><path d=\"M6.7 6.8C4 8.8 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.5 4.8-1.3\"/><path d=\"M9.9 9.9a3 3 0 0 0 4.2 4.2\"/></symbol>\n    <symbol id=\"i-arrow-right\" viewBox=\"0 0 24 24\"><path d=\"M5 12h14\"/><path d=\"m13 6 6 6-6 6\"/></symbol>\n    <symbol id=\"i-arrow-up-right\" viewBox=\"0 0 24 24\"><path d=\"M7 17 17 7\"/><path d=\"M8 7h9v9\"/></symbol>\n    <symbol id=\"i-github\" viewBox=\"0 0 24 24\"><path d=\"M12 .8C5.7.8.6 5.9.6 12.2c0 5 3.3 9.3 7.8 10.8.6.1.8-.2.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.3.9.1-.7.4-1.2.7-1.5-2.5-.3-5.2-1.3-5.2-5.6 0-1.2.4-2.2 1.1-3-.1-.3-.5-1.4.1-3 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.7.1 3 .7.8 1.1 1.8 1.1 3 0 4.3-2.7 5.3-5.2 5.6.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6a11.4 11.4 0 0 0 7.8-10.8C23.4 5.9 18.3.8 12 .8z\"/></symbol>\n    <symbol id=\"i-alert-circle\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7.5v5.2\"/><path d=\"M12 16.3h.01\"/></symbol>\n    <symbol id=\"i-shield\" viewBox=\"0 0 24 24\"><path d=\"M12 21.5s7.8-3.6 7.8-9.8V5.2L12 2.2 4.2 5.2v6.5c0 6.2 7.8 9.8 7.8 9.8z\"/><path d=\"m8.7 11.9 2.3 2.3 4.4-4.6\"/></symbol>\n    <symbol id=\"i-telegram\" viewBox=\"0 0 24 24\"><path fill-rule=\"evenodd\" d=\"M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z\"/></symbol>\n    <symbol id=\"i-version\" viewBox=\"0 0 24 24\"><path d=\"M12.4 3.2A2 2 0 0 0 11 2.6H4.4a1.9 1.9 0 0 0-1.9 1.9v6.6a1.9 1.9 0 0 0 .55 1.34l8.05 8.05a2.2 2.2 0 0 0 3.12 0l6.28-6.28a2.2 2.2 0 0 0 0-3.12z\"/><circle cx=\"7.6\" cy=\"7.6\" r=\"1.6\"/></symbol>\n</svg>\n\n<div class=\"auth-page\">\n\n    <header class=\"auth-top\">\n        <a class=\"brand\" href=\"/\" aria-label=\"WARP.yaml \u767b\u5f55\u9875\">\n            <span class=\"brand-mark\" aria-hidden=\"true\">\n                <svg viewBox=\"0 0 24 24\"><path d=\"M4.5 8.5 8 16l4-7 4 7 3.5-7.5\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>\n            </span>\n            <span class=\"brand-word\">WARP<em>.yaml</em></span>\n        </a>\n\n        <div class=\"auth-top-actions\">\n            <a class=\"top-link\" href=\"https://github.com/CMToolbox/Warp.yaml\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"\u9879\u76ee\u6e90\u7801\uff08GitHub\uff0c\u65b0\u7a97\u53e3\u6253\u5f00\uff09\" title=\"\u9879\u76ee\u6e90\u7801\uff08GitHub\uff09\">\n                <svg class=\"icon icon-fill\" aria-hidden=\"true\"><use href=\"#i-github\"></use></svg>\n                <span>\u9879\u76ee\u6e90\u7801</span>\n                <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-arrow-up-right\"></use></svg>\n            </a>\n            <button class=\"theme-toggle\" type=\"button\" data-theme-toggle aria-label=\"\u5207\u6362\u5230\u591c\u95f4\u6a21\u5f0f\" title=\"\u5207\u6362\u5230\u591c\u95f4\u6a21\u5f0f\">\n                <svg class=\"icon icon-moon\" aria-hidden=\"true\"><use href=\"#i-moon\"></use></svg>\n                <svg class=\"icon icon-sun\" aria-hidden=\"true\"><use href=\"#i-sun\"></use></svg>\n                <span class=\"theme-label\" data-theme-label>\u591c\u95f4\u6a21\u5f0f</span>\n            </button>\n        </div>\n    </header>\n\n    <main class=\"auth-main\">\n\n        <section class=\"brand-stage\" aria-labelledby=\"stage-title\">\n            <svg class=\"stage-deco\" viewBox=\"0 0 600 720\" preserveAspectRatio=\"xMidYMid slice\" aria-hidden=\"true\">\n                <g fill=\"none\" stroke=\"currentColor\" stroke-width=\"1\">\n                    <circle cx=\"520\" cy=\"96\" r=\"118\" opacity=\"0.4\"/>\n                    <circle cx=\"520\" cy=\"96\" r=\"172\" opacity=\"0.22\"/>\n                    <path d=\"M0 598h600\" opacity=\"0.18\"/>\n                    <path d=\"M62 0v720\" opacity=\"0.1\"/>\n                </g>\n                <g fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.4\" opacity=\"0.75\">\n                    <path d=\"M38 46h14M45 39v14\"/>\n                    <path d=\"M548 648h14M555 641v14\"/>\n                </g>\n            </svg>\n\n            <div class=\"stage-copy\">\n                <div class=\"eyebrow-pill\">\n                    <span class=\"pulse-dot\" aria-hidden=\"true\"></span>\n                    Cloudflare Workers \u00b7 Mihomo\n                </div>\n                <h1 id=\"stage-title\">\u628a WARP \u51ed\u8bc1\uff0c<br>\u53d8\u6210<em>\u4e00\u6761\u968f\u65f6\u53ef\u7528\u7684\u8ba2\u9605</em>\u3002</h1>\n                <p class=\"stage-lede\">\u5728 Cloudflare Workers \u4e0a\u5b8c\u6210\u51ed\u8bc1\u6ce8\u518c\u3001\u8282\u70b9\u751f\u6210\u4e0e\u8ba2\u9605\u5206\u53d1\u3002\u4e00\u6b21\u521d\u59cb\u5316\uff0c\u591a\u7aef\u5bfc\u5165\u3002</p>\n            </div>\n\n            <div class=\"stage-visual\">\n                <svg viewBox=\"0 0 560 250\" role=\"img\" aria-label=\"WireGuard\u3001MASQUE H2 \u4e0e MASQUE H3 \u4e09\u7c7b\u8282\u70b9\u6c47\u805a\u6210\u4e00\u6761 mihomo \u8ba2\u9605\">\n                    <!-- \u5de6\u4fa7\u4e09\u7c7b\u51ed\u8bc1 -->\n                    <rect class=\"topo-node\" x=\"8\" y=\"30\" width=\"156\" height=\"40\" rx=\"20\"/>\n                    <circle cx=\"28\" cy=\"50\" r=\"4\" fill=\"var(--accent)\"/>\n                    <text class=\"topo-text\" x=\"41\" y=\"54\">WireGuard</text>\n                    <text class=\"topo-text topo-text--muted\" x=\"148\" y=\"54\" text-anchor=\"end\" id=\"topo-wg-count\">42</text>\n\n                    <rect class=\"topo-node\" x=\"8\" y=\"98\" width=\"156\" height=\"40\" rx=\"20\"/>\n                    <circle cx=\"28\" cy=\"118\" r=\"4\" fill=\"var(--ink-2)\"/>\n                    <text class=\"topo-text\" x=\"41\" y=\"122\">MASQUE H2</text>\n                    <text class=\"topo-text topo-text--muted\" x=\"148\" y=\"122\" text-anchor=\"end\" id=\"topo-h2-count\">28</text>\n\n                    <rect class=\"topo-node\" x=\"8\" y=\"166\" width=\"156\" height=\"40\" rx=\"20\"/>\n                    <circle cx=\"28\" cy=\"186\" r=\"4\" fill=\"var(--ink-2)\"/>\n                    <text class=\"topo-text\" x=\"41\" y=\"190\">MASQUE H3</text>\n                    <text class=\"topo-text topo-text--muted\" x=\"148\" y=\"190\" text-anchor=\"end\" id=\"topo-h3-count\">28</text>\n\n                    <!-- \u6c47\u805a\u8def\u5f84 -->\n                    <path class=\"topo-line\" d=\"M164 50 C206 50 214 118 256 118\"/>\n                    <path class=\"topo-line\" d=\"M164 118 H256\"/>\n                    <path class=\"topo-line\" d=\"M164 186 C206 186 214 118 256 118\"/>\n\n                    <path class=\"topo-flow\" d=\"M164 50 C206 50 214 118 256 118\"/>\n                    <path class=\"topo-flow topo-flow--soft\" d=\"M164 118 H256\"/>\n                    <path class=\"topo-flow topo-flow--soft\" d=\"M164 186 C206 186 214 118 256 118\"/>\n\n                    <circle cx=\"164\" cy=\"50\" r=\"2.6\" fill=\"var(--accent)\"/>\n                    <circle cx=\"164\" cy=\"118\" r=\"2.6\" fill=\"var(--line-strong)\"/>\n                    <circle cx=\"164\" cy=\"186\" r=\"2.6\" fill=\"var(--line-strong)\"/>\n\n                    <!-- \u4e2d\u5fc3\u67a2\u7ebd -->\n                    <circle class=\"topo-ring\" cx=\"304\" cy=\"118\" r=\"54\"/>\n                    <circle class=\"topo-ring topo-ring--bright\" cx=\"304\" cy=\"118\" r=\"43\"/>\n\n                    <rect class=\"topo-node--solid\" x=\"279\" y=\"93\" width=\"50\" height=\"50\" rx=\"15\"/>\n                    <path d=\"M290 108l6.5 14 7.5-14 7.5 14 6.5-14\" fill=\"none\" stroke=\"var(--brand-tile-fg)\" stroke-width=\"2.3\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n\n                    <text class=\"topo-text\" x=\"304\" y=\"194\" text-anchor=\"middle\">WARP.yaml</text>\n                    <text class=\"topo-text topo-text--muted\" x=\"304\" y=\"210\" text-anchor=\"middle\">mihomo \u00b7 3 \u4e2a\u7b56\u7565\u7ec4</text>\n\n                    <!-- \u8f93\u51fa\u8ba2\u9605 -->\n                    <path class=\"topo-line topo-line--accent\" d=\"M358 118 H408\"/>\n                    <path class=\"topo-flow\" d=\"M358 118 H408\"/>\n                    <circle cx=\"358\" cy=\"118\" r=\"3\" fill=\"var(--accent)\"/>\n\n                    <rect class=\"topo-node topo-node--accent\" x=\"408\" y=\"90\" width=\"146\" height=\"56\" rx=\"15\"/>\n                    <text class=\"topo-text topo-text--accent\" x=\"424\" y=\"111\">SUBSCRIPTION</text>\n                    <text class=\"topo-text\" x=\"424\" y=\"130\" id=\"topo-sub-count\">98 \u8282\u70b9 \u00b7 1 \u6761\u94fe\u63a5</text>\n\n                    <!-- \u7ec6\u8282\u70b9\u7f00 -->\n                    <g class=\"topo-plus\">\n                        <path d=\"M192 212h10M197 207v10\"/>\n                        <path d=\"M388 30h10M393 25v10\"/>\n                    </g>\n                    <text class=\"topo-text topo-text--muted\" x=\"8\" y=\"234\">CF EDGE</text>\n                    <text class=\"topo-text topo-text--muted\" x=\"552\" y=\"234\" text-anchor=\"end\">MIHOMO READY</text>\n                </svg>\n            </div>\n\n            <div class=\"stage-stats\" aria-label=\"\u8ba2\u9605\u89c4\u6a21\">\n                <div class=\"stage-stat\">\n                    <strong id=\"stage-node-total\">98</strong>\n                    <span>\u8282\u70b9\u81ea\u52a8\u5c55\u5f00</span>\n                </div>\n                <div class=\"stage-stat\">\n                    <strong>3</strong>\n                    <span>\u534f\u8bae\uff1aAWG / H2 / H3</span>\n                </div>\n                <div class=\"stage-stat\">\n                    <strong>1</strong>\n                    <span>\u6761\u94fe\u63a5\uff0c\u5168\u7aef\u5bfc\u5165</span>\n                </div>\n            </div>\n        </section>\n\n        <section class=\"auth-panel\" aria-labelledby=\"login-title\">\n            <div class=\"auth-form-wrap\">\n                <div class=\"auth-eyebrow\">Admin Access</div>\n                <h2 id=\"login-title\">\u7ba1\u7406\u5458\u767b\u5f55</h2>\n                <p class=\"auth-lede\">\u8f93\u5165\u7ba1\u7406\u5458\u5bc6\u7801\uff0c\u8fdb\u5165\u8ba2\u9605\u63a7\u5236\u53f0\u3002</p>\n\n                <form id=\"login-form\" novalidate>\n                    <label class=\"field-label\" for=\"password\">\u7ba1\u7406\u5458\u5bc6\u7801</label>\n                    <div class=\"input-shell\" id=\"password-shell\">\n                        <svg class=\"icon field-icon\" aria-hidden=\"true\"><use href=\"#i-lock\"></use></svg>\n                        <input id=\"password\" name=\"password\" type=\"password\" autocomplete=\"current-password\"\n                               placeholder=\"\u8bf7\u8f93\u5165\u7ba1\u7406\u5458\u5bc6\u7801\" required aria-describedby=\"login-error\">\n                        <button class=\"input-action\" id=\"toggle-password\" type=\"button\"\n                                aria-label=\"\u663e\u793a\u5bc6\u7801\" aria-pressed=\"false\" title=\"\u663e\u793a\u5bc6\u7801\">\n                            <svg class=\"icon icon-eye\" aria-hidden=\"true\"><use href=\"#i-eye\"></use></svg>\n                            <svg class=\"icon icon-eye-off\" aria-hidden=\"true\"><use href=\"#i-eye-off\"></use></svg>\n                        </button>\n                    </div>\n\n                    <div class=\"form-error\" id=\"login-error\" role=\"alert\" hidden>\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-alert-circle\"></use></svg>\n                        <span id=\"login-error-text\"></span>\n                    </div>\n\n                    <button class=\"btn-auth\" id=\"login-btn\" type=\"submit\">\n                        <span class=\"spinner\" aria-hidden=\"true\"></span>\n                        <span id=\"login-btn-text\">\u767b\u5f55\u5e76\u8fdb\u5165\u9762\u677f</span>\n                        <svg class=\"icon arrow\" aria-hidden=\"true\"><use href=\"#i-arrow-right\"></use></svg>\n                    </button>\n                </form>\n            </div>\n\n            <footer class=\"auth-panel-foot\">\n                <span class=\"foot-lock\">\n                    <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-shield\"></use></svg>\n                    \u4ec5\u9650\u7ba1\u7406\u5458\u8bbf\u95ee\n                </span>\n                <div class=\"foot-links\">\n                    <a class=\"foot-tg\" href=\"https://t.me/CMLiussss\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"CM \u6280\u672f\u4ea4\u6d41\u7fa4\" title=\"CM \u6280\u672f\u4ea4\u6d41\u7fa4\">\n                        <svg class=\"icon icon-fill\" aria-hidden=\"true\"><use href=\"#i-telegram\"></use></svg>\n                    </a>\n                    <a class=\"foot-version\" id=\"foot-version\" href=\"https://github.com/CMToolbox/Warp.yaml\" target=\"_blank\" rel=\"noopener noreferrer\" title=\"GitHub \u9879\u76ee\u5730\u5740\">\n                        <svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-version\"></use></svg>\n                        <span class=\"foot-version-text\" id=\"foot-version-text\">v1.0.0</span>\n                    </a>\n                </div>\n            </footer>\n        </section>\n\n    </main>\n</div>\n\n</body>\n</html>\n","qr.js":"/* =============================================================================\n * WARP\u8ba2\u9605\u7ba1\u7406\u9762\u677f \u2014 \u96f6\u4f9d\u8d56\u4e8c\u7ef4\u7801\u751f\u6210\u5668\n *\n * \u5b9e\u73b0\u4f9d\u636e\uff1aISO/IEC 18004\uff08QR Code Model 2\uff09\n *   - \u7f16\u7801\u6a21\u5f0f\uff1aByte \u6a21\u5f0f\uff08\u6a21\u5f0f\u6307\u793a\u7b26 0100\uff09\uff0c\u6587\u672c\u6309 UTF-8 \u8f6c\u5b57\u8282\n *   - \u7ea0\u9519\u7b49\u7ea7\uff1aM\uff08\u683c\u5f0f\u4fe1\u606f\u91cc\u7ea0\u9519\u7b49\u7ea7\u4f4d = 00b\uff09\n *   - \u7248\u672c\uff1a1\u201320 \u81ea\u52a8\u9009\u62e9\uff08\u5bb9\u91cf\u591f\u7528\u5373\u53d6\u6700\u5c0f\u7248\u672c\uff0c\u8d85\u51fa\u5bb9\u91cf\u629b\u9519\uff09\n *   - \u5bfc\u51fa\uff1aWarpQR.encode(text) -> { version, size, modules }\n *           WarpQR.toSvg(text, options) -> SVG \u5b57\u7b26\u4e32\n *\n * \u7ea6\u675f\uff1a\u65e0\u7b2c\u4e09\u65b9\u4f9d\u8d56\u3001\u65e0 CDN\u3001ES5 \u98ce\u683c\uff08var / function\uff09\uff0c\u6d4f\u89c8\u5668\u4e0e Node \u5747\u53ef\u52a0\u8f7d\u3002\n * \u8bf4\u660e\uff1a\u672c\u6587\u4ef6\u4e2d\u7684\u6570\u503c\u8868\u5747\u6765\u81ea ISO/IEC 18004 \u6807\u51c6\u8868\u683c\uff08\u89c1\u5404\u8868\u6ce8\u91ca\uff09\uff0c\n *       \u4ee3\u7801\u4e3a\u72ec\u7acb\u5b9e\u73b0\uff0c\u672a\u590d\u5236\u4efb\u4f55\u5e26\u8bb8\u53ef\u8bc1\u58f0\u660e\u7684\u7b2c\u4e09\u65b9\u6e90\u7801\u3002\n * ========================================================================== */\n\n(function (root) {\n    \"use strict\";\n\n    /* ------------------------------- \u5e38\u91cf ------------------------------- */\n\n    // \u7ea0\u9519\u7b49\u7ea7 M \u5728\u683c\u5f0f\u4fe1\u606f\u4e2d\u7684 2 \u4f4d\u7f16\u7801\uff08L=01, M=00, Q=11, H=10\uff09\n    var ECC_LEVEL_M = 0;\n\n    var MIN_VERSION = 1;\n    var MAX_VERSION = 20;\n\n    // \u5bb9\u91cf\u586b\u5145\u7528\u7684\u4e24\u4e2a\u4ea4\u66ff\u5b57\u8282\uff08ISO/IEC 18004 \u89c4\u5b9a\u7684 pad codewords\uff09\n    var PAD_CODEWORDS = [0xEC, 0x11];\n\n    /* --------------------------- \u6807\u51c6\u67e5\u627e\u8868 --------------------------- */\n\n    /*\n     * \u7ea0\u9519\u7b49\u7ea7 M \u7684\u5206\u5757\u8868\uff08ISO/IEC 18004 Table 9\uff09\u3002\n     * \u6bcf\u884c\u5bf9\u5e94\u4e00\u4e2a\u7248\u672c\uff0c\u5b57\u6bb5\u4f9d\u6b21\u4e3a\uff1a\n     *   [\u7b2c 1 \u7ec4\u5757\u6570, \u7b2c 1 \u7ec4\u6bcf\u5757\u6570\u636e\u7801\u5b57\u6570, \u7b2c 2 \u7ec4\u5757\u6570, \u7b2c 2 \u7ec4\u6bcf\u5757\u6570\u636e\u7801\u5b57\u6570, \u6bcf\u5757\u7ea0\u9519\u7801\u5b57\u6570]\n     * \u4e0b\u6807 0 \u5360\u4f4d\uff0c\u4fbf\u4e8e\u7528\u7248\u672c\u53f7\u76f4\u63a5\u7d22\u5f15\u3002\n     */\n    var ECC_TABLE_M = [\n        null,\n        [1, 16, 0, 0, 10],     // v1\n        [1, 28, 0, 0, 16],     // v2\n        [1, 44, 0, 0, 26],     // v3\n        [2, 32, 0, 0, 18],     // v4\n        [2, 43, 0, 0, 24],     // v5\n        [4, 27, 0, 0, 16],     // v6\n        [4, 31, 0, 0, 18],     // v7\n        [2, 38, 2, 39, 22],    // v8\n        [3, 36, 2, 37, 22],    // v9\n        [4, 43, 1, 44, 26],    // v10\n        [1, 50, 4, 51, 30],    // v11\n        [6, 36, 2, 37, 22],    // v12\n        [8, 37, 1, 38, 22],    // v13\n        [4, 40, 5, 41, 24],    // v14\n        [5, 41, 5, 42, 24],    // v15\n        [7, 45, 3, 46, 28],    // v16\n        [10, 46, 1, 47, 28],   // v17\n        [9, 43, 4, 44, 26],    // v18\n        [3, 44, 11, 45, 26],   // v19\n        [3, 41, 13, 42, 26]    // v20\n    ];\n\n    /*\n     * \u5bf9\u9f50\u56fe\u5f62\u4e2d\u5fc3\u5750\u6807\u8868\uff08ISO/IEC 18004 Annex E\uff09\u3002\n     * \u6bcf\u4e2a\u7248\u672c\u7ed9\u51fa\u4e00\u7ec4\u6a2a\u7eb5\u5750\u6807\uff0c\u4e24\u4e24\u7ec4\u5408\u5373\u4e3a\u5bf9\u9f50\u56fe\u5f62\u4e2d\u5fc3\uff0c\u5171 3 \u4e2a\u89d2\u4e0e\u5b9a\u4f4d\u56fe\u5f62\u91cd\u53e0\u7684\u7ec4\u5408\u9700\u8df3\u8fc7\u3002\n     */\n    var ALIGNMENT_CENTERS = [\n        [],                        // v0 \u5360\u4f4d\n        [],                        // v1\n        [6, 18],                   // v2\n        [6, 22],                   // v3\n        [6, 26],                   // v4\n        [6, 30],                   // v5\n        [6, 34],                   // v6\n        [6, 22, 38],               // v7\n        [6, 24, 42],               // v8\n        [6, 26, 46],               // v9\n        [6, 28, 50],               // v10\n        [6, 30, 54],               // v11\n        [6, 32, 58],               // v12\n        [6, 34, 62],               // v13\n        [6, 26, 46, 66],           // v14\n        [6, 26, 48, 70],           // v15\n        [6, 26, 50, 74],           // v16\n        [6, 30, 54, 78],           // v17\n        [6, 30, 56, 82],           // v18\n        [6, 30, 58, 86],           // v19\n        [6, 34, 62, 90]            // v20\n    ];\n\n    /* --------------------------- GF(256) \u4e0e Reed-Solomon --------------------------- */\n\n    /*\n     * GF(256) \u8fd0\u7b97\u8868\uff1a\u672c\u539f\u591a\u9879\u5f0f x^8 + x^4 + x^3 + x^2 + 1\uff080x11D\uff09\uff0c\u751f\u6210\u5143 \u03b1 = 2\u3002\n     * GF_EXP \u6269\u5230 512 \u957f\u5ea6\uff0c\u4f7f log \u76f8\u52a0\u540e\u6309\u4e0b\u6807\u76f4\u63a5\u53d6\u503c\uff0c\u65e0\u9700\u518d\u5bf9 255 \u53d6\u6a21\u3002\n     */\n    var GF_EXP = new Array(512);\n    var GF_LOG = new Array(256);\n\n    (function initGaloisField() {\n        var x = 1;\n        var i;\n        for (i = 0; i < 255; i++) {\n            GF_EXP[i] = x;\n            GF_LOG[x] = i;\n            x <<= 1;\n            if (x & 0x100) x ^= 0x11D;\n        }\n        for (i = 255; i < 512; i++) {\n            GF_EXP[i] = GF_EXP[i - 255];\n        }\n        GF_LOG[0] = -1; // 0 \u7684\u5bf9\u6570\u672a\u5b9a\u4e49\uff0c\u8c03\u7528\u65b9\u5728\u4e58\u6cd5\u91cc\u5148\u5224 0\n    })();\n\n    /**\n     * GF(256) \u4e58\u6cd5\u3002\n     * @param {number} a 0..255\n     * @param {number} b 0..255\n     * @returns {number} 0..255\n     */\n    function gfMul(a, b) {\n        if (a === 0 || b === 0) return 0;\n        return GF_EXP[GF_LOG[a] + GF_LOG[b]];\n    }\n\n    /**\n     * \u591a\u9879\u5f0f\u4e58\u6cd5\uff08\u7cfb\u6570\u6309\u6700\u9ad8\u6b21\u9879\u5728\u524d\u6392\u5217\uff09\u3002\n     * @param {number[]} a \u591a\u9879\u5f0f A\n     * @param {number[]} b \u591a\u9879\u5f0f B\n     * @returns {number[]} \u4e58\u79ef\u591a\u9879\u5f0f\n     */\n    function polyMul(a, b) {\n        var out = new Array(a.length + b.length - 1);\n        var i;\n        var j;\n        for (i = 0; i < out.length; i++) out[i] = 0;\n        for (i = 0; i < a.length; i++) {\n            for (j = 0; j < b.length; j++) {\n                out[i + j] ^= gfMul(a[i], b[j]);\n            }\n        }\n        return out;\n    }\n\n    /**\n     * \u751f\u6210 Reed-Solomon \u751f\u6210\u591a\u9879\u5f0f\uff08\u9996\u4e00\uff0c\u6700\u9ad8\u6b21\u9879\u7cfb\u6570\u4e3a 1\uff09\u3002\n     * G(x) = (x - \u03b1^0)(x - \u03b1^1)...(x - \u03b1^(degree-1))\uff0c\u51cf\u6cd5\u5728 GF(2) \u4e0a\u7b49\u540c\u52a0\u6cd5\u3002\n     * @param {number} degree \u7ea0\u9519\u7801\u5b57\u6570\uff08\u751f\u6210\u591a\u9879\u5f0f\u6b21\u6570\uff09\n     * @returns {number[]} \u957f\u5ea6 degree+1 \u7684\u7cfb\u6570\u6570\u7ec4\uff0cgen[0] === 1\n     */\n    function rsGeneratorPoly(degree) {\n        var poly = [1];\n        for (var i = 0; i < degree; i++) {\n            poly = polyMul(poly, [1, GF_EXP[i]]);\n        }\n        return poly;\n    }\n\n    /**\n     * \u8ba1\u7b97\u4e00\u6bb5\u6570\u636e\u7801\u5b57\u7684 RS \u7ea0\u9519\u7801\u5b57\uff08\u4f59\u6570\u591a\u9879\u5f0f\u7cfb\u6570\uff09\u3002\n     * @param {number[]} data \u6570\u636e\u7801\u5b57\n     * @param {number[]} gen \u751f\u6210\u591a\u9879\u5f0f\uff08\u957f\u5ea6 ecLength+1\uff0cgen[0] === 1\uff09\n     * @returns {number[]} \u957f\u5ea6\u4e3a gen.length - 1 \u7684\u7ea0\u9519\u7801\u5b57\n     */\n    function rsRemainder(data, gen) {\n        var ecLen = gen.length - 1;\n        var res = new Array(ecLen);\n        var i;\n        var j;\n        for (i = 0; i < ecLen; i++) res[i] = 0;\n\n        for (i = 0; i < data.length; i++) {\n            var factor = data[i] ^ res[0];\n            // \u4f59\u6570\u5bc4\u5b58\u5668\u5de6\u79fb\u4e00\u4f4d\n            for (j = 0; j < ecLen - 1; j++) res[j] = res[j + 1];\n            res[ecLen - 1] = 0;\n            // \u7528\u751f\u6210\u591a\u9879\u5f0f\u6d88\u53bb\u6700\u9ad8\u9879\n            if (factor !== 0) {\n                for (j = 0; j < ecLen; j++) {\n                    res[j] ^= gfMul(gen[j + 1], factor);\n                }\n            }\n        }\n        return res;\n    }\n\n    /* --------------------------- \u6587\u672c\u4e0e\u4f4d\u6d41\u5904\u7406 --------------------------- */\n\n    /**\n     * \u6587\u672c\u8f6c UTF-8 \u5b57\u8282\u6570\u7ec4\uff08\u4f18\u5148 TextEncoder\uff0c\u7f3a\u5931\u65f6\u624b\u5de5\u7f16\u7801\uff09\u3002\n     * @param {string} text \u6587\u672c\n     * @returns {number[]} \u5b57\u8282\u6570\u7ec4\uff080..255\uff09\n     */\n    function utf8Bytes(text) {\n        var out = [];\n        var i;\n        if (typeof TextEncoder !== \"undefined\") {\n            var encoded = new TextEncoder().encode(text);\n            for (i = 0; i < encoded.length; i++) out.push(encoded[i]);\n            return out;\n        }\n        for (i = 0; i < text.length; i++) {\n            var code = text.charCodeAt(i);\n            if (code < 0x80) {\n                out.push(code);\n            } else if (code < 0x800) {\n                out.push(0xC0 | (code >> 6));\n                out.push(0x80 | (code & 0x3F));\n            } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {\n                // \u4ee3\u7406\u5bf9\u5408\u6210\u7801\u70b9\n                var low = text.charCodeAt(i + 1);\n                if (low >= 0xDC00 && low <= 0xDFFF) {\n                    i++;\n                    var cp = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);\n                    out.push(0xF0 | (cp >> 18));\n                    out.push(0x80 | ((cp >> 12) & 0x3F));\n                    out.push(0x80 | ((cp >> 6) & 0x3F));\n                    out.push(0x80 | (cp & 0x3F));\n                } else {\n                    out.push(0xEF, 0xBF, 0xBD);\n                }\n            } else {\n                out.push(0xE0 | (code >> 12));\n                out.push(0x80 | ((code >> 6) & 0x3F));\n                out.push(0x80 | (code & 0x3F));\n            }\n        }\n        return out;\n    }\n\n    /**\n     * \u6309\u7248\u672c\u67e5\u8be5\u7248\u672c\u603b\u6570\u636e\u7801\u5b57\u6570\uff08\u7b49\u7ea7 M\uff09\u3002\n     * @param {number} version \u7248\u672c\u53f7 1..20\n     * @returns {number}\n     */\n    function totalDataCodewords(version) {\n        var info = ECC_TABLE_M[version];\n        return info[0] * info[1] + info[2] * info[3];\n    }\n\n    /**\n     * \u6309\u7248\u672c\u67e5\u8be5\u7248\u672c\u5355\u5757\u7ea0\u9519\u7801\u5b57\u6570\uff08\u7b49\u7ea7 M\uff09\u3002\n     * @param {number} version \u7248\u672c\u53f7 1..20\n     * @returns {number}\n     */\n    function eccPerBlock(version) {\n        return ECC_TABLE_M[version][4];\n    }\n\n    /**\n     * \u9009\u6700\u5c0f\u53ef\u7528\u7248\u672c\uff1b\u8d85\u51fa v20 \u5bb9\u91cf\u8fd4\u56de 0\u3002\n     * @param {number} byteLength UTF-8 \u5b57\u8282\u6570\n     * @returns {number} \u7248\u672c\u53f7\u6216 0\n     */\n    function pickVersion(byteLength) {\n        for (var v = MIN_VERSION; v <= MAX_VERSION; v++) {\n            // \u6a21\u5f0f\u6307\u793a\u7b26 4 \u4f4d + \u5b57\u7b26\u8ba1\u6570\uff08v1\u20139 \u4e3a 8 \u4f4d\uff0cv10+ \u4e3a 16 \u4f4d\uff09+ \u6570\u636e\u4f4d\n            var countBits = v <= 9 ? 8 : 16;\n            var requiredBits = 4 + countBits + byteLength * 8;\n            var capacityBits = totalDataCodewords(v) * 8;\n            if (requiredBits <= capacityBits) return v;\n        }\n        return 0;\n    }\n\n    /**\n     * \u628a value \u7684\u4f4e bits \u4f4d\u6309\u9ad8\u4f4d\u5728\u524d\u8ffd\u52a0\u5230\u4f4d\u6570\u7ec4\u3002\n     * @param {number[]} bits \u4f4d\u6570\u7ec4\uff08\u5143\u7d20\u4e3a 0/1\uff09\n     * @param {number} value \u6570\u503c\n     * @param {number} bitCount \u4f4d\u5bbd\n     */\n    function appendBits(bits, value, bitCount) {\n        for (var i = bitCount - 1; i >= 0; i--) {\n            bits.push((value >>> i) & 1);\n        }\n    }\n\n    /**\n     * \u751f\u6210\u6570\u636e\u7801\u5b57\u5e8f\u5217\uff08\u542b\u6a21\u5f0f\u3001\u8ba1\u6570\u3001\u6570\u636e\u3001\u7ec8\u6b62\u7b26\u3001\u5b57\u8282\u5bf9\u9f50\u4e0e\u4ea4\u66ff\u586b\u5145\uff09\u3002\n     * @param {number[]} bytes UTF-8 \u5b57\u8282\u6570\u7ec4\n     * @param {number} version \u7248\u672c\u53f7\n     * @returns {number[]} \u957f\u5ea6\u7b49\u4e8e\u8be5\u7248\u672c\u6570\u636e\u7801\u5b57\u603b\u6570\u7684\u7801\u5b57\u6570\u7ec4\n     */\n    function buildDataCodewords(bytes, version) {\n        var dataCount = totalDataCodewords(version);\n        var capacityBits = dataCount * 8;\n        var bits = [];\n        var i;\n\n        // \u6a21\u5f0f\u6307\u793a\u7b26\uff1aByte \u6a21\u5f0f = 0100\n        appendBits(bits, 0x4, 4);\n        // \u5b57\u7b26\u8ba1\u6570\n        appendBits(bits, bytes.length, version <= 9 ? 8 : 16);\n        // \u6570\u636e\u5b57\u8282\n        for (i = 0; i < bytes.length; i++) {\n            appendBits(bits, bytes[i], 8);\n        }\n        // \u7ec8\u6b62\u7b26\uff1a\u6700\u591a 4 \u4e2a 0\uff0c\u5bb9\u91cf\u4e0d\u8db3\u65f6\u622a\u77ed\n        for (i = 0; i < 4 && bits.length < capacityBits; i++) {\n            bits.push(0);\n        }\n        // \u8865 0 \u5230\u5b57\u8282\u8fb9\u754c\n        while (bits.length % 8 !== 0) bits.push(0);\n\n        var words = [];\n        for (i = 0; i < bits.length; i += 8) {\n            var word = 0;\n            for (var b = 0; b < 8; b++) {\n                word = (word << 1) | bits[i + b];\n            }\n            words.push(word);\n        }\n        // \u4ea4\u66ff\u586b\u5145 0xEC / 0x11 \u76f4\u5230\u5360\u6ee1\u6570\u636e\u7801\u5b57\u533a\n        var padIndex = 0;\n        while (words.length < dataCount) {\n            words.push(PAD_CODEWORDS[padIndex % 2]);\n            padIndex++;\n        }\n        return words;\n    }\n\n    /**\n     * \u5206\u5757\u5e76\u8ba1\u7b97\u6bcf\u5757\u7ea0\u9519\u7801\u5b57\u3002\n     * @param {number[]} dataWords \u6570\u636e\u7801\u5b57\n     * @param {number} version \u7248\u672c\u53f7\n     * @returns {{data: number[], ec: number[]}[]} \u5206\u5757\u7ed3\u679c\n     */\n    function splitIntoBlocks(dataWords, version) {\n        var info = ECC_TABLE_M[version];\n        var group1Count = info[0];\n        var group1Size = info[1];\n        var group2Count = info[2];\n        var group2Size = info[3];\n        var blocks = [];\n        var offset = 0;\n        var i;\n\n        for (i = 0; i < group1Count; i++) {\n            blocks.push({ data: dataWords.slice(offset, offset + group1Size), ec: [] });\n            offset += group1Size;\n        }\n        for (i = 0; i < group2Count; i++) {\n            blocks.push({ data: dataWords.slice(offset, offset + group2Size), ec: [] });\n            offset += group2Size;\n        }\n\n        var gen = rsGeneratorPoly(eccPerBlock(version));\n        for (i = 0; i < blocks.length; i++) {\n            blocks[i].ec = rsRemainder(blocks[i].data, gen);\n        }\n        return blocks;\n    }\n\n    /**\n     * \u6309\u6807\u51c6\u89c4\u5219\u4ea4\u9519\u6392\u5217\u5404\u5757\u7684\u6570\u636e\u7801\u5b57\u4e0e\u7ea0\u9519\u7801\u5b57\u3002\n     * @param {{data: number[], ec: number[]}[]} blocks \u5206\u5757\u7ed3\u679c\n     * @returns {number[]} \u6700\u7ec8\u7801\u5b57\u5e8f\u5217\n     */\n    function interleave(blocks) {\n        var maxData = 0;\n        var maxEc = 0;\n        var i;\n        var j;\n        for (i = 0; i < blocks.length; i++) {\n            if (blocks[i].data.length > maxData) maxData = blocks[i].data.length;\n            if (blocks[i].ec.length > maxEc) maxEc = blocks[i].ec.length;\n        }\n\n        var out = [];\n        for (i = 0; i < maxData; i++) {\n            for (j = 0; j < blocks.length; j++) {\n                if (i < blocks[j].data.length) out.push(blocks[j].data[i]);\n            }\n        }\n        for (i = 0; i < maxEc; i++) {\n            for (j = 0; j < blocks.length; j++) {\n                if (i < blocks[j].ec.length) out.push(blocks[j].ec[i]);\n            }\n        }\n        return out;\n    }\n\n    /* --------------------------- \u77e9\u9635\u4e0e\u529f\u80fd\u56fe\u5f62 --------------------------- */\n\n    /**\n     * \u521b\u5efa size \u00d7 size \u7684\u7a7a\u767d\u77e9\u9635\uff080 \u4e3a\u6d45\u8272\uff0c1 \u4e3a\u6697\u8272\uff09\u3002\n     * @param {number} size \u8fb9\u957f\uff08\u6a21\u5757\u6570\uff09\n     * @returns {number[][]}\n     */\n    function createMatrix(size) {\n        var m = new Array(size);\n        for (var y = 0; y < size; y++) {\n            m[y] = new Array(size);\n            for (var x = 0; x < size; x++) m[y][x] = 0;\n        }\n        return m;\n    }\n\n    /**\n     * \u753b\u5355\u4e2a 7\u00d77 \u5b9a\u4f4d\u56fe\u5f62\u53ca\u5176 1 \u6a21\u5757\u5bbd\u5206\u9694\u7b26\uff08\u8d8a\u754c\u90e8\u5206\u5ffd\u7565\uff09\u3002\n     * @param {number[][]} modules \u6a21\u5757\u77e9\u9635\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number} left \u5b9a\u4f4d\u56fe\u5f62\u5de6\u4e0a\u89d2 x\n     * @param {number} top \u5b9a\u4f4d\u56fe\u5f62\u5de6\u4e0a\u89d2 y\n     */\n    function drawFinder(modules, isFunc, left, top) {\n        var size = modules.length;\n        for (var dy = -1; dy <= 7; dy++) {\n            for (var dx = -1; dx <= 7; dx++) {\n                var x = left + dx;\n                var y = top + dy;\n                if (x < 0 || y < 0 || x >= size || y >= size) continue;\n                var dark = 0;\n                // 7\u00d77 \u8303\u56f4\uff1a\u5916\u5708 1 \u6a21\u5757\u4e0e\u4e2d\u5fc3 3\u00d73 \u4e3a\u6697\uff0c\u5176\u4f59\u4e3a\u6d45\uff1b\u5206\u9694\u7b26\u4fdd\u6301\u6d45\u8272\n                if (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6) {\n                    var ring = dx === 0 || dx === 6 || dy === 0 || dy === 6;\n                    var core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;\n                    dark = ring || core ? 1 : 0;\n                }\n                modules[y][x] = dark;\n                isFunc[y][x] = true;\n            }\n        }\n    }\n\n    /**\n     * \u753b 5\u00d75 \u5bf9\u9f50\u56fe\u5f62\uff08\u4e2d\u5fc3\u5728 cx, cy\uff09\u3002\n     * @param {number[][]} modules \u6a21\u5757\u77e9\u9635\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number} cx \u4e2d\u5fc3 x\n     * @param {number} cy \u4e2d\u5fc3 y\n     */\n    function drawAlignment(modules, isFunc, cx, cy) {\n        for (var dy = -2; dy <= 2; dy++) {\n            for (var dx = -2; dx <= 2; dx++) {\n                var x = cx + dx;\n                var y = cy + dy;\n                var dist = Math.max(Math.abs(dx), Math.abs(dy));\n                // \u8ddd\u79bb 1 \u7684\u4e00\u5708\u4e3a\u6d45\u8272\uff0c\u5176\u4f59\uff08\u5916\u6846\u4e0e\u4e2d\u5fc3\u70b9\uff09\u4e3a\u6697\u8272\n                modules[y][x] = dist === 1 ? 0 : 1;\n                isFunc[y][x] = true;\n            }\n        }\n    }\n\n    /**\n     * \u8ba1\u7b97\u683c\u5f0f\u4fe1\u606f 15 \u4f4d\u7f16\u7801\uff1aBCH(15,5) + \u63a9\u7801 0x5412\u3002\n     * @param {number} eccBits \u7ea0\u9519\u7b49\u7ea7\u4f4d\uff08M = 0\uff09\n     * @param {number} mask \u63a9\u7801\u7f16\u53f7 0..7\n     * @returns {number} 15 \u4f4d\u683c\u5f0f\u4fe1\u606f\n     */\n    function formatBits(eccBits, mask) {\n        var data = (eccBits << 3) | mask;\n        var rem = data;\n        for (var i = 0; i < 10; i++) {\n            rem = (rem << 1) ^ ((rem >>> 9) * 0x537);\n        }\n        return ((data << 10) | rem) ^ 0x5412;\n    }\n\n    /**\n     * \u9884\u7559\u683c\u5f0f\u4fe1\u606f\u533a\u4e0e\u56fa\u5b9a\u6697\u6a21\u5757\uff08\u6807\u8bb0\u4e3a\u529f\u80fd\u56fe\u5f62\uff0c\u6570\u636e\u653e\u7f6e\u65f6\u8df3\u8fc7\uff09\u3002\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number} size \u8fb9\u957f\n     */\n    function reserveFormatAreas(isFunc, size) {\n        var i;\n        // \u7b2c\u4e00\u4efd\uff1a\u5217 8 \u7684 0..5\u3001\u884c 7 \u7684\u5217 8\u3001\u53f3\u4e0b (8,8)\u3001\u884c 8 \u7684\u5217 0..5\n        for (i = 0; i <= 5; i++) isFunc[i][8] = true;\n        isFunc[7][8] = true;\n        isFunc[8][8] = true;\n        isFunc[8][7] = true;\n        for (i = 9; i < 15; i++) isFunc[8][14 - i] = true;\n        // \u7b2c\u4e8c\u4efd\uff1a\u884c 8 \u53f3\u4fa7 8 \u4e2a\uff0c\u5217 8 \u4e0b\u65b9 7 \u4e2a\n        for (i = 0; i < 8; i++) isFunc[8][size - 1 - i] = true;\n        for (i = 8; i < 15; i++) isFunc[size - 15 + i][8] = true;\n        // \u56fa\u5b9a\u6697\u6a21\u5757 (x=8, y=size-8)\n        isFunc[size - 8][8] = true;\n    }\n\n    /**\n     * \u5199\u5165\u683c\u5f0f\u4fe1\u606f\uff08\u4e24\u4efd\u5197\u4f59\u526f\u672c\uff09\u4e0e\u56fa\u5b9a\u6697\u6a21\u5757\u3002\n     * @param {number[][]} modules \u5019\u9009\u77e9\u9635\n     * @param {number} size \u8fb9\u957f\n     * @param {number} eccBits \u7ea0\u9519\u7b49\u7ea7\u4f4d\n     * @param {number} mask \u63a9\u7801\u7f16\u53f7\n     */\n    function writeFormatBits(modules, size, eccBits, mask) {\n        var bits = formatBits(eccBits, mask);\n        var i;\n\n        function bit(index) {\n            return (bits >>> index) & 1;\n        }\n\n        // \u7b2c\u4e00\u4efd\uff1a\u56f4\u7ed5\u5de6\u4e0a\u5b9a\u4f4d\u56fe\u5f62\n        for (i = 0; i <= 5; i++) modules[i][8] = bit(i);\n        modules[7][8] = bit(6);\n        modules[8][8] = bit(7);\n        modules[8][7] = bit(8);\n        for (i = 9; i < 15; i++) modules[8][14 - i] = bit(i);\n\n        // \u7b2c\u4e8c\u4efd\uff1a\u5de6\u4e0b\u4e0e\u53f3\u4e0a\n        for (i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);\n        for (i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);\n\n        // \u56fa\u5b9a\u6697\u6a21\u5757\n        modules[size - 8][8] = 1;\n    }\n\n    /**\n     * \u8ba1\u7b97\u7248\u672c\u4fe1\u606f 18 \u4f4d\u7f16\u7801\uff1aBCH(18,6)\uff0c\u751f\u6210\u591a\u9879\u5f0f 0x1F25\u3002\n     * @param {number} version \u7248\u672c\u53f7\uff08>= 7\uff09\n     * @returns {number} 18 \u4f4d\u7248\u672c\u4fe1\u606f\n     */\n    function versionBits(version) {\n        var rem = version;\n        for (var i = 0; i < 12; i++) {\n            rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);\n        }\n        return (version << 12) | (rem & 0xFFF);\n    }\n\n    /**\n     * \u5199\u5165\u7248\u672c\u4fe1\u606f\uff08v7 \u8d77\u624d\u9700\u8981\uff0c\u53f3\u4e0a\u4e0e\u5de6\u4e0b\u5404\u4e00\u4efd\uff09\u3002\n     * @param {number[][]} modules \u6a21\u5757\u77e9\u9635\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number} size \u8fb9\u957f\n     * @param {number} version \u7248\u672c\u53f7\n     */\n    function writeVersionInfo(modules, isFunc, size, version) {\n        var bits = versionBits(version);\n        for (var i = 0; i < 18; i++) {\n            var bit = (bits >>> i) & 1;\n            var a = size - 11 + (i % 3);\n            var b = Math.floor(i / 3);\n            // (x=a, y=b) \u4f4d\u4e8e\u53f3\u4e0a\u533a\u57df\uff1b(x=b, y=a) \u4f4d\u4e8e\u5de6\u4e0b\u533a\u57df\n            modules[b][a] = bit;\n            isFunc[b][a] = true;\n            modules[a][b] = bit;\n            isFunc[a][b] = true;\n        }\n    }\n\n    /**\n     * \u6784\u5efa\u5e26\u5168\u90e8\u529f\u80fd\u56fe\u5f62\uff08\u5c1a\u672a\u653e\u6570\u636e\u4e0e\u683c\u5f0f\u4fe1\u606f\uff09\u7684\u57fa\u7840\u77e9\u9635\u3002\n     * @param {number} version \u7248\u672c\u53f7\n     * @returns {{size: number, modules: number[][], isFunc: boolean[][]}}\n     */\n    function buildBaseMatrix(version) {\n        var size = version * 4 + 17;\n        var modules = createMatrix(size);\n        var isFunc = [];\n        var x;\n        var y;\n        var i;\n        var j;\n\n        for (y = 0; y < size; y++) {\n            isFunc[y] = new Array(size);\n            for (x = 0; x < size; x++) isFunc[y][x] = false;\n        }\n\n        // \u4e09\u4e2a\u5b9a\u4f4d\u56fe\u5f62 + \u5206\u9694\u7b26\n        drawFinder(modules, isFunc, 0, 0);\n        drawFinder(modules, isFunc, size - 7, 0);\n        drawFinder(modules, isFunc, 0, size - 7);\n\n        // \u65f6\u5e8f\u56fe\u5f62\uff1a\u7b2c 6 \u884c\u4e0e\u7b2c 6 \u5217\uff0c\u4ece\u5750\u6807 8 \u5f00\u59cb\u5230 size-9 \u4ea4\u66ff\u660e\u6697\n        for (i = 8; i < size - 8; i++) {\n            var timingBit = (i % 2 === 0) ? 1 : 0;\n            modules[6][i] = timingBit;\n            isFunc[6][i] = true;\n            modules[i][6] = timingBit;\n            isFunc[i][6] = true;\n        }\n\n        // \u5bf9\u9f50\u56fe\u5f62\uff1a\u4e24\u4e24\u7ec4\u5408\u4e2d\u5fc3\u5750\u6807\uff0c\u8df3\u8fc7\u4e0e\u5b9a\u4f4d\u56fe\u5f62\u91cd\u53e0\u7684\u4e09\u4e2a\u89d2\n        var centers = ALIGNMENT_CENTERS[version];\n        var first = centers[0];\n        var last = centers[centers.length - 1];\n        for (i = 0; i < centers.length; i++) {\n            for (j = 0; j < centers.length; j++) {\n                var cx = centers[j];\n                var cy = centers[i];\n                if (cx === first && cy === first) continue;\n                if (cx === last && cy === first) continue;\n                if (cx === first && cy === last) continue;\n                drawAlignment(modules, isFunc, cx, cy);\n            }\n        }\n\n        // \u9884\u7559\u683c\u5f0f\u4fe1\u606f\u533a\u4e0e\u56fa\u5b9a\u6697\u6a21\u5757\n        reserveFormatAreas(isFunc, size);\n\n        // \u7248\u672c\u4fe1\u606f\uff08v7 \u53ca\u4ee5\u4e0a\uff09\n        if (version >= 7) {\n            writeVersionInfo(modules, isFunc, size, version);\n        }\n\n        return { size: size, modules: modules, isFunc: isFunc };\n    }\n\n    /* --------------------------- \u6570\u636e\u653e\u7f6e\u4e0e\u63a9\u7801 --------------------------- */\n\n    /**\n     * \u590d\u5236\u4e8c\u7ef4\u77e9\u9635\u3002\n     * @param {number[][]} matrix \u6e90\u77e9\u9635\n     * @returns {number[][]} \u6df1\u62f7\u8d1d\n     */\n    function copyMatrix(matrix) {\n        var out = new Array(matrix.length);\n        for (var y = 0; y < matrix.length; y++) {\n            out[y] = matrix[y].slice();\n        }\n        return out;\n    }\n\n    /**\n     * \u6309\u4e4b\u5b57\u5f62\uff08\u4e24\u5217\u4e00\u7ec4\uff0c\u8df3\u8fc7\u7b2c 6 \u5217\uff09\u628a\u7801\u5b57\u4f4d\u653e\u5165\u975e\u529f\u80fd\u6a21\u5757\uff0c\u5269\u4f59\u4f4d\u7559 0\u3002\n     * @param {number[][]} baseModules \u57fa\u7840\u77e9\u9635\uff08\u4f1a\u88ab\u590d\u5236\uff0c\u4e0d\u4fee\u6539\u5165\u53c2\uff09\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number[]} codewords \u4ea4\u9519\u540e\u7684\u7801\u5b57\u5e8f\u5217\n     * @returns {number[][]} \u5df2\u586b\u5165\u6570\u636e\u7684\u77e9\u9635\n     */\n    function placeData(baseModules, isFunc, codewords) {\n        var size = baseModules.length;\n        var modules = copyMatrix(baseModules);\n        var totalBits = codewords.length * 8;\n        var bitIndex = 0;\n\n        for (var right = size - 1; right >= 1; right -= 2) {\n            // \u7b2c 6 \u5217\u662f\u7ad6\u76f4\u65f6\u5e8f\u56fe\u5f62\uff0c\u8df3\u8fc7\u6574\u5217\n            if (right === 6) right = 5;\n            // \u76f8\u90bb\u5217\u5bf9\u4ea4\u66ff\u4ece\u4e0b\u5f80\u4e0a / \u4ece\u4e0a\u5f80\u4e0b\u586b\u5145\n            var upward = ((right + 1) & 2) === 0;\n            for (var vert = 0; vert < size; vert++) {\n                for (var j = 0; j < 2; j++) {\n                    var x = right - j;\n                    var y = upward ? size - 1 - vert : vert;\n                    if (isFunc[y][x]) continue;\n                    var dark = 0;\n                    if (bitIndex < totalBits) {\n                        dark = (codewords[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1;\n                        bitIndex++;\n                    }\n                    modules[y][x] = dark;\n                }\n            }\n        }\n        return modules;\n    }\n\n    /**\n     * \u5224\u65ad\u67d0\u6a21\u5757\u5728\u8be5\u63a9\u7801\u4e0b\u662f\u5426\u7ffb\u8f6c\uff08ISO/IEC 18004 8 \u79cd\u63a9\u7801\uff09\u3002\n     * @param {number} mask \u63a9\u7801\u7f16\u53f7 0..7\n     * @param {number} x \u5217\n     * @param {number} y \u884c\n     * @returns {boolean}\n     */\n    function maskCondition(mask, x, y) {\n        switch (mask) {\n        case 0:\n            return (x + y) % 2 === 0;\n        case 1:\n            return y % 2 === 0;\n        case 2:\n            return x % 3 === 0;\n        case 3:\n            return (x + y) % 3 === 0;\n        case 4:\n            return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;\n        case 5:\n            return ((x * y) % 2) + ((x * y) % 3) === 0;\n        case 6:\n            return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;\n        case 7:\n            return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;\n        default:\n            return false;\n        }\n    }\n\n    /**\n     * \u5bf9\u975e\u529f\u80fd\u6a21\u5757\u65bd\u52a0\u63a9\u7801\u5e76\u5199\u5165\u5bf9\u5e94\u683c\u5f0f\u4fe1\u606f\u3002\n     * @param {number[][]} dataModules \u5df2\u586b\u6570\u636e\u7684\u77e9\u9635\n     * @param {boolean[][]} isFunc \u529f\u80fd\u56fe\u5f62\u6807\u8bb0\u77e9\u9635\n     * @param {number} mask \u63a9\u7801\u7f16\u53f7\n     * @param {number} eccBits \u7ea0\u9519\u7b49\u7ea7\u4f4d\n     * @returns {number[][]} \u63a9\u7801\u540e\u7684\u77e9\u9635\n     */\n    function applyMask(dataModules, isFunc, mask, eccBits) {\n        var size = dataModules.length;\n        var out = copyMatrix(dataModules);\n        for (var y = 0; y < size; y++) {\n            for (var x = 0; x < size; x++) {\n                if (!isFunc[y][x] && maskCondition(mask, x, y)) {\n                    out[y][x] = out[y][x] ? 0 : 1;\n                }\n            }\n        }\n        writeFormatBits(out, size, eccBits, mask);\n        return out;\n    }\n\n    /* --------------------------- \u63a9\u7801\u8bc4\u5206 --------------------------- */\n\n    /**\n     * \u89c4\u5219 3 \u68c0\u67e5\uff1a\u4e00\u884c/\u4e00\u5217\u662f\u5426\u51fa\u73b0 1:1:3:1:1 \u56fe\u5f62\u4e14\u4e00\u4fa7\u7d27\u90bb 4 \u4e2a\u6d45\u8272\u6a21\u5757\u3002\n     * @param {number[][]} modules \u77e9\u9635\n     * @param {number} size \u8fb9\u957f\n     * @returns {number} \u547d\u4e2d\u6b21\u6570\n     */\n    function countFinderLike(modules, size) {\n        var hits = 0;\n        var i;\n        for (var isRow = 0; isRow <= 1; isRow++) {\n            for (var line = 0; line < size; line++) {\n                // \u62bd\u51fa\u5f53\u524d\u884c/\u5217\u7684\u4f4d\u5e8f\u5217\uff0c\u7edf\u4e00\u6309\u4e00\u7ef4\u5904\u7406\n                var seq = new Array(size);\n                for (i = 0; i < size; i++) {\n                    seq[i] = isRow ? modules[line][i] : modules[i][line];\n                }\n                for (i = 0; i + 6 < size; i++) {\n                    var matchPattern =\n                        seq[i] === 1 && seq[i + 1] === 0 && seq[i + 2] === 1 &&\n                        seq[i + 3] === 1 && seq[i + 4] === 1 && seq[i + 5] === 0 &&\n                        seq[i + 6] === 1;\n                    if (!matchPattern) continue;\n                    var beforeLight = i >= 4 &&\n                        seq[i - 1] === 0 && seq[i - 2] === 0 &&\n                        seq[i - 3] === 0 && seq[i - 4] === 0;\n                    var afterLight = i + 10 < size &&\n                        seq[i + 7] === 0 && seq[i + 8] === 0 &&\n                        seq[i + 9] === 0 && seq[i + 10] === 0;\n                    if (beforeLight || afterLight) hits++;\n                }\n            }\n        }\n        return hits;\n    }\n\n    /**\n     * \u6309\u6807\u51c6 4 \u6761\u60e9\u7f5a\u89c4\u5219\u4e3a\u77e9\u9635\u6253\u5206\uff0c\u5206\u6570\u8d8a\u4f4e\u8d8a\u597d\u3002\n     * @param {number[][]} modules \u77e9\u9635\n     * @returns {number} \u603b\u60e9\u7f5a\u5206\n     */\n    function penaltyScore(modules) {\n        var size = modules.length;\n        var score = 0;\n        var x;\n        var y;\n        var runLen;\n        var runColor;\n\n        // \u89c4\u5219 1\uff1a\u884c/\u5217\u8fde\u7eed\u540c\u8272\u6a21\u5757 >= 5\uff0c\u6bcf\u6bb5\u7f5a 3 + (\u957f\u5ea6 - 5)\n        for (y = 0; y < size; y++) {\n            runColor = modules[y][0];\n            runLen = 1;\n            for (x = 1; x < size; x++) {\n                if (modules[y][x] === runColor) {\n                    runLen++;\n                } else {\n                    if (runLen >= 5) score += 3 + (runLen - 5);\n                    runColor = modules[y][x];\n                    runLen = 1;\n                }\n            }\n            if (runLen >= 5) score += 3 + (runLen - 5);\n        }\n        for (x = 0; x < size; x++) {\n            runColor = modules[0][x];\n            runLen = 1;\n            for (y = 1; y < size; y++) {\n                if (modules[y][x] === runColor) {\n                    runLen++;\n                } else {\n                    if (runLen >= 5) score += 3 + (runLen - 5);\n                    runColor = modules[y][x];\n                    runLen = 1;\n                }\n            }\n            if (runLen >= 5) score += 3 + (runLen - 5);\n        }\n\n        // \u89c4\u5219 2\uff1a2\u00d72 \u540c\u8272\u5757\uff0c\u6bcf\u5757\u7f5a 3\n        for (y = 0; y < size - 1; y++) {\n            for (x = 0; x < size - 1; x++) {\n                var c = modules[y][x];\n                if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {\n                    score += 3;\n                }\n            }\n        }\n\n        // \u89c4\u5219 3\uff1a1:1:3:1:1 \u7c7b\u4f3c\u5b9a\u4f4d\u56fe\u5f62\uff0c\u6bcf\u5904\u7f5a 40\n        score += countFinderLike(modules, size) * 40;\n\n        // \u89c4\u5219 4\uff1a\u6697\u6a21\u5757\u5360\u6bd4\u504f\u79bb 50% \u7684\u7a0b\u5ea6\uff0c\u6bcf 5% \u7f5a 10\n        var dark = 0;\n        for (y = 0; y < size; y++) {\n            for (x = 0; x < size; x++) {\n                if (modules[y][x]) dark++;\n            }\n        }\n        var total = size * size;\n        var deviation = Math.floor(Math.abs(dark * 100 - total * 50) / (total * 5)) * 10;\n        score += deviation;\n\n        return score;\n    }\n\n    /* --------------------------- \u5bf9\u5916\u63a5\u53e3 --------------------------- */\n\n    /**\n     * \u628a\u6587\u672c\u7f16\u7801\u4e3a QR Code \u77e9\u9635\uff08Byte \u6a21\u5f0f\u3001\u7ea0\u9519\u7b49\u7ea7 M\uff09\u3002\n     * @param {string} text \u5f85\u7f16\u7801\u6587\u672c\n     * @param {object} [options] \u9884\u7559\u9009\u9879\uff08\u5f53\u524d\u4ec5\u652f\u6301\u7ea0\u9519\u7b49\u7ea7 M\uff0c\u4e0d\u505a\u5176\u5b83\u5207\u6362\uff09\n     * @returns {{version: number, size: number, modules: boolean[][]}}\n     * @throws {Error} \u6587\u672c\u975e\u6cd5\u3001\u4e3a\u7a7a\u6216\u8d85\u51fa v20 \u5bb9\u91cf\u65f6\u629b\u51fa\u4e2d\u6587\u9519\u8bef\n     */\n    function encode(text, options) {\n        if (typeof text !== \"string\") {\n            throw new Error(\"\u4e8c\u7ef4\u7801\u5185\u5bb9\u5fc5\u987b\u662f\u6587\u672c\uff0c\u65e0\u6cd5\u751f\u6210\u4e8c\u7ef4\u7801\");\n        }\n        if (!text.length) {\n            throw new Error(\"\u8ba2\u9605\u94fe\u63a5\u4e3a\u7a7a\uff0c\u65e0\u6cd5\u751f\u6210\u4e8c\u7ef4\u7801\");\n        }\n\n        var bytes = utf8Bytes(text);\n        var version = pickVersion(bytes.length);\n        if (!version) {\n            throw new Error(\"\u8ba2\u9605\u94fe\u63a5\u8fc7\u957f\uff0c\u65e0\u6cd5\u751f\u6210\u4e8c\u7ef4\u7801\");\n        }\n\n        var dataWords = buildDataCodewords(bytes, version);\n        var blocks = splitIntoBlocks(dataWords, version);\n        var codewords = interleave(blocks);\n\n        var base = buildBaseMatrix(version);\n        var dataModules = placeData(base.modules, base.isFunc, codewords);\n\n        // \u4f9d\u6b21\u5c1d\u8bd5 8 \u79cd\u63a9\u7801\uff0c\u53d6\u60e9\u7f5a\u5206\u6700\u4f4e\u7684\u4e00\u79cd\n        var best = null;\n        var bestScore = Infinity;\n        for (var mask = 0; mask < 8; mask++) {\n            var candidate = applyMask(dataModules, base.isFunc, mask, ECC_LEVEL_M);\n            var score = penaltyScore(candidate);\n            if (score < bestScore) {\n                bestScore = score;\n                best = candidate;\n            }\n        }\n\n        // \u8f6c\u4e3a\u5e03\u5c14\u77e9\u9635\u8f93\u51fa\uff1atrue \u8868\u793a\u6697\u6a21\u5757\n        var out = new Array(base.size);\n        for (var y = 0; y < base.size; y++) {\n            out[y] = new Array(base.size);\n            for (var x = 0; x < base.size; x++) {\n                out[y][x] = best[y][x] === 1;\n            }\n        }\n\n        return { version: version, size: base.size, modules: out };\n    }\n\n    /**\n     * \u8f6c\u4e49 XML \u5c5e\u6027\u503c\u4e2d\u7684\u7279\u6b8a\u5b57\u7b26\uff0c\u907f\u514d\u8c03\u7528\u65b9\u4f20\u5165\u7684\u914d\u8272\u7834\u574f SVG \u7ed3\u6784\u3002\n     * @param {string} value \u539f\u59cb\u503c\n     * @returns {string}\n     */\n    function escapeAttr(value) {\n        return String(value)\n            .replace(/&/g, \"&amp;\")\n            .replace(/\"/g, \"&quot;\")\n            .replace(/</g, \"&lt;\")\n            .replace(/>/g, \"&gt;\");\n    }\n\n    /**\n     * \u751f\u6210\u53ef\u76f4\u63a5\u5d4c\u5165\u9875\u9762\u7684 SVG \u4e8c\u7ef4\u7801\u3002\n     * \u6ce8\u610f\uff1aaria-label \u56fa\u5b9a\u4e3a\u300c\u8ba2\u9605\u94fe\u63a5\u4e8c\u7ef4\u7801\u300d\uff0c\u8f93\u5165\u6587\u672c\u4e0d\u4f1a\u51fa\u73b0\u5728\u4efb\u4f55 SVG \u5c5e\u6027/\u6587\u672c\u91cc\u3002\n     * @param {string} text \u5f85\u7f16\u7801\u6587\u672c\n     * @param {{margin?: number, scale?: number, dark?: string, light?: string}} [options] \u5916\u89c2\u9009\u9879\n     * @returns {string} SVG \u5b57\u7b26\u4e32\n     */\n    function toSvg(text, options) {\n        var opts = options || {};\n        var margin = 4;\n        if (typeof opts.margin === \"number\" && isFinite(opts.margin) && opts.margin >= 0) {\n            margin = Math.floor(opts.margin);\n        }\n        var scale = 4;\n        if (typeof opts.scale === \"number\" && isFinite(opts.scale) && opts.scale > 0) {\n            scale = opts.scale;\n        }\n        var dark = typeof opts.dark === \"string\" && opts.dark ? opts.dark : \"#0f172a\";\n        var light = typeof opts.light === \"string\" && opts.light ? opts.light : \"#ffffff\";\n\n        var qr = encode(text, options);\n        var size = qr.size;\n        var total = size + margin * 2;\n        var pixelSize = Math.round(total * scale);\n\n        // \u6bcf\u884c\u5408\u5e76\u8fde\u7eed\u6697\u6a21\u5757\u4e3a\u4e00\u4e2a\u77e9\u5f62\u5b50\u8def\u5f84\uff0c\u51cf\u5c11 SVG \u4f53\u79ef\n        var segments = [];\n        var y;\n        var x;\n        for (y = 0; y < size; y++) {\n            x = 0;\n            while (x < size) {\n                if (!qr.modules[y][x]) {\n                    x++;\n                    continue;\n                }\n                var start = x;\n                while (x < size && qr.modules[y][x]) x++;\n                var runLen = x - start;\n                segments.push(\n                    \"M\" + (start + margin) + \" \" + (y + margin) +\n                    \"h\" + runLen + \"v1h-\" + runLen + \"z\"\n                );\n            }\n        }\n\n        var parts = [];\n        parts.push(\n            '<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 ' + total + \" \" + total +\n            '\" width=\"' + pixelSize + '\" height=\"' + pixelSize +\n            '\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"\u8ba2\u9605\u94fe\u63a5\u4e8c\u7ef4\u7801\">'\n        );\n        parts.push(\n            '<rect x=\"0\" y=\"0\" width=\"' + total + '\" height=\"' + total +\n            '\" fill=\"' + escapeAttr(light) + '\"/>'\n        );\n        parts.push('<path fill=\"' + escapeAttr(dark) + '\" d=\"' + segments.join(\"\") + '\"/>');\n        parts.push(\"</svg>\");\n        return parts.join(\"\");\n    }\n\n    var api = {\n        encode: encode,\n        toSvg: toSvg,\n        maxVersion: MAX_VERSION,\n        eccLevel: \"M\"\n    };\n\n    root.WarpQR = api;\n    if (typeof module !== \"undefined\" && module.exports) {\n        module.exports = api;\n    }\n})(typeof window !== \"undefined\" ? window : globalThis);\n"};


// 本地兜底注册入口：路径前缀与 api.cloudflareclient.com 上的版本路径一一对应。
// 在线列表拉取成功且校验通过时优先使用在线入口；拉取失败 / 超时 / 校验不通过时回退到这里。
// 每次注册 API 调用前都会随机打乱当次入口顺序（见 regProxyOrder），
// 第一个入口失败就换下一个，起到分流与容错的作用。
// 注意：入口地址属内部实现细节，不得出现在响应文案、注释或日志里。
const REG_PROXIES = [
    "https://api-cloudflareclient-com.cmliussss.net",
    "https://api-cloudflareclient-com.cmliussss.com",
    "https://g-api-cloudflareclient-com.090227.xyz",
    "https://f-api-cloudflareclient-com.090227.xyz",
];

// 在线注册入口列表地址与拉取 / 缓存策略：
// 成功缓存 5 分钟，超时 4 秒，失败冷却 1 分钟；失败时一律回退本地 REG_PROXIES（不沿用旧在线缓存）。
const REG_PROXIES_ONLINE_URL = "https://raw.githubusercontent.com/cmliu/cmliu/refs/heads/main/json/warp-reg-proxies.json";
const REG_PROXIES_ONLINE_TIMEOUT_MS = 4000;
const REG_PROXIES_ONLINE_TTL_MS = 5 * 60 * 1000;
const REG_PROXIES_FAIL_COOLDOWN_MS = 60 * 1000;

// 注册端点降级链：path 与 ver（CF-Client-Version）必须严格对应，否则直接被拒。
// 每个注册入口内部按此顺序依次尝试，一个入口的全部版本都失败后才换下一个入口。
const REG_ENDPOINTS = [
    { path: "/v0a4471", ver: "a-6.35-4471", ua: "WARP for Android" },
    { path: "/v0a2158", ver: "a-6.11-2223", ua: "okhttp/3.12.1" },
    { path: "/v0a1922", ver: "a-6.10-1922", ua: "okhttp/3.12.1" },
    { path: "/v0i1909051800", ver: "a-6.5-1909", ua: "okhttp/3.12.1" },
];

// 边缘（peer）侧的固定常量
const EDGE_SNI = "consumer-masque.cloudflareclient.com";
const EDGE_URI = "https://cloudflareaccess.com";
const WG_SERVER_PUBLIC_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
// 边缘 pinning 公钥（PKIX DER -> base64）。PATCH 响应会给出，这里只作兜底。
const EDGE_PUBLIC_KEY_FALLBACK =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEIaU7MToJm9NKp8YfGxR6r+/h4mcG7SxI8tsW8OR1A5tv/zCzVbCRRh2t87/kxnP6lAy0lkr7qYwu+ox+k3dr6w==";

// KV 键名（全项目统一，勿改）
const KV_WG = "warp:wg:v1";
const KV_MASQUE = "warp:masque:v1";
const KV_SUB_TOKEN = "auth:subToken";
// 订阅 token 记录 {token, ts}：故意不进 KV 内存缓存，每次直读（重置后旧 token 立刻失效，见第 3.1 节）。
// 注：登录失败计数不再落 KV，改为 isolate 级内存 Map（第 11.1 节 LOGIN_FAIL_STORE）。
// 旧版本曾写入的登录失败计数 KV 键已废弃，本版本对它不再有任何读 / 写 / 删操作。
// VPN Gate 落地节点库存快照：{at, nodes}（详见第 8.2 节）。每次 YAML /sub 先直读它，
// 上游成功后立刻用最新版（≤24 个）原样覆写，不设过期；上游失败保持原样。
// v2：KV 键沿用 v2；节点展示名升级为「<国旗> <中文国名>-<住宅/机房>-<n>」（国旗与国名间有一个空格，如 🇯🇵 日本-住宅-1），
// 旧 key（VPNGate-CC-n 命名）不再读取；v2 库存里的旧名（JP住宅-1）读入时自动迁移成新展示名
const KV_VPNGATE = "vpngate:pool:v2";
// 链式落地节点列表（手工添加 / CM 代理池添加），JSON 数组，元素结构见第 12 节；
// 每次读取都直读 KV（不进 KV 内存缓存），写入后立即生效。
const KV_CHAIN = "chain:nodes:v1";

const COOKIE_NAME = "warp_auth";
const COOKIE_MAX_AGE = 2592000;          // 30 天
const LOGIN_FAIL_LIMIT = 5;              // 同一 IP 连续失败上限（isolate 级内存计数，见第 11.1 节）
const LOGIN_FAIL_TTL = 600;              // 失败计数窗口（秒，滑动：每次失败后重算 expireAt）
const LOGIN_FAIL_STORE_MAX = 4096;       // 内存计数条目上限，防伪造 CF-Connecting-IP 打爆内存

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const TEXT_HEADERS = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
// 已登录访问登录页时直接跳转面板。跳转结果取决于请求方是否持有有效会话，
// 必须 no-store，避免被浏览器 / CDN 缓存后误发给未登录用户（或让已登录用户卡在登录页）。
const LOGIN_REDIRECT_HEADERS = { location: "/admin/", "cache-control": "no-store" };

const te = new TextEncoder();

/* ------------------------------ 2. MD5 ------------------------------ */
/* Workers 无内置 MD5，这里实现标准 RFC 1321。仅用于派发会话标记与订阅 token，
 * 不承载密码学强度需求（真正保护的是 HttpOnly Cookie 与 ADMIN 明文）。 */

const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/** 32 位字按小端序输出 8 位十六进制。 */
function hexLE(v) {
    let out = "";
    for (let i = 0; i < 4; i++) out += ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
    return out;
}

/**
 * 计算字符串（UTF-8 编码）的 MD5，返回 32 位小写十六进制。
 * @param {unknown} input 任意值，内部转字符串
 * @returns {string}
 */
function md5(input) {
    const bytes = te.encode(String(input === null || input === undefined ? "" : input));
    const len = bytes.length;
    // 填充后长度：len + 1 + pad + 8，向上取 64 的整数倍
    const total = ((len + 8) >> 6) * 64 + 64;
    const buf = new Uint8Array(total);
    buf.set(bytes, 0);
    buf[len] = 0x80;
    const view = new DataView(buf.buffer);
    const bits = len * 8;
    view.setUint32(total - 8, bits >>> 0, true);
    view.setUint32(total - 4, Math.floor(bits / 4294967296), true);

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const M = new Uint32Array(16);
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);
        let A = a0, B = b0, C = c0, D = d0;
        for (let i = 0; i < 64; i++) {
            let F, g;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
            else { F = C ^ (B | ~D); g = (7 * i) % 16; }
            F = (F + A + MD5_K[i] + M[g]) >>> 0;
            A = D; D = C; C = B;
            const s = MD5_S[i];
            B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
        }
        a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
}

/* ------------------------------ 3. 小工具 ------------------------------ */

/**
 * 字节数组 → 标准 Base64（非 URL-safe）。
 * 用分块的 String.fromCharCode 而不是 `...u8` 展开：整份订阅正文可达数十 KB，
 * 一次性展开参数会触碰引擎的参数个数 / 调用栈上限。
 * @param {Uint8Array} u8 字节数组
 * @returns {string} Base64 文本
 */
const b64 = (u8) => {
    const CHUNK = 0x8000;
    let bin = "";
    for (let i = 0; i < u8.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return btoa(bin);
};
const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function json(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function text(body, status = 200) {
    return new Response(body, { status, headers: TEXT_HEADERS });
}
/** 订阅类 404：不返回任何提示，避免暴露凭证状态。 */
function subNotFound() {
    return new Response("Not Found", { status: 404, headers: TEXT_HEADERS });
}

function rawBase(env) {
    const v = env && typeof env.ADMIN_RAW_BASE === "string" ? env.ADMIN_RAW_BASE.trim() : "";
    return (v || DEFAULT_RAW_BASE).replace(/\/+$/, "");
}

function embeddedText(file) {
    const v = Object.prototype.hasOwnProperty.call(EMBEDDED_ADMIN, file) ? EMBEDDED_ADMIN[file] : null;
    if (typeof v !== "string") return null;
    if (v.startsWith("__B64__")) {
        try {
            const bin = atob(v.slice(7));
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return bytes;
        } catch { return null; }
    }
    return v;
}

/** 常数时间字符串比较：逐字符异或累加，不提前返回。 */
function safeEqual(a, b) {
    const x = String(a === null || a === undefined ? "" : a);
    const y = String(b === null || b === undefined ? "" : b);
    const n = Math.max(x.length, y.length);
    let diff = x.length ^ y.length;
    for (let i = 0; i < n; i++) {
        diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
    }
    return diff === 0;
}

/* ------------------------- 3.1 KV 内存缓存层 -------------------------
 *
 * 背景：KV 的每日读额度很紧（免费额度一天 10 万次读）。管理面板打开一轮（/api/status、
 * /api/keys、/api/subtoken）与每次 /sub 拉订阅都要读凭证类键（warp:wg:v1、warp:masque:v1
 * 各 1 次），模板被大量拉取时额度先被读请求耗尽。因此在这里建一层模块级内存缓存，把热路径
 * 的凭证类 KV 读降到「每个 isolate 生命周期内基本每类数据各一次」。
 *
 * 故意不进本缓存、每次直读 KV 的键（每请求各 1 次 get，不受 TTL 影响）：
 *   - auth:subToken（订阅 token 记录）：/api/status、/api/subtoken、/sub 每次都直读。
 *     重置链接必须跨 isolate 尽快生效——缓存 300s 会让别的实例继续接受旧 token。
 *   - vpngate:pool:v2（VPN Gate 落地节点库存）：每次 YAML /sub 都要读真实库存并在上游
 *     成功后立刻覆写（详见下文「不进白名单的键」）。
 *   - 登录失败计数：根本不在 KV 里，是 isolate 级纯内存 Map（见第 11.1 节）。
 *
 * 设计
 *   - 隔离：缓存以 env.KV 绑定对象为键（WeakMap）。不同绑定 / 不同测试 mock 之间绝不串
 *     数据；绑定对象本身被回收时整份缓存随之消失。
 *   - 内容：KV 里存的解析后的 JSON 对象，只有 WARP 凭证两个键——warp:wg:v1（AmneziaWG）
 *     与 warp:masque:v1（MASQUE）。命中时不再调用 env.KV.get。
 *   - TTL：默认 KV_CACHE_TTL_MS（300s，即 5 分钟），可用环境变量 env.KV_CACHE_TTL（单位：秒）
 *     覆盖；非法值回退默认，0 或负数彻底关闭缓存（全部读写直连 KV，行为与改动前等价）。
 *     默认值与硬上限相同（KV_CACHE_TTL_MAX_MS = 300s）：配置值超过上限一律截断为 300s，
 *     无法把缓存 TTL 调到 5 分钟以上。TTL 是凭证缓存的跨 isolate 最终一致上限：别的实例
 *     重新初始化覆盖 wg / masque 凭证后，本实例最多在一个 TTL 内仍按旧值服务
 *     （订阅 token 重置不走缓存，改完直读即刻生效，见上）。过期后惰性回源。
 *   - 写穿透：kvPutJson 成功写入后立刻刷新缓存（expireAt = now + TTL）。注册 / 重新初始化
 *     写入 wg、masque 凭证之后，同实例下一次读一定是最新值。写 auth:subToken、
 *     vpngate:pool:v2 不在白名单，没有写穿透可言：后续读一律直读 KV，天然拿到刚写入的新值。
 *   - 并发去重：同一 key 同一时刻只发一次 env.KV.get，并发调用方共享同一个 in-flight
 *     Promise；Promise 结束（成功或失败）立即摘掉记录，临时失败不会被固化。
 *   - 失败不缓存：KV 返回空 / JSON 损坏时只去重不写缓存，避免初始化完成后长期读到空值。
 *   - 对象防污染：缓存本体只在内部持有，进出都做一次浅拷贝（cloneKvCachedValue），调用方
 *     原地改对象不会污染缓存；嵌套结构（元素对象，以及带 nodes 数组时只额外复制一层数组）
 *     按只读约定共享。
 *   - 不进白名单的键（一律直连 KV）有两类：
 *     1) auth:subToken：订阅 token 的安全撤销语义要求「重置即生效」。本缓存是 isolate 级、
 *        默认 5 分钟，一旦缓存它，别处 /api/subtoken/reset 之后本实例仍会用旧 token 放行
 *        /sub 最长 300s。因此 readSubTokenRecord / readSubToken 显式走 kvReadJsonDirect，
 *        每请求 1 次 get（/api/status、/api/subtoken、/sub 各 1 次）。
 *     2) vpngate:pool:v2（VPN Gate 落地节点库存）：每次 YAML /sub 都要读「真实库存」——
 *        上游成功要立即用最新版覆写它，上游失败要靠它兜底；一旦被 isolate 内存缓存 5 分钟，
 *        同实例会拿旧库存覆盖新写的池 / 看不到别处写入的库存。因此该键的 kvJson / kvPutJson
 *        一律直连 KV（每请求 1 次 get、上游成功时 1 次 put）。
 *   - 安全状态不进本缓存：登录防爆破计数早已不落 KV，现在是 isolate 级纯内存 Map
 *     （LOGIN_FAIL_STORE，按 IP 计数、10 分钟滑动 TTL、带容量上限，详见第 11.1 节），
 *     全程不读不写 KV，也不经过本缓存层。其语义是「单 isolate 尽力限流」：跨 isolate
 *     不同步、实例重启后计数重置；安全底线仍然是足够强的 ADMIN 密码。
 *
 * 为什么不用 wrangler.toml 声明 KV_CACHE_TTL：wrangler.toml 已开 keep_vars = true，
 * 在 Cloudflare 面板（Workers / Pages 的环境变量）里直接加这个变量即可，无需改配置。
 * ------------------------------------------------------------------------- */

/**
 * 走内存缓存的 KV 键白名单：仅 WARP 凭证（warp:wg:v1 / warp:masque:v1）。
 * 订阅 token（auth:subToken）、VPN Gate 库存（vpngate:pool:v2）与安全状态都不在其中，
 * 登录失败计数根本不落 KV——理由见第 3.1 节。
 */
const KV_CACHE_KEYS = new Set([KV_WG, KV_MASQUE]);
/** 默认缓存 TTL（毫秒，5 分钟）：也是默认值与上限，同时是凭证缓存的跨 isolate 最终一致最大延迟。 */
const KV_CACHE_TTL_MS = 300000;
/** 缓存 TTL 硬上限（毫秒，5 分钟）：env.KV_CACHE_TTL 超过它时一律截断到该值。 */
const KV_CACHE_TTL_MAX_MS = 300000;

/**
 * env.KV 对象 -> { map: Map<key, {value, expireAt}>, version: number }。
 * version 在写穿透与 clearKvCache 时递增：正在进行的读只要发现版本变了就不回写缓存，
 * 避免「读旧值」的并发请求把刚写入的新值盖回去。
 */
const KV_CACHE_STORE = new WeakMap();
/** env.KV 对象 -> Map<key, Promise>：同一 key 的并发读共享一个 in-flight Promise。 */
const KV_CACHE_INFLIGHT = new WeakMap();

/** 能否作为 WeakMap 键（正常是 KV 命名空间绑定对象，测试里可能是普通对象）。 */
function isKvCacheHost(v) {
    return !!v && (typeof v === "object" || typeof v === "function");
}

/**
 * 解析缓存 TTL（毫秒）。env.KV_CACHE_TTL 单位为秒；缺失 / 非法值回退默认（300s）；
 * 0 或负数返回 0 表示关闭缓存；正值超过上限（300s）时截断为 KV_CACHE_TTL_MAX_MS。
 * 例：60 → 60000，300 → 300000，600 → 300000（截断），0.05 → 50，0 / -1 → 0。
 * @param {object|null|undefined} env Worker 环境
 * @returns {number} 毫秒；返回 0 表示缓存关闭，最大不超过 KV_CACHE_TTL_MAX_MS
 */
function kvCacheTtlMs(env) {
    const raw = env ? env.KV_CACHE_TTL : undefined;
    if (typeof raw === "number") {
        if (!Number.isFinite(raw)) return KV_CACHE_TTL_MS;
        return raw > 0 ? Math.min(raw * 1000, KV_CACHE_TTL_MAX_MS) : 0;
    }
    if (typeof raw === "string") {
        const s = raw.trim();
        if (!s) return KV_CACHE_TTL_MS;
        const n = Number(s);
        if (!Number.isFinite(n)) return KV_CACHE_TTL_MS;
        return n > 0 ? Math.min(n * 1000, KV_CACHE_TTL_MAX_MS) : 0;
    }
    // undefined / null / 布尔等其它类型：按未配置处理
    return KV_CACHE_TTL_MS;
}

/** 该 key 是否在缓存白名单内。 */
function isKvCacheKey(key) {
    return KV_CACHE_KEYS.has(String(key));
}

/** 取（或懒建）某个 KV 绑定上的缓存容器。 */
function kvCacheHolder(kv) {
    let holder = KV_CACHE_STORE.get(kv);
    if (!holder) {
        holder = { map: new Map(), version: 0 };
        KV_CACHE_STORE.set(kv, holder);
    }
    return holder;
}

/** 取（或懒建）某个 KV 绑定上的 in-flight 去重表。 */
function kvInflightOf(kv) {
    let table = KV_CACHE_INFLIGHT.get(kv);
    if (!table) {
        table = new Map();
        KV_CACHE_INFLIGHT.set(kv, table);
    }
    return table;
}

/**
 * 缓存值浅拷贝：返回副本而不是缓存本体，防止调用方原地改对象污染缓存。
 * 带 nodes 数组的对象额外复制一层 nodes 数组（元素对象按只读约定共享）。
 * @param {object|null} value 缓存中的对象
 * @returns {object|null} 浅拷贝
 */
function cloneKvCachedValue(value) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.slice();
    const copy = { ...value };
    if (Array.isArray(copy.nodes)) copy.nodes = copy.nodes.slice();
    return copy;
}

/**
 * 直读 KV 并解析 JSON（不走缓存的唯一实现；env.KV.get 抛错则向上抛）。
 * 空值 / 非对象 / JSON 损坏统一返回 null。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>}
 */
async function kvReadJsonDirect(env, key) {
    const raw = await env.KV.get(key);
    if (!raw) return null;
    try {
        const obj = JSON.parse(raw);
        return obj && typeof obj === "object" ? obj : null;
    } catch {
        return null;
    }
}

/**
 * 读 KV JSON（内存缓存 + 并发去重）。命中未过期直接返回副本，不发 kv.get；
 * 未命中时同一 key 只发一次 kv.get，并发调用方共享同一个 Promise。
 * KV 抛错时向上抛（与 readSubTokenRecord / readSubToken 的直读语义一致，
 * 需要吞掉错误的调用方自己 try/catch，见 kvJson）。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>} 解析后的对象副本；缺失 / 损坏为 null
 */
async function kvGetJsonCached(env, key) {
    const kv = env && env.KV;
    const ttlMs = kvCacheTtlMs(env);
    // 旁路：缓存关闭（KV_CACHE_TTL<=0）、非白名单键、KV 绑定不可用 → 直连 KV
    if (ttlMs <= 0 || !isKvCacheKey(key) || !isKvCacheHost(kv)) {
        return cloneKvCachedValue(await kvReadJsonDirect(env, key));
    }

    const holder = kvCacheHolder(kv);
    const hit = holder.map.get(key);
    if (hit && hit.expireAt > Date.now()) return cloneKvCachedValue(hit.value);

    const inflight = kvInflightOf(kv);
    const pending = inflight.get(key);
    if (pending) return cloneKvCachedValue(await pending);

    const versionAtStart = holder.version;
    const task = (async () => {
        const value = await kvReadJsonDirect(env, key);
        // 只回填「读到对象」且期间没被写入 / 清理过的结果
        if (value !== null && holder.version === versionAtStart) {
            const ttl = kvCacheTtlMs(env);
            if (ttl > 0) holder.map.set(key, { value, expireAt: Date.now() + ttl });
        }
        return value;
    })();
    inflight.set(key, task);
    try {
        return cloneKvCachedValue(await task);
    } finally {
        // 无论成功失败都摘掉 in-flight 记录，避免一次临时失败被永久固化
        if (inflight.get(key) === task) inflight.delete(key);
    }
}

/**
 * 写穿透：KV 写成功后同步刷新内存缓存（只对白名单 key、且值确实是对象时生效）。
 * 同时递增 version，让还在飞行的旧读请求放弃回写缓存。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @param {object} value 刚写入的值
 * @returns {void}
 */
function kvCacheWriteThrough(env, key, value) {
    const kv = env && env.KV;
    const ttlMs = kvCacheTtlMs(env);
    if (ttlMs <= 0 || !isKvCacheKey(key) || !isKvCacheHost(kv)) return;
    if (!value || typeof value !== "object") return;   // 与读路径一致：只缓存对象形态
    const holder = kvCacheHolder(kv);
    holder.map.set(key, { value: cloneKvCachedValue(value), expireAt: Date.now() + ttlMs });
    holder.version += 1;
}

/**
 * 清空 KV 内存缓存（强制回源），供自检 / 测试复用。
 * 同时递增版本号并摘掉 in-flight 记录：正在进行中的读不会再把旧值写回缓存。
 * @param {object} kv KV 绑定对象（即 env.KV）；不可用作键时无效果
 * @param {string} [key] 指定键；省略则清空该绑定上的全部键
 * @returns {void}
 */
function clearKvCache(kv, key) {
    if (!isKvCacheHost(kv)) return;
    const holder = KV_CACHE_STORE.get(kv);
    const inflight = KV_CACHE_INFLIGHT.get(kv);
    const all = key === undefined || key === null || key === "";
    if (holder) {
        if (all) holder.map.clear();
        else holder.map.delete(String(key));
        holder.version += 1;
    }
    if (inflight) {
        if (all) inflight.clear();
        else inflight.delete(String(key));
    }
}

/**
 * 读 KV JSON（走内存缓存，见第 3.1 节；不在白名单的键如 auth:subToken、vpngate:pool:v2 直连 KV）。
 * 缺失 / 值损坏 / KV 抛错一律返回 null。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>} 解析结果副本
 */
async function kvJson(env, key) {
    try {
        return await kvGetJsonCached(env, key);
    } catch {
        return null;
    }
}

/**
 * 写 KV JSON；写成功后写穿透刷新内存缓存（见第 3.1 节；不在白名单的键如 auth:subToken、
 * vpngate:pool:v2 不写缓存）。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @param {object} value 待写入对象
 * @param {object} [options] KV put 选项（如 expirationTtl）
 * @returns {Promise<boolean>} 是否写入成功
 */
async function kvPutJson(env, key, value, options) {
    try {
        await env.KV.put(key, JSON.stringify(value), options);
    } catch {
        return false;
    }
    kvCacheWriteThrough(env, key, value);
    return true;
}

function errText(e) {
    if (!e) return "未知错误";
    const msg = e && e.message ? e.message : String(e);
    return msg.length > 200 ? msg.slice(0, 200) + "..." : msg;
}

/* ------------------------------ 4. 鉴权 ------------------------------ */

/** 请求维度指纹宿主：hostname 不含端口与协议，ua 缺省为空串。 */
function requestHost(request) {
    try {
        return new URL(request.url).hostname;
    } catch {
        return "";
    }
}
function requestUa(request) {
    return request.headers.get("user-agent") || "";
}

/** 会话标记 AUTH_KEY = md5(ADMIN + host + ua)。 */
function authKey(env, host, ua) {
    return md5(String(env.ADMIN) + host + ua);
}

function readCookie(request, name) {
    const raw = request.headers.get("cookie") || "";
    if (!raw) return "";
    const parts = raw.split(";");
    for (const part of parts) {
        const item = part.trim();
        if (!item) continue;
        const eq = item.indexOf("=");
        if (eq < 0) continue;
        if (item.slice(0, eq).trim() === name) return item.slice(eq + 1).trim();
    }
    return "";
}

/**
 * 校验会话：Cookie -> X-Auth-Key -> Authorization: Bearer 依次尝试。
 * @returns {boolean}
 */
function requireAuth(request, env, host, ua) {
    if (!env || !env.ADMIN) return false;
    const expect = authKey(env, host === undefined ? requestHost(request) : host,
        ua === undefined ? requestUa(request) : ua);
    const candidates = [];
    const cookie = readCookie(request, COOKIE_NAME);
    if (cookie) candidates.push(cookie);
    const header = request.headers.get("x-auth-key");
    if (header) candidates.push(header.trim());
    const authz = request.headers.get("authorization") || "";
    const m = authz.match(/^Bearer\s+(.+)$/i);
    if (m) candidates.push(m[1].trim());
    for (const c of candidates) {
        if (safeEqual(c, expect)) return true;
    }
    return false;
}

function sessionCookie(value, maxAge) {
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

/* ------------------------------ 5. 订阅 token ------------------------------ */

function newSubToken(env, host, ua) {
    // 严格规则：md5(md5(ADMIN + host + ua) + String(Date.now()))
    return deriveSubToken(env, host, ua, Date.now());
}

/** 按规则在指定毫秒时间戳上计算 token（可复算，不使用随机数）。 */
function deriveSubToken(env, host, ua, ts) {
    return md5(md5(String(env.ADMIN) + host + ua) + String(ts));
}

/**
 * 生成"保证与上一条记录不同"的 token，并返回 { token, ts }。
 * 同一毫秒内连续重置会算出相同的 time-based 值，故时间戳取 max(now, 旧 ts + 1)，
 * 沿时间轴确定性递推（不引入随机数，保持 md5(派生键 + 时间戳) 的可复算性）；
 * 若仍有碰撞（理论上的 md5 碰撞），继续递推，最多再尝试 5 次。
 */
function uniqueSubToken(env, host, ua, previous) {
    const prevTs = previous && Number.isFinite(previous.ts) && previous.ts > 0 ? previous.ts : 0;
    const prevToken = previous && typeof previous.token === "string" ? previous.token : "";
    let ts = Math.max(Date.now(), prevTs + 1);
    let token = deriveSubToken(env, host, ua, ts);
    for (let i = 0; i < 5 && prevToken && token === prevToken; i++) {
        ts += 1;
        token = deriveSubToken(env, host, ua, ts);
    }
    return { token, ts };
}

/**
 * 读取订阅 token 记录（含时间戳）；缺失或损坏时返回 { token: "", ts: 0 }。
 *
 * 显式直读 KV（kvReadJsonDirect），不经过任何内存缓存 / in-flight 缓存：
 * 重置链接必须跨 isolate 尽快生效，仅缓存 300s 会让别的实例继续放行旧 token。
 * env.KV.get 抛错则向上抛（由路由顶层 catch 统一转成 500 内部错误，与改动前一致）。
 * @param {object} env Worker 环境
 * @returns {Promise<{token: string, ts: number}>}
 */
async function readSubTokenRecord(env) {
    const obj = await kvReadJsonDirect(env, KV_SUB_TOKEN);
    if (!obj) return { token: "", ts: 0 };
    const token = typeof obj.token === "string" ? obj.token : "";
    const ts = Number.isFinite(obj.ts) ? obj.ts : 0;
    return { token, ts };
}

/** 读取订阅 token；缺失（或值损坏）时按规则生成并写入 KV（幂等）。 */
async function ensureSubToken(env, host, ua) {
    const previous = await readSubTokenRecord(env);
    if (previous.token) return previous.token;
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    return next.token;
}

/**
 * 读取订阅 token 明文（/sub 鉴权用）；缺失 / 损坏返回空串。
 *
 * 同 readSubTokenRecord：显式直读 KV，不走 KV 内存缓存——重置后旧 token 必须立刻失效，
 * 不能被本 isolate 的 300s 缓存继续接受。env.KV.get 抛错向上抛（顶层 catch 转 500）。
 * @param {object} env Worker 环境
 * @returns {Promise<string>}
 */
async function readSubToken(env) {
    const obj = await kvReadJsonDirect(env, KV_SUB_TOKEN);
    if (!obj) return "";
    return typeof obj.token === "string" ? obj.token : "";
}

function maskToken(token) {
    const t = String(token || "");
    if (t.length <= 12) return t;
    return `${t.slice(0, 8)}...${t.slice(-4)}`;
}
function maskId(id) {
    const t = String(id || "");
    if (!t) return "";
    return t.length <= 8 ? t : `${t.slice(0, 8)}...`;
}

/* ============================================================================
 * 6. X25519 / P-256 密钥对
 * ========================================================================== */

const P25519 = (2n ** 255n) - 19n;
const A24 = 121665n;
const md = (a, m = P25519) => { const r = a % m; return r < 0n ? r + m : r; };
const pw = (b, e, m = P25519) => {
    let r = 1n;
    let base = md(b, m);
    let exp = e;
    while (exp > 0n) {
        if (exp & 1n) r = md(r * base, m);
        base = md(base * base, m);
        exp >>= 1n;
    }
    return r;
};
const b2n = (b) => {
    let r = 0n;
    for (let i = b.length - 1; i >= 0; i--) r = (r << 8n) | BigInt(b[i]);
    return r;
};
const n2b = (n, len) => {
    const o = new Uint8Array(len);
    let v = n;
    for (let i = 0; i < len; i++) { o[i] = Number(v & 0xffn); v >>= 8n; }
    return o;
};

function x25519(scalar, base = 9n) {
    const k = Uint8Array.from(scalar);
    k[0] &= 248;
    k[31] &= 127;
    k[31] |= 64;                       // WireGuard/X25519 标准 clamp
    const K = b2n(k);
    let x2 = 1n, z2 = 0n, x3 = base, z3 = 1n, swap = 0n;
    for (let t = 254; t >= 0; t--) {
        const kt = (K >> BigInt(t)) & 1n;
        swap ^= kt;
        if (swap) {
            const tx = x2; x2 = x3; x3 = tx;
            const tz = z2; z2 = z3; z3 = tz;
        }
        swap = kt;
        const A = md(x2 + z2);
        const AA = md(A * A);
        const Bv = md(x2 - z2);
        const BB = md(Bv * Bv);
        const E = md(AA - BB);
        const Cv = md(x3 + z3);
        const D = md(x3 - z3);
        const DA = md(D * A);
        const CB = md(Cv * Bv);
        x3 = md((DA + CB) * (DA + CB));
        z3 = md(base * md((DA - CB) * (DA - CB)));
        x2 = md(AA * BB);
        z2 = md(E * md(AA + A24 * E));
    }
    if (swap) {
        const tx = x2; x2 = x3; x3 = tx;
        const tz = z2; z2 = z3; z3 = tz;
    }
    return n2b(md(x2 * pw(z2, P25519 - 2n)), 32);
}

function newWgKeyPair() {
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    return { privateKey: b64(seed), publicKey: b64(x25519(seed)) };
}

// SEC1 ECPrivateKey = 30 77 | 02 01 01 | 04 20 <seed32> | a0 0a <OID> | a1 44 03 42 00 <point65>
function buildSec1(seed32, point65) {
    return new Uint8Array([
        0x30, 0x77, 0x02, 0x01, 0x01, 0x04, 0x20, ...seed32,
        0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
        0xa1, 0x44, 0x03, 0x42, 0x00, ...point65,
    ]);
}

async function newMasqueKeyPair() {
    const kp = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
    const spki = new Uint8Array(/** @type {ArrayBuffer} */ (await crypto.subtle.exportKey("spki", kp.publicKey))); // 91B PKIX
    const jwk = /** @type {{ d: string }} */ (await crypto.subtle.exportKey("jwk", kp.privateKey));                  // d = 32B base64url
    const seed = b64url(jwk.d);
    const point65 = spki.slice(spki.length - 65);                                     // 04 || X || Y
    return { sec1B64: b64(buildSec1(seed, point65)), spkiB64: b64(spki) };
}

function assertWgPrivateKey(k) {
    let n = -1;
    try { n = ub64(k).length; } catch { /* 非法 base64 */ }
    if (n !== 32) {
        throw new Error(`WG private-key 必须是 32 字节 base64，当前 ${n < 0 ? "不是合法 base64" : n + " 字节"}`
            + (n === 121 ? "（这是 MASQUE 的 P-256 SEC1 私钥，二者不通用）" : ""));
    }
}

function pemToB64Der(pem) {
    if (!pem) return "";
    if (!pem.includes("-----")) return pem.replace(/\s+/g, "");
    return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

/* ============================================================================
 * 7. 注册 WARP 凭证
 * ========================================================================== */

class RegError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "RegError";
        this.code = code;
    }
}

/** 第一步请求体：warp_enabled 必须写在 POST 里，否则隧道无出口流量。 */
const 第一步请求体 = (wgPub) => ({
    key: wgPub,
    install_id: "",
    fcm_token: "",
    tos: new Date().toISOString(),
    model: "PC",
    serial_number: [...crypto.getRandomValues(new Uint8Array(8))]
        .map((b) => b.toString(16).padStart(2, "0")).join(""),
    key_type: "curve25519",
    tunnel_type: "wireguard",
    locale: "en_US",
    warp_enabled: true,
});

function isRateLimited(status, bodyText) {
    return status === 429 || /error code:\s*1015/i.test(bodyText || "");
}

// 在线入口缓存状态（isolate 级内存）：初始值安全，模块顶层不发起任何请求。
let regProxiesOnlineCache = null;       // { list: string[], expiresAt: number } | null
let regProxiesOnlineInflight = null;    // Promise<string[]> | null：单飞去重，保证 resolve 为可用数组
let regProxiesOnlineRetryAfter = 0;     // 失败冷却截止时间戳（ms）

/**
 * 严格校验并归一化在线注册入口数组。
 * 规则：必须是非空数组；每项为字符串且可解析为 http:/https: URL（不含 query/hash）；
 * 去首尾空白、去末尾 `/`、去重；任一元素非法或结果为空即整组判无效，返回 []。
 * @param {unknown} raw 上游 JSON 解析结果
 * @returns {string[]} 归一化后的合法 base 列表，或 [] 表示无效
 */
function normalizeRegProxyList(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out = [];
    for (const item of raw) {
        if (typeof item !== "string") return [];
        const s = item.trim();
        if (!s) return [];
        let u = null;
        try {
            u = new URL(s);
        } catch {
            return [];
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") return [];
        if (!u.hostname || u.search || u.hash || u.username || u.password) return [];
        const base = s.replace(/\/+$/, "");
        if (!base) return [];
        if (!out.includes(base)) out.push(base);
    }
    return out.length > 0 ? out : [];
}

/**
 * 拉取在线注册入口列表（HTTP GET + AbortController 超时）。
 * 任何异常 / 超时 / 非 2xx / JSON 解析失败 / 校验失败都返回 null，绝不向外抛错，也不写日志。
 * @returns {Promise<string[]|null>} 合法非空列表，或 null 表示本次拉取失败
 */
async function fetchOnlineRegProxies() {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
    }, REG_PROXIES_ONLINE_TIMEOUT_MS);
    try {
        const res = await fetch(REG_PROXIES_ONLINE_URL, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        const list = normalizeRegProxyList(data);
        return list.length > 0 ? list : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 获取本轮注册可用的候选入口（在线优先、本地兜底）。
 * - 成功缓存 TTL 内直接复用，不重复请求；
 * - 缓存过期或未命中时单飞拉取（并发共享同一个 Promise）；
 * - 拉取失败（含过期刷新失败）立即回退本地 REG_PROXIES，不沿用旧在线缓存，并进入失败冷却；
 * - 冷却期内直接返回本地 REG_PROXIES，不访问上游。
 * @returns {Promise<string[]>} 入口 base 数组副本
 */
async function loadRegProxies() {
    const now = Date.now();
    if (regProxiesOnlineCache && regProxiesOnlineCache.expiresAt > now) {
        return regProxiesOnlineCache.list.slice();
    }
    if (regProxiesOnlineInflight) return regProxiesOnlineInflight;
    if (regProxiesOnlineRetryAfter > now) return REG_PROXIES.slice();

    regProxiesOnlineInflight = (async () => {
        const list = await fetchOnlineRegProxies();
        const doneAt = Date.now();
        if (list && list.length > 0) {
            regProxiesOnlineCache = { list, expiresAt: doneAt + REG_PROXIES_ONLINE_TTL_MS };
            return list.slice();
        }
        regProxiesOnlineCache = null;
        regProxiesOnlineRetryAfter = doneAt + REG_PROXIES_FAIL_COOLDOWN_MS;
        return REG_PROXIES.slice();
    })().catch(() => REG_PROXIES.slice()).finally(() => {
        regProxiesOnlineInflight = null;
    });
    return regProxiesOnlineInflight;
}

/**
 * 打乱注册入口的尝试顺序（Fisher-Yates，随机源用 crypto.getRandomValues）。
 * 每次注册 API 调用前都调用一次，避免请求总是先落在同一个入口上。
 * @param {string[]} [sources] 候选入口数组，默认本地 REG_PROXIES
 * @returns {string[]} 入口 base 地址数组（新数组，不改动传入数组与 REG_PROXIES）
 */
function regProxyOrder(sources = REG_PROXIES) {
    const out = sources.slice();
    const rand = crypto.getRandomValues(new Uint32Array(out.length));
    for (let i = out.length - 1; i > 0; i--) {
        const j = rand[i] % (i + 1);
        const t = out[i];
        out[i] = out[j];
        out[j] = t;
    }
    return out;
}

/**
 * 完成一次 WARP API 调用（fetch 直连注册入口）。
 * 尝试顺序：每轮注册先获取有效入口列表（在线优先、本地兜底）并随机打乱
 * -> 入口内按 REG_ENDPOINTS 版本降级链依次尝试
 * -> 一个入口全部失败后换另一个入口 -> 全部失败则抛 RegError。
 *
 * 失败时只抛出中性文案（不含入口地址 / 路径 / 上游响应），
 * 具体失败明细仅用于内部判定「是否限流」，不写响应、不落日志。
 * @param {string} path 例如 "/reg"
 * @param {string} method POST / PATCH
 * @param {object|null} body 请求体对象
 * @param {string|null} token 设备 token（PATCH 时需要）
 * @param {{tries:number}} stats 尝试计数（供上层汇报）
 * @returns {Promise<object>} 上游 JSON
 */
async function regCall(path, method, body, token, stats) {
    // 每轮注册只拉取/读取一次入口列表，绝不放进下面的入口或版本重试循环里
    const sources = await loadRegProxies();
    const entries = regProxyOrder(sources);
    let attempts = 0;          // 总尝试次数（仅计数，不保留任何尝试明细）
    let rateLimited = false;   // 是否出现过限流响应（决定上层 HTTP 状态码）

    for (const base of entries) {
        for (const ep of REG_ENDPOINTS) {
            const headers = {
                "Content-Type": "application/json",
                "User-Agent": ep.ua,
                "CF-Client-Version": ep.ver,
            };
            if (token) headers.Authorization = `Bearer ${token}`;
            if (stats) stats.tries += 1;
            attempts += 1;

            let res = null;
            let bodyText = "";
            try {
                res = await fetch(base + ep.path + path, {
                    method,
                    headers,
                    body: body ? JSON.stringify(body) : undefined,
                });
                bodyText = await res.text();
            } catch {
                // 网络异常通常与版本端点无关：整个入口不可用，直接换下一个入口
                break;
            }

            if (isRateLimited(res.status, bodyText)) {
                rateLimited = true;
                continue;                        // 换下一个版本端点再试
            }
            if (!res.ok) {
                continue;                        // 该版本端点不可用：换下一个版本端点
            }
            try {
                const parsed = JSON.parse(bodyText);
                // 旧版端点（/v0i1909051800）把设备包在 { result: {...} } 里，统一拆平；
                // 现代版本端点是扁平对象，原样返回。
                const data = parsed && typeof parsed === "object"
                    && parsed.result && typeof parsed.result === "object"
                    ? parsed.result
                    : parsed;
                // 最小结构校验：不合格就当作该版本端点失败，继续降级链，避免写入空凭证。
                // PATCH 响应不含 token，故仅 POST（token 为空）时要求 token。
                if (!data || typeof data !== "object" || !data.id) continue;
                if (!token && !data.token) continue;
                return data;
            } catch {
                // 响应不是 JSON：换下一个版本端点继续尝试
            }
        }
    }

    throw new RegError(rateLimited ? "RATE_LIMITED" : "FAILED",
        rateLimited
            ? `注册服务繁忙，请稍后重试（已尝试 ${attempts} 次）`
            : `注册服务暂时不可用，请稍后重试（已尝试 ${attempts} 次）`);
}

/** WireGuard reserved 兜底值：旧 KV 记录没有 reserved / client_id 缺失或非法时使用。 */
const WG_RESERVED_FALLBACK = [0, 0, 0];

/**
 * 解析注册响应里的 `config.client_id`（Base64 文本）为 WireGuard 的 reserved 三字节。
 *
 * Cloudflare 客户端就是把 client_id 解码成 3 字节后填进 WireGuard 配置的 `reserved` 字段，
 * 因此这里只接受「解码后正好 3 字节」的 Base64；其它形状一律视为缺失。
 *
 * @param {unknown} clientId 注册响应里的 config.client_id
 * @returns {number[]|null} 形如 [b0, b1, b2]；缺失/非法时返回 null
 */
function parseWgReserved(clientId) {
    if (typeof clientId !== "string") return null;
    const raw = clientId.trim();
    if (!raw) return null;
    try {
        const bytes = ub64(raw);
        if (bytes.length !== 3) return null;
        return [bytes[0], bytes[1], bytes[2]];
    } catch {
        return null;                       // 非法 Base64：按缺失处理
    }
}

/**
 * 校验 reserved 是否合法（正好 3 个 0-255 整数）。
 * @param {unknown} value 候选值（KV 记录里的 dev.reserved）
 * @returns {number[]|null} 合法时返回新的三元数组（元素统一为数字）；非法返回 null
 */
function normalizeWgReserved(value) {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const out = [];
    for (const item of value) {
        const n = typeof item === "number" ? item : Number(item);
        if (!Number.isInteger(n) || n < 0 || n > 255) return null;
        out.push(n);
    }
    return out;
}

/**
 * 取一个 WireGuard 设备的 reserved，兼容旧 KV 记录（无 reserved 字段）。
 *
 * 优先级：dev.reserved（已校验）→ dev.clientId（Base64 解码 3 字节）→ 兜底 [0, 0, 0]。
 * 本函数永不抛错，坏记录只会退化成兜底值，保证订阅生成不受影响。
 *
 * @param {object|null|undefined} dev AmneziaWG 设备记录（KV warp:wg:v1）
 * @returns {number[]} 形如 [b0, b1, b2] 的三元数组
 */
function wgReserved(dev) {
    if (!dev || typeof dev !== "object") return [...WG_RESERVED_FALLBACK];
    return normalizeWgReserved(dev.reserved)
        || parseWgReserved(dev.clientId)
        || [...WG_RESERVED_FALLBACK];
}

/** AWG 用：只做第一步，保持 tunnel_type=wireguard。 */
async function registerWireguard(stats) {
    const kp = newWgKeyPair();
    const j = await regCall("/reg", "POST", 第一步请求体(kp.publicKey), null, stats);
    const clientId = (j.config && typeof j.config.client_id === "string") ? j.config.client_id : "";
    const dev = {
        privateKey: kp.privateKey,
        publicKey: kp.publicKey,
        serverPublicKey: (j.config && j.config.peers && j.config.peers[0] && j.config.peers[0].public_key)
            || WG_SERVER_PUBLIC_KEY,
        addressV4: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v6) || "",
        // WireGuard reserved（3 字节）：来自注册响应的 config.client_id，缺失/非法时兜底 0,0,0
        reserved: parseWgReserved(clientId) || [...WG_RESERVED_FALLBACK],
        clientId,                          // 保留原值（Base64），供排查与旧记录同构回退
        deviceId: j.id,
        token: j.token,
        warpEnabled: !!j.warp_enabled,
        source: "registered",
        ts: Date.now(),
    };
    if (!dev.warpEnabled && dev.deviceId) {
        try {
            await regCall(`/reg/${dev.deviceId}`, "PATCH", { warp_enabled: true }, dev.token, stats);
            dev.warpEnabled = true;
        } catch { /* 保持 false，上层可见 */ }
    }
    return dev;
}

/** MASQUE 用：第一步建 wireguard 设备 -> 第二步 PATCH 换成 secp256r1/masque。 */
async function registerMasque(stats) {
    const throwaway = newWgKeyPair();
    const j1 = await regCall("/reg", "POST", 第一步请求体(throwaway.publicKey), null, stats);

    const kp = await newMasqueKeyPair();
    const j2 = await regCall(`/reg/${j1.id}`, "PATCH", {
        key: kp.spkiB64,
        key_type: "secp256r1",
        tunnel_type: "masque",
    }, j1.token, stats);

    const peer = (j2.config && j2.config.peers && j2.config.peers[0]) || {};
    const ep = peer.endpoint || {};
    const host = String(ep.v4 || "").split(":")[0] || "162.159.198.2";

    return {
        privateKey: kp.sec1B64,
        publicKey: pemToB64Der(peer.public_key) || EDGE_PUBLIC_KEY_FALLBACK,
        serverV4: host,
        ports: ep.ports || [443],
        addressV4: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v6) || "",
        deviceId: j2.id,
        token: j1.token,
        keyType: j2.key_type,
        tunnelType: j2.tunnel_type,
        source: "registered",
        ts: Date.now(),
    };
}

// 同一 isolate 内的注册去重
const PENDING = Object.create(null);

async function dedupe(key, fn) {
    if (PENDING[key]) return PENDING[key];
    const p = (async () => fn())();
    PENDING[key] = p;
    try {
        return await p;
    } finally {
        if (PENDING[key] === p) PENDING[key] = null;
    }
}

/** 凭证摘要（绝不包含 privateKey / token）。 */
function wgSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        addressV4: dev.addressV4 || "",
        source: dev.source || "",
        ts: Number(dev.ts) || 0,
    };
}
function masqueSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        serverV4: dev.serverV4 || "",
        addressV4: dev.addressV4 || "",
        ts: Number(dev.ts) || 0,
    };
}

async function handleReg(env, request) {
    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    if (!payload || typeof payload !== "object") payload = {};

    const stage = payload.stage === "wg" || payload.stage === "masque" ? payload.stage : "all";
    const started = Date.now();
    const stats = { tries: 0 };
    const errors = [];

    let wgDev = null;
    let masqueDev = null;

    const runWg = async () => {
        try {
            const dev = await dedupe("wg", async () => {
                const d = await registerWireguard(stats);
                await kvPutJson(env, KV_WG, d);
                return d;
            });
            wgDev = dev;
        } catch (e) {
            errors.push({ stage: "wg", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    const runMasque = async () => {
        try {
            const dev = await dedupe("masque", async () => {
                const d = await registerMasque(stats);
                await kvPutJson(env, KV_MASQUE, d);
                return d;
            });
            masqueDev = dev;
        } catch (e) {
            errors.push({ stage: "masque", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    if (stage === "wg") await runWg();
    else if (stage === "masque") await runMasque();
    else {
        await runWg();
        await runMasque();
    }

    const elapsed = Date.now() - started;
    const wantWg = stage === "wg" || stage === "all";
    const wantMasque = stage === "masque" || stage === "all";
    const gotWg = !!(wgDev || (await kvJson(env, KV_WG)));
    const gotMasque = !!(masqueDev || (await kvJson(env, KV_MASQUE)));

    const anySucceeded = (wantWg && wgDev) || (wantMasque && masqueDev);
    if (!anySucceeded) {
        const rateLimited = errors.some((e) => e.code === "RATE_LIMITED");
        return json({
            ok: false,
            stage,
            error: errors.length ? errors.map((e) => `${e.stage}: ${e.message}`).join(" / ") : "注册失败",
            tried: stats.tries,
            tries: errors.map((e) => `${e.stage}[${e.code}] ${e.message}`),
        }, rateLimited ? 429 : 502);
    }

    const body = {
        ok: true,
        stage,
        wg: wgSummary(wgDev || (wantWg ? await kvJson(env, KV_WG) : null)),
        masque: masqueSummary(masqueDev || (wantMasque ? await kvJson(env, KV_MASQUE) : null)),
        tried: stats.tries,
        elapsed,
    };
    if (errors.length) {
        body.partial = true;
        body.errors = errors;
        body.initialized = gotWg && gotMasque;
    }
    return json(body);
}

function 随机SNI域名() {
    const 域名列表 = [
        // 主站与分享（4）
        "www.temu.com", "m.temu.com", "app.temu.com", "share.temu.com",
        // 区域站点（27）
        "us.temu.com", "us-ds.temu.com", "uk.temu.com", "eu.temu.com",
        "de.temu.com", "fr.temu.com", "it.temu.com", "es.temu.com",
        "nl.temu.com", "pl.temu.com", "pt.temu.com", "se.temu.com",
        "at.temu.com", "ch.temu.com", "be.temu.com",
        "ca.temu.com", "mx.temu.com", "br.temu.com",
        "au.temu.com", "nz.temu.com", "jp.temu.com", "kr.temu.com",
        "sg.temu.com", "za.temu.com", "qa.temu.com",
        "global.temu.com", "locale.temu.com",
        // 流量网关（23，统一 403）
        "gslb.temu.com", "gw-gslb-us.temu.com",
        "gw-us.temu.com", "gw-eu.temu.com", "gw-euo.temu.com", "gw-usg.temu.com",
        "gw-default-us.temu.com", "gw-b-us.temu.com", "us-gw-b.temu.com",
        "gw-c-us.temu.com", "gw-c-us-ds.temu.com", "gw-c-us-isp.temu.com",
        "gw-c-eu.temu.com", "gw-c-eu-ds.temu.com", "gw-c-eu-isp.temu.com", "gw-c-euo.temu.com",
        "gw-c-jp.temu.com", "gw-c-sg.temu.com", "gw-c-br.temu.com", "gw-c-qa.temu.com",
        "gw-cp-us-isp.temu.com",
        "gw-cfile-us.temu.com", "gw-cfile-eu.temu.com",
        // API 接口（6，403 需鉴权）
        "api.temu.com", "api-us.temu.com", "api-usg.temu.com",
        "api-eu.temu.com", "api-euo.temu.com", "openapi.temu.com",
        // 商家与联盟（9）
        "seller.temu.com", "seller-eu.temu.com",
        "agentseller.temu.com", "agentseller-us.temu.com", "agentseller-eu.temu.com",
        "agentpartner.temu.com", "supplier.temu.com",
        "partner.temu.com", "influencer-program.temu.com",
        // 广告与埋点（13，多为 204）
        "ads.temu.com", "us.ads.temu.com",
        "adtk-us.temu.com", "adtk-eu.temu.com",
        "matk-us-ds.temu.com", "matk-br-ds.temu.com", "us.matk.temu.com", "ca.matk.temu.com", "br.matk.temu.com",
        "pftk-us.temu.com", "pftk-eu.temu.com", "us.pftk.temu.com", "eu.pftk.temu.com",
        "thtk-us.temu.com", "thtk-eu.temu.com", "thtk-br.temu.com", "us.thtk.temu.com", "eu.thtk.temu.com", "br.thtk.temu.com",
        "gtm.temu.com", "gtm-us.temu.com", "dbm.temu.com",
        // 邮件系统（10）
        "mxmail.temu.com", "mxmail-us.temu.com", "mxmail-usg.temu.com",
        "mxmail-eu.temu.com", "mxmail-in.temu.com",
        "mxmail-market.temu.com", "mxmail-market-us.temu.com", "mxmail-market-or.temu.com",
        "mail-252-217.temu.com", "mail-78-163.temu.com",
        // 邮件投递 MTA（4，SendGrid 随机主机名）
        "o1.ptr1163.order.temu.com", "o1.ptr4103.order.temu.com",
        "o2.ptr1101.order.temu.com", "o5.ptr9479.order.temu.com",
        // 文件 / 证书 / 订单（1）
        "logistics.temu.com",
        "pos-u.file.temu.com", "pos-eu.file.temu.com",
        // 内部与运维（6）
        "doh.temu.com", "docs.temu.com", "careers.temu.com",
        "jobs.temu.com", "research.temu.com", "tax-da.temu.com",
        // Cloudflare 前端（1，当前 530）
        "www-cf.temu.com",
        // ── 以下 35 条当前 NXDOMAIN，仅存于证书日志，需要时取消注释 ──
        // "customer.temu.com", "file.temu.com", "order.temu.com",
        // "orders.temu.com", "user.temu.com",
        // "matk.temu.com", "pftk.temu.com", "thtk.temu.com",
        // "apissl.payssl.temu.com", "devssl.payssl.temu.com", "devsign.payssl.temu.com",
        // "finssl.payssl.temu.com", "finsign.payssl.temu.com",
        // "financessl.payssl.temu.com", "financesign.payssl.temu.com",
        // "prodssl.payssl.temu.com", "prodsign.payssl.temu.com",
        // "product.payssl.temu.com", "productsign.payssl.temu.com",
        // "testssl.payssl.temu.com", "testsign.payssl.temu.com",
        // "www.mxmail.temu.com", "www.mxmail-us.temu.com", "www.mxmail-usg.temu.com",
        // "www.mxmail-eu.temu.com", "www.mxmail-in.temu.com",
        // "www.mxmail-market.temu.com", "www.mxmail-market-us.temu.com",
        // "www.mxmail-market-or.temu.com",
        // "www.doh.temu.com", "www.gtm.temu.com", "www.gtm-us.temu.com",
        // "www.research.temu.com", "www.tax-da.temu.com", "2fwww.temu.com"
    ];

    return 域名列表[Math.floor(Math.random() * 域名列表.length)];
}

/* ============================================================================
 * 8. mihomo 订阅配置：模板内嵌 + 行级渲染（节点参数沿用 demo/注册warp.js 的已验证取值）
 * ========================================================================== */

// 说明：ipv6 等全局字段由下方 MIHOMO_TEMPLATE 决定；CFG.enableIpv6 只控制节点内的 ipv6: 字段，
// 打开它时需把模板里的 ipv6: false 同步改成 true。
const CFG = {
    mtu: 1280,
    dns: ["1.1.1.1", "8.8.8.8"],
    masquePort: 443,
    enableIpv6: false,
    // AWG 混淆参数（jc/jmin/jmax/i1）不写死全局值：见 awgObfsOption()，按设备私钥 + 端点派生。
    // 端点配置：**按协议区分 IP 与端口，默认交叉展开（笛卡尔积：IP 外层、端口内层）**。
    // 即 每个 IP × 每个端口 = 一个节点，序号按协议各自从 1 递增。
    // 协议键各自独立：AmneziaWG / MASQUE_H2 / MASQUE_H3；H2 与 H3 仅小部分 IP 与端口重合，
    // 因此新增 MASQUE_H2 单独控制 H2 的 IP 范围与端口，H3 继续沿用老的共享键 MASQUE。
    // 兼容性：老字段 MASQUE 保持原样不动（已部署项目与旧 ips.json 仍按原语义工作）；
    // 某个 MASQUE 协议未写自己的同名键时，才会回落到共享键 MASQUE（见 endpointConfig）。
    // 实际节点数由下方配置展开决定。
    // 写法：ips 是端点条目数组（字符串，或 {ip, port} 对象），ports 是端口数组（数字或字符串均可）。
    // **自带端口的 ips 条目**（如 "engage.cloudflareclient.com:4500"、"211.47.66.131:50044"、
    // "[2001:db8::1]:4500"，或 {ip, port} 对象）**只生成 1 个节点（就用该条目预设的端口）**，
    // 不再与下方 ports 列表交叉展开；不带端口（或端口非法，如 "host:abc"、"host:70000"、"host:"）
    // 的条目仍与 ports 列表交叉展开（端口一律以 ports 为准）。ips 的条目既可以是普通 IP / 域名 /
    // IPv6 字面量，也可以是严格 IPv4 CIDR（如 "162.159.192.0/24"）：CIDR 条目**每次生成订阅时在该网段内随机取
    // 一个主机地址**（prefix ≤ 30 排除网络地址与广播地址；/31、/32 不过滤，/32 即该地址本身），
    // 每个 CIDR 条目仍只算 1 个 IP，展开顺序不变；非法 CIDR（如 "999.1.1.1/24"、"1.2.3.4/33"）
    // 回退该协议缺省 IP，不会把带 "/" 的原始串写进节点。缺配置 / 缺 ips 回退该协议缺省 IP，缺 ports
    // 回退缺省端口（AmneziaWG 2408、MASQUE 443）；非法端口同样回退。改这里即可换 IP / 端口。
    endpoints: {
        AmneziaWG: {
            ips: [
                "8.6.112.0/24",
                "8.34.70.0/24",
                "8.34.146.0/24",
                "8.35.211.0/24",
                "8.39.125.0/24",
                "8.39.204.0/24",
                "8.39.214.0/24",
                "8.47.69.0/24",
                "162.159.192.0/24",
                "162.159.193.0/24",
                "162.159.195.0/24",
                "188.114.96.0/24",
                "188.114.97.0/24",
                "188.114.98.0/24",
                "188.114.99.0/24",
            ],

            // IPv6 补充端点（复用下方 ports）：仅当订阅请求来源是 IPv6 时追加；非 IPv6 请求完全不使用。
            ipv6s: ["2606:4700:d0::/48", "2606:4700:d1::/48"],
            ports: [2408, 500, 1701, 4500],
        },
        // 老的共享字段：保持原值不改，旧部署 / 旧 ips.json 与 H3 缺省继续使用。
        MASQUE: {
            ips: ["162.159.198.1", "162.159.198.2", "162.159.199.1", "162.159.199.2"],
            ipv6s: [
                "2606:4700:103::1",
                "2606:4700:103::2",
                "2606:4700:104::1",
                "2606:4700:104::2",
            ],
            ports: [443, 500, 1701, 4500, 4443, 8443, 8095],
        },
        // 新增字段：单独控制 MASQUE over HTTP/2（实测 198/199 两段除 .1 外均可用的区段）。
        MASQUE_H2: {
            ips: ["162.159.198.0/24", "162.159.199.0/24"],
            ipv6s: ["2606:4700:103::/48", "2606:4700:104::/48"],
            ports: [443, 500, 1701, 4500, 4443, 8443, 8095],
        },
    },
};

/* ---- 协议标签与端点缺省值（只在这一处定义，改这里即可全局换名 / 换缺省端口） ---- */

/** AmneziaWG 协议标签（节点名后缀 + 策略组名）。 */
const PROTOCOL_AWG = "AmneziaWG";
/** MASQUE over HTTP/2 协议标签。 */
const PROTOCOL_H2 = "MASQUE_H2";
/** MASQUE over HTTP/3 协议标签。 */
const PROTOCOL_H3 = "MASQUE_H3";
/** 协议固定顺序：决定节点块顺序与节点名顺序。 */
const PROTOCOL_ORDER = [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3];
/** 端口合法区间（含两端）。 */
const PORT_MIN = 1;
const PORT_MAX = 65535;
/** AmneziaWG 缺省端口（端点未显式写端口时使用）。 */
const AWG_DEFAULT_PORT = 2408;
/** MASQUE 缺省端口（CFG.masquePort 缺失/非法时的兜底）。 */
const MASQUE_DEFAULT_PORT = 443;
/** AmneziaWG 缺省端点 IP（端点参数为空时沿用原硬编码值）。 */
const AWG_DEFAULT_IP = "162.159.192.1";
/** MASQUE 缺省端点 IP（设备记录没有 serverV4 时使用）。 */
const MASQUE_DEFAULT_IP = "162.159.198.2";
/**
 * 老的 MASQUE 共享配置键（向下兼容，勿改）：
 * 已部署项目与旧 ips.json 只用 MASQUE 同时控制 H2 / H3；新配置可用协议同名键
 * （PROTOCOL_H2 / PROTOCOL_H3，如 MASQUE_H2）单独覆盖自己的 IP 范围与端口，
 * 未单独配置的协议才回落到此共享键。
 */
const MASQUE_ENDPOINT_KEY = "MASQUE";
/** IPv4 点分十进制的段数。 */
const IPV4_OCTET_COUNT = 4;
/** IPv4 单段最大值。 */
const IPV4_OCTET_MAX = 255;
/** IPv4 最大 prefix 长度（/32）。 */
const IPV4_PREFIX_MAX = 32;
/** 32 位无符号整数空间大小（2^32），用于拒绝采样换算。 */
const UINT32_SPACE = 4294967296;

/* ---- 在线端点配置（admin/ips.json，与 CFG.endpoints 同结构） ---- */

/**
 * 上游端点配置文件名：生成订阅时实时拉取 `${rawBase(env)}/ips.json`，
 * 与 `CFG.endpoints` 同结构（`{"AmneziaWG":{"ips":[...],"ports":[...]},"MASQUE":{...},"MASQUE_H2":{...}}`）。
 * 老部署 / 旧 ips.json 只写 `MASQUE` 时仍同时作用于 H2 与 H3（见 resolveEndpoints 的兼容处理）。
 * 拉取失败 / 结构非法一律回退内置 `CFG.endpoints`，不影响订阅生成。
 */
const IPS_JSON_FILE = "ips.json";
/** 拉取上游端点配置的超时（毫秒），超时按失败处理（回退内置配置）。 */
const IPS_JSON_TIMEOUT_MS = 3000;
/** 上游端点配置 key 的合法形态：字母/数字开头，只含字母数字与 `_` `-`（挡住 `__proto__` 这类键）。 */
const IPS_JSON_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// mihomo 订阅模板：直接编辑下方 YAML 即可
//（__PROXIES__ / __CHAIN_PROXIES__ / __NODE_NAMES__ / __VPNGATE_PROXIES__ / __LANDING_PROXIES__
//  由 renderMihomoConfig 按行替换，注释行不参与替换）。
const MIHOMO_TEMPLATE = `
# ============================================================================
# mihomo 基础订阅模板（Warp.yaml 项目内置）
# ----------------------------------------------------------------------------
# 用途：
#   本文件是「模板」，不是可直接使用的成品配置。生成器（_worker.js）读取本文件，
#   完成占位符替换后输出最终订阅 YAML。分区顺序 = 最终输出字段顺序，请勿随意重排。
#
# 节点与分组约定（内置端点来自 _worker.js 的 CFG.endpoints；生成订阅时可由 ADMIN_RAW_BASE 的
#   ips.json 同名协议块实时覆盖，拉取失败 / 结构非法一律回退内置 CFG.endpoints）：
#   端点按协议区分 IP 与端口并交叉展开（IP 外层、端口内层；ips 里自带合法端口的条目
#   只生成 1 个该端口节点、不与 ports 交叉），序号按协议各自从 1 递增
#   节点名格式：协议-序号（不含端点，端点见各节点 server/port 字段）
#   例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1（同协议内序号各自从 1 递增）
#   协议固定三种：AmneziaWG、MASQUE_H2、MASQUE_H3（改标签见 PROTOCOL_* 常量）
#   分组为「🚀 节点选择」（select）、「⚡ 自动选择」（url-test）、「🏠 落地选择」（select），定义见下方 proxy-groups。
#   组名以 emoji 开头便于在客户端里一眼区分用途（组名含 emoji 与空格，YAML 里一律双引号）。
#   节点名含连字符与下划线（如 MASQUE_H2-1），流式列表里一律保持双引号（生成器已用 JSON.stringify 输出）。
#
# 占位符（只有这五个，名字固定，请勿新增第六个；按行替换，注释行不参与替换）：
#   __PROXIES__     位于 proxies: 之下，独占一行（保留 2 空格缩进）。
#                   生成时被替换为节点列表项，每项以 "- " 开头、整体缩进 2 空格。
#   __NODE_NAMES__  位于 proxy-groups 各分组的 proxies: 流式列表内（🚀 节点选择 / ⚡ 自动选择 各出现一次）。
#                   生成时被替换为 "节点A", "节点B" 形式的逗号分隔带引号列表。
#   __CHAIN_PROXIES__    位于 proxies: 之下（__PROXIES__ 行之后），独占一行（保留 2 空格缩进）。
#                   生成时被替换为链式落地节点（socks5 / http / https）列表项；无节点时整行删除。
#   __VPNGATE_PROXIES__  位于 proxies: 之下（__CHAIN_PROXIES__ 行之后），独占一行（保留 2 空格缩进）。
#                   生成时被替换为 VPN Gate OpenVPN 落地节点列表项；无可用节点时整行删除。
#   __LANDING_PROXIES__  位于「🏠 落地选择」分组的 proxies: 行（独占该行的值位置）。
#                   生成时被替换为 ["🚀 节点选择"] 或 ["🚀 节点选择", 链式节点..., "🇦🇺 澳大利亚-住宅-1", ...]。
#                   首项固定为「🚀 节点选择」= 不套落地（沿用 🚀 节点选择 的结果）。
#                   链式节点按 KV 数组顺序（默认添加顺序，可在管理面板拖拽调整）排在 VPN Gate 节点之前；
#                   VPN Gate 成员先排序再添加：国家代码 ASCII 升序 → 住宅优先于机房 → 序号数值升序
#                   （故 🇯🇵 日本-住宅-2 排在 🇯🇵 日本-住宅-10 前、🇯🇵 日本-住宅-* 全部排在 🇯🇵 日本-机房-* 前）。
#                   排序只作用于 VPN Gate 部分，proxies: 里的节点定义顺序不变。
#
# 校验（生成后必做，替换后的成品文件）：
#   mihomo -t -f ./warp.yaml
#
# 自检（替换是否漏做；注释行里出现占位符名属正常，故先剔除注释行）：
#   grep -vE '^[[:space:]]*#' ./warp.yaml | grep -nE '__[A-Z0-9_]+__'   # 必须无输出
#
# 兼容性：mihomo 内核 >= v1.19.25（OpenVPN 出站自该版本引入，落地节点需此版本；建议 >= v1.19.29，
#   data-ciphers / ping / handshake-timeout / tls-* 自该版本起才被解析）；已按 Clash Verge Rev /
#   Clash Party / OpenClash 的通用字段写，未使用任何只有单一客户端才认的私有字段。
#   注：FlClash 0.9.6+ 改用 Concord（Rust）内核，会因 VPN Gate 的 X.509 v1 客户端证书报
#   UnsupportedCertVersion 而 set aside 全部落地节点（WARP 节点不受影响）。
#
# 注意：本文件单独运行会因 proxies 为空（仍是占位符字符串）而报错，属预期行为。
# ============================================================================

# ---------------------------------------------------------------------------
# 1. 运行入口（客户端全局行为，通常不需要改）
# ---------------------------------------------------------------------------
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
# 降低延迟测量误差：统一用同一次握手结果，避免 urltest 抖动
unified-delay: true
tcp-concurrent: true
find-process-mode: strict
# TLS 指纹：全局字段 global-client-fingerprint 已被官方弃用，
# 需要指纹伪装请在节点内用 client-fingerprint 设置（本模板不注入）
# 仅监听本机，避免把控制端口暴露到局域网
external-controller: 127.0.0.1:9090
# 需要远程管理面板时取消下一行注释，并换成自己的强随机口令
# secret: "CHANGE_ME_TO_A_LONG_RANDOM_SECRET"

profile:
  # 记住每个分组上一次手选的节点
  store-selected: true
  # 记住 fake-ip 映射，减少重启后 DNS 抖动
  store-fake-ip: true

# ---------------------------------------------------------------------------
# 2. geodata（GEOIP 规则与 geosite: 策略依赖，必须有）
# ---------------------------------------------------------------------------
geox-url:
  geoip: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat"
  geosite: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat"
  mmdb: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb"
geo-auto-update: true
geo-update-interval: 24

# ---------------------------------------------------------------------------
# 3. DNS（fake-ip + 国内 DoH 解析，并按 geosite 分流国内外域名）
# ---------------------------------------------------------------------------
dns:
  enable: true
  ipv6: false
  # 只监听本机；需要给局域网其它设备提供 DNS（如路由器场景）时再改为 0.0.0.0:1053
  # （TUN 场景由 dns-hijack 在进程内处理，不依赖该端口对外可达）
  listen: 127.0.0.1:1053
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  # 这些域名不能走 fake-ip：局域网、NTP、STUN、腾讯登录态校验
  fake-ip-filter:
    - "+.lan"
    - "+.local"
    - "+.localhost"
    - "localhost.ptlogin2.qq.com"
    - "+.ntp.org"
    - "time.*.com"
    - "+.stun.*"
  # 引导 DNS 只能是纯 IP，不能填 DoH 域名（鸡生蛋问题）
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 业务 DNS：国内 DoH，无代理时也能直连解析
  nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  # 解析代理节点域名时用国内 DNS，避免节点域名走代理造成死锁
  proxy-server-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 按 geosite 分流：国内域名用国内 DoH，海外域名用海外 DoH（避免解析被污染）
  nameserver-policy:
    "geosite:cn":
      - https://dns.alidns.com/dns-query
      - https://doh.pub/dns-query
    "geosite:geolocation-!cn":
      - https://cloudflare-dns.com/dns-query
      - https://dns.google/dns-query

# ---------------------------------------------------------------------------
# 4. TUN（默认关闭；客户端需要全局接管流量时改为 true）
# ---------------------------------------------------------------------------
tun:
  enable: false
  stack: mixed
  # 网卡名：不填由内核按平台自动取名（macOS 只接受 utun* 前缀，指定别的名字会启动失败）
  # device: mihomo
  auto-route: true
  auto-detect-interface: true
  dns-hijack:
    - "any:53"
    - "tcp://any:53"
  # 需要强制接管（含系统级应用）时取消注释
  # strict-route: true

# ---------------------------------------------------------------------------
# 5. sniffer（从 TLS/HTTP 握手还原真实域名，提升规则命中率）
# ---------------------------------------------------------------------------
sniffer:
  enable: true
  force-dns-mapping: true
  parse-pure-ip: true
  override-destination: false
  sniff:
    HTTP:
      ports: [80, 8080-8880]
    TLS:
      ports: [443, 8443]
    QUIC:
      ports: [443, 8443]
  # 这些域名的流量不做嗅探（设备云、苹果推送）
  skip-domain:
    - "Mijia Cloud"
    - "+.push.apple.com"

# ---------------------------------------------------------------------------
# 6. proxies（占位符：生成时整行替换为节点列表，每项 2 空格缩进 + "- " 开头）
#    __CHAIN_PROXIES__ 行 = 链式落地节点（socks5 / http / https，无节点时整行删除）
#    __VPNGATE_PROXIES__ 行 = VPN Gate OpenVPN 落地节点（无可用节点时整行删除）
# ---------------------------------------------------------------------------
proxies:
  __PROXIES__
  __CHAIN_PROXIES__
  __VPNGATE_PROXIES__

# ---------------------------------------------------------------------------
# 7. proxy-groups（分组名被 rules 与生成器引用，改名需同步改 rules）
#    🚀 节点选择（手选）→ ⚡ 自动选择（测速）；两者均引用全部 WARP 节点，节点名自带协议 / 序号，便于手选与排障
#    🏠 落地选择（默认首项「🚀 节点选择」= 不套落地）→ 🚀 节点选择（沿用其结果）/ 某个落地节点（链式出口）
#    组名以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，必须双引号（JSON.stringify 风格）。
# ---------------------------------------------------------------------------
proxy-groups:
  # 主选择器：默认跟随「⚡ 自动选择」，也可手选具体节点或 DIRECT
  - name: "🚀 节点选择"
    type: select
    proxies: ["⚡ 自动选择", __NODE_NAMES__, DIRECT]
  # 延迟自动测速：全部节点里挑当前最快的
  - name: "⚡ 自动选择"
    type: url-test
    url: "https://www.gstatic.com/generate_204"
    interval: 150
    tolerance: 50
    proxies: [__NODE_NAMES__]
  # 住宅落地出口：默认首项（0 号）固定「🚀 节点选择」= 不追加落地（沿用 🚀 节点选择 的结果，保持原行为）；
  # 其余成员按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序后再添加（避免多国节点交错）；
  # 选中任一落地节点即链式：🚀 节点选择（WARP 载体，见节点块的 dialer-proxy）→ VPN Gate OpenVPN 出口
  # 注意：mihomo 的 openvpn 出站只支持 TCP，VPN Gate 侧也只发 IPv4（节点块里 udp: true 仅为内核 outbound 宣告）
  - name: "🏠 落地选择"
    type: select
    proxies: __LANDING_PROXIES__

# ---------------------------------------------------------------------------
# 8. rule-providers（规则集在线拉取 + 本地缓存，无需内置大文件）
#    镜像切换：把下方 URL 中的
#      https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/
#    整体替换为
#      https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/
#    即从 jsDelivr 换回 GitHub 直连（两条链路均已实测可用）。
#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🏠 落地选择」；
#    节点全不可用时规则集永远拉不下来（ruleCount 恒为 0），分流形同失效。
#    jsDelivr 国内可直连，故显式 proxy: DIRECT：没有可用节点也能拉到规则集。
#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🏠 落地选择。
# ---------------------------------------------------------------------------
rule-providers:
  # 内网 / RFC1918 网段（CIDR 列表，避免局域网流量被 MATCH 丢进代理）
  lan-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/lan-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/private.yaml"
  private:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/private.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.yaml"
  ads:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/ads.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ads-all.yaml"
  cn-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.yaml"
  cn-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.yaml"
  proxy-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/proxy-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.yaml"

# ---------------------------------------------------------------------------
# 9. rules（自上而下首次命中即生效，顺序不可变）
#    RULE-SET 里的 name 必须与上方 rule-providers 的 key 逐字一致；
#    target 必须是已存在的分组名，或内置策略 DIRECT / REJECT。
# ---------------------------------------------------------------------------
rules:
  # 内网 / RFC1918 网段直连，必须在最前
  - RULE-SET,lan-ip,DIRECT,no-resolve
  # 局域网 / 私有域名直连
  - RULE-SET,private,DIRECT
  # 广告拦截
  - RULE-SET,ads,REJECT
  # 国内域名直连
  - RULE-SET,cn-domain,DIRECT
  # 国内 IP 直连（no-resolve：不触发额外 DNS 解析）
  - RULE-SET,cn-ip,DIRECT,no-resolve
  # 境外域名走代理（先经「🏠 落地选择」：默认首项 🚀 节点选择 = 不套落地）
  - RULE-SET,proxy-domain,🏠 落地选择
  # geodata 兜底：国内 IP 仍直连
  - GEOIP,CN,DIRECT
  # 其余全部走代理（经「🏠 落地选择」出网）
  - MATCH,🏠 落地选择

`;

const withMask = (addr, mask) => (!addr ? "" : addr.includes("/") ? addr : addr + mask);

/**
 * YAML 端点 `server` 标量：IPv4 / 域名原样输出；合法 IPv6 先规范化为 RFC 5952 文本
 * （小写、去前导零、最长零段压缩、去方括号），再按需加双引号：
 *   - 以冒号开头或结尾的 IPv6（如 `::`、`::1`、`2001:db8::`）会被 YAML 当作映射分隔符，必须加引号，
 *     否则整份订阅无法解析；
 *   - 规范形仍为「纯数字 + 单冒号」的 IPv6（如 `1:2:3:4:5:6:7:8`）会被 YAML 1.1 解析器
 *     （PyYAML 等）当成六十进制整数，也加引号（mihomo 的 yaml.v3 不误判，但引号更通用）。
 * 其余常规 IPv6 保持裸写，非 IPv6 输出保持原样。
 * @param {string} ip 端点地址
 * @returns {string} YAML 标量文本
 */
function yamlEndpointHost(ip) {
    const host = normalizeEndpointHost(ip);
    if (!host.includes(":")) return host;
    if (host.startsWith(":") || host.endsWith(":") || /^\d+(?::\d+)+$/.test(host)) {
        return JSON.stringify(host);
    }
    return host;
}

/**
 * 端口归一化：只接受 1..65535 的整数（字符串数字亦可），其余一律返回 0。
 *
 * 类型守卫：只处理 number 与 string，其余类型（null / undefined / 对象 / 数组 / 布尔等）直接返回 0。
 * 这样即使上游 JSON 的端口条目是不可字符串化的对象（如 `{"toString":null}`，`String()` 会抛 TypeError），
 * 也只按「无效端口」处理并回退缺省端口，不会让订阅生成失败（/sub 仍 200）。
 * @param {unknown} value 端口原值（number / string / 其它非法类型）
 * @returns {number} 合法端口，或 0 表示「无效」
 */
function normalizePort(value) {
    if (typeof value !== "number" && typeof value !== "string") return 0;
    const text = String(value).trim();
    if (!/^\d{1,5}$/.test(text)) return 0;
    const port = Number(text);
    if (port < PORT_MIN || port > PORT_MAX) return 0;
    return port;
}

/**
 * 解析端点参数，支持 "ip"、"ip:port"、"[ipv6]:port" 与 {ip, port}，并自动 trim。
 *
 * 回退规则（稳健性）：
 *   - 端口缺失 / 非法（非整数、越界、非数字）→ 用 defaultPort
 *   - ip 缺失 / 非法（空串、含空白）→ ip 用 fallback.ip（显式给过合法端口时保留该端口）
 *
 * 注意：本函数无法区分「端口是显式写的」还是「回退到 defaultPort 的」。
 * 需要判断 ips 条目是否自带端口时用 explicitPortOf（返回 0 表示没有合法显式端口）。
 *
 * @param {string|{ip?: string, port?: number|string}|null|undefined} endpoint 端点原值
 * @param {number} defaultPort 端点没写端口时使用的端口
 * @param {{ip: string, port: number}} fallback 端点为空/非法时的兜底端点
 * @returns {{ip: string, port: number}} 解析后的端点
 */
function parseEndpoint(endpoint, defaultPort, fallback) {
    let ip = "";
    let portRaw;

    if (typeof endpoint === "string") {
        const text = endpoint.trim();
        if (text) {
            const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(text);
            if (bracketed) {
                // [ipv6]:port 形式
                ip = bracketed[1].trim();
                portRaw = bracketed[2];
            } else {
                const first = text.indexOf(":");
                const last = text.lastIndexOf(":");
                if (first === -1) {
                    ip = text;
                } else if (first === last) {
                    // 恰好一个冒号才是 ip:port；首个冒号在 0 位说明缺 ip（如 ":443"），交给兜底
                    ip = text.slice(0, first).trim();
                    portRaw = text.slice(first + 1).trim();
                } else {
                    // 多个冒号 → 裸 IPv6，不拆端口
                    ip = text;
                }
            }
        }
    } else if (endpoint && typeof endpoint === "object") {
        ip = typeof endpoint.ip === "string" ? endpoint.ip.trim() : "";
        portRaw = endpoint.port;
    }

    const port = normalizePort(portRaw) || normalizePort(defaultPort) || fallback.port;
    if (!ip || /\s/.test(ip)) return { ip: fallback.ip, port };
    return { ip, port };
}

/**
 * 取 endpoints 配置里单条 ips 条目**自带的显式端口**（归一化为 1..65535；没有 / 非法返回 0）。
 *
 * 与 parseEndpoint 的拆分规则严格一致，但**不套缺省端口**，因此能区分「条目显式带了端口」
 * 与「端口只是回退出来的」：
 *   - 字符串：trim 后为空 → 0；`[ipv6]:port` → 取冒号后的端口并 normalizePort；
 *     恰好一个冒号且不在首位（`first === last && first > 0`）才是 `ip:port`，同样 normalizePort；
 *     无冒号 / 多个冒号（裸 IPv6）/ 冒号在首位（缺 ip，如 ":443"）→ 0；
 *   - 对象 `{ip, port}`（与 parseEndpoint 的对象支持保持一致）→ `normalizePort(entry.port)`；
 *   - 其它类型 → 0。
 *
 * 端口部分非法（"host:abc"、"host:70000"、"host:"、空白等）一律返回 0，调用方按
 * 「没有显式端口」处理（仍与 ports 列表交叉展开）。
 *
 * @param {unknown} entry ips 条目原值（字符串 / 对象 / 其它）
 * @returns {number} 合法显式端口（1..65535），或 0 表示「没有合法显式端口」
 */
function explicitPortOf(entry) {
    if (typeof entry === "string") {
        const text = entry.trim();
        if (!text) return 0;
        const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(text);
        if (bracketed) return normalizePort(bracketed[2]);
        const first = text.indexOf(":");
        const last = text.lastIndexOf(":");
        if (first === -1 || first !== last || first <= 0) return 0;
        return normalizePort(text.slice(first + 1));
    }
    if (entry && typeof entry === "object") return normalizePort(/** @type {{port?: unknown}} */ (entry).port);
    return 0;
}

/**
 * 取某协议的缺省端点（端点参数为空或非法时的兜底）。
 * AmneziaWG 用 162.159.192.1:2408；MASQUE 用 dev.serverV4（缺则 162.159.198.2）:443。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 兜底）
 * @returns {{ip: string, port: number}}
 */
function defaultEndpoint(protocol, masque) {
    if (protocol === PROTOCOL_AWG) return { ip: AWG_DEFAULT_IP, port: AWG_DEFAULT_PORT };
    return {
        ip: (masque && masque.serverV4) || MASQUE_DEFAULT_IP,
        port: normalizePort(CFG.masquePort) || MASQUE_DEFAULT_PORT,
    };
}

/**
 * 是否为普通对象（排除 null 与数组）——校验端点配置块用。
 * @param {unknown} value 待判断的值
 * @returns {boolean}
 */
function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 归一化协议块里的可选 `ipv6s` 字段：非空数组才有效（复制一份），其余返回 null。
 * 端口不单独配置，统一复用该协议原有的 `ports` 字段。
 * @param {unknown} value 协议块里的 ipv6s 值
 * @returns {unknown[]|null} 合法 ipv6s 数组副本，非法时 null
 */
function normalizeIpv6s(value) {
    return Array.isArray(value) && value.length > 0 ? value.slice() : null;
}

/**
 * 从上游 ips.json 的解析结果里挑出合法端点配置块（「一个有效块都没有」返回 null）。
 *
 * 合法条件（逐 key 判定）：key 形态合法（`IPS_JSON_KEY_RE`）、配置块是普通对象、
 * `ips` 是非空数组、`ports` 是非空数组。合法的块复制成 `{ips:[...], ports:[...]}`
 * 进入结果集；可选 `ipv6s` 字段为非空数组时一并保留（供 IPv6 来源的订阅追加补充节点，
 * 端口复用该块的 `ports`）。非法的块整体跳过（该 key 保留内置回退）；非法 `ipv6s`
 * 仅丢弃 ipv6s 字段，不影响 IPv4 配置。
 *
 * @param {unknown} data `await res.json()` 的解析结果
 * @returns {Record<string, {ips: unknown[], ports: unknown[], ipv6s?: unknown[]}>|null} 合法配置块集合，无有效块时 null
 */
function pickRemoteEndpoints(data) {
    if (!isPlainObject(data)) return null;
    const picked = /** @type {Record<string, {ips: unknown[], ports: unknown[], ipv6s?: unknown[]}>} */ ({});
    let count = 0;
    for (const key of Object.keys(data)) {
        if (!IPS_JSON_KEY_RE.test(key)) continue;
        const block = data[key];
        if (!isPlainObject(block)) continue;
        if (!Array.isArray(block.ips) || block.ips.length === 0) continue;
        if (!Array.isArray(block.ports) || block.ports.length === 0) continue;
        const item = /** @type {{ips: unknown[], ports: unknown[], ipv6s?: unknown[]}} */ ({ ips: block.ips.slice() });
        const ipv6s = normalizeIpv6s(block.ipv6s);
        if (ipv6s) item.ipv6s = ipv6s;
        item.ports = block.ports.slice();
        picked[key] = item;
        count += 1;
    }
    return count ? picked : null;
}

/**
 * 实时拉取上游端点配置 `${rawBase(env)}/ips.json`（3 秒超时，仅 2xx 视为成功）。
 *
 * 任何失败（网络异常 / 超时 / 非 2xx / 响应不是 JSON / 结构非法）都返回 null，
 * 绝不抛错：调用方按「没有远程配置」回退内置 `CFG.endpoints`。
 *
 * 上游请求不设置固定的 User-Agent：只有调用方传来非空 `ua`（访问者请求的 User-Agent）时
 * 才原样透传该头，`ua` 为空串时不设置 `User-Agent`（不伪造、不落回固定 UA）。
 * @param {object} env Worker 环境（ADMIN_RAW_BASE 可选）
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传；空串表示不设置上游 UA 头）
 * @returns {Promise<Record<string, {ips: unknown[], ports: unknown[]}>|null>} 合法远程配置块，或 null
 */
async function fetchRemoteEndpoints(env, ua = "") {
    const embeddedIps = embeddedText(IPS_JSON_FILE);
    if (embeddedIps !== null) {
        try { return pickRemoteEndpoints(JSON.parse(embeddedIps)); } catch { /* fall through to remote */ }
    }
    const headers = /** @type {Record<string, string>} */ ({});
    if (typeof ua === "string" && ua) headers["User-Agent"] = ua;
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
    }, IPS_JSON_TIMEOUT_MS);
    try {
        const res = await fetch(`${rawBase(env)}/${IPS_JSON_FILE}`, {
            method: "GET",
            headers,
            signal: controller.signal,
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        return pickRemoteEndpoints(data);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 解析本次请求实际使用的端点配置：内置 `CFG.endpoints` 打底，上游 ips.json 的同名 key 覆盖。
 *
 * 浅合并语义：远程合法的 key 覆盖内置同名 key，远程缺失 / 非法的 key 保留内置回退。
 * 返回新对象（不修改全局 `CFG.endpoints`），避免并发请求互相污染。
 *
 * 向下兼容（老格式远程 ips.json 只有共享键 MASQUE、没有 MASQUE_H2 / MASQUE_H3）：
 * 此时保持老语义「MASQUE 同时控制 H2 与 H3」——移除内置的单独协议键，让 H2 / H3 都回落到
 * 远程 MASQUE；若远程已显式给出某协议的单独键，则该协议用远程单独键，不受影响。
 * @param {object} env Worker 环境
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传给上游；空串则上游请求不设置 UA 头）
 * @returns {Promise<object>} 本次请求使用的端点配置（永不为 null）
 */
async function resolveEndpoints(env, ua = "") {
    const base = isPlainObject(CFG.endpoints) ? CFG.endpoints : {};
    const remote = await fetchRemoteEndpoints(env, ua);
    const merged = { ...base, ...(remote || {}) };
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    if (remote && hasOwn(remote, MASQUE_ENDPOINT_KEY)) {
        // 旧版 ips.json 只写了共享 MASQUE：不能被内置新增的 MASQUE_H2（或未来内置的 MASQUE_H3）抢占，
        // 否则老用户自定义的 MASQUE 对 H2 会悄悄失效。
        for (const protocol of [PROTOCOL_H2, PROTOCOL_H3]) {
            if (!hasOwn(remote, protocol)) delete merged[protocol];
        }
    }
    return merged;
}

/**
 * 取某协议的端点配置块（默认取 `CFG.endpoints` 里的 `{ips, ports}`）。
 * 查找顺序：先按协议名取（如 MASQUE_H2 / MASQUE_H3 单独覆盖自己的 IP 与端口），
 * 该协议没有单独配置块时，MASQUE 系列再回落到老的共享键 MASQUE（向下兼容）。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取的合并结果）
 * @returns {{ips?: unknown[], ports?: unknown[], ipv6s?: unknown[]}|null} 端点配置块，缺失时 null
 */
function endpointConfig(protocol, endpoints = CFG.endpoints) {
    const all = isPlainObject(endpoints) ? endpoints : {};
    const own = all[protocol];
    if (isPlainObject(own)) return own;
    if (protocol === PROTOCOL_AWG) return null;
    const shared = all[MASQUE_ENDPOINT_KEY];
    return isPlainObject(shared) ? shared : null;
}

/**
 * 解析严格 IPv4 点分十进制为 32 位无符号整数。
 * 仅接受 4 段十进制 0–255（不接受十六进制、简写或空段），否则返回 null。
 * @param {string} text 已 trim 的 IPv4 文本
 * @returns {number|null} 32 位无符号整数，非法返回 null
 */
function parseIpv4(text) {
    if (typeof text !== "string") return null;
    const parts = text.split(".");
    if (parts.length !== IPV4_OCTET_COUNT) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet > IPV4_OCTET_MAX) return null;
        value = value * 256 + octet;
    }
    return value >>> 0;
}

/**
 * 32 位无符号整数转 IPv4 点分十进制。
 * @param {number} value 32 位整数（高位溢出部分忽略）
 * @returns {string} 形如 "162.159.192.37" 的 IPv4 字符串
 */
function formatIpv4(value) {
    const n = value >>> 0;
    return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");
}

/**
 * 用 crypto.getRandomValues 在 [0, size) 上近似均匀取一个整数。
 * 采用拒绝采样消除取模偏差（避免 Math.random() * size 在 2^32 量级上的精度/分布问题）。
 * @param {number} size 取样空间大小，取值 1..2^32（含 2^32；非法/≤1 时按 1 处理）
 * @returns {number} [0, size) 内的随机整数
 */
function randomUint32Below(size) {
    const span = Math.floor(Number(size));
    if (!(span > 1)) return 0;
    // 有效区间 [0, limit)：limit 是 span 的最大整数倍且 ≤ 2^32，仅此区间内取模才等概率
    const limit = Math.floor(UINT32_SPACE / span) * span;
    const buf = new Uint32Array(1);
    for (; ;) {
        crypto.getRandomValues(buf);
        const r = buf[0];
        if (r < limit) return r % span;
    }
}

/**
 * 解析 IPv4 CIDR（a.b.c.d/p）并在网段内随机取一个主机地址。
 *
 * 规则：
 *   - 仅识别严格 IPv4 CIDR：4 段十进制 0–255 + 整数 prefix 0–32，允许首尾空白；
 *   - prefix ≤ 30：排除网络地址（主机位全 0）与广播地址（主机位全 1），在可用主机地址中均匀随机；
 *   - prefix 为 31 / 32：使用网段内全部地址（/31 两个地址，/32 即该地址本身）；
 *   - 任何非法输入返回 null（调用方回退该协议缺省 IP），不会把带 "/" 的原始串泄漏出去。
 *
 * @param {string} text CIDR 文本（可含首尾空白）
 * @returns {string|null} 随机选出的 IPv4 点分十进制，或 null 表示非法 CIDR
 */
function randomIpFromCidr(text) {
    if (typeof text !== "string") return null;
    const match = /^([^/\s]+)\/(\d{1,2})$/.exec(text.trim());
    if (!match) return null;
    const base = parseIpv4(match[1]);
    if (base === null) return null;
    const prefix = Number(match[2]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > IPV4_PREFIX_MAX) return null;

    // 主机位数 → 网段大小（1 .. 2^32，2^32 在 double 下精确表示）与主机位掩码
    const hostBits = IPV4_PREFIX_MAX - prefix;
    const size = Math.pow(2, hostBits);
    const hostMask = size - 1;
    // 网络地址（主机位清零）。~hostMask 是 32 位按位取反，结果用 >>> 0 还原为无符号
    const network = ((base & ~hostMask) >>> 0);

    // 可用主机地址区间：[usableStart, usableStart + usableCount)
    const usableStart = prefix <= 30 ? 1 : 0;
    const usableCount = prefix <= 30 ? size - 2 : size;
    if (usableCount <= 0) return null;
    const offset = usableStart + randomUint32Below(usableCount);
    return formatIpv4((network + offset) >>> 0);
}

/**
 * 解析 IPv6 字面量为 128 位无符号整数（支持 `::` 压缩、大小写与末尾内嵌 IPv4）。
 * 仅用于端点配置与来源地址判定，严格拒绝空串、空白、`%zone` 与非法段。
 * @param {string} text IPv6 文本（可带方括号）
 * @returns {BigInt|null} 128 位整数，非法返回 null
 */
function parseIpv6BigInt(text) {
    if (typeof text !== "string") return null;
    let s = text.trim().toLowerCase();
    if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
    if (!s || /\s/.test(s) || s.includes("%")) return null;
    // 内嵌 IPv4 只能出现在整个地址的末尾（最后一个冒号之后），且不能带前导零
    if (s.includes(".")) {
        const lastColon = s.lastIndexOf(":");
        if (lastColon < 0) return null;
        if (s.slice(0, lastColon).includes(".")) return null;
        if (!s.slice(lastColon + 1).includes(".")) return null;
    }

    const parsePart = (part) => {
        if (part === "") return [];
        const segs = part.split(":");
        const out = [];
        for (let i = 0; i < segs.length; i += 1) {
            const seg = segs[i];
            if (!seg) return null;
            if (seg.includes(".")) {
                if (i !== segs.length - 1) return null;
                const v4 = parseIpv4(seg);
                if (v4 === null) return null;
                if (seg.split(".").some((p) => p.length > 1 && p.startsWith("0"))) return null;
                out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
                out.push(parseInt(seg, 16));
            }
        }
        return out;
    };

    const halves = s.split("::");
    let groups;
    if (halves.length > 2) return null;
    if (halves.length === 2) {
        const left = parsePart(halves[0]);
        const right = parsePart(halves[1]);
        if (!left || !right) return null;
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        groups = [...left, ...new Array(missing).fill(0), ...right];
    } else {
        const all = parsePart(s);
        if (!all || all.length !== 8) return null;
        groups = all;
    }
    let value = 0n;
    for (const g of groups) value = (value << 16n) | BigInt(g);
    return value;
}

/**
 * 把 128 位无符号整数格式化为 RFC 5952 风格的压缩 IPv6 文本（小写，最长连续 0 段压缩为 ::）。
 * @param {BigInt} value 128 位整数
 * @returns {string} IPv6 文本
 */
function formatIpv6(value) {
    let n = BigInt(value) & ((1n << 128n) - 1n);
    const groups = new Array(8);
    for (let i = 7; i >= 0; i -= 1) {
        groups[i] = Number(n & 0xffffn);
        n >>= 16n;
    }
    let bestStart = -1;
    let bestLen = 0;
    for (let i = 0; i < 8;) {
        if (groups[i] !== 0) {
            i += 1;
            continue;
        }
        let j = i;
        while (j < 8 && groups[j] === 0) j += 1;
        if (j - i > bestLen) {
            bestStart = i;
            bestLen = j - i;
        }
        i = j;
    }
    if (bestLen < 2) return groups.map((g) => g.toString(16)).join(":");
    const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
    const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
    return `${left}::${right}`;
}

/**
 * 判断文本是否为合法 IPv6 字面量（可带方括号；不接受带端口写法与 IPv4）。
 * @param {string} text 待判断文本
 * @returns {boolean}
 */
function isIpv6Address(text) {
    if (typeof text !== "string") return false;
    const s = text.trim();
    if (!s || !s.includes(":")) return false;
    return parseIpv6BigInt(s) !== null;
}

/**
 * 端点地址归一化：合法 IPv6 字面量（可带方括号、大小写、未压缩、内嵌 IPv4）统一成
 * RFC 5952 规范文本（小写、去前导零、最长零段压缩为 `::`、去掉方括号）；
 * IPv4 / 域名 / 非法串原样返回。导出 YAML 与小火箭链接共用，避免方括号嵌套或非规范写法。
 * @param {string} ip 端点地址
 * @returns {string} 规范化后的端点地址
 */
function normalizeEndpointHost(ip) {
    const value = isIpv6Address(ip) ? parseIpv6BigInt(ip) : null;
    return value === null ? String(ip) : formatIpv6(value);
}

/**
 * 解析 IPv6 CIDR（如 `2606:4700:d0::/48`）并在网段内随机取一个地址。
 * 规则：prefix 0..128 合法；/128 返回原地址本身；prefix < 128 清零主机位后随机填充主机位，
 * 并避开全零主机位（网络地址）。非法输入返回 null（IPv6 补充端点会跳过该条目，不写入非法串）。
 * @param {string} text IPv6 CIDR 文本（可含首尾空白）
 * @returns {string|null} 随机 IPv6 地址，或 null
 */
function randomIpv6FromCidr(text) {
    if (typeof text !== "string") return null;
    const match = /^([^/\s]+)\/(\d{1,3})$/.exec(text.trim());
    if (!match) return null;
    const base = parseIpv6BigInt(match[1]);
    if (base === null) return null;
    const prefix = Number(match[2]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const hostBits = 128 - prefix;
    if (hostBits === 0) return formatIpv6(base);
    const allOnes = (1n << 128n) - 1n;
    const hostMask = (1n << BigInt(hostBits)) - 1n;
    const network = base & (allOnes ^ hostMask);
    const byteLen = Math.ceil(hostBits / 8);
    const bytes = new Uint8Array(byteLen);
    crypto.getRandomValues(bytes);
    let rand = 0n;
    for (const b of bytes) rand = (rand << 8n) | BigInt(b);
    rand &= hostMask;
    if (rand === 0n) rand = 1n; // 避开网络地址；hostBits >= 1 时 1 一定在主机位范围内
    return formatIpv6(network | rand);
}

/**
 * 把某协议的端点配置展开成节点端点列表（默认 **IP 外层、端口内层** 的笛卡尔积）。
 *
 * 两种 ips 条目形态：
 *   - **自带合法端口**（"engage.cloudflareclient.com:4500"、"211.47.66.131:50044"、
 *     "[2001:db8::1]:4500"、{ip, port} 等，端口由 explicitPortOf 判定）→ **只生成 1 个节点**，
 *     端口就用该条目预设的端口，**不再与 ports 列表交叉展开**；
 *   - **不带端口 / 端口非法**（普通 IP、域名、裸 IPv6、IPv4 CIDR、"host:abc"、"host:70000"、"host:"）→
 *     与下方 ports 列表交叉展开（端口一律以 ports 为准，端口部分由 parseEndpoint 丢弃）。
 *
 * ips 条目支持：普通 IP / 域名 / IPv6 字面量（原样保留），以及严格 IPv4 CIDR
 * （如 "162.159.192.0/24"：每次生成订阅时在网段内随机取一个主机地址，prefix ≤ 30 排除
 * 网络地址与广播地址，/31、/32 不过滤；每个 CIDR 条目仍只产生 1 个 IP）。
 * CIDR 条目也可以带显式端口（如 "162.159.192.0/24:4500"）：随机得到的 IP + 固定 4500 单节点
 * （parseEndpoint 会先把 `:4500` 拆掉，不会把端口混进 CIDR 解析）。
 *
 * 稳健性：配置缺失 / ips 为空 → 回退该协议缺省 IP；ports 为空 → 回退该协议缺省端口；
 * 非法 CIDR → 回退该协议缺省 IP（不把带 "/" 的原始串写进节点）；
 * 每个组合都过一遍 parseEndpoint，非法 ip / 端口按协议缺省值回退。
 * 因此无论配置怎么缺，都会至少返回 1 个端点（该协议的缺省单端点）。
 *
 * 条目顺序即输出顺序（生成proxies / 生成Shadowrocket链接按返回数组顺序编号，两条路径节点数一致）。
 * 节点数统计见 统计节点数：两者共用 explicitPortOf / endpointNodeCount 判定，不会漂移。
 *
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 缺省 IP）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 来源为 IPv6 请求时追加该协议 `ipv6s` 的补充端点（端口复用 `ports`；默认 false）
 * @returns {Array<{ip: string, port: number}>} 展开后的端点列表，长度 ≥ 1
 */
function expandEndpoints(protocol, masque, endpoints = CFG.endpoints, includeIpv6 = false) {
    const fallback = defaultEndpoint(protocol, masque);
    const config = endpointConfig(protocol, endpoints);
    const rawIps = config && Array.isArray(config.ips) ? config.ips : [];
    const rawPorts = config && Array.isArray(config.ports) ? config.ports : [];
    const list = expandEndpointEntries(rawIps, rawPorts, fallback);
    if (!includeIpv6) return list;
    const ipv6s = config ? normalizeIpv6s(config.ipv6s) : null;
    if (!ipv6s) return list;
    // ipv6s 不单独配端口，统一复用该协议原有 ports
    return list.concat(expandEndpointEntries(ipv6s, rawPorts, fallback, { ipv6: true }));
}

/**
 * 展开一组 ips / ports（IPv4 与 IPv6 共用）。
 * IPv4：非法 CIDR 回退 fallback.ip（保持旧行为）；
 * IPv6：CIDR 走 randomIpv6FromCidr，非法 / 非 IPv6 条目直接跳过（不写入 IPv4 兜底，避免重复节点）。
 * @param {unknown[]} rawIps ips 条目数组
 * @param {unknown[]} rawPorts ports 数组
 * @param {{ip: string, port: number}} fallback 缺省端点
 * @param {{ipv6?: boolean}} [options] ipv6 标记
 * @returns {Array<{ip: string, port: number}>} 端点列表
 */
function expandEndpointEntries(rawIps, rawPorts, fallback, { ipv6 = false } = {}) {
    const ips = rawIps.length ? rawIps : [fallback.ip];
    const ports = rawPorts.length ? rawPorts : [fallback.port];
    const list = [];
    for (const ip of ips) {
        // 条目自带合法端口 → 只出 1 个该端口节点（忽略 ports 列表）；否则与全部 ports 交叉
        const presetPort = explicitPortOf(ip);
        // ip 部分也过一遍 parseEndpoint：带端口写法会先拆掉端口（如 CIDR:port / 域名:port）
        const ipOnly = parseEndpoint(ip, fallback.port, fallback).ip;
        let resolvedIp;
        if (ipOnly.includes("/")) {
            // IPv4 / IPv6 CIDR 各自随机取一个主机地址；IPv4 非法 CIDR 回退缺省 IP，IPv6 非法条目跳过
            resolvedIp = ipv6 ? randomIpv6FromCidr(ipOnly) : randomIpFromCidr(ipOnly);
            if (!resolvedIp) {
                if (ipv6) continue;
                resolvedIp = fallback.ip;
            }
        } else {
            resolvedIp = ipOnly;
            if (ipv6 && !isIpv6Address(resolvedIp)) continue;
        }
        // 合法 IPv6 统一规范为 RFC 5952 文本（字符串条目已去方括号，对象条目可能带方括号，这里一并处理）；
        // IPv4 与域名原样返回，非 IPv6 输出不受影响
        resolvedIp = normalizeEndpointHost(resolvedIp);
        if (presetPort > 0) {
            list.push(parseEndpoint({ ip: resolvedIp, port: presetPort }, fallback.port, fallback));
            continue;
        }
        for (const port of ports) {
            list.push(parseEndpoint({ ip: resolvedIp, port: /** @type {string|number} */ (port) }, fallback.port, fallback));
        }
    }
    return list;
}

/**
 * 单条 ips 条目在该协议下会生成多少个节点（expandEndpoints 与 统计节点数 共用的唯一判定）。
 * 自带合法显式端口 → 1（不与 ports 交叉）；否则 → ports 数量（调用方保证 ≥ 1）。
 * @param {unknown} entry ips 条目原值
 * @param {number} portCount 该协议生效的端口个数（ports 为空时调用方按 1 传入）
 * @returns {number} 该条目贡献的节点数
 */
function endpointNodeCount(entry, portCount) {
    return explicitPortOf(entry) > 0 ? 1 : portCount;
}

/**
 * 统计某份端点配置下各协议的节点数，产出公开统计接口（/stats）的 JSON 数据。
 *
 * 计数规则与 expandEndpoints 的展开规则完全一致（同一份 endpointConfig 解析结果 + 同一个
 * endpointNodeCount 判定）：配置块缺失 / ips 为空 → 按 1 个（无显式端口的）IP 计；
 * ports 为空 → 按 1 个端口计；逐 ips 条目求和：自带合法显式端口的条目计 1，其余计 ports 数量。
 * 字段名直接用协议原名（PROTOCOL_ORDER：AmneziaWG / MASQUE_H2 / MASQUE_H3），键顺序与协议顺序一致，
 * 末尾 `total` 为各协议节点数之和。默认内置配置返回形如
 * `{ ok: true, AmneziaWG: 60, MASQUE_H2: 14, MASQUE_H3: 28, total: 102 }`。
 *
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @returns {object} 统计对象（`ok` + 各协议节点数 + `total`）
 */
function 统计节点数(endpoints = CFG.endpoints) {
    const counts = {};
    let total = 0;
    for (const protocol of PROTOCOL_ORDER) {
        const config = endpointConfig(protocol, endpoints);
        const rawIps = config && Array.isArray(config.ips) ? config.ips : [];
        const rawPorts = config && Array.isArray(config.ports) ? config.ports : [];
        // 与 expandEndpoints 的取值一致：ips 为空视为 1 个缺省 IP 条目（无显式端口，此处用 null 占位），
        // ports 为空视为 1 个缺省端口
        const entries = rawIps.length ? rawIps : [null];
        const portCount = rawPorts.length ? rawPorts.length : 1;
        let count = 0;
        for (const entry of entries) count += endpointNodeCount(entry, portCount);
        counts[protocol] = count;
        total += count;
    }
    return { ok: true, ...counts, total };
}

/**
 * 分配唯一节点名：与已用名冲突时追加 -2 / -3 …（Clash/mihomo 不允许重名节点，
 * 重名会导致整份配置加载失败）。
 * @param {Set<string>} used 已用名集合（原地更新）
 * @param {string} base 基础名
 * @returns {string} 唯一节点名
 */
function uniqueNodeName(used, base) {
    if (!used.has(base)) {
        used.add(base);
        return base;
    }
    for (let i = 2; i <= 99; i += 1) {
        const candidate = `${base}-${i}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    throw new Error(`节点名冲突过多，无法为 ${base} 分配唯一名称`);
}

// AmneziaWG I1 伪造 DNS A 应答的域名池。
// 约束：① 域名本身托管在 Cloudflare（A 记录天然是 CF anycast IP，与 WARP 端点同属 CF 网络，
// 避免「应答指向非 CF IP、流量却发往 CF 端点」的语义矛盾）；② 选国内可正常访问、未被墙的站点，
// 不使用 google / medium / quora / patreon 等敏感域名；③ IP 取近期真实解析结果。
const AWG_I1_PROFILES = [
    { host: "www.cloudflare.com", ips: ["104.16.123.96", "104.16.124.96"] },
    { host: "www.ifanr.com", ips: ["172.66.132.166", "172.66.140.72"] },
    { host: "www.made-in-china.com", ips: ["104.18.15.186", "104.18.14.186"] },
    { host: "www.shopify.com", ips: ["104.18.42.163", "172.64.145.93"] },
    { host: "www.canva.com", ips: ["104.16.102.112", "104.16.103.112"] },
    { host: "www.udemy.com", ips: ["104.16.142.237", "104.16.143.237"] },
    { host: "www.paypal.com", ips: ["104.18.6.168", "104.18.7.168"] },
    { host: "www.digitalocean.com", ips: ["104.19.174.68", "104.19.173.68"] },
    { host: "www.namecheap.com", ips: ["104.19.251.10", "104.19.250.10"] },
    { host: "www.gitlab.com", ips: ["172.65.251.78"] },
    { host: "www.shein.com", ips: ["104.18.0.237", "104.18.1.237"] },
];
// 真实 DNS 应答常见 TTL 档位，避免固定 4186 这种显眼值
const AWG_I1_TTL = [60, 120, 300, 600, 900, 1800, 3600];

/**
 * 生成一个 AmneziaWG 混淆参数的结构化取值（不依赖任何输出格式）。
 *
 * 取值约束（与 WARP / 标准 WG 兼容性相关，勿随意改动）：
 *   - s1/s2 固定 0、h1..h4 固定 1..4：保持标准 WireGuard 握手类型字，改了 WARP 服务端不认；
 *   - jc=4..6、jmin=10..50、jmax=jmin+20..100：落在已验证可用区间内，仅做客户端侧
 *     握手前垃圾噪声，WARP 服务端丢弃，不参与握手解析；
 *   - i1：DNS A 应答伪装包（qc=0x8180，RD/RA 置位），从域名池 + TTL 档位中选，
 *     2 字节 DNS 事务 ID 仍由客户端 `<r 2>` 运行时随机。
 *
 * 全部取值由 `${dev.privateKey}|${endpoint.ip}|${endpoint.port}` 的 md5 派生：
 * 同一节点每次拉订阅结果稳定（可复算、不抖动），不同节点/不同用户各不相同，
 * 不会出现全网共用一套固定混淆指纹的问题。
 *
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {{jc: number, jmin: number, jmax: number,
 *            s1: number, s2: number, h1: number, h2: number, h3: number, h4: number,
 *            i1: string}} 混淆参数字段（YAML 与 Shadowrocket 共用）
 */
function awgObfsFields(dev, endpoint) {
    const seed = md5(`${dev.privateKey}|${endpoint.ip}|${endpoint.port}|awg-obfs`);
    const pick = (start, span) => parseInt(seed.slice(start, start + 4), 16) % span;

    const jc = 4 + pick(0, 3);               // 4..6
    const jmin = 10 + pick(4, 41);           // 10..50
    const jmax = jmin + 20 + pick(8, 81 - jmin); // jmin+20 .. 100

    const profile = AWG_I1_PROFILES[pick(12, AWG_I1_PROFILES.length)];
    const ip = profile.ips[pick(16, profile.ips.length)].split(".").map(Number);
    const ttl = AWG_I1_TTL[pick(20, AWG_I1_TTL.length)];

    // 构造 DNS 应答报文（不含开头的 2 字节事务 ID，由 <r 2> 运行时生成）：
    //   12 字节头（2 字节 ID 运行时补）→ QNAME → QTYPE/QCLASS → 应答（c00c 指针 → QNAME）
    const pkt = [0x81, 0x80, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];
    for (const label of profile.host.split(".")) {
        pkt.push(label.length);
        for (let i = 0; i < label.length; i++) pkt.push(label.charCodeAt(i));
    }
    pkt.push(0x00, 0x00, 0x01, 0x00, 0x01);                      // QNAME 结束 + QTYPE=A/QCLASS=IN
    pkt.push(0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01);                // 应答名指针 + TYPE=A/CLASS=IN
    pkt.push((ttl >>> 24) & 255, (ttl >>> 16) & 255, (ttl >>> 8) & 255, ttl & 255, 0x00, 0x04);
    pkt.push(ip[0], ip[1], ip[2], ip[3]);
    const hex = pkt.map((b) => (b & 255).toString(16).padStart(2, "0")).join("");

    // 结构化结果：YAML（awgObfsOption）与 Shadowrocket（wg:// 的 obfsParam JSON）共用同一套派生，
    // 避免两处各自取值后发生漂移。
    return {
        jc,
        jmin,
        jmax,
        s1: 0,
        s2: 0,
        h1: 1,
        h2: 2,
        h3: 3,
        h4: 4,
        i1: `<r 2><b 0x${hex}>`,
    };
}

/**
 * 生成 amnezia-wg-option 的内联文本（mihomo YAML 用）。
 * 取值来源见 awgObfsFields；本函数的输出必须保持逐字节稳定。
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {string} 可直接嵌入 YAML 的 `{jc: ..., i1: "..."}` 单行文本
 */
function awgObfsOption(dev, endpoint) {
    const f = awgObfsFields(dev, endpoint);
    return `{jc: ${f.jc}, jmin: ${f.jmin}, jmax: ${f.jmax}, s1: ${f.s1}, s2: ${f.s2}, `
        + `h1: ${f.h1}, h2: ${f.h2}, h3: ${f.h3}, h4: ${f.h4}, i1: "${f.i1}"}`;
}

/**
 * 生成一个 AmneziaWG（wireguard + amnezia-wg-option）节点。
 *
 * peer 下输出 `reserved: [b0, b1, b2]`（取自设备记录，见 wgReserved；旧记录兜底 0, 0, 0）。
 *
 * @param {object} dev AmneziaWG 设备记录（KV warp:wg:v1，含 privateKey）
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint]
 *        连接端点：字符串 "ip" 或 "ip:port"，或对象 {ip, port}。
 *        省略/为空时回退 162.159.192.1；端口缺失/非法时回退 2408。
 * @param {string} [name] 节点名；省略时用纯协议标签 AmneziaWG
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG) {
    assertWgPrivateKey(dev.privateKey);
    const fallback = defaultEndpoint(PROTOCOL_AWG, undefined);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const v6 = CFG.enableIpv6 && dev.addressV6 ? `\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";
    const allowed = v6 ? "['0.0.0.0/0', '::/0']" : "['0.0.0.0/0']";
    // reserved 是每个设备各自的 3 字节（来自注册响应 client_id），旧记录兜底 0, 0, 0
    const reserved = wgReserved(dev).join(", ");
    return `
  - name: ${JSON.stringify(String(name))}
    type: wireguard
    private-key: "${dev.privateKey}"${v6}
    ip: 172.16.0.2
    peers:
      - server: ${yamlEndpointHost(target.ip)}
        port: ${target.port}
        public-key: "${dev.serverPublicKey || WG_SERVER_PUBLIC_KEY}"
        reserved: [${reserved}]
        allowed-ips: ${allowed}
        persistent-keepalive: 25
    amnezia-wg-option: ${awgObfsOption(dev, target)}
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE 节点（network 决定 quic → H3 / h2 → H2）。
 *
 * @param {object} dev MASQUE 设备记录（KV warp:masque:v1，含 publicKey）
 * @param {string|{ip?: string, port?: number|string}|null|undefined} endpoint
 *        连接端点："ip" / "ip:port" / {ip, port}；省略时用 dev.serverV4 || 162.159.198.2，
 *        端口缺失/非法时回退 CFG.masquePort || 443（不再取 dev.ports[0]）。
 * ip / ipv6 输出裸地址（不带掩码，缺省回退 172.16.0.2），与 GetAmneziaWG 的裸 IP 写法一致。
 *
 * @param {string} name 节点名
 * @param {"quic"|"h2"} network 传输网络
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function masqueNode(dev, endpoint, name, network) {
    if (!dev || !dev.publicKey) throw new Error("MASQUE 设备缺少边缘公钥，无法 pinning");
    const protocol = network === "h2" ? PROTOCOL_H2 : PROTOCOL_H3;
    const fallback = defaultEndpoint(protocol, dev);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    // ip / ipv6 去掉掩码输出裸地址：mihomo 对无 "/" 的 ip / ipv6 会自动补 /32 / /128，
    // 最终前缀解析不变，同时兼容按裸 IP 校验 ip 字段的客户端（如 iOS Karing，issue #32）
    const ip = String(dev.addressV4 || "").split("/")[0].trim() || "172.16.0.2";
    const ipv6 = CFG.enableIpv6 && dev.addressV6 ? String(dev.addressV6).split("/")[0].trim() : "";
    const v6 = ipv6 ? `\n    ipv6: ${ipv6}` : "";
    return `
  - name: ${JSON.stringify(String(name))}
    type: masque
    server: ${yamlEndpointHost(target.ip)}
    port: ${target.port}${network === "h2" ? "\n    network: h2" : ""}
    uri: ${EDGE_URI}
    sni: ${随机SNI域名()}
    private-key: "${dev.privateKey}"
    public-key: "${dev.publicKey}"${v6}
    ip: ${ip}
    congestion-controller: bbr
    ip-stack:
      mode: auto
    handshake-timeout: 5
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE over HTTP/3（QUIC）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H3
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3) {
    return masqueNode(dev, endpoint, name, "quic");
}

/**
 * 生成一个 MASQUE over HTTP/2（TCP）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H2
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2) {
    return masqueNode(dev, endpoint, name, "h2");
}

/**
 * 按协议分派到对应的节点生成函数。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {{ip: string, port: number}} endpoint 已解析的端点
 * @param {string} name 节点名
 * @returns {string} YAML 列表项文本
 */
function renderProxy(protocol, wg, masque, endpoint, name) {
    if (protocol === PROTOCOL_AWG) return GetAmneziaWG(wg, endpoint, name);
    if (protocol === PROTOCOL_H2) return GetMASQUEH2(masque, endpoint, name);
    return GetMASQUEH3(masque, endpoint, name);
}

/**
 * 生成全部节点（按端点配置展开：默认 IP 外层、端口内层；自带合法端口的 ips 条目只出 1 个节点）与平铺的节点名列表。
 *
 * 端点配置默认取内置 CFG.endpoints，也可由调用方传入在线解析的 endpoints 参数
 * （内置 + 远程 ips.json 合并结果）。
 * 节点总数与分协议数量取决于本次生效的端点配置，不在注释里硬编码。
 * 命名约定：`协议-序号`（序号按协议各自从 1 递增，节点名不含端点，端点见各节点 server/port），
 * 例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1。
 * 节点块顺序与节点名顺序一致：AmneziaWG → MASQUE_H2 → MASQUE_H3。
 * 全部节点名经 Set 去重（冲突时追加 -2 / -3 …），保证不出现重名节点。
 *
 * @param {object} wg AmneziaWG 设备记录（KV warp:wg:v1）
 * @param {object} masque MASQUE 设备记录（KV warp:masque:v1）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时在各协议 IPv4 节点后追加 ipv6s 补充节点）
 * @returns {{proxies: string, nodeNames: string[]}}
 *          proxies 首字符为 "\n"；nodeNames 顺序与 proxies 中的节点顺序一致。
 */
function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {
    const used = new Set();
    const nodeNames = [];
    const blocks = [];

    for (const protocol of PROTOCOL_ORDER) {
        // 每协议独立展开（序号各自从 1 起）；IPv6 来源时同协议 IPv4 在前、IPv6 补充节点在后，序号连续
        expandEndpoints(protocol, masque, endpoints, includeIpv6).forEach((endpoint, index) => {
            const baseName = `${protocol}-${index + 1}`;
            const name = uniqueNodeName(used, baseName);
            nodeNames.push(name);
            blocks.push(renderProxy(protocol, wg, masque, endpoint, name));
        });
    }
    return { proxies: blocks.join(""), nodeNames };
}

/**
 * 把节点名列表渲染成流式列表里的带引号节点名（`"A", "B"`）。
 * JSON.stringify 天然带双引号并转义特殊字符；节点名含连字符与下划线，统一带引号更安全。
 * @param {string[]} nodeNames 节点名列表
 * @returns {string} 逗号分隔的带引号节点名；非数组按空列表处理
 */
function renderNodeNames(nodeNames) {
    const names = Array.isArray(nodeNames) ? nodeNames : [];
    return names.map((n) => JSON.stringify(String(n))).join(", ");
}

/**
 * 从落地节点名开头的国旗 emoji（两个区域指示符字母，如 🇯🇵）反解出国家代码（"JP"）。
 * 区域指示符 U+1F1E6..U+1F1FF 依次对应 A..Z；不是两位区域指示符开头（如白旗 🏳️ / 旧命名）返回空串。
 * @param {string} name 节点名
 * @returns {string} 两位大写国家代码或空串
 */
function vpnGateCountryCodeFromFlag(name) {
    const chars = Array.from(String(name === null || name === undefined ? "" : name));
    if (chars.length < 2) return "";
    const a = chars[0].codePointAt(0);
    const b = chars[1].codePointAt(0);
    if (a < 0x1F1E6 || a > 0x1F1FF || b < 0x1F1E6 || b > 0x1F1FF) return "";
    return String.fromCharCode(65 + (a - 0x1F1E6), 65 + (b - 0x1F1E6));
}
/** 落地节点类别在「🏠 落地选择」成员列表里的排序优先级：住宅在前（0），机房在后（1）。 */
const VPNGATE_SORT_RANK_HOME = 0;
const VPNGATE_SORT_RANK_IDC = 1;

/**
 * 把成员名归一化成字符串（null / undefined 视为空串，与原渲染行为的「跳过空名」一致）。
 * @param {*} name 任意成员值
 * @returns {string} 归一化后的字符串（可能为空串）
 */
function normalizeVpnGateName(name) {
    return name === null || name === undefined ? "" : String(name);
}

/**
 * 取落地节点名的排序键：国家代码 / 类别优先级 / 序号数值。
 *
 * 节点命名为「<国旗 emoji> <中文国家名>-<住宅|机房>-<序号>」（国旗与国名之间有一个空格，如 `🇯🇵 日本-住宅-1`）：
 *   - 国家代码从开头的国旗 emoji 反解（区域指示符 → 字母），因此仍能按 ISO 代码 ASCII 升序排列；
 *   - 类别与序号取名字末尾的 `-(住宅|机房)-<序号>`（国家名里允许出现连字符，不影响后缀匹配）；
 *   - 白旗 🏳️（上游国家代码缺失 / 非 ISO 码时的兜底）没有国家代码，按 `ZZZ` 排在所有真实国家之后；
 *   - 不符合 `VPNGATE_NAME_RE` 的名字（旧命名、无空格展示名 `🇯🇵日本-住宅-1`、缺国名如 `🇯🇵 -住宅-1`、含换行等）返回 null（排在最后，调用方按「非法名排在所有合法名之后」处理）。
 * @param {string} name 归一化后的节点名
 * @returns {{cc: string, rank: number, index: number}|null} 排序键；非法名返回 null
 */
function vpnGateSortKey(name) {
    const text = normalizeVpnGateName(name);
    if (!VPNGATE_NAME_RE.test(text)) return null;
    const suffix = /-(住宅|机房)-([1-9]\d*)$/.exec(text);
    if (suffix === null) return null;
    let cc = vpnGateCountryCodeFromFlag(text);
    if (!cc) {
        if (!text.startsWith("🏳️")) return null;
        cc = "ZZZ";
    }
    return {
        cc,
        rank: suffix[1] === VPNGATE_LABEL_HOME ? VPNGATE_SORT_RANK_HOME : VPNGATE_SORT_RANK_IDC,
        index: Number(suffix[2]),
    };
}

/**
 * 「🏠 落地选择」成员列表的排序比较器（内部函数，不导出；纯函数、确定性、严格全序，绝不返回 NaN）。
 *
 * 排序键优先级：
 *   1. 国家代码（由国旗 emoji 反解出的 ISO 代码）按 ASCII 升序（`AU` < `JP` < `KR` → 同国节点连成一段）；
 *   2. 同一国家内 `住宅` 排在 `机房` 前（VPNGATE_LABEL_HOME 优先于 VPNGATE_LABEL_IDC）；
 *   3. 同一国家 + 类别内序号按数值升序（`🇯🇵 日本-住宅-2` 在 `🇯🇵 日本-住宅-10` 前，不做字典序比较）；
 * 不符合新命名格式的名字（旧命名 / 防御性分支，正常流程不会出现）排在所有合法名之后，按字符串码升序；
 * 白旗节点（无国家代码）同样排在真实国家之后；键完全相同时返回 0，由 sort 的稳定性保持原有相对顺序。
 * @param {*} a 成员名
 * @param {*} b 成员名
 * @returns {number} 负数 / 0 / 正数（-1 / 0 / 1）
 */
function compareVpnGateNames(a, b) {
    const sa = normalizeVpnGateName(a);
    const sb = normalizeVpnGateName(b);
    const ka = vpnGateSortKey(sa);
    const kb = vpnGateSortKey(sb);
    // 非法名一律排后；两个都非法时按字符串码升序，保证全序
    if (ka === null || kb === null) {
        if (ka === null && kb === null) return sa < sb ? -1 : sa > sb ? 1 : 0;
        return ka === null ? 1 : -1;
    }
    if (ka.cc !== kb.cc) return ka.cc < kb.cc ? -1 : 1;
    if (ka.rank !== kb.rank) return ka.rank < kb.rank ? -1 : 1;
    // 用比较而非相减：序号极大时 Number 会溢出成 Infinity，相减会得到 NaN（比较不会）
    if (ka.index !== kb.index) return ka.index < kb.index ? -1 : 1;
    return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * 把「🏠 落地选择」分组的成员列表渲染成流式列表（`["🚀 节点选择"]` 或
 * `["🚀 节点选择", "我的落地-1", "🇦🇺 澳大利亚-住宅-1", "🇯🇵 日本-住宅-1", ...]`）。
 * 首项固定为「🚀 节点选择」= 不套落地（沿用 🚀 节点选择 的结果，行为等价于「不套落地」）；
 * 其后依次是链式落地节点名（保持传入顺序 = KV 数组顺序，默认添加顺序、可在面板拖拽调整，不排序）与 VPN Gate 落地节点名
 * （先排序再添加：国家代码升序 → 住宅优先于机房 → 序号数值升序，见 compareVpnGateNames），
 * 避免多国节点交错、序号跳跃；空名（null / undefined / ""）照旧跳过；重复名只保留第一个；
 * 不修改传入数组。所有项（含首项）统一 JSON.stringify：组名含 emoji 与空格，带双引号才能被 YAML 正确解析。
 * @param {string[]} vpnGateNames VPN Gate 落地节点名列表（按 proxies 里的定义顺序传入，此处排序只影响本分组）
 * @param {string[]} [chainNames] 链式落地节点名列表（按当前节点顺序传入，保持原顺序）
 * @returns {string} 带方括号的流式列表文本；非数组/空数组时返回 `["🚀 节点选择"]`
 */
function renderLandingProxies(vpnGateNames, chainNames = []) {
    const names = Array.isArray(vpnGateNames) ? vpnGateNames : [];
    // 复制（map 产生新数组）后再 filter + sort：绝不原地修改调用方传入的数组
    const sorted = names
        .map(normalizeVpnGateName)
        .filter((text) => text !== "")
        .sort(compareVpnGateNames);
    const chain = Array.isArray(chainNames) ? chainNames : [];
    const items = [JSON.stringify("🚀 节点选择")];
    const seen = new Set(["🚀 节点选择"]);
    for (const raw of chain) {
        const text = normalizeVpnGateName(raw);
        if (text === "" || seen.has(text)) continue;
        seen.add(text);
        items.push(JSON.stringify(text));
    }
    for (const text of sorted) {
        if (seen.has(text)) continue;
        seen.add(text);
        items.push(JSON.stringify(text));
    }
    return `[${items.join(", ")}]`;
}

/**
 * 把占位行对应的节点块归一化成可直接插入 lines 的文本：
 * 去掉尾部空白与最前面的换行（每块节点文本自带前导 "\n"；插入前会额外补 1 个空行）。
 * @param {unknown} block 节点块文本
 * @returns {string} 归一化后的块文本；空值返回空串
 */
function normalizeProxyBlock(block) {
    return (block === null || block === undefined ? "" : String(block))
        .trimEnd()
        .replace(/^\n/, "");
}

/**
 * 按 MIHOMO_TEMPLATE 头部注释的占位符约定，把模板 + 节点数据渲染成最终订阅。
 * 按行处理并跳过注释行：模板头注释里写着占位符名本身，全局 replaceAll 会污染注释。
 *
 * 五个占位符（缺省参数保证旧调用方行为不变）：
 *   - __PROXIES__          独占行，整体替换为 proxies 块；
 *   - __CHAIN_PROXIES__    独占行，有链式落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块
 *                          的分块风格一致），无则整行删除（不留空行）；
 *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块
 *                          的分块风格一致），无则整行删除（不留空行）；
 *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 / ⚡ 自动选择 两组各一次）；
 *   - __LANDING_PROXIES__  行内替换为 ["🚀 节点选择"] 或 ["🚀 节点选择", 链式节点..., "🇦🇺 澳大利亚-住宅-1", ...]；
 *                          首项固定「🚀 节点选择」，其后是链式节点（保持传入顺序）与 VPN Gate 节点
 *                          （先按国家代码升序 → 住宅优先于机房 → 序号数值升序排序，见 compareVpnGateNames）。
 *
 * @param {string} template MIHOMO_TEMPLATE 原文
 * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],
 *          chainProxies?: string, chainNames?: string[]}} data
 *        proxies: 节点块文本，首字符为 "\n"（"\n  - name: ..."）；
 *        nodeNames: 平铺的节点名列表，注入 __NODE_NAMES__；
 *        chainProxies: 链式落地节点块文本（首字符为 "\n"，相邻节点块之间以 1 个空行分隔），
 *                      省略/空串时删除占位行；
 *        chainNames: 链式落地节点名列表（按当前节点顺序），注入 __LANDING_PROXIES__；
 *        vpnGateProxies: VPN Gate 节点块文本（首字符为 "\n"，相邻节点块之间以 1 个空行分隔），
 *                        省略/空串时删除占位行；
 *        vpnGateNames: VPN Gate 节点名列表（按 proxies 定义顺序传入），注入 __LANDING_PROXIES__；
 *                        渲染时先排序再添加（国家代码升序 → 住宅优先于机房 → 序号数值升序），
 *                        首项固定为「🚀 节点选择」；传入数组不会被原地修改
 * @returns {string} 可被 mihomo 直接加载的完整 YAML
 */
function renderMihomoConfig(template, {
    proxies,
    nodeNames,
    vpnGateProxies = "",
    vpnGateNames = [],
    chainProxies = "",
    chainNames = [],
}) {
    if (!proxies || !proxies.trim()) throw new Error("proxies block is empty");
    const names = renderNodeNames(nodeNames);
    const landing = renderLandingProxies(vpnGateNames, chainNames);
    const gateBlock = normalizeProxyBlock(vpnGateProxies);
    const chainBlock = normalizeProxyBlock(chainProxies);
    const lines = [];
    for (const line of String(template).split("\n")) {
        if (/^\s*#/.test(line)) {
            lines.push(line);
            continue;
        }
        if (line.trim() === "__PROXIES__") {
            lines.push(proxies.trimEnd().replace(/^\n/, ""));
            continue;
        }
        if (line.trim() === "__CHAIN_PROXIES__") {
            // 无链式节点时不输出该行（整行删除，不留下缩进空行）
            // 有链式节点时先补一个空行：与 WARP 节点块之间的分块风格保持一致（恰好 1 个空行）
            if (chainBlock) {
                lines.push("");
                lines.push(chainBlock);
            }
            continue;
        }
        if (line.trim() === "__VPNGATE_PROXIES__") {
            // 无落地节点时不输出该行（整行删除，不留下缩进空行）
            // 有落地节点时先补一个空行：与 WARP（或链式）节点块之间的分块风格保持一致（恰好 1 个空行）
            if (gateBlock) {
                lines.push("");
                lines.push(gateBlock);
            }
            continue;
        }
        lines.push(line.split("__NODE_NAMES__").join(names).split("__LANDING_PROXIES__").join(landing));
    }
    const out = lines.join("\n");
    const dataLines = out
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
    // 字符类含 0-9：万一以后模板里出现带数字的占位符名（如 __NODE_NAMES_MASQUE_H2__）也能拦住
    if (/__[A-Z0-9_]+__/.test(dataLines)) throw new Error("subscription template not fully rendered");
    return out;
}

/**
 * 生成最终订阅 YAML：按端点配置交叉展开生成全部 WARP 节点，填充策略组与节点名，
 * 并把链式落地节点（socks5 / http / https）与已选点的 VPN Gate OpenVPN 落地节点（带 name）
 * 拼进 proxies 与「🏠 落地选择」分组。
 * 节点块排版：WARP 块之间、链式块之间、落地节点块之间，以及相邻两类节点块之间，
 * 均以恰好 1 个空行分隔（空行对 YAML 合法，便于人眼分辨相邻节点块）。
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {object[]} [vpnGateNodes] 已选点的 VPN Gate 节点数组（元素含 name 与渲染所需字段）；
 *        省略/空数组时「🏠 落地选择」不含 VPN Gate 成员，输出为 WARP 节点 + 3 个分组；
 *        数组顺序 = proxies: 里的落地节点定义顺序（库存 + 上游合并顺序），此处不做排序；
 *        「🏠 落地选择」成员列表另由 renderLandingProxies 排序（国家代码升序 → 住宅优先于机房 →
 *        序号数值升序，首项固定「🚀 节点选择」），两者顺序可以不同
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @param {object[]} [chainNodes] 链式落地节点数组（按当前节点顺序传入，直接决定 proxies 与
 *        「🏠 落地选择」里的相对顺序）；省略/空数组时输出与改动前保持等价
 * @returns {string} 可被 mihomo 直接加载的完整 YAML（确定性输出，无时间戳）
 */
function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = []) {
    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6);
    const gate = Array.isArray(vpnGateNodes) ? vpnGateNodes : [];
    // 每个落地节点块自带前导 "\n"；用 "\n" 连接后相邻两块之间恰好是 1 个空行
    const vpnGateProxies = gate.map(renderVpnGateProxy).join("\n");
    const vpnGateNames = gate.map((node) => String(node.name));
    // 链式节点同样先归一化（挡 KV 脏数据），无效节点整条丢弃，不影响整份订阅
    const chain = Array.isArray(chainNodes)
        ? chainNodes.map(normalizeChainNode).filter((node) => node !== null)
        : [];
    const chainProxies = chain.map(renderChainProxy).join("\n");
    const chainNames = chain.map((node) => String(node.name));
    return renderMihomoConfig(MIHOMO_TEMPLATE, {
        proxies,
        nodeNames,
        vpnGateProxies,
        vpnGateNames,
        chainProxies,
        chainNames,
    });
}

/* ---------------------------------------------------------------------------
 * 8.1 Shadowrocket（小火箭）订阅：wg:// / masque:// 导入链接
 *
 * 链接格式与编码规范见 demo/shadowrocket-import-formats.md。要点：
 *   - 节点顺序 / 数量 / 命名与 mihomo 节点完全一致（同一套 expandEndpoints + uniqueNodeName）；
 *   - AmneziaWG：wg://host:port?...&obfs=amneziawg&obfsParam=<URL 编码 JSON>&flag=CDN#名称
 *   - MASQUE：masque://host:port?...&flag=CDN#名称，H2（network h2）必须带 h2=1，H3 绝不带；
 *   - 编码按真机导出风格：+ → %2B、= → %3D，而 / , : 保持原样（见 encodeSrValue）。
 * ------------------------------------------------------------------------- */

/** Shadowrocket 隧道内固定地址（与 YAML 节点 `ip: 172.16.0.2` 一致，链接里不写 /32）。 */
const SR_TUNNEL_IP = "172.16.0.2";
/** Shadowrocket 链接固定字段：保活秒数（对应 YAML persistent-keepalive）。 */
const SR_KEEPALIVE = 25;
/** Shadowrocket 链接固定字段：拥塞控制算法（对应 YAML congestion-controller: bbr）。 */
const SR_CONGESTION = "bbr";
/** 小火箭自动附加的节点标记（真机导出为 CDN）。 */
const SR_FLAG = "CDN";
/** obfsParam 里真机自动补齐的两个布尔字段（源配置没有，按真机默认 "false" 写入）。 */
const SR_AWG_RANDOM_TRAILERS = "false";
const SR_AWG_DISABLE_COOKIES = "false";

/**
 * Shadowrocket 真机导出风格的 query 值编码。
 *
 * 与标准 encodeURIComponent 的差异（见 demo 第 3 节）：
 *   - `+` → `%2B`、`=` → `%3D`（base64 与 query 语义都必须转义）；
 *   - `{` `}` `"` `<` `>` 空格 → `%7B` `%7D` `%22` `%3C` `%3E` `%20`（obfsParam JSON 需要）；
 *   - 但 `/`、`,`、`:` **保持原样**：base64 里的 `/`、`dns`/`reserved` 的逗号分隔、
 *     `uri=https://...` 的冒号与斜杠都按真机导出不转义（全量转义会被小火箭拒绝导入）。
 *
 * 实现方式：先做标准 encodeURIComponent，再把这三类被转义掉的字符精确还原。
 * @param {unknown} value 原始值（内部转字符串）
 * @returns {string} 可直接拼进 query 的编码结果
 */
function encodeSrValue(value) {
    return encodeURIComponent(String(value === null || value === undefined ? "" : value))
        .replace(/%2F/g, "/")
        .replace(/%2C/g, ",")
        .replace(/%3A/g, ":");
}

/**
 * 把已解析端点格式化成链接里的 host:port（IPv6 字面量统一规范化为 RFC 5952 并加单层方括号）。
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {string} 形如 "162.159.192.185:2408" 或 "[2606:4700::1]:2408"
 */
function srHostPort(endpoint) {
    const host = normalizeEndpointHost(endpoint.ip);
    return `${host.includes(":") ? `[${host}]` : host}:${endpoint.port}`;
}

/**
 * 生成一条 AmneziaWG 的 Shadowrocket 导入链接（wg://）。
 *
 * 字段来源：publicKey = 服务端公钥（dev.serverPublicKey 或内置兜底），privateKey = 本机私钥，
 * ip 固定 172.16.0.2（不带 /32），mtu/dns 取 CFG，keepalive 25、udp=1、
 * reserved 取设备记录（wgReserved，旧记录兜底 0,0,0）、
 * obfs=amneziawg、flag=CDN。obfsParam 为 awgObfsFields 产物序列化后的 JSON 再 URL 编码，
 * 所有值都是字符串（h1..h4 单值写 "1".."4"，i1 原样保留）。
 *
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @param {string} name 节点名（链接 #片段，URL 编码后写入）
 * @returns {string} wg:// 链接
 * @throws {Error} 私钥非法时（由 assertWgPrivateKey 抛出，与 YAML 路径一致）
 */
function shadowrocketWgLink(dev, endpoint, name) {
    // 与 GetAmneziaWG 走同一道校验：坏凭证在两种订阅里同样抛错（/sub 会兜底成 404）
    assertWgPrivateKey(dev.privateKey);

    const fallback = defaultEndpoint(PROTOCOL_AWG, undefined);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const fields = awgObfsFields(dev, target);

    const obfsParam = encodeSrValue(JSON.stringify({
        jc: String(fields.jc),
        jmin: String(fields.jmin),
        jmax: String(fields.jmax),
        s1: String(fields.s1),
        s2: String(fields.s2),
        h1: String(fields.h1),
        h2: String(fields.h2),
        h3: String(fields.h3),
        h4: String(fields.h4),
        i1: String(fields.i1),
        random_trailers: SR_AWG_RANDOM_TRAILERS,
        disable_cookies: SR_AWG_DISABLE_COOKIES,
    }));

    const query = [
        `publicKey=${encodeSrValue(dev.serverPublicKey || WG_SERVER_PUBLIC_KEY)}`,
        `privateKey=${encodeSrValue(dev.privateKey)}`,
        `ip=${SR_TUNNEL_IP}`,
        `mtu=${CFG.mtu}`,
        `dns=${encodeSrValue(CFG.dns.join(","))}`,
        `keepalive=${SR_KEEPALIVE}`,
        "udp=1",
        `reserved=${wgReserved(dev).join(",")}`,
        "obfs=amneziawg",
        `obfsParam=${obfsParam}`,
        `flag=${SR_FLAG}`,
    ];
    return `wg://${srHostPort(target)}?${query.join("&")}#${encodeURIComponent(String(name))}`;
}

/**
 * 生成一条 MASQUE 的 Shadowrocket 导入链接（masque://）。
 *
 * @param {object} dev MASQUE 设备记录（需含 publicKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @param {string} name 节点名（链接 #片段，URL 编码后写入）
 * @param {"h2"|"quic"} network 传输网络：h2 带 `h2=1`，quic（H3）绝不带
 * @returns {string} masque:// 链接
 * @throws {Error} 设备缺少边缘公钥时（与 masqueNode 同一道校验）
 */
function shadowrocketMasqueLink(dev, endpoint, name, network) {
    if (!dev || !dev.publicKey) throw new Error("MASQUE 设备缺少边缘公钥，无法 pinning");
    const protocol = network === "h2" ? PROTOCOL_H2 : PROTOCOL_H3;
    const fallback = defaultEndpoint(protocol, dev);
    const target = parseEndpoint(endpoint, fallback.port, fallback);

    // ip 只写 IPv4，去掉 /32 等掩码；设备记录缺地址时回退隧道固定地址
    const ipText = String(dev.addressV4 || "").split("/")[0].trim();
    const ip = ipText || SR_TUNNEL_IP;

    const query = [
        `publicKey=${encodeSrValue(pemToB64Der(dev.publicKey))}`,
        `privateKey=${encodeSrValue(pemToB64Der(dev.privateKey))}`,
        `ip=${ip}`,
        `mtu=${CFG.mtu}`,
        `dns=${encodeSrValue(CFG.dns.join(","))}`,
        "udp=1",
        `cc=${SR_CONGESTION}`,
        `sni=${encodeSrValue(随机SNI域名())}`,
        `uri=${encodeSrValue(EDGE_URI)}`,
    ];
    // H2 必须带 h2=1（放在 uri 之后、flag 之前）；H3 是默认模式，带了这个参数反而会按 TCP 去连
    if (network === "h2") query.push("h2=1");
    query.push(`flag=${SR_FLAG}`);
    return `masque://${srHostPort(target)}?${query.join("&")}#${encodeURIComponent(String(name))}`;
}

/**
 * 生成全部节点的 Shadowrocket 导入链接。
 *
 * 节点顺序 / 数量 / 命名与 mihomo 节点完全一致：按 PROTOCOL_ORDER
 * （AmneziaWG → MASQUE_H2 → MASQUE_H3）逐协议 expandEndpoints，
 * 名称 `${protocol}-${index+1}` 并经 uniqueNodeName 去重（同一份 Set 语义）。
 *
 * @param {object} wg AmneziaWG 设备记录（KV warp:wg:v1）
 * @param {object} masque MASQUE 设备记录（KV warp:masque:v1）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @returns {string[]} 链接数组，顺序与 mihomo 订阅里的节点顺序一致
 */
function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {
    const used = new Set();
    const links = [];

    for (const protocol of PROTOCOL_ORDER) {
        expandEndpoints(protocol, masque, endpoints, includeIpv6).forEach((endpoint, index) => {
            const name = uniqueNodeName(used, `${protocol}-${index + 1}`);
            if (protocol === PROTOCOL_AWG) {
                links.push(shadowrocketWgLink(wg, endpoint, name));
            } else {
                links.push(shadowrocketMasqueLink(
                    masque, endpoint, name, protocol === PROTOCOL_H2 ? "h2" : "quic"));
            }
        });
    }
    return links;
}

/**
 * 生成 Shadowrocket 标准订阅正文：每条链接一行，整体做标准 Base64（非 URL-safe）。
 * 节点顺序 / 数量 / 命名与 mihomo 订阅一致；与 YAML 路径同理，端点 CIDR 取址与 MASQUE 的
 * `sni` 每次请求各自随机，因此正文不逐字节可复算（无时间戳字段）。
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @returns {string} Base64 订阅正文（UTF-8 安全）
 */
function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {
    const links = 生成Shadowrocket链接(wg, masque, endpoints, includeIpv6);
    if (!links.length) throw new Error("shadowrocket subscription is empty");
    return b64(te.encode(links.join("\n")));
}

/* ---------------------------------------------------------------------------
 * 8.2 VPN Gate 住宅落地：OpenVPN 节点池（仅 mihomo YAML 订阅附带）
 *
 * 数据来源：VPN Gate 公共 API（CSV，第 14 列 = 整份 .ovpn 的 base64）。
 * 取舍（见 demo/XEHN VPNGate OpenVPN 家宽落地实现分析.md §2.1 / §5.1 / §6 / §12）：
 *   - 只收 TCP：mihomo 的 openvpn 出站只有 TCP 拨号路径，UDP 中继不可能可用；
 *   - 只收内联 ca / cert / key 齐全的 profile：缺凭据无法渲染出站；
 *   - 落地节点经载体拨出：节点块固定带 dialer-proxy（指向「🚀 节点选择」）；
 *   - 家宽 / 机房用离线先验：HostName 以 public-vpn 开头视为机房（排序靠后），其余按家宽；
 *   - 节点命名：`<国旗> <中文国家名>-<住宅|机房>-<序号>`（国旗与国名间有一个空格），如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`
 *     （国旗由上游 `CountryShort` 转区域指示符；中文名统一由 Intl.DisplayNames 生成，
 *     不做特殊覆盖；Intl 翻译不到时退回上游 `CountryLong` 或国家代码 + 白旗 🏳️）；
 *   - 池是「库存 + 最新版」两层语义：KV 里存的是上一次成功拉取的库存快照（≤24）；
 *     每次 YAML /sub 都直读库存 + 实时请求上游：上游成功 → 先把最新版原样覆写进 KV
 *     （不设过期，上游故障期间库存也不会丢），再把「覆盖前库存 + 最新版」按 host|port
 *     去重合并下发；上游失败 → 不动 KV，只下发库存。
 *   - 拉取为流式读取 + 6s 超时：超时 / 读流中断时保留已完整收到的 CSV 行继续解析
 *     （上游慢响应下也能产出住宅节点）；完全无可用行 / 非 2xx / 连接失败按上游失败处理，
 *     不覆盖 KV（避免把可用库存清成空池）。
 *   - 每次拉取（即每次 YAML 订阅）在返回前输出且仅输出一条 `[vpngate] {json}` 日志：
 *     `{"kv":库存有效节点数,"upstream":上游本次有效节点数,"merged":最终下发节点数,"stats":{分组计数}}`
 *     （见 summarizeVpnGateNodeStats / logVpnGatePoolStats），只含数量与「国家代码 + 类别」分组名，
 *     不含 token / host / 端口 / 凭据；日志失败静默忽略，绝不影响订阅响应。
 * 任何失败（网络、解析、KV）都不影响订阅生成：落地节点为空时「🏠 落地选择」只剩 ["🚀 节点选择"]。
 * ------------------------------------------------------------------------- */

/** VPN Gate 公共 API 地址（iphone CSV 接口，第 14 列为 .ovpn 的 base64）。 */
const VPNGATE_API_URL = "https://www.vpngate.net/api/iphone/";
/**
 * 单次上游最多选取的落地节点数（与上游客户端连接候选上限一致）：
 * 既是一次上游成功写入 KV 库存的节点数上限（库存就是某次上游结果的原样快照，不会累积），
 * 也是响应侧合并前的每边上限——响应 = 库存（≤24）+ 最新版（≤24）去重后最多 48 个。
 */
const VPNGATE_MAX_NODES = 24;
/** 拉取 VPN Gate API 的超时（毫秒）；超时后保留流式读取中已完整收到的 CSV 行。 */
const VPNGATE_TIMEOUT_MS = 6000;
/** 落地节点块 dialer-proxy 固定指向的分组（WARP 载体，组名带 emoji）。 */
const VPNGATE_DIALER_PROXY = "🚀 节点选择";
/** 落地节点命名的类别后缀：家宽（普通节点，排序靠前）与机房（public-vpn 前缀的节点）。 */
const VPNGATE_LABEL_HOME = "住宅";
const VPNGATE_LABEL_IDC = "机房";
/**
 * 落地节点名的合法格式（当前展示命名）。
 * 形如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-2`：国旗 emoji（两位区域指示符或白旗 🏳️）+ 一个空格 +
 * 非空国家名 + `-(住宅|机房)-` + 从 1 递增的序号（无前导零）。
 */
const VPNGATE_NAME_RE = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|🏳️) .+-(?:住宅|机房)-[1-9]\d*$/u;
/**
 * 旧命名格式（`JP住宅-1` / `KR机房-2`）：只用于兼容迁移已存在的 KV 库存（v2 键）。
 * 读到旧名节点时 vpnGateStockNodes 会经 nameVpnGateNodes 统一改成新展示名，下游不再产生旧名。
 */
const VPNGATE_LEGACY_NAME_RE = /^[A-Z0-9]+(?:住宅|机房)-[1-9]\d*$/;
/**
 * 国家代码别名：上游偶尔用非 ISO 写法时映射到 ISO 3166-1 alpha-2，保证国旗 emoji 与中文名正确。
 */
const VPNGATE_COUNTRY_CODE_ALIASES = Object.freeze({ UK: "GB" });
/** CSV 最多解析的行数（解析满即停）。 */
const VPNGATE_PARSE_CAP = 600;
/** 请求 VPN Gate API 时携带的 User-Agent。 */
const VPNGATE_USER_AGENT = "Warp.yaml";
/** .ovpn 缺省值：remote 未写端口、dev、ping、ping-restart 倍数、握手超时。 */
const VPNGATE_DEFAULT_PORT = 1194;
const VPNGATE_DEFAULT_DEV = "tun";
const VPNGATE_DEFAULT_PING = 10;
const VPNGATE_PING_RESTART_FACTOR = 6;
const VPNGATE_HANDSHAKE_TIMEOUT = 30;
/** 允许出现在节点块里的 TLS 静态密钥字段名（三者互斥，按此优先级只输出一个；也是渲染白名单）。 */
const VPNGATE_TLS_KIND_ORDER = ["tls-crypt-v2", "tls-crypt", "tls-auth"];
/** 内联块标签 → 收集桶（`<tag>` … `</tag>`）：ca / cert / key 必备，tls-* 可选。 */
const VPNGATE_INLINE_TAGS = ["ca", "cert", "key", "tls-auth", "tls-crypt", "tls-crypt-v2"];

/**
 * 解析一行 CSV（支持引号字段）。
 * 规则：引号内逗号不切分；`""` 转义为一个 `"`；未闭合的引号容错（已收集内容照常返回）。
 * @param {string} line 单行 CSV 原文
 * @returns {string[]} 字段数组（原样，不 trim）
 */
function splitVpnGateCsvLine(line) {
    const fields = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quoted) {
            if (ch === '"') {
                if (line[i + 1] === '"') {
                    cur += '"';
                    i += 1;
                } else {
                    quoted = false;
                }
            } else {
                cur += ch;
            }
            continue;
        }
        if (ch === '"' && cur === "") {
            quoted = true;
            continue;
        }
        if (ch === ",") {
            fields.push(cur);
            cur = "";
            continue;
        }
        cur += ch;
    }
    fields.push(cur);
    return fields;
}

/**
 * 取 CSV 第 14 列（OpenVPN_ConfigData_Base64）并解码成 .ovpn 文本。
 * 解码链路：atob → Uint8Array → TextDecoder("utf-8")；失败返回空串（该行会被丢弃）。
 * @param {unknown} field CSV 第 14 列原文
 * @returns {string} .ovpn 文本，或空串表示不可用
 */
function decodeVpnGateProfile(field) {
    const raw = String(field === null || field === undefined ? "" : field).replace(/\s+/g, "");
    if (!raw) return "";
    try {
        const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
        return new TextDecoder("utf-8").decode(bytes);
    } catch {
        return "";
    }
}

/**
 * 解析 VPN Gate API 的 CSV 正文，返回可用字段数组列表。
 * 规则：去 CR；跳过空行、`*` 开头行、`#` 开头行；列数 < 15 跳过；`fields[1] === "IP"` 表头跳过；
 * 最多解析 VPNGATE_PARSE_CAP 行（解析满即停）。
 * @param {string} text API 响应正文
 * @returns {string[][]} 字段数组列表
 */
function parseVpnGateCsv(text) {
    const rows = [];
    const lines = String(text === null || text === undefined ? "" : text).replace(/\r/g, "").split("\n");
    for (const line of lines) {
        if (rows.length >= VPNGATE_PARSE_CAP) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("*")) continue;
        if (trimmed.startsWith("#")) continue;
        const fields = splitVpnGateCsvLine(line);
        if (fields.length < 15) continue;
        const second = fields[1] === null || fields[1] === undefined ? "" : String(fields[1]).trim();
        if (second === "IP") continue;
        rows.push(fields);
    }
    return rows;
}

/**
 * 归一 OpenVPN 的 proto 取值：TCP 系 / 未知 / 缺失 → "tcp"（按 TCP 处理），UDP 系 → "udp"。
 * TCP 系含 tcp、tcp-client、tcp4、tcp6（及其 -client 变体）；UDP 系含 udp、udp4、udp6。
 * @param {unknown} raw proto 原值
 * @returns {"tcp"|"udp"}
 */
function normalizeOpenVpnProto(raw) {
    const v = String(raw === null || raw === undefined ? "" : raw).trim().toLowerCase();
    if (v === "udp" || v === "udp4" || v === "udp6") return "udp";
    return "tcp";
}

/**
 * 归一 comp-lzo 取值：裸 `comp-lzo` 视为 "yes"，`no` 归一为空串（不输出），其余原样小写。
 * @param {unknown} value comp-lzo 后的参数
 * @returns {string} 可写入 YAML 的值，空串表示省略该字段
 */
function normalizeCompLzo(value) {
    const v = String(value === null || value === undefined ? "" : value).trim().toLowerCase();
    if (!v) return "yes";
    if (v === "no") return "";
    return v;
}

/**
 * 解析非负整数参数（ping / ping-restart 用）；非法或 <= 0 返回 0（表示未给）。
 * @param {unknown} value 参数原文
 * @returns {number}
 */
function parsePositiveInt(value) {
    const text = String(value === null || value === undefined ? "" : value).trim();
    if (!/^\d{1,6}$/.test(text)) return 0;
    const n = Number(text);
    return n > 0 ? n : 0;
}

/**
 * 从内联块收集结果里挑出唯一一个 TLS 静态密钥块（互斥，按 tls-crypt-v2 > tls-crypt > tls-auth）。
 * @param {Record<string, string[]>} blocks 标签 → 块内容行数组
 * @returns {{kind: string, value: string}} kind 为空串表示没有该块
 */
function pickVpnGateTlsBlock(blocks) {
    for (const kind of VPNGATE_TLS_KIND_ORDER) {
        const value = (blocks[kind] || []).join("\n").trim();
        if (value) return { kind, value };
    }
    return { kind: "", value: "" };
}

/**
 * 解析 `.ovpn` 文本（只取渲染 mihomo openvpn 出站所需的字段）。
 *
 * 支持形态：行级指令 + 内联块（<ca> <cert> <key> <tls-auth> <tls-crypt> <tls-crypt-v2>，
 * 块内容按行拼接后 trim）；CRLF 先归一为 LF；`#` / `;` 开头的注释行忽略。
 *
 * 判定不可用（返回 null）的情形：
 *   - 没有 remote（或 host 为空），或 remote 显式写的端口不是 1..65535 的整数；
 *   - proto 归一为 udp（mihomo 的 openvpn 出站只有 TCP 拨号路径）；
 *   - 内联 ca / cert / key 任一缺失。
 *
 * @param {string} text .ovpn 原文
 * @returns {{host: string, port: number, proto: string, dev: string, cipher: string,
 *            dataCiphers: string[], auth: string, ca: string, cert: string, key: string,
 *            tlsKind: string, tlsValue: string, keyDirection: string, compLzo: string,
 *            ping: number, pingRestart: number}|null}
 */
function parseOpenVpnProfile(text) {
    const lines = String(text === null || text === undefined ? "" : text).replace(/\r/g, "").split("\n");
    const blocks = /** @type {Record<string, string[]>} */ ({});
    for (const tag of VPNGATE_INLINE_TAGS) blocks[tag] = [];

    let openTag = "";
    let seenRemote = false;
    let remoteHost = "";
    let remotePort = VPNGATE_DEFAULT_PORT;
    let portBad = false;
    let remoteProto = "";
    let protoDirective = "";
    let dev = "";
    let cipher = "";
    let dataCiphers = [];
    let auth = "";
    let compLzo = "";
    let keyDirection = "";
    let ping = 0;
    let pingRestart = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (openTag) {
            if (line.toLowerCase() === `</${openTag}>`) openTag = "";
            else blocks[openTag].push(rawLine);
            continue;
        }
        if (!line) continue;
        if (line.startsWith("#") || line.startsWith(";")) continue;

        const tagMatch = /^<([A-Za-z0-9-]+)>$/.exec(line);
        if (tagMatch) {
            const tag = tagMatch[1].toLowerCase();
            if (VPNGATE_INLINE_TAGS.includes(tag)) {
                openTag = tag;
                blocks[tag] = [];
            }
            continue;
        }

        const parts = line.split(/\s+/);
        const directive = parts[0].toLowerCase();
        if (directive === "remote") {
            // 只取第一条 remote；显式端口非法 → 整个节点跳过
            if (!seenRemote) {
                seenRemote = true;
                remoteHost = (parts[1] || "").trim();
                if (parts.length > 2) {
                    const port = normalizePort(parts[2]);
                    if (port) remotePort = port;
                    else portBad = true;
                }
                if (parts.length > 3) remoteProto = parts[3];
            }
            continue;
        }
        if (directive === "proto") { protoDirective = parts[1] || ""; continue; }
        if (directive === "dev") { dev = (parts[1] || "").trim(); continue; }
        if (directive === "cipher") { cipher = (parts[1] || "").trim(); continue; }
        if (directive === "data-ciphers") {
            dataCiphers = line.slice(directive.length).split(/[\s:]+/).map((s) => s.trim()).filter(Boolean);
            continue;
        }
        if (directive === "auth") { auth = (parts[1] || "").trim(); continue; }
        if (directive === "comp-lzo") { compLzo = normalizeCompLzo(parts.slice(1).join(" ")); continue; }
        if (directive === "key-direction") { keyDirection = (parts[1] || "").trim(); continue; }
        if (directive === "ping") {
            const n = parsePositiveInt(parts[1]);
            if (n) ping = n;
            continue;
        }
        if (directive === "ping-restart") {
            const n = parsePositiveInt(parts[1]);
            if (n) pingRestart = n;
            continue;
        }
    }

    if (!seenRemote || !remoteHost || portBad) return null;
    if (normalizeOpenVpnProto(remoteProto || protoDirective) !== "tcp") return null;

    const ca = blocks.ca.join("\n").trim();
    const cert = blocks.cert.join("\n").trim();
    const key = blocks.key.join("\n").trim();
    if (!ca || !cert || !key) return null;

    const tls = pickVpnGateTlsBlock(blocks);
    const pingSec = ping > 0 ? ping : VPNGATE_DEFAULT_PING;
    let restartSec = pingRestart > 0 ? pingRestart : pingSec * VPNGATE_PING_RESTART_FACTOR;
    if (restartSec <= pingSec) restartSec = pingSec * VPNGATE_PING_RESTART_FACTOR;

    return {
        host: remoteHost,
        port: remotePort,
        proto: "tcp",
        dev: dev || VPNGATE_DEFAULT_DEV,
        cipher,
        dataCiphers,
        auth,
        ca,
        cert,
        key,
        tlsKind: tls.kind,
        tlsValue: tls.value,
        keyDirection,
        compLzo,
        ping: pingSec,
        pingRestart: restartSec,
    };
}

/**
 * 把 CSV 里的数值列转成有限数字（空 / 非法 / NaN → 0）。
 * @param {unknown} value 列原文
 * @returns {number}
 */
function toFiniteNumber(value) {
    const n = Number(String(value === null || value === undefined ? "" : value).trim());
    return Number.isFinite(n) ? n : 0;
}

/**
 * 把 CountryShort 清洗成节点名里的国家代码：大写、只留 `[A-Z0-9]`，结果为空则用 "XX"。
 * @param {unknown} raw CountryShort 原值
 * @returns {string}
 */
function sanitizeCountryCode(raw) {
    const cleaned = String(raw === null || raw === undefined ? "" : raw)
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    return cleaned || "XX";
}

/**
 * 落地节点排序比较器（顺序固定）：
 *   机房/家宽（家宽在前）→ Score 降序 → Speed 降序 → Ping 升序（<=0/缺失视为无穷）→ host 升序 → port 升序。
 * @param {object} a 节点 A
 * @param {object} b 节点 B
 * @returns {number}
 */
function compareVpnGateNodes(a, b) {
    if (a.classRank !== b.classRank) return a.classRank - b.classRank;
    if (a.score !== b.score) return b.score - a.score;
    if (a.speed !== b.speed) return b.speed - a.speed;
    const pa = a.pingMs > 0 ? a.pingMs : Infinity;
    const pb = b.pingMs > 0 ? b.pingMs : Infinity;
    if (pa < pb) return -1;
    if (pa > pb) return 1;
    if (a.host !== b.host) return a.host < b.host ? -1 : 1;
    return a.port - b.port;
}

/**
 * 选点：先按排序顺序取每个国家的第一个节点（保证国家覆盖），再按排序顺序补满上限。
 * @param {object[]} nodes 已排序的节点列表
 * @param {number} max 上限
 * @returns {object[]} 选中的节点（顺序 = 先国家覆盖、后补满）
 */
function selectVpnGateNodes(nodes, max) {
    const limit = max > 0 ? max : 0;
    if (!limit) return [];
    const picked = [];
    const pickedNodes = new Set();
    const covered = new Set();
    for (const node of nodes) {
        if (picked.length >= limit) break;
        const cc = normalizeVpnGateCountryCode(node.countryShort);
        if (covered.has(cc)) continue;
        covered.add(cc);
        picked.push(node);
        pickedNodes.add(node);
    }
    for (const node of nodes) {
        if (picked.length >= limit) break;
        if (pickedNodes.has(node)) continue;
        picked.push(node);
        pickedNodes.add(node);
    }
    return picked;
}

/**
 * 把两位 ISO 国家/地区代码转成国旗 emoji（区域指示符字母）：JP → 🇯🇵。
 * 仅接受两位大写字母，其它输入返回白旗 🏳️（不伪造不存在的国旗）。
 * @param {string} countryCode 两位大写国家代码
 * @returns {string}
 */
function vpnGateFlagEmoji(countryCode) {
    const cc = String(countryCode === null || countryCode === undefined ? "" : countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return "🏳️";
    return String.fromCodePoint(
        0x1F1E6 + cc.charCodeAt(0) - 65,
        0x1F1E6 + cc.charCodeAt(1) - 65,
    );
}

/** Intl.DisplayNames("zh-Hans", {type:"region"}) 惰性实例：undefined=未初始化，null=环境不可用。 */
let vpnGateRegionDisplayNames;
/**
 * 取懒加载的中文地区名显示器；运行环境不支持 Intl.DisplayNames 时返回 null（调用方回退英文名/代码）。
 * @returns {Intl.DisplayNames|null}
 */
function vpnGateRegionNames() {
    if (vpnGateRegionDisplayNames !== undefined) return vpnGateRegionDisplayNames;
    try {
        vpnGateRegionDisplayNames = new Intl.DisplayNames(["zh-Hans"], { type: "region" });
    } catch {
        vpnGateRegionDisplayNames = null;
    }
    return vpnGateRegionDisplayNames;
}

/**
 * 归一国家代码：大写、只留 [A-Z0-9]、为空用 "XX"，再应用别名映射（如 UK → GB）。
 * @param {unknown} raw 原始 CountryShort（或已归一代码）
 * @returns {string} 归一后的国家代码（至少 "XX"）
 */
function normalizeVpnGateCountryCode(raw) {
    const cc = sanitizeCountryCode(raw);
    return VPNGATE_COUNTRY_CODE_ALIASES[cc] || cc;
}

/**
 * 解析节点的展示用国家信息：国旗 emoji + 中文国家名（无任何特殊地区名覆盖）。
 * 规则：
 *   1) 两位字母代码交给 Intl.DisplayNames("zh-Hans") 翻译；返回值等于代码本身或「未知地区」视为不认识；
 *   2) 不认识 / 非两位代码 / Intl 不可用：白旗 🏳️ + 上游 CountryLong（没有则用国家代码），避免出现伪国旗；
 *      `countryLong` 内部的换行 / 行分隔符（`\r`、`\n`、U+2028、U+2029）会先折叠为空格再去除首尾空白。
 * @param {string} cc 已归一的国家代码
 * @param {unknown} countryLong 上游 CountryLong 原文（可空）
 * @returns {{cc: string, flag: string, name: string}}
 */
function resolveVpnGateCountry(cc, countryLong) {
    const longName = String(countryLong === null || countryLong === undefined ? "" : countryLong)
        .replace(/[\r\n\u2028\u2029]+/g, " ")
        .trim();
    if (/^[A-Z]{2}$/.test(cc)) {
        let localized = "";
        const display = vpnGateRegionNames();
        if (display) {
            try {
                localized = String(display.of(cc) || "").trim();
            } catch {
                localized = "";
            }
        }
        if (localized && localized !== cc && localized !== "未知地区") {
            return { cc, flag: vpnGateFlagEmoji(cc), name: localized };
        }
    }
    return { cc, flag: "🏳️", name: longName || cc };
}

/**
 * 取节点所属国家代码：优先节点上的 countryShort 字段；缺失（旧库存 / 手工构造）时从名字兜底：
 * 先试旧命名 `JP住宅-1` 的字面前缀，再试新命名的国旗 emoji 反解；都没有则 "XX"。
 * @param {object} node 落地节点
 * @returns {string} 归一后的国家代码（至少 "XX"）
 */
function vpnGateNodeCountryCode(node) {
    const rawShort = node && node.countryShort;
    if (rawShort !== null && rawShort !== undefined && String(rawShort).trim() !== "") {
        return normalizeVpnGateCountryCode(rawShort);
    }
    const name = node && typeof node.name === "string" ? node.name : "";
    const legacy = /^([A-Z0-9]+)(?:住宅|机房)-[1-9]\d*$/.exec(name);
    if (legacy) return normalizeVpnGateCountryCode(legacy[1]);
    const fromFlag = vpnGateCountryCodeFromFlag(name);
    if (fromFlag) return normalizeVpnGateCountryCode(fromFlag);
    return "XX";
}

/**
 * 取节点类别（住宅 / 机房）：优先 classRank（0=住宅，1=机房）；缺失时从名字后缀兜底。
 * @param {object} node 落地节点
 * @returns {string} VPNGATE_LABEL_HOME 或 VPNGATE_LABEL_IDC
 */
function vpnGateNodeLabel(node) {
    if (node && node.classRank === 1) return VPNGATE_LABEL_IDC;
    if (node && node.classRank === 0) return VPNGATE_LABEL_HOME;
    const name = node && typeof node.name === "string" ? node.name : "";
    const suffix = /-(住宅|机房)-[1-9]\d*$/.exec(name) || /(住宅|机房)-[1-9]\d*$/.exec(name);
    return suffix && suffix[1] === VPNGATE_LABEL_IDC ? VPNGATE_LABEL_IDC : VPNGATE_LABEL_HOME;
}

/**
 * 给选中的节点命名：`<国旗> <中文国家名>-<住宅|机房>-<n>`（国旗与国名间有一个空格），
 * 如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`。
 * 国旗与中文名来自节点上的 countryShort（上游 CountryShort 归一）与 countryLong（兜底英文名）；
 * 序号按 `(展示前缀 | 类别)` 维度在最终选点顺序中从 1 递增，保证唯一且可读
 * （如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-住宅-2`、`🇯🇵 日本-机房-1` 各自独立计数；
 *   兜底英文名恰好相同也能靠序号区分，节点名不会重复）。
 * @param {object[]} nodes 选中的节点
 * @returns {object[]} 带 name 字段的新节点数组（不改原对象）
 */
function nameVpnGateNodes(nodes) {
    const counters = new Map();
    return (Array.isArray(nodes) ? nodes : []).map((node) => {
        const cc = vpnGateNodeCountryCode(node);
        const country = resolveVpnGateCountry(cc, node && node.countryLong);
        const label = vpnGateNodeLabel(node);
        const prefix = `${country.flag} ${country.name}`;
        const key = `${prefix}|${label}`;
        const index = (counters.get(key) || 0) + 1;
        counters.set(key, index);
        return { ...node, name: `${prefix}-${label}-${index}` };
    });
}

/**
 * 从 VPN Gate API 的 CSV 正文构建落地节点池（解析 → 过滤 → 去重 → 排序 → 选点 → 命名）。
 * 过滤条件：.ovpn 可解码、TCP、remote 合法、内联 ca/cert/key 齐全；
 * 按 `host|port` 去重（保留 CSV 中先出现的）；最多保留 VPNGATE_MAX_NODES 个。
 * @param {string} csvText HTTP 响应正文
 * @returns {object[]} 带 name 的落地节点数组（可能为空）
 */
function buildVpnGatePool(csvText) {
    const rows = parseVpnGateCsv(csvText);
    const seen = new Set();
    const nodes = [];
    for (const fields of rows) {
        const profileText = decodeVpnGateProfile(fields[14]);
        if (!profileText) continue;
        const parsed = parseOpenVpnProfile(profileText);
        if (!parsed) continue;
        const key = `${parsed.host}|${parsed.port}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const hostName = String(fields[0] === null || fields[0] === undefined ? "" : fields[0]).trim();
        nodes.push({
            ...parsed,
            hostName,
            countryShort: String(fields[6] === null || fields[6] === undefined ? "" : fields[6]).trim(),
            // CountryLong（上游英文国名，如 "Japan"）：中文名兜底时使用，仅在 Intl 不认识该代码时生效
            countryLong: String(fields[5] === null || fields[5] === undefined ? "" : fields[5]).trim(),
            // 离线先验：public-vpn 前缀是机房（排后），其余视为家宽（排前）
            classRank: /^public-vpn/i.test(hostName) ? 1 : 0,
            score: toFiniteNumber(fields[2]),
            speed: toFiniteNumber(fields[4]),
            pingMs: toFiniteNumber(fields[3]),
        });
    }
    nodes.sort(compareVpnGateNodes);
    return nameVpnGateNodes(selectVpnGateNodes(nodes, VPNGATE_MAX_NODES));
}

/**
 * 校验一条落地节点是否还能用于渲染（KV 里可能存着旧版本 / 损坏数据）。
 * name 必须是当前展示命名格式（`🇯🇵 日本-住宅-1`）或旧版纯代码命名（`JP住宅-1`，仅用于库存迁移：
 * vpnGateStockNodes 会把旧名节点交给 nameVpnGateNodes 统一改成当前展示名）；更早的 `VPNGate-JP-1`
 * 以及任何非上述格式（含无空格展示名 `🇯🇵日本-住宅-1`）一律判不可用。
 * @param {unknown} node 待校验对象
 * @returns {boolean}
 */
function isValidVpnGateNode(node) {
    if (!node || typeof node !== "object") return false; const rec = /** @type {Record<string, any>} */ (node); // 仅类型层面收窄为可索引对象，运行时判定不变
    if (typeof rec.name !== "string" || !rec.name) return false;
    // 当前展示命名（带空格）或旧版纯代码命名（迁移兼容），两者都不匹配才丢弃
    if (!VPNGATE_NAME_RE.test(rec.name) && !VPNGATE_LEGACY_NAME_RE.test(rec.name)) return false;
    if (typeof rec.host !== "string" || !rec.host) return false;
    if (!Number.isInteger(rec.port) || rec.port < PORT_MIN || rec.port > PORT_MAX) return false;
    for (const field of ["ca", "cert", "key"]) {
        if (typeof rec[field] !== "string" || !rec[field]) return false;
    }
    return true;
}

/**
 * 把一个落地节点渲染成 mihomo YAML 列表项（首字符为 "\n"，整体缩进 2 空格）。
 * 字段顺序固定：name / type / server / port / proto / dev / [cipher] / [data-ciphers] / [auth] /
 * ca / cert / key / [tls-*] / [key-direction] / [comp-lzo] / ping / ping-restart /
 * handshake-timeout / udp / remote-dns-resolve / dns / dialer-proxy。
 * 字符串值统一 JSON.stringify（双引号 + 转义，PEM 换行保留为 \n 转义）；可选字段缺省则省略。
 * @param {object} node 落地节点（需含 name / host / port / ca / cert / key）
 * @returns {string} YAML 列表项文本
 */
function renderVpnGateProxy(node) {
    const data = node && typeof node === "object" ? node : {};
    const asText = (v) => (typeof v === "string" ? v : "");
    const name = asText(data.name);
    const host = asText(data.host);
    const port = Number.isInteger(data.port) && data.port > 0 ? data.port : VPNGATE_DEFAULT_PORT;
    const dev = asText(data.dev) || VPNGATE_DEFAULT_DEV;
    const ping = Number.isInteger(data.ping) && data.ping > 0 ? data.ping : VPNGATE_DEFAULT_PING;
    const pingRestart = Number.isInteger(data.pingRestart) && data.pingRestart > ping
        ? data.pingRestart
        : ping * VPNGATE_PING_RESTART_FACTOR;
    const ciphers = Array.isArray(data.dataCiphers)
        ? data.dataCiphers.filter((c) => typeof c === "string" && c)
        : [];
    // dev 正常是 tun / tap 这类简单词，直接裸写；含特殊字符时退回双引号避免破坏 YAML
    const devLine = /^[A-Za-z0-9_-]+$/.test(dev) ? dev : JSON.stringify(dev);

    const lines = [
        `  - name: ${JSON.stringify(name)}`,
        "    type: openvpn",
        `    server: ${JSON.stringify(host)}`,
        `    port: ${port}`,
        "    proto: tcp",
        `    dev: ${devLine}`,
    ];
    if (asText(data.cipher)) lines.push(`    cipher: ${JSON.stringify(asText(data.cipher))}`);
    if (ciphers.length) {
        lines.push(`    data-ciphers: [${ciphers.map((c) => JSON.stringify(c)).join(", ")}]`);
    }
    if (asText(data.auth)) lines.push(`    auth: ${JSON.stringify(asText(data.auth))}`);
    lines.push(`    ca: ${JSON.stringify(asText(data.ca))}`);
    lines.push(`    cert: ${JSON.stringify(asText(data.cert))}`);
    lines.push(`    key: ${JSON.stringify(asText(data.key))}`);

    // TLS 静态密钥字段名走白名单（防止 KV 里的坏数据往 YAML 里注入任意键名）
    const tlsKind = asText(data.tlsKind);
    const tlsValue = asText(data.tlsValue);
    if (VPNGATE_TLS_KIND_ORDER.includes(tlsKind) && tlsValue) {
        lines.push(`    ${tlsKind}: ${JSON.stringify(tlsValue)}`);
    }
    if (asText(data.keyDirection)) lines.push(`    key-direction: ${JSON.stringify(asText(data.keyDirection))}`);
    if (asText(data.compLzo)) lines.push(`    comp-lzo: ${JSON.stringify(asText(data.compLzo))}`);

    lines.push(`    ping: ${ping}`);
    lines.push(`    ping-restart: ${pingRestart}`);
    lines.push(`    handshake-timeout: ${VPNGATE_HANDSHAKE_TIMEOUT}`);
    lines.push("    udp: true");
    lines.push("    remote-dns-resolve: true");
    lines.push(`    dns: [ ${CFG.dns.join(", ")} ]`);
    lines.push(`    dialer-proxy: ${JSON.stringify(VPNGATE_DIALER_PROXY)}`);
    return `\n${lines.join("\n")}`;
}

/**
 * 拉取 VPN Gate API 的 CSV 正文（6s 超时，仅 2xx 视为成功）。
 * 流式读取响应体并逐块累积成文本：
 *   - 正常读完：返回完整 CSV 正文（与 res.text() 等价）；
 *   - 超时 / 读流中断（含 AbortError）：不丢弃已收到的数据，截到最后一个换行符为止
 *     （丢弃末尾可能不完整的半行）后返回，使慢响应下仍能解析出住宅落地节点；
 *   - 未收到任何完整行、非 2xx、连接失败等：返回空串。
 * 不抛错。
 * @returns {Promise<string>} CSV 正文 / 已完整收到的行，或空串
 */
async function fetchVpnGateCsv() {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
    }, VPNGATE_TIMEOUT_MS);
    try {
        const res = await fetch(VPNGATE_API_URL, {
            method: "GET",
            headers: { "User-Agent": VPNGATE_USER_AGENT },
            signal: controller.signal,
        });
        if (!res || !res.ok) return "";
        // 无流式能力的环境（无 body / getReader）回退到一次性读取
        const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
        if (!reader) return await res.text();

        const decoder = new TextDecoder();
        let text = "";
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) text += decoder.decode(value, { stream: true });
            }
            // 流正常结束：flush 解码器残留字节，返回完整正文
            text += decoder.decode();
            return text;
        } catch {
            // 超时 / 读取中断：保留已完整收到的行（截到最后一个换行符，丢弃半行）
            try { Promise.resolve(reader.cancel()).catch(() => { /* 忽略 */ }); } catch { /* 忽略 */ }
            const cut = text.lastIndexOf("\n");
            return cut >= 0 ? text.slice(0, cut) : "";
        }
    } catch {
        return "";
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 防御性归一：只留通过 isValidVpnGateNode 的节点，再按 `host|port` 去重（保留先出现）
 * 与 `name` 去重（保留先出现）。上游产出的数组本来就是合法且唯一的，这里主要挡 KV 脏数据。
 * @param {unknown} nodes 待归一的节点列表（KV 里的 nodes 可能不是数组）
 * @returns {object[]} 归一后的新数组（不改原对象）
 */
function normalizeVpnGateNodes(nodes) {
    if (!Array.isArray(nodes)) return [];
    const seenEndpoint = new Set();
    const seenName = new Set();
    const out = [];
    for (const node of nodes) {
        if (!isValidVpnGateNode(node)) continue;
        const endpoint = `${node.host}|${node.port}`;
        if (seenEndpoint.has(endpoint) || seenName.has(node.name)) continue;
        seenEndpoint.add(endpoint);
        seenName.add(node.name);
        out.push(node);
    }
    return out;
}

/**
 * 取 KV 里的落地节点库存（覆盖前库存）。混合损坏数据只丢坏节点，不整池作废；
 * 缺失 / nodes 非数组 / 读失败（kvJson 已吞错返回 null）→ 空库存。
 * 库存最多取 VPNGATE_MAX_NODES 个（防止外来脏数据把响应撑到 48 个以上）。
 * 旧版库存里的纯代码命名（如 `JP住宅-1`，v2 键上线早期写入）
 * 在这里经 nameVpnGateNodes 统一改成当前「国旗 + 空格 + 中文国名」展示名（`🇯🇵 日本-住宅-1`），
 * 因此上游失败只回退库存时也能立刻看到新名字。
 * @param {object|null} cached KV 里读到的 {at, nodes}
 * @returns {object[]} 可用库存节点数组（可能为空；name 已是新展示格式）
 */
function vpnGateStockNodes(cached) {
    if (!cached || !Array.isArray(cached.nodes)) return [];
    const stock = normalizeVpnGateNodes(cached.nodes).slice(0, VPNGATE_MAX_NODES);
    return nameVpnGateNodes(stock);
}

/**
 * 把覆盖前的 KV 库存与本次上游最新版合并成响应用的落地节点列表：
 *   - 先按顺序纳入库存节点（`host|port` 去重，同端点只留先出现的那条），位置即库存顺序；
 *   - 再遍历最新版：端点已存在 → 在原位置用最新版节点替换（保留位置、数据取新）；
 *     端点不存在 → 追加到末尾；
 *   - 最后统一走 nameVpnGateNodes 重新编号（按 `展示前缀(国旗 + 空格 + 中文名)|类别` 从 1 递增），
 *     因此「库存里已有 `🇯🇵 日本-住宅-1`」与「最新版新端点原名也叫 `🇯🇵 日本-住宅-1`」不会重名。
 * 结果只用于渲染响应（最多 48 个），绝不回写 KV（KV 里只存最新版原样 ≤24 个）。
 * @param {object[]} stock 覆盖前库存节点（来自 vpnGateStockNodes）
 * @param {object[]} fresh 本次上游最新版节点（来自 buildVpnGatePool，已校验）
 * @returns {object[]} 合并去重并重新命名后的节点数组（新对象，不改入参）
 */
function mergeVpnGatePools(stock, fresh) {
    const merged = [];
    const indexOf = new Map();   // `host|port` -> merged 中的下标
    for (const node of normalizeVpnGateNodes(stock)) {
        const key = `${node.host}|${node.port}`;
        if (indexOf.has(key)) continue;
        indexOf.set(key, merged.length);
        merged.push(node);
    }
    for (const node of normalizeVpnGateNodes(fresh)) {
        const key = `${node.host}|${node.port}`;
        const at = indexOf.get(key);
        if (at !== undefined) {
            merged[at] = node;   // 同端点：原位置替换为最新版数据
            continue;
        }
        indexOf.set(key, merged.length);
        merged.push(node);
    }
    return nameVpnGateNodes(merged);
}

/** 节点名解析不出「国家代码 + 类别」时的兜底统计分组键（正常节点名不会落到这里）。 */
const VPNGATE_STATS_UNKNOWN_GROUP = "未知";

/**
 * 统计落地节点按「国家代码 + 类别」分组后的数量（日志用的纯函数）。
 *
 * 分组键形如 `JP住宅` / `JP机房`（日志格式与展示名解耦：展示名带国旗和中文国名，统计仍用 ASCII 代码）：
 * 国家代码取节点 `countryShort`（缺失时从名字兜底），类别取 `classRank`（缺失时从名字兜底）；
 * 非对象 / null / 数组节点统一归入 `未知`；普通对象缺 `countryShort` 时会先从名字（旧命名前缀或国旗）兜底、仍无则落到 `XX`，
 * 缺 `classRank` 时从名字后缀兜底（默认 `住宅`），仅当拼出的分组键无法匹配 `国家代码+类别` 格式时才归入 `未知`。
 * 键顺序固定，保证同一次拉取的日志可读、可逐次比对：
 *   1) 合法分组按国家代码 ASCII 升序；
 *   2) 同一国家内 `住宅` 排在 `机房` 前；
 *   3) `未知` 排在所有合法分组之后。
 * 空节点列表（或非数组）返回 `{}`。
 * @param {object[]} nodes 最终下发的落地节点数组（读 countryShort / classRank，缺失时从 name 兜底）
 * @returns {Record<string, number>} 分组键 → 节点数（普通对象，键的插入顺序即排序后的顺序）
 */
function summarizeVpnGateNodeStats(nodes) {
    const list = Array.isArray(nodes) ? nodes : [];
    const counts = new Map();   // 分组键 -> 节点数
    const meta = new Map();     // 分组键 -> {unknown, cc, rank}（排序用元数据）
    for (const node of list) {
        const group = node && typeof node === "object" && !Array.isArray(node)
            ? `${vpnGateNodeCountryCode(node)}${vpnGateNodeLabel(node)}`
            : VPNGATE_STATS_UNKNOWN_GROUP;
        const parts = /^([A-Z0-9]+)(住宅|机房)$/.exec(group);
        const key = parts ? group : VPNGATE_STATS_UNKNOWN_GROUP;
        if (!meta.has(key)) {
            meta.set(key, parts
                ? {
                    unknown: false,
                    cc: parts[1],
                    rank: parts[2] === VPNGATE_LABEL_HOME ? VPNGATE_SORT_RANK_HOME : VPNGATE_SORT_RANK_IDC,
                }
                : { unknown: true, cc: "", rank: VPNGATE_SORT_RANK_HOME });
        }
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const ordered = [...counts.keys()].sort((a, b) => {
        const ma = meta.get(a);
        const mb = meta.get(b);
        if (ma.unknown || mb.unknown) {
            if (ma.unknown && mb.unknown) return a < b ? -1 : a > b ? 1 : 0;
            return ma.unknown ? 1 : -1;
        }
        if (ma.cc !== mb.cc) return ma.cc < mb.cc ? -1 : 1;
        if (ma.rank !== mb.rank) return ma.rank < mb.rank ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    const stats = /** @type {Record<string, number>} */ ({});
    for (const group of ordered) {
        stats[group] = counts.get(group);
    }
    return stats;
}

/**
 * 输出一条 VPN Gate 落地节点拉取统计日志（每次 loadVPNGatePool 调用恰好 1 条），形如：
 *   `[vpngate] {"kv":12,"upstream":24,"merged":30,"stats":{"JP住宅":5,"JP机房":2,"US住宅":3}}`
 *
 * 四个字段：
 *   - `kv`：本次从 KV 库存读取并归一化后的有效节点数（stock.length）；
 *   - `upstream`：本次从上游实际解析并入选的有效节点数（fresh.length；上游失败为 0）；
 *   - `merged`：库存与最新版合并去重后最终下发的节点数（回退库存时为库存数）；
 *   - `stats`：最终下发节点按「国家代码 + 类别」分组的计数（见 summarizeVpnGateNodeStats），空节点为 `{}`。
 * 日志只含数量与统计分组名，不含 token / 主机 / 端口 / 凭据 / PEM / UA。
 * 本函数永不抛错（内部 try/catch 静默忽略）：日志只是观测手段，绝不能影响订阅响应。
 * @param {number} kvCount KV 库存有效节点数（stock.length）
 * @param {number} upstreamCount 上游本次有效节点数（fresh.length）
 * @param {object[]} mergedNodes 最终返回的落地节点数组
 * @returns {void}
 */
function logVpnGatePoolStats(kvCount, upstreamCount, mergedNodes) {
    try {
        const nodes = Array.isArray(mergedNodes) ? mergedNodes : [];
        const payload = {
            kv: Number.isFinite(kvCount) ? kvCount : 0,
            upstream: Number.isFinite(upstreamCount) ? upstreamCount : 0,
            merged: nodes.length,
            stats: summarizeVpnGateNodeStats(nodes),
        };
        console.log(`[vpngate] ${JSON.stringify(payload)}`);
    } catch {
        // 序列化失败 / console 不可用：静默忽略，订阅照常返回
    }
}

/**
 * 取 VPN Gate 落地节点（每次 YAML 订阅：读 KV 库存 + 实时请求上游，上游成功就更新库存）。
 * 流程：
 *   1) 并行：`kvJson(env, KV_VPNGATE)` 直读 KV 库存（该键不在内存缓存白名单，见第 3.1 节）
 *      并只保留合法节点作为 stock；`fetchVpnGateCsv()` 拉上游 CSV（流式，失败返回 ""）；
 *   2) `buildVpnGatePool(csv)` 解析 → 过滤 → 去重 → 排序 → 选点（≤24）→ 命名，得 fresh；
 *   3) fresh 非空（上游成功）：**先** `kvPutJson` 把 fresh 原样写进 KV 覆盖旧库存
 *      （不设 expirationTtl：上游故障期间库存不会过期，直到下次成功覆写；写入的是 fresh
 *      而不是合并结果，避免 KV 越写越大），**再**返回 mergeVpnGatePools(stock, fresh)；
 *   4) fresh 为空（上游失败）：不写 / 不删 KV，直接返回 stock（至少还有库存可用）。
 * 无论走哪条分支，返回前都调用 logVpnGatePoolStats 输出且仅输出一条 `[vpngate] {json}` 统计日志
 * （KV 库存数 / 上游有效数 / 最终下发数 / 分组统计，见第 8.2 节）；日志失败静默忽略。
 * 永不抛错：任一步异常都退化为「只用当前已拿到的一半」（最坏返回 []）。
 * @param {object} env Worker 环境（需含 KV）
 * @returns {Promise<object[]>} 带 name 的落地节点数组（可能为空）
 */
async function loadVPNGatePool(env) {
    // 1) 库存与上游并行；两步各自吞错，互不拖累
    const [cached, csv] = await Promise.all([
        kvJson(env, KV_VPNGATE),      // 直读 KV（不在缓存白名单），失败返回 null
        fetchVpnGateCsv(),            // 流式拉取，永远返回字符串
    ]);
    const stock = vpnGateStockNodes(cached);

    let fresh = [];
    if (csv) {
        try {
            fresh = normalizeVpnGateNodes(buildVpnGatePool(csv));
        } catch {
            fresh = [];
        }
    }

    // 4) 上游失败：不动 KV（不覆盖、不写空池），只用库存兜底
    if (!fresh.length) {
        logVpnGatePoolStats(stock.length, 0, stock);
        return stock;
    }

    // 3) 上游成功：先把最新版原样写入库存（不设 TTL、不写合并结果），再合并下发
    try {
        await kvPutJson(env, KV_VPNGATE, { at: Date.now(), nodes: fresh });
    } catch {
        // kvPutJson 本身已吞错；这里再兜一层，写失败不影响本次仍然下发合并结果
    }
    let merged;
    try {
        merged = mergeVpnGatePools(stock, fresh);
    } catch {
        merged = stock;
    }
    logVpnGatePoolStats(stock.length, fresh.length, merged);
    return merged;
}

/* ============================================================================
 * 9. 管理页静态反代
 * ========================================================================== */

const MIME = {
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    mjs: "application/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    txt: "text/plain; charset=utf-8",
    map: "application/json; charset=utf-8",
};

async function serveAdminAsset(env, url) {
    let file = url.pathname.slice("/admin/".length);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);

    const embedded = embeddedText(file);
    if (embedded !== null) {
        const ext = file.split(".").pop().toLowerCase();
        const headers = new Headers();
        headers.set("content-type", MIME[ext] || "application/octet-stream");
        headers.set("cache-control", "public, max-age=300, must-revalidate");
        return new Response(embedded, { status: 200, headers });
    }

    const base = rawBase(env);
    let upstream;
    try {
        upstream = await fetch(`${base}/${file}`, { cf: { cacheEverything: true, cacheTtl: 300 } });
    } catch (e) {
        return text(`上游请求失败：${errText(e)}`, 502);
    }
    if (!upstream.ok) return text(`上游返回 ${upstream.status}`, upstream.status);

    const ext = file.split(".").pop().toLowerCase();
    // 构造全新响应头：天然丢掉 raw 的 CSP / X-Content-Type-Options / X-Frame-Options /
    // Content-Encoding / Content-Length，也不需要 ACAO（同源使用）。
    const headers = new Headers();
    headers.set("content-type", MIME[ext] || "application/octet-stream");
    headers.set("cache-control", "public, max-age=300, must-revalidate");
    return new Response(upstream.body, { status: 200, headers });
}

/* ============================================================================
 * 10. 登录页（反代失败时回退内置页）
 * ========================================================================== */

function fallbackLoginHtml() {
    return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>管理员登录 · WARP.yaml</title>
<script>
/* 主题在绘制前确定，避免闪烁：缓存优先，首次加载跟随系统并立即写入缓存。 */
(function () {
    "use strict";
    var KEY = "warp.theme";
    var root = document.documentElement;
    var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

    function isTheme(v) { return v === "light" || v === "dark"; }
    function readStored() {
        try { var v = window.localStorage.getItem(KEY); return isTheme(v) ? v : null; } catch (e) { return null; }
    }
    function writeStored(t) {
        try { window.localStorage.setItem(KEY, t); } catch (e) { /* 缓存不可写 */ }
    }
    function systemTheme() { return media && media.matches ? "dark" : "light"; }

    function syncControls(theme) {
        var next = theme === "dark" ? "light" : "dark";
        var nextLabel = next === "dark" ? "夜间模式" : "日间模式";
        var buttons = document.querySelectorAll("[data-theme-toggle]");
        for (var i = 0; i < buttons.length; i++) {
            var btn = buttons[i];
            btn.setAttribute("aria-label", "切换到" + nextLabel);
            btn.setAttribute("title", "切换到" + nextLabel);
            var label = btn.querySelector("[data-theme-label]");
            if (label) label.textContent = nextLabel;
        }
    }
    function applyTheme(theme, persist) {
        if (!isTheme(theme)) return;
        root.setAttribute("data-theme", theme);
        root.style.colorScheme = theme;
        if (persist) writeStored(theme);
        syncControls(theme);
    }
    function toggleTheme() {
        applyTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark", true);
    }

    var initial = readStored();
    if (!initial) { initial = systemTheme(); writeStored(initial); }
    applyTheme(initial, false);

    function initTheme() {
        applyTheme(readStored() || systemTheme(), false);
        var buttons = document.querySelectorAll("[data-theme-toggle]");
        for (var i = 0; i < buttons.length; i++) buttons[i].addEventListener("click", toggleTheme);
        window.addEventListener("storage", function (ev) {
            if (ev.key !== KEY) return;
            if (isTheme(ev.newValue)) applyTheme(ev.newValue, false);
        });
        if (media) {
            var onChange = function (ev) {
                if (readStored()) return;
                applyTheme(ev.matches ? "dark" : "light", false);
            };
            if (media.addEventListener) media.addEventListener("change", onChange);
            else if (media.addListener) media.addListener(onChange);
        }
    }

    function initLogin() {
        var form = document.getElementById("login-form");
        var input = document.getElementById("password");
        var shell = document.getElementById("password-shell");
        var toggle = document.getElementById("toggle-password");
        var errBox = document.getElementById("login-error");
        var errText = document.getElementById("login-error-text");
        var btn = document.getElementById("login-btn");
        var btnText = document.getElementById("login-btn-text");
        if (!form || !input || !btn) return;

        var loading = false;

        function showError(msg) {
            errText.textContent = msg;
            errBox.hidden = false;
            if (shell) shell.classList.add("is-invalid");
            input.setAttribute("aria-invalid", "true");
        }
        function clearError() {
            errBox.hidden = true;
            errText.textContent = "";
            if (shell) shell.classList.remove("is-invalid");
            input.removeAttribute("aria-invalid");
        }
        function setLoading(on) {
            loading = !!on;
            btn.disabled = !!on;
            btn.classList.toggle("is-loading", !!on);
            btnText.textContent = on ? "正在验证…" : "登录并进入面板";
            input.readOnly = !!on;
            if (toggle) toggle.disabled = !!on;
        }

        if (toggle) {
            toggle.addEventListener("click", function () {
                var show = input.type === "password";
                input.type = show ? "text" : "password";
                toggle.classList.toggle("is-visible", show);
                toggle.setAttribute("aria-pressed", show ? "true" : "false");
                var label = show ? "隐藏密码" : "显示密码";
                toggle.setAttribute("aria-label", label);
                toggle.title = label;
                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                var len = input.value.length;
                try { input.setSelectionRange(len, len); } catch (e) { /* 忽略 */ }
            });
        }

        input.addEventListener("input", function () {
            if (!errBox.hidden) clearError();
        });

        form.addEventListener("submit", function (ev) {
            ev.preventDefault();
            if (loading) return;
            var password = input.value;
            if (!password) {
                showError("请输入管理员密码");
                input.focus();
                return;
            }
            clearError();
            setLoading(true);

            fetch("/api/login", {
                method: "POST",
                credentials: "same-origin",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ password: password })
            })
                .then(function (res) {
                    return res.json().catch(function () {
                        return { ok: false, error: "响应解析失败（HTTP " + res.status + "）" };
                    }).then(function (body) {
                        return { status: res.status, body: body };
                    });
                })
                .then(function (r) {
                    if (r.status === 200 && r.body && r.body.ok) {
                        location.replace("/admin/");
                        return;
                    }
                    if (r.status === 401) showError("密码错误");
                    else if (r.status === 429) showError((r.body && r.body.error) || "尝试次数过多，请 10 分钟后再试");
                    else showError((r.body && r.body.error) || ("登录失败（HTTP " + r.status + "）"));
                    setLoading(false);
                    input.select();
                })
                .catch(function (e) {
                    showError("网络错误：" + (e && e.message ? e.message : e));
                    setLoading(false);
                });
        });

        if (window.matchMedia && window.matchMedia("(min-width: 721px)").matches) {
            try { input.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
        }
    }

    /* ------------------------------ 页脚版本号 ------------------------------ */

    /* 兜底版本号：/version 拿不到合法版本号时统一显示它（向下兼容旧部署的兜底策略），
       与页脚节点里的静态初始文本保持一致。 */
    var DEFAULT_VERSION = "v1.0.0";

    /* 本页的网络请求字面量只保留登录那一处，版本请求统一走这个别名。 */
    var request = (typeof window.fetch === "function") ? window.fetch.bind(window) : null;

    /**
     * 把三段式版本串（形如 "1.0.20261227160310"）压缩成可展示的短版本号：
     * 前两段原样保留，第三段（时间戳）只取前 8 位数字，前面加 v。
     * 例："1.0.20261227160310" -> "v1.0.20261227"。
     * 正则刻意不用反斜杠转义写法（本文件里这段代码位于模板字符串内）。
     * @param {*} raw 接口返回的 Version 值（期望是字符串）
     * @returns {string} 合法时返回形如 "v1.0.20261227" 的文本；否则返回空串
     */
    function shortVersion(raw) {
        if (typeof raw !== "string") return "";
        var parts = /^([0-9]+)[.]([0-9]+)[.]([0-9]+)$/.exec(raw);
        if (!parts) return "";
        var build = parts[3];
        if (build.length < 8) return "";
        return "v" + parts[1] + "." + parts[2] + "." + build.slice(0, 8);
    }

    /**
     * 写入页脚版本号文本节点：只写版本号本身（textContent），空值回落到兜底版本号。
     * 版本号锚点里现在是「图标 + 版本文本」，只能写内层 #foot-version-text，
     * 写锚点本身会把图标冲掉；该节点缺失时回落到锚点本身，保证版本号仍然可见。
     */
    function showVersion(text) {
        var node = document.getElementById("foot-version-text") || document.getElementById("foot-version");
        if (node) node.textContent = text || DEFAULT_VERSION;
    }

    /**
     * 读取公开版本接口（GET /version）刷新页脚版本号节点。
     * 拿到合法版本号时显示压缩后的短版本号；其余一切情况（非 2xx / res.ok 为假 /
     * json 解析失败 / body 为空 / Version 缺失、null、非字符串、格式非法 /
     * 时间戳不足 8 位 / 网络拒绝 / 同步抛错）统一显示兜底版本号 v1.0.0，
     * 不抛未捕获异常、不影响登录。
     */
    function loadVersion() {
        /* 先复位为兜底版本号，避免复用本函数时残留上一次的旧值。 */
        showVersion(DEFAULT_VERSION);
        if (!request) return;
        try {
            request("/version", {
                method: "GET",
                credentials: "same-origin",
                cache: "no-store"
            }).then(function (res) {
                if (!res || !res.ok) return null;
                return res.json().catch(function () { return null; });
            }).then(function (body) {
                showVersion(body ? shortVersion(body.Version) : "");
            }).catch(function () {
                /* 网络异常：回落到兜底版本号 */
                showVersion(DEFAULT_VERSION);
            });
        } catch (e) {
            /* 同步抛错：回落到兜底版本号，不影响登录 */
            showVersion(DEFAULT_VERSION);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () { initTheme(); initLogin(); loadVersion(); });
    } else {
        initTheme();
        initLogin();
        loadVersion();
    }
})();
<\/script>
<style>
:root,html[data-theme="light"]{color-scheme:light;--bg:#f1ede4;--surface:#fffdf8;--surface-2:#f8f3e9;--surface-3:#eee8dc;--ink:#151a20;--ink-2:#3a454f;--muted:#535e68;--faint:#5f6a74;--line:#e4dccd;--line-strong:#cdc3b1;--accent:#bf4515;--accent-strong:#9f350c;--accent-soft:rgba(191,69,21,.10);--accent-glow:rgba(191,69,21,.28);--on-accent:#fffaf5;--danger:#b3261e;--danger-text:#9e1c15;--danger-soft:rgba(179,38,30,.09);--grid:rgba(21,26,32,.045);--glow:rgba(255,166,104,.20);--shadow:0 28px 70px -40px rgba(52,34,12,.42);--brand-bg:#151a20;--brand-fg:#fffaf5;--font:"Inter","SF Pro Text",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;--mono:"JetBrains Mono",ui-monospace,"Cascadia Mono",Consolas,monospace}
html[data-theme="dark"]{color-scheme:dark;--bg:#0b0f14;--surface:#11171e;--surface-2:#161e27;--surface-3:#1d2732;--ink:#eef3f6;--ink-2:#c9d3db;--muted:#9aa8b5;--faint:#7f8fa0;--line:rgba(255,255,255,.085);--line-strong:rgba(255,255,255,.16);--accent:#ff7f4d;--accent-strong:#ff9a70;--accent-soft:rgba(255,127,77,.13);--accent-glow:rgba(255,127,77,.30);--on-accent:#1d0c05;--danger:#ff7b72;--danger-text:#ff9b94;--danger-soft:rgba(255,123,114,.12);--grid:rgba(255,255,255,.032);--glow:rgba(255,127,77,.10);--shadow:0 34px 80px -40px rgba(0,0,0,.82);--brand-bg:#f4efe5;--brand-fg:#151a20}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
html,body{margin:0;padding:0}
body{min-height:100vh;color:var(--ink);font-family:var(--font);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased;background-color:var(--bg);background-image:radial-gradient(1000px 520px at 82% -12%,var(--glow),transparent 64%),linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:auto,48px 48px,48px 48px;background-attachment:fixed}
button,input{font-family:inherit}
button{-webkit-tap-highlight-color:transparent}
:where(a,button,[tabindex]):focus-visible{outline:2px solid var(--accent);outline-offset:2px}
::selection{background:var(--accent);color:var(--on-accent)}
a{color:var(--accent)}
[hidden]{display:none!important}
.icon{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;vertical-align:middle}
.icon-fill{fill:currentColor;stroke:none}
.skip-link{position:fixed;left:16px;top:-80px;z-index:300;padding:10px 14px;border-radius:10px;background:var(--ink);color:var(--bg);font-size:13px;font-weight:600;text-decoration:none;transition:top .16s ease}
.skip-link:focus{top:12px}
.page{display:flex;flex-direction:column;justify-content:center;gap:16px;width:100%;max-width:1120px;min-height:100vh;margin:0 auto;padding:16px 20px 26px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;max-width:460px;min-height:44px;margin:0 auto}
.brand{display:inline-flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;min-width:0}
.brand-mark{position:relative;display:grid;place-items:center;width:34px;height:34px;flex:none;border-radius:10px;background:var(--brand-bg);color:var(--brand-fg);overflow:hidden}
.brand-mark::after{content:"";position:absolute;right:-7px;top:-7px;width:16px;height:16px;border-radius:50%;background:var(--accent);opacity:.9}
.brand-mark svg{position:relative;z-index:1;width:21px;height:21px;display:block}
.brand-word{font-family:var(--mono);font-size:16.5px;font-weight:700;letter-spacing:-.03em;line-height:1;white-space:nowrap}
.brand-word em{font-style:normal;font-weight:600;color:var(--accent)}
.top-actions{display:flex;align-items:center;gap:8px}
.icon-link{display:grid;place-items:center;width:40px;height:40px;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--muted);text-decoration:none;transition:background .15s ease,color .15s ease,border-color .15s ease}
.icon-link:hover{border-color:var(--line-strong);background:var(--surface-2);color:var(--ink)}
.icon-link .icon{width:17px;height:17px}
.theme-toggle{display:inline-flex;align-items:center;gap:7px;height:40px;padding:0 13px 0 11px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink-2);font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.theme-toggle:hover{border-color:var(--line-strong);background:var(--surface-2);color:var(--ink)}
.theme-toggle .icon{width:17px;height:17px}
.theme-toggle .icon-sun{display:none}
html[data-theme="dark"] .theme-toggle .icon-sun{display:block}
html[data-theme="dark"] .theme-toggle .icon-moon{display:none}
.card{width:100%;max-width:460px;margin:0 auto;padding:34px 32px 24px;border:1px solid var(--line);border-radius:24px;background:var(--surface);box-shadow:var(--shadow)}
.eyebrow{display:flex;align-items:center;gap:8px;margin-bottom:14px;color:var(--accent);font-family:var(--mono);font-size:10.5px;font-weight:650;letter-spacing:.16em;line-height:1;text-transform:uppercase}
.eyebrow::before{content:"";width:18px;height:1.5px;border-radius:2px;background:currentColor}
.card h1{margin:0 0 8px;font-size:29px;font-weight:750;line-height:1.22;letter-spacing:-.03em;color:var(--ink)}
.lede{margin:0 0 24px;color:var(--muted);font-size:14px;line-height:1.65}
.field-label{display:block;margin-bottom:8px;color:var(--ink-2);font-size:13px;font-weight:650}
.input-shell{position:relative}
.input-shell .field-icon{position:absolute;left:15px;top:50%;width:18px;height:18px;color:var(--faint);transform:translateY(-50%);pointer-events:none;transition:color .15s ease}
.input-shell input{display:block;width:100%;height:52px;padding:0 52px 0 44px;border:1px solid var(--line-strong);border-radius:13px;background:var(--surface-2);color:var(--ink);font-size:15px;outline:none;transition:border-color .15s ease,background .15s ease,box-shadow .15s ease}
.input-shell input::placeholder{color:var(--faint)}
.input-shell input:hover{border-color:var(--muted)}
.input-shell input:focus{border-color:var(--accent);background:var(--surface);box-shadow:0 0 0 4px var(--accent-soft)}
.input-shell:focus-within .field-icon{color:var(--accent)}
.input-shell.is-invalid input{border-color:var(--danger);box-shadow:0 0 0 4px var(--danger-soft)}
.input-shell.is-invalid .field-icon{color:var(--danger-text)}
.input-action{position:absolute;right:6px;top:50%;display:grid;place-items:center;width:40px;height:40px;padding:0;border:0;border-radius:10px;background:transparent;color:var(--muted);cursor:pointer;transform:translateY(-50%);transition:background .15s ease,color .15s ease}
.input-action:hover{background:var(--surface-3);color:var(--ink)}
.input-action .icon{width:18px;height:18px}
.input-action .icon-eye-off{display:none}
.input-action.is-visible .icon-eye{display:none}
.input-action.is-visible .icon-eye-off{display:block}
.form-error{display:flex;align-items:flex-start;gap:7px;margin-top:10px;color:var(--danger-text);font-size:12.5px;line-height:1.5}
.form-error .icon{width:15px;height:15px;margin-top:1.5px}
.btn-auth{display:inline-flex;align-items:center;justify-content:center;gap:9px;width:100%;height:52px;margin-top:18px;padding:0 18px;border:0;border-radius:13px;background:var(--accent);color:var(--on-accent);font-size:15px;font-weight:650;line-height:1;cursor:pointer;box-shadow:0 12px 26px -14px var(--accent-glow);transition:background .15s ease,transform .15s ease,box-shadow .15s ease,opacity .15s ease}
.btn-auth:hover:not(:disabled){background:var(--accent-strong);transform:translateY(-1px)}
.btn-auth:active:not(:disabled){transform:translateY(0)}
.btn-auth:disabled{opacity:.78;cursor:progress}
.btn-auth .arrow{width:18px;height:18px;transition:transform .15s ease}
.btn-auth:hover:not(:disabled) .arrow{transform:translateX(3px)}
.btn-auth .spinner,.btn-auth.is-loading .arrow{display:none}
.btn-auth.is-loading .spinner{display:inline-block}
.spinner{display:inline-block;width:16px;height:16px;flex:none;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:spin .75s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin:22px 0 0;color:var(--faint);font-size:11.5px;line-height:1.5}
.foot-lock{display:inline-flex;align-items:center;gap:5px;min-height:22px}
.foot-lock .icon{width:14px;height:14px}
.foot-links{display:flex;align-items:center;flex-wrap:wrap;gap:10px 14px;min-height:22px}
.foot-tg,.foot-version{display:inline-flex;align-items:center;gap:5px;min-height:22px;color:var(--faint);text-decoration:none;transition:color .15s ease,background .15s ease}
.foot-tg{width:22px;height:22px;flex:none;justify-content:center;border-radius:6px}
.foot-tg:hover,.foot-tg:focus-visible{color:var(--ink);background:var(--surface-2)}
.foot-tg .icon{width:13px;height:13px}
.foot-version{font-weight:600}
.foot-version:hover,.foot-version:focus-visible{color:var(--ink);text-decoration:underline;text-underline-offset:3px}
.foot-version .icon{width:15px;height:15px}
.foot-version-text{font-family:var(--mono);font-variant-numeric:tabular-nums;letter-spacing:.01em;white-space:nowrap}
@media (max-width:560px){
.page{padding:12px 14px 20px;gap:12px}
.card{padding:26px 20px 20px;border-radius:20px}
.card h1{font-size:25px}
.input-shell input{height:50px;padding-left:42px;font-size:16px}
.btn-auth{height:50px;margin-top:16px}
}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
}
</style>
</head>
<body>

<a class="skip-link" href="#login-form">跳到登录表单</a>

<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">
    <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></symbol>
    <symbol id="i-moon" viewBox="0 0 24 24"><path d="M20.5 13.2A8.6 8.6 0 1 1 10.8 3.5a7 7 0 0 0 9.7 9.7z"/></symbol>
    <symbol id="i-lock" viewBox="0 0 24 24"><rect x="4" y="10.5" width="16" height="10.5" rx="2.2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><path d="M12 14.8v2.4"/></symbol>
    <symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></symbol>
    <symbol id="i-eye-off" viewBox="0 0 24 24"><path d="m3.5 3.5 17 17"/><path d="M10.6 5.7A10.9 10.9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17.3 17.3 0 0 1-3.2 4.1"/><path d="M6.7 6.8C4 8.8 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.5 4.8-1.3"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></symbol>
    <symbol id="i-arrow-right" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></symbol>
    <symbol id="i-github" viewBox="0 0 24 24"><path d="M12 .8C5.7.8.6 5.9.6 12.2c0 5 3.3 9.3 7.8 10.8.6.1.8-.2.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.3.9.1-.7.4-1.2.7-1.5-2.5-.3-5.2-1.3-5.2-5.6 0-1.2.4-2.2 1.1-3-.1-.3-.5-1.4.1-3 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.7.1 3 .7.8 1.1 1.8 1.1 3 0 4.3-2.7 5.3-5.2 5.6.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6a11.4 11.4 0 0 0 7.8-10.8C23.4 5.9 18.3.8 12 .8z"/></symbol>
    <symbol id="i-arrow-up-right" viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></symbol>
    <symbol id="i-alert-circle" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.2"/><path d="M12 16.3h.01"/></symbol>
    <symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 21.5s7.8-3.6 7.8-9.8V5.2L12 2.2 4.2 5.2v6.5c0 6.2 7.8 9.8 7.8 9.8z"/><path d="m8.7 11.9 2.3 2.3 4.4-4.6"/></symbol>
    <symbol id="i-telegram" viewBox="0 0 24 24"><path fill-rule="evenodd" d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></symbol>
    <symbol id="i-version" viewBox="0 0 24 24"><path d="M12.4 3.2A2 2 0 0 0 11 2.6H4.4a1.9 1.9 0 0 0-1.9 1.9v6.6a1.9 1.9 0 0 0 .55 1.34l8.05 8.05a2.2 2.2 0 0 0 3.12 0l6.28-6.28a2.2 2.2 0 0 0 0-3.12z"/><circle cx="7.6" cy="7.6" r="1.6"/></symbol>
</svg>

<div class="page">
    <header class="top">
        <a class="brand" href="/" aria-label="WARP.yaml 登录页">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M4.5 8.5 8 16l4-7 4 7 3.5-7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </span>
            <span class="brand-word">WARP<em>.yaml</em></span>
        </a>
        <div class="top-actions">
            <a class="icon-link" href="https://github.com/CMToolbox/Warp.yaml" target="_blank" rel="noopener noreferrer" aria-label="项目源码（GitHub，新窗口打开）" title="项目源码（GitHub）">
                <svg class="icon icon-fill" aria-hidden="true"><use href="#i-github"></use></svg>
            </a>
            <button class="theme-toggle" type="button" data-theme-toggle aria-label="切换到夜间模式" title="切换到夜间模式">
                <svg class="icon icon-moon" aria-hidden="true"><use href="#i-moon"></use></svg>
                <svg class="icon icon-sun" aria-hidden="true"><use href="#i-sun"></use></svg>
                <span class="theme-label" data-theme-label>夜间模式</span>
            </button>
        </div>
    </header>

    <main class="card">
        <div class="eyebrow">Admin Access</div>
        <h1>管理员登录</h1>
        <p class="lede">输入管理员密码，进入订阅控制台。</p>

        <form id="login-form" novalidate>
            <label class="field-label" for="password">管理员密码</label>
            <div class="input-shell" id="password-shell">
                <svg class="icon field-icon" aria-hidden="true"><use href="#i-lock"></use></svg>
                <input id="password" name="password" type="password" autocomplete="current-password"
                       placeholder="请输入管理员密码" required aria-describedby="login-error">
                <button class="input-action" id="toggle-password" type="button"
                        aria-label="显示密码" aria-pressed="false" title="显示密码">
                    <svg class="icon icon-eye" aria-hidden="true"><use href="#i-eye"></use></svg>
                    <svg class="icon icon-eye-off" aria-hidden="true"><use href="#i-eye-off"></use></svg>
                </button>
            </div>

            <div class="form-error" id="login-error" role="alert" hidden>
                <svg class="icon" aria-hidden="true"><use href="#i-alert-circle"></use></svg>
                <span id="login-error-text"></span>
            </div>

            <button class="btn-auth" id="login-btn" type="submit">
                <span class="spinner" aria-hidden="true"></span>
                <span id="login-btn-text">登录并进入面板</span>
                <svg class="icon arrow" aria-hidden="true"><use href="#i-arrow-right"></use></svg>
            </button>
        </form>

        <p class="foot">
            <span class="foot-lock">
                <svg class="icon" aria-hidden="true"><use href="#i-shield"></use></svg>
                仅限管理员访问
            </span>
            <span class="foot-links">
                <a class="foot-tg" href="https://t.me/CMLiussss" target="_blank" rel="noopener noreferrer" aria-label="CM 技术交流群" title="CM 技术交流群">
                    <svg class="icon icon-fill" aria-hidden="true"><use href="#i-telegram"></use></svg>
                </a>
                <a class="foot-version" id="foot-version" href="https://github.com/CMToolbox/Warp.yaml" target="_blank" rel="noopener noreferrer" title="GitHub 项目地址">
                    <svg class="icon" aria-hidden="true"><use href="#i-version"></use></svg>
                    <span class="foot-version-text" id="foot-version-text">v1.0.0</span>
                </a>
            </span>
        </p>
    </main>
</div>

</body>
</html>`;
}

/* ============================================================================
 * 11. 接口实现
 * ========================================================================== */

/* ------------------ 11.1 登录失败计数（isolate 级纯内存） ------------------
 *
 * 为什么不是 KV：公开 demo 模板会被扫，登录接口的失败计数全部落 KV 意味着攻击者
 * 可以靠爆破请求刷掉每日 KV 读写额度（免费额度 10 万次/天），把整个实例拖进 500。
 * 防爆破是「尽力而为」的附加防线，真正的安全底线是足够强的 ADMIN 密码，所以这里
 * 用 isolate 级内存计数：零 KV 读写、零网络开销。
 *
 * 语义
 *   - 按 IP（CF-Connecting-IP）计数，同一 IP 累计失败达到 LOGIN_FAIL_LIMIT（5）后，
 *     在窗口内一律 429，即使密码正确也拒绝（防爆破优先于认证）。
 *   - 滑动窗口：每次失败都把 expireAt 重置为 now + LOGIN_FAIL_TTL（600s），与旧 KV
 *     实现的 expirationTtl 每次写刷新语义一致。过期条目视为不存在，读取时顺手删。
 *   - 容量上限：CF 下攻击者可伪造大量来源 IP，因此条目数上限 LOGIN_FAIL_STORE_MAX
 *     （4096）。新增条目越界时先全量清理过期条目，仍越界则按 Map 插入顺序淘汰最旧。
 *   - 单 isolate：跨 isolate 不同步、实例重启即清空，只作为尽力限流。
 * ------------------------------------------------------------------------- */

/**
 * 登录失败计数存储：ip -> { fails: number, expireAt: number }（expireAt 为绝对毫秒时间戳）。
 * 只在本 isolate 内有效，从不持久化，也从不同 KV 交换数据。
 * @type {Map<string, {fails: number, expireAt: number}>}
 */
const LOGIN_FAIL_STORE = new Map();

/**
 * 全量清理已过期条目（惰性清理的批量版，只在容量越界时调用）。
 * @param {number} [now] 当前毫秒时间戳，默认 Date.now()
 * @returns {number} 被删除的条目数
 */
function sweepLoginFailures(now = Date.now()) {
    let removed = 0;
    for (const [ip, entry] of LOGIN_FAIL_STORE) {
        if (!entry || now >= entry.expireAt) {
            LOGIN_FAIL_STORE.delete(ip);
            removed += 1;
        }
    }
    return removed;
}

/**
 * 读取某 IP 当前失败次数：过期条目视为不存在并顺手删除（惰性清理）。
 * @param {string} ip 来源 IP
 * @param {number} [now] 当前毫秒时间戳，默认 Date.now()
 * @returns {number} 当前失败次数，无有效条目时为 0
 */
function readLoginFailures(ip, now = Date.now()) {
    const entry = LOGIN_FAIL_STORE.get(ip);
    if (!entry) return 0;
    if (now >= entry.expireAt) {
        LOGIN_FAIL_STORE.delete(ip);
        return 0;
    }
    return entry.fails;
}

/**
 * 容量保护：条目数超过 LOGIN_FAIL_STORE_MAX 时，先全量清过期，再按插入顺序淘汰最旧条目。
 * @param {string} ip 当前正在写入的 IP（保护它不被刚插入就淘汰）
 */
function enforceLoginFailStoreLimit(ip) {
    if (LOGIN_FAIL_STORE.size <= LOGIN_FAIL_STORE_MAX) return;
    sweepLoginFailures();
    while (LOGIN_FAIL_STORE.size > LOGIN_FAIL_STORE_MAX) {
        const oldest = LOGIN_FAIL_STORE.keys().next().value;
        if (oldest === undefined || oldest === ip) break;   // 只剩当前条目时不再淘汰
        LOGIN_FAIL_STORE.delete(oldest);
    }
}

/**
 * 记一次登录失败：过期或缺失则插入新条目（fails = 1），否则原地递增。
 * 会在同一段同步代码里完成「取旧值 → 递增 → 写回」，因此并发请求不会丢计数。
 * 原地递增不改变 Map 的插入顺序，存活条目的淘汰顺序保持稳定。
 * @param {string} ip 来源 IP
 * @returns {number} 递增后的失败次数
 */
function recordLoginFailure(ip) {
    const now = Date.now();
    const expireAt = now + LOGIN_FAIL_TTL * 1000;
    const entry = LOGIN_FAIL_STORE.get(ip);
    if (entry && now < entry.expireAt) {
        entry.fails += 1;                 // 原地更新，插入顺序不变
        entry.expireAt = expireAt;        // 滑动窗口：每次失败都往后推 TTL
        return entry.fails;
    }
    if (entry) LOGIN_FAIL_STORE.delete(ip);   // 过期条目按「不存在」处理，重新排到队尾
    LOGIN_FAIL_STORE.set(ip, { fails: 1, expireAt });
    enforceLoginFailStoreLimit(ip);
    return 1;
}

/**
 * 清空整份登录失败计数（供测试 / 自检使用，HTTP 路由不调用）。
 * 等价于「重启 isolate」后的干净状态。
 * @returns {void}
 */
function clearLoginFailures() {
    LOGIN_FAIL_STORE.clear();
}

/**
 * POST /api/login：校验管理员密码，成功则下发会话 Cookie。
 * 防爆破计数全部走 isolate 级内存（第 11.1 节），此函数内不访问 env.KV。
 * @param {Request} request 原始请求
 * @param {object} env 环境绑定（仅用于 authKey 派生）
 * @param {string} host 请求主机名
 * @param {string} ua User-Agent
 * @returns {Promise<Response>}
 */
async function handleLogin(request, env, host, ua) {
    if (request.method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);

    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    // 防爆破：先看失败次数（同步读内存，顺带惰性清理过期条目）
    if (readLoginFailures(ip) >= LOGIN_FAIL_LIMIT) {
        return json({ ok: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
    }

    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    const password = payload && typeof payload.password === "string" ? payload.password : "";

    const expect = authKey(env, host, ua);
    const candidate = md5(password + host + ua);
    if (!password || !safeEqual(candidate, expect)) {
        // await request.json() 期间同 IP 的并发请求可能已经改过计数，这里重新取一次并判限。
        // 下面整段（取计数 → 判限 → 递增写回）没有任何 await，JS 单线程下不会被别的请求穿插。
        if (readLoginFailures(ip) >= LOGIN_FAIL_LIMIT) {
            return json({ ok: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
        }
        recordLoginFailure(ip);
        return json({ ok: false, error: "密码错误" }, 401);
    }

    LOGIN_FAIL_STORE.delete(ip);
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie(expect, COOKIE_MAX_AGE));
    return new Response(JSON.stringify({ ok: true, key: expect }), { status: 200, headers });
}

function handleLogout() {
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie("", 0));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function handleStatus(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    const masked = maskToken(token);
    return json({
        ok: true,
        initialized: !!(wg && masque),
        kv: !!(env && env.KV),
        admin: !!(env && env.ADMIN),
        rawBase: rawBase(env),
        subTokenMasked: masked,
        subUrlMasked: `${url.origin}/sub?token=${masked}`,
        wg: wgSummary(wg),
        masque: masqueSummary(masque),
    });
}

async function handleSubToken(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}` });
}

async function handleSubTokenReset(env, url, host, ua) {
    // 先取当前记录，确保新 token 与旧值不同（同一毫秒内连续重置也成立）
    // readSubTokenRecord 直读 KV（token 不在内存缓存白名单），这里的 kvPutJson 也不需要
    // 失效任何缓存：别的 isolate 下一次 /sub 直读 KV 就会拿到新 token，旧 token 立刻失效。
    const previous = await readSubTokenRecord(env);
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    const token = next.token;
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}` });
}

async function handleKeys(env) {
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    return json({ ok: true, wg: wg || null, masque: masque || null });
}

/**
 * 按请求 UA 判断是否为 Shadowrocket（小火箭）客户端。
 * 判定规则：UA 全小写后包含 "shadowrocket"（小火箭拉订阅时的 UA 含该词）。
 * 其它任何 UA（空 UA、浏览器、mihomo、curl 等）一律按 Clash/mihomo 订阅返回。
 * @param {string} ua 请求 User-Agent 原文（可为空串）
 * @returns {boolean} true 表示应返回 Shadowrocket 订阅正文
 */
function isShadowrocketUa(ua) {
    return String(ua === null || ua === undefined ? "" : ua).toLowerCase().includes("shadowrocket");
}

/**
 * 取访问者来源 IP（用于判断订阅请求是否来自 IPv6）。
 * 优先 Cloudflare 的 `CF-Connecting-IP`；本地/测试环境可回退 `X-Forwarded-For` 首项或 `X-Real-IP`。
 * @param {Request} request 访问请求
 * @returns {string} 来源 IP 文本（未知时为空串）
 */
function requestClientIp(request) {
    const headers = request && request.headers;
    if (!headers) return "";
    const cf = headers.get("CF-Connecting-IP");
    if (cf && cf.trim()) return cf.trim();
    const xff = headers.get("X-Forwarded-For");
    if (xff && xff.trim()) return xff.split(",")[0].trim();
    const real = headers.get("X-Real-IP");
    return real && real.trim() ? real.trim() : "";
}

/**
 * 是否为 IPv6 来源请求：来源 IP 是合法 IPv6 字面量即为 true；缺失 / IPv4 / 非法一律 false。
 * @param {Request} request 访问请求
 * @returns {boolean}
 */
function isIpv6Request(request) {
    return isIpv6Address(requestClientIp(request));
}

async function handleSub(env, url, ua, includeIpv6 = false) {
    if (!env || !env.KV) return subNotFound();
    // 必须先出现非空的 token 参数，才允许读取 KV，避免被爬虫爆破 KV 空间
    if (!url.searchParams.has("token")) return subNotFound();
    const token = url.searchParams.get("token") || "";
    if (!token) return subNotFound();
    // 直读 KV 取当前 token（不走内存缓存）：重置后旧链接立刻 404，不受 300s 缓存影响
    const stored = await readSubToken(env);
    if (!stored || !safeEqual(token, stored)) return subNotFound();

    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    if (!wg || !masque) return subNotFound();

    // UA 分流：小火箭返回 wg:// / masque:// 链接的 Base64 列表；其余一律 mihomo YAML
    const shadowrocket = isShadowrocketUa(ua);
    let body = "";
    try {
        if (shadowrocket) {
            // 小火箭订阅不含落地节点：不请求 VPN Gate、也不读 / 不写 vpngate:pool:v2，
            // 但同样实时拉一次 admin/ips.json 决定节点端点
            const endpoints = await resolveEndpoints(env, ua);
            body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6);
        } else {
            // YAML 订阅：并行取 VPN Gate 落地节点（库存 + 上游最新版合并）、在线端点配置与
            // 链式落地节点（直读 KV）。三者都永不抛错：落地节点为空时「🏠 落地选择」只剩
            // ["🚀 节点选择"]；resolveEndpoints 失败时回退内置 CFG.endpoints；链式节点读失败
            // 按空列表处理。订阅照常 200。
            const [vpnGateNodes, endpoints, chainNodes] = await Promise.all([
                loadVPNGatePool(env),
                resolveEndpoints(env, ua),
                readChainNodes(env),
            ]);
            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes);
        }
    } catch {
        // 凭证损坏同样不给提示，避免暴露内部状态
        return subNotFound();
    }
    if (shadowrocket) {
        return new Response(body, { status: 200, headers: TEXT_HEADERS });
    }
    return new Response(body, {
        status: 200,
        headers: {
            "content-type": "application/x-yaml; charset=utf-8",
            "content-disposition": 'attachment; filename="Warp.yaml"',
            "Profile-web-page-url": url.protocol + "//" + url.host,
            "Cache-Control": "no-store",
            "profile-update-interval": "24",
        },
    });
}

/**
 * 公开统计接口（`/stats`，别名 `/api/stats`）：免鉴权、不读 KV、不写 KV。
 *
 * 实时解析本次请求的端点配置（内置 `CFG.endpoints` + 在线 `admin/ips.json` 合并，
 * 与 `/sub` 生成订阅时用的是同一套解析），输出 JSON：
 *   `{"ok":true,"AmneziaWG":60,"MASQUE_H2":14,"MASQUE_H3":28,"total":102}`
 * 字段名即协议原名（AmneziaWG / MASQUE_H2 / MASQUE_H3）为各协议节点数，`total` 为三者之和；
 * `application/json; charset=utf-8` + `Cache-Control: no-store`。
 * HEAD 返回同样的响应头但不带正文；其它方法由路由返回 405。
 * @param {object} env Worker 环境
 * @param {string} [method] 已大写的请求方法（GET / HEAD）
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传给上游；空串则上游请求不设置 UA 头）
 * @returns {Promise<Response>} 统计响应（JSON；HEAD 无正文）
 */
async function handleStats(env, method = "GET", ua = "") {
    const endpoints = await resolveEndpoints(env, ua);
    const stats = 统计节点数(endpoints);
    if (method === "HEAD") return new Response(null, { status: 200, headers: JSON_HEADERS });
    return json(stats);
}

/* ============================================================================
 * 12. 链式代理落地节点（链式管理）
 *
 * 数据模型（KV chain:nodes:v1，JSON 数组，每次直读直写、不进内存缓存）：
 *   {id, name, protocol("socks5"|"http"|"https"), host, port(1..65535),
 *    username, password, source("custom"|"cm"), createdAt}
 *   - username/password 要么都填、要么都空（只填一个直接拒绝）；
 *   - 节点名全局唯一，且不得与保留名 / WARP 节点名 / VPN Gate 落地节点名形态冲突；
 *   - 同一 protocol + host + port + username 的代理只允许添加一次；
 *   - host 为 IPv6 时统一存**规范化形态**（见 normalizeChainHost：小写、去前导零、零段压缩），
 *     去重与验证凭据都按同一形态比较；读 KV 时 normalizeChainNode 会顺带把历史非规范写法归一；
 *   - 添加前必须通过代理可用性验证（经代理 CONNECT www.iplocate.io:443 后查询出口信息），
 *     或携带由 /api/check 签发且仍在有效期内的验证凭据（verifyToken，见 12.2）；
 *     source 只影响命名，不再决定是否跳过验证。
 * 订阅渲染：YAML 分支里渲染为 mihomo socks5 / http 节点（https => http + tls + skip-cert-verify +
 *   alpn: ["http/1.1"]，强制只协商 HTTP/1.1 以防客户端回落到 h2），
 *   均带 dialer-proxy: "🚀 节点选择"；按 KV 数组顺序（默认添加顺序，PATCH /api/chain 可重排）排在
 *   VPN Gate 节点之前进入「🏠 落地选择」分组。
 *   小火箭订阅不含链式节点。
 * ========================================================================== */

const CHAIN_PROTOCOLS = ["socks5", "http", "https"];
const CHAIN_SOURCE_CUSTOM = "custom";
const CHAIN_SOURCE_CM = "cm";
const CHAIN_DIALER_PROXY = "🚀 节点选择";
/** 节点名最大长度（防止异常超长名称把订阅撑爆）。 */
const CHAIN_NAME_MAX_LEN = 120;
/** 校验 / 连接常量（沿用 demo/check socks5.js 的取值）。 */
const CHAIN_CHECK_TIMEOUT_MS = 12000;
const CHAIN_CONNECT_TIMEOUT_MS = 9999;
const CHAIN_READ_TIMEOUT_MS = 8000;
const CHAIN_MAX_RESPONSE_BYTES = 96 * 1024;
const CHAIN_CHECK_TARGET_HOST = "www.iplocate.io";
const CHAIN_CHECK_TARGET_PORT = 443;
/** mihomo 内置策略组 / 保留名称（链式节点不得与之重名）。 */
const CHAIN_RESERVED_NAMES = new Set([
    "🚀 节点选择",
    "⚡ 自动选择",
    "🏠 落地选择",
    "DIRECT",
    "REJECT",
    "GLOBAL",
    "PASS",
]);

/** 正则元字符转义（只用于固定协议标签构造正则，天然安全）。 */
function escapeRegExpText(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** WARP 节点名形态：<协议标签>-<序号>（uniqueNodeName 冲突时还会追加 -2 / -3 ...）。 */
const CHAIN_WARP_NAME_RE = new RegExp(
    "^(?:" + [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3].map(escapeRegExpText).join("|") + ")(?:-\\d+)+$"
);

/** VPN Gate 落地节点名形态：以 -住宅-<n> / -机房-<n> 结尾。 */
const CHAIN_VPNGATE_NAME_RE = /-(?:住宅|机房)-\d+$/;

/**
 * 解析协议字段：统一小写并限定 socks5 / http / https。
 * @param {unknown} value 原始值
 * @returns {string} 合法协议，或空串表示非法
 */
function parseChainProtocol(value) {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    return CHAIN_PROTOCOLS.includes(text) ? text : "";
}

/**
 * 解析端口：只接受 1..65535 的整数（number 或纯数字字符串），其余返回 0。
 * @param {unknown} value 原始值
 * @returns {number} 合法端口，或 0 表示非法
 */
function parseChainPort(value) {
    if (typeof value === "number") {
        return Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX ? value : 0;
    }
    if (typeof value === "string") {
        const text = value.trim();
        if (!/^\d{1,5}$/.test(text)) return 0;
        const port = Number(text);
        return port >= PORT_MIN && port <= PORT_MAX ? port : 0;
    }
    return 0;
}

/**
 * 归一化代理主机：去首尾空白、去 IPv6 方括号；只允许域名 / IPv4 / IPv6 字面量，拒绝空白与符号注入。
 * IPv6 统一返回**规范化形态**（小写、去前导零、最长零段压缩为 `::`，如 `2001:0DB8:0:0:0:0:0:1` → `2001:db8::1`、
 * `0:0:0:0:0:0:0:1` → `::1`），因此同一地址的不同写法会落到同一个字符串上，去重（`chainProxyKey`）与
 * 验证凭据（`chainVerifySigningString`）都按同一形态比较，无法再用等价写法绕过。
 * 读 KV 时 `normalizeChainNode` 复用本函数，历史遗留的非规范写法会被顺带归一。
 * 域名与 IPv4 原样返回（**不**套 URL 解析，避免域名被改写）。
 * @param {unknown} value 原始值
 * @returns {string} 归一化后的主机（IPv6 为规范形态），或空串表示非法
 */
function normalizeChainHost(value) {
    if (typeof value !== "string") return "";
    let host = value.trim();
    if (!host) return "";
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1).trim();
    if (!host || host.length > 253) return "";
    if (!/^[A-Za-z0-9._:\-]+$/.test(host)) return "";
    if (host.includes(":")) {
        // IPv6 必须能被解析（非法字面量直接拒绝），并取解析器给出的规范形态
        let canonical = "";
        try {
            const parsed = new URL(`http://[${host}]/`);
            const name = parsed.hostname;
            canonical = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
        } catch {
            return "";
        }
        if (!canonical) return "";
        host = canonical;
    }
    return host;
}

/**
 * 归一化用户名 / 密码：要么都填、要么都空；用户名会 trim，密码保持原样（仅做长度保护）。
 * @param {unknown} usernameRaw 用户名原值
 * @param {unknown} passwordRaw 密码原值
 * @returns {{ok: boolean, username?: string, password?: string, error?: string}}
 */
function normalizeChainCredentials(usernameRaw, passwordRaw) {
    const username = typeof usernameRaw === "string" ? usernameRaw.trim() : "";
    const password = typeof passwordRaw === "string" ? passwordRaw : "";
    if ((username.length > 0) !== (password.length > 0)) {
        return { ok: false, error: "用户名与密码必须同时填写或同时留空" };
    }
    if (username.length > 255 || password.length > 255) {
        return { ok: false, error: "用户名或密码过长" };
    }
    return { ok: true, username, password };
}

/**
 * 校验 /api/check 请求体里的代理字段。
 * @param {unknown} payload 请求体
 * @returns {{ok: boolean, proxy?: {protocol: string, host: string, port: number, username: string, password: string}, error?: string}}
 */
function parseChainProxyFields(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { ok: false, error: "请求体必须是 JSON 对象" };
    }
    const protocol = parseChainProtocol(payload.protocol);
    if (!protocol) return { ok: false, error: "protocol 必须是 socks5 / http / https 之一" };
    const host = normalizeChainHost(payload.host);
    if (!host) return { ok: false, error: "host 不能为空，且必须是合法的 IP 或域名" };
    const port = parseChainPort(payload.port);
    if (!port) return { ok: false, error: "port 必须是 1–65535 的整数" };
    const creds = normalizeChainCredentials(payload.username, payload.password);
    if (!creds.ok) return { ok: false, error: creds.error || "用户名或密码非法" };
    return {
        ok: true,
        proxy: { protocol, host, port, username: creds.username || "", password: creds.password || "" },
    };
}

/**
 * 校验 POST /api/chain 请求体（在 parseChainProxyFields 基础上加 source 与名称规则）。
 * source 只影响命名（custom 用 name、cm 用 baseName 自动编号），不影响是否执行添加前验证；
 * 请求体里的 verifyToken 不在此校验，由 handleChainAdd 单独判定。
 * @param {unknown} payload 请求体
 * @returns {{ok: boolean, source?: string,
 *            proxy?: {protocol: string, host: string, port: number, username: string, password: string},
 *            input?: Record<string, any>, error?: string}}
 */
function parseChainAddPayload(payload) {
    const base = parseChainProxyFields(payload);
    if (!base.ok) return base;
    const source = typeof payload.source === "string" ? payload.source.trim().toLowerCase() : "";
    if (source !== CHAIN_SOURCE_CUSTOM && source !== CHAIN_SOURCE_CM) {
        return { ok: false, error: "source 必须是 custom 或 cm" };
    }
    if (source === CHAIN_SOURCE_CUSTOM) {
        const rawName = typeof payload.name === "string" ? payload.name : "";
        const name = rawName.trim();
        if (!name) return { ok: false, error: "节点名称不能为空" };
        if (name.length > CHAIN_NAME_MAX_LEN) {
            return { ok: false, error: `节点名称不能超过 ${CHAIN_NAME_MAX_LEN} 个字符` };
        }
        if (/[\u0000-\u001f\u007f]/.test(name)) {
            return { ok: false, error: "节点名称不能包含换行或控制字符" };
        }
        return { ok: true, source, proxy: base.proxy, input: { ...base.proxy, name } };
    }
    const rawBaseName = typeof payload.baseName === "string" ? payload.baseName : "";
    const baseName = rawBaseName.trim();
    if (!baseName) return { ok: false, error: "baseName 不能为空" };
    if (/[\u0000-\u001f\u007f]/.test(baseName)) {
        return { ok: false, error: "baseName 不能包含换行或控制字符" };
    }
    if (baseName.length > CHAIN_NAME_MAX_LEN) {
        return { ok: false, error: `baseName 不能超过 ${CHAIN_NAME_MAX_LEN} 个字符` };
    }
    return { ok: true, source, proxy: base.proxy, input: { ...base.proxy, baseName } };
}

/**
 * 仅按命名形态判断冲突（不看现有节点列表）：保留名 / WARP 节点名 / VPN Gate 节点名。
 * @param {string} name 节点名（已 trim）
 * @returns {string} 冲突原因；无冲突返回空串
 */
function chainNameShapeConflict(name) {
    const text = typeof name === "string" ? name.trim() : "";
    if (!text) return "节点名称不能为空";
    if (CHAIN_RESERVED_NAMES.has(text)) return `节点名称与 mihomo 保留名「${text}」冲突`;
    if (text === PROTOCOL_AWG || text === PROTOCOL_H2 || text === PROTOCOL_H3 || CHAIN_WARP_NAME_RE.test(text)) {
        return "节点名称与 WARP 节点命名规则冲突（不得为 <协议>-<序号> 形态）";
    }
    if (CHAIN_VPNGATE_NAME_RE.test(text)) {
        return "节点名称与 VPN Gate 落地节点命名规则冲突（不得以 -住宅-序号 / -机房-序号 结尾）";
    }
    return "";
}

/**
 * 判断一个节点名能否添加到当前链式节点列表：形态冲突或与现有节点重名都拒绝。
 * @param {string} name 待检查名称
 * @param {object[]} nodes 现有链式节点列表
 * @returns {string} 冲突原因；可用返回空串
 */
function chainNameConflictReason(name, nodes) {
    const text = typeof name === "string" ? name.trim() : "";
    const shape = chainNameShapeConflict(text);
    if (shape) return shape;
    const list = Array.isArray(nodes) ? nodes : [];
    for (const node of list) {
        if (node && typeof node.name === "string" && node.name === text) {
            return `节点名称「${text}」已存在`;
        }
    }
    return "";
}

/**
 * 为 CM 代理池的自动命名计算下一个可用序号名：<baseName>-<n>。
 * 规则：扫描所有现有链式节点里形如 `<baseName>-<正整数>` 的名字取最大序号 +1；
 * 没有同前缀节点从 -1 开始；空洞不复用（有 -1、-3 时新增 -4）；
 * 同名无后缀不占序号，但最终名字不得与任何已有节点名 / 保留命名冲突（冲突则继续递增）。
 * 用字符串前缀比较而非动态拼接未转义正则，baseName 含 emoji / 中文 / 连字符都安全。
 * @param {object[]} nodes 现有链式节点列表
 * @param {string} baseName 基础名（如 "🇺🇸 美国-HTTP"）
 * @returns {string} 可用节点名；无法分配时返回空串
 */
function nextChainNodeName(nodes, baseName) {
    const base = typeof baseName === "string" ? baseName.trim() : "";
    if (!base) return "";
    const list = Array.isArray(nodes) ? nodes : [];
    const prefix = `${base}-`;
    let max = 0;
    for (const node of list) {
        const name = node && typeof node.name === "string" ? node.name : "";
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        if (!/^[1-9]\d*$/.test(rest)) continue;
        const num = Number(rest);
        if (Number.isFinite(num) && num > max) max = num;
    }
    let seq = max + 1;
    for (let attempt = 0; attempt < 1000; attempt += 1, seq += 1) {
        const candidate = `${base}-${seq}`;
        if (candidate.length > CHAIN_NAME_MAX_LEN) return "";
        if (!chainNameConflictReason(candidate, list)) return candidate;
    }
    return "";
}

/**
 * 链式代理去重键：protocol + host(小写) + port + username。
 * @param {{protocol?: string, host?: string, port?: number, username?: string}} proxy 代理字段
 * @returns {string} 去重键
 */
function chainProxyKey(proxy) {
    const protocol = String(proxy && proxy.protocol ? proxy.protocol : "").trim().toLowerCase();
    const host = String(proxy && proxy.host ? proxy.host : "").trim().toLowerCase();
    const port = Number(proxy && proxy.port ? proxy.port : 0);
    const username = String(proxy && proxy.username ? proxy.username : "");
    return `${protocol}|${host}|${port}|${username}`;
}

/**
 * 在现有链式节点里查找同 protocol + host + port + username 的节点。
 * @param {object[]} nodes 现有链式节点列表
 * @param {{protocol: string, host: string, port: number, username: string}} proxy 待查代理
 * @returns {object|null} 命中的节点，或 null
 */
function findDuplicateChainNode(nodes, proxy) {
    const list = Array.isArray(nodes) ? nodes : [];
    const key = chainProxyKey(proxy);
    for (const node of list) {
        if (chainProxyKey(node) === key) return node;
    }
    return null;
}

/**
 * 把 KV / 请求里的原始对象归一化成链式节点；非法字段返回 null（读 KV 时用于丢弃脏数据）。
 * @param {unknown} raw 原始对象
 * @returns {{id: string, name: string, protocol: string, host: string, port: number,
 *            username: string, password: string, source: string, createdAt: number}|null}
 */
function normalizeChainNode(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = /** @type {Record<string, any>} */ (raw);
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const protocol = parseChainProtocol(rec.protocol);
    const host = normalizeChainHost(rec.host);
    const port = parseChainPort(rec.port);
    if (!id || !name || !protocol || !host || !port) return null;
    if (name.length > CHAIN_NAME_MAX_LEN) return null;
    const creds = normalizeChainCredentials(rec.username, rec.password);
    if (!creds.ok) return null;
    const source = rec.source === CHAIN_SOURCE_CM ? CHAIN_SOURCE_CM : CHAIN_SOURCE_CUSTOM;
    const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
        ? rec.createdAt
        : 0;
    return {
        id,
        name,
        protocol,
        host,
        port,
        username: creds.username || "",
        password: creds.password || "",
        source,
        createdAt,
    };
}

/** 生成链式节点 id（crypto.randomUUID 优先，运行环境不支持时回退随机 hex）。 */
function newChainNodeId() {
    try {
        if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {
        /* 回退随机 hex */
    }
    const bytes = randomBytes(16);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
    return `chain-${hex}`;
}

/**
 * 直读链式节点列表（KV chain:nodes:v1，不走内存缓存）。
 * KV 缺失 / JSON 损坏 / 读失败 / 非数组一律返回 []；数组内非法节点逐条丢弃。
 * @param {object} env Worker 环境
 * @returns {Promise<object[]>} 链式节点数组（KV 数组顺序，默认添加顺序，可由 PATCH /api/chain 重排）
 */
async function readChainNodes(env) {
    if (!env || !env.KV) return [];
    let raw = null;
    try {
        raw = await env.KV.get(KV_CHAIN);
    } catch {
        return [];
    }
    if (!raw) return [];
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
        const node = normalizeChainNode(item);
        if (node) out.push(node);
    }
    return out;
}

/**
 * 写路径专用：读取链式节点列表并严格区分「KV 读失败 / 数据损坏」与「空列表」。
 * 只读路径（GET /api/chain、/sub 渲染）继续用容错的 readChainNodes；写路径（添加 / 删除 / 重排）
 * 绝不能把读失败或损坏的 KV 当成空数组回写，否则会覆盖 / 清空存量节点。
 * 规则：键不存在 → {ok:true, nodes:[]}；KV.get 抛错 → {ok:false}；JSON 非法 / 非数组 → {ok:false}；
 * 数组内存在无法通过 normalizeChainNode 的条目 → {ok:false}（拒绝写入：若像只读路径那样静默过滤，
 * 后续整表回写会把损坏条目永久删掉，与「数据损坏时拒绝写入」的约定相悖）。
 * @param {object} env Worker 环境
 * @returns {Promise<{ok: boolean, nodes?: object[], error?: string}>}
 */
async function loadChainNodesForWrite(env) {
    if (!env || !env.KV) return { ok: false, error: "未绑定 KV 命名空间" };
    let raw = null;
    try {
        raw = await env.KV.get(KV_CHAIN);
    } catch {
        return { ok: false, error: "读取链式节点失败，请稍后重试" };
    }
    if (raw === null || raw === undefined) return { ok: true, nodes: [] };
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "链式节点数据已损坏（JSON 无法解析），已拒绝写入以免覆盖存量" };
    }
    if (!Array.isArray(parsed)) {
        return { ok: false, error: "链式节点数据格式非法（不是数组），已拒绝写入以免覆盖存量" };
    }
    const nodes = [];
    for (let i = 0; i < parsed.length; i += 1) {
        const node = normalizeChainNode(parsed[i]);
        if (!node) {
            return {
                ok: false,
                error: `链式节点数据存在损坏条目（第 ${i + 1} 条），已拒绝写入以免丢失存量；请先在 KV 中修复 ${KV_CHAIN}`,
            };
        }
        nodes.push(node);
    }
    return { ok: true, nodes };
}

/**
 * 直写链式节点列表到 KV（不进内存缓存，写后立即生效）。
 * @param {object} env Worker 环境
 * @param {object[]} nodes 链式节点数组
 * @returns {Promise<boolean>} 是否写入成功
 */
async function writeChainNodes(env, nodes) {
    try {
        await env.KV.put(KV_CHAIN, JSON.stringify(Array.isArray(nodes) ? nodes : []));
        return true;
    } catch {
        return false;
    }
}

/**
 * isolate 级写互斥：把「读列表 → 计算名称 / 查重 → 写 KV」串成 Promise 链，
 * 避免同一 isolate 内并发添加时出现重名或后写覆盖先写。不同 isolate 之间的并发
 * 仍由 KV 最终一致语义兜底（单管理员低频操作，可接受）。
 *
 * 注意：链式写路径是「直读整表 → 修改 → 整表写回」，队列只保证**同一 isolate 内**串行；
 * 不同 isolate 的并发写存在极低概率互相覆盖（后写覆盖先写）。单管理员低频操作下可接受，
 * 若需要强一致需改用 Durable Object 或按节点分键存储。
 * @template T
 * @param {() => Promise<T>} fn 临界区逻辑
 * @returns {Promise<T>}
 */
let chainWriteQueue = Promise.resolve();
function withChainLock(fn) {
    const run = chainWriteQueue.then(fn, fn);
    chainWriteQueue = run.then(() => undefined, () => undefined);
    return run;
}

/* ---------------------------------------------------------------------------
 * 12.0 验证凭据（verifyToken）
 *
 * 目的：让「面板里刚刚验证通过」的条目在添加时免于重复发一次 12 秒的代理验证，
 *       但**不能**让客户端凭一个字段就跳过验证（source 完全由客户端控制）。
 * 做法：/api/check 验证成功时用 ADMIN 派生密钥签发一个短期凭据，绑定
 *       协议 | 地址 | 端口 | 用户名 | 密码 与过期时间；POST /api/chain 携带该凭据且
 *       校验通过（未过期、未超长、签名匹配）才免验证，否则一律由后端重新验证。
 * ------------------------------------------------------------------------- */

/** 验证凭据有效期（15 分钟）。 */
const CHAIN_VERIFY_TOKEN_TTL_MS = 15 * 60 * 1000;
/** 签名域标签（与其它用途的 HMAC 隔离）。 */
const CHAIN_VERIFY_SIGN_DOMAIN = "chain-verify-v1";

/**
 * 由 ADMIN 派生验证凭据的 HMAC-SHA256 密钥。
 * @param {object} env Worker 环境（需含 ADMIN）
 * @returns {Promise<CryptoKey|null>} 密钥；env / ADMIN 缺失或派生失败时返回 null
 */
async function chainVerifyKey(env) {
    if (!env || env.ADMIN === undefined || env.ADMIN === null || String(env.ADMIN) === "") return null;
    try {
        return await crypto.subtle.importKey(
            "raw",
            te.encode("chain-verify|" + String(env.ADMIN)),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
        );
    } catch {
        return null;
    }
}

/**
 * 验证凭据的签名原文：域标签与各字段组成 JSON 数组后序列化。
 * 用 JSON 数组而非 `|` 拼接：用户名 / 密码允许包含任意字符（含 `|`），拼接会产生歧义——
 * 例如 username="a|b", password="c" 与 username="a", password="b|c" 会拼出同一串；
 * JSON.stringify 对字符串做转义并保留字段边界，不存在分隔符碰撞。
 * proxy 必须已由 parseChainProxyFields 归一化（host 已是规范形态），否则同一代理的
 * 不同写法会得到不同签名。
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 代理字段
 * @param {number} exp 过期时间戳（毫秒）
 * @returns {string} 签名原文
 */
function chainVerifySigningString(proxy, exp) {
    return JSON.stringify([
        CHAIN_VERIFY_SIGN_DOMAIN,
        proxy.protocol,
        proxy.host,
        proxy.port,
        proxy.username,
        proxy.password,
        exp,
    ]);
}

/**
 * 为一个已通过验证的代理签发验证凭据（形如 `<exp>.<base64 签名>`）。
 * 任何异常 / 无密钥时返回空串——宁可没有凭据，让添加时回退为重新验证。
 * @param {object} env Worker 环境
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化的代理字段
 * @returns {Promise<string>} 凭据文本，或空串表示签发失败
 */
async function issueChainVerifyToken(env, proxy) {
    try {
        const key = await chainVerifyKey(env);
        if (!key) return "";
        const exp = Date.now() + CHAIN_VERIFY_TOKEN_TTL_MS;
        const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(chainVerifySigningString(proxy, exp))));
        return `${exp}.${b64(sig)}`;
    } catch {
        return "";
    }
}

/**
 * 校验验证凭据：格式、有效期（未过期且不得超出 TTL + 60s 容差，防止伪造超长有效期）
 * 与签名（常数时间比较）。本函数绝不抛错，任何不满足都返回 false。
 * @param {object} env Worker 环境
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化的代理字段
 * @param {string} token 凭据文本
 * @returns {Promise<boolean>} 是否有效
 */
async function verifyChainVerifyToken(env, proxy, token) {
    try {
        if (typeof token !== "string") return false;
        const text = token.trim();
        if (!text) return false;
        const parts = text.split(".");
        if (parts.length !== 2) return false;
        const expRaw = parts[0];
        const sigRaw = parts[1];
        if (!/^\d{1,16}$/.test(expRaw) || !sigRaw) return false;
        const exp = Number(expRaw);
        if (!Number.isFinite(exp) || !Number.isInteger(exp) || String(exp) !== expRaw) return false;
        const now = Date.now();
        if (exp <= now) return false;
        if (exp > now + CHAIN_VERIFY_TOKEN_TTL_MS + 60000) return false;
        const key = await chainVerifyKey(env);
        if (!key) return false;
        const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(chainVerifySigningString(proxy, exp))));
        let provided = null;
        try {
            provided = ub64(sigRaw);
        } catch {
            return false;
        }
        return constantTimeEqual(provided, expected);
    } catch {
        return false;
    }
}

/**
 * 把一个链式落地节点渲染成 mihomo YAML 列表项（首字符 "\n"，整体缩进 2 空格）。
 * 字段：name / type / server / port / [tls / skip-cert-verify / alpn] / [username / password] / dialer-proxy。
 * https 代理写成 http + tls: true + skip-cert-verify: true + alpn: ["http/1.1"]；
 *   alpn 强制限制为 http/1.1：落地代理是 HTTP/1.1 代理，客户端若协商到 h2 (HTTP/2) 会连不上；
 *   仅 https 分支输出 alpn，socks5 / http 节点不受影响。不写 udp 字段。
 * @param {object} node 链式节点（需含 name / protocol / host / port）
 * @returns {string} YAML 列表项文本
 */
function renderChainProxy(node) {
    const name = JSON.stringify(String(node.name));
    const protocol = node.protocol;
    const type = protocol === "socks5" ? "socks5" : "http";
    const lines = [
        `  - name: ${name}`,
        `    type: ${type}`,
        `    server: ${yamlEndpointHost(node.host)}`,
        `    port: ${node.port}`,
    ];
    if (protocol === "https") {
        lines.push("    tls: true");
        lines.push("    skip-cert-verify: true");
        // 强制 ALPN 只协商 http/1.1：落地代理本身是 HTTP/1.1 代理，回落到 h2 会连不上。
        lines.push('    alpn: ["http/1.1"]');
    }
    if (node.username && node.password) {
        lines.push(`    username: ${JSON.stringify(String(node.username))}`);
        lines.push(`    password: ${JSON.stringify(String(node.password))}`);
    }
    lines.push(`    dialer-proxy: ${JSON.stringify(CHAIN_DIALER_PROXY)}`);
    return `\n${lines.join("\n")}`;
}

/* ---------------------------------------------------------------------------
 * 12.1 代理可用性验证（移植自 demo/check socks5.js，只保留 socks5 / http / https）
 * 流程：经代理 CONNECT www.iplocate.io:443 → TlsClient 握手 → GET /api/lookup → 解析出口信息。
 * 说明：
 *   - TlsClient 的 acceptCertificate 只检查证书非空、记录 sawCert，不校验证书链
 *     （链式代理均为管理员自有 / 可信来源，此处不校验证书链为有意取舍：最坏只影响可用性判定与出口信息展示，不传输敏感数据）；
 *   - https 代理连接时显式传 insecure: true（跳过证书校验），避免自签 / 过期证书导致不可用；
 *   - 错误文案只保留可读原因，不回传用户名 / 密码等凭据。
 * ------------------------------------------------------------------------- */

/** 文本编解码器（TLS 与代理连接共用）。 */
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 把各种二进制形态统一成 Uint8Array。 */
function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (!data) return new Uint8Array(0);
    return new Uint8Array(data);
}

/** 取二进制数据的字节长度（空值返回 0）。 */
function dataLength(data) {
    if (!data) return 0;
    if (typeof data.byteLength === "number") return data.byteLength;
    if (typeof data.length === "number") return data.length;
    return 0;
}

/** 去掉 IPv6 方括号。 */
function stripIPv6Brackets(hostname) {
    const host = String(hostname === null || hostname === undefined ? "" : hostname).trim();
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** 是否为点分十进制 IPv4。 */
function isIPv4Host(value) {
    const parts = String(value || "").split(".");
    return parts.length === 4 && parts.every((part) => {
        if (!/^\d{1,3}$/.test(part)) return false;
        const num = Number(part);
        return num >= 0 && num <= 255;
    });
}

/** 是否为 IP 字面量（IPv4 或可被 URL 解析的 IPv6）。 */
function isIPHostname(hostname) {
    const host = stripIPv6Brackets(hostname);
    if (isIPv4Host(host)) return true;
    if (!host.includes(":")) return false;
    try {
        new URL(`http://[${host}]/`);
        return true;
    } catch {
        return false;
    }
}

/**
 * 给 Promise 加超时（超时抛带 message 的 Error，原 Promise 仍在后台但结果被丢弃）。
 * @template T
 * @param {Promise<T>} promise 原 Promise
 * @param {number} timeoutMs 超时毫秒
 * @param {string} message 超时错误文案
 * @returns {Promise<T>}
 */
async function withChainTimeout(promise, timeoutMs, message) {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/** 在缓冲区里找 HTTP 头结束位置（\r\n\r\n 之后的下标）；找不到返回 -1。 */
function indexOfHeaderEnd(buffer) {
    for (let i = 0; i < buffer.byteLength - 3; i += 1) {
        if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a && buffer[i + 2] === 0x0d && buffer[i + 3] === 0x0a) {
            return i + 4;
        }
    }
    return -1;
}

/** 文本的 UTF-8 Base64（避免 btoa 对非 Latin-1 字符抛错）。 */
function base64OfText(text) {
    const bytes = textEncoder.encode(String(text));
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

/** 生成代理 Basic 认证头（无认证返回空串）。 */
function chainBasicAuthHeader(proxy) {
    if (!proxy.username || !proxy.password) return "";
    return `Proxy-Authorization: Basic ${base64OfText(`${proxy.username}:${proxy.password}`)}\r\n`;
}

/**
 * 建立到目标主机的 SOCKS5 隧道（RFC 1928，支持无认证与用户名 / 密码认证）。
 * TCP 是字节流：所有握手应答都按「长度精确读取」（带内部缓冲）重组，允许代理把应答拆成任意分片；
 * 若 CONNECT 应答之后缓冲里还有多余字节（代理提前发来的隧道数据），返回带前置缓冲的 readable，
 * 保证这些字节不会丢失（与 chainHttpConnect 的处理方式一致）。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机（域名）
 * @param {number} targetPort 目标端口
 * @returns {Promise<any>} 隧道 socket（readable / writable / close）
 */
async function chainSocks5Connect(proxy, targetHost, targetPort) {
    const socket = connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port });
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    // 已读入但尚未消费的字节缓冲（分片重组 + CONNECT 应答后的残留隧道数据）
    let buffered = new Uint8Array(0);
    /**
     * 精确读取 count 个字节（不足时持续读；支持一次 read 返回多个/半个字段）。
     * @param {number} count 需要的字节数
     * @param {string} timeoutMessage 超时错误文案
     * @param {string} closedMessage 连接提前关闭时的错误文案
     * @returns {Promise<Uint8Array>}
     */
    const readExact = async (count, timeoutMessage, closedMessage) => {
        while (buffered.byteLength < count) {
            const { done, value } = await withChainTimeout(reader.read(), CHAIN_CONNECT_TIMEOUT_MS, timeoutMessage);
            if (done || !value) throw new Error(closedMessage || timeoutMessage);
            buffered = concatBytes(buffered, value);
        }
        const out = buffered.slice(0, count);
        buffered = buffered.slice(count);
        return out;
    };
    try {
        await withChainTimeout(socket.opened, CHAIN_CONNECT_TIMEOUT_MS, "SOCKS5 proxy connection timed out");
        const hasAuth = Boolean(proxy.username) && Boolean(proxy.password);
        const authMethods = hasAuth
            ? new Uint8Array([0x05, 0x02, 0x00, 0x02])
            : new Uint8Array([0x05, 0x01, 0x00]);
        await writer.write(authMethods);

        const methodReply = await readExact(
            2,
            "SOCKS5 authentication negotiation timed out",
            "SOCKS5 method selection failed",
        );
        if (methodReply[0] !== 0x05) throw new Error("SOCKS5 method selection failed");
        const selectedMethod = methodReply[1];

        if (selectedMethod === 0x02) {
            if (!hasAuth) throw new Error("SOCKS5 requires authentication");
            const userBytes = textEncoder.encode(proxy.username);
            const passBytes = textEncoder.encode(proxy.password);
            if (userBytes.byteLength > 255 || passBytes.byteLength > 255) {
                throw new Error("SOCKS5 username/password is too long");
            }
            await writer.write(new Uint8Array([0x01, userBytes.length, ...userBytes, passBytes.length, ...passBytes]));
            const authReply = await readExact(
                2,
                "SOCKS5 username/password authentication timed out",
                "SOCKS5 authentication failed",
            );
            if (authReply[1] !== 0x00) throw new Error("SOCKS5 authentication failed");
        } else if (selectedMethod !== 0x00) {
            throw new Error(`SOCKS5 unsupported auth method: ${selectedMethod}`);
        }

        const hostBytes = textEncoder.encode(targetHost);
        if (hostBytes.byteLength > 255) throw new Error("Target hostname is too long for SOCKS5");
        const connectPacket = new Uint8Array([
            0x05, 0x01, 0x00, 0x03, hostBytes.length, ...hostBytes, targetPort >> 8, targetPort & 0xff,
        ]);
        await writer.write(connectPacket);

        // CONNECT 应答：VER REP RSV ATYP + BND.ADDR + BND.PORT，按 ATYP 决定后续长度
        const connectHead = await readExact(
            4,
            "SOCKS5 CONNECT timed out",
            "SOCKS5 connection failed: closed",
        );
        if (connectHead[0] !== 0x05) throw new Error("SOCKS5 connection failed: invalid reply version");
        if (connectHead[1] !== 0x00) throw new Error(`SOCKS5 connection failed: ${connectHead[1]}`);
        const addressType = connectHead[3];
        let remainder = 0;
        if (addressType === 0x01) {
            remainder = 4 + 2;                     // IPv4 + PORT
        } else if (addressType === 0x04) {
            remainder = 16 + 2;                    // IPv6 + PORT
        } else if (addressType === 0x03) {
            const lengthByte = await readExact(
                1,
                "SOCKS5 CONNECT timed out",
                "SOCKS5 connection failed: closed",
            );
            remainder = lengthByte[0] + 2;         // DOMAIN + PORT
        } else {
            throw new Error(`SOCKS5 connection failed: unsupported address type ${addressType}`);
        }
        if (remainder > 0) {
            await readExact(remainder, "SOCKS5 CONNECT timed out", "SOCKS5 connection failed: closed");
        }

        writer.releaseLock();
        reader.releaseLock();
        if (buffered.byteLength > 0) {
            // CONNECT 应答后已提前收到的隧道数据：通过包装的 readable 先输出，再透传 socket 可读流
            const leftover = buffered;
            const readable = new ReadableStream({
                async start(controller) {
                    try {
                        controller.enqueue(leftover);
                        const tailReader = socket.readable.getReader();
                        try {
                            while (true) {
                                const { done, value } = await tailReader.read();
                                if (done) break;
                                if (value && value.byteLength) controller.enqueue(value);
                            }
                            controller.close();
                        } finally {
                            try { tailReader.releaseLock(); } catch { /* 忽略 */ }
                        }
                    } catch (error) {
                        try { controller.error(error); } catch { /* 忽略 */ }
                    }
                },
                cancel() {
                    try { socket.close(); } catch { /* 忽略 */ }
                },
            });
            return {
                readable,
                writable: socket.writable,
                close: () => socket.close(),
            };
        }
        return socket;
    } catch (error) {
        try { writer.releaseLock(); } catch { /* 忽略 */ }
        try { reader.releaseLock(); } catch { /* 忽略 */ }
        try { socket.close(); } catch { /* 忽略 */ }
        throw error;
    }
}

/**
 * 通过 HTTP / HTTPS 代理建立到目标主机的 CONNECT 隧道。
 * secureProxy 为 true 时用 cloudflare:sockets 的 secureTransport 直连 TLS 代理（仅 httpConnect 旧路径用）。
 * 注意：当前检查流程里 https 代理走 chainHttpsConnect（TlsClient + skip cert verify），本函数只处理 http。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机
 * @param {number} targetPort 目标端口
 * @param {boolean} [secureProxy] 是否以 TLS 连接代理
 * @returns {Promise<any>} 隧道（readable / writable / close）
 */
async function chainHttpConnect(proxy, targetHost, targetPort, secureProxy = false) {
    const label = secureProxy ? "HTTPS" : "HTTP";
    const socket = secureProxy
        ? connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port }, { secureTransport: "on", allowHalfOpen: false })
        : connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port });
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    try {
        await withChainTimeout(socket.opened, CHAIN_CONNECT_TIMEOUT_MS, `${label} proxy connection timed out`);
        const auth = chainBasicAuthHeader(proxy);
        const request = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}User-Agent: Mozilla/5.0\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n`;
        await writer.write(textEncoder.encode(request));
        writer.releaseLock();

        let responseBuffer = new Uint8Array(0);
        let headerEndIndex = -1;
        while (headerEndIndex === -1 && responseBuffer.byteLength < 8192) {
            const { done, value } = await withChainTimeout(
                reader.read(),
                CHAIN_CONNECT_TIMEOUT_MS,
                `${label} proxy CONNECT response timed out`,
            );
            if (done || !value) throw new Error(`${label} proxy closed before returning CONNECT response`);
            responseBuffer = concatBytes(responseBuffer, value);
            headerEndIndex = indexOfHeaderEnd(responseBuffer);
        }

        if (headerEndIndex === -1) throw new Error("Proxy CONNECT response headers are too large or invalid");
        const statusLine = textDecoder.decode(responseBuffer.slice(0, headerEndIndex)).split("\r\n")[0] || "";
        const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
        const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
        if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
            throw new Error(`CONNECT failed: ${statusLine || statusCode}`);
        }

        reader.releaseLock();
        // 某些 HTTP 代理会先回 200 再异步连接上游（就绪前可能丢弃紧随其后的客户端首包）。
        // 这里让出极短窗口，避免立即发送的 TLS ClientHello 被这类代理吞掉；对正常代理无副作用。
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (responseBuffer.byteLength > headerEndIndex) {
            const bufferedData = responseBuffer.slice(headerEndIndex);
            const readable = new ReadableStream({
                async start(controller) {
                    try {
                        controller.enqueue(bufferedData);
                        const bufferedReader = socket.readable.getReader();
                        try {
                            while (true) {
                                const { done, value } = await bufferedReader.read();
                                if (done) break;
                                if (value && value.byteLength) controller.enqueue(value);
                            }
                            controller.close();
                        } finally {
                            try { bufferedReader.releaseLock(); } catch { /* 忽略 */ }
                        }
                    } catch (error) {
                        controller.error(error);
                    }
                },
                cancel() {
                    try { socket.close(); } catch { /* 忽略 */ }
                },
            });
            return {
                readable,
                writable: socket.writable,
                close: () => socket.close(),
            };
        }
        return socket;
    } catch (error) {
        try { writer.releaseLock(); } catch { /* 忽略 */ }
        try { reader.releaseLock(); } catch { /* 忽略 */ }
        try { socket.close(); } catch { /* 忽略 */ }
        throw error;
    }
}

/**
 * 通过 HTTPS 代理（TLS 隧道里的 HTTP CONNECT）建立到目标主机的隧道。
 * 代理侧 TLS 用 TlsClient（insecure: true，显式跳过证书校验；先 AES-GCM 优先，失败回退 ChaCha20）。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机
 * @param {number} targetPort 目标端口
 * @returns {Promise<any>} 隧道（readable / writable / close）
 */
async function chainHttpsConnect(proxy, targetHost, targetPort) {
    let tlsSocket = null;
    const proxyHost = stripIPv6Brackets(proxy.host);
    const tlsServerName = isIPHostname(proxy.host) ? "" : proxyHost;
    const openProxyTls = async (allowChacha) => {
        const proxySocket = connect({ hostname: proxyHost, port: proxy.port });
        try {
            await withChainTimeout(proxySocket.opened, CHAIN_CONNECT_TIMEOUT_MS, "HTTPS proxy TCP connection timed out");
            const socket = new TlsClient(proxySocket, {
                serverName: tlsServerName,
                timeout: CHAIN_READ_TIMEOUT_MS,
                allowChacha,
                insecure: true,
            });
            await withChainTimeout(socket.handshake(), CHAIN_CHECK_TIMEOUT_MS, "HTTPS proxy TLS handshake timed out");
            return socket;
        } catch (error) {
            try { proxySocket.close(); } catch { /* 忽略 */ }
            throw error;
        }
    };

    try {
        try {
            tlsSocket = await openProxyTls(false);
        } catch (error) {
            const message = error && error.message ? error.message : String(error);
            if (!/cipher|handshake|TLS Alert|ServerHello|Finished|Unsupported|Missing TLS/i.test(message)) throw error;
            tlsSocket = await openProxyTls(true);
        }

        const auth = chainBasicAuthHeader(proxy);
        const request = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}User-Agent: Mozilla/5.0\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n`;
        await tlsSocket.write(textEncoder.encode(request));

        let responseBuffer = new Uint8Array(0);
        let headerEndIndex = -1;
        while (headerEndIndex === -1 && responseBuffer.byteLength < 8192) {
            const value = await withChainTimeout(tlsSocket.read(), CHAIN_CONNECT_TIMEOUT_MS, "HTTPS proxy CONNECT response timed out");
            if (!value) throw new Error("HTTPS proxy closed before returning CONNECT response");
            responseBuffer = concatBytes(responseBuffer, value);
            headerEndIndex = indexOfHeaderEnd(responseBuffer);
        }

        if (headerEndIndex === -1) throw new Error("Proxy CONNECT response headers are too large or invalid");
        const statusLine = textDecoder.decode(responseBuffer.slice(0, headerEndIndex)).split("\r\n")[0] || "";
        const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
        const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
        if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
            throw new Error(`CONNECT failed: ${statusLine || statusCode}`);
        }

        const bufferedData = responseBuffer.byteLength > headerEndIndex
            ? responseBuffer.slice(headerEndIndex)
            : new Uint8Array(0);
        const close = () => {
            try { tlsSocket.close(); } catch { /* 忽略 */ }
        };
        const readable = new ReadableStream({
            async start(controller) {
                try {
                    if (dataLength(bufferedData) > 0) controller.enqueue(toUint8Array(bufferedData));
                    while (true) {
                        const data = await tlsSocket.read();
                        if (!data) break;
                        if (data.byteLength > 0) controller.enqueue(data);
                    }
                    controller.close();
                } catch (error) {
                    try { controller.error(error); } catch { /* 忽略 */ }
                }
            },
            cancel() {
                close();
            },
        });
        const writable = new WritableStream({
            async write(chunk) {
                await tlsSocket.write(toUint8Array(chunk));
            },
            close() {
                close();
            },
            abort() {
                close();
            },
        });
        return { readable, writable, close };
    } catch (error) {
        try { tlsSocket?.close?.(); } catch { /* 忽略 */ }
        throw error;
    }
}

/** 从 iplocate.io 返回的 JSON 里取第一个非空文本。 */
function chainFirstText() {
    for (let i = 0; i < arguments.length; i += 1) {
        const value = arguments[i];
        if (value === undefined || value === null) continue;
        if (typeof value === "object") continue;
        const text = String(value).trim();
        if (text) return text;
    }
    return "";
}

/**
 * 从 iplocate.io /api/lookup 的响应 JSON 提取出口信息（兼容扁平与 location 嵌套两种字段形态）。
 * @param {object|null} exit 解析后的 JSON
 * @returns {{ip: string|null, country: string|null, countryCode: string|null, city: string|null}}
 */
function chainExitSummary(exit) {
    const obj = exit && typeof exit === "object" ? exit : {};
    const location = obj.location && typeof obj.location === "object" ? obj.location : {};
    const ip = chainFirstText(obj.ip);
    const country = chainFirstText(obj.country, obj.countryName, obj.country_name, location.country);
    let countryCode = chainFirstText(obj.country_code, obj.countryCode, location.country_code, location.countryCode);
    if (countryCode && /^[a-z]{2}$/i.test(countryCode)) countryCode = countryCode.toUpperCase();
    const city = chainFirstText(obj.city, location.city);
    return {
        ip: ip || null,
        country: country || null,
        countryCode: countryCode || null,
        city: city || null,
    };
}

/** 把验证异常整理成可读、脱敏（不含凭据）、限长的错误文案。 */
function chainCheckErrorText(error) {
    let text = "";
    if (error && typeof error.message === "string") text = error.message;
    else if (error !== undefined && error !== null) text = String(error);
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (!text) text = "Proxy check failed";
    return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

/**
 * 验证一个链式代理：经代理 CONNECT www.iplocate.io:443，TLS 握手后 GET /api/lookup 取出口信息。
 * 永不抛错：成功 / 失败都返回统一结构（失败时 ip/country/countryCode/city 为 null）。
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @returns {Promise<{success: boolean, ip: string|null, country: string|null,
 *                    countryCode: string|null, city: string|null, responseTime: number, error: string|null}>}
 */
async function checkChainProxy(proxy) {
    const startedAt = Date.now();
    let tunnel = null;
    try {
        let tunnelPromise;
        if (proxy.protocol === "socks5") tunnelPromise = chainSocks5Connect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT);
        else if (proxy.protocol === "http") tunnelPromise = chainHttpConnect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT, false);
        else tunnelPromise = chainHttpsConnect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT);

        tunnel = await withChainTimeout(tunnelPromise, CHAIN_CHECK_TIMEOUT_MS, "Proxy connection timed out");
        const tlsSocket = new TlsClient(tunnel, {
            serverName: CHAIN_CHECK_TARGET_HOST,
            timeout: CHAIN_READ_TIMEOUT_MS,
            allowChacha: true,
        });
        let summary = null;
        try {
            await withChainTimeout(tlsSocket.handshake(), CHAIN_CHECK_TIMEOUT_MS, "Target TLS handshake timed out");
            await tlsSocket.write(textEncoder.encode([
                "GET /api/lookup HTTP/1.1",
                `Host: ${CHAIN_CHECK_TARGET_HOST}`,
                "User-Agent: Mozilla/5.0 WarpYaml-ChainCheck/1.0",
                "Accept: application/json",
                "Connection: close",
                "",
                "",
            ].join("\r\n")));

            let responseBuffer = new Uint8Array(0);
            while (responseBuffer.byteLength < CHAIN_MAX_RESPONSE_BYTES) {
                const value = await withChainTimeout(tlsSocket.read(), CHAIN_READ_TIMEOUT_MS, "Reading target response timed out");
                if (!value) break;
                if (!value.byteLength) continue;
                responseBuffer = concatBytes(responseBuffer, value);

                const currentHeaderEndIndex = indexOfHeaderEnd(responseBuffer);
                if (currentHeaderEndIndex === -1) continue;
                const currentHeaderText = textDecoder.decode(responseBuffer.slice(0, currentHeaderEndIndex));
                const currentLengthMatch = currentHeaderText.match(/\r\ncontent-length:\s*(\d+)/i);
                if (currentLengthMatch) {
                    if (responseBuffer.byteLength >= currentHeaderEndIndex + Number(currentLengthMatch[1])) break;
                } else if (/\r\ntransfer-encoding:\s*chunked/i.test(currentHeaderText)
                    && textDecoder.decode(responseBuffer).includes("\r\n0\r\n\r\n")) {
                    break;
                }
            }
            if (!responseBuffer.byteLength) throw new Error("Target returned no data");

            const headerEndIndex = indexOfHeaderEnd(responseBuffer);
            if (headerEndIndex === -1) throw new Error("Invalid target response headers");
            const headerText = textDecoder.decode(responseBuffer.slice(0, headerEndIndex));
            const statusLine = headerText.split("\r\n")[0] || "";
            const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
            const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
            if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
                throw new Error(`Target /api/lookup request failed: ${statusLine || "invalid status"}`);
            }

            let bodyBytes = responseBuffer.slice(headerEndIndex);
            const lengthMatch = headerText.match(/\r\ncontent-length:\s*(\d+)/i);
            if (lengthMatch) bodyBytes = bodyBytes.slice(0, Number(lengthMatch[1]));

            let bodyText = textDecoder.decode(bodyBytes);
            if (/\r\ntransfer-encoding:\s*chunked/i.test(headerText)) {
                let cursor = 0;
                let output = "";
                while (cursor < bodyText.length) {
                    const lineEnd = bodyText.indexOf("\r\n", cursor);
                    if (lineEnd === -1) break;
                    const sizeText = bodyText.slice(cursor, lineEnd).split(";")[0].trim();
                    const size = parseInt(sizeText, 16);
                    if (!Number.isFinite(size)) break;
                    cursor = lineEnd + 2;
                    if (size === 0) break;
                    output += bodyText.slice(cursor, cursor + size);
                    cursor += size + 2;
                }
                bodyText = output || bodyText;
            }

            let exit;
            try {
                exit = JSON.parse(bodyText.trim());
            } catch {
                throw new Error("Target /api/lookup did not return valid JSON");
            }
            summary = chainExitSummary(exit);
            if (!summary.ip) throw new Error("Target /api/lookup returned no IP address");
        } finally {
            try { tlsSocket.close(); } catch { /* 忽略 */ }
        }

        return {
            success: true,
            ip: summary.ip,
            country: summary.country,
            countryCode: summary.countryCode,
            city: summary.city,
            responseTime: Date.now() - startedAt,
            error: null,
        };
    } catch (error) {
        return {
            success: false,
            ip: null,
            country: null,
            countryCode: null,
            city: null,
            responseTime: Date.now() - startedAt,
            error: chainCheckErrorText(error),
        };
    } finally {
        try { tunnel?.close?.(); } catch { /* 忽略 */ }
    }
}

/* ---------------------------------------------------------------------------
 * 12.2 API 处理函数（均在 /api/* 鉴权之后调用）
 * ------------------------------------------------------------------------- */

/**
 * POST /api/check：验证一个代理的可用性与出口信息。
 * 请求体非法返回 400 {ok:false, error}；验证结果一律 HTTP 200（成功 / 失败看 success 字段）。
 * 验证成功时额外返回 `verifyToken`（绑定该代理字段的短期 HMAC 凭据，签发失败为空串），
 * 供 POST /api/chain 免重复验证使用。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainCheck(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, error: "请求体必须是 JSON" }, 400);
    }
    const parsed = parseChainProxyFields(payload);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
    const result = await checkChainProxy(parsed.proxy);
    if (result && result.success === true) {
        const verifyToken = await issueChainVerifyToken(env, parsed.proxy);
        return json({ ...result, verifyToken });
    }
    return json(result);
}

/**
 * GET /api/chain：列出全部链式落地节点（含代理字段，仅管理员可见；前端不展示密码明文）。
 * @param {object} env Worker 环境
 * @returns {Promise<Response>}
 */
async function handleChainList(env) {
    const nodes = await readChainNodes(env);
    return json({ ok: true, nodes });
}

/**
 * POST /api/chain：添加一个链式落地节点。
 * 顺序：校验字段 → 轻量查重（不发网络）→ 验证（携带有效 verifyToken 则免重复验证，否则后端重新验证）
 * → 互斥区重读 KV / 定名 / 查重 / 写入。
 * source 只影响命名（custom 用 name，cm 用 baseName 自动编号），**不再决定是否跳过验证**：
 * 没有 / 无效 / 过期的 verifyToken 一律由后端重新执行代理可用性验证。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainAdd(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, error: "请求体必须是 JSON" }, 400);
    }
    const parsed = parseChainAddPayload(payload);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
    const proxy = parsed.proxy;
    const input = parsed.input;
    const isCustom = parsed.source === CHAIN_SOURCE_CUSTOM;

    // 轻量预检：能立刻判定的冲突不必等 12 秒的代理验证；
    // 同时先用写路径读取确认 KV 可读且数据合法（读失败 / 损坏时直接 500，绝不当空列表覆盖存量）
    const snapshotLoad = await loadChainNodesForWrite(env);
    if (!snapshotLoad.ok) return json({ ok: false, error: snapshotLoad.error || "读取链式节点失败" }, 500);
    const snapshot = snapshotLoad.nodes;
    if (findDuplicateChainNode(snapshot, proxy)) {
        return json({ ok: false, code: "DUPLICATE_PROXY", error: "该代理已存在（协议、地址、端口、用户名均相同）" }, 409);
    }
    if (isCustom) {
        const conflict = chainNameConflictReason(input.name, snapshot);
        if (conflict) return json({ ok: false, code: "NAME_CONFLICT", error: conflict }, 409);
    } else if (chainNameShapeConflict(`${input.baseName}-1`)) {
        return json({ ok: false, code: "NAME_CONFLICT", error: "baseName 展开后的名称与保留命名规则冲突" }, 409);
    }

    // 添加前验证：只有服务端签发且仍在有效期内的 verifyToken 才能免重复验证；
    // 没有 / 无效 / 过期一律由后端重新验证（custom 与 cm 走同一段逻辑，source 不再是开关）
    const rawToken = typeof payload.verifyToken === "string" ? payload.verifyToken.trim() : "";
    let verified = false;
    if (rawToken && rawToken.length <= 512) {
        verified = await verifyChainVerifyToken(env, proxy, rawToken);
    }
    if (!verified) {
        const check = await checkChainProxy(proxy);
        if (!check.success) {
            return json({
                ok: false,
                code: "CHECK_FAILED",
                error: `代理验证未通过：${check.error || "未知原因"}`,
            }, 400);
        }
    }

    // 临界区：重读 KV → 定名 / 查重 → 写入（同一 isolate 内串行，避免并发重名或覆盖）
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        if (findDuplicateChainNode(nodes, proxy)) {
            return json({ ok: false, code: "DUPLICATE_PROXY", error: "该代理已存在（协议、地址、端口、用户名均相同）" }, 409);
        }
        let name = "";
        if (isCustom) {
            const conflict = chainNameConflictReason(input.name, nodes);
            if (conflict) return json({ ok: false, code: "NAME_CONFLICT", error: conflict }, 409);
            name = input.name;
        } else {
            if (chainNameShapeConflict(`${input.baseName}-1`)) {
                return json({ ok: false, code: "NAME_CONFLICT", error: "baseName 展开后的名称与保留命名规则冲突" }, 409);
            }
            name = nextChainNodeName(nodes, input.baseName);
            if (!name) {
                return json({ ok: false, code: "NAME_CONFLICT", error: "无法分配唯一节点名称（名称过长或与保留命名冲突）" }, 409);
            }
        }
        const node = {
            id: newChainNodeId(),
            name,
            protocol: proxy.protocol,
            host: proxy.host,
            port: proxy.port,
            username: proxy.username,
            password: proxy.password,
            source: parsed.source,
            createdAt: Date.now(),
        };
        nodes.push(node);
        const saved = await writeChainNodes(env, nodes);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true, node }, 200);
    });
}

/**
 * DELETE /api/chain?id=<id>：删除指定链式落地节点。
 * @param {object} env Worker 环境
 * @param {URL} url 请求 URL
 * @returns {Promise<Response>}
 */
async function handleChainDelete(env, url) {
    const id = String(url.searchParams.get("id") || "").trim();
    if (!id) return json({ ok: false, error: "缺少 id 参数" }, 400);
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        const index = nodes.findIndex((node) => node.id === id);
        if (index < 0) return json({ ok: false, error: "节点不存在" }, 404);
        nodes.splice(index, 1);
        const saved = await writeChainNodes(env, nodes);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true });
    });
}

/**
 * PATCH /api/chain：按 `{order: [id, ...]}` 重排全部链式落地节点（写回 KV 数组顺序，
 * 订阅 YAML 直接按该顺序渲染 proxies 与「🏠 落地选择」）。
 * 校验：请求体必须是 JSON；`order` 必须是非空字符串数组、无重复，且与当前 KV 中的
 * 全部节点 id 集合完全一致（缺失 / 多余 / 未知 id 一律 409 `ORDER_MISMATCH`，不写 KV）。
 * 写路径同样走 isolate 互斥队列 + 写路径读取：KV 读失败或已有数据损坏返回 500 且不覆盖存量。
 * 空列表时只接受 `order: []`（返回 ok 但不写脏数据）。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainReorder(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, code: "INVALID_ORDER", error: "请求体必须是 JSON" }, 400);
    }
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.order)) {
        return json({ ok: false, code: "INVALID_ORDER", error: "order 必须是节点 id 数组" }, 400);
    }
    const order = payload.order;
    for (const rawId of order) {
        if (typeof rawId !== "string" || rawId.trim() === "") {
            return json({ ok: false, code: "INVALID_ORDER", error: "order 只能包含非空的节点 id 字符串" }, 400);
        }
    }
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        const byId = new Map();
        for (const node of nodes) {
            if (byId.has(node.id)) {
                // KV 里出现重复 id（脏数据）：拒绝重排，避免丢掉其中一条或覆盖存量
                return json({ ok: false, code: "ORDER_MISMATCH", error: "链式节点数据存在重复 id，已拒绝重排" }, 500);
            }
            byId.set(node.id, node);
        }
        if (order.length !== nodes.length) {
            return json({
                ok: false,
                code: "ORDER_MISMATCH",
                error: `order 必须包含当前全部链式节点 id（期望 ${nodes.length} 个，实际 ${order.length} 个）`,
            }, 409);
        }
        const seen = new Set();
        const next = [];
        for (const id of order) {
            if (seen.has(id)) {
                return json({ ok: false, code: "ORDER_MISMATCH", error: "order 中存在重复 id" }, 409);
            }
            const node = byId.get(id);
            if (!node) {
                return json({ ok: false, code: "ORDER_MISMATCH", error: "order 包含未知的节点 id" }, 409);
            }
            seen.add(id);
            next.push(node);
        }
        if (next.length !== nodes.length) {
            return json({ ok: false, code: "ORDER_MISMATCH", error: "order 与现有节点集合不一致" }, 409);
        }
        const saved = await writeChainNodes(env, next);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true, nodes: next }, 200);
    });
}

/* ---------------------------------------------------------------------------
 * 12.3 TLSClientMini（移植自 demo/check socks5.js 的 TlsClient，供 https 代理与目标 HTTPS 使用）
 * 支持 TLS 1.3（AES-128/256-GCM、ChaCha20-Poly1305）与 TLS 1.2（ECDHE），X25519 / P-256。
 * 证书：acceptCertificate 只检查非空并记录，不校验证书链（与 demo 行为一致）；
 *       https 代理调用时显式传 insecure: true（本实现下同样跳过）。
 * ------------------------------------------------------------------------- */

const TLS_VERSION_10 = 769;
const TLS_VERSION_12 = 771;
const TLS_VERSION_13 = 772;
const CONTENT_TYPE_CHANGE_CIPHER_SPEC = 20;
const CONTENT_TYPE_ALERT = 21;
const CONTENT_TYPE_HANDSHAKE = 22;
const CONTENT_TYPE_APPLICATION_DATA = 23;
const HANDSHAKE_TYPE_CLIENT_HELLO = 1;
const HANDSHAKE_TYPE_SERVER_HELLO = 2;
const HANDSHAKE_TYPE_NEW_SESSION_TICKET = 4;
const HANDSHAKE_TYPE_ENCRYPTED_EXTENSIONS = 8;
const HANDSHAKE_TYPE_CERTIFICATE = 11;
const HANDSHAKE_TYPE_SERVER_KEY_EXCHANGE = 12;
const HANDSHAKE_TYPE_CERTIFICATE_REQUEST = 13;
const HANDSHAKE_TYPE_SERVER_HELLO_DONE = 14;
const HANDSHAKE_TYPE_CERTIFICATE_VERIFY = 15;
const HANDSHAKE_TYPE_CLIENT_KEY_EXCHANGE = 16;
const HANDSHAKE_TYPE_FINISHED = 20;
const HANDSHAKE_TYPE_KEY_UPDATE = 24;
const EXT_SERVER_NAME = 0;
const EXT_SUPPORTED_GROUPS = 10;
const EXT_EC_POINT_FORMATS = 11;
const EXT_SIGNATURE_ALGORITHMS = 13;
const EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION = 16;
const EXT_SUPPORTED_VERSIONS = 43;
const EXT_PSK_KEY_EXCHANGE_MODES = 45;
const EXT_KEY_SHARE = 51;
const ALERT_CLOSE_NOTIFY = 0;
const ALERT_LEVEL_WARNING = 1;
const ALERT_UNRECOGNIZED_NAME = 112;
const shouldIgnoreTlsAlert = (fragment) => fragment?.[0] === ALERT_LEVEL_WARNING && fragment?.[1] === ALERT_UNRECOGNIZED_NAME;
const EMPTY_BYTES = new Uint8Array(0);
const TLS_MAX_PLAINTEXT_FRAGMENT = 16 * 1024;

const CIPHER_SUITES_BY_ID = new Map([
    [4865, { id: 4865, keyLen: 16, ivLen: 12, hash: "SHA-256", tls13: true }],
    [4866, { id: 4866, keyLen: 32, ivLen: 12, hash: "SHA-384", tls13: true }],
    [4867, { id: 4867, keyLen: 32, ivLen: 12, hash: "SHA-256", tls13: true, chacha: true }],
    [49199, { id: 49199, keyLen: 16, ivLen: 4, hash: "SHA-256", kex: "ECDHE" }],
    [49200, { id: 49200, keyLen: 32, ivLen: 4, hash: "SHA-384", kex: "ECDHE" }],
    [52392, { id: 52392, keyLen: 32, ivLen: 12, hash: "SHA-256", kex: "ECDHE", chacha: true }],
    [49195, { id: 49195, keyLen: 16, ivLen: 4, hash: "SHA-256", kex: "ECDHE" }],
    [49196, { id: 49196, keyLen: 32, ivLen: 4, hash: "SHA-384", kex: "ECDHE" }],
    [52393, { id: 52393, keyLen: 32, ivLen: 12, hash: "SHA-256", kex: "ECDHE", chacha: true }],
]);
const GROUPS_BY_ID = new Map([[29, "X25519"], [23, "P-256"]]);
const SUPPORTED_SIGNATURE_ALGORITHMS = [2052, 2053, 2054, 1025, 1281, 1537, 1027, 1283, 1539];

/** 用任意嵌套数组 / Uint8Array 拼接出 Uint8Array。 */
function tlsBytes() {
    const flatten = (values) => Array.from(values).flatMap((value) => {
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return flatten(value);
        return typeof value === "number" ? [value] : [];
    });
    return new Uint8Array(flatten(arguments));
}
const uint16be = (value) => [(value >> 8) & 255, value & 255];
const readUint16 = (buffer, offset) => (buffer[offset] << 8) | buffer[offset + 1];
const readUint24 = (buffer, offset) => (buffer[offset] << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2];

/** 拼接若干 Uint8Array（空块自动跳过）。 */
function concatBytes() {
    const list = Array.from(arguments).filter((chunk) => chunk && chunk.length > 0);
    const total = list.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of list) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

/** 密码学安全随机字节。 */
function randomBytes(length) {
    return crypto.getRandomValues(new Uint8Array(length));
}

/** 常数时间比较。 */
function constantTimeEqual(left, right) {
    if (!left || !right || left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
    return diff === 0;
}

/** 哈希输出长度。 */
function hashByteLength(hash) {
    if (hash === "SHA-512") return 64;
    if (hash === "SHA-384") return 48;
    return 32;
}

/** HMAC。 */
async function hmac(hash, key, data) {
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

/** 摘要。 */
async function digestBytes(hash, data) {
    return new Uint8Array(await crypto.subtle.digest(hash, data));
}

/** TLS 1.2 PRF。 */
async function tls12Prf(secret, label, seed, length, hash = "SHA-256") {
    const labelSeed = concatBytes(textEncoder.encode(label), seed);
    let output = new Uint8Array(0);
    let currentA = labelSeed;
    while (output.length < length) {
        currentA = await hmac(hash, secret, currentA);
        const block = await hmac(hash, secret, concatBytes(currentA, labelSeed));
        output = concatBytes(output, block);
    }
    return output.slice(0, length);
}

/** HKDF-Extract。 */
async function hkdfExtract(hash, salt, inputKeyMaterial) {
    let realSalt = salt;
    if (!realSalt || !realSalt.length) realSalt = new Uint8Array(hashByteLength(hash));
    return hmac(hash, realSalt, inputKeyMaterial);
}

/** HKDF-Expand（TLS 1.3 的 HKDF-Expand-Label）。 */
async function hkdfExpandLabel(hash, secret, label, context, length) {
    const fullLabel = textEncoder.encode(`tls13 ${label}`);
    const info = tlsBytes(
        uint16be(length),
        fullLabel.length,
        fullLabel,
        context.length,
        context,
    );
    const hashLen = hashByteLength(hash);
    const roundCount = Math.ceil(length / hashLen);
    let output = new Uint8Array(0);
    let previousBlock = new Uint8Array(0);
    for (let round = 1; round <= roundCount; round += 1) {
        previousBlock = await hmac(hash, secret, concatBytes(previousBlock, info, [round]));
        output = concatBytes(output, previousBlock);
    }
    return output.slice(0, length);
}

/** 生成 ECDH 密钥对与原始公钥。 */
async function generateKeyShare(group = "P-256") {
    const algorithm = group === "X25519" ? { name: "X25519" } : { name: "ECDH", namedCurve: group };
    const keyPair = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey(algorithm, true, ["deriveBits"]));
    const publicKeyRaw = /** @type {ArrayBuffer} */ (await crypto.subtle.exportKey("raw", keyPair.publicKey));
    return { keyPair, publicKeyRaw: new Uint8Array(publicKeyRaw) };
}

/** 派生共享密钥。 */
async function deriveSharedSecret(privateKey, peerPublicKey, group = "P-256") {
    const algorithm = group === "X25519" ? { name: "X25519" } : { name: "ECDH", namedCurve: group };
    const peerKey = await crypto.subtle.importKey("raw", peerPublicKey, algorithm, false, []);
    const bits = group === "P-384" ? 384 : group === "P-521" ? 528 : 256;
    return new Uint8Array(await crypto.subtle.deriveBits(
        /** @type {any} */ ({ name: algorithm.name, public: peerKey }),
        privateKey,
        bits,
    ));
}

/** 导入 AES-GCM 密钥。 */
async function importAesGcmKey(key, usages) {
    return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, usages);
}

/** AES-GCM 加密。 */
async function aesGcmEncryptWithKey(cryptoKey, initializationVector, plaintext, additionalData) {
    return new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: initializationVector, additionalData, tagLength: 128 },
        cryptoKey,
        plaintext,
    ));
}

/** AES-GCM 解密。 */
async function aesGcmDecryptWithKey(cryptoKey, initializationVector, ciphertext, additionalData) {
    return new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: initializationVector, additionalData, tagLength: 128 },
        cryptoKey,
        ciphertext,
    ));
}

/** 32 位循环左移。 */
function rotateLeft32(value, bits) {
    return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** ChaCha20 四分之一轮函数。 */
function chachaQuarterRound(state, indexA, indexB, indexC, indexD) {
    state[indexA] = (state[indexA] + state[indexB]) >>> 0;
    state[indexD] = rotateLeft32(state[indexD] ^ state[indexA], 16);
    state[indexC] = (state[indexC] + state[indexD]) >>> 0;
    state[indexB] = rotateLeft32(state[indexB] ^ state[indexC], 12);
    state[indexA] = (state[indexA] + state[indexB]) >>> 0;
    state[indexD] = rotateLeft32(state[indexD] ^ state[indexA], 8);
    state[indexC] = (state[indexC] + state[indexD]) >>> 0;
    state[indexB] = rotateLeft32(state[indexB] ^ state[indexC], 7);
}

/** ChaCha20 块函数（64 字节）。 */
function chacha20Block(key, counter, nonce) {
    const state = new Uint32Array(16);
    state[0] = 1634760805;
    state[1] = 857760878;
    state[2] = 2036477234;
    state[3] = 1797285236;
    const keyView = new DataView(key.buffer, key.byteOffset, key.byteLength);
    for (let wordIndex = 0; wordIndex < 8; wordIndex += 1) {
        state[4 + wordIndex] = keyView.getUint32(4 * wordIndex, true);
    }
    state[12] = counter;
    const nonceView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
    state[13] = nonceView.getUint32(0, true);
    state[14] = nonceView.getUint32(4, true);
    state[15] = nonceView.getUint32(8, true);
    const workingState = new Uint32Array(state);
    for (let round = 0; round < 10; round += 1) {
        chachaQuarterRound(workingState, 0, 4, 8, 12);
        chachaQuarterRound(workingState, 1, 5, 9, 13);
        chachaQuarterRound(workingState, 2, 6, 10, 14);
        chachaQuarterRound(workingState, 3, 7, 11, 15);
        chachaQuarterRound(workingState, 0, 5, 10, 15);
        chachaQuarterRound(workingState, 1, 6, 11, 12);
        chachaQuarterRound(workingState, 2, 7, 8, 13);
        chachaQuarterRound(workingState, 3, 4, 9, 14);
    }
    for (let wordIndex = 0; wordIndex < 16; wordIndex += 1) {
        workingState[wordIndex] = (workingState[wordIndex] + state[wordIndex]) >>> 0;
    }
    return new Uint8Array(workingState.buffer.slice(0));
}

/** ChaCha20 流加密 / 解密。 */
function chacha20Xor(key, nonce, data) {
    const output = new Uint8Array(data.length);
    let counter = 1;
    for (let offset = 0; offset < data.length; offset += 64) {
        const block = chacha20Block(key, counter, nonce);
        counter += 1;
        const blockLength = Math.min(64, data.length - offset);
        for (let index = 0; index < blockLength; index += 1) {
            output[offset + index] = data[offset + index] ^ block[index];
        }
    }
    return output;
}

/** Poly1305 MAC。 */
function poly1305Mac(key, message) {
    const clamped = new Uint8Array(key.slice(0, 16));
    clamped[3] &= 15;
    clamped[7] &= 15;
    clamped[11] &= 15;
    clamped[15] &= 15;
    clamped[4] &= 252;
    clamped[8] &= 252;
    clamped[12] &= 252;
    const sKey = key.slice(16, 32);
    const rKey = clamped;
    let accumulator = [0n, 0n, 0n, 0n, 0n];
    const rLimbs = [
        0x3ffffffn & BigInt((rKey[0] | (rKey[1] << 8) | (rKey[2] << 16) | (rKey[3] << 24)) >>> 0),
        0x3ffffffn & BigInt(((rKey[3] >> 2) | (rKey[4] << 6) | (rKey[5] << 14) | (rKey[6] << 22)) >>> 0),
        0x3ffffffn & BigInt(((rKey[6] >> 4) | (rKey[7] << 4) | (rKey[8] << 12) | (rKey[9] << 20)) >>> 0),
        0x3ffffffn & BigInt(((rKey[9] >> 6) | (rKey[10] << 2) | (rKey[11] << 10) | (rKey[12] << 18)) >>> 0),
        0x3ffffffn & BigInt((rKey[13] | (rKey[14] << 8) | (rKey[15] << 16)) >>> 0),
    ];
    for (let offset = 0; offset < message.length; offset += 16) {
        const chunk = message.slice(offset, offset + 16);
        const paddedChunk = new Uint8Array(17);
        paddedChunk.set(chunk);
        paddedChunk[chunk.length] = 1;
        accumulator[0] += BigInt((paddedChunk[0] | (paddedChunk[1] << 8) | (paddedChunk[2] << 16) | ((3 & paddedChunk[3]) << 24)) >>> 0);
        accumulator[1] += BigInt(((paddedChunk[3] >> 2) | (paddedChunk[4] << 6) | (paddedChunk[5] << 14) | ((15 & paddedChunk[6]) << 22)) >>> 0);
        accumulator[2] += BigInt(((paddedChunk[6] >> 4) | (paddedChunk[7] << 4) | (paddedChunk[8] << 12) | ((63 & paddedChunk[9]) << 20)) >>> 0);
        accumulator[3] += BigInt(((paddedChunk[9] >> 6) | (paddedChunk[10] << 2) | (paddedChunk[11] << 10) | (paddedChunk[12] << 18)) >>> 0);
        accumulator[4] += BigInt((paddedChunk[13] | (paddedChunk[14] << 8) | (paddedChunk[15] << 16) | (paddedChunk[16] << 24)) >>> 0);
        const product = [0n, 0n, 0n, 0n, 0n];
        for (let accIndex = 0; accIndex < 5; accIndex += 1) {
            for (let rIndex = 0; rIndex < 5; rIndex += 1) {
                const limbIndex = accIndex + rIndex;
                if (limbIndex < 5) product[limbIndex] += accumulator[accIndex] * rLimbs[rIndex];
                else product[limbIndex - 5] += accumulator[accIndex] * rLimbs[rIndex] * 5n;
            }
        }
        let carry = 0n;
        for (let index = 0; index < 5; index += 1) {
            product[index] += carry;
            accumulator[index] = 0x3ffffffn & product[index];
            carry = product[index] >> 26n;
        }
        accumulator[0] += 5n * carry;
        carry = accumulator[0] >> 26n;
        accumulator[0] &= 0x3ffffffn;
        accumulator[1] += carry;
    }
    let tagValue = accumulator[0]
        | (accumulator[1] << 26n)
        | (accumulator[2] << 52n)
        | (accumulator[3] << 78n)
        | (accumulator[4] << 104n);
    const sInt = sKey.reduce((total, byte, index) => total + (BigInt(byte) << BigInt(8 * index)), 0n);
    tagValue = (tagValue + sInt) & ((1n << 128n) - 1n);
    const tag = new Uint8Array(16);
    for (let index = 0; index < 16; index += 1) tag[index] = Number((tagValue >> BigInt(8 * index)) & 0xffn);
    return tag;
}

/** ChaCha20-Poly1305 加密（返回 ciphertext + tag）。 */
function chacha20Poly1305Encrypt(key, nonce, plaintext, additionalData) {
    const polyKey = chacha20Block(key, 0, nonce).slice(0, 32);
    const ciphertext = chacha20Xor(key, nonce, plaintext);
    const aadPadding = (16 - (additionalData.length % 16)) % 16;
    const ciphertextPadding = (16 - (ciphertext.length % 16)) % 16;
    const macData = new Uint8Array(additionalData.length + aadPadding + ciphertext.length + ciphertextPadding + 16);
    macData.set(additionalData, 0);
    macData.set(ciphertext, additionalData.length + aadPadding);
    const lengthView = new DataView(macData.buffer, additionalData.length + aadPadding + ciphertext.length + ciphertextPadding);
    lengthView.setBigUint64(0, BigInt(additionalData.length), true);
    lengthView.setBigUint64(8, BigInt(ciphertext.length), true);
    const tag = poly1305Mac(polyKey, macData);
    return concatBytes(ciphertext, tag);
}

/** ChaCha20-Poly1305 解密（校验 tag）。 */
function chacha20Poly1305Decrypt(key, nonce, ciphertext, additionalData) {
    if (ciphertext.length < 16) throw new Error("Ciphertext too short");
    const tag = ciphertext.slice(-16);
    const encryptedData = ciphertext.slice(0, -16);
    const polyKey = chacha20Block(key, 0, nonce).slice(0, 32);
    const aadPadding = (16 - (additionalData.length % 16)) % 16;
    const ciphertextPadding = (16 - (encryptedData.length % 16)) % 16;
    const macData = new Uint8Array(additionalData.length + aadPadding + encryptedData.length + ciphertextPadding + 16);
    macData.set(additionalData, 0);
    macData.set(encryptedData, additionalData.length + aadPadding);
    const lengthView = new DataView(macData.buffer, additionalData.length + aadPadding + encryptedData.length + ciphertextPadding);
    lengthView.setBigUint64(0, BigInt(additionalData.length), true);
    lengthView.setBigUint64(8, BigInt(encryptedData.length), true);
    const expectedTag = poly1305Mac(polyKey, macData);
    let diff = 0;
    for (let index = 0; index < 16; index += 1) diff |= tag[index] ^ expectedTag[index];
    if (diff !== 0) throw new Error("ChaCha20-Poly1305 authentication failed");
    return chacha20Xor(key, nonce, encryptedData);
}

/** 构造 TLS 记录。 */
function buildTlsRecord(contentType, fragment, version = TLS_VERSION_12) {
    const data = toUint8Array(fragment);
    const record = new Uint8Array(5 + data.byteLength);
    record[0] = contentType;
    record[1] = (version >> 8) & 255;
    record[2] = version & 255;
    record[3] = (data.byteLength >> 8) & 255;
    record[4] = data.byteLength & 255;
    record.set(data, 5);
    return record;
}

/** 构造握手消息（1 字节类型 + 3 字节长度 + body）。 */
function buildHandshakeMessage(handshakeType, body) {
    const length = body.length;
    return tlsBytes(handshakeType, [length >> 16 & 255, (length >> 8) & 255, length & 255], body);
}

/** TLS 记录解析器。 */
class TlsRecordParser {
    constructor() {
        this.buffer = new Uint8Array(0);
    }

    feed(chunk) {
        const bytes = toUint8Array(chunk);
        this.buffer = this.buffer.length ? concatBytes(this.buffer, bytes) : bytes;
    }

    next() {
        if (this.buffer.length < 5) return null;
        const contentType = this.buffer[0];
        const version = readUint16(this.buffer, 1);
        const length = readUint16(this.buffer, 3);
        if (this.buffer.length < 5 + length) return null;
        const fragment = this.buffer.subarray(5, 5 + length);
        this.buffer = this.buffer.subarray(5 + length);
        return { type: contentType, version, length, fragment };
    }
}

/** TLS 握手消息解析器。 */
class TlsHandshakeParser {
    constructor() {
        this.buffer = new Uint8Array(0);
    }

    feed(chunk) {
        const bytes = toUint8Array(chunk);
        this.buffer = this.buffer.length ? concatBytes(this.buffer, bytes) : bytes;
    }

    next() {
        if (this.buffer.length < 4) return null;
        const handshakeType = this.buffer[0];
        const length = readUint24(this.buffer, 1);
        if (this.buffer.length < 4 + length) return null;
        const body = this.buffer.subarray(4, 4 + length);
        const raw = this.buffer.subarray(0, 4 + length);
        this.buffer = this.buffer.subarray(4 + length);
        return { type: handshakeType, length, body, raw };
    }
}

/** 解析 ServerHello（含 supported_versions / key_share / ALPN 扩展）。 */
function parseServerHello(body) {
    let offset = 0;
    const legacyVersion = readUint16(body, offset);
    offset += 2;
    const serverRandom = body.slice(offset, offset + 32);
    offset += 32;
    const sessionIdLength = body[offset];
    offset += 1;
    const sessionId = body.slice(offset, offset + sessionIdLength);
    offset += sessionIdLength;
    const cipherSuite = readUint16(body, offset);
    offset += 2;
    const compression = body[offset];
    offset += 1;
    let selectedVersion = legacyVersion;
    let keyShare = null;
    let alpn = null;
    if (offset < body.length) {
        const extensionsLength = readUint16(body, offset);
        offset += 2;
        const extensionsEnd = offset + extensionsLength;
        while (offset + 4 <= extensionsEnd) {
            const extensionType = readUint16(body, offset);
            offset += 2;
            const extensionLength = readUint16(body, offset);
            offset += 2;
            const extensionData = body.slice(offset, offset + extensionLength);
            offset += extensionLength;
            if (extensionType === EXT_SUPPORTED_VERSIONS && extensionLength >= 2) {
                selectedVersion = readUint16(extensionData, 0);
            } else if (extensionType === EXT_KEY_SHARE && extensionLength >= 4) {
                const group = readUint16(extensionData, 0);
                const keyLength = readUint16(extensionData, 2);
                keyShare = { group, key: extensionData.slice(4, 4 + keyLength) };
            } else if (extensionType === EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION && extensionLength >= 3) {
                alpn = textDecoder.decode(extensionData.slice(3, 3 + extensionData[2]));
            }
        }
    }
    const helloRetryRequestRandom = new Uint8Array([
        207, 33, 173, 116, 229, 154, 97, 17, 190, 29, 140, 2, 30, 101, 184, 145,
        194, 162, 17, 22, 122, 187, 140, 94, 7, 158, 9, 226, 200, 168, 51, 156,
    ]);
    return {
        version: legacyVersion,
        serverRandom,
        sessionId,
        cipherSuite,
        compression,
        selectedVersion,
        keyShare,
        alpn,
        isHRR: constantTimeEqual(serverRandom, helloRetryRequestRandom),
        isTls13: selectedVersion === TLS_VERSION_13,
    };
}

/** 解析 TLS 1.2 ServerKeyExchange（ECDHE）。 */
function parseServerKeyExchange(body) {
    let offset = 1;
    const namedCurve = readUint16(body, offset);
    offset += 2;
    const keyLength = body[offset];
    offset += 1;
    return { namedCurve, serverPublicKey: body.slice(offset, offset + keyLength) };
}

/** 从 Certificate 消息里取叶子证书（原始 DER）。 */
function extractLeafCertificate(body, hasContext = 0) {
    let offset = 0;
    if (hasContext) {
        const contextLength = body[offset];
        offset += 1 + contextLength;
    }
    if (offset + 3 > body.length) return null;
    const certificateListLength = readUint24(body, offset);
    offset += 3;
    if (!certificateListLength || offset + 3 > body.length) return null;
    const certificateLength = readUint24(body, offset);
    offset += 3;
    return certificateLength ? body.slice(offset, offset + certificateLength) : null;
}

/** 解析 EncryptedExtensions（只取 ALPN）。 */
function parseEncryptedExtensions(body) {
    const parsed = { alpn: null };
    let offset = 2;
    const extensionsEnd = 2 + readUint16(body, 0);
    while (offset + 4 <= extensionsEnd) {
        const extensionType = readUint16(body, offset);
        offset += 2;
        const extensionLength = readUint16(body, offset);
        offset += 2;
        if (extensionType === EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION && extensionLength >= 3) {
            const protocolLength = body[offset + 2];
            if (protocolLength > 0 && offset + 3 + protocolLength <= offset + extensionLength) {
                parsed.alpn = textDecoder.decode(body.slice(offset + 3, offset + 3 + protocolLength));
            }
        }
        offset += extensionLength;
    }
    return parsed;
}

/** 构造 ClientHello。 */
function buildClientHello(clientRandom, serverName, keyShares, {
    tls13: enableTls13 = true,
    tls12: enableTls12 = true,
    alpn = null,
    chacha = true,
} = {}) {
    const cipherIds = [];
    if (enableTls13) cipherIds.push(4865, 4866, ...(chacha ? [4867] : []));
    if (enableTls12) cipherIds.push(49199, 49200, 49195, 49196, ...(chacha ? [52392, 52393] : []));
    const cipherBytes = tlsBytes(...cipherIds.flatMap(uint16be));
    const extensions = [tlsBytes(255, 1, 0, 1, 0)];
    if (serverName) {
        const serverNameBytes = textEncoder.encode(serverName);
        const serverNameList = tlsBytes(0, uint16be(serverNameBytes.length), serverNameBytes);
        extensions.push(tlsBytes(uint16be(EXT_SERVER_NAME), uint16be(serverNameList.length + 2), uint16be(serverNameList.length), serverNameList));
    }
    extensions.push(tlsBytes(uint16be(EXT_EC_POINT_FORMATS), 0, 2, 1, 0));
    extensions.push(tlsBytes(uint16be(EXT_SUPPORTED_GROUPS), 0, 6, 0, 4, 0, 29, 0, 23));
    const signatureBytes = tlsBytes(...SUPPORTED_SIGNATURE_ALGORITHMS.flatMap(uint16be));
    extensions.push(tlsBytes(uint16be(EXT_SIGNATURE_ALGORITHMS), uint16be(signatureBytes.length + 2), uint16be(signatureBytes.length), signatureBytes));
    const protocols = Array.isArray(alpn) ? alpn.filter(Boolean) : alpn ? [alpn] : [];
    if (protocols.length) {
        const alpnBytes = concatBytes(...protocols.map((protocol) => {
            const protocolBytes = textEncoder.encode(protocol);
            return tlsBytes(protocolBytes.length, protocolBytes);
        }));
        extensions.push(tlsBytes(uint16be(EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION), uint16be(alpnBytes.length + 2), uint16be(alpnBytes.length), alpnBytes));
    }
    if (enableTls13 && keyShares) {
        let keyShareBytes;
        extensions.push(enableTls12
            ? tlsBytes(uint16be(EXT_SUPPORTED_VERSIONS), 0, 5, 4, 3, 4, 3, 3)
            : tlsBytes(uint16be(EXT_SUPPORTED_VERSIONS), 0, 3, 2, 3, 4));
        extensions.push(tlsBytes(uint16be(EXT_PSK_KEY_EXCHANGE_MODES), 0, 2, 1, 1));
        if (keyShares.x25519 && keyShares.p256) {
            keyShareBytes = concatBytes(
                tlsBytes(0, 29, uint16be(keyShares.x25519.length), keyShares.x25519),
                tlsBytes(0, 23, uint16be(keyShares.p256.length), keyShares.p256),
            );
        } else if (keyShares.x25519) {
            keyShareBytes = tlsBytes(0, 29, uint16be(keyShares.x25519.length), keyShares.x25519);
        } else if (keyShares.p256) {
            keyShareBytes = tlsBytes(0, 23, uint16be(keyShares.p256.length), keyShares.p256);
        } else {
            if (!(keyShares instanceof Uint8Array)) throw new Error("Invalid keyShares");
            keyShareBytes = tlsBytes(0, 23, uint16be(keyShares.length), keyShares);
        }
        extensions.push(tlsBytes(uint16be(EXT_KEY_SHARE), uint16be(keyShareBytes.length + 2), uint16be(keyShareBytes.length), keyShareBytes));
    }
    const extensionsBytes = concatBytes(...extensions);
    return buildHandshakeMessage(
        HANDSHAKE_TYPE_CLIENT_HELLO,
        tlsBytes(
            uint16be(TLS_VERSION_12),
            clientRandom,
            0,
            uint16be(cipherBytes.length),
            cipherBytes,
            1,
            0,
            uint16be(extensionsBytes.length),
            extensionsBytes,
        ),
    );
}

/** 64 位大端序列号字节。 */
const uint64be = (sequenceNumber) => {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, sequenceNumber, false);
    return bytes;
};

/** 把序列号异或进 IV 末尾 8 字节（TLS 1.3 nonce）。 */
const xorSequenceIntoIv = (initializationVector, sequenceNumber) => {
    const nonce = initializationVector.slice();
    const sequenceBytes = uint64be(sequenceNumber);
    for (let index = 0; index < 8; index += 1) {
        nonce[nonce.length - 8 + index] ^= sequenceBytes[index];
    }
    return nonce;
};

/** 由流量密钥派生 key / iv。 */
const deriveTrafficKeys = (hash, secret, keyLen, ivLen) => Promise.all([
    hkdfExpandLabel(hash, secret, "key", EMPTY_BYTES, keyLen),
    hkdfExpandLabel(hash, secret, "iv", EMPTY_BYTES, ivLen),
]);

/**
 * 极简 TLS 客户端（TLS 1.3 / 1.2）。socket 需提供 readable / writable / close。
 * options: {serverName, tls13, tls12, alpn, allowChacha, timeout, insecure}
 * 证书处理：acceptCertificate 只检查非空并记录，不校验证书链；insecure 仅标记调用方意图。
 */
class TlsClient {
    constructor(socket, options = {}) {
        this.socket = socket;
        this.serverName = options.serverName || "";
        this.supportTls13 = options.tls13 !== false;
        this.supportTls12 = options.tls12 !== false;
        if (!this.supportTls13 && !this.supportTls12) throw new Error("At least one TLS version must be enabled");
        this.alpnProtocols = Array.isArray(options.alpn) ? options.alpn : options.alpn ? [options.alpn] : null;
        this.allowChacha = options.allowChacha !== false;
        this.timeout = options.timeout ?? 30000;
        this.insecure = options.insecure === true;
        this.clientRandom = randomBytes(32);
        this.serverRandom = null;
        this.handshakeChunks = [];
        this.handshakeComplete = false;
        this.negotiatedAlpn = null;
        this.cipherSuite = null;
        this.cipherConfig = null;
        this.isTls13 = false;
        this.masterSecret = null;
        this.handshakeSecret = null;
        this.clientWriteKey = null;
        this.serverWriteKey = null;
        this.clientWriteIv = null;
        this.serverWriteIv = null;
        this.clientHandshakeKey = null;
        this.serverHandshakeKey = null;
        this.clientHandshakeIv = null;
        this.serverHandshakeIv = null;
        this.clientAppKey = null;
        this.serverAppKey = null;
        this.clientAppIv = null;
        this.serverAppIv = null;
        this.clientWriteCryptoKey = null;
        this.serverWriteCryptoKey = null;
        this.clientHandshakeCryptoKey = null;
        this.serverHandshakeCryptoKey = null;
        this.clientAppCryptoKey = null;
        this.serverAppCryptoKey = null;
        this.clientSeqNum = 0n;
        this.serverSeqNum = 0n;
        this.recordParser = new TlsRecordParser();
        this.handshakeParser = new TlsHandshakeParser();
        this.keyPairs = new Map();
        this.ecdhKeyPair = null;
        this.sawCert = false;
    }

    recordHandshake(chunk) {
        this.handshakeChunks.push(chunk);
    }

    transcript() {
        return this.handshakeChunks.length === 1 ? this.handshakeChunks[0] : concatBytes(...this.handshakeChunks);
    }

    getCipherConfig(cipherSuite) {
        return CIPHER_SUITES_BY_ID.get(cipherSuite) || null;
    }

    async readChunk(reader) {
        if (!this.timeout) return reader.read();
        let timer = null;
        try {
            return await Promise.race([
                reader.read(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("TLS read timeout")), this.timeout);
                }),
            ]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    async readRecordsUntil(reader, predicate, closedError) {
        while (true) {
            let record;
            while ((record = this.recordParser.next())) {
                if (await predicate(record)) return;
            }
            const { value, done } = await this.readChunk(reader);
            if (done) throw new Error(closedError);
            this.recordParser.feed(value);
        }
    }

    async readHandshakeUntil(reader, predicate, closedError) {
        let message;
        while ((message = this.handshakeParser.next())) {
            if (await predicate(message)) return;
        }
        return this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type === CONTENT_TYPE_HANDSHAKE) {
                this.handshakeParser.feed(record.fragment);
                let inner;
                while ((inner = this.handshakeParser.next())) {
                    if (await predicate(inner)) return 1;
                }
            }
        }, closedError);
    }

    /**
     * 接收并“接受”证书：只检查非空并记录 sawCert，不校验证书链。
     * 本实现始终不校验证书链（与 demo 行为一致）；this.insecure 仅反映调用方意图。
     */
    async acceptCertificate(certificate) {
        if (!certificate || !certificate.length) throw new Error("Empty certificate");
        this.sawCert = true;
    }

    async handshake() {
        const [p256Share, x25519Share] = await Promise.all([
            generateKeyShare("P-256"),
            generateKeyShare("X25519"),
        ]);
        this.keyPairs = new Map([[23, p256Share], [29, x25519Share]]);
        this.ecdhKeyPair = p256Share.keyPair;
        const reader = this.socket.readable.getReader();
        const writer = this.socket.writable.getWriter();
        try {
            const clientHello = buildClientHello(
                this.clientRandom,
                this.serverName,
                { x25519: x25519Share.publicKeyRaw, p256: p256Share.publicKeyRaw },
                {
                    tls13: this.supportTls13,
                    tls12: this.supportTls12,
                    alpn: this.alpnProtocols,
                    chacha: this.allowChacha,
                },
            );
            this.recordHandshake(clientHello);
            await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, clientHello, TLS_VERSION_10));
            const serverHello = await this.receiveServerHello(reader);
            if (serverHello.isHRR) throw new Error("HelloRetryRequest is not supported by TLSClientMini");
            if (serverHello.keyShare?.group && this.keyPairs.has(serverHello.keyShare.group)) {
                const selectedKeyPair = this.keyPairs.get(serverHello.keyShare.group);
                this.ecdhKeyPair = selectedKeyPair.keyPair;
            }
            if (serverHello.isTls13) await this.handshakeTls13(reader, writer, serverHello);
            else await this.handshakeTls12(reader, writer);
            this.handshakeComplete = true;
        } finally {
            reader.releaseLock();
            writer.releaseLock();
        }
    }

    async receiveServerHello(reader) {
        while (true) {
            const { value, done } = await this.readChunk(reader);
            if (done) throw new Error("Connection closed waiting for ServerHello");
            this.recordParser.feed(value);
            let record;
            while ((record = this.recordParser.next())) {
                if (record.type === CONTENT_TYPE_ALERT) {
                    if (shouldIgnoreTlsAlert(record.fragment)) continue;
                    throw new Error(`TLS Alert: level=${record.fragment[0]}, desc=${record.fragment[1]}`);
                }
                if (record.type !== CONTENT_TYPE_HANDSHAKE) continue;
                this.handshakeParser.feed(record.fragment);
                let message;
                while ((message = this.handshakeParser.next())) {
                    if (message.type !== HANDSHAKE_TYPE_SERVER_HELLO) continue;
                    this.recordHandshake(message.raw);
                    const serverHello = parseServerHello(message.body);
                    this.serverRandom = serverHello.serverRandom;
                    this.cipherSuite = serverHello.cipherSuite;
                    this.cipherConfig = this.getCipherConfig(serverHello.cipherSuite);
                    this.isTls13 = serverHello.isTls13;
                    this.negotiatedAlpn = serverHello.alpn || null;
                    if (!this.cipherConfig) throw new Error(`Unsupported cipher suite: 0x${serverHello.cipherSuite.toString(16)}`);
                    return serverHello;
                }
            }
        }
    }

    async handshakeTls12(reader, writer) {
        /** @type {{ namedCurve: number, serverPublicKey: Uint8Array } | null} */
        let serverKeyExchange = null;
        let clientCertRequested = false;
        await this.readHandshakeUntil(reader, async (message) => {
            switch (message.type) {
                case HANDSHAKE_TYPE_CERTIFICATE: {
                    this.recordHandshake(message.raw);
                    const certificate = extractLeafCertificate(message.body, 1);
                    if (!certificate) throw new Error("Missing TLS 1.2 certificate");
                    await this.acceptCertificate(certificate);
                    break;
                }
                case HANDSHAKE_TYPE_SERVER_KEY_EXCHANGE:
                    this.recordHandshake(message.raw);
                    serverKeyExchange = parseServerKeyExchange(message.body);
                    break;
                case HANDSHAKE_TYPE_SERVER_HELLO_DONE:
                    this.recordHandshake(message.raw);
                    return 1;
                case HANDSHAKE_TYPE_CERTIFICATE_REQUEST:
                    this.recordHandshake(message.raw);
                    clientCertRequested = true;
                    break;
                default:
                    this.recordHandshake(message.raw);
            }
            return undefined;
        }, "Connection closed during TLS 1.2 handshake");
        if (!this.sawCert) throw new Error("Missing TLS 1.2 leaf certificate");
        const serverKeyExchangeData = /** @type {{ namedCurve: number, serverPublicKey: Uint8Array } | null} */ (serverKeyExchange);
        if (!serverKeyExchangeData) throw new Error("Missing TLS 1.2 ServerKeyExchange");
        const curveName = GROUPS_BY_ID.get(serverKeyExchangeData.namedCurve);
        if (!curveName) throw new Error(`Unsupported named curve: 0x${serverKeyExchangeData.namedCurve.toString(16)}`);
        const keyShare = this.keyPairs.get(serverKeyExchangeData.namedCurve);
        if (!keyShare) throw new Error(`Missing key pair for curve: 0x${serverKeyExchangeData.namedCurve.toString(16)}`);
        const preMasterSecret = await deriveSharedSecret(keyShare.keyPair.privateKey, serverKeyExchangeData.serverPublicKey, curveName);
        const clientKeyExchange = buildHandshakeMessage(
            HANDSHAKE_TYPE_CLIENT_KEY_EXCHANGE,
            tlsBytes(keyShare.publicKeyRaw.length, keyShare.publicKeyRaw),
        );
        if (clientCertRequested) {
            const emptyCertificate = buildHandshakeMessage(HANDSHAKE_TYPE_CERTIFICATE, tlsBytes(0, 0, 0));
            this.recordHandshake(emptyCertificate);
            await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, emptyCertificate));
        }
        this.recordHandshake(clientKeyExchange);
        const hashName = this.cipherConfig.hash;
        this.masterSecret = await tls12Prf(preMasterSecret, "master secret", concatBytes(this.clientRandom, this.serverRandom), 48, hashName);
        const keyLen = this.cipherConfig.keyLen;
        const ivLen = this.cipherConfig.ivLen;
        const keyBlock = await tls12Prf(
            this.masterSecret,
            "key expansion",
            concatBytes(this.serverRandom, this.clientRandom),
            2 * keyLen + 2 * ivLen,
            hashName,
        );
        this.clientWriteKey = keyBlock.slice(0, keyLen);
        this.serverWriteKey = keyBlock.slice(keyLen, 2 * keyLen);
        this.clientWriteIv = keyBlock.slice(2 * keyLen, 2 * keyLen + ivLen);
        this.serverWriteIv = keyBlock.slice(2 * keyLen + ivLen, 2 * keyLen + 2 * ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientWriteCryptoKey, this.serverWriteCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientWriteKey, ["encrypt"]),
                importAesGcmKey(this.serverWriteKey, ["decrypt"]),
            ]);
        }
        await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, clientKeyExchange));
        await writer.write(buildTlsRecord(CONTENT_TYPE_CHANGE_CIPHER_SPEC, tlsBytes(1)));
        const clientVerifyData = await tls12Prf(this.masterSecret, "client finished", await digestBytes(hashName, this.transcript()), 12, hashName);
        const finishedMessage = buildHandshakeMessage(HANDSHAKE_TYPE_FINISHED, clientVerifyData);
        this.recordHandshake(finishedMessage);
        await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, await this.encryptTls12(finishedMessage, CONTENT_TYPE_HANDSHAKE)));
        let sawChangeCipherSpec = false;
        await this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type === CONTENT_TYPE_CHANGE_CIPHER_SPEC) {
                sawChangeCipherSpec = true;
                return;
            }
            if (record.type !== CONTENT_TYPE_HANDSHAKE || !sawChangeCipherSpec) return;
            const decrypted = await this.decryptTls12(record.fragment, CONTENT_TYPE_HANDSHAKE);
            if (decrypted[0] !== HANDSHAKE_TYPE_FINISHED) return;
            const verifyLength = readUint24(decrypted, 1);
            const verifyData = decrypted.slice(4, 4 + verifyLength);
            const expectedVerifyData = await tls12Prf(this.masterSecret, "server finished", await digestBytes(hashName, this.transcript()), 12, hashName);
            if (!constantTimeEqual(verifyData, expectedVerifyData)) throw new Error("TLS 1.2 server Finished verify failed");
            return 1;
        }, "Connection closed waiting for TLS 1.2 Finished");
    }

    async handshakeTls13(reader, writer, serverHello) {
        const groupName = GROUPS_BY_ID.get(serverHello.keyShare?.group);
        if (!groupName || !serverHello.keyShare?.key?.length) throw new Error("Missing TLS 1.3 key_share");
        const hashName = this.cipherConfig.hash;
        const hashLen = hashByteLength(hashName);
        const keyLen = this.cipherConfig.keyLen;
        const ivLen = this.cipherConfig.ivLen;
        const sharedSecret = await deriveSharedSecret(this.ecdhKeyPair.privateKey, serverHello.keyShare.key, groupName);
        const earlySecret = await hkdfExtract(hashName, null, new Uint8Array(hashLen));
        const derivedSecret = await hkdfExpandLabel(hashName, earlySecret, "derived", await digestBytes(hashName, EMPTY_BYTES), hashLen);
        this.handshakeSecret = await hkdfExtract(hashName, derivedSecret, sharedSecret);
        const transcriptHash = await digestBytes(hashName, this.transcript());
        const clientHandshakeTrafficSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "c hs traffic", transcriptHash, hashLen);
        const serverHandshakeTrafficSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "s hs traffic", transcriptHash, hashLen);
        [this.clientHandshakeKey, this.clientHandshakeIv] = await deriveTrafficKeys(hashName, clientHandshakeTrafficSecret, keyLen, ivLen);
        [this.serverHandshakeKey, this.serverHandshakeIv] = await deriveTrafficKeys(hashName, serverHandshakeTrafficSecret, keyLen, ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientHandshakeCryptoKey, this.serverHandshakeCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientHandshakeKey, ["encrypt"]),
                importAesGcmKey(this.serverHandshakeKey, ["decrypt"]),
            ]);
        }
        const serverFinishedKey = await hkdfExpandLabel(hashName, serverHandshakeTrafficSecret, "finished", EMPTY_BYTES, hashLen);
        let serverFinishedReceived = false;
        let clientCertRequested = false;
        const handleHandshakeMessage = async (message) => {
            switch (message.type) {
                case HANDSHAKE_TYPE_ENCRYPTED_EXTENSIONS: {
                    const encryptedExtensions = parseEncryptedExtensions(message.body);
                    if (encryptedExtensions.alpn) this.negotiatedAlpn = encryptedExtensions.alpn;
                    this.recordHandshake(message.raw);
                    break;
                }
                case HANDSHAKE_TYPE_CERTIFICATE: {
                    const certificate = extractLeafCertificate(message.body);
                    if (!certificate) throw new Error("Missing TLS 1.3 certificate");
                    await this.acceptCertificate(certificate);
                    this.recordHandshake(message.raw);
                    break;
                }
                case HANDSHAKE_TYPE_CERTIFICATE_REQUEST:
                    this.recordHandshake(message.raw);
                    clientCertRequested = true;
                    break;
                case HANDSHAKE_TYPE_CERTIFICATE_VERIFY:
                    this.recordHandshake(message.raw);
                    break;
                case HANDSHAKE_TYPE_FINISHED: {
                    const expectedVerifyData = await hmac(hashName, serverFinishedKey, await digestBytes(hashName, this.transcript()));
                    if (!constantTimeEqual(expectedVerifyData, message.body)) throw new Error("TLS 1.3 server Finished verify failed");
                    this.recordHandshake(message.raw);
                    serverFinishedReceived = true;
                    break;
                }
                default:
                    this.recordHandshake(message.raw);
            }
        };
        await this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_CHANGE_CIPHER_SPEC || record.type === CONTENT_TYPE_HANDSHAKE) return;
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type !== CONTENT_TYPE_APPLICATION_DATA) return;
            const decrypted = await this.decryptTls13Handshake(record.fragment);
            const innerType = decrypted[decrypted.length - 1];
            const plaintext = decrypted.slice(0, -1);
            if (innerType === CONTENT_TYPE_HANDSHAKE) {
                this.handshakeParser.feed(plaintext);
                let message;
                while ((message = this.handshakeParser.next())) {
                    await handleHandshakeMessage(message);
                    if (serverFinishedReceived) return 1;
                }
            }
        }, "Connection closed during TLS 1.3 handshake");
        const applicationTranscriptHash = await digestBytes(hashName, this.transcript());
        const masterDerivedSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "derived", await digestBytes(hashName, EMPTY_BYTES), hashLen);
        const masterSecret = await hkdfExtract(hashName, masterDerivedSecret, new Uint8Array(hashLen));
        const clientAppTrafficSecret = await hkdfExpandLabel(hashName, masterSecret, "c ap traffic", applicationTranscriptHash, hashLen);
        const serverAppTrafficSecret = await hkdfExpandLabel(hashName, masterSecret, "s ap traffic", applicationTranscriptHash, hashLen);
        [this.clientAppKey, this.clientAppIv] = await deriveTrafficKeys(hashName, clientAppTrafficSecret, keyLen, ivLen);
        [this.serverAppKey, this.serverAppIv] = await deriveTrafficKeys(hashName, serverAppTrafficSecret, keyLen, ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientAppCryptoKey, this.serverAppCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientAppKey, ["encrypt"]),
                importAesGcmKey(this.serverAppKey, ["decrypt"]),
            ]);
        }
        let clientFlightHandshake = EMPTY_BYTES;
        if (clientCertRequested) {
            clientFlightHandshake = buildHandshakeMessage(HANDSHAKE_TYPE_CERTIFICATE, tlsBytes(0, 0, 0, 0));
            this.recordHandshake(clientFlightHandshake);
        }
        const clientFinishedKey = await hkdfExpandLabel(hashName, clientHandshakeTrafficSecret, "finished", EMPTY_BYTES, hashLen);
        const clientFinishedVerifyData = await hmac(hashName, clientFinishedKey, await digestBytes(hashName, this.transcript()));
        const clientFinishedMessage = buildHandshakeMessage(HANDSHAKE_TYPE_FINISHED, clientFinishedVerifyData);
        this.recordHandshake(clientFinishedMessage);
        const encryptedFlight = await this.encryptTls13Handshake(concatBytes(clientFlightHandshake, clientFinishedMessage, [CONTENT_TYPE_HANDSHAKE]));
        await writer.write(buildTlsRecord(CONTENT_TYPE_APPLICATION_DATA, encryptedFlight));
        this.clientSeqNum = 0n;
        this.serverSeqNum = 0n;
    }

    async encryptTls12(plaintext, contentType) {
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const sequenceBytes = uint64be(sequenceNumber);
        const additionalData = concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(plaintext.length));
        if (this.cipherConfig.chacha) {
            const nonce = xorSequenceIntoIv(this.clientWriteIv, sequenceNumber);
            return chacha20Poly1305Encrypt(this.clientWriteKey, nonce, plaintext, additionalData);
        }
        const explicitNonce = randomBytes(8);
        if (!this.clientWriteCryptoKey) this.clientWriteCryptoKey = await importAesGcmKey(this.clientWriteKey, ["encrypt"]);
        return concatBytes(
            explicitNonce,
            await aesGcmEncryptWithKey(this.clientWriteCryptoKey, concatBytes(this.clientWriteIv, explicitNonce), plaintext, additionalData),
        );
    }

    async decryptTls12(ciphertext, contentType) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const sequenceBytes = uint64be(sequenceNumber);
        if (this.cipherConfig.chacha) {
            const nonce = xorSequenceIntoIv(this.serverWriteIv, sequenceNumber);
            return chacha20Poly1305Decrypt(
                this.serverWriteKey,
                nonce,
                ciphertext,
                concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(ciphertext.length - 16)),
            );
        }
        const explicitNonce = ciphertext.subarray(0, 8);
        const encryptedData = ciphertext.subarray(8);
        if (!this.serverWriteCryptoKey) this.serverWriteCryptoKey = await importAesGcmKey(this.serverWriteKey, ["decrypt"]);
        return aesGcmDecryptWithKey(
            this.serverWriteCryptoKey,
            concatBytes(this.serverWriteIv, explicitNonce),
            encryptedData,
            concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(encryptedData.length - 16)),
        );
    }

    async encryptTls13Handshake(plaintext) {
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.clientHandshakeIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(plaintext.length + 16));
        if (this.cipherConfig.chacha) return chacha20Poly1305Encrypt(this.clientHandshakeKey, nonce, plaintext, additionalData);
        if (!this.clientHandshakeCryptoKey) this.clientHandshakeCryptoKey = await importAesGcmKey(this.clientHandshakeKey, ["encrypt"]);
        return aesGcmEncryptWithKey(this.clientHandshakeCryptoKey, nonce, plaintext, additionalData);
    }

    async decryptTls13Handshake(ciphertext) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.serverHandshakeIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(ciphertext.length));
        let decrypted;
        if (this.cipherConfig.chacha) {
            decrypted = await chacha20Poly1305Decrypt(this.serverHandshakeKey, nonce, ciphertext, additionalData);
        } else {
            if (!this.serverHandshakeCryptoKey) {
                this.serverHandshakeCryptoKey = await importAesGcmKey(this.serverHandshakeKey, ["decrypt"]);
            }
            decrypted = await aesGcmDecryptWithKey(this.serverHandshakeCryptoKey, nonce, ciphertext, additionalData);
        }
        let innerTypeIndex = decrypted.length - 1;
        while (innerTypeIndex >= 0 && !decrypted[innerTypeIndex]) innerTypeIndex -= 1;
        return innerTypeIndex < 0 ? EMPTY_BYTES : decrypted.slice(0, innerTypeIndex + 1);
    }

    async encryptTls13(data) {
        const plaintext = concatBytes(data, [CONTENT_TYPE_APPLICATION_DATA]);
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.clientAppIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(plaintext.length + 16));
        if (this.cipherConfig.chacha) return chacha20Poly1305Encrypt(this.clientAppKey, nonce, plaintext, additionalData);
        if (!this.clientAppCryptoKey) this.clientAppCryptoKey = await importAesGcmKey(this.clientAppKey, ["encrypt"]);
        return aesGcmEncryptWithKey(this.clientAppCryptoKey, nonce, plaintext, additionalData);
    }

    async decryptTls13(ciphertext) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.serverAppIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(ciphertext.length));
        let plaintext;
        if (this.cipherConfig.chacha) {
            plaintext = await chacha20Poly1305Decrypt(this.serverAppKey, nonce, ciphertext, additionalData);
        } else {
            if (!this.serverAppCryptoKey) this.serverAppCryptoKey = await importAesGcmKey(this.serverAppKey, ["decrypt"]);
            plaintext = await aesGcmDecryptWithKey(this.serverAppCryptoKey, nonce, ciphertext, additionalData);
        }
        let innerTypeIndex = plaintext.length - 1;
        while (innerTypeIndex >= 0 && !plaintext[innerTypeIndex]) innerTypeIndex -= 1;
        if (innerTypeIndex < 0) return { data: EMPTY_BYTES, type: 0 };
        return { data: plaintext.slice(0, innerTypeIndex), type: plaintext[innerTypeIndex] };
    }

    async write(data) {
        if (!this.handshakeComplete) throw new Error("Handshake not complete");
        const plaintext = toUint8Array(data);
        if (!plaintext.byteLength) return;
        const writer = this.socket.writable.getWriter();
        try {
            const records = [];
            for (let offset = 0; offset < plaintext.byteLength; offset += TLS_MAX_PLAINTEXT_FRAGMENT) {
                const chunk = plaintext.subarray(offset, Math.min(offset + TLS_MAX_PLAINTEXT_FRAGMENT, plaintext.byteLength));
                const encrypted = this.isTls13
                    ? await this.encryptTls13(chunk)
                    : await this.encryptTls12(chunk, CONTENT_TYPE_APPLICATION_DATA);
                records.push(buildTlsRecord(CONTENT_TYPE_APPLICATION_DATA, encrypted));
            }
            await writer.write(records.length === 1 ? records[0] : concatBytes(...records));
        } finally {
            writer.releaseLock();
        }
    }

    async read() {
        while (true) {
            let record;
            while ((record = this.recordParser.next())) {
                if (record.type === CONTENT_TYPE_ALERT) {
                    if (record.fragment[1] === ALERT_CLOSE_NOTIFY) return null;
                    throw new Error(`TLS Alert: ${record.fragment[1]}`);
                }
                if (record.type !== CONTENT_TYPE_APPLICATION_DATA) continue;
                if (!this.isTls13) return this.decryptTls12(record.fragment, CONTENT_TYPE_APPLICATION_DATA);
                const { data, type } = await this.decryptTls13(record.fragment);
                if (type === CONTENT_TYPE_APPLICATION_DATA) return data;
                if (type === CONTENT_TYPE_ALERT) {
                    if (data[1] === ALERT_CLOSE_NOTIFY) return null;
                    throw new Error(`TLS Alert: ${data[1]}`);
                }
                if (type !== CONTENT_TYPE_HANDSHAKE) continue;
                this.handshakeParser.feed(data);
                let message;
                while ((message = this.handshakeParser.next())) {
                    if (message.type !== HANDSHAKE_TYPE_NEW_SESSION_TICKET && message.type === HANDSHAKE_TYPE_KEY_UPDATE) {
                        throw new Error("TLS 1.3 KeyUpdate is not supported by TLSClientMini");
                    }
                }
            }
            const reader = this.socket.readable.getReader();
            try {
                const { value, done } = await this.readChunk(reader);
                if (done) return null;
                this.recordParser.feed(value);
            } finally {
                reader.releaseLock();
            }
        }
    }

    close() {
        this.socket.close();
    }
}

/* ============================================================================
 * 14. 路由总入口
 * ========================================================================== */

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const pathname = url.pathname;
        const host = url.hostname;
        const ua = requestUa(request);
        const method = request.method.toUpperCase();

        try {
            if (pathname === "/version") {
                if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                return new Response(JSON.stringify({ Version: Version + "." + Number(String(Build).replace(/\D+/g, '')) }), { status: 200, headers: { 'Content-Type': 'application/json;charset=utf-8' } });
            }

            /* ---- 订阅：唯一免鉴权但需要 token ---- */
            if (pathname === "/sub") {
                if (method !== "GET" && method !== "HEAD") return subNotFound();
                return await handleSub(env, url, ua, isIpv6Request(request));
            }

            /* ---- 公开统计：免鉴权、不读 KV（必须排在 /api 前缀鉴权块之前） ---- */
            if (pathname === "/stats" || pathname === "/api/stats") {
                if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
                return await handleStats(env, method, ua);
            }

            /* ---- 登录页 / ---- */
            if (pathname === "/" || pathname === "/index.html") {
                if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
                // 已持有有效会话（Cookie / X-Auth-Key / Bearer 任一）时直接进面板，不再重复输入密码。
                // 未配置 ADMIN（或 env 缺失）时没人能通过鉴权，照常展示登录页。
                if (env && env.ADMIN && requireAuth(request, env, host, ua)) {
                    return new Response(null, { status: 302, headers: LOGIN_REDIRECT_HEADERS });
                }
                const embeddedLogin = embeddedText("login.html");
                if (embeddedLogin !== null) {
                    return new Response(method === "HEAD" ? null : embeddedLogin, {
                        status: 200,
                        headers: HTML_HEADERS,
                    });
                }
                const base = rawBase(env);
                // 登录页本身一律 no-store（与内置回退页一致）：该 URL 的响应取决于请求方的会话状态，
                // 一旦被浏览器缓存，60 秒内会绕过上面的 Cookie 校验，又看到登录页。
                try {
                    const r = await fetch(`${base}/login.html`, { cf: { cacheEverything: true, cacheTtl: 300 } });
                    if (r.ok) {
                        const body = await r.text();
                        return new Response(method === "HEAD" ? null : body, {
                            status: 200,
                            headers: HTML_HEADERS,
                        });
                    }
                } catch { /* 上游不可达 -> 用内置页 */ }
                const fallback = fallbackLoginHtml();
                return new Response(method === "HEAD" ? null : fallback, { status: 200, headers: HTML_HEADERS });
            }

            /* ---- /admin：先鉴权，再重定向到 /admin/ ---- */
            if (pathname === "/admin" || pathname.startsWith("/admin/")) {
                if (!env || !env.ADMIN) return text("未配置 ADMIN", 503);
                if (!requireAuth(request, env, host, ua)) {
                    const accept = request.headers.get("accept") || "";
                    if (accept.includes("text/html")) {
                        return new Response(null, { status: 302, headers: { location: "/" } });
                    }
                    return text("未授权", 401);
                }
                if (pathname === "/admin") {
                    return new Response(null, { status: 301, headers: { location: "/admin/" } });
                }
                return await serveAdminAsset(env, url);
            }

            /* ---- /api 前缀 ---- */
            if (pathname === "/api" || pathname.startsWith("/api/")) {
                if (!env || !env.ADMIN) return json({ ok: false, error: "未配置 ADMIN" }, 503);
                if (!env.KV) return json({ ok: false, error: "未绑定 KV 命名空间" }, 500);

                if (pathname === "/api/login") {
                    return await handleLogin(request, env, host, ua);
                }

                if (!requireAuth(request, env, host, ua)) {
                    return json({ ok: false, error: "未授权" }, 401);
                }

                if (pathname === "/api/logout") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return handleLogout();
                }
                if (pathname === "/api/status") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleStatus(env, url, host, ua);
                }
                if (pathname === "/api/subtoken") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleSubToken(env, url, host, ua);
                }
                if (pathname === "/api/subtoken/reset") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleSubTokenReset(env, url, host, ua);
                }
                if (pathname === "/api/reg") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleReg(env, request);
                }
                if (pathname === "/api/keys") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleKeys(env);
                }
                if (pathname === "/api/check") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleChainCheck(env, request);
                }
                if (pathname === "/api/chain") {
                    if (method === "GET") return await handleChainList(env);
                    if (method === "POST") return await handleChainAdd(env, request);
                    if (method === "PATCH") return await handleChainReorder(env, request);
                    if (method === "DELETE") return await handleChainDelete(env, url);
                    return json({ ok: false, error: "请用 GET / POST / PATCH / DELETE" }, 405);
                }
                return json({ ok: false, error: "未知接口" }, 404);
            }

            /* ---- 其余 ---- */
            return text("Not Found", 404);
        } catch (e) {
            if (e && e.code === "RATE_LIMITED") {
                return json({ ok: false, error: errText(e) }, 429);
            }
            return json({ ok: false, error: `内部错误：${errText(e)}` }, 500);
        }
    },
};

import { connect } from "cloudflare:sockets";

// 供本机自检脚本复用（不参与线上路由）
export {
    md5,
    生成完整配置,
    renderMihomoConfig,
    safeEqual,
    // Shadowrocket（小火箭）订阅：供自检 / 测试复用，与 /sub 的 UA 分流共用同一份实现
    生成Shadowrocket订阅,
    生成Shadowrocket链接,
    // 节点生成与端点解析：供自检脚本直接验证 IP / 端口导入能力
    GetAmneziaWG,
    GetMASQUEH3,
    GetMASQUEH2,
    parseEndpoint,
    // KV 内存缓存：清空缓存（强制回源），供自检 / 测试复用
    clearKvCache,
    // 登录失败计数（isolate 内存）：清空整份存储，供自检 / 测试复用
    clearLoginFailures,
    // 链式落地节点：纯函数供自检 / 测试复用（路由入口仍走上面的默认导出）
    parseChainProxyFields,
    parseChainAddPayload,
    normalizeChainNode,
    chainNameShapeConflict,
    chainNameConflictReason,
    nextChainNodeName,
    findDuplicateChainNode,
    chainProxyKey,
    renderChainProxy,
    renderLandingProxies,
    normalizeProxyBlock,
    // 链式落地节点验证凭据（verifyToken）签发 / 校验：供自检 / 测试复用
    issueChainVerifyToken,
    verifyChainVerifyToken,
};

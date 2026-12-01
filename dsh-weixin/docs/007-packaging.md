# 006 打包与安装形态（bundle + client），已核实

> 依据：本机 web profile 里 `dsh-superagent`（link 安装）与 `packages/preset/agent-preset/skills/dsh-doc/references/ui-plugin.md`。
> 结论：**带设置页的插件必须以 bundle 包形态安装**，不是 `~/.dsh/profiles/web/plugins/<dir>` 那种 host-only 目录。

## 1. 为什么不能是 `plugins/` 目录

现有 `plugins/stock|github|...` 都是 `<dir>/index.js` 行（`name: './plugins/x/index.js'`），**只能挂 Host 行**；
浏览器端模块由 profile 的 `dsh.profile.bundles` + 包的 `dsh.client` 决定。设置页属于 Client 插件，必须走 bundle。

`dsh-superagent` 的 manifest 就是范本：

```json
{
  "name": "dsh-superagent",
  "type": "module",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-settings",
        "@deepseek-ai/dsh-client-ui-renderer",
        "@deepseek-ai/dsh-client-ui-layout",
        "@deepseek-ai/dsh-client-ui-sidebar",
        "@deepseek-ai/dsh-client-ui-workspace"
      ]
    },
    "manifestVersion": 1
  }
}
```

## 2. dsh-weixin 的最终形态

```
dsh-weixin/packages/dsh-weixin/
├── package.json        # name: @kuaizhongqiang/dsh-weixin
│                       # exports: "." → ./index.mjs, "./client" → ./client/index.js, "./locale/*.json"
│                       # dsh.bundle.patch → ./cordis.patch.yml
│                       # dsh.client { platform: web, inject: [ui-settings, ui-renderer, locale, ...] }
├── index.mjs           # Host 函数插件：账号/轮询/桥/工具/审批/通知（纯 ESM，无构建）
├── client/index.js     # 浏览器插件：window.__ModuleLoader__.load({ id, factory })
├── cordis.patch.yml    # 插入 Host 行（id: weixin）+ 可选 preset 行
├── locale/{zh,en}.json
└── src/…               # protocol / inbound / bridge / outbound / tools …
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: weixin
      name: '@kuaizhongqiang/dsh-weixin'
      # config 由设置页/credential seam 提供，默认值写在 Host Config schema
```

## 3. 安装步骤（#78 按此实现）

在 profile 目录（`$DSH_HOME/profiles/web`）：

1. `package.json` 增加依赖：`"@kuaizhongqiang/dsh-weixin": "file:/path/to/dsh-weixin/packages/dsh-weixin"`（发布后改版本号）。
2. `package.json` 的 `dsh.profile.bundles` 追加 `"@kuaizhongqiang/dsh-weixin"`。
3. `pnpm install`（profile 内）。
4. 重启 dsh（launcher 或 systemd）。
5. 验证：Settings 出现「微信」页；Host 日志 `weixin` 行加载成功；`wechat_status` 工具可见。

卸载：从 bundles 移除 + 从 dependencies 移除 + 删 `~/.dsh/weixin/`（需用户确认）。

## 4. Client 入口格式（无构建版）

`client/index.js`（模块加载器格式，不打包 React）：

```js
window.__ModuleLoader__.load({
  id: '@kuaizhongqiang/dsh-weixin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function WeixinSettings() { /* 账号/二维码/白名单/模型/限流/诊断 */ }
    return {
      inject: ['slots', 'remote', 'locale'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'weixin', order: 60,
        }, WeixinSettings))
      },
    }
  },
})
```

要点：
- `settings.section` 的读写在 `@deepseek-ai/dsh-client-ui-settings`；Host 侧用 `settings` 命名空间暴露配置。
- `settings.section` 条目的 `label` 是**本地化 thunk**（`ctx.locale`），页面组件由 shell 的 `settings.section.view` 工厂渲染，收到 `{ close }`；注册里不要直接渲染整页外壳。
- 二维码这类动态数据：Client 通过 Host Remote（或降级为轮询 Host 工具）获取，**二维码图片不落盘、不进日志**。
- 所有可见文案走 locale（`locale/zh.json` / `en.json`）。

## 4.1 仓库内跑测试

包依赖 `@deepseek-ai/schemastery`（已发布 npm）。在 `dsh-weixin/packages/dsh-weixin` 下先 `npm install`，
再 `node --test test/*.test.mjs client/test/*.test.mjs`；`node_modules/` 已在 `dsh-weixin/.gitignore` 忽略，
`package-lock.json` 入库保证可复现。

## 5. 风险

- 如果 bundle 的 host 入口 import 失败，整个 profile 可能起不来：Host 入口必须**自包含**，不依赖 profile node_modules 之外的包（只用 node 内置 + dsh 提供的 ctx 服务）。
- `dsh.client.inject` 写错会静默不渲染：先在最小页面上验证，再补功能。
- 安装脚本必须幂等，且改动 profile package.json 前做备份（RUNBOOK 已有回滚）。

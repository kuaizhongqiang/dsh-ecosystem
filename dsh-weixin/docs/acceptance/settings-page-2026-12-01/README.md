# 设置页视觉证据（issue #75）

- 日期：2026-12-01
- 基线：`main` `c1938d4`（settings 面板没有「微信」入口）
- 变更：`dsh-weixin/packages/dsh-weixin/client/index.js`（本目录同 PR）
- 场景：本机 DSH Web `0.2.3-alpha.3`，1280×900，浅色主题，中文；同一临时 profile、同一入口（账号菜单 → 设置）。
- 复现：临时 profile 的 `dsh.profile.bundles` 不含/包含 `@kuaizhongqiang/dsh-weixin`，重启后从账号菜单打开设置。

| 文件 | 内容 |
|---|---|
| `01-before-settings-nav.png` | 基线：设置导航只有通用设置/模型/插件管理/Agent 预设/远程连接，没有「微信」。 |
| `02-after-behavior.png` | 变更后：出现「微信」入口；行为组的开关、文本、数字字段，默认值与 `docs/001-design.md` §12 一致。 |
| `03-after-notifications-diagnostics.png` | 变更后：通知组与诊断组；诊断组含日志级别和「连接与二维码在『插件 → 微信』」静态说明。 |
| `04-after-conflict.png` | 变更后：另一页面先写入后，本页出现版本冲突提示，「保存」禁用并提供「载入最新」。 |
| `05-after-validation.png` | 变更后：清空必填数字后保存，顶部出现「请检查标红的字段。」，字段红框并显示「请填写数字。」，未发起写入。 |

## 验证记录

- 读取：分段最小间隔 `2500`、每回合最多分段 `4`、出站媒体上限 `25` MiB、流式开关 `aria-checked=true`。
- 写入：「每回合最多分段」改为 `5` → 保存 → 「已保存」；刷新页面后读回 `5`。
- 校验：清空「分段最小间隔」→ 保存 → 「请检查标红的字段。」且字段标红，未发起写入。
- 冲突：两个页面同时打开；A 编辑不保存，B 保存另一字段；A 出现冲突提示，保存禁用；「载入最新」恢复。

## 限制

- Host 侧 `Config` 由临时 stub 提供（#68 尚未合入），字段与 §12 一致；页面代码是本 PR 的真实代码。
- 设置页只能编辑 Host `Config` 中 `.volatile()` 的字段（`settings` 的投影规则）；#68 落地时需按 `docs/001-design.md` §12 的 Seam 说明声明。

# 验收运行手册（安装 + 扫码 + T1–T12）

> 只在 issue #78（安装/发布）合入后执行。全程可回滚；每一步失败先停，不要带病重启线上 web。
> 目标 profile：`web`（本机 3080）。备份点在每一步前打。

## 0. 前置检查

```bash
cd /home/kuai/dsh-project/dsh-ecosystem && git log --oneline -3 && git status --short
node -v                      # 需 ^22.19 || >=24
~/.local/bin/dsh --version   # 0.2.3-alpha.3
```

- [ ] `dsh-weixin/` 已合入 main，且 `pnpm -C dsh-weixin typecheck test` 通过
- [ ] 已确认仓库里没有真实 token/账号 id：`git grep -nE 'im\.bot|Bearer [A-Za-z0-9]' -- dsh-weixin | head`
- [ ] 备份：`cp ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/web/cordis.patch.yml.bak-weixin-$(date +%Y%m%d-%H%M)`

## 1. 安装

```bash
cd /home/kuai/dsh-project/dsh-ecosystem/dsh-weixin/install
# POSIX
bash ./install.sh            # 幂等：复制包到 profile plugins + 追加 cordis.patch.yml 条目
# 确认只多了一条 weixin 行
grep -n "weixin" ~/.dsh/profiles/web/cordis.patch.yml
```

- [ ] 只新增 weixin 条目，没改动其他行（`git diff` 等价检查）
- [ ] 插件包出现在 `~/.dsh/profiles/web/plugins/`

## 2. 重启与加载

```bash
# 用 launcher 重启（保 token、自动重连）
# 会话内：launcher_restart(reason="install dsh-weixin")
# 或手动：systemctl --user restart dsh.service
sleep 5 && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/
```

- [ ] web 200，`launcher_status` 正常
- [ ] Settings 出现「微信」tab（截图留档）
- [ ] Host 日志无 weixin 报错（`journalctl --user -u dsh.service -n 100 | grep -i weixin`）

## 3. 扫码绑定（需要 owner 配合）

1. 设置 → 微信 → 「刷新二维码」→ 出示二维码。
2. 用户手机微信扫码确认。
3. 状态变「已连接」，账号 id 只显示前缀（脱敏）。

- [ ] 二维码可刷新 3 次都不报错
- [ ] 绑定后 owner 自动成为唯一白名单
- [ ] 非 owner 发消息被静默丢弃（用第二个微信号或让朋友试，可选）

## 4. T1–T12（结论回写 `docs/002-ilink-protocol.md` 实测表）

| # | 操作 | 记录 |
|---|---|---|
| T1 | 刷新二维码 3 次 + 绑定 | 成功/耗时 |
| T2 | 空闲 30 分钟 | 断连次数、重连耗时 |
| T3 | 让 agent 输出 2,000 字以上 | 分几段、顺序、是否丢段 |
| T4 | 1 分钟内连发 6/10/15 条 | 首次失败的条数 |
| T5 | 发言后 1h/6h/12h/24h 各主动推 1 条 | 首次失败的时间点 |
| T6 | `wechat_send_media` 发 png | 是否可查看 |
| T7 | 发 ≤5MB pdf | 是否可下载 |
| T8 | 发 ≤10MB mp4 | 可播放/报错码 |
| T9 | 语音：wav→silk 两种编码 | 可播放/错误码；失败即降级 |
| T10 | 手机发图片/文件/语音 | 模型拿到的路径/转写 |
| T11 | 设置页解绑再绑 / 模拟 -14 | 状态与恢复 |
| T12 | 重启 dsh | 游标/context_token 恢复，不重放 |

- [ ] 12 项都有结论；失败项提 issue 或写降级
- [ ] 验收报告：`docs/acceptance/<日期>.md`

## 5. 安全冒烟（公开产品必过）

- [ ] 日志里搜不到 token：`grep -RIn "bot_token\|Bearer" ~/.dsh/weixin/logs | head`（应为空）
- [ ] 危险操作触发审批：让 agent 在微信里执行 `rm` 类命令 → 收到 `/approve` 提示；60s 不回 → 被拒
- [ ] `/approve` 用错码 3 次 → 全部拒绝
- [ ] 陌生 peer（可选）消息不产生模型调用
- [ ] `wechat_send_media` 传 `/etc/passwd` → 被路径白名单拒绝

## 6. 回滚

```bash
cp ~/.dsh/profiles/web/cordis.patch.yml.bak-weixin-<时间戳> ~/.dsh/profiles/web/cordis.patch.yml
rm -rf ~/.dsh/profiles/web/plugins/dsh-weixin
systemctl --user restart dsh.service
```

- 账号状态保留在 `~/.dsh/weixin/`，重装后免扫码；彻底清理由用户确认后再删。

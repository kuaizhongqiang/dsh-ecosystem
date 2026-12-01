# 安装（bundle 形态）

```bash
# 检查是否已安装（不改文件）
node dsh-weixin/install/install.mjs --check

# 预览
node dsh-weixin/install/install.mjs --dry-run

# 安装到默认 web profile（会备份 package.json + pnpm install）
node dsh-weixin/install/install.mjs

# 指定 profile / 卸载
node dsh-weixin/install/install.mjs --profile web
node dsh-weixin/install/install.mjs --uninstall
```

安装脚本**不会重启 dsh**——重启会中断当前会话，由调用者决定时机。
安装后：重启 dsh → **插件 → 微信 → 连接** → 手机扫码（见 `docs/acceptance/SCAN-HOWTO.md`）。

回滚：`~/.dsh/profiles/web/package.json.bak-weixin-*` 拷回后 `pnpm install` 再重启。

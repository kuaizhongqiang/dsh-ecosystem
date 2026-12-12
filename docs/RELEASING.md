# RELEASING — 伞仓发布流程(全量 tag,自动化)

> **总则(2026-09-04 起)**:dsh-ecosystem 是 monorepo 唯一权威仓,发布 = **一个 tag 全量发布所有包**。
> tag `vX.Y.Z`(semver)→ 伞仓根 CI(`.github/workflows/release.yml`)并行构建并发布:
> dsh-launcher(portable+NSIS)、dsh-cli(Windows exe + Linux 单文件 + npm)、dsh-vscode(VSIX + Open VSX)、
> dsh-plugins(清单校验)。
> 原 5 源仓已并入并**归档只读**,不再逐仓发布。
>
> **2026-12-01 变更**:发布只包含伞仓自有组件(launcher / dsh-cli / dsh-vscode / 插件清单)。
> **不发布 dsh 本体,也不镜像上游桌面版**——需要 dsh 或桌面版请到官方上游下载(见下文
> 「不发布 dsh 本体与桌面版」)。

## 版本策略

- 伞仓统一 semver:**launcher / vscode / dsh-cli 三方**内部版本号与 tag 一致(CI 逐组件断言,不一致即失败)。
- 语义:生态大功能/破坏 → minor;修复 → patch。**只有单组件变更也整体 bump**(全量发布)。
- desktop **不参与**伞仓版本号:它的版本号就是**上游桌面版号**(资产名自带),与 tag 无关。
- 现状基线(2026-09-24 已发 v0.11.5):launcher / vscode / dsh-cli 同为 `0.11.5`;plugins 随伞仓提交,无独立号。
- 历史 tag(ecosystem-YYYY.MM、组件仓旧 tag)保留只读,不再使用。

## 发布前置

- [ ] 组件改动已按各自质量门验证(launcher:`npm run check`/`verify:m*`;vscode:`pnpm typecheck`/`pnpm test`;
      dsh-cli:`node dsh-cli/scripts/verify-cli.mjs`),并 `node scripts/verify-release.mjs`(伞仓根)通过
- [ ] **版本 bump**:`dsh-launcher/package.json`、`dsh-vscode/package.json`、`dsh-cli/package.json`
      → 目标版本(与将打的 tag 一致)
- [ ] **插件集更新**(若有):dsh-plugins/ 内容变更后,重算 7 包 `install.ps1` + `skills/install-skills.ps1`
      的 sha256,同步 `dsh-launcher/ecosystem.json` 与 `dsh-launcher/src/ecosystem.ts`(PACKAGES / DEFAULT_ECOSYSTEM);
      manifest `commit` 指向**包含该插件内容的伞仓提交**(两步提交:先提交内容取 sha,再提交把 commit 字段指过去)
- [ ] **harness 子模块 = 已验证官方 commit**(`git submodule status`);子模块只作为构建基线,不参与发布产物
- [ ] 工作树干净;凭证/运行时文件未入仓(红线 D2)

## 发布步骤

```powershell
# 1. 提交发布准备(含版本 bump 与清单同步)
git add -u . && git add .github scripts && git commit -m "release: prepare v0.8.0 (全量)"
git push origin main

# 2. 打 tag 并推送 → CI 自动触发
git tag -a v0.8.0 -m "dsh-ecosystem v0.8.0 — 全量发布"
git push origin v0.8.0

# 3. 盯 CI(本地 gh)
gh run watch --repo kuaizhongqiang/dsh-ecosystem
gh run list --repo kuaizhongqiang/dsh-ecosystem   # 失败 job 看日志:gh run view <id> --log
```

CI 行为:init job 重建该 tag 的 Release(幂等,先删同名 release 不动 tag)→
launcher / dsh-cli(Windows + Linux)/ vscode 并行产出并上传资产到该 Release;
vscode 在 `secrets.OVSX_PAT` 存在时同步发布 Open VSX;dsh-cli 在 `secrets.NPM_TOKEN` 存在时发布 npm;
plugins job 跑清单一致性校验(`node scripts/verify-release.mjs`)。

**鸿蒙 HAP job(`harmony-hap`)** 默认跳过:GitHub 托管 runner 没有 HarmonyOS SDK。启用方式(仓库变量,
不是 secrets):`HARMONY_HAP_BUILD=true`、`HARMONY_HAP_RUNNER`(self-hosted 标签)、`HARMONY_SDK_HOME`、
`HARMONY_HVIGOR`(hvigorw.bat 绝对路径)、`HARMONY_JAVA_HOME`(DevEco 自带 JBR)。job 会先断言
`AppScope/app.json5` 的 `versionName` 与 tag 一致,再构建并上传未签名 HAP;签名证书/信任链作为仓库
secrets 由维护者后续注入,不进仓、不写 tag/notes。

## 不发布 dsh 本体与桌面版

**结论**:伞仓 release 只放自有组件。**dsh 本体(deepseek-harness)与上游桌面版(`@deepseek-ai/dsh-desktop`)不在本仓发布、不镜像、不重打包**。

- 需要 dsh/桌面版:去官方上游渠道下载(`deepseek-harness` 仓库与官方下载站);本仓的子模块只锁构建基线。
- 历史资产:旧 tag 里曾有镜像的 `deepseek-harness-*-win-x64.exe`,保留只读,不再新增。
- 因此跳过 `desktop-mirror` job、`scripts/desktop-mirror.json` 与 `verify-release.mjs` 的镜像 pin 校验(2026-12-01 起移除)。

## 发布后

- [ ] Releases 页可见全部资产(launcher exe/setup、dshcli exe/Linux 单文件、vscode vsix);
      确认**没有** dsh 本体/桌面版资产;若开了 `HARMONY_HAP_BUILD`,确认 `dsh-harmony-*-unsigned.hap` 在列
- [ ] Open VSX 页面出现新版本(若配了 OVSX_PAT)
- [ ] 在 docs/WORKLOG.md 记「已发 vX.Y.Z」
- [ ] **长期观察**:Open VSX / npm 的发布历史(有无撤包、重发、dist-tag 漂移)

## 失败重跑

- 单 job 失败修复后:**先删 release 再整跑**(资产/版本唯一性):`gh release delete vX.Y.Z --yes`
  → 修复提交 push → 若 tag 需指向新 commit:删旧 tag 重打
  (`git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z` → 重打 → push)→ CI 全量重跑(init 幂等重建)。
- 不改版本小修重发同 tag 需谨慎:Open VSX 不接受重复版本(需 bump)。

## 组件发布矩阵

| 组件 | 产物 | 渠道 | 触发 |
|---|---|---|---|
| dsh-launcher | portable exe + NSIS setup | 伞仓 Release 资产 | tag v* |
| dsh-cli | `dshcli.exe` + `dshcli-linux-x64`(各带版本化副本) | 伞仓 Release 资产 + npm `@kuaizhongqiang/dsh-cli`(NPM_TOKEN) | tag v* |
| dsh-vscode | VSIX | 伞仓 Release 资产 + **Open VSX**(OVSX_PAT) | tag v* |
| dsh-plugins | 无独立产物(校验 + release notes) | 随 launcher 清单发布 | tag v* |
| dsh-harmony | 插件(清单 sha/commit)+ HAP(`dsh-harmony-vX.Y.Z-unsigned.hap`,签名由维护者 secrets 后续补齐) | 伞仓 Release 资产 | tag v*(HAP 需仓库变量 `HARMONY_HAP_BUILD=true` 且 runner 有 DevEco SDK) |
| deepseek-harness | 官方上游,不发布 | 子模块 bump(见 .AGENT.md) | 手动 |

## 不做什么

- 不向已归档源仓发布/推送(只读);不逐仓发版;
- **不发布 dsh 本体/桌面版**:不构建、不签名、不镜像、不重打包;它们归上游官方渠道;
- 不在伞仓建 PR 门禁(直接推 main 既定工作流);
- 不把凭证内容带进 tag / notes / 产物。

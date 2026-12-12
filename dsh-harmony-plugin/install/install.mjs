#!/usr/bin/env node
// dsh-harmony 安装器（bundle 形态）
//
//   node dsh-harmony-plugin/install/install.mjs            # 安装到 $DSH_HOME/profiles/web
//   node dsh-harmony-plugin/install/install.mjs --profile web
//   node dsh-harmony-plugin/install/install.mjs --check    # 只检查，不改文件
//   node dsh-harmony-plugin/install/install.mjs --dry-run
//   node dsh-harmony-plugin/install/install.mjs --uninstall
//   node dsh-harmony-plugin/install/install.mjs --dsh-home <dir>
//
// 做的事（幂等）：
//   1. 备份 profile package.json
//   2. dependencies["@kuaizhongqiang/dsh-harmony"] = "file:<repo>/dsh-harmony-plugin"
//   3. dsh.profile.bundles 追加 "@kuaizhongqiang/dsh-harmony"
//   4. profile 内优先 pnpm install，回退 npm install
// 不做：重启 dsh（由调用者决定；重启会中断当前会话）。

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(here, '..')
const PACKAGE = '@kuaizhongqiang/dsh-harmony'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}
const check = flag('check')
const dryRun = flag('dry-run')
const uninstall = flag('uninstall')
const profile = opt('profile', 'web')
const dshHome = opt('dsh-home', process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const profileDir = join(dshHome, 'profiles', profile)
const pkgPath = join(profileDir, 'package.json')

if (!existsSync(pkgPath)) {
  console.error(`找不到 profile：${pkgPath}（先启动过一次 dsh web 或指定 --profile）`)
  process.exit(2)
}
if (!existsSync(join(packageDir, 'package.json'))) {
  console.error(`找不到插件包：${packageDir}`)
  process.exit(2)
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const bundles = pkg.dsh?.profile?.bundles ?? []
const dep = pkg.dependencies?.[PACKAGE]
const hasBundle = bundles.includes(PACKAGE)

console.log(`dsh-home: ${dshHome}`)
console.log(`profile : ${profileDir}`)
console.log(`package : ${packageDir}`)
console.log(`已安装  : dependency=${dep ?? '无'} / bundle=${hasBundle}`)

if (check) {
  process.exit(dep && hasBundle ? 0 : 1)
}
if (dryRun) {
  console.log(`[dry-run] ${uninstall ? '移除' : '写入'} dependency 与 bundles，然后运行 pnpm install`)
  process.exit(0)
}

const backup = `${pkgPath}.bak-harmony-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`
copyFileSync(pkgPath, backup)
console.log(`备份    : ${backup}`)

const next = JSON.parse(JSON.stringify(pkg))
next.dependencies = next.dependencies ?? {}
next.dsh = next.dsh ?? {}
next.dsh.profile = next.dsh.profile ?? {}
const nextBundles = new Set(next.dsh.profile.bundles ?? [])

if (uninstall) {
  delete next.dependencies[PACKAGE]
  nextBundles.delete(PACKAGE)
} else {
  next.dependencies[PACKAGE] = `file:${packageDir}`
  nextBundles.add(PACKAGE)
}
next.dsh.profile.bundles = [...nextBundles]
writeFileSync(pkgPath, `${JSON.stringify(next, null, 2)}\n`)
console.log(`${uninstall ? '移除' : '写入'} package.json 完成`)

function installDependencies() {
  // Windows: `npm`/`pnpm` resolve to .ps1/.cmd shims, which `execFileSync`
  // cannot spawn without a shell; try the .cmd names first.
  const win = process.platform === 'win32'
  const attempts = win
    ? [
        ['pnpm.cmd', ['install', '--reporter=silent']],
        ['pnpm', ['install', '--reporter=silent']],
        ['npm.cmd', ['install', '--no-audit', '--no-fund']],
        ['npm', ['install', '--no-audit', '--no-fund']],
      ]
    : [
        ['pnpm', ['install', '--reporter=silent']],
        ['npm', ['install', '--no-audit', '--no-fund']],
      ]
  let lastError
  for (const [bin, args] of attempts) {
    try {
      execFileSync(bin, args, { cwd: profileDir, stdio: 'inherit', timeout: 600_000, shell: win })
      console.log(`${bin} install 完成`)
      return
    } catch (error) {
      lastError = error
      if (error?.code === 'ENOENT') {
        console.log(`${bin} 不可用，尝试下一个包管理器`)
        continue
      }
      break
    }
  }
  throw lastError ?? new Error('依赖安装失败')
}

try {
  installDependencies()
} catch (error) {
  console.error(`依赖安装失败：${error?.message ?? error}`)
  console.error(`可手动在 ${profileDir} 运行 pnpm install（或 npm install）；回滚用 ${backup}`)
  process.exit(1)
}

// 插件页的「扫码绑定」直接 spawn bin/harmony-cli.mjs；POSIX 上没有可执行位就是 EACCES，
// 配对会瞬间失败、二维码永远不出现（issue #118）。npm/pnpm 保留 package.json 的 bin 权限，
// 但本地 `file:` 安装与手工拷贝都可能丢位，这里补一次幂等 chmod。
if (process.platform !== 'win32' && !uninstall) {
  const cli = join(profileDir, 'node_modules', '@kuaizhongqiang', 'dsh-harmony', 'bin', 'harmony-cli.mjs')
  try {
    if (existsSync(cli)) {
      chmodSync(cli, 0o755)
      console.log(`已确保可执行位：${cli}`)
    }
  } catch (error) {
    console.warn(`警告：无法设置 ${cli} 的可执行位（${error?.message ?? error}）；卡片出码会失败`)
  }
}

console.log('')
console.log(uninstall ? '已卸载。重启 dsh 生效。' : '安装完成。下一步：')
console.log('  1. 重启 dsh（launcher_restart 或等价手段）')
console.log('  2. 打开 插件 → 鸿蒙 → 扫码绑定，用鸿蒙 App 扫二维码')
console.log('  3. 出码需要对外基地址与 dsh 启动凭据：harmony-cli pair --base-url https://<域名> --token <dsh 启动凭据>')

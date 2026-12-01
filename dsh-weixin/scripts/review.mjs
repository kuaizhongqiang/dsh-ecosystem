#!/usr/bin/env node
// PR 审阅辅助：对一条分支做「范围 + 密钥 + 测试」三项检查。
// 用法：node dsh-weixin/scripts/review.mjs <branch> [base=main]
// 只读：在临时 worktree 里跑，不动当前工作区。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [branch, base = 'main'] = process.argv.slice(2)
if (!branch) {
  console.error('usage: node dsh-weixin/scripts/review.mjs <branch> [base]')
  process.exit(2)
}
const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
const dir = mkdtempSync(join(tmpdir(), 'weixin-review-'))

let failed = false
const fail = (msg) => { failed = true; console.error('✖', msg) }
const ok = (msg) => console.log('✔', msg)

try {
  git('worktree', 'add', '--detach', dir, branch)
  const diff = git('diff', '--name-status', `${base}...${branch}`)
  const files = diff.trim().split('\n').filter(Boolean)

  // 1. 范围
  const allowed = files.filter((line) => {
    const path = line.split('\t')[1] ?? ''
    return path.startsWith('dsh-weixin/') || path === 'docs/WORKLOG.md'
  })
  const outside = files.filter((line) => !allowed.includes(line))
  if (outside.length) fail(`越界文件：\n  ${outside.join('\n  ')}`)
  else ok(`范围：${files.length} 个文件全部在 dsh-weixin/（含 WORKLOG）内`)

  // 2. 密钥（只看 src/，示例与 fixture 不算）
  const grep = spawnSync('git', ['-C', dir, 'grep', '-nE',
    'Bearer [A-Za-z0-9_-]{20,}|bot_token\\s*[:=]\\s*["\\x27][A-Za-z0-9_-]{20,}',
    '--', 'dsh-weixin/packages/dsh-weixin/src'], { encoding: 'utf8' })
  const secrets = (grep.status === 0 ? grep.stdout : '').trim().split('\n').filter(Boolean)
  if (grep.status !== 0 && grep.status !== 1) fail('密钥扫描执行失败：' + (grep.stderr ?? ''))
  else if (secrets.length) fail(`疑似密钥字面量：\n  ${secrets.join('\n  ')}`)
  else ok('密钥扫描：src/ 内未发现 Bearer token / bot_token 字面量')

  // 3. 测试（有 package.json 就跑 pnpm，否则 node --test）
  const pkgDir = join(dir, 'dsh-weixin/packages/dsh-weixin')
  try {
    const out = execFileSync('node', ['--test'], { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 })
    ok('测试：node --test\n' + out.trim().split('\n').slice(-4).join('\n'))
  } catch (err) {
    const out = `${err.stdout ?? ''}${err.stderr ?? ''}`
    fail('测试失败：\n' + out.split('\n').slice(-12).join('\n'))
  }
} finally {
  try { git('worktree', 'remove', '--force', dir) } catch { rmSync(dir, { recursive: true, force: true }) }
}
process.exit(failed ? 1 : 0)

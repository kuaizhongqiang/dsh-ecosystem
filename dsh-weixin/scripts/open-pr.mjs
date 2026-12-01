#!/usr/bin/env node
// 运维工具：把某个 superagent worktree 的成果提交、推分支、开 PR，并在 issue 里留链接。
// 用于 worker 在 push 阶段卡住（网络）或忘记交付时，由维护者接管。
//
// 用法：
//   GITHUB_TOKEN=... node dsh-weixin/scripts/open-pr.mjs \
//     --worktree /home/kuai/src/superagent-tickets/xxx \
//     --issue 70 --title "feat(dsh-weixin): 会话桥（#70）" \
//     --body /tmp/pr-body.md [--base main] [--dry-run] [--message-file /tmp/msg.txt]
//
// 凭据：优先 GITHUB_TOKEN；否则读 $DSH_HOME/.credentials.yaml 的 refs.GITHUB_TOKEN（不打印）。

import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const flag = (name) => argv.includes(`--${name}`)

const worktree = arg('worktree')
const issue = arg('issue')
const title = arg('title')
const bodyFile = arg('body')
const base = arg('base', 'main')
const dryRun = flag('dry-run')
const messageFile = arg('message-file')
if (!worktree || !issue || !title) {
  console.error('需要 --worktree、--issue、--title')
  process.exit(2)
}
if (!existsSync(join(worktree, '.git'))) {
  console.error(`不是 git worktree：${worktree}`)
  process.exit(2)
}

const token = process.env.GITHUB_TOKEN ?? credentialFromFile()
if (!token && !dryRun) {
  console.error('缺少 GITHUB_TOKEN（env 或 $DSH_HOME/.credentials.yaml refs.GITHUB_TOKEN）')
  process.exit(2)
}
function credentialFromFile() {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    const m = text.match(/^\s*GITHUB_TOKEN:\s*(.+)$/m)
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined
  } catch {
    return undefined
  }
}

const git = (...args) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim()
const repo = git('remote', 'get-url', 'origin').trim().replace(/^https:\/\/[^@]*@/, 'https://').replace(/\.git$/, '')
const slug = repo.replace(/^https:\/\/github\.com\//, '')

async function api(path, method = 'GET', data) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'dsh-weixin-maintainer',
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`)
  return text === '' ? {} : JSON.parse(text)
}

const status = git('status', '--porcelain')
if (status.trim() !== '') {
  const message = messageFile && existsSync(messageFile) ? readFileSync(messageFile, 'utf8').trim() : title
  if (dryRun) console.log(`[dry-run] git add -A && commit -m ${JSON.stringify(message.slice(0, 60))}`)
  else {
    git('add', '-A')
    git('-c', 'user.name=KzqBotByDSHSuperAgent', '-c', 'user.email=noreply@kuaizhongqiang', 'commit', '-q', '-m', message)
  }
} else {
  console.log('工作区已干净，直接交付现有提交')
}
const headSha = dryRun ? git('rev-parse', 'HEAD').trim() : git('rev-parse', 'HEAD').trim()
console.log('branch', branch, 'head', headSha.slice(0, 8), 'repo', slug)

const body = bodyFile && existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : `Closes #${issue}`
if (dryRun) {
  console.log(`[dry-run] push ${branch} → ${slug}`)
  console.log(`[dry-run] PR ${base} ← ${branch}: ${title}`)
  console.log(`[dry-run] comment on #${issue}`)
  process.exit(0)
}

const pushUrl = `https://x-access-token:${token}@github.com/${slug}.git`
execFileSync('git', ['-C', worktree, '-c', 'credential.helper=', 'push', pushUrl, `HEAD:refs/heads/${branch}`], {
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 120_000,
})

const open = await api(`/repos/${slug}/pulls?state=open&head=kuaizhongqiang:${encodeURIComponent(branch)}`)
if (open.length > 0) {
  console.log('PR 已存在：', open[0].html_url)
} else {
  const pr = await api(`/repos/${slug}/pulls`, 'POST', { title, head: branch, base, body })
  console.log('PR 已创建：', pr.html_url)
  await api(`/repos/${slug}/issues/${issue}/comments`, 'POST', {
    body: `维护者交付记录：成果已推分支 \`${branch}\` 并开 PR ${pr.html_url}（head ${headSha.slice(0, 8)}）。`,
  })
}

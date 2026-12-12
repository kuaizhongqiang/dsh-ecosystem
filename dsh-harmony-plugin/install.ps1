# dsh-harmony-plugin —— launcher 入口（Windows）。
#
# launcher（dsh-launcher pull）约定：包目录下必须有 install.ps1，且清单声明其 sha256。
# 这里只做一层薄包装：找到 node，调用 install/install.mjs（bundle 安装 + pnpm/npm install），
# 把退出码原样返回。
#
# 手动等价命令：node dsh-harmony-plugin/install/install.mjs [--check|--uninstall]
$ErrorActionPreference = 'Stop'

$installer = Join-Path $PSScriptRoot 'install\install.mjs'
if (-not (Test-Path $installer)) {
  Write-Host "ERROR: 找不到 $installer（包不完整？）" -ForegroundColor Red
  exit 1
}

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
  Write-Host "ERROR: 未找到 node（dsh 需要 Node ^22.19 || >=24）" -ForegroundColor Red
  exit 1
}

Write-Host "dsh-harmony: 使用 $($node.Source) 运行安装器……" -ForegroundColor Cyan
& $node.Source $installer @args
$code = $LASTEXITCODE
if ($code -ne 0) {
  Write-Host "dsh-harmony: 安装器退出码 $code" -ForegroundColor Red
  exit $code
}

Write-Host "dsh-harmony: 安装完成。重启 dsh 后到「插件 → 鸿蒙」扫码绑定。" -ForegroundColor Green

# 后台常驻启动：脱离当前终端/会话，输出写 logs/，崩了能看栈。
# 用法：pwsh -File scripts/start-bg.ps1 [-Port 8899] [-Force]
param(
  [int]$Port = 8899,
  [switch]$Force,
  [string]$AdminPassword = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$pidFile = Join-Path $logs 'server.pid'
$outLog = Join-Path $logs 'server.out.log'
$errLog = Join-Path $logs 'server.err.log'

function Test-Port([int]$p) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', $p)
    $c.Close()
    return $true
  } catch { return $false }
}

if (Test-Port $Port) {
  if (-not $Force) {
    Write-Host "端口 $Port 已经有服务在跑；要重启加 -Force" -ForegroundColor Yellow
    exit 0
  }
  if (Test-Path $pidFile) {
    $old = (Get-Content $pidFile -Raw).Trim()
    if ($old) { Stop-Process -Id $old -Force -ErrorAction SilentlyContinue }
  }
  Start-Sleep -Milliseconds 800
}

$env:PORT = "$Port"
$env:LOG_FILE = $outLog
if ($AdminPassword) { $env:ADMIN_PASSWORD = $AdminPassword }

# 用 UseShellExecute + Hidden：不重定向管道（PS5.1 的重定向会踩 HTTP_PROXY/http_proxy 重名崩溃），
# 日志由服务自己按 LOG_FILE 落盘。
$node = (Get-Command node).Source
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $node
$psi.Arguments = "`"$($root)\src\server.js`""
$psi.WorkingDirectory = $root
$psi.UseShellExecute = $true
$psi.WindowStyle = 'Hidden'
$proc = [System.Diagnostics.Process]::Start($psi)

$proc.Id | Set-Content $pidFile -NoNewline
Write-Host "已启动 PID $($proc.Id) → 日志 $outLog"

# 等就绪
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 400
  if (Test-Port $Port) {
    try {
      $r = Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 3
      Write-Host "就绪：http://127.0.0.1:$Port/ （账号 $($r.accounts) 个，uptime $($r.uptime)s）" -ForegroundColor Green
      exit 0
    } catch { }
  }
  if ($proc.HasExited) {
    Write-Host "进程已退出（code $($proc.ExitCode)），看日志：" -ForegroundColor Red
    Get-Content $outLog -Tail 30 -ErrorAction SilentlyContinue
    exit 1
  }
}
Write-Host "已启动但 30s 内没监听上端口，自己看一眼 logs/" -ForegroundColor Yellow
exit 1

# 停掉 start-bg.ps1 起的那个进程
param([int]$Port = 8899)
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root 'logs/server.pid'
if (Test-Path $pidFile) {
  $p = (Get-Content $pidFile -Raw).Trim()
  if ($p) {
    Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
    Write-Host "已停止 PID $p"
  }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
} else {
  Write-Host "没有 logs/server.pid，尝试按端口找进程"
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
    Write-Host "已停止占用 $Port 的 PID $($conn.OwningProcess)"
  } else {
    Write-Host "端口 $Port 上没在监听"
  }
}

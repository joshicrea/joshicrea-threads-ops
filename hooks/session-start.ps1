# SessionStart hook for joshicrea-threads-ops for Windows PowerShell
# プラグインの CLAUDE.md をセッションのコンテキストへ注入し、本体サーバーの生死とセットアップ状況を1行添える。
# このファイルは UTF-8 BOM 付きで保存すること。BOM が無いと Windows PowerShell 5.1 は CP932 として読み、日本語が壊れる。

$ErrorActionPreference = "Stop"

$ScriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginRoot = Split-Path -Parent $ScriptDir
$ClaudeMd   = Join-Path $PluginRoot "CLAUDE.md"
$BaseDir    = Join-Path $env:USERPROFILE ".claude\threads-ops"
$ErrorLog   = Join-Path $BaseDir "logs\hook_errors.log"

function Write-HookError {
    param([string]$Message)
    try {
        $dir = Split-Path -Parent $ErrorLog
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
        Add-Content -Path $ErrorLog -Value "$stamp session-start.ps1: $Message" -Encoding UTF8
    } catch { }
}

if (-not (Test-Path $ClaudeMd)) {
    Write-HookError "CLAUDE.md が見つかりません: $ClaudeMd"
    exit 0
}

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    $content = [System.IO.File]::ReadAllText($ClaudeMd, $utf8NoBom)
} catch {
    Write-HookError "CLAUDE.md の読み込みに失敗しました: $_"
    exit 0
}

# 本体の生死（2秒で諦める）。401 はアクセスキー付きで動いている状態
# ポートは既定 4173。THREADS_PORT が数字なら、その番号を見る(試験と、別の番号で動かしている人のため)
# 時間切れでも、そのポートに待ち受けが無ければ「停止中」（混んだPCでは閉じたポートへの接続も2秒を超える・12-08 実測）
function Test-ThreadsListening([string]$p) {
    try { return [bool]([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq [int]$p } | Select-Object -First 1) } catch { return $true }
}
$Port = if ($env:THREADS_PORT -match '^\d{2,5}$') { $env:THREADS_PORT } else { "4173" }
$serverLine = "本体サーバー: 停止中（threads_status を呼ぶと本体を自動で起動する。それでもつながらなければ PC の再起動を案内する。起動.cmd は案内しない）"
try {
    $req = [System.Net.WebRequest]::Create("http://127.0.0.1:$Port/api/state")
    $req.Timeout = 2000
    $req.Headers.Add("x-threads-ops", "1")
    try {
        $res = $req.GetResponse()
        $res.Close()
        $serverLine = "本体サーバー: 稼働中（http://localhost:${Port}）"
    } catch [System.Net.WebException] {
        $r = $_.Exception.Response
        # 待ち受けはあるのに答えない（固まり・混雑）は「停止」と分けて伝える。5分ごとの確認が数分で起動し直す
        if ($r -and [int]$r.StatusCode -eq 401) { $serverLine = "本体サーバー: 稼働中（アクセスキー付き・http://localhost:${Port}）" } elseif ($_.Exception.Status -eq [System.Net.WebExceptionStatus]::Timeout -and (Test-ThreadsListening $Port)) { $serverLine = "本体サーバー: 応答なし（固まっているか混んでいる。10〜15分ほどで自動で起動し直すので、少し待ってから確かめる。起動.cmd は押さなくてよい）" }
    }
} catch { }
# 動いていないとき: 見張り役の最後の記録が「ポートを別のプログラムが使っているので起こし直さなかった」なら、そう伝える(30分以内の記録だけ)
if ($serverLine -notmatch "稼働中") {
    try {
        $wdLog = Join-Path $BaseDir "data\watchdog.log"
        if (Test-Path $wdLog) {
            $lastLine = Get-Content -LiteralPath $wdLog -Tail 1 -Encoding UTF8
            $last = $lastLine | ConvertFrom-Json
            $age = ((Get-Date).ToUniversalTime() - ([DateTime]::Parse($last.at)).ToUniversalTime()).TotalMinutes
            if ($last.by -eq "restart-win" -and ($last.reason -eq "port-owned-by-other" -or $last.reason -eq "port-still-busy") -and $age -lt 30) {
                $serverLine = "本体サーバー: 起動できていない（ポート${Port}を別のプログラムが使っている。利用者に PC の再起動を案内し、直らなければ最近入れたソフトを確かめてもらう）"
            }
        }
    } catch { }
}

# 接続に使う node の場所（インストーラーがフルパスを書く）が今もあるか。Node.js を入れ直すと消えることがある
try {
    $mcpPath = Join-Path $PluginRoot ".mcp.json"
    if (Test-Path $mcpPath) {
        $mcpCmd = ([System.IO.File]::ReadAllText($mcpPath, (New-Object System.Text.UTF8Encoding $false)) | ConvertFrom-Json).mcpServers."threads-ops".command
        if ($mcpCmd -and ($mcpCmd -match '[\\/]') -and -not (Test-Path $mcpCmd)) {
            $serverLine += " ／ 注意: 接続に使う Node.js が見つかりません（$mcpCmd）。利用者に、インストールの1行をもう一度貼ってもらうと直る"
        }
    }
} catch { }

# セットアップ状況（db.json の発信者情報があるか）
$setupLine = "初回セットアップ: 未（スキル threads-setup を始める）"
try {
    $dbPath = Join-Path $BaseDir "data\db.json"
    if (Test-Path $dbPath) {
        $db = [System.IO.File]::ReadAllText($dbPath, $utf8NoBom) | ConvertFrom-Json
        if ($db.settings -and $db.settings.brandName) { $setupLine = "初回セットアップ: 済（発信者: " + $db.settings.brandName + "）" }
    }
} catch { }

$sessionContext = "Threads運用アシスタント（joshicrea-threads-ops プラグイン）の案内です。利用者が Threads の運用やこのツールのことを頼んだときに使ってください。それ以外の作業では使わなくてかまいません。`n`n$content`n`n[今の状態] $serverLine ／ $setupLine"

$payload = [PSCustomObject]@{
    hookSpecificOutput = [PSCustomObject]@{
        hookEventName     = "SessionStart"
        additionalContext = $sessionContext
    }
}

$json = $payload | ConvertTo-Json -Depth 10 -Compress
$stdout = [Console]::OpenStandardOutput()
$bytes = $utf8NoBom.GetBytes($json)
$stdout.Write($bytes, 0, $bytes.Length)
$stdout.Flush()
exit 0

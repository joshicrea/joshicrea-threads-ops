# Threads運用アシスタント プラグイン インストールスクリプト for Windows
# 対象: PowerShell 5.1 以上。Claude Code のチャットか PowerShell に、マニュアルの1行を貼って実行する
#
# このファイルは入口だけを受け持つ。Node.js を確かめて無ければ入れ、本体の ZIP を取ってきて展開し、
# 残りの配置・登録・自動起動・起動・検証は Node.js の install-win.mjs が行う。
# ウイルス対策ソフトは PowerShell のスクリプトの中身を読んで止めることがあるため、ここには最小限の処理だけを置く。
# 2026-12-07 に McAfee が旧版のスクリプトを止めた。
#
# 検証用: -LocalSource に手元のフォルダを渡すと、GitHub からではなく手元のフォルダから入れる。
# サロン版: -Salon か環境変数 THREADS_SALON=1 を付けると、データの置き場にサロン版の印 salon-edition を置く。
param([string]$LocalSource = "", [switch]$Salon)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# TLS 1.2 を明示的に有効化 for Windows PowerShell 5.1
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

Write-Host ""
Write-Host "Threads運用アシスタントをインストールしています..."
Write-Host ""

$Repo     = "joshicrea/joshicrea-threads-ops"
$CacheDir = [IO.Path]::Combine($env:USERPROFILE, ".claude", "plugins", "cache", "joshicrea", "joshicrea-threads-ops")

# --- 1. Node.js を確認。無ければ winget で入れる ---
function Get-NodeMajor {
    try {
        $v = (& node -v 2>$null)
        if ($v -match "^v(\d+)") { return [int]$Matches[1] }
    } catch {}
    return 0
}
$nodeMajor = Get-NodeMajor
if ($nodeMajor -lt 20) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Host "Node.js が見つからず、winget も使えません。Microsoft Storeで「アプリ インストーラー」を更新するか、https://nodejs.org から LTS 版を入れてから、もう一度実行してください:"
        Write-Host "https://www.microsoft.com/p/app-installer/9nblggh4nns1"
        exit 1
    }
    Write-Host "Node.js を入れています。1〜3分かかります。「このアプリがデバイスに変更を加えることを許可しますか」と出たら「はい」を押してください..."
    & winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { Write-Host "winget が終了コード $LASTEXITCODE を返しました。管理者の許可が要る、またはネットワーク制限の可能性があります" }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    $nodeMajor = Get-NodeMajor
    if ($nodeMajor -lt 20) {
        Write-Host "Node.js の導入を確認できませんでした。管理者の許可で止めた場合は「はい」を押してもう一度。直らなければ https://nodejs.org から LTS 版を入れてから、もう一度実行してください。"
        exit 1
    }
}
$nodeExe = (Get-Command node).Source

# --- 2. 本体を取ってきて展開する ---
if ($LocalSource) {
    $Installer = [IO.Path]::Combine($LocalSource, "install-win.mjs")
    $passArgs = @("--local-source", $LocalSource)
} else {
    try {
        $commitInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/commits/master" -Headers @{"User-Agent"="joshicrea-install"} -UseBasicParsing
        $fullSha = $commitInfo.sha
        $shortSha = $fullSha.Substring(0, 12)
    } catch {
        Write-Host "GitHubへの接続に失敗しました。インターネット接続を確認してください。"
        exit 1
    }
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    $InstallPath = [IO.Path]::Combine($CacheDir, $shortSha)
    if (Test-Path ([IO.Path]::Combine($InstallPath, "install-win.mjs"))) {
        Write-Host "最新版はダウンロード済みです ($shortSha)"
    } else {
        $TempDir = [IO.Path]::GetTempPath()
        $ZipPath = [IO.Path]::Combine($TempDir, "joshicrea-threads-ops.zip")
        $ExtTemp = [IO.Path]::Combine($TempDir, "joshicrea-threads-ops-extract-$shortSha")
        try {
            Invoke-WebRequest -Uri "https://github.com/$Repo/archive/refs/heads/master.zip" -OutFile $ZipPath -UseBasicParsing
        } catch {
            Write-Host "ダウンロードに失敗しました: $_"
            exit 1
        }
        if (Test-Path $ExtTemp) { Remove-Item $ExtTemp -Recurse -Force }
        if (Test-Path $InstallPath) { Remove-Item $InstallPath -Recurse -Force }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $ExtTemp, [System.Text.Encoding]::UTF8)
        $ExtractedFolder = Get-ChildItem $ExtTemp | Select-Object -First 1
        Move-Item $ExtractedFolder.FullName $InstallPath -Force
        Remove-Item $ExtTemp -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue
        Write-Host "ダウンロード完了 ($shortSha)"
    }
    $Installer = [IO.Path]::Combine($InstallPath, "install-win.mjs")
    $passArgs = @("--install-path", $InstallPath, "--sha", $shortSha, "--full-sha", $fullSha)
}
if ($Salon) { $passArgs += "--salon" }
if (-not (Test-Path $Installer)) {
    Write-Host "インストーラーの本体が見つかりません: $Installer"
    exit 1
}

# --- 3. 残りは Node.js のインストーラーが行う ---
& $nodeExe $Installer @passArgs
exit $LASTEXITCODE

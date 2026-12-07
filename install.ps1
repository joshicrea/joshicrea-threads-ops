# Threads運用アシスタント プラグイン インストールスクリプト for Windows
# 対象: PowerShell 5.1 以上。Claude Code のチャットか PowerShell に、マニュアルの1行を貼って実行する
#
# このファイルは入口だけを受け持つ。Node.js を確かめて無ければ入れ、本体の ZIP を取ってきて展開し、
# 残りの配置・登録・自動起動・起動・検証は Node.js の install-win.mjs が行う。
# ウイルス対策ソフトは PowerShell のスクリプトの中身を読んで止めることがあるため、ここには最小限の処理だけを置く。
# 2026-12-07 に McAfee が旧版のスクリプトを止めた。
# 画面に出したことは install.log にも残す。失敗したときは、このファイルを送ってもらえば原因が分かる。
#
# 検証用: -LocalSource に手元のフォルダを渡すと、GitHub からではなく手元のフォルダから入れる。
# サロン版: -Salon か環境変数 THREADS_SALON=1 を付けると、データの置き場にサロン版の印 salon-edition を置く。
param([string]$LocalSource = "", [switch]$Salon)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# TLS 1.2 を明示的に有効化 for Windows PowerShell 5.1
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$Repo     = "joshicrea/joshicrea-threads-ops"
$CacheDir = [IO.Path]::Combine($env:USERPROFILE, ".claude", "plugins", "cache", "joshicrea", "joshicrea-threads-ops")
$LogDir   = [IO.Path]::Combine($env:USERPROFILE, ".claude", "threads-ops")
$LogFile  = [IO.Path]::Combine($LogDir, "install.log")
try { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null } catch {}

function Say([string]$m = "") {
    Write-Host $m
    try { [IO.File]::AppendAllText($LogFile, $m + "`r`n", (New-Object System.Text.UTF8Encoding $false)) } catch {}
}
function Fail([string]$m) {
    Say $m
    Say ""
    Say "直らないときは、次のファイルを提供元に送ってください。何が起きたかの記録で、合言葉やキーは入っていません:"
    Say "  $LogFile"
    exit 1
}

try { [IO.File]::AppendAllText($LogFile, "--- install.ps1 " + (Get-Date -Format "o") + " ps=" + $PSVersionTable.PSVersion + " os=" + [Environment]::OSVersion.Version + " lang=" + $ExecutionContext.SessionState.LanguageMode + "`r`n", (New-Object System.Text.UTF8Encoding $false)) } catch {}

Say ""
Say "Threads運用アシスタントをインストールしています..."
Say ""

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
        Say "Node.js が見つからず、winget も使えません。Microsoft Storeで「アプリ インストーラー」を更新するか、https://nodejs.org から LTS 版を入れてから、もう一度実行してください:"
        Fail "https://www.microsoft.com/p/app-installer/9nblggh4nns1"
    }
    Say "Node.js を入れています。1〜3分かかります。「このアプリがデバイスに変更を加えることを許可しますか」と出たら「はい」を押してください..."
    & winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { Say "winget が終了コード $LASTEXITCODE を返しました。管理者の許可が要る、またはネットワーク制限の可能性があります" }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    $nodeMajor = Get-NodeMajor
    if ($nodeMajor -lt 20) {
        Fail "Node.js の導入を確認できませんでした。管理者の許可で止めた場合は「はい」を押してもう一度。直らなければ https://nodejs.org から LTS 版を入れてから、もう一度実行してください。"
    }
}
$nodeExe = (Get-Command node).Source
Say "Node.js: v$nodeMajor"

# --- 2. 本体を取ってきて展開する ---
if ($LocalSource) {
    $Installer = [IO.Path]::Combine($LocalSource, "install-win.mjs")
    $passArgs = @("--local-source", $LocalSource)
} else {
    # 版の確認が失敗しても、ZIP は取れることがある。止めずに、日時を版の名前にして続ける
    try {
        $commitInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/commits/master" -Headers @{"User-Agent"="joshicrea-install"} -UseBasicParsing
        $fullSha = $commitInfo.sha
        $shortSha = $fullSha.Substring(0, 12)
    } catch {
        Say "版の確認ができませんでした。このまま本体の取得を試みます: $($_.Exception.Message)"
        $shortSha = "zip-" + (Get-Date -Format "yyyyMMddHHmmss")
        $fullSha = $shortSha
    }
    New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
    $InstallPath = [IO.Path]::Combine($CacheDir, $shortSha)
    if (Test-Path ([IO.Path]::Combine($InstallPath, "install-win.mjs"))) {
        Say "最新版はダウンロード済みです ($shortSha)"
    } else {
        $TempDir = [IO.Path]::GetTempPath()
        $ZipPath = [IO.Path]::Combine($TempDir, "joshicrea-threads-ops.zip")
        $ExtTemp = [IO.Path]::Combine($TempDir, "joshicrea-threads-ops-extract-$shortSha")
        try {
            Invoke-WebRequest -Uri "https://github.com/$Repo/archive/refs/heads/master.zip" -OutFile $ZipPath -UseBasicParsing
        } catch {
            Fail "本体のダウンロードに失敗しました。インターネットにつながっているか、会社や学校のネットワークで GitHub が止められていないかを確かめてください。原因の原文: $($_.Exception.Message)"
        }
        try {
            if (Test-Path $ExtTemp) { Remove-Item $ExtTemp -Recurse -Force }
            if (Test-Path $InstallPath) { Remove-Item $InstallPath -Recurse -Force }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $ExtTemp, [System.Text.Encoding]::UTF8)
            $ExtractedFolder = Get-ChildItem $ExtTemp | Select-Object -First 1
            Move-Item $ExtractedFolder.FullName $InstallPath -Force
        } catch {
            Remove-Item $ExtTemp -Recurse -Force -ErrorAction SilentlyContinue
            Fail "ダウンロードした本体を展開できませんでした。ウイルス対策ソフトが取り除いたか、空き容量が足りない可能性があります。原因の原文: $($_.Exception.Message)"
        }
        Remove-Item $ExtTemp -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue
        Say "ダウンロード完了 ($shortSha)"
    }
    $Installer = [IO.Path]::Combine($InstallPath, "install-win.mjs")
    $passArgs = @("--install-path", $InstallPath, "--sha", $shortSha, "--full-sha", $fullSha)
}
if ($Salon) { $passArgs += "--salon" }
if (-not (Test-Path $Installer)) {
    Fail "インストーラーの本体が見つかりません。ウイルス対策ソフトが取り除いた可能性があります: $Installer"
}

# --- 3. 残りは Node.js のインストーラーが行う ---
& $nodeExe $Installer @passArgs
exit $LASTEXITCODE

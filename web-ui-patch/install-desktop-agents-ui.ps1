<#
.SYNOPSIS
    为 AgentChatBus 群聊页面安装/校验/回滚「桌面版（Desktop Agents）+ CLI 双选」前端补丁。
.DESCRIPTION
    使用独立标记与独立静态资源目录（<web-ui>\desktop-agents-ui\），与 DSH 头像补丁完全隔离，互不干扰。
    支持 -VerifyOnly 校验与 -Rollback 一键无损回滚。
#>
[CmdletBinding()]
param(
    [string]$WebUiRoot = '',
    [string]$BusDataRoot = (Join-Path $env:LOCALAPPDATA 'AgentChatBus-pilot'),
    [switch]$Rollback,
    [switch]$VerifyOnly,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$sourceJs = Join-Path $here 'desktop-agents-patch.js'
$approvalSource = Join-Path $here 'approval-ui.mjs'
$beginMarker = '<!-- ACB-DESKTOP-AGENTS-PATCH:START -->'
$endMarker = '<!-- ACB-DESKTOP-AGENTS-PATCH:END -->'
$patchRegex = [regex]('(?s)' + [regex]::Escape($beginMarker) + '.*?' + [regex]::Escape($endMarker))
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Write-Step {
    param([string]$Message)
    if (-not $Quiet) { Write-Output $Message }
}

function Get-FileSha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Resolve-WebUiRoot {
    if (-not [string]::IsNullOrWhiteSpace($WebUiRoot)) {
        $explicit = [System.IO.Path]::GetFullPath($WebUiRoot)
        if (-not (Test-Path -LiteralPath (Join-Path $explicit 'index.html'))) {
            throw "指定的 WebUiRoot 下没有 index.html: $explicit"
        }
        return $explicit.TrimEnd('\', '/')
    }

    $candidates = @()
    foreach ($dir in @(Get-ChildItem -LiteralPath $BusDataRoot -Directory -Filter 'release-*' -ErrorAction SilentlyContinue)) {
        $ui = Join-Path $dir.FullName 'extension\resources\web-ui'
        if (Test-Path -LiteralPath (Join-Path $ui 'index.html')) {
            $version = [version]'0.0'
            try { $version = [version]($dir.Name -replace '^release-', '') } catch {}
            $candidates += [pscustomobject]@{ Root = $ui; Version = $version }
        }
    }
    if ($candidates.Count -eq 0) {
        throw "未在 $BusDataRoot 下找到 AgentChatBus 的 web-ui\index.html"
    }
    return (($candidates | Sort-Object Version -Descending | Select-Object -First 1).Root)
}

# 只修补已核实的 0.2.46 原始文件，跳过其他版本及本地定制副本。
function Sync-ThreadModalCompatibility {
    param([string]$Root)
    $modalPath = Join-Path $Root 'js\shared-modals.js'
    if (-not (Test-Path -LiteralPath $modalPath)) { return }

    $preview = 'adapter === "claude" && mode === "direct"'
    $fixedPreview = 'config.adapter === "claude" && config.mode === "direct" /* ACB-DESKTOP-PREVIEW */'
    $models = 'const modelInputs = Array.from(document.querySelectorAll(''[data-field="model"]''));'
    $fixedModels = 'const modelInputs = getThreadLaunchMode() === "thread_with_agent" ? Array.from(document.querySelectorAll(''[data-field="model"]'')) : []; /* ACB-DESKTOP-MODELS */'

    $current = [System.IO.File]::ReadAllText($modalPath)
    $original = $current.Replace($fixedPreview, $preview).Replace($fixedModels, $models)
    if ($Rollback) {
        if ($original -ne $current) {
            [System.IO.File]::WriteAllText($modalPath, $original, $utf8NoBom)
        }
        return
    }

    $bytes = $utf8NoBom.GetBytes($original.Replace([string][char]13, ''))
    $digest = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes))
    if ($digest -ne 'A402CAAF0502907A321E72C4459229D71BC7D68FD009F4F622579C17F5133C7A') { return }
    $updated = $original.Replace($preview, $fixedPreview).Replace($models, $fixedModels)
    if ($updated -ceq $current) { return }
    if ($VerifyOnly) { throw '建群窗口兼容补丁缺失，请重新安装' }
    [System.IO.File]::WriteAllText($modalPath, $updated, $utf8NoBom)
    Write-Step '[OK] 已修复建群预览和隐藏模型校验'
}

$rootFull = Resolve-WebUiRoot
$indexPath = Join-Path $rootFull 'index.html'
$targetDir = Join-Path $rootFull 'desktop-agents-ui'
$deployedJs = Join-Path $targetDir 'desktop-agents-patch.js'
$approvalTarget = Join-Path $targetDir 'approval-ui.mjs'

if ($VerifyOnly) {
    Sync-ThreadModalCompatibility -Root $rootFull
    $failures = [System.Collections.Generic.List[string]]::new()
    $html = [System.IO.File]::ReadAllText($indexPath)
    if (-not $html.Contains($beginMarker) -or -not $html.Contains($endMarker)) {
        $failures.Add('index.html 缺少桌面版代理补丁标记')
    }
    if (-not $html.Contains('/static/desktop-agents-ui/desktop-agents-patch.js')) {
        $failures.Add('index.html 缺少 desktop-agents-patch.js 引用')
    }
    if (-not (Test-Path -LiteralPath $deployedJs)) {
        $failures.Add('缺少已部署的 desktop-agents-patch.js')
    } elseif ((Get-FileSha256 $deployedJs) -ne (Get-FileSha256 $sourceJs)) {
        $failures.Add('desktop-agents-patch.js 与源码哈希不一致')
    }
    if (-not (Test-Path -LiteralPath $approvalTarget)) {
        $failures.Add('缺少已部署的 approval-ui.mjs')
    } elseif ((Get-FileSha256 $approvalTarget) -ne (Get-FileSha256 $approvalSource)) {
        $failures.Add('approval-ui.mjs 与源码哈希不一致')
    }
    if ($failures.Count -gt 0) {
        throw ("桌面版代理补丁校验失败: " + ($failures -join '; '))
    }
    Write-Step "[OK] 桌面版代理双选补丁校验通过: $rootFull"
    return
}

if ($Rollback) {
    Sync-ThreadModalCompatibility -Root $rootFull
    $html = [System.IO.File]::ReadAllText($indexPath)
    $stripped = $patchRegex.Replace($html, '')
    if ($stripped -ne $html) {
        [System.IO.File]::WriteAllText($indexPath, $stripped, $utf8NoBom)
        Write-Step "[OK] 已从 index.html 移除桌面版代理补丁片段"
    }
    if (Test-Path -LiteralPath $targetDir) {
        $resolvedTarget = [System.IO.Path]::GetFullPath($targetDir)
        if (-not $resolvedTarget.StartsWith($rootFull + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "拒绝移除 web-ui 之外的路径: $resolvedTarget"
        }
        Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
        Write-Step "[OK] 已移除静态资源目录: $resolvedTarget"
    }
    Write-Step "[OK] 桌面版代理双选补丁已回滚"
    return
}

if (-not (Test-Path -LiteralPath $sourceJs)) {
    throw "缺少补丁源码: $sourceJs"
}

if (-not (Test-Path -LiteralPath $approvalSource)) {
    throw "缺少授权面板源码: $approvalSource"
}

New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
Copy-Item -LiteralPath $approvalSource -Destination $approvalTarget -Force
Copy-Item -LiteralPath $sourceJs -Destination $deployedJs -Force
Sync-ThreadModalCompatibility -Root $rootFull

$patchBlock = @"
$beginMarker
<script defer src="/static/desktop-agents-ui/desktop-agents-patch.js?v=1"></script>
$endMarker
"@

$html = [System.IO.File]::ReadAllText($indexPath)
$cleanHtml = $patchRegex.Replace($html, '')
if ($cleanHtml -match '</body>') {
    $updated = [regex]::Replace($cleanHtml, '</body>', ($patchBlock + "`n</body>"), 1)
} else {
    $updated = $cleanHtml.TrimEnd() + "`n" + $patchBlock + "`n"
}
[System.IO.File]::WriteAllText($indexPath, $updated, $utf8NoBom)
Write-Step "[OK] 桌面版代理双选补丁已部署: $rootFull"


<#
.SYNOPSIS
  从 npm 官方包重建 Tesseract.js 7.0.0 离线引擎。
.DESCRIPTION
  中英文模型由仓库随包分发。这里只校验现有模型，并在两个引擎包全部验证、解包后切换版本目录。
#>

$ErrorActionPreference = "Stop"

$scriptDir = $PSScriptRoot
$tesseractVersion = "7.0.0"
$coreVersion = "7.0.0"
$versionDir = Join-Path $scriptDir $tesseractVersion
$modelHashes = @{
    "chi_sim" = "59388039851e4d1293d729c183fd8c1fa9bbbb959eed996e945024671e68c1d6"
    "eng" = "ed350f3752f81ee8f38769edc14d92d997dababe23b565c59879372cc46a2468"
}

function Expand-OcrPackage {
    param([string]$Name, [string]$Version, [string]$ExpectedSha256, [string]$StagingDir)

    $archive = Join-Path $StagingDir "$Name-$Version.tgz"
    $extractDir = Join-Path $StagingDir $Name
    $url = "https://registry.npmjs.org/$Name/-/$Name-$Version.tgz"
    Write-Host "下载 $url"
    Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $ExpectedSha256) {
        throw "$Name $Version 压缩包 SHA-256 与已验收清单不符。"
    }

    New-Item -ItemType Directory -Path $extractDir | Out-Null
    tar.exe -xf $archive -C $extractDir
    if ($LASTEXITCODE -ne 0) { throw "$Name 解包失败（tar 退出码 $LASTEXITCODE）。" }
    return (Join-Path $extractDir "package")
}

foreach ($language in $modelHashes.Keys) {
    $model = Join-Path $scriptDir "lang/$language.traineddata.gz"
    if ((Get-FileHash -LiteralPath $model -Algorithm SHA256).Hash -ne $modelHashes[$language]) {
        throw "$language 本地模型 SHA-256 与仓库清单不符，请恢复随包模型后重试。"
    }
}

# 版本目录只含随包文件。拒绝链接，避免清理旧版本时触及目录外的内容。
if (Test-Path -LiteralPath $versionDir) {
    $installed = Get-Item -LiteralPath $versionDir -Force
    if (-not $installed.PSIsContainer -or ($installed.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "版本目录不是普通目录：$versionDir"
    }
    foreach ($item in (Get-ChildItem -LiteralPath $versionDir -Force -Recurse)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "版本目录中存在链接：$($item.FullName)" }
    }
}

# 下载和替换可能跨多个命令；独立暂存目录防止下载失败或并行执行留下混合版本。
$staging = New-Item -ItemType Directory -Path (Join-Path $scriptDir (".ocr-download-" + [guid]::NewGuid().ToString("N")))
$replacement = Join-Path $staging.FullName "bundle"
$backup = Join-Path $staging.FullName "previous"

try {
    $mainPackage = Expand-OcrPackage "tesseract.js" $tesseractVersion "9a93bf51c3387f945d10a24bf8b3a4bf2e45c7c7161b8242aafbaf9d3c4b606a" $staging.FullName
    $corePackage = Expand-OcrPackage "tesseract.js-core" $coreVersion "ba584355515eaff877552022853c0e71f2cb70466e759d1d6940484929718ee0" $staging.FullName
    $mainDir = New-Item -ItemType Directory -Path (Join-Path $replacement "tesseract") -Force
    foreach ($name in "tesseract.min.js", "worker.min.js", "tesseract.min.js.LICENSE.txt", "worker.min.js.LICENSE.txt") {
        Copy-Item -LiteralPath (Join-Path $mainPackage "dist/$name") -Destination $mainDir.FullName
    }
    Copy-Item -LiteralPath (Join-Path $mainPackage "LICENSE.md") -Destination $mainDir.FullName
    Copy-Item -LiteralPath $corePackage -Destination (Join-Path $replacement "core") -Recurse

    if (Test-Path -LiteralPath $versionDir) { [IO.Directory]::Move($versionDir, $backup) }
    try {
        [IO.Directory]::Move($replacement, $versionDir)
    } catch {
        if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $versionDir)) {
            [IO.Directory]::Move($backup, $versionDir)
        }
        throw
    }
    Write-Host "已安装 Tesseract.js $tesseractVersion 与 core $coreVersion，两个随包模型校验通过。"
} finally {
    # 新目录未发布且回滚失败时保留备份，供恢复原有文件。
    if ((Test-Path -LiteralPath $backup) -and (Test-Path -LiteralPath $replacement)) {
        Write-Warning "保留安装前版本：$backup"
    } elseif ($staging.Parent.FullName -eq $scriptDir -and $staging.Name -match '^\.ocr-download-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $staging.FullName -Recurse -Force
    }
}

#requires -Version 7.4
# Run from a clean repository after building the release and chat assets.
[CmdletBinding()]
param(
    [string] $Target = 'target',
    [string] $Browsers = '.browser-cache',
    [string] $Out = 'artifacts'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or (git status --porcelain)) { throw 'Use a clean Windows checkout.' }
if ((Resolve-Path .).Path -ne (git rev-parse --show-toplevel).Replace('/', '\')) { throw 'Run from the repository root.' }
$commit = git rev-parse HEAD
$name = 'SecureGameLink-QUIC-Windows-' + $commit.Substring(0, 8)
$destination = [IO.Directory]::CreateDirectory($Out).FullName
$zip = Join-Path $destination ($name + '.zip')
if (Test-Path -LiteralPath $zip) { throw 'Output file already exists.' }
$build = (Resolve-Path -LiteralPath $Target).Path
$cache = (Resolve-Path -LiteralPath $Browsers).Path
$npmCache = if ($env:npm_config_cache) { $env:npm_config_cache } else { Join-Path $PWD '.npm-cache' }
$stage = [IO.Directory]::CreateTempSubdirectory('sgl-pack-').FullName
Write-Host "Staging directory $stage"
$source = Join-Path $stage 'source.zip'
$package = Join-Path $stage $name
git archive --format=zip --output=$source HEAD
[IO.Compression.ZipFile]::ExtractToDirectory($source, $package)
Push-Location -LiteralPath $package
try {
    npm.cmd ci --cache $npmCache --ignore-scripts --offline --no-audit --no-fund
    $revision = ((Get-Content node_modules/playwright-core/browsers.json -Raw |
        ConvertFrom-Json).browsers | Where-Object name -eq firefox).revision
    if ($revision -notmatch '^\d+$') { throw 'Missing browser version.' }
    [void][IO.Directory]::CreateDirectory("$package/.browser-cache")
    Copy-Item -LiteralPath "$cache/firefox-$revision" -Destination .browser-cache -Recurse
    if (!(Test-Path ".browser-cache/firefox-$revision/firefox/firefox.exe")) { throw 'Missing Firefox.' }
    foreach ($file in 'release/sgl-room.exe','b19/pkg/chat_noise.js','b19/pkg/chat_noise_bg.wasm') {
        $path = Join-Path $build $file
        $content = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($path))
        if ($content.Contains($HOME) -or $content.Contains($HOME.Replace('\','/'))) {
            throw 'Use --remap-path-prefix for both the native and Wasm builds.'
        }
        [void][IO.Directory]::CreateDirectory((Split-Path "$package/target/$file" -Parent))
        Copy-Item -LiteralPath $path -Destination "target/$file"
    }
    $licenses = [IO.Directory]::CreateDirectory("$package/notices/rust").FullName
    $dependencies = @{}
    $hostTriple = ((rustc -vV | Select-String '^host: ').Line -replace '^host: ', '')
    foreach ($manifest in 'Cargo.toml','prototypes/chat-noise/Cargo.toml') {
        $platform = if ($manifest -eq 'Cargo.toml') { $hostTriple } else { 'wasm32-unknown-unknown' }
        $metadata = cargo metadata --offline --locked --format-version 1 --filter-platform $platform --manifest-path $manifest | ConvertFrom-Json
        foreach ($crate in $metadata.packages) {
            if (!$crate.source) { continue }
            $id = $crate.name + '-' + $crate.version
            if ($dependencies.ContainsKey($id)) { continue }
            $from = Split-Path $crate.manifest_path -Parent
            $texts = @(Get-ChildItem -LiteralPath $from -File | Where-Object Name -Match '^(UNLICENSE|LICEN[CS]E|COPYING|COPYRIGHT|NOTICE)([.-]|$)')
            if ($texts.Count) {
                $dir = [IO.Directory]::CreateDirectory("$licenses/$id").FullName
                foreach ($text in $texts) { Copy-Item -LiteralPath $text.FullName -Destination $dir }
            }
            $dependencies[$id] = [ordered]@{ name=$crate.name; version=$crate.version; license=$crate.license
                source="https://crates.io/crates/$($crate.name)/$($crate.version)"; texts=$texts.Count }
        }
    }
    $dependencies.Values | Sort-Object name,version | ConvertTo-Json -Depth 3 |
        Set-Content notices/rust.json -Encoding utf8NoBOM
    @("Source $commit", "Playwright Firefox $revision / about:license", 'npm licenses in node_modules',
      'Rust metadata covers the Windows host and Wasm, including build and test dependencies. See notices/rust.json.') |
        Set-Content BUILD.txt -Encoding utf8NoBOM
    $files = Get-ChildItem -Recurse -File -Force
    $manifest = foreach ($file in $files) {
        $rel = [IO.Path]::GetRelativePath($package, $file.FullName).Replace('\','/')
        if ($rel -match '(^|/)(\.git|\.npm-cache|artifacts|local-data|test-results|\.env|sgl-lan.*\.json)(/|$)|\.(key|pem|p12|pfx|log|jsonl)$') {
            throw "Unexpected file $rel"
        }
        (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash + '  ' + $rel
    }
    $manifest | Sort-Object | Set-Content SHA256SUMS.txt -Encoding utf8NoBOM
    [IO.Compression.ZipFile]::CreateFromDirectory($package, $zip, [IO.Compression.CompressionLevel]::Fastest, $true)
    Get-FileHash -LiteralPath $zip -Algorithm SHA256
} finally {
    Pop-Location
}

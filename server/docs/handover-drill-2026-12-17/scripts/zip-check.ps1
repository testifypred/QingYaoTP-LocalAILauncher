param([string]$Zip, [string]$Repo = 'D:\LocalModels', [string]$OutJson = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$script:pass = 0; $script:fail = 0; $script:rows = New-Object System.Collections.ArrayList
function Check([string]$name, [bool]$cond, [string]$detail) {
  if ($cond) { $script:pass++ } else { $script:fail++ }
  $tag = 'FAIL'; if ($cond) { $tag = 'PASS' }
  [void]$script:rows.Add([pscustomobject]@{ name = $name; ok = $cond; detail = $detail })
  Write-Output ('[{0}] {1} :: {2}' -f $tag, $name, $detail)
}
function Get-EntryBytes($entry) {
  $s = $entry.Open(); $ms = New-Object System.IO.MemoryStream
  try { $s.CopyTo($ms) } finally { $s.Dispose() }
  return $ms.ToArray()
}
function Get-Sha256Bytes([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $h = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
  return ([System.BitConverter]::ToString($h) -replace '-', '')
}
function Get-Sha256File([string]$p) { return (Get-FileHash -Path $p -Algorithm SHA256).Hash.ToUpperInvariant() }
function Get-EntryText($entry) {
  $b = Get-EntryBytes $entry
  $t = [System.Text.Encoding]::UTF8.GetString($b)
  if ($t.Length -gt 0 -and $t[0] -eq [char]0xFEFF) { $t = $t.Substring(1) }
  return $t
}
$zipItem = Get-Item -Path $Zip
$zipBytes = $zipItem.Length
$zipSha = Get-Sha256File $Zip
$zr = [System.IO.Compression.ZipFile]::OpenRead($Zip)
try {
  $entries = @($zr.Entries)
  $rootPrefix = 'QingYaoTP AILauncher-v1.13.3/'
  $files = @($entries | Where-Object { -not $_.FullName.EndsWith('/') })
  $dirs = @($entries | Where-Object { $_.FullName.EndsWith('/') })
  $byName = @{}; foreach ($e in $entries) { $byName[$e.FullName] = $e }
  Write-Output ('zip = ' + $zipItem.FullName)
  Write-Output ('bytes = ' + $zipBytes + ' (' + [math]::Round($zipBytes / 1MB, 2) + ' MB)')
  Write-Output ('sha256 = ' + $zipSha)
  Write-Output ('entries = ' + $entries.Count)
  Write-Output ('files = ' + $files.Count)
  Write-Output ('dirs = ' + $dirs.Count)
  function RelOf($e) { if ($e.FullName.Length -lt $rootPrefix.Length) { return $e.FullName }; return $e.FullName.Substring($rootPrefix.Length) }
  $noPrefix = @($entries | Where-Object { -not $_.FullName.StartsWith($rootPrefix) })
  $backslash = @($entries | Where-Object { $_.FullName.Contains('\') })
  $qytpPrefix = @($entries | Where-Object { $_.FullName.StartsWith('qytp-zip-') })
  $appLlama = @($entries | Where-Object { $_.FullName -match '(^|/)app/llama/' })
  $cloudData = @($entries | Where-Object { $_.FullName -match '(^|/)data/cloud-review' })
  $dataFiles = @($files | Where-Object { (RelOf $_) -like 'data/*' })
  $logFiles = @($files | Where-Object { (RelOf $_) -like 'logs/*' })
  $modelRootFiles = @($files | Where-Object { (RelOf $_) -like 'models/*' })
  $modelFiles = @($files | Where-Object { $_.FullName -match 'app/vendor/models/[^/]+\.png$' })
  $pidLogApp = @($files | Where-Object { $_.FullName -match '\.(pid|log|tmp)$' })
  $rootDirs = @($dirs | Where-Object { $_.FullName -ne $rootPrefix -and (RelOf $_) -match '^[^/]+/$' } | ForEach-Object { RelOf $_ } | Sort-Object)
  $rootFiles = @($files | Where-Object { (RelOf $_) -notmatch '/' } | ForEach-Object { RelOf $_ } | Sort-Object)
  Write-Output ('rootPrefix = ' + $rootPrefix)
  Write-Output ('noPrefix = ' + $noPrefix.Count)
  Write-Output ('backslash = ' + $backslash.Count)
  Write-Output ('qytpPrefix = ' + $qytpPrefix.Count)
  Write-Output ('appLlama = ' + $appLlama.Count)
  Write-Output ('cloudData = ' + $cloudData.Count)
  Write-Output ('dataFiles = ' + $dataFiles.Count)
  Write-Output ('logFiles = ' + $logFiles.Count)
  Write-Output ('rootModelsFiles = ' + $modelRootFiles.Count)
  Write-Output ('modelFiles = ' + $modelFiles.Count)
  Write-Output ('pidLogApp = ' + $pidLogApp.Count)
  Write-Output ('rootDirs = ' + ($rootDirs -join ', '))
  Write-Output ('rootFiles = ' + $rootFiles.Count + ' [' + ($rootFiles -join '; ') + ']')
  $dup = @($entries | Group-Object FullName | Where-Object { $_.Count -gt 1 })
  Check 'zip_readable_and_entries' ($entries.Count -gt 0) ('entries=' + $entries.Count + ' files=' + $files.Count + ' dirs=' + $dirs.Count)
  Check 'structure_exact_baseline' ($entries.Count -eq 3958 -and $files.Count -eq 3456 -and $dirs.Count -eq 502) ('expected 3958/3456/502; actual ' + $entries.Count + '/' + $files.Count + '/' + $dirs.Count)
  Check 'all_entries_under_root_prefix' ($noPrefix.Count -eq 0) ('noPrefix=' + $noPrefix.Count)
  Check 'no_backslash_entries' ($backslash.Count -eq 0) ('backslash=' + $backslash.Count)
  Check 'no_qytp_staging_prefix' ($qytpPrefix.Count -eq 0) ('qytpPrefix=' + $qytpPrefix.Count)
  Check 'no_duplicate_entries' ($dup.Count -eq 0) ('dups=' + $dup.Count)
  Check 'no_app_llama' ($appLlama.Count -eq 0) ('appLlama=' + $appLlama.Count)
  Check 'no_data_cloud_review' ($cloudData.Count -eq 0) ('cloudData=' + $cloudData.Count)
  Check 'data_dir_has_no_files' ($dataFiles.Count -eq 0) ('dataFiles=' + $dataFiles.Count)
  Check 'logs_dir_has_no_files' ($logFiles.Count -eq 0) ('logFiles=' + $logFiles.Count)
  Check 'root_models_dir_empty' ($modelRootFiles.Count -eq 0 -and $byName.ContainsKey($rootPrefix + 'models/')) ('rootModelsFiles=' + $modelRootFiles.Count)
  Check 'only_vendor_brand_pngs_in_models' ($modelFiles.Count -eq 4) ('app/vendor/models/*.png=' + $modelFiles.Count)
  Check 'no_pid_log_tmp_files' ($pidLogApp.Count -eq 0) ('pid/log/tmp=' + $pidLogApp.Count)
  Check 'root_dirs_expected' ((($rootDirs -join ',') -eq 'app/,data/,logs/,models/,plugins/,runtime/')) ('rootDirs=' + ($rootDirs -join ','))
  Check 'root_files_count_9' ($rootFiles.Count -eq 9) ('rootFiles=' + $rootFiles.Count)
  $expectedRoot = @('DebugTool.exe','localai.ico','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','QingYaoTP AILauncher.exe','vc_redist.x64.exe','WebView2Loader.dll','config.ini')
  $missingRoot = @($expectedRoot | Where-Object { $rootFiles -notcontains $_ })
  $nonAscii = @($rootFiles | Where-Object { $_ -match '[^\x00-\x7F]' })
  Check 'root_files_expected_set' ($missingRoot.Count -eq 0 -and $nonAscii.Count -eq 1 -and $nonAscii[0] -match '\.txt$') ('missing=' + ($missingRoot -join ',') + ' nonAscii=' + ($nonAscii -join ','))
  # config.ini
  $cfgEntry = $byName[$rootPrefix + 'config.ini']
  $cfgBytes = Get-EntryBytes $cfgEntry
  $bom = ($cfgBytes.Length -ge 3 -and $cfgBytes[0] -eq 0xEF -and $cfgBytes[1] -eq 0xBB -and $cfgBytes[2] -eq 0xBF)
  $cfgText = Get-EntryText $cfgEntry
  $cfg = @{}; foreach ($ln in ($cfgText -split "`r?`n")) { if ($ln -match '^([A-Za-z0-9_]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2] } }
  $emptyKeys = @('modelDir','autoLoad','vkDevices','visionModel','visionMmproj')
  $nonEmpty = @($emptyKeys | Where-Object { -not $cfg.ContainsKey($_) -or $cfg[$_] -ne '' })
  $hasLocal = ($cfgText -match 'LocalModels' -or $cfgText -match '[A-Za-z]:\\' -or $cfgText -match 'Users\\')
  Write-Output ('configBOM = ' + $bom + ' ; configBytes = ' + $cfgBytes.Length)
  Write-Output ('configValues = modelDir=[' + $cfg['modelDir'] + '] autoLoad=[' + $cfg['autoLoad'] + '] vkDevices=[' + $cfg['vkDevices'] + '] visionModel=[' + $cfg['visionModel'] + '] visionMmproj=[' + $cfg['visionMmproj'] + '] port=[' + $cfg['port'] + '] contextSize=[' + $cfg['contextSize'] + ']')
  Check 'config_keys_empty' ($nonEmpty.Count -eq 0) ('nonEmpty=' + ($nonEmpty -join ','))
  Check 'config_no_local_path' (-not $hasLocal) ('hasLocalPath=' + $hasLocal)
  Check 'config_bom_utf8' $bom ('bom=' + $bom)
  Check 'config_port_and_ctx' ($cfg['port'] -eq '8099' -and $cfg['contextSize'] -eq '16384') ('port=' + $cfg['port'] + ' contextSize=' + $cfg['contextSize'])
  # versions
  $appEntry = $byName[$rootPrefix + 'app/app.mjs']; $appText = Get-EntryText $appEntry
  $m = [regex]::Match($appText, 'const APP_VERSION = "([^"]+)"'); $verApp = ''; if ($m.Success) { $verApp = $m.Groups[1].Value }
  $pkgEntry = $byName[$rootPrefix + 'app/package.json']; $pkg = (Get-EntryText $pkgEntry) | ConvertFrom-Json; $verPkg = [string]$pkg.version
  $tuiEntry = $byName[$rootPrefix + 'app/localai-tui.mjs']; $tuiText = Get-EntryText $tuiEntry
  $tm = [regex]::Match($tuiText, 'const VER = "([^"]+)"'); $verTui = ''; if ($tm.Success) { $verTui = $tm.Groups[1].Value }
  Write-Output ('package = app.mjs APP_VERSION=' + $verApp + ' / package.json=' + $verPkg + ' / localai-tui VER=' + $verTui)
  Check 'version_app_mjs_1_13_3' ($verApp -eq '1.13.3') ('APP_VERSION=' + $verApp)
  Check 'version_package_json_1_13_3' ($verPkg -eq '1.13.3') ('version=' + $verPkg)
  Check 'version_tui_2_0_0' ($verTui -eq '2.0.0') ('VER=' + $verTui)
  # README hash
  $repoReadme = Join-Path $Repo 'README.md'
  $repoReadmeBytes = [System.IO.File]::ReadAllBytes($repoReadme)
  $repoReadmeSha = Get-Sha256Bytes $repoReadmeBytes
  $zipReadmeEntry = $byName[$rootPrefix + 'app/README.md']; $zipReadmeBytes = Get-EntryBytes $zipReadmeEntry; $zipReadmeSha = Get-Sha256Bytes $zipReadmeBytes
  Write-Output ('README = repo ' + $repoReadmeBytes.Length + 'B/' + $repoReadmeSha.Substring(0,8) + '..' + $repoReadmeSha.Substring(56) + ' == zip ' + $zipReadmeBytes.Length + 'B/' + $zipReadmeSha.Substring(0,8) + '..' + $zipReadmeSha.Substring(56))
  Check 'readme_hash_matches_repo' ($repoReadmeSha -eq $zipReadmeSha -and $repoReadmeBytes.Length -eq $zipReadmeBytes.Length) ('repo=' + $repoReadmeSha + ' zip=' + $zipReadmeSha)
  Check 'readme_hash_matches_baseline' ($repoReadmeSha -eq 'B3DE5E08D45B772A018A41AA12DE71E115A1117164CFA3ACDAF80826320BFD9B') ('repo=' + $repoReadmeSha)
  # licenses
  $licNames = @('app/LICENSE','app/NOTICE','app/THIRD_PARTY_NOTICES.md')
  $licOk = @($licNames | Where-Object { $byName.ContainsKey($rootPrefix + $_) -and $byName[$rootPrefix + $_].Length -gt 0 })
  Write-Output ('licenses = ' + ($licOk -join ', ') + ' (' + $licOk.Count + '/3)')
  Check 'licenses_3_of_3' ($licOk.Count -eq 3) ($licOk -join ',')
  $licMatch = 0; foreach ($ln in $licNames) { $src = Join-Path $Repo ($ln.Substring(4)); $zb = Get-EntryBytes $byName[$rootPrefix + $ln]; if ((Get-Sha256Bytes $zb) -eq (Get-Sha256File $src)) { $licMatch++ } }
  Check 'licenses_match_repo_hashes' ($licMatch -eq 3) ('matched=' + $licMatch + '/3')
  # review-progress + fonts
  $rpEntry = $byName[$rootPrefix + 'app/review-progress.mjs']; $rpBytes = Get-EntryBytes $rpEntry; $rpSha = Get-Sha256Bytes $rpBytes; $rpSrcSha = Get-Sha256File (Join-Path $Repo 'server\review-progress.mjs')
  Write-Output ('reviewProgress = app/review-progress.mjs ' + $rpBytes.Length + 'B / sha256 ' + $rpSha)
  Check 'review_progress_present_same_hash' ($rpSha -eq $rpSrcSha -and $rpBytes.Length -eq (Get-Item (Join-Path $Repo 'server\review-progress.mjs')).Length) ('zip=' + $rpSha + ' source=' + $rpSrcSha + ' bytes=' + $rpBytes.Length)
  $woff = $byName[$rootPrefix + 'app/vendor/fonts/noto-serif-sc/noto-serif-sc-subset.woff2']; $ofl = $byName[$rootPrefix + 'app/vendor/fonts/noto-serif-sc/OFL.txt']
  $woffBytes = Get-EntryBytes $woff; $oflBytes = Get-EntryBytes $ofl
  Write-Output ('fonts = woff2 ' + $woffBytes.Length + 'B / OFL.txt ' + $oflBytes.Length + 'B')
  Check 'fonts_sizes_and_hash' ($woffBytes.Length -eq 5680 -and $oflBytes.Length -eq 5701 -and (Get-Sha256Bytes $woffBytes) -eq (Get-Sha256File (Join-Path $Repo 'server\vendor\fonts\noto-serif-sc\noto-serif-sc-subset.woff2')) -and (Get-Sha256Bytes $oflBytes) -eq (Get-Sha256File (Join-Path $Repo 'server\vendor\fonts\noto-serif-sc\OFL.txt'))) ('woff2=' + $woffBytes.Length + ' OFL=' + $oflBytes.Length)
  # exe / icon / docs
  $exeE = $byName[$rootPrefix + 'QingYaoTP AILauncher.exe']; $dbgE = $byName[$rootPrefix + 'DebugTool.exe']; $icoE = $byName[$rootPrefix + 'localai.ico']
  Write-Output ('exe = QingYaoTP AILauncher.exe ' + $exeE.Length + 'B / DebugTool.exe ' + $dbgE.Length + 'B / localai.ico ' + $icoE.Length + 'B')
  Check 'exes_present' ($exeE.Length -eq 64000 -and $dbgE.Length -eq 42496) ('exe=' + $exeE.Length + ' debug=' + $dbgE.Length)
  # source <-> zip hash comparison (all files copied from server/repo)
  $pairs = New-Object System.Collections.ArrayList
  $srvFiles = @('app.mjs','app.html','package.json','doc-extract.mjs','config-recommend.mjs','localai.mjs','localai.cmd','localai-tui.mjs','localai-tui.cmd','diag-zip.mjs','vision-pack.mjs','code-review-multi.mjs','review-memory.mjs','review-incremental.mjs','review-progress.mjs','debug.html','localai-debug.mjs','localai-debug.cmd','debug-icon-64.png','debug.ico')
  foreach ($f in $srvFiles) { [void]$pairs.Add(@{ src = (Join-Path $Repo ('server\' + $f)); entry = $rootPrefix + 'app/' + $f }) }
  foreach ($f in @('README.md','LICENSE','NOTICE','THIRD_PARTY_NOTICES.md')) { [void]$pairs.Add(@{ src = (Join-Path $Repo $f); entry = $rootPrefix + 'app/' + $f }) }
  foreach ($f in @('noto-serif-sc-subset.woff2','OFL.txt')) { [void]$pairs.Add(@{ src = (Join-Path $Repo ('server\vendor\fonts\noto-serif-sc\' + $f)); entry = $rootPrefix + 'app/vendor/fonts/noto-serif-sc/' + $f }) }
  foreach ($p in (Get-ChildItem (Join-Path $Repo 'server\plugins') -Filter *.mjs)) { [void]$pairs.Add(@{ src = $p.FullName; entry = $rootPrefix + 'plugins/' + $p.Name }) }
  $same = 0; $mism = @()
  foreach ($p in $pairs) { $e = $byName[$p.entry]; if (-not $e) { $mism += ($p.entry + ':MISSING'); continue }; $zb = Get-EntryBytes $e; $sha = Get-Sha256Bytes $zb; $srcSha = Get-Sha256File $p.src; if ($sha -eq $srcSha) { $same++ } else { $mism += $p.entry } }
  Write-Output ('hashes = ' + $same + '/' + $pairs.Count + ' SAME' + $(if ($mism.Count) { ' ; MISMATCH: ' + ($mism -join ', ') } else { '' }))
  Check 'source_zip_hashes_all_same' ($same -eq $pairs.Count) ($same.ToString() + '/' + $pairs.Count)
  # size sanity
  $zmb = [math]::Round($zipBytes / 1MB, 2)
  Check 'zip_size_about_128MB' ($zipBytes -gt 125000000 -and $zipBytes -lt 131000000) ($zipBytes.ToString() + ' B / ' + $zmb + ' MB')
  Write-Output ''
  Write-Output ('RESULT: ' + $(if ($script:fail -eq 0) { 'ALL PASS' } else { 'FAILED ' + $script:fail }) + ' (' + $script:pass + ' checks passed, ' + $script:fail + ' failed)')
  if ($OutJson) {
    $obj = [pscustomobject]@{ zip = $zipItem.FullName; bytes = $zipBytes; sha256 = $zipSha; entries = $entries.Count; files = $files.Count; dirs = $dirs.Count; rootDirs = $rootDirs; rootFiles = $rootFiles; rows = $script:rows; pass = $script:pass; fail = $script:fail }
    ($obj | ConvertTo-Json -Depth 6) | Set-Content -Path $OutJson -Encoding UTF8
  }
  exit $(if ($script:fail -eq 0) { 0 } else { 1 })
} finally { $zr.Dispose() }
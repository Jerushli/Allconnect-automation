$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$zipPath = Join-Path $root ('allconnect-concert-cases-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip')
if (Test-Path -LiteralPath $zipPath) {
  throw 'Target ZIP already exists; refusing to overwrite it.'
}

$excludedDirectories = @(
  '.git', 'node_modules', '.local-keys', '.data', 'reports',
  'test-results', 'playwright-report', 'coverage'
)
$files = Get-ChildItem -LiteralPath $root -File -Recurse -Force | Where-Object {
  $relative = $_.FullName.Substring($root.Length).TrimStart([char]92, [char]47)
  $parts = $relative -split '[\\/]'
  $blocked = $false
  foreach ($part in $parts) {
    if ($excludedDirectories -contains $part) {
      $blocked = $true
      break
    }
  }
  $allowedRoot = $parts.Count -eq 1 -and $parts[-1] -in @('.env.example','.gitignore','README.md','TEST-REPORT.md','BUILD-VERIFICATION.md','SCENARIO6-FIX-README.txt','package.json','package-lock.json','playwright.config.js')
  $fileExtension = $_.Extension
  $allowedProject = $parts[0] -in @('src','tests','scripts','test-data') -and $fileExtension -in @('.js','.json','.ps1','.txt')
  !$blocked -and ($allowedRoot -or $allowedProject) -and
    !$parts[-1].EndsWith('.zip', [System.StringComparison]::OrdinalIgnoreCase) -and
    !$parts[-1].EndsWith('.pem', [System.StringComparison]::OrdinalIgnoreCase)
}

$archive = [System.IO.Compression.ZipFile]::Open(
  $zipPath,
  [System.IO.Compression.ZipArchiveMode]::Create
)
try {
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($root.Length).TrimStart([char]92, [char]47).Replace([char]92, [char]47)
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive, $file.FullName, $relative,
      [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
  }
} finally {
  $archive.Dispose()
}

$requiredEntries = @(
  'package.json', 'package-lock.json', 'TEST-REPORT.md',
  'scripts/run-concert-case-matrix.js', 'scripts/write-concert-case-report.js',
  'src/main.js', 'tests/recovery.test.js', 'test-data/concert-cases.txt',
  'test-data/scenarios/scenario-07-concert-test.json'
)
$readArchive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $names = @($readArchive.Entries | ForEach-Object FullName)
  $missing = @($requiredEntries | Where-Object { $_ -notin $names })
  $forbidden = @($names | Where-Object {
    $_ -match '(^|/)(\.env|\.local-keys|node_modules|reports|\.data|test-results|playwright-report|coverage)(/|$)|\.pem$|\.zip$'
  })
  if ($missing.Count) {
    throw "Missing required ZIP entries: $($missing -join ', ')"
  }
  if ($forbidden.Count) {
    throw "Forbidden ZIP entries: $($forbidden -join ', ')"
  }
  $entryCount = $names.Count
} finally {
  $readArchive.Dispose()
}

$verifyDirectory = Join-Path $env:TEMP ('allconnect-zip-verify-' + [guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($verifyDirectory) | Out-Null
try {
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $verifyDirectory)
  foreach ($entry in $requiredEntries) {
    if (-not (Test-Path -LiteralPath (Join-Path $verifyDirectory $entry))) {
      throw "Extracted required file missing: $entry"
    }
  }
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedVerifyDirectory = [System.IO.Path]::GetFullPath($verifyDirectory)
  if ($resolvedVerifyDirectory.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $resolvedVerifyDirectory -Recurse -Force
  }
}

Write-Output 'ZIP_VERIFIED'
Write-Output "archiveEntries=$entryCount"
Write-Output "sizeBytes=$((Get-Item -LiteralPath $zipPath).Length)"
Write-Output "zipPath=$zipPath"

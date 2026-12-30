# Installa il pannello "Limiti di utilizzo" (Claude + Codex + Gemini) su questo PC.
# Uso:  powershell -NoProfile -ExecutionPolicy Bypass -File installa.ps1
# Fa:   1) copia mod ed estensione in %USERPROFILE%\.claude\mods
#       2) crea il .vsix e lo installa in Antigravity
#       3) installa il mod "usage-limits" in Claude Code (scope utente, sempre attivo)

$ErrorActionPreference = 'Stop'
$kit  = $PSScriptRoot
$mods = Join-Path $env:USERPROFILE '.claude\mods'
$modDir = Join-Path $mods 'usage-limits'
$extDir = Join-Path $mods 'limiti-utilizzo-ext'

function Write-Step($t) { Write-Host "`n==> $t" -ForegroundColor Cyan }

# --- strumenti -------------------------------------------------------------
Write-Step 'Cerco Claude Code e Antigravity'
$claude = (Get-Command claude -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $claude) {
    $claude = Get-ChildItem "$env:USERPROFILE\.antigravity-ide\extensions", "$env:USERPROFILE\.antigravity\extensions", "$env:USERPROFILE\.vscode\extensions" `
        -Directory -Filter 'anthropic.claude-code-*' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        ForEach-Object { Join-Path $_.FullName 'resources\native-binary\claude.exe' } |
        Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $claude) { throw 'Claude Code non trovato: installa prima l''estensione Claude Code in Antigravity.' }

$ag = Join-Path $env:LOCALAPPDATA 'Programs\Antigravity IDE\bin\antigravity-ide.cmd'
if (-not (Test-Path $ag)) { $ag = (Get-Command antigravity-ide -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
if (-not $ag) { throw 'Antigravity IDE non trovato (atteso in %LOCALAPPDATA%\Programs\Antigravity IDE).' }
Write-Host "Claude Code: $claude"
Write-Host "Antigravity: $ag"

# --- copia -----------------------------------------------------------------
Write-Step "Copio i file in $mods"
New-Item -ItemType Directory -Force $modDir, $extDir | Out-Null
robocopy (Join-Path $kit 'mod-claude') $modDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw 'Copia del mod non riuscita' }
robocopy (Join-Path $kit 'estensione') $extDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw 'Copia dell''estensione non riuscita' }

# --- estensione Antigravity --------------------------------------------------
Write-Step 'Creo e installo l''estensione per Antigravity'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$version = (Get-Content -LiteralPath (Join-Path $extDir 'extension\package.json') -Raw | ConvertFrom-Json).version
$vsix = Join-Path $extDir "limiti-utilizzo-$version.vsix"
if (Test-Path -LiteralPath $vsix) { Remove-Item -LiteralPath $vsix }
$zip = [System.IO.Compression.ZipFile]::Open($vsix, 'Create')
try {
    foreach ($rel in '[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js') {
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $extDir ($rel -replace '/', '\')), $rel)
    }
} finally { $zip.Dispose() }
& $ag --install-extension $vsix --force

# --- mod Claude Code ---------------------------------------------------------
Write-Step 'Installo il mod in Claude Code (sempre attivo)'
& $claude plugin marketplace add $modDir
& $claude plugin install 'usage-limits@limiti-locali' --scope user
& $claude plugin list | Select-String -Pattern 'usage-limits' -Context 0, 4

Write-Step 'Fatto'
Write-Host 'Ricarica Antigravity: Ctrl+Shift+P -> "Developer: Reload Window".'
Write-Host 'La scheda e'' in fondo a Explorer ("Limiti di utilizzo") e in basso a sinistra nella barra di stato.'

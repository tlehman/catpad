# Installs the newest catpad release on Windows (x86-64, Windows 10 or 11).
# In PowerShell:
#
#   irm https://raw.githubusercontent.com/tlehman/catpad/main/scripts/install.ps1 | iex
#
# It downloads the release's installer, runs it (catpad goes into your user's
# AppData and the Start menu, no administrator needed), and catpad opens.
# Run it again to reinstall. The installed app updates itself after that.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Invoke-WebRequest is many times faster without its progress bar

if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
  Write-Host 'catpad: there is a build for x86-64 Windows only. Run it from source: see the README.'
  exit 1
}

$url = 'https://github.com/tlehman/catpad/releases/latest/download/catpad-windows-x64-setup.zip'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("catpad-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Write-Host 'catpad: downloading the newest release'
  Invoke-WebRequest -Uri $url -OutFile (Join-Path $tmp 'setup.zip') -UseBasicParsing
  Expand-Archive -Path (Join-Path $tmp 'setup.zip') -DestinationPath $tmp
  $setup = Get-ChildItem -Path $tmp -Recurse -Filter '*Setup.exe' | Select-Object -First 1
  if (-not $setup) { throw 'the download has no installer in it' }
  Write-Host 'catpad: installing'
  Start-Process -FilePath $setup.FullName -WorkingDirectory $setup.DirectoryName -Wait
  Write-Host 'catpad: installed. It opens by itself; next time, start it from the Start menu.'
  Write-Host 'catpad: on its first start it downloads Lean, Mathlib and its diagram tools as one archive (about 1 GB, once).'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

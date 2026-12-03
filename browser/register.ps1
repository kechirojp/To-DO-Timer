param(
    [Parameter(Mandatory)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [Parameter(Mandatory)][string]$Executable,
    [ValidateSet('Chrome', 'Edge')][string]$Browser = 'Chrome'
)
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $Executable).Path
$directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'To Do Timer'
New-Item -ItemType Directory -Path $directory -Force | Out-Null
$name = 'jp.todotimer.focus'
$manifest = Join-Path $directory "$name-$Browser.json"
$config = @{
    name = $name
    description = 'To DO Timer'
    path = $exe
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($manifest, ($config | ConvertTo-Json))
$vendor = if ($Browser -eq 'Edge') { 'Microsoft\Edge' } else { 'Google\Chrome' }
$key = "HKCU:\Software\$vendor\NativeMessagingHosts\$name"
New-Item -Path $key -Force | Out-Null
Set-Item -LiteralPath $key -Value $manifest

# Install once as the Windows user whose Firebase and Wrangler sessions are configured.
$ErrorActionPreference = 'Stop'
$dest = Join-Path $env:LOCALAPPDATA 'sitetg-ops\daily'
New-Item -Path $dest -ItemType Directory -Force | Out-Null
if (-not (Test-Path -LiteralPath "$dest\node_modules\firebase-tools\lib\auth.js")) {
    npm.cmd install --prefix $dest --ignore-scripts --no-audit --no-fund --save-exact firebase-tools@16.0.1
    if ($LASTEXITCODE -ne 0) { throw 'Firebase CLI installation failed' }
}
foreach ($name in @('backup.cjs','usage.cjs')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $dest
}
$node = (Get-Command node.exe).Source
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "& ''' + $node.Replace("'","''") + ''' .\backup.cjs; exit $LASTEXITCODE"'
$action = New-ScheduledTaskAction -Execute $ps -Argument $arguments -WorkingDirectory $dest
$daily = New-ScheduledTaskTrigger -Daily -At '05:15'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'Sitetg-Snapshots' -Action $action -Trigger $daily -Principal $principal -Settings $settings -Force | Select-Object TaskName,State

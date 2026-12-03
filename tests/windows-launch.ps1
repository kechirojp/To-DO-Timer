param([Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference = 'Stop'
$path = (Resolve-Path -LiteralPath $Executable).Path
$lock = $null
if ([Threading.Mutex]::TryOpenExisting('Local\ToDoTimerDesktop', [ref]$lock)) {
    $lock.Dispose()
    throw 'Close the existing timer before running the Windows launch test.'
}

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LaunchTestWindow {
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
'@

function Wait-For([scriptblock]$condition, [string]$failure) {
    $limit = [DateTime]::UtcNow.AddSeconds(15)
    while (-not (& $condition)) {
        if ([DateTime]::UtcNow -ge $limit) { throw $failure }
        Start-Sleep -Milliseconds 100
    }
}

$primary = Start-Process -FilePath $path -WindowStyle Normal -PassThru
try {
    Wait-For { $primary.Refresh(); $primary.MainWindowHandle -ne 0 } 'No main window at startup.'
    $window = $primary.MainWindowHandle
    foreach ($mode in @('hidden','minimized')) {
        $command = if ($mode -eq 'hidden') { 0 } else { 6 }
        [void][LaunchTestWindow]::ShowWindowAsync($window, $command)
        Wait-For {
            if ($mode -eq 'hidden') { return -not [LaunchTestWindow]::IsWindowVisible($window) }
            return [LaunchTestWindow]::IsIconic($window)
        } "Could not set the window to $mode."
        $secondary = Start-Process -FilePath $path -PassThru
        if (-not $secondary.WaitForExit(8000) -or $secondary.ExitCode -ne 0) {
            throw "The second launch did not hand off to the $mode window."
        }
        Wait-For {
            [LaunchTestWindow]::IsWindowVisible($window) -and -not [LaunchTestWindow]::IsIconic($window)
        } "The original $mode window did not reappear."
        Write-Output "Passed: restored the $mode window."
    }
} finally {
    if (-not $primary.HasExited -and $window) {
        [void][LaunchTestWindow]::ShowWindowAsync($window, 9)
        Wait-For { $primary.Refresh(); $primary.MainWindowHandle -ne 0 } 'Test window could not be closed.'
        [void]$primary.CloseMainWindow()
        if (-not $primary.WaitForExit(8000)) { throw 'Test window did not close normally.' }
    }
}

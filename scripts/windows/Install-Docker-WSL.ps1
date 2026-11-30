# Install-Docker-WSL.ps1
# -----------------------------------------------------------------------------
# Sets up Docker Engine + Docker Compose inside WSL2 (Debian) on Windows 10/11,
# WITHOUT Docker Desktop, and verifies it works the same way
# J1soft Services Manager runs it:
#
#   wsl -d Debian -u root -- docker compose --project-directory <dir> -f <file> --env-file <.env> <cmd>
#
# Usage (double-click Install-Docker-WSL.cmd, or from PowerShell):
#   powershell -ExecutionPolicy Bypass -File .\Install-Docker-WSL.ps1
#   powershell -ExecutionPolicy Bypass -File .\Install-Docker-WSL.ps1 -ProjectPath "C:\j1soft\docker"
#
# Parameters:
#   -Distro       WSL distro to use (default: Debian)
#   -ProjectPath  Optional folder with your docker-compose file; it is validated and its images pulled
#   -SkipTest     Skip the end-to-end compose test (pull/run nginx on port 18080)
#   -Resume       Internal: set automatically when resuming after a reboot
#
# Safe to re-run. Log: %ProgramData%\J1soft\docker-wsl-setup.log
# -----------------------------------------------------------------------------
[CmdletBinding()]
param(
    [string]$Distro = "Debian",
    [string]$ProjectPath = "",
    [switch]$SkipTest,
    [switch]$Resume
)

# Native commands (wsl.exe) write to stderr; "Stop" would turn that into a crash on
# Windows PowerShell 5.1, so we check $LASTEXITCODE ourselves instead.
$ErrorActionPreference = "Continue"
$env:WSL_UTF8 = "1"   # make wsl.exe print UTF-8 instead of UTF-16

$RunOnceName = "J1softDockerWslSetup"
$LogDir = Join-Path $env:ProgramData "J1soft"
$LogFile = Join-Path $LogDir "docker-wsl-setup.log"
$TestPort = 18080

# ----------------------------------------------------------------------------- helpers
function Step($message) { Write-Host "`n==== $message ====" -ForegroundColor Cyan }
function Ok($message)   { Write-Host "  [OK]   $message" -ForegroundColor Green }
function Warn($message) { Write-Host "  [WARN] $message" -ForegroundColor Yellow }
function Info($message) { Write-Host "         $message" }
function Fail($message) {
    Write-Host "`n  [FAIL] $message" -ForegroundColor Red
    Write-Host "  Log file: $LogFile" -ForegroundColor Red
    try { Stop-Transcript | Out-Null } catch {}
    if (-not $Resume) { Read-Host "Press Enter to close" | Out-Null }
    exit 1
}

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Run wsl.exe, stream its output indented, return the exit code
# Simple function (no param block) so "-d" etc. pass through untouched;
# '--' is always quoted because a bare -- means end-of-parameters to PowerShell.
function Invoke-Wsl {
    $wslArgs = $args
    & wsl.exe @wslArgs 2>&1 | ForEach-Object { Write-Host "    $_" }
    return $LASTEXITCODE
}

# Run a command inside the distro as root, quietly; return exit code
function Test-InDistro([string]$Command) {
    & wsl.exe -d $Distro -u root '--' bash -c $Command *> $null
    return $LASTEXITCODE
}

# Same conversion the app uses: C:\a\b -> /mnt/c/a/b, \\wsl$\Debian\x -> /x
function ConvertTo-WslPath([string]$WinPath) {
    $full = [IO.Path]::GetFullPath($WinPath)
    if ($full -match '^\\\\wsl(\$|\.localhost)\\[^\\]+\\(.*)$') {
        return "/" + ($Matches[2] -replace '\\', '/')
    }
    if ($full -match '^([A-Za-z]):\\?(.*)$') {
        return "/mnt/" + $Matches[1].ToLower() + "/" + ($Matches[2] -replace '\\', '/')
    }
    return $full -replace '\\', '/'
}

function Get-WslDistros {
    $raw = (& wsl.exe --list --quiet 2>$null) -join "`n"
    $raw = $raw -replace "`0", ""
    return @($raw -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

# Run docker compose exactly like the app does
function Invoke-Compose([string]$Dir, [string]$File, [string]$EnvFile, [string[]]$ComposeArgs) {
    $args2 = @("-d", $Distro, "-u", "root", '--', "docker", "compose",
               "--project-directory", (ConvertTo-WslPath $Dir),
               "-f", (ConvertTo-WslPath (Join-Path $Dir $File)))
    if ($EnvFile) { $args2 += @("--env-file", (ConvertTo-WslPath (Join-Path $Dir $EnvFile))) }
    $args2 += $ComposeArgs
    return (Invoke-Wsl @args2)
}

# ----------------------------------------------------------------------------- elevation
if (-not (Test-IsAdmin)) {
    Write-Host "Requesting administrator rights..." -ForegroundColor Yellow
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-Distro", "`"$Distro`"")
    if ($ProjectPath) { $argList += @("-ProjectPath", "`"$ProjectPath`"") }
    if ($SkipTest) { $argList += "-SkipTest" }
    if ($Resume) { $argList += "-Resume" }
    try {
        Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
    } catch {
        Write-Host "Administrator rights are required. Right-click the script and choose 'Run as administrator'." -ForegroundColor Red
        Read-Host "Press Enter to close" | Out-Null
    }
    exit
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Start-Transcript -Path $LogFile -Append | Out-Null
Write-Host "J1soft Docker (WSL) setup - $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -ForegroundColor Cyan
if ($Resume) {
    Write-Host "Resuming after restart..." -ForegroundColor Yellow
    Remove-ItemProperty -Path "HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce" -Name $RunOnceName -ErrorAction SilentlyContinue
}

# ----------------------------------------------------------------------------- 1. system checks
Step "1/8 System check"
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
Info "$($os.Caption) (build $build), $env:PROCESSOR_ARCHITECTURE"
if ($build -lt 19041) {
    Fail "WSL2 needs Windows 10 version 2004 (build 19041) or newer. Run Windows Update first."
}
Ok "Windows build supports WSL2"

$cs = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
if ($cs.HypervisorPresent -or $cpu.VirtualizationFirmwareEnabled) {
    Ok "Hardware virtualization is available"
} else {
    Warn "Virtualization looks disabled. If WSL fails to start, enable Intel VT-x / AMD-V (SVM) in BIOS/UEFI."
}

$ramGB = [math]::Round($cs.TotalPhysicalMemory / 1GB)
$logical = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
$wslMemory = if ($ramGB -le 4) { "2GB" } elseif ($ramGB -le 8) { "4GB" } elseif ($ramGB -le 16) { "6GB" } else { "8GB" }
$wslCpu = [math]::Max(2, [math]::Min(8, [math]::Floor($logical / 2)))
Info "RAM: $ramGB GB | Logical processors: $logical"
Info "WSL will be limited to $wslMemory RAM and $wslCpu processors."

$freeGB = [math]::Round((Get-PSDrive -Name $env:SystemDrive.TrimEnd(':')).Free / 1GB)
if ($freeGB -lt 10) { Warn "Only $freeGB GB free on $env:SystemDrive. Docker images need space (10 GB+ recommended)." }
else { Ok "$freeGB GB free on $env:SystemDrive" }

if (Test-Path "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe") {
    Warn "Docker Desktop is installed. J1soft Services Manager uses Docker Desktop when it is running,"
    Warn "and the WSL Docker Engine otherwise. Don't run both at the same time (port conflicts)."
}

# ----------------------------------------------------------------------------- 2. features
Step "2/8 Enable WSL2 Windows features"
$restart = $false
foreach ($name in @("Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform")) {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $name).State
    if ($state -ne "Enabled") {
        Enable-WindowsOptionalFeature -Online -FeatureName $name -All -NoRestart | Out-Null
        $restart = $true
        Ok "Enabled $name"
    } else {
        Ok "$name already enabled"
    }
}
if ($restart) {
    # Resume this script automatically after the reboot
    $resumeCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Resume -Distro `"$Distro`""
    if ($ProjectPath) { $resumeCmd += " -ProjectPath `"$ProjectPath`"" }
    if ($SkipTest) { $resumeCmd += " -SkipTest" }
    Set-ItemProperty -Path "HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce" -Name $RunOnceName -Value $resumeCmd
    Warn "Windows must restart to activate WSL2. Setup continues automatically after you sign in again."
    try { Stop-Transcript | Out-Null } catch {}
    if ((Read-Host "Restart now? (Y/N)") -match "^[Yy]") { Restart-Computer -Force }
    else { Write-Host "Restart Windows when ready; setup will resume after sign-in." }
    exit 3010   # standard "restart required" code (the app shows a message for it)
}

# ----------------------------------------------------------------------------- 3. wsl update
Step "3/8 Update WSL and set WSL2 as default"
$code = Invoke-Wsl '--update'
if ($code -ne 0) { Warn "wsl --update returned $code (continuing; older WSL versions don't support it)" }
$code = Invoke-Wsl '--set-default-version' 2
if ($code -ne 0) { Fail "Could not set WSL2 as default. Install the WSL2 kernel update: https://aka.ms/wsl2kernel" }
Ok "WSL2 is the default version"

# ----------------------------------------------------------------------------- 4. distro
Step "4/8 Install $Distro"
if ((Get-WslDistros) -notcontains $Distro) {
    Info "Installing $Distro (this downloads ~100 MB)..."
    $code = Invoke-Wsl '--install' '-d' $Distro '--no-launch'
    if ($code -ne 0) { Fail "wsl --install -d $Distro failed (exit $code)." }
}

# Make sure the distro is registered and we can run as root (no interactive user setup needed)
if ((Test-InDistro "true") -ne 0) {
    $launcher = Get-Command "$($Distro.ToLower()).exe" -ErrorAction SilentlyContinue
    if ($launcher) {
        Info "Initializing $Distro..."
        & $launcher.Source install --root 2>&1 | ForEach-Object { Write-Host "    $_" }
    }
}
if ((Test-InDistro "true") -ne 0) {
    Fail "$Distro is installed but could not start. Open '$Distro' from the Start menu once, finish setup, then run this script again."
}
$ver = (& wsl.exe -l -v 2>$null) -join "`n" -replace "`0", ""
if ($ver -match "(?im)^\W*$([regex]::Escape($Distro))\s+\w+\s+1\s*$") {
    Info "Converting $Distro to WSL2..."
    Invoke-Wsl '--set-version' $Distro 2 | Out-Null
}
Ok "$Distro is ready (WSL2)"

# ----------------------------------------------------------------------------- 5. .wslconfig
Step "5/8 Configure WSL resources (.wslconfig)"
$wslConfigPath = Join-Path $env:USERPROFILE ".wslconfig"
$wslConfig = @"
# Written by J1soft Docker setup ($(Get-Date -Format 'yyyy-MM-dd'))
[wsl2]
memory=$wslMemory
processors=$wslCpu
swap=2GB
localhostForwarding=true
# keep the VM (and your containers) running when no terminal is open
vmIdleTimeout=-1

[experimental]
autoMemoryReclaim=gradual
"@
if (Test-Path $wslConfigPath) {
    $existing = Get-Content $wslConfigPath -Raw
    if ($existing -ne $wslConfig -and $existing -notmatch "Written by J1soft Docker setup") {
        $backup = "$wslConfigPath.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
        Copy-Item $wslConfigPath $backup
        Info "Existing .wslconfig backed up to $backup"
    }
}
Set-Content -Path $wslConfigPath -Value $wslConfig -Encoding ASCII
Ok "Wrote $wslConfigPath"

# ----------------------------------------------------------------------------- 6. docker
Step "6/8 Install Docker Engine + Compose inside $Distro"
$linuxProvision = @'
set -eu
export DEBIAN_FRONTEND=noninteractive

echo "Installing prerequisites..."
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg >/dev/null

if ! command -v dockerd >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "Adding Docker's official Debian repository..."
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  echo "Installing Docker Engine, Compose and Buildx..."
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
else
  echo "Docker already installed."
fi

# Rotate container logs so they can't fill the disk
mkdir -p /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
JSON
fi

echo "Enabling systemd in WSL..."
touch /etc/wsl.conf
if grep -q '^systemd=' /etc/wsl.conf; then
  sed -i 's/^systemd=.*/systemd=true/' /etc/wsl.conf
elif grep -q '^\[boot\]' /etc/wsl.conf; then
  sed -i '/^\[boot\]/a systemd=true' /etc/wsl.conf
else
  printf '\n[boot]\nsystemd=true\n' >> /etc/wsl.conf
fi

# Give the regular Linux user (if any) docker access too
LINUX_USER="$(getent passwd 1000 | cut -d: -f1 || true)"
if [ -n "$LINUX_USER" ]; then
  usermod -aG docker "$LINUX_USER"
  echo "Added $LINUX_USER to the docker group"
fi

# systemd isn't running yet (needs a WSL restart); enabling only creates symlinks
systemctl enable docker.service containerd.service >/dev/null 2>&1 || true
docker --version
docker compose version
'@
# Strip Windows line endings, otherwise bash fails on "\r"
$linuxProvision = $linuxProvision -replace "`r", ""
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($linuxProvision))
$code = Invoke-Wsl '-d' $Distro '-u' 'root' '--' bash -c "echo $payload | base64 -d | bash"
if ($code -ne 0) { Fail "Docker installation inside $Distro failed (exit $code). Check internet access and the log above." }
Ok "Docker Engine and Compose installed"

# ----------------------------------------------------------------------------- 7. restart + daemon
Step "7/8 Restart WSL and start Docker"
Warn "Restarting WSL - any other running WSL distros will be stopped."
Invoke-Wsl '--shutdown' | Out-Null
Start-Sleep -Seconds 3

$ready = $false
for ($i = 1; $i -le 30; $i++) {
    if ((Test-InDistro "docker info") -eq 0) { $ready = $true; break }
    if ($i -eq 5) {
        # systemd not active (old WSL)? start the daemon directly
        Test-InDistro "systemctl start docker || service docker start" | Out-Null
    }
    Start-Sleep -Seconds 3
}
if (-not $ready) { Fail "Docker daemon did not start inside $Distro. Try: wsl --shutdown, then run this script again." }
if ((Test-InDistro "ps -p 1 -o comm= | grep -qx systemd") -eq 0) { Ok "systemd is running (Docker starts automatically)" }
else { Warn "systemd is not active; the app will start Docker when needed (update WSL with: wsl --update)" }
Ok "Docker daemon is running"

# ----------------------------------------------------------------------------- 8. verify
Step "8/8 Verify with the same commands J1soft Services Manager uses"
$results = [ordered]@{}

$code = Invoke-Wsl '-d' $Distro '-u' 'root' '--' docker compose version
$results["wsl -d $Distro -u root -- docker compose version"] = ($code -eq 0)

if (-not $SkipTest) {
    # Not %TEMP%: it can be an 8.3 short path that WSL can't open. The space tests path quoting.
    $testDir = Join-Path $LogDir "docker test"
    New-Item -ItemType Directory -Force -Path $testDir | Out-Null
    Set-Content -Path (Join-Path $testDir "docker-compose.yml") -Encoding ASCII -Value @"
services:
  web:
    image: nginx:alpine
    container_name: j1soft_docker_test
    ports:
      - "`${TEST_PORT}:80"
"@
    Set-Content -Path (Join-Path $testDir ".env") -Encoding ASCII -Value "TEST_PORT=$TestPort"

    Info "Test project: $testDir  ->  $(ConvertTo-WslPath $testDir)"
    $results["compose config --services (compose file + .env)"] = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("config", "--services")) -eq 0)
    $results["compose pull"]  = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("pull")) -eq 0)
    $results["compose up -d"] = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("up", "-d")) -eq 0)
    $results["compose ps -a"] = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("ps", "-a")) -eq 0)

    $reachable = $false
    for ($i = 1; $i -le 10; $i++) {
        try {
            $r = Invoke-WebRequest -Uri "http://localhost:$TestPort" -UseBasicParsing -TimeoutSec 5
            if ($r.StatusCode -eq 200) { $reachable = $true; break }
        } catch {}
        Start-Sleep -Seconds 2
    }
    $results["Container port reachable from Windows (http://localhost:$TestPort)"] = $reachable

    $results["compose logs --tail=5"] = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("logs", "--tail=5")) -eq 0)
    $results["compose down"] = ((Invoke-Compose $testDir "docker-compose.yml" ".env" @("down")) -eq 0)
    Remove-Item -Recurse -Force $testDir -ErrorAction SilentlyContinue
}

if ($ProjectPath) {
    if (-not (Test-Path $ProjectPath)) {
        $results["Project folder exists: $ProjectPath"] = $false
    } else {
        $composeFile = Get-ChildItem -Path $ProjectPath -File |
            Where-Object { $_.Name -match '^(docker-)?compose([.\-][\w.\-]+)?\.ya?ml$' } |
            Sort-Object { @('compose.yaml','compose.yml','docker-compose.yaml','docker-compose.yml').IndexOf($_.Name.ToLower()) } -Descending |
            Select-Object -First 1
        if (-not $composeFile) {
            $results["Compose file found in $ProjectPath"] = $false
        } else {
            $envFile = if (Test-Path (Join-Path $ProjectPath ".env")) { ".env" } else { "" }
            Info "Your project: $($composeFile.Name)$(if ($envFile) { ' + .env' })"
            $results["Your project: config --services"] = ((Invoke-Compose $ProjectPath $composeFile.Name $envFile @("config", "--services")) -eq 0)
            $results["Your project: pull images"] = ((Invoke-Compose $ProjectPath $composeFile.Name $envFile @("pull")) -eq 0)
        }
    }
}

Write-Host "`n==== Results ====" -ForegroundColor Cyan
$allOk = $true
foreach ($k in $results.Keys) {
    if ($results[$k]) { Ok $k } else { Write-Host "  [FAIL] $k" -ForegroundColor Red; $allOk = $false }
}

try { Stop-Transcript | Out-Null } catch {}
if ($allOk) {
    Write-Host "`nDONE! Docker Engine is running in WSL ($Distro) without Docker Desktop." -ForegroundColor Green
    Write-Host "Open J1soft Services Manager, browse to your compose folder and press Start."
    Write-Host "Terminal usage:  wsl -d $Distro -u root -- docker compose ps"
} else {
    Write-Host "`nSome checks failed - see above. Log: $LogFile" -ForegroundColor Red
}
if (-not $Resume) { Read-Host "`nPress Enter to close" | Out-Null } else { Start-Sleep -Seconds 30 }
if (-not $allOk) { exit 1 }

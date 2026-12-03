const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

let mainWindow;
let logWindow = null;
let configPath = path.join(app.getPath('userData'), 'config.json');
let config = {
  dockerDirectory: null,
  composeFile: null,
  envFile: null,
  stopOnClose: false
};
let isQuitting = false;
// Project currently loaded in the UI (may differ from the remembered one)
let activeProject = null;

// Load config
function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      const data = fs.readFileSync(configPath, 'utf8');
      config = { ...config, ...JSON.parse(data) };
    }
  } catch (error) {
    console.error('Error loading config:', error);
  }
}

// Save config
function saveConfig() {
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  } catch (error) {
    console.error('Error saving config:', error);
  }
}

// Stop containers if configured
async function stopContainersOnClose() {
  const project = activeProject || projectFromConfig();
  if (config.stopOnClose && project) {
    try {
      await runCompose(project, ['down']);
      console.log('Containers stopped on app close');
    } catch (error) {
      console.error('Error stopping containers:', error);
    }
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 900,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    icon: path.join(__dirname, 'assets', 'icon.png')
  });

  mainWindow.loadFile('index.html');
  
  // Uncomment to open DevTools by default
  // mainWindow.webContents.openDevTools();
}

function createLogWindow() {
  if (logWindow) {
    logWindow.focus();
    return;
  }

  logWindow = new BrowserWindow({
    width: 1000,
    height: 600,
    parent: mainWindow,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    title: 'Docker Logs'
  });

  logWindow.loadFile('logs.html');

  logWindow.on('closed', () => {
    logWindow = null;
  });
}

app.whenReady().then(() => {
  loadConfig();
  createWindow();
});

app.on('before-quit', async (event) => {
  if (isQuitting) return;
  if (config.stopOnClose && (activeProject || projectFromConfig())) {
    event.preventDefault();
    isQuitting = true;
    await stopContainersOnClose();
    app.quit();
  }
});

app.on('will-quit', () => {
  stopWslKeepAlive();
});

app.on('window-all-closed', () => {
  // Quit on every platform; before-quit stops the containers first.
  // (Calling app.exit() here would kill the app before "docker compose down" finishes.)
  app.quit();
});


app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// ---------------------------------------------------------------------------
// Docker Compose helpers
// ---------------------------------------------------------------------------

// Matches docker-compose.yml, docker-compose.yaml, compose.yml, compose.yaml and
// variants such as docker-compose.prod.yml / compose-dev.yaml
const COMPOSE_NAME_RE = /^(docker-)?compose([.\-][\w.\-]+)?\.ya?ml$/i;
const YAML_RE = /\.ya?ml$/i;
// Matches .env, .env.production, production.env ...
const ENV_NAME_RE = /^(\.env(\..+)?|.+\.env)$/i;

// Scan a folder for compose files and env files
function scanDirectory(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    return { success: false, error: `Cannot read directory: ${error.message}` };
  }

  const files = entries.filter(e => e.isFile()).map(e => e.name);

  let composeFiles = files.filter(f => COMPOSE_NAME_RE.test(f));

  // Fallback: any yaml file that has a top-level "services:" key
  if (composeFiles.length === 0) {
    composeFiles = files.filter(f => {
      if (!YAML_RE.test(f)) return false;
      try {
        return /^services\s*:/m.test(fs.readFileSync(path.join(dirPath, f), 'utf8'));
      } catch {
        return false;
      }
    });
  }

  // Prefer the standard names first
  const priority = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
  composeFiles.sort((a, b) => {
    const pa = priority.indexOf(a.toLowerCase());
    const pb = priority.indexOf(b.toLowerCase());
    return (pb - pa) || a.localeCompare(b);
  });

  const envFiles = files.filter(f => ENV_NAME_RE.test(f)).sort((a, b) => {
    if (a === '.env') return -1;
    if (b === '.env') return 1;
    return a.localeCompare(b);
  });

  if (composeFiles.length === 0) {
    return { success: false, error: 'No docker-compose / compose .yml or .yaml file found in selected directory' };
  }

  return {
    success: true,
    path: dirPath,
    composeFiles,
    envFiles,
    defaultComposeFile: composeFiles[0],
    defaultEnvFile: envFiles.includes('.env') ? '.env' : null
  };
}

const IS_WINDOWS = process.platform === 'win32';
const WSL_DISTRO = () => config.wslDistro || 'Debian';

// Hide console windows (wsl.exe / docker.exe) on Windows; UTF-8 output from wsl.exe
const PROC_OPTS = { windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } };

// Promise wrapper around execFile that never rejects
function tryExec(bin, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(bin, args, { ...PROC_OPTS, timeout }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// Windows path -> path inside WSL:  C:\a\b -> /mnt/c/a/b,  \\wsl$\Debian\home\x -> /home/x
function toWslPath(winPath) {
  const unc = winPath.match(/^\\\\wsl(?:\$|\.localhost)\\[^\\]+\\(.*)$/i);
  if (unc) return '/' + unc[1].replace(/\\/g, '/');
  const drive = winPath.match(/^([A-Za-z]):[\\/]?(.*)$/);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`;
  return winPath.replace(/\\/g, '/');
}

// Docker in WSL: make sure the daemon is up (WSL may have just booted)
async function ensureWslDocker(distro) {
  const wsl = (cmd) => tryExec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'sh', '-c', cmd], 30000);
  for (let i = 0; i < 20; i++) {
    if ((await wsl('docker info >/dev/null 2>&1')).ok) return true;
    if (i === 2) await wsl('systemctl start docker 2>/dev/null || service docker start');
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

// Keep the WSL VM alive while the app runs, otherwise WSL shuts it down
// (and stops the containers) a few seconds after the last command exits.
let wslKeepAlive = null;
function startWslKeepAlive(distro) {
  if (wslKeepAlive) return;
  wslKeepAlive = spawn('wsl.exe', ['-d', distro, '-u', 'root', '--', 'sleep', 'infinity'], { ...PROC_OPTS, stdio: 'ignore' });
  wslKeepAlive.on('exit', () => { wslKeepAlive = null; });
}
function stopWslKeepAlive() {
  if (wslKeepAlive) { wslKeepAlive.kill(); wslKeepAlive = null; }
}

// Pick how to run compose:
//   1. native "docker compose" (Linux/macOS, or Docker Desktop on Windows) when its daemon answers
//   2. Windows only: Docker Engine inside WSL  ->  wsl -d Debian -u root -- docker compose ...
//   3. native docker CLI even if the daemon is down (errors will explain), then legacy docker-compose
let composeCmdPromise = null;
function getComposeCommand() {
  if (!composeCmdPromise) {
    composeCmdPromise = (async () => {
      const native = await tryExec('docker', ['compose', 'version']);
      if (native.ok && (!IS_WINDOWS || (await tryExec('docker', ['info'], 15000)).ok)) {
        return { bin: 'docker', baseArgs: ['compose'], label: 'Docker' };
      }

      if (IS_WINDOWS) {
        const distro = WSL_DISTRO();
        const wslCompose = await tryExec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'docker', 'compose', 'version'], 60000);
        if (wslCompose.ok) {
          await ensureWslDocker(distro);
          startWslKeepAlive(distro);
          return {
            bin: 'wsl.exe',
            baseArgs: ['-d', distro, '-u', 'root', '--', 'docker', 'compose'],
            wsl: true,
            label: `Docker Engine in WSL (${distro})`
          };
        }
      }

      if (native.ok) return { bin: 'docker', baseArgs: ['compose'], label: 'Docker' };
      if ((await tryExec('docker-compose', ['version'])).ok) {
        return { bin: 'docker-compose', baseArgs: [], label: 'docker-compose (v1)' };
      }
      return null;
    })().then((cmd) => {
      if (!cmd) composeCmdPromise = null; // retry next time
      return cmd;
    });
  }
  return composeCmdPromise;
}

// Build compose args for a project: { directory, composeFile, envFile }
function projectArgs(project, cmd) {
  if (!project || !project.directory || !project.composeFile) {
    throw new Error('No compose project selected');
  }
  const p = cmd && cmd.wsl ? toWslPath : (x) => x;
  const args = [
    '--project-directory', p(project.directory),
    '-f', p(path.join(project.directory, project.composeFile))
  ];
  if (project.envFile) {
    const envPath = path.join(project.directory, project.envFile);
    if (fs.existsSync(envPath)) {
      args.push('--env-file', p(envPath));
    }
  }
  return args;
}

async function buildCommand(project, subArgs) {
  const cmd = await getComposeCommand();
  if (!cmd) {
    throw new Error(IS_WINDOWS
      ? 'Docker not found. Run scripts\\Install-Docker-WSL.cmd (Docker in WSL) or install Docker Desktop.'
      : 'Docker Compose not found. Install Docker (with the compose plugin) or docker-compose.');
  }
  return {
    bin: cmd.bin,
    args: [...cmd.baseArgs, ...projectArgs(project, cmd), ...subArgs],
    cwd: project.directory
  };
}

// Run a compose sub-command for a project and collect its output
async function runCompose(project, subArgs) {
  const { bin, args, cwd } = await buildCommand(project, subArgs);
  return new Promise((resolve, reject) => {
    execFile(bin, args, { ...PROC_OPTS, cwd, maxBuffer: 50 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject({ error: (stderr && stderr.trim()) || error.message, stderr });
      } else {
        // compose writes progress (pull/up/down) to stderr
        resolve({ stdout, stderr, output: [stdout, stderr].filter(Boolean).join('\n').trim() });
      }
    });
  });
}

// Strip ANSI colour / cursor codes
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

// Run a compose sub-command and stream every output line to `sender`
// (renderer webContents) as it happens, via the 'command-output' channel.
async function runComposeStreaming(project, subArgs, sender) {
  const { bin, args, cwd } = await buildCommand(project, subArgs);

  return new Promise((resolve) => {
    const child = spawn(bin, args, { ...PROC_OPTS, cwd });
    const tail = []; // last lines, used as the error message on failure
    const buffers = { stdout: '', stderr: '' };

    const emit = (line, stream) => {
      line = line.replace(ANSI_RE, '').replace(/\s+$/, '');
      if (!line.trim()) return;
      tail.push(line);
      if (tail.length > 20) tail.shift();
      if (!sender.isDestroyed()) sender.send('command-output', { line, stream });
    };

    const onData = (stream) => (chunk) => {
      buffers[stream] += chunk.toString();
      const lines = buffers[stream].split(/\r\n|\n|\r/);
      buffers[stream] = lines.pop(); // keep incomplete last line
      lines.forEach(l => emit(l, stream));
    };

    child.stdout.on('data', onData('stdout'));
    child.stderr.on('data', onData('stderr'));

    child.on('error', (error) => {
      resolve({ success: false, error: error.message });
    });

    child.on('close', (code) => {
      emit(buffers.stdout, 'stdout');
      emit(buffers.stderr, 'stderr');
      if (code === 0) {
        resolve({ success: true });
      } else {
        const errLines = tail.filter(l => /error|denied|not found|failed|unauthorized/i.test(l));
        resolve({
          success: false,
          error: (errLines.length ? errLines : tail.slice(-3)).join('\n') || `exited with code ${code}`
        });
      }
    });
  });
}

async function streamingHandler(event, project, subArgs) {
  try {
    return await runComposeStreaming(project, subArgs, event.sender);
  } catch (error) {
    return { success: false, error: error.message || String(error) };
  }
}

function projectFromConfig() {
  if (!config.dockerDirectory || !config.composeFile) return null;
  return {
    directory: config.dockerDirectory,
    composeFile: config.composeFile,
    envFile: config.envFile || null
  };
}

// Wrap a compose call into an IPC-friendly result
async function composeHandler(project, subArgs) {
  try {
    const result = await runCompose(project, subArgs);
    return { success: true, output: result.output };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
}

// ---------------------------------------------------------------------------
// IPC Handlers
// ---------------------------------------------------------------------------
ipcMain.handle('get-config', async () => {
  return config;
});

ipcMain.handle('save-config', async (event, newConfig) => {
  config = { ...config, ...newConfig };
  saveConfig();
  return { success: true };
});

ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });

  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, error: 'No directory selected' };
  }
  return scanDirectory(result.filePaths[0]);
});

// ---------------------------------------------------------------------------
// Docker check & setup (Windows: Docker Engine in WSL via Install-Docker-WSL.ps1)
// ---------------------------------------------------------------------------
function getSetupScriptPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'scripts', 'Install-Docker-WSL.ps1'), // packaged app
    path.join(__dirname, 'scripts', 'windows', 'Install-Docker-WSL.ps1')        // npm start
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

const SETUP_LOG = path.join(process.env.ProgramData || 'C:\\ProgramData', 'J1soft', 'docker-wsl-setup.log');

// Returns { ready, platform, checks: [{ name, ok, detail }] }
async function checkDocker() {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  const nativeCompose = await tryExec('docker', ['compose', 'version']);
  const nativeDaemon = nativeCompose.ok && (await tryExec('docker', ['info'], 15000)).ok;

  if (!IS_WINDOWS) {
    add('Docker Compose installed', nativeCompose.ok, nativeCompose.stdout.trim());
    add('Docker daemon running', nativeDaemon);
    return { ready: nativeDaemon, platform: process.platform, checks };
  }

  const distro = WSL_DISTRO();
  if (nativeCompose.ok) add('Docker Desktop running', nativeDaemon, nativeDaemon ? 'will be used' : 'installed but not running');

  const wslStatus = await tryExec('wsl.exe', ['--status'], 30000);
  add('WSL installed', wslStatus.ok);

  let distroOk = false;
  if (wslStatus.ok) {
    const list = await tryExec('wsl.exe', ['--list', '--quiet'], 30000);
    const names = list.stdout.replace(/\0/g, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    distroOk = names.some(n => n.toLowerCase() === distro.toLowerCase());
  }
  add(`${distro} (WSL) installed`, distroOk);

  let composeOk = false;
  let daemonOk = false;
  if (distroOk) {
    const v = await tryExec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'docker', 'compose', 'version'], 60000);
    composeOk = v.ok;
    add(`Docker Compose in ${distro}`, composeOk, composeOk ? v.stdout.trim() : 'not installed');
    if (composeOk) {
      daemonOk = await ensureWslDocker(distro);
      add(`Docker daemon in ${distro} running`, daemonOk);
    }
  }

  return { ready: nativeDaemon || (composeOk && daemonOk), platform: 'win32', checks };
}

// Stream new lines of the setup transcript to the window while setup runs
function tailSetupLog(sender) {
  let offset = fs.existsSync(SETUP_LOG) ? fs.statSync(SETUP_LOG).size : 0;
  let encoding = null;
  let partial = '';

  const timer = setInterval(() => {
    try {
      if (!fs.existsSync(SETUP_LOG)) return;
      const size = fs.statSync(SETUP_LOG).size;
      if (size < offset) offset = 0; // file was recreated
      if (size === offset) return;

      if (!encoding) {
        const head = Buffer.alloc(2);
        const fd0 = fs.openSync(SETUP_LOG, 'r');
        fs.readSync(fd0, head, 0, 2, 0);
        fs.closeSync(fd0);
        encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf16le' : 'utf8';
      }
      let start = offset;
      if (encoding === 'utf16le' && start % 2) start--;

      const buf = Buffer.alloc(size - start);
      const fd = fs.openSync(SETUP_LOG, 'r');
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      offset = size;

      const text = partial + buf.toString(encoding).replace(/^\uFEFF/, '');
      const lines = text.split(/\r?\n/);
      partial = lines.pop();
      lines.forEach((line) => {
        if (line.trim() && !line.startsWith('*****') && !sender.isDestroyed()) {
          sender.send('command-output', { line, stream: 'setup' });
        }
      });
    } catch {
      // log may be locked for a moment; try again next tick
    }
  }, 1000);

  return () => clearInterval(timer);
}

// Run Install-Docker-WSL.ps1 elevated (UAC prompt) and wait for it to finish
async function runDockerSetup(sender, projectDir) {
  if (!IS_WINDOWS) {
    return { success: false, error: 'Automatic setup is only available on Windows. Install Docker Engine + Compose for your OS.' };
  }
  const script = getSetupScriptPath();
  if (!script) return { success: false, error: 'Setup script (Install-Docker-WSL.ps1) not found in the app folder.' };

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['Run setup', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Set up Docker',
    message: 'Install and configure Docker (WSL2 + Debian) on this PC?',
    detail: 'Windows will ask for administrator permission.\n\n' +
      'This enables WSL2, installs Debian and Docker Engine (no Docker Desktop), then tests it ' +
      'with the same commands this app uses. It can take 10-20 minutes and may need a Windows restart ' +
      '(setup continues automatically after you sign in).\n\nA PowerShell window will show the progress.'
  });
  if (response !== 0) return { success: false, cancelled: true, error: 'Setup cancelled' };

  // PowerShell single-quoted strings escape ' as ''
  const q = (x) => x.replace(/'/g, "''");
  let fileArgs = `-NoProfile -ExecutionPolicy Bypass -File "${script}" -Distro "${WSL_DISTRO()}"`;
  if (projectDir) fileArgs += ` -ProjectPath "${projectDir}"`;
  const psCommand =
    `try { $p = Start-Process -FilePath powershell.exe -Verb RunAs -PassThru -Wait ` +
    `-ArgumentList '${q(fileArgs)}'; exit $p.ExitCode } catch { exit 1223 }`;

  const stopTail = tailSetupLog(sender);
  const code = await new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand], {
      windowsHide: true
    });
    child.on('error', () => resolve(-1));
    child.on('close', (c) => resolve(c));
  });
  setTimeout(stopTail, 1500); // pick up the last lines

  // Re-detect which Docker to use now that setup ran
  composeCmdPromise = null;

  if (code === 0) return { success: true };
  if (code === 3010) return { success: false, restartRequired: true, error: 'Windows needs a restart. Setup will continue automatically after you sign in.' };
  if (code === 1223) return { success: false, cancelled: true, error: 'Administrator permission was not granted.' };
  return { success: false, error: `Setup finished with errors (exit code ${code}). See log: ${SETUP_LOG}` };
}

ipcMain.handle('docker-check', async () => {
  composeCmdPromise = null; // re-detect after the check
  return checkDocker();
});

ipcMain.handle('docker-setup', (event, projectDir) => runDockerSetup(event.sender, projectDir));

ipcMain.handle('get-docker-engine', async () => {
  const cmd = await getComposeCommand();
  return cmd ? { success: true, label: cmd.label, wsl: !!cmd.wsl } : { success: false };
});

ipcMain.handle('set-active-project', async (event, project) => {
  activeProject = project && project.directory && project.composeFile ? project : null;
  return { success: true };
});

ipcMain.handle('scan-directory', async (event, dirPath) => {
  return scanDirectory(dirPath);
});

ipcMain.handle('docker-up', (event, project) => streamingHandler(event, project, ['up', '-d']));

ipcMain.handle('docker-down', (event, project) => streamingHandler(event, project, ['down']));

ipcMain.handle('docker-restart', (event, project) => streamingHandler(event, project, ['restart']));

ipcMain.handle('docker-pull', (event, project) => streamingHandler(event, project, ['pull']));

ipcMain.handle('docker-status', (event, project) => composeHandler(project, ['ps', '-a']));

ipcMain.handle('docker-logs', (event, project, service) => {
  const args = ['logs', '--tail=100'];
  if (service) args.push(service);
  return composeHandler(project, args);
});

ipcMain.handle('docker-logs-follow', async (event, project, service) => {
  let cmd;
  try {
    const args = ['logs', '-f', '--tail=200'];
    if (service) args.push(service);
    cmd = await buildCommand(project, args);
  } catch (error) {
    return { success: false, error: error.message };
  }

  return new Promise((resolve) => {
    const child = spawn(cmd.bin, cmd.args, { ...PROC_OPTS, cwd: cmd.cwd });
    const send = (data) => {
      if (logWindow) logWindow.webContents.send('log-data', data.toString());
    };
    child.stdout.on('data', send);
    child.stderr.on('data', send);
    child.on('close', (code) => {
      if (logWindow) logWindow.webContents.send('log-end', code);
      resolve({ success: true });
    });
    if (logWindow) logWindow.once('closed', () => child.kill());
  });
});

ipcMain.on('open-log-window', () => {
  createLogWindow();
});

ipcMain.handle('get-services', async (event, project) => {
  try {
    const result = await runCompose(project, ['config', '--services']);
    const services = result.stdout.trim().split(/\r?\n/).filter(s => s);
    return { success: true, services };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
});

// ---------------------------------------------------------------------------
// SQL Server database files (.mdf / .ldf): list and copy to <project>/mssql/data
// ---------------------------------------------------------------------------

// Run a compose sub-command with `input` fed to its stdin. Scripts go through stdin so
// "$VARS" and quotes reach the container untouched (wsl.exe would expand them otherwise).
async function runComposeInput(project, subArgs, input, timeout = 180000) {
  const { bin, args, cwd } = await buildCommand(project, subArgs);
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { ...PROC_OPTS, cwd, timeout, maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const msg = [stdout, stderr].map(s => (s || '').trim()).filter(Boolean).join('\n');
          reject(new Error(msg || error.message));
        } else {
          resolve({ stdout, stderr });
        }
      });
    child.stdin.on('error', () => {}); // process may exit before reading everything
    child.stdin.end(input);
  });
}

// Parse "docker compose ps --format json" (JSON array on older compose, one object per line on newer)
function parseComposePs(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return trimmed.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }
}

// Name of the running SQL Server service in the project (the one using an mssql image)
async function findMssqlService(project) {
  const result = await runCompose(project, ['ps', '--format', 'json']);
  const rows = parseComposePs(result.stdout);
  const row = rows.find(r => /mssql/i.test(r.Image || '') && /running/i.test(r.State || 'running'));
  if (!row) throw new Error('No running SQL Server container found in this project. Start the services first.');
  return row.Service;
}

// Run T-SQL as "sa" inside the SQL Server container (password from the container's own env)
async function runSql(project, service, sql) {
  if (/__J1SQL__/.test(sql)) throw new Error('Invalid SQL text');
  const script = [
    'P="${MSSQL_SA_PASSWORD:-${SA_PASSWORD:-}}"',
    'if [ -z "$P" ]; then echo "MSSQL_SA_PASSWORD is not set in the SQL Server container" >&2; exit 2; fi',
    'if [ -x /opt/mssql-tools18/bin/sqlcmd ]; then S=/opt/mssql-tools18/bin/sqlcmd; X=-C; else S=/opt/mssql-tools/bin/sqlcmd; X=; fi',
    'Q=$(mktemp)',
    "cat > \"$Q\" <<'__J1SQL__'",
    sql,
    '__J1SQL__',
    '"$S" -S "localhost,${MSSQL_TCP_PORT:-1433}" -U sa -P "$P" $X -b -h -1 -W -s "|" -i "$Q"',
    'R=$?; rm -f "$Q"; exit $R',
    ''
  ].join('\n');
  const { stdout } = await runComposeInput(project, ['exec', '-T', service, 'bash', '-s'], script);
  return stdout;
}

const LIST_DB_FILES_SQL = `SET NOCOUNT ON;
SELECT d.name, f.type_desc, f.physical_name, CAST(f.size AS bigint) * 8, d.state_desc
FROM sys.master_files f
JOIN sys.databases d ON d.database_id = f.database_id
WHERE d.database_id > 4 AND f.type IN (0, 1)
ORDER BY d.name, f.type, f.file_id;`;

// -> [{ database, type: 'data'|'log', path, name, sizeKB, state }]  (user databases only)
async function listDbFiles(project, service) {
  const out = await runSql(project, service, LIST_DB_FILES_SQL);
  return out.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
    const [database, typeDesc, filePath, sizeKB, state] = line.split('|');
    if (!filePath || !filePath.startsWith('/')) return null;
    return {
      database,
      type: typeDesc === 'LOG' ? 'log' : 'data',
      path: filePath,
      name: path.posix.basename(filePath),
      sizeKB: Number(sizeKB) || 0,
      state: state || ''
    };
  }).filter(Boolean);
}

const sqlName = (name) => `[${String(name).replace(/]/g, ']]')}]`;

ipcMain.handle('db-files-list', async (event, project) => {
  try {
    const service = await findMssqlService(project);
    const files = await listDbFiles(project, service);
    return { success: true, service, files, target: path.join(project.directory, 'mssql', 'data') };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
});

// Copy the files of one database (all, or the given paths) to <project>/mssql/data.
// The database is taken OFFLINE during the copy so the files are consistent, then put back ONLINE.
ipcMain.handle('db-files-copy', async (event, project, database, paths) => {
  const sender = event.sender;
  const say = (line, stream = 'stdout') => { if (!sender.isDestroyed()) sender.send('command-output', { line, stream }); };
  let service;
  let tookOffline = false;
  try {
    service = await findMssqlService(project);
    // Re-read the list so only real files of this database can be copied
    const all = (await listDbFiles(project, service)).filter(f => f.database === database);
    if (all.length === 0) throw new Error(`Database "${database}" not found`);
    const files = paths && paths.length ? all.filter(f => paths.includes(f.path)) : all;
    if (files.length === 0) throw new Error('Selected file not found in the database');

    const targetDir = path.join(project.directory, 'mssql', 'data');
    fs.mkdirSync(targetDir, { recursive: true });
    const cmd = await getComposeCommand();

    if (/^ONLINE$/i.test(all[0].state)) {
      say(`Taking database ${database} offline...`);
      await runSql(project, service, `ALTER DATABASE ${sqlName(database)} SET OFFLINE WITH ROLLBACK IMMEDIATE;`);
      tookOffline = true;
    }

    const copied = [];
    for (const f of files) {
      const dest = path.join(targetDir, f.name);
      say(`Copying ${f.name} (${(f.sizeKB / 1024).toFixed(1)} MB)...`);
      await runCompose(project, ['cp', `${service}:${f.path}`, cmd && cmd.wsl ? toWslPath(dest) : dest]);
      copied.push({ name: f.name, dest, bytes: fs.existsSync(dest) ? fs.statSync(dest).size : null });
    }
    return { success: true, copied, target: targetDir };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  } finally {
    if (tookOffline) {
      try {
        say(`Bringing database ${database} back online...`);
        await runSql(project, service, `ALTER DATABASE ${sqlName(database)} SET ONLINE;`);
      } catch (error) {
        say(`Could not bring ${database} back online: ${error.message}. Restart SQL Server to recover.`, 'stderr');
      }
    }
  }
});

// Back up one database ('*' = every user database) to <project>/mssql/backup/<db>_<timestamp>.bak.
// The backup is written to a temp folder inside the container (not a Windows mount, which
// SQL Server can't write to reliably), copied out, then removed. Databases stay online.
const CONTAINER_BACKUP_DIR = '/var/opt/mssql/.j1-backup-tmp';

ipcMain.handle('db-backup', async (event, project, database) => {
  const sender = event.sender;
  const say = (line, stream = 'stdout') => { if (!sender.isDestroyed()) sender.send('command-output', { line, stream }); };
  let service;
  try {
    service = await findMssqlService(project);
    const known = [...new Set((await listDbFiles(project, service)).map(f => f.database))];
    const databases = database === '*' ? known : known.filter(d => d === database);
    if (databases.length === 0) throw new Error(database === '*' ? 'No user databases found' : `Database "${database}" not found`);

    const targetDir = path.join(project.directory, 'mssql', 'backup');
    fs.mkdirSync(targetDir, { recursive: true });
    const cmd = await getComposeCommand();
    await runComposeInput(project, ['exec', '-T', service, 'bash', '-s'], `mkdir -p '${CONTAINER_BACKUP_DIR}'\n`);

    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

    const backups = [];
    for (const db of databases) {
      const fileName = `${db.replace(/[^\w.-]+/g, '_')}_${stamp}.bak`;
      const inContainer = `${CONTAINER_BACKUP_DIR}/${fileName}`;
      const dest = path.join(targetDir, fileName);

      say(`Backing up ${db}...`);
      await runSql(project, service,
        `BACKUP DATABASE ${sqlName(db)} TO DISK = N'${inContainer.replace(/'/g, "''")}' ` +
        `WITH COPY_ONLY, INIT, CHECKSUM, NAME = N'${db.replace(/'/g, "''")} backup ${stamp}';`);

      say(`Saving ${fileName}...`);
      try {
        await runCompose(project, ['cp', `${service}:${inContainer}`, cmd && cmd.wsl ? toWslPath(dest) : dest]);
      } finally {
        await runComposeInput(project, ['exec', '-T', service, 'bash', '-s'], `rm -f '${inContainer}'\n`).catch(() => {});
      }
      backups.push({ database: db, name: fileName, dest, bytes: fs.existsSync(dest) ? fs.statSync(dest).size : null });
    }
    return { success: true, backups, target: targetDir };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
});

// ---------------------------------------------------------------------------
// Project info (which services use which images) and links to running services
// ---------------------------------------------------------------------------

// { services: [{ name, image }], hasMssql } from the resolved compose file (works while stopped)
ipcMain.handle('get-project-info', async (event, project) => {
  try {
    const result = await runCompose(project, ['config', '--format', 'json']);
    const cfg = JSON.parse(result.stdout);
    const services = Object.entries(cfg.services || {}).map(([name, svc]) => ({ name, image: svc.image || '' }));
    return { success: true, services, hasMssql: services.some(s => /mssql/i.test(s.image)) };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
});

// Database / cache images: their ports are not web pages, so they get no browser link
const NON_WEB_IMAGE_RE = /mssql|postgres|postgis|mysql|mariadb|mongo|redis|valkey|memcached|rabbitmq|elasticsearch|opensearch|cassandra|clickhouse|kafka|zookeeper/i;

// Links for running services: [{ service, port, url }]
ipcMain.handle('get-service-links', async (event, project) => {
  try {
    const result = await runCompose(project, ['ps', '--format', 'json']);
    const seen = new Set();
    const links = [];
    for (const row of parseComposePs(result.stdout)) {
      if (!/running/i.test(row.State || '') || NON_WEB_IMAGE_RE.test(row.Image || '')) continue;
      for (const pub of row.Publishers || []) {
        const port = Number(pub.PublishedPort);
        if (!port || (pub.Protocol && pub.Protocol !== 'tcp')) continue;
        const key = `${row.Service}:${port}`;
        if (seen.has(key)) continue; // same port listed for IPv4 and IPv6
        seen.add(key);
        links.push({ service: row.Service, port, url: `http://localhost:${port}` });
      }
    }
    links.sort((a, b) => a.service.localeCompare(b.service) || a.port - b.port);
    return { success: true, links };
  } catch (error) {
    return { success: false, error: error.error || error.message || String(error) };
  }
});

// Open a service link in the default browser (local http(s) addresses only)
ipcMain.handle('open-external', async (event, url) => {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { success: false, error: 'Invalid URL' };
  }
  if (!/^https?:$/.test(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    return { success: false, error: 'Only local service addresses can be opened' };
  }
  await shell.openExternal(parsed.toString());
  return { success: true };
});

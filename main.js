const { app, BrowserWindow, ipcMain, dialog } = require('electron');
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

app.on('window-all-closed', async () => {
  // await stopContainersOnClose();
  if (process.platform !== 'darwin') {
    app.quit();

  }
  app.exit(0)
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

// Detect "docker compose" (v2 plugin) vs legacy "docker-compose" (v1)
let composeCmdPromise = null;
function getComposeCommand() {
  if (!composeCmdPromise) {
    composeCmdPromise = new Promise((resolve) => {
      execFile('docker', ['compose', 'version'], (error) => {
        if (!error) return resolve({ bin: 'docker', baseArgs: ['compose'] });
        execFile('docker-compose', ['version'], (error2) => {
          if (!error2) return resolve({ bin: 'docker-compose', baseArgs: [] });
          composeCmdPromise = null; // retry next time
          resolve(null);
        });
      });
    });
  }
  return composeCmdPromise;
}

// Build compose args for a project: { directory, composeFile, envFile }
function projectArgs(project) {
  if (!project || !project.directory || !project.composeFile) {
    throw new Error('No compose project selected');
  }
  const args = [
    '--project-directory', project.directory,
    '-f', path.join(project.directory, project.composeFile)
  ];
  if (project.envFile) {
    const envPath = path.join(project.directory, project.envFile);
    if (fs.existsSync(envPath)) {
      args.push('--env-file', envPath);
    }
  }
  return args;
}

async function buildCommand(project, subArgs) {
  const cmd = await getComposeCommand();
  if (!cmd) {
    throw new Error('Docker Compose not found. Install Docker (with the compose plugin) or docker-compose.');
  }
  return {
    bin: cmd.bin,
    args: [...cmd.baseArgs, ...projectArgs(project), ...subArgs],
    cwd: project.directory
  };
}

// Run a compose sub-command for a project and collect its output
async function runCompose(project, subArgs) {
  const { bin, args, cwd } = await buildCommand(project, subArgs);
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, maxBuffer: 50 * 1024 * 1024 }, (error, stdout, stderr) => {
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
    const child = spawn(bin, args, { cwd });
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
    const child = spawn(cmd.bin, cmd.args, { cwd: cmd.cwd });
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

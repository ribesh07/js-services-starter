// Currently loaded compose project: { directory, composeFile, envFile }
let project = null;
let services = [];
// DB file dropdown: each option points at { database, paths: [] = all files | [path], label }
let dbChoices = [];

const elements = {
  selectDirBtn: document.getElementById('selectDirBtn'),
  currentPath: document.getElementById('currentPath'),
  filePickers: document.getElementById('filePickers'),
  composeSelect: document.getElementById('composeSelect'),
  envSelect: document.getElementById('envSelect'),
  controls: document.getElementById('controls'),
  serviceSelector: document.getElementById('serviceSelector'),
  serviceSelect: document.getElementById('serviceSelect'),
  upBtn: document.getElementById('upBtn'),
  downBtn: document.getElementById('downBtn'),
  restartBtn: document.getElementById('restartBtn'),
  pullBtn: document.getElementById('pullBtn'),
  statusBtn: document.getElementById('statusBtn'),
  logsBtn: document.getElementById('logsBtn'),
  clearBtn: document.getElementById('clearBtn'),
  output: document.getElementById('output'),
  busyIndicator: document.getElementById('busyIndicator'),
  setupBtn: document.getElementById('setupBtn'),
  dockerBadge: document.getElementById('dockerBadge'),
  dockerBadgeText: document.getElementById('dockerBadgeText'),
  busyText: document.getElementById('busyText'),
  fixDirectoryCheck: document.getElementById('fixDirectoryCheck'),
  stopOnCloseCheck: document.getElementById('stopOnCloseCheck'),
  dbFilesSection: document.getElementById('dbFilesSection'),
  dbFilesTarget: document.getElementById('dbFilesTarget'),
  dbFileSelect: document.getElementById('dbFileSelect'),
  dbLoadBtn: document.getElementById('dbLoadBtn'),
  dbCopyBtn: document.getElementById('dbCopyBtn'),
  dbBackupBtn: document.getElementById('dbBackupBtn'),
  dbBackupTarget: document.getElementById('dbBackupTarget'),
  linksSection: document.getElementById('linksSection'),
  linksRow: document.getElementById('linksRow'),
  statusSection: document.getElementById('statusSection'),
  outputToggleBtn: document.getElementById('outputToggleBtn')
};

// ---------------------------------------------------------------------------
// Output panel: hidden until the user opens it, presses Status / View Logs,
// or an error is shown
// ---------------------------------------------------------------------------
function setOutputVisible(visible) {
  elements.statusSection.classList.toggle('collapsed', !visible);
  elements.outputToggleBtn.classList.toggle('active', visible);
  elements.outputToggleBtn.textContent = visible ? '📜 Hide Output' : '📜 Show Output';
  elements.outputToggleBtn.setAttribute('aria-expanded', String(visible));
  if (visible) elements.output.scrollTop = elements.output.scrollHeight;
}

elements.outputToggleBtn.addEventListener('click', () => {
  setOutputVisible(elements.statusSection.classList.contains('collapsed'));
});

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------
function appendOutput(message, type = 'info') {
  if (message === undefined || message === null || message === '') return;
  const timestamp = new Date().toLocaleTimeString();
  const prefix = type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️';
  const className = type === 'error' ? 'error-msg' : type === 'success' ? 'success-msg' : '';

  if (type === 'error') setOutputVisible(true);

  const span = document.createElement('span');
  span.className = className;
  span.textContent = `[${timestamp}] ${prefix} ${message}\n`;

  // Only auto-scroll when the user is already at (or near) the bottom,
  // so scrolling back through long logs isn't interrupted.
  const box = elements.output;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(span);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// Live command output (Start / Stop / Restart / Pull)
// ---------------------------------------------------------------------------
// Pull progress lines look like " 40748add9f4f Downloading 6.443MB". Each layer
// gets one line in the box that is updated in place instead of adding hundreds.
const LAYER_RE = /^\s*([0-9a-f]{12})\s+(.*)$/;
let layerLines = new Map();

function resetLiveOutput() {
  layerLines = new Map();
}

function appendLiveLine(line) {
  const box = elements.output;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;

  const layer = line.match(LAYER_RE);
  let span = layer && layerLines.get(layer[1]);
  if (!span) {
    span = document.createElement('span');
    box.appendChild(span);
    if (layer) layerLines.set(layer[1], span);
  }
  span.className = /error|denied|failed|unauthorized/i.test(line)
    ? 'error-msg'
    : /\b(Pulled|Started|Running|Healthy|Created|Stopped|Removed|Pull complete|Already exists)\b/.test(line)
      ? 'success-msg'
      : '';
  span.textContent = `    ${line.trim()}\n`;

  if (atBottom) box.scrollTop = box.scrollHeight;
}

window.electronAPI.onCommandOutput(({ line }) => appendLiveLine(line));

function clearOutput() {
  elements.output.innerHTML = '';
}

function setButtonsDisabled(disabled) {
  [
    elements.upBtn, elements.downBtn, elements.restartBtn, elements.pullBtn,
    elements.statusBtn, elements.logsBtn, elements.selectDirBtn, elements.setupBtn,
    elements.composeSelect, elements.envSelect, elements.dbLoadBtn
  ].forEach(el => { el.disabled = disabled; });
  // DB file picker / copy button are only usable once a list is loaded
  elements.dbFileSelect.disabled = disabled || dbChoices.length === 0;
  updateDbButtons(disabled);
}

// ---------------------------------------------------------------------------
// Loading / busy state
// ---------------------------------------------------------------------------
// Tasks can nest (e.g. Start -> Status), so keep a stack of running tasks.
const busyTasks = [];
let busyTimer = null;

function renderBusy() {
  const task = busyTasks[busyTasks.length - 1];
  if (!task) {
    elements.busyIndicator.classList.remove('active');
    clearInterval(busyTimer);
    busyTimer = null;
    return;
  }
  const secs = Math.floor((Date.now() - busyTasks[0].startedAt) / 1000);
  elements.busyText.textContent = secs > 0 ? `${task.label} (${secs}s)` : task.label;
  elements.busyIndicator.classList.add('active');
}

// Show a spinner on `button` and the busy indicator until the returned function is called
function startBusy(label, button) {
  const task = { label, button, startedAt: Date.now() };
  busyTasks.push(task);

  if (button && !button.dataset.label) {
    button.dataset.label = button.textContent;
    button.classList.add('is-loading');
    button.textContent = '';
    const spinner = document.createElement('span');
    spinner.className = 'loading';
    button.append(spinner, ' ', button.dataset.label);
  } else {
    task.button = null; // button already showing a spinner from an outer task
  }

  setButtonsDisabled(true);
  renderBusy();
  if (!busyTimer) busyTimer = setInterval(renderBusy, 1000);

  return function endBusy() {
    const i = busyTasks.indexOf(task);
    if (i !== -1) busyTasks.splice(i, 1);
    if (task.button) {
      task.button.textContent = task.button.dataset.label;
      delete task.button.dataset.label;
      task.button.classList.remove('is-loading');
    }
    if (busyTasks.length === 0) setButtonsDisabled(false);
    renderBusy();
  };
}

// ---------------------------------------------------------------------------
// Project / config handling
// ---------------------------------------------------------------------------
async function persistConfig() {
  const remember = elements.fixDirectoryCheck.checked && project;
  await window.electronAPI.saveConfig({
    dockerDirectory: remember ? project.directory : null,
    composeFile: remember ? project.composeFile : null,
    envFile: remember ? project.envFile : null,
    stopOnClose: elements.stopOnCloseCheck.checked
  });
  await window.electronAPI.setActiveProject(project);
}

function fillSelect(select, items, selected, emptyLabel) {
  select.innerHTML = '';
  if (emptyLabel) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = emptyLabel;
    select.appendChild(opt);
  }
  items.forEach(item => {
    const opt = document.createElement('option');
    opt.value = item;
    opt.textContent = item;
    select.appendChild(opt);
  });
  select.value = selected || '';
}

// Apply a scan result from main ({ path, composeFiles, envFiles, ... })
async function applyScan(scan, preferred = {}) {
  const composeFile = scan.composeFiles.includes(preferred.composeFile)
    ? preferred.composeFile
    : scan.defaultComposeFile;
  const envFile = preferred.envFile !== undefined && (preferred.envFile === null || scan.envFiles.includes(preferred.envFile))
    ? preferred.envFile
    : scan.defaultEnvFile;

  project = { directory: scan.path, composeFile, envFile: envFile || null };

  elements.currentPath.textContent = scan.path;
  elements.currentPath.title = scan.path;
  fillSelect(elements.composeSelect, scan.composeFiles, composeFile);
  fillSelect(elements.envSelect, scan.envFiles, project.envFile, 'None');
  elements.filePickers.style.display = 'grid';
  elements.controls.style.display = 'grid';
  elements.dbFilesSection.style.display = 'none';
  resetDbFiles();
  clearLinks();

  appendOutput(`Compose file: ${composeFile}`, 'success');
  appendOutput(project.envFile ? `Env file: ${project.envFile}` : 'Env file: none');
  if (scan.composeFiles.length > 1) {
    appendOutput(`Found ${scan.composeFiles.length} compose files – choose one from the "Compose file" list.`);
  }

  await persistConfig();
  await loadServices();
  await checkStatus();
}

async function loadServices() {
  if (!project) return;
  const endBusy = startBusy('Loading services...');
  try {
    await loadServicesInner();
  } finally {
    endBusy();
  }
}

async function loadServicesInner() {
  services = [];
  elements.serviceSelect.innerHTML = '<option value="">All Services</option>';

  const result = await window.electronAPI.getServices(project);
  if (result.success && result.services) {
    services = result.services;
    services.forEach(service => {
      const option = document.createElement('option');
      option.value = service;
      option.textContent = service;
      elements.serviceSelect.appendChild(option);
    });
    elements.serviceSelector.style.display = 'block';
    appendOutput(`Services (${services.length}): ${services.join(', ')}`, 'success');
    await updateDbSectionVisibility();
  } else {
    elements.serviceSelector.style.display = 'none';
    appendOutput(`Could not read services: ${result.error}`, 'error');
  }
}

async function loadSavedConfig() {
  const config = await window.electronAPI.getConfig();

  // Always enforce stop-on-close
  elements.stopOnCloseCheck.checked = true;
  elements.stopOnCloseCheck.disabled = true;

  if (!config.dockerDirectory) {
    await persistConfig();
    return;
  }

  elements.fixDirectoryCheck.checked = true;
  const scan = await window.electronAPI.scanDirectory(config.dockerDirectory);
  if (!scan.success) {
    appendOutput(`Saved directory ${config.dockerDirectory}: ${scan.error}`, 'error');
    elements.fixDirectoryCheck.checked = false;
    await persistConfig();
    return;
  }

  appendOutput(`Auto-loaded directory: ${scan.path}`, 'success');
  await applyScan(scan, { composeFile: config.composeFile, envFile: config.envFile ?? undefined });
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------
elements.fixDirectoryCheck.addEventListener('change', async () => {
  await persistConfig();
  appendOutput(
    elements.fixDirectoryCheck.checked ? '✓ Directory will be remembered' : '✓ Directory will not be remembered',
    elements.fixDirectoryCheck.checked ? 'success' : 'info'
  );
});

elements.selectDirBtn.addEventListener('click', async () => {
  const result = await window.electronAPI.selectDirectory();

  if (result.success) {
    elements.fixDirectoryCheck.checked = true;
    appendOutput(`Directory selected: ${result.path}`, 'success');
    await applyScan(result);
  } else if (result.error) {
    appendOutput(result.error, 'error');
  }
});

elements.composeSelect.addEventListener('change', async () => {
  if (!project) return;
  project.composeFile = elements.composeSelect.value;
  appendOutput(`Compose file: ${project.composeFile}`, 'success');
  await persistConfig();
  await loadServices();
  await checkStatus();
});

elements.envSelect.addEventListener('change', async () => {
  if (!project) return;
  project.envFile = elements.envSelect.value || null;
  appendOutput(project.envFile ? `Env file: ${project.envFile}` : 'Env file: none');
  await persistConfig();
  await loadServices();
});

// Run a compose action with consistent UI feedback
async function runAction({ start, done, call, after, button, busyLabel }) {
  if (!project) return;

  const endBusy = startBusy(busyLabel || start, button);
  appendOutput(start);
  resetLiveOutput();
  try {
    const result = await call();
    if (result.success) {
      appendOutput(done, 'success');
      appendOutput(result.output);
      if (after) await after();
    } else {
      appendOutput(`Error: ${result.error}`, 'error');
    }
  } catch (error) {
    appendOutput(`Error: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
}

elements.upBtn.addEventListener('click', () => runAction({
  button: elements.upBtn,
  busyLabel: 'Starting services...',
  start: `Starting services from ${project?.composeFile}...`,
  done: 'Services started successfully!',
  call: () => window.electronAPI.dockerUp(project),
  after: checkStatus
}));

elements.downBtn.addEventListener('click', () => runAction({
  button: elements.downBtn,
  busyLabel: 'Stopping services...',
  start: 'Stopping services...',
  done: 'Services stopped successfully!',
  call: () => window.electronAPI.dockerDown(project),
  after: refreshLinks
}));

elements.restartBtn.addEventListener('click', () => runAction({
  button: elements.restartBtn,
  busyLabel: 'Restarting services...',
  start: 'Restarting services...',
  done: 'Services restarted successfully!',
  call: () => window.electronAPI.dockerRestart(project),
  after: checkStatus
}));

elements.pullBtn.addEventListener('click', () => runAction({
  button: elements.pullBtn,
  busyLabel: 'Pulling images...',
  start: `Pulling latest images for ${project?.composeFile}...`,
  done: 'Images pulled successfully!',
  call: () => window.electronAPI.dockerPull(project),
  after: async () => appendOutput('💡 Tip: press Start to recreate services with the new images')
}));

elements.statusBtn.addEventListener('click', () => {
  setOutputVisible(true);
  return checkStatus();
});

async function checkStatus() {
  if (!project) return;

  const endBusy = startBusy('Checking status...', elements.statusBtn);
  appendOutput('Checking service status...');
  try {
    const result = await window.electronAPI.dockerStatus(project);
    if (result.success) {
      appendOutput('Status retrieved:', 'success');
      appendOutput(result.output || 'No containers for this compose project.');
      await refreshLinks();
    } else {
      appendOutput(`Error: ${result.error}`, 'error');
    }
  } catch (error) {
    appendOutput(`Error: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
}

elements.logsBtn.addEventListener('click', () => {
  setOutputVisible(true);
  const service = elements.serviceSelect.value;
  const serviceText = service ? ` for ${service}` : '';
  return runAction({
    button: elements.logsBtn,
    busyLabel: 'Fetching logs...',
    start: `Fetching logs${serviceText}...`,
    done: `Logs${serviceText}:`,
    call: () => window.electronAPI.dockerLogs(project, service)
  });
});

elements.clearBtn.addEventListener('click', () => {
  clearOutput();
  appendOutput('Output cleared.');
});

// ---------------------------------------------------------------------------
// Database files (.mdf / .ldf) -> <compose folder>/mssql/data
// ---------------------------------------------------------------------------

function formatSize(kb) {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(2)} GB`;
  if (kb >= 1024) return `${(kb / 1024).toFixed(1)} MB`;
  return `${kb} KB`;
}

function resetDbFiles(message = 'Press "Load files" to list database files') {
  dbChoices = [];
  elements.dbFileSelect.innerHTML = '';
  const opt = document.createElement('option');
  opt.value = '';
  opt.textContent = message;
  elements.dbFileSelect.appendChild(opt);
  elements.dbFileSelect.disabled = true;
  updateDbButtons();
  if (project) {
    const sep = project.directory.includes('\\') ? '\\' : '/';
    elements.dbFilesTarget.textContent = `${project.directory}${sep}mssql${sep}data`;
    elements.dbBackupTarget.textContent = `${project.directory}${sep}mssql${sep}backup`;
  }
}

// Copy needs a real database/file; Backup also accepts "All databases" ('*')
function updateDbButtons(disabled = false) {
  const choice = dbChoices[Number(elements.dbFileSelect.value)];
  const selected = elements.dbFileSelect.value !== '' && choice;
  elements.dbCopyBtn.disabled = disabled || !selected || choice.database === '*';
  elements.dbBackupBtn.disabled = disabled || !selected;
}

function addDbChoice(parent, choice) {
  const opt = document.createElement('option');
  opt.value = String(dbChoices.length);
  opt.textContent = choice.label;
  dbChoices.push(choice);
  parent.appendChild(opt);
}

function fillDbFiles(files) {
  resetDbFiles(files.length ? 'Select a database or file...' : 'No user databases found');
  if (files.length) {
    addDbChoice(elements.dbFileSelect, { database: '*', paths: [], label: '★ All databases (backup only)' });
  }
  const byDb = new Map();
  files.forEach(f => {
    if (!byDb.has(f.database)) byDb.set(f.database, []);
    byDb.get(f.database).push(f);
  });

  byDb.forEach((dbFiles, database) => {
    const group = document.createElement('optgroup');
    const total = dbFiles.reduce((sum, f) => sum + f.sizeKB, 0);
    group.label = `${database}${/^ONLINE$/i.test(dbFiles[0].state) ? '' : ` (${dbFiles[0].state})`}`;
    addDbChoice(group, {
      database,
      paths: [],
      label: `All files of ${database} (${dbFiles.map(f => f.name).join(' + ')}, ${formatSize(total)})`
    });
    dbFiles.forEach(f => addDbChoice(group, {
      database,
      paths: [f.path],
      label: `${f.name}  –  ${f.type === 'log' ? 'log' : 'data'}, ${formatSize(f.sizeKB)}`
    }));
    elements.dbFileSelect.appendChild(group);
  });

  elements.dbFileSelect.disabled = dbChoices.length === 0;
}

elements.dbFileSelect.addEventListener('change', () => updateDbButtons());

elements.dbBackupBtn.addEventListener('click', async () => {
  const choice = dbChoices[Number(elements.dbFileSelect.value)];
  if (!project || !choice) return;
  const what = choice.database === '*' ? 'all databases' : choice.database;

  const endBusy = startBusy(`Backing up ${what}...`, elements.dbBackupBtn);
  appendOutput(`Backing up ${what} to ${elements.dbBackupTarget.textContent}...`);
  resetLiveOutput();
  try {
    const result = await window.electronAPI.dbBackup(project, choice.database);
    if (result.success) {
      result.backups.forEach(b => appendOutput(
        `Backup of ${b.database} saved: ${b.dest}${b.bytes != null ? ` (${formatSize(Math.round(b.bytes / 1024))})` : ''}`, 'success'));
    } else {
      appendOutput(`Backup failed: ${result.error}`, 'error');
    }
  } catch (error) {
    appendOutput(`Backup failed: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
});

elements.dbLoadBtn.addEventListener('click', async () => {
  if (!project) return;
  const endBusy = startBusy('Reading database files...', elements.dbLoadBtn);
  appendOutput('Reading database files from SQL Server...');
  try {
    const result = await window.electronAPI.dbFilesList(project);
    if (result.success) {
      fillDbFiles(result.files);
      const dbCount = new Set(result.files.map(f => f.database)).size;
      appendOutput(`Found ${result.files.length} file(s) in ${dbCount} database(s) (service: ${result.service})`, 'success');
    } else {
      resetDbFiles('Could not load files – see output');
      appendOutput(`Error: ${result.error}`, 'error');
    }
  } catch (error) {
    appendOutput(`Error: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
});

elements.dbCopyBtn.addEventListener('click', async () => {
  const choice = dbChoices[Number(elements.dbFileSelect.value)];
  if (!project || !choice) return;

  const ok = confirm(
    `Copy ${choice.paths.length ? 'this file' : `all files of "${choice.database}"`} to\n` +
    `${elements.dbFilesTarget.textContent} ?\n\n` +
    `Database "${choice.database}" will be taken OFFLINE while copying (open connections are closed) ` +
    `and brought back ONLINE afterwards.\nExisting files with the same name are overwritten.`
  );
  if (!ok) return;

  const endBusy = startBusy(`Copying ${choice.database} files...`, elements.dbCopyBtn);
  appendOutput(`Copying ${choice.paths.length ? choice.label : `all files of ${choice.database}`}...`);
  resetLiveOutput();
  try {
    const result = await window.electronAPI.dbFilesCopy(project, choice.database, choice.paths);
    if (result.success) {
      result.copied.forEach(c => appendOutput(
        `Saved ${c.dest}${c.bytes != null ? ` (${formatSize(Math.round(c.bytes / 1024))})` : ''}`, 'success'));
    } else {
      appendOutput(`Error: ${result.error}`, 'error');
    }
  } catch (error) {
    appendOutput(`Error: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
});

// ---------------------------------------------------------------------------
// Database Files section: only for projects with a SQL Server (mssql) service
// ---------------------------------------------------------------------------
async function updateDbSectionVisibility() {
  if (!project) return;
  try {
    const info = await window.electronAPI.getProjectInfo(project);
    const show = !!(info.success && info.hasMssql);
    elements.dbFilesSection.style.display = show ? 'block' : 'none';
    if (!show) resetDbFiles();
  } catch {
    elements.dbFilesSection.style.display = 'none';
  }
}

// ---------------------------------------------------------------------------
// Links to running services (opened in the default browser)
// ---------------------------------------------------------------------------
function clearLinks() {
  elements.linksRow.innerHTML = '';
  elements.linksSection.style.display = 'none';
}

async function refreshLinks() {
  if (!project) return clearLinks();
  let result;
  try {
    result = await window.electronAPI.getServiceLinks(project);
  } catch {
    return clearLinks();
  }
  if (!result.success || result.links.length === 0) return clearLinks();

  elements.linksRow.innerHTML = '';
  result.links.forEach(link => {
    const btn = document.createElement('button');
    btn.className = 'link-btn';
    btn.title = `Open ${link.url} in your browser`;
    btn.append(`🌐 ${link.service}`);
    const port = document.createElement('span');
    port.className = 'link-port';
    port.textContent = `:${link.port}`;
    btn.appendChild(port);
    btn.addEventListener('click', async () => {
      const res = await window.electronAPI.openExternal(link.url);
      if (!res.success) appendOutput(`Could not open ${link.url}: ${res.error}`, 'error');
    });
    elements.linksRow.appendChild(btn);
  });
  elements.linksSection.style.display = 'block';
}

// Initial message
appendOutput('Services initialized.');
appendOutput('Select a directory containing a docker-compose / compose .yml or .yaml file to get started.');

// ---------------------------------------------------------------------------
// Docker check & setup (top-right button)
// ---------------------------------------------------------------------------
function setDockerBadge(state, text) {
  elements.dockerBadge.classList.remove('ok', 'bad');
  if (state) elements.dockerBadge.classList.add(state);
  elements.dockerBadgeText.textContent = text;
  elements.setupBtn.classList.toggle('attention', state === 'bad');
}

async function refreshDockerEngine() {
  const engine = await window.electronAPI.getDockerEngine();
  if (engine.success) {
    setDockerBadge('ok', engine.wsl ? 'Docker (WSL) ready' : 'Docker ready');
    appendOutput(`Using ${engine.label}`, 'success');
  } else {
    setDockerBadge('bad', 'Docker not set up');
    appendOutput('Docker was not found. Click "Check & Setup Docker" (top right) to install and configure it.', 'error');
  }
  return engine;
}

async function runDockerCheck() {
  const result = await window.electronAPI.dockerCheck();
  appendOutput('Docker check:');
  result.checks.forEach((c) => {
    appendOutput(`${c.ok ? '✔' : '✘'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`, c.ok ? 'success' : 'error');
  });
  return result;
}

elements.setupBtn.addEventListener('click', async () => {
  let endBusy = startBusy('Checking Docker...', elements.setupBtn);
  try {
    const check = await runDockerCheck();

    if (check.ready) {
      appendOutput('Docker is installed and running — nothing to set up.', 'success');
      await refreshDockerEngine();
      return;
    }

    if (check.platform !== 'win32') {
      setDockerBadge('bad', 'Docker not running');
      appendOutput('Install Docker Engine with the Compose plugin and start it, then click "Check & Setup Docker" again.', 'error');
      return;
    }

    endBusy();
    endBusy = startBusy('Setting up Docker (follow the PowerShell window)...', elements.setupBtn);
    appendOutput('Starting Docker setup. Approve the administrator prompt; progress also appears below.');
    resetLiveOutput();

    const result = await window.electronAPI.dockerSetup(project ? project.directory : null);
    if (result.success) {
      appendOutput('Docker setup finished successfully!', 'success');
      const engine = await refreshDockerEngine();
      if (engine.success && project) {
        await loadServices();
        await checkStatus();
      }
    } else if (result.restartRequired) {
      setDockerBadge('bad', 'Restart required');
      appendOutput(result.error, 'error');
    } else {
      appendOutput(result.error, result.cancelled ? 'info' : 'error');
    }
  } catch (error) {
    appendOutput(`Error: ${error.message || error}`, 'error');
  } finally {
    endBusy();
  }
});

// Show which Docker the app will use (native / Docker Desktop / Docker in WSL)
refreshDockerEngine();

// Load saved configuration
loadSavedConfig();

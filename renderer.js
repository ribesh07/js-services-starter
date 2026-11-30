// Currently loaded compose project: { directory, composeFile, envFile }
let project = null;
let services = [];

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
  stopOnCloseCheck: document.getElementById('stopOnCloseCheck')
};

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------
function appendOutput(message, type = 'info') {
  if (message === undefined || message === null || message === '') return;
  const timestamp = new Date().toLocaleTimeString();
  const prefix = type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️';
  const className = type === 'error' ? 'error-msg' : type === 'success' ? 'success-msg' : '';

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
    elements.composeSelect, elements.envSelect
  ].forEach(el => { el.disabled = disabled; });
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
  call: () => window.electronAPI.dockerDown(project)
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

elements.statusBtn.addEventListener('click', checkStatus);

async function checkStatus() {
  if (!project) return;

  const endBusy = startBusy('Checking status...', elements.statusBtn);
  appendOutput('Checking service status...');
  try {
    const result = await window.electronAPI.dockerStatus(project);
    if (result.success) {
      appendOutput('Status retrieved:', 'success');
      appendOutput(result.output || 'No containers for this compose project.');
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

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

  elements.output.appendChild(span);
  elements.output.scrollTop = elements.output.scrollHeight;
}

function clearOutput() {
  elements.output.innerHTML = '';
}

function setButtonsDisabled(disabled) {
  [
    elements.upBtn, elements.downBtn, elements.restartBtn, elements.pullBtn,
    elements.statusBtn, elements.logsBtn, elements.selectDirBtn,
    elements.composeSelect, elements.envSelect
  ].forEach(el => { el.disabled = disabled; });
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
async function runAction({ start, done, call, after }) {
  if (!project) return;

  setButtonsDisabled(true);
  appendOutput(start);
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
    setButtonsDisabled(false);
  }
}

elements.upBtn.addEventListener('click', () => runAction({
  start: `Starting services from ${project?.composeFile}...`,
  done: 'Services started successfully!',
  call: () => window.electronAPI.dockerUp(project),
  after: checkStatus
}));

elements.downBtn.addEventListener('click', () => runAction({
  start: 'Stopping services...',
  done: 'Services stopped successfully!',
  call: () => window.electronAPI.dockerDown(project)
}));

elements.restartBtn.addEventListener('click', () => runAction({
  start: 'Restarting services...',
  done: 'Services restarted successfully!',
  call: () => window.electronAPI.dockerRestart(project),
  after: checkStatus
}));

elements.pullBtn.addEventListener('click', () => runAction({
  start: `Pulling latest images for ${project?.composeFile}...`,
  done: 'Images pulled successfully!',
  call: () => window.electronAPI.dockerPull(project),
  after: async () => appendOutput('💡 Tip: press Start to recreate services with the new images')
}));

elements.statusBtn.addEventListener('click', checkStatus);

async function checkStatus() {
  if (!project) return;

  setButtonsDisabled(true);
  appendOutput('Checking service status...');
  try {
    const result = await window.electronAPI.dockerStatus(project);
    if (result.success) {
      appendOutput('Status retrieved:', 'success');
      appendOutput(result.output || 'No containers for this compose project.');
    } else {
      appendOutput(`Error: ${result.error}`, 'error');
    }
  } finally {
    setButtonsDisabled(false);
  }
}

elements.logsBtn.addEventListener('click', () => {
  const service = elements.serviceSelect.value;
  const serviceText = service ? ` for ${service}` : '';
  return runAction({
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

// Load saved configuration
loadSavedConfig();

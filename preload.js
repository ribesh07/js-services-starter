const { contextBridge, ipcRenderer } = require('electron');

// `project` is { directory, composeFile, envFile }
contextBridge.exposeInMainWorld('electronAPI', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  scanDirectory: (dirPath) => ipcRenderer.invoke('scan-directory', dirPath),
  dockerCheck: () => ipcRenderer.invoke('docker-check'),
  dockerSetup: (projectDir) => ipcRenderer.invoke('docker-setup', projectDir),
  getDockerEngine: () => ipcRenderer.invoke('get-docker-engine'),
  setActiveProject: (project) => ipcRenderer.invoke('set-active-project', project),
  dockerUp: (project) => ipcRenderer.invoke('docker-up', project),
  dockerDown: (project) => ipcRenderer.invoke('docker-down', project),
  dockerRestart: (project) => ipcRenderer.invoke('docker-restart', project),
  dockerPull: (project) => ipcRenderer.invoke('docker-pull', project),
  dockerStatus: (project) => ipcRenderer.invoke('docker-status', project),
  dockerLogs: (project, service) => ipcRenderer.invoke('docker-logs', project, service),
  dockerLogsFollow: (project, service) => ipcRenderer.invoke('docker-logs-follow', project, service),
  getServices: (project) => ipcRenderer.invoke('get-services', project),
  getProjectInfo: (project) => ipcRenderer.invoke('get-project-info', project),
  getServiceLinks: (project) => ipcRenderer.invoke('get-service-links', project),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  // SQL Server .mdf / .ldf files -> <compose folder>/mssql/data
  dbFilesList: (project) => ipcRenderer.invoke('db-files-list', project),
  dbFilesCopy: (project, database, paths) => ipcRenderer.invoke('db-files-copy', project, database, paths),
  // BACKUP DATABASE -> <compose folder>/mssql/backup  (database '*' = all user databases)
  dbBackup: (project, database) => ipcRenderer.invoke('db-backup', project, database),
  openLogWindow: () => ipcRenderer.send('open-log-window'),
  onLogData: (callback) => ipcRenderer.on('log-data', (event, data) => callback(data)),
  // Live output lines from Start / Stop / Restart / Pull: { line, stream }
  onCommandOutput: (callback) => ipcRenderer.on('command-output', (event, data) => callback(data)),
  onLogEnd: (callback) => ipcRenderer.on('log-end', (event, code) => callback(code))
});

// =====================================================
// Watchnow - Main Application Logic
// =====================================================

// DOM Elements
const loginScreen = document.getElementById('login-screen');
const devicesScreen = document.getElementById('devices-screen');
const deviceDetailsScreen = document.getElementById('device-details-screen');
const photosScreen = document.getElementById('photos-screen');
const videosScreen = document.getElementById('videos-screen');
const deviceLogScreen = document.getElementById('device-log-screen');
const settingsScreen = document.getElementById('settings-screen');
const viewerScreen = document.getElementById('viewer-screen');
const filesScreen = document.getElementById('files-screen');
const uploadedFilesScreen = document.getElementById('uploaded-files-screen');
const remoteScreen = document.getElementById('remote-screen');
const googleLoginBtn = document.getElementById('google-login-btn');
const activationLoginBtn = document.getElementById('activation-login-btn');
const activationInputBox = document.getElementById('activation-input-box');
const activationCodeInput = document.getElementById('activation-code-input');
const activationSubmitBtn = document.getElementById('activation-submit-btn');
const logoutBtn = document.getElementById('logout-btn');
const settingsBtn = document.getElementById('settings-btn');
const settingsBackBtn = document.getElementById('settings-back-btn');
const backBtn = document.getElementById('back-btn');
const detailsBackBtn = document.getElementById('details-back-btn');
const photosBackBtn = document.getElementById('photos-back-btn');
const devicesList = document.getElementById('devices-list');
const emptyState = document.getElementById('empty-state');
const activationCodeDisplay = document.getElementById('activation-code-display');
const copyCodeBtn = document.getElementById('copy-code-btn');
const remoteVideo = document.getElementById('remote-video');
const noStream = document.getElementById('no-stream');
const viewerTitle = document.getElementById('viewer-title');
const detailsTitle = document.getElementById('details-title');
const deviceStatusInfo = document.getElementById('device-status-info');
const cloudBackupGrid = document.getElementById('cloud-backup-grid');
const cloudBackupStatus = document.getElementById('cloud-backup-status');
const loadCloudBackupsBtn = document.getElementById('load-cloud-backups-btn');

// State
let currentUser = null;
let currentUid = null;
let currentOwnerToken = localStorage.getItem('watchnow_owner_token') || null;
let currentDeviceId = null;
let cameraLogRef = null;
let cameraLogLines = [];
let currentDeviceData = null;
let peerConnection = null;
let pictureWatch = null;
let signalingRef = null;
let inboundStream = null;
let pendingSenderCandidates = [];
let cameraEnabled = true;
let offerListener = null;
let senderCandidatesListener = null;

function showStatus(msg) {
  const existing = document.getElementById('status-msg');
  if (existing) existing.remove();
  const div = document.createElement('div');
  div.id = 'status-msg';
  div.style.cssText = 'position:fixed;bottom:20px;left:20px;right:20px;background:#1e293b;color:white;padding:12px;border-radius:8px;z-index:30000;font-size:14px;text-align:center;';
  div.textContent = msg;
  document.body.appendChild(div);
  setTimeout(() => div.remove(), 4000);
}

function generateActivationCode() {
  return 'WN-' + Math.random().toString(36).substring(2, 10).toUpperCase() + Math.random().toString(36).substring(2, 6).toUpperCase();
}

function generateQR(code) {
  const canvas = document.getElementById('activation-qr');
  if (!canvas || !code) return;
  QRCode.toCanvas(canvas, code, { width: 200, margin: 2 }, function (error) {
    if (error) console.error(error);
  });
}

async function sendCommand(command) {
  if (!currentDeviceId) {
    showStatus('Select a device first');
    return false;
  }
  try {
    await database.ref(`commands/${currentDeviceId}`).push(command);
    showStatus(command.replace(/_/g, ' ') + ' command sent');
    return true;
  } catch (error) {
    console.error('Command write failed:', error);
    showStatus('Could not send command: ' + error.message);
    return false;
  }
}

function getSignalBars(bars) {
  const filled = '▮'.repeat(Math.max(0, Math.min(4, bars || 0)));
  const empty = '▯'.repeat(4 - (bars || 0));
  return filled + empty;
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatDuration(ms) {
  if (!ms) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min + ':' + sec.toString().padStart(2, '0');
}

// =====================================================
// Auth - Google
// =====================================================

auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(err => console.error(err));

googleLoginBtn.addEventListener('click', async () => {
  const provider = new firebase.auth.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    googleLoginBtn.disabled = true;
    googleLoginBtn.textContent = 'Opening Google...';
    showStatus('Opening Google login...');
    await auth.signInWithPopup(provider);
  } catch (error) {
    console.error(error);
    showStatus('Login failed: ' + error.message);
    googleLoginBtn.disabled = false;
    googleLoginBtn.innerHTML = `<img src="https://www.gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg" alt="Google" /> Continue with Google`;
  }
});

auth.onAuthStateChanged((user) => {
  if (user) {
    currentUser = user;
    currentUid = user.uid;
    localStorage.setItem('watchnow_uid', currentUid);

    // Authentication is complete: do not keep the user on the login screen
    // while activation-code/database synchronisation is running.
    showScreen('devices');
    loadDevices();
    ensureActivationCode(user.uid).catch(error => {
      console.error('Activation-code setup failed:', error);
      showStatus('Signed in, but activation-code setup could not finish: ' + error.message);
    });
  } else if (!currentUid) {
    showScreen('login');
  }
});

async function ensureActivationCode(uid) {
  const codeRef = database.ref(`users/${uid}/activationCode`);
  const snap = await codeRef.once('value');
  let code = snap.val();
  if (!snap.exists()) {
    code = generateActivationCode();
    await codeRef.set(code);
    await database.ref(`activationCodes/${code}`).set({ uid: uid });
  }

  // Keep the permanent Firebase activation code in sync with the Cloudflare device-redemption database.
  // Google sign-in supplies the Firebase ID token required by the Worker.
  try {
    const signedInUser = auth.currentUser;
    if (!signedInUser) throw new Error('Google authentication is not available');
    const idToken = await signedInUser.getIdToken();
    const response = await fetch('https://partypark-backend.a6h7a3.workers.dev/v1/activation-codes', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ code })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Cloudflare sync failed (${response.status})`);
  } catch (error) {
    console.warn('Cloud activation-code sync failed:', error);
    showStatus('Signed in, but cloud backup pairing could not sync: ' + error.message);
  }
}

// =====================================================
// Activation Code Login
// =====================================================

activationLoginBtn.addEventListener('click', () => {
  activationInputBox.classList.remove('hidden');
  activationLoginBtn.classList.add('hidden');
});

activationSubmitBtn.addEventListener('click', async () => {
  const code = activationCodeInput.value.trim().toUpperCase();
  if (!code) {
    showStatus('Please enter activation code');
    return;
  }

  activationSubmitBtn.disabled = true;
  activationSubmitBtn.textContent = 'Checking...';

  try {
    const snap = await database.ref(`activationCodes/${code}`).once('value');
    if (snap.exists()) {
      const data = snap.val();
      const ownerSessionResponse = await fetch(`${PARTY_PARK_API}/v1/owner/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      const ownerSession = await ownerSessionResponse.json().catch(() => ({}));
      if (!ownerSessionResponse.ok || !ownerSession.ownerToken) throw new Error(ownerSession.error || 'Could not create a secure owner session');
      currentOwnerToken = ownerSession.ownerToken;
      localStorage.setItem('watchnow_owner_token', currentOwnerToken);
      currentUid = data.uid;
      currentUser = { uid: currentUid };
      localStorage.setItem('watchnow_uid', currentUid);
      showStatus('Login successful');
      showScreen('devices');
      loadDevices();
    } else {
      showStatus('Invalid activation code');
    }
  } catch (err) {
    showStatus('Error: ' + err.message);
  }

  activationSubmitBtn.disabled = false;
  activationSubmitBtn.textContent = 'Continue';
});

const savedUid = localStorage.getItem('watchnow_uid');
if (savedUid) {
  currentUid = savedUid;
  currentUser = { uid: savedUid };
  showScreen('devices');
  try { loadDevices(); } catch (error) { console.error('Could not start the device list', error); }
}

// =====================================================
// Logout
// =====================================================

logoutBtn.addEventListener('click', async () => {
  localStorage.removeItem('watchnow_uid');
  localStorage.removeItem('watchnow_owner_token');
  currentOwnerToken = null;
  currentUid = null;
  currentUser = null;
  detachDeviceWatchers();
  latestDevices = {};
  await auth.signOut();
  showScreen('login');
  activationInputBox.classList.add('hidden');
  activationLoginBtn.classList.remove('hidden');
  showStatus('Logged out');
});

// =====================================================
// Settings
// =====================================================

settingsBtn.addEventListener('click', async () => {
  showScreen('settings');
  try {
    updateHiddenDevicesButton();
    if (currentUid) {
      const snap = await database.ref(`users/${currentUid}/activationCode`).once('value');
      const code = snap.val() || 'Not found';
      activationCodeDisplay.textContent = code;
      if (code && code !== 'Not found') generateQR(code);
    }
  } catch (error) {
    showStatus(error.message || 'Settings could not finish loading');
  }
});

settingsBackBtn.addEventListener('click', () => {
  showScreen('devices');
});

document.getElementById('show-hidden-devices-btn').addEventListener('click', () => {
  showHiddenDevices = !showHiddenDevices;
  localStorage.setItem('watchnow_show_hidden', showHiddenDevices ? '1' : '0');
  updateHiddenDevicesButton();
  renderDevices(latestDevices);
  showStatus(showHiddenDevices ? 'Hidden devices are shown under Hidden devices' : 'Hidden devices are off the home screen');
});

copyCodeBtn.addEventListener('click', () => {
  const code = activationCodeDisplay.textContent;
  if (code && code !== 'Loading...' && code !== 'Not found') {
    navigator.clipboard.writeText(code).then(() => {
      showStatus('Activation code copied');
    }).catch(() => {
      showStatus('Copy failed');
    });
  }
});

// =====================================================
// Navigation
// =====================================================

function showScreen(name) {
  loginScreen.classList.add('hidden');
  devicesScreen.classList.add('hidden');
  deviceDetailsScreen.classList.add('hidden');
  photosScreen.classList.add('hidden');
  if (videosScreen) videosScreen.classList.add('hidden');
  if (deviceLogScreen) deviceLogScreen.classList.add('hidden');
  if (filesScreen) filesScreen.classList.add('hidden');
  if (uploadedFilesScreen) uploadedFilesScreen.classList.add('hidden');
  if (remoteScreen) remoteScreen.classList.add('hidden');
  settingsScreen.classList.add('hidden');
  viewerScreen.classList.add('hidden');

  if (name === 'login') loginScreen.classList.remove('hidden');
  if (name === 'devices') devicesScreen.classList.remove('hidden');
  if (name === 'details') deviceDetailsScreen.classList.remove('hidden');
  if (name === 'photos') photosScreen.classList.remove('hidden');
  if (name === 'videos' && videosScreen) videosScreen.classList.remove('hidden');
  if (name === 'device-log' && deviceLogScreen) deviceLogScreen.classList.remove('hidden');
  if (name === 'files' && filesScreen) filesScreen.classList.remove('hidden');
  if (name === 'uploaded-files' && uploadedFilesScreen) uploadedFilesScreen.classList.remove('hidden');
  if (name === 'remote' && remoteScreen) remoteScreen.classList.remove('hidden');
  if (name === 'settings') settingsScreen.classList.remove('hidden');
  if (name === 'viewer') viewerScreen.classList.remove('hidden');
}

backBtn.addEventListener('click', () => {
  stopViewer();
  showScreen('details');
});

detailsBackBtn.addEventListener('click', () => {
  showScreen('devices');
});

photosBackBtn.addEventListener('click', () => {
  showScreen('details');
});

// =====================================================
// Devices
// =====================================================

let showHiddenDevices = localStorage.getItem('watchnow_show_hidden') === '1';
let latestDevices = {};
const DEVICE_LIST_FIELDS = ['name', 'online', 'lastSeen', 'battery', 'networkType', 'signalBars', 'disabled', 'hidden', 'personalEmail'];
const deviceWatchers = new Map();
let deviceRenderTimer = 0;
let deviceIndexTimer = 0;
let devicesLoading = false;

function deviceCacheKey() {
  return 'watchnow_device_cache:' + (currentUid || '');
}

function rememberDevices() {
  try {
    const slim = {};
    Object.entries(latestDevices).forEach(([id, device]) => {
      if (!device || typeof device.name !== 'string' || !device.name.trim()) return;
      slim[id] = {};
      DEVICE_LIST_FIELDS.forEach(field => {
        if (device[field] != null) slim[id][field] = device[field];
      });
    });
    localStorage.setItem(deviceCacheKey(), JSON.stringify(slim));
  } catch (error) {}
}

function showCachedDevices() {
  try {
    const cached = JSON.parse(localStorage.getItem(deviceCacheKey()) || '{}');
    Object.keys(cached).forEach(id => {
      latestDevices[id] = cached[id];
      watchDevice(id);
    });
    if (Object.keys(latestDevices).length) renderDevices(latestDevices);
  } catch (error) {}
}

function detachDeviceWatchers() {
  deviceWatchers.forEach(list => list.forEach(({ ref, handler }) => ref.off('value', handler)));
  deviceWatchers.clear();
  if (deviceIndexTimer) clearInterval(deviceIndexTimer);
  deviceIndexTimer = 0;
  if (deviceRenderTimer) clearTimeout(deviceRenderTimer);
  deviceRenderTimer = 0;
}

function scheduleRenderDevices() {
  if (deviceRenderTimer) return;
  deviceRenderTimer = setTimeout(() => {
    deviceRenderTimer = 0;
    renderDevices(latestDevices);
    rememberDevices();
    if (currentDeviceId && latestDevices[currentDeviceId] && deviceDetailsScreen && !deviceDetailsScreen.classList.contains('hidden')) {
      currentDeviceData = { id: currentDeviceId, ...latestDevices[currentDeviceId] };
      refreshDeviceStatus(currentDeviceData);
    }
  }, 40);
}

function watchDevice(id) {
  if (!id || deviceWatchers.has(id)) return;
  latestDevices[id] = latestDevices[id] || {};
  const watchers = [];
  DEVICE_LIST_FIELDS.forEach(field => {
    const ref = database.ref(`users/${currentUid}/devices/${id}/${field}`);
    const handler = snapshot => {
      if (!latestDevices[id]) return;
      const value = snapshot.val();
      if (latestDevices[id][field] === value) return;
      latestDevices[id][field] = value;
      scheduleRenderDevices();
    };
    ref.on('value', handler);
    watchers.push({ ref, handler });
  });
  deviceWatchers.set(id, watchers);
}

function unwatchDevice(id) {
  const watchers = deviceWatchers.get(id) || [];
  watchers.forEach(({ ref, handler }) => ref.off('value', handler));
  deviceWatchers.delete(id);
  delete latestDevices[id];
}

async function syncDeviceIndex() {
  const user = auth.currentUser;
  if (!currentUid || !user || typeof user.getIdToken !== 'function') {
    throw new Error('Sign-in is not ready');
  }
  const token = await user.getIdToken();
  const url = new URL(firebaseConfig.databaseURL + '/users/' + currentUid + '/devices.json');
  url.searchParams.set('shallow', 'true');
  url.searchParams.set('auth', token);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url.toString(), { signal: controller.signal });
    if (!response.ok) throw new Error('Could not list devices (' + response.status + ')');
    const keys = await response.json();
    const ids = keys && typeof keys === 'object' ? Object.keys(keys) : [];
    ids.forEach(watchDevice);
    [...deviceWatchers.keys()].forEach(id => {
      if (!ids.includes(id)) unwatchDevice(id);
    });
    devicesLoading = false;
    scheduleRenderDevices();
  } finally {
    clearTimeout(timer);
  }
}

function showDeviceLoadError(message) {
  devicesLoading = false;
  if (!emptyState) return;
  emptyState.style.display = 'block';
  const title = emptyState.querySelector('p');
  const note = emptyState.querySelector('small');
  if (title) title.textContent = 'Devices did not load';
  if (note) note.textContent = message || 'Pull to refresh, or open the page again.';
}

function loadDevicesFromFullRecord() {
  if (!currentUid || !auth.currentUser) return;
  const ref = database.ref(`users/${currentUid}/devices`);
  ref.once('value').then(snapshot => {
    const next = {};
    snapshot.forEach(child => {
      next[child.key] = {};
      DEVICE_LIST_FIELDS.forEach(field => {
        const value = child.child(field).val();
        if (value != null) next[child.key][field] = value;
      });
    });
    latestDevices = next;
    Object.keys(next).forEach(watchDevice);
    devicesLoading = false;
    rememberDevices();
    renderDevices(latestDevices);
  }).catch(error => {
    console.warn('Device list failed', error);
    showDeviceLoadError(error.message || 'Could not read the device list.');
  });
}

function loadDevices() {
  if (!currentUid) return;
  if (deviceIndexTimer) clearInterval(deviceIndexTimer);
  devicesLoading = true;
  showCachedDevices();
  if (!Object.keys(latestDevices).length && emptyState) {
    emptyState.style.display = 'block';
    const title = emptyState.querySelector('p');
    const note = emptyState.querySelector('small');
    if (title) title.textContent = 'Loading devices…';
    if (note) note.textContent = 'The phone list loads first.';
  }
  syncDeviceIndex().catch(error => {
    console.warn('Lightweight device list failed', error);
    if (deviceWatchers.size) return;
    loadDevicesFromFullRecord();
  });
  deviceIndexTimer = setInterval(() => {
    syncDeviceIndex().catch(() => {});
  }, 20000);
}

function renderDevices(devices) {
  // Ignore orphaned Firebase nodes left by older clients. A real device is
  // registered with a non-empty name before it is shown in the device list.
  const deviceIds = Object.keys(devices).filter(id =>
    devices[id] &&
    typeof devices[id].name === 'string' &&
    devices[id].name.trim().length > 0
  );

  const cards = devicesList.querySelectorAll('.device-card');
  cards.forEach(card => card.remove());

  const oldDisabled = document.getElementById('disabled-section');
  if (oldDisabled) oldDisabled.remove();
  const oldHidden = document.getElementById('hidden-section');
  if (oldHidden) oldHidden.remove();

  const activeDevices = [];
  const disabledDevices = [];
  const hiddenDevices = [];

  deviceIds.forEach(id => {
    const device = { id, ...devices[id] };
    if (device.hidden) hiddenDevices.push(device);
    else if (device.disabled) disabledDevices.push(device);
    else activeDevices.push(device);
  });

  const emptyTitle = emptyState.querySelector('p');
  const emptyNote = emptyState.querySelector('small');
  if (activeDevices.length === 0 && disabledDevices.length === 0 && (!showHiddenDevices || hiddenDevices.length === 0)) {
    emptyState.style.display = 'block';
    if (hiddenDevices.length > 0 && emptyTitle && emptyNote) {
      emptyTitle.textContent = 'No devices on the home screen';
      emptyNote.textContent = 'Hidden devices are turned off. Turn on Show hidden devices in Settings.';
    } else if (devicesLoading && emptyTitle && emptyNote) {
      emptyTitle.textContent = 'Loading devices…';
      emptyNote.textContent = 'The phone list loads first. Photos are not downloaded for this screen.';
    } else if (emptyTitle && emptyNote) {
      emptyTitle.textContent = 'No devices found';
      emptyNote.textContent = 'Install Partypark on another phone and activate with your code';
    }
    return;
  }

  emptyState.style.display = 'none';

  activeDevices.forEach(device => {
    devicesList.appendChild(createDeviceCard(device, false));
  });

  if (disabledDevices.length > 0) {
    const section = document.createElement('div');
    section.id = 'disabled-section';
    section.innerHTML = `<div class="section-title" style="margin-top:24px;">Disabled Devices</div>`;
    devicesList.appendChild(section);

    disabledDevices.forEach(device => {
      devicesList.appendChild(createDeviceCard(device, true));
    });
  }

  if (showHiddenDevices && hiddenDevices.length > 0) {
    const section = document.createElement('div');
    section.id = 'hidden-section';
    section.innerHTML = `<div class="section-title" style="margin-top:24px;">Hidden devices</div>`;
    devicesList.appendChild(section);
    hiddenDevices.forEach(device => {
      devicesList.appendChild(createDeviceCard(device, !!device.disabled));
    });
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&', '<': '<', '>': '>', '"': '"', "'": '&#39;' }[ch]));
}

function deviceIsOnline(device) {
  if (device.online === true) return true;
  const lastSeen = Number(device.lastSeen || 0);
  if (!Number.isFinite(lastSeen) || lastSeen <= 0) return false;
  const age = Date.now() - lastSeen;
  return age <= 75000 && age >= -15000;
}

function createDeviceCard(device, isDisabled) {
  const card = document.createElement('div');
  card.className = 'device-card';
  if (isDisabled) card.style.opacity = '0.6';
  card.style.cursor = 'pointer';

  const battery = device.battery != null ? device.battery + '%' : '--';
  const networkType = device.networkType || 'unknown';
  const bars = device.signalBars || 0;
  const networkIcon = networkType === 'wifi' ? '📶' : (networkType === 'mobile' ? '📶' : '');
  const signal = getSignalBars(bars);

  const isOnline = deviceIsOnline(device);
  const statusText = isDisabled ? 'Disabled' : (isOnline ? 'Online' : 'Offline');

  const email = device.personalEmail ? `<p style="font-size:12px;color:#94a3b8;margin-top:2px;word-break:break-all;">${escapeHtml(device.personalEmail)}</p>` : '';
  card.innerHTML = `
    <div class="device-info">
      <h3>${escapeHtml(device.name || 'Unknown Device')}</h3>
      ${email}
      <p>${statusText}</p>
      <p style="font-size:13px; margin-top:4px;">${networkIcon} ${signal} &nbsp; 🔋 ${battery}</p>
    </div>
    <div class="device-actions">
      <button class="action-btn menu-btn" title="More">⋮</button>
    </div>
  `;

  if (currentDeviceId && currentDeviceId === device.id && !deviceDetailsScreen.classList.contains('hidden')) {
    currentDeviceData = device;
    refreshDeviceStatus(device);
  }
  card.addEventListener('click', (e) => {
    if (e.target.closest('.menu-btn')) return;
    openDeviceDetails(device);
  });

  const menuBtn = card.querySelector('.menu-btn');
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showDeviceMenu(device.id, device.name, isDisabled, !!device.hidden);
  });

  return card;
}

function refreshDeviceStatus(device) {
  const battery = device.battery != null ? device.battery + '%' : 'Unknown';
  const network = device.networkType === 'wifi' ? 'Wi-Fi' : (device.networkType === 'mobile' ? 'Mobile Data' : 'Unknown');
  const bars = getSignalBars(device.signalBars || 0);
  const statusText = device.disabled ? 'Disabled' : (deviceIsOnline(device) ? 'Online' : 'Offline');
  deviceStatusInfo.innerHTML = `
    <div><strong>Status:</strong> ${statusText}</div>
    <div style="margin-top:8px;"><strong>Network:</strong> ${network} ${bars}</div>
    <div style="margin-top:8px;"><strong>Battery:</strong> ${battery}</div>
  `;
}

function openDeviceDetails(device) {
  currentDeviceId = device.id;
  currentDeviceData = device;
  detailsTitle.textContent = device.name || 'Device';
  refreshDeviceStatus(device);
  showScreen('details');
}

function deviceSwitches(deviceId) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('watchnow_device_switches_' + deviceId) || '{}') || {}; } catch (e) {}
  return {
    camera: saved.camera !== false,
    mic: saved.mic !== false,
    location: saved.location !== false
  };
}

function saveDeviceSwitches(deviceId, switches) {
  localStorage.setItem('watchnow_device_switches_' + deviceId, JSON.stringify(switches));
}

function openDeviceControlSettings() {
  if (!currentDeviceId) return;
  const panel = document.getElementById('device-control-settings');
  const switches = deviceSwitches(currentDeviceId);
  document.getElementById('switch-camera').checked = switches.camera;
  document.getElementById('switch-mic').checked = switches.mic;
  document.getElementById('switch-location').checked = switches.location;
  panel.classList.remove('hidden');
}

document.getElementById('device-controls-settings-btn').addEventListener('click', openDeviceControlSettings);
document.getElementById('device-control-settings-close').addEventListener('click', () => {
  document.getElementById('device-control-settings').classList.add('hidden');
});
['switch-camera', 'switch-mic', 'switch-location'].forEach((id) => {
  document.getElementById(id).addEventListener('change', () => {
    if (!currentDeviceId) return;
    saveDeviceSwitches(currentDeviceId, {
      camera: document.getElementById('switch-camera').checked,
      mic: document.getElementById('switch-mic').checked,
      location: document.getElementById('switch-location').checked
    });
  });
});

function watchnowBlocked() {
  if (!currentDeviceData?.disabled) return false;
  showStatus('This device is disabled. Camera, location, photos, videos, and files stay paused until you enable it.');
  return true;
}

document.getElementById('camera-log-btn').addEventListener('click', openCameraLog);

document.getElementById('open-camera-btn').addEventListener('click', () => {
  if (watchnowBlocked() || !currentDeviceId) return;
  if (!currentUid) {
    openViewer(currentDeviceId, currentDeviceData?.name || 'Device');
    return;
  }
  openLiveStreamIfIdle().catch(error => showStatus(error.message || 'Could not open live stream'));
});

function remoteRecordingActive(data) {
  if (!data || data.state !== 'recording') return false;
  const started = Number(data.startedAt || data.at || 0);
  const planned = Number(data.plannedSeconds || 0);
  if (!started) return false;
  const ends = started + (planned > 0 ? planned * 1000 : 10 * 60 * 1000);
  return Date.now() < ends + 30000;
}

function formatRecorded(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes <= 0) return `${rest} sec`;
  return rest ? `${minutes} min ${rest} sec` : `${minutes} min`;
}

async function openLiveStreamIfIdle() {
  const snap = await database.ref(`users/${currentUid}/devices/${currentDeviceId}/remoteCamera`).once('value');
  const data = snap.val() || {};
  if (!remoteRecordingActive(data)) {
    openViewer(currentDeviceId, currentDeviceData?.name || 'Device');
    return;
  }
  const started = Number(data.startedAt || data.at || Date.now());
  const elapsed = formatRecorded((Date.now() - started) / 1000);
  const planned = Number(data.plannedSeconds || 0);
  const length = planned ? ` of ${formatRecorded(planned)}` : '';
  let overlay = document.getElementById('recording-gate');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'recording-gate';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.innerHTML = `
      <div style="background:#111;color:#eee;border-radius:14px;max-width:360px;width:100%;padding:16px;">
        <strong style="display:block;font-size:16px;margin-bottom:8px;">Video is being recorded</strong>
        <p id="recording-gate-text" style="margin:0 0 14px;color:#cbd5e1;font-size:14px;line-height:1.45;"></p>
        <div style="display:flex;gap:8px;">
          <button id="recording-continue" type="button" style="flex:1;padding:10px 8px;border:0;border-radius:8px;background:#334155;color:#fff;font-weight:600;">Continue recording</button>
          <button id="recording-stop" type="button" style="flex:1;padding:10px 8px;border:0;border-radius:8px;background:#dc2626;color:#fff;font-weight:600;">Stop recording</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
  }
  document.getElementById('recording-gate-text').textContent =
    `About ${elapsed}${length} has been recorded. Live stream will not open while this recording is using the camera.`;
  overlay.style.display = 'flex';
  document.getElementById('recording-continue').onclick = () => {
    overlay.style.display = 'none';
    showStatus('Recording will continue. Live stream was not opened.');
  };
  document.getElementById('recording-stop').onclick = async () => {
    overlay.style.display = 'none';
    const sent = await sendCommand('remote:stop');
    if (sent) showStatus('Stopping the recording. The video recorded so far will be sent.');
  };
}

document.getElementById('open-location-btn').addEventListener('click', () => {
  if (watchnowBlocked()) return;
  if (currentDeviceId) showLocation(currentDeviceId);
});

document.getElementById('open-photos-btn').addEventListener('click', () => {
  if (watchnowBlocked()) return;
  if (currentDeviceId) openPhotos();
});

document.getElementById('open-videos-btn').addEventListener('click', () => {
  if (watchnowBlocked()) return;
  if (currentDeviceId) openVideos();
});

const PHOTO_LOG_EMPTY = 'No diagnostic events yet. Enable backup and take a new photo.';
const VIDEO_LOG_EMPTY = 'No video events yet. Record a new video after Partypark is installed.';
const FILE_LOG_EMPTY = 'Queue: nothing waiting.\n\nNo file events yet.';
const REMOTE_LOG_EMPTY = 'No remote camera events yet. Take a photo or video from Watch Now.';
let deviceLogKind = 'photo';

function openDeviceLog(kind) {
  deviceLogKind = kind;
  const titles = { photo: 'Photo log', video: 'Video log', file: 'File log', remote: 'Remote camera log' };
  document.getElementById('device-log-title').textContent = titles[kind] || 'Log';
  showScreen('device-log');
  loadDeviceLog();
}

function emptyDeviceLog(kind) {
  if (kind === 'video') return VIDEO_LOG_EMPTY;
  if (kind === 'file') return FILE_LOG_EMPTY;
  if (kind === 'remote') return REMOTE_LOG_EMPTY;
  return PHOTO_LOG_EMPTY;
}

async function loadDeviceLog() {
  const box = document.getElementById('device-log-text');
  const kind = deviceLogKind;
  box.textContent = 'Refreshing…';
  if (!currentDeviceId || !auth.currentUser) {
    box.textContent = 'Sign in to see this log.';
    return;
  }
  try {
    const token = await auth.currentUser.getIdToken();
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/logs/${kind}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (kind !== deviceLogKind) return;
    if (!response.ok) throw new Error(data.error || 'Could not load log');
    const text = typeof data.text === 'string' ? data.text : '';
    box.textContent = text.trim() ? text : emptyDeviceLog(kind);
  } catch (error) {
    if (kind === deviceLogKind) box.textContent = error.message || 'Could not load log';
  }
}

async function clearDeviceLog() {
  if (!currentDeviceId || !auth.currentUser) return;
  if (!confirm('Clear this log on Watchnow and on the phone?')) return;
  const kind = deviceLogKind;
  const token = await auth.currentUser.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/logs/${kind}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '' })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not clear log');
  document.getElementById('device-log-text').textContent = emptyDeviceLog(kind);
}

document.getElementById('photos-log-btn').addEventListener('click', () => openDeviceLog('photo'));
document.getElementById('videos-log-btn').addEventListener('click', () => openDeviceLog('video'));
document.getElementById('files-log-btn').addEventListener('click', () => openDeviceLog('file'));
document.getElementById('device-log-back-btn').addEventListener('click', () => {
  const screens = { photo: 'photos', video: 'videos', file: 'files', remote: 'remote' };
  showScreen(screens[deviceLogKind] || 'details');
});
document.getElementById('device-log-refresh-btn').addEventListener('click', () => { loadDeviceLog().catch(error => showStatus(error.message || 'Could not load log')); });
document.getElementById('device-log-clear-btn').addEventListener('click', () => { clearDeviceLog().catch(error => showStatus(error.message || 'Could not clear log')); });

document.getElementById('open-files-btn').addEventListener('click', () => {
  if (watchnowBlocked()) return;
  openFileManager();
});

document.getElementById('open-uploaded-files-btn').addEventListener('click', () => {
  if (watchnowBlocked()) return;
  if (!currentDeviceId) return;
  showScreen('uploaded-files');
  loadStoredFiles().catch(error => showStatus(error.message || 'Could not load files'));
});

function openPhotos() {
  showScreen('photos');
  cloudBackupGrid.innerHTML = '';
  cloudBackupStatus.textContent = 'Photos and thumbnails stored in Google Drive appear here.';
  loadCloudBackups();
}

document.getElementById('photo-source-tabs').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  photoSource = button.dataset.source || 'gallery';
  document.querySelectorAll('#photo-source-tabs button').forEach(item => item.classList.toggle('is-on', item === button));
  cloudPhotosSelectionMode = false;
  selectedCloudPhotoIds.clear();
  updateCloudSelectionControls();
  loadCloudBackups();
});

document.getElementById('video-source-tabs').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  videoSource = button.dataset.source || 'gallery';
  document.querySelectorAll('#video-source-tabs button').forEach(item => item.classList.toggle('is-on', item === button));
  videoSelectionMode = false;
  selectedVideoIds.clear();
  videosEpoch++;
  if (videosGrid) videosGrid.innerHTML = '';
  updateVideoSelectionControls();
  loadVideos();
});


const PARTY_PARK_API = 'https://partypark-backend.a6h7a3.workers.dev';
let cloudPhotoObjectUrls = [];
let cloudPhotosForViewer = [];
let cloudPhotoViewerIndex = 0;
let cloudPhotoViewerToken = null;
let cloudPhotoViewerUrl = null;
let cloudPhotoViewerScale = 1;
let cloudPhotoViewerPointers = new Map();
let cloudPhotoViewerPinchDistance = 0;
let cloudPhotoViewerPinchScale = 1;
let cloudPhotosViewMode = 'grid';

function clearCloudPhotoUrls() {
  cloudPhotoObjectUrls.forEach(url => URL.revokeObjectURL(url));
  cloudPhotoObjectUrls = [];
}



let cloudPhotosSelectionMode = false;
let selectedCloudPhotoIds = new Set();
let cloudPhotoCards = [];

function updateCloudSelectionControls() {
  const selectBtn = document.getElementById('select-cloud-photos-btn');
  const deleteBtn = document.getElementById('delete-selected-cloud-photos-btn');
  const clearBtn = document.getElementById('clear-all-cloud-photos-btn');
  if (!selectBtn || !deleteBtn || !clearBtn) return;
  selectBtn.textContent = cloudPhotosSelectionMode ? 'Done' : 'Select';
  deleteBtn.classList.toggle('hidden', selectedCloudPhotoIds.size === 0);
  deleteBtn.disabled = selectedCloudPhotoIds.size === 0;
  clearBtn.disabled = cloudPhotoCards.length === 0;
  cloudPhotoCards.forEach(({ photo, card, selectionMark }) => {
    const selected = selectedCloudPhotoIds.has(photo.photoId);
    selectionMark.textContent = selected ? '✓' : '';
    selectionMark.style.display = cloudPhotosSelectionMode ? 'grid' : 'none';
    card.style.outline = selected ? '2px solid #60a5fa' : 'none';
  });
}

function mediaPlace(item) {
  const name = String(item && (item.fileName || item.file_name) || '');
  if ((item && item.origin) === 'remote' || name.startsWith('remote-')) return 'remote';
  if ((item && item.origin) === 'files') return 'files';
  return 'gallery';
}

function toggleCloudPhotoSelection(photoId) {
  if (selectedCloudPhotoIds.has(photoId)) selectedCloudPhotoIds.delete(photoId);
  else selectedCloudPhotoIds.add(photoId);
  updateCloudSelectionControls();
}

async function deleteSelectedCloudPhotos() {
  if (!selectedCloudPhotoIds.size || !currentDeviceId) return;
  const ids = [...selectedCloudPhotoIds];
  if (!confirm(`Permanently delete ${ids.length} selected photo(s), from Google Drive?`)) return;
  const user = auth.currentUser;
  if (!user) return showStatus('Please sign in again to delete cloud photos.');
  const token = await user.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/photos/bulk-delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: currentDeviceId, photoIds: ids })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not delete selected photos');
  selectedCloudPhotoIds.clear();
  showStatus(`Deleted ${(result.deleted || []).length} photo(s) from Google Drive.` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadCloudBackups();
}

async function clearAllCloudPhotos() {
  if (!currentDeviceId || !cloudPhotoCards.length) return;
  const label = photoSource === 'files' ? 'photos from files' : 'gallery photos';
  if (!confirm(`Permanently delete all ${label} for this device, from Google Drive? This cannot be undone.`)) return;
  const user = auth.currentUser;
  if (!user) return showStatus('Please sign in again to clear cloud photos.');
  const token = await user.getIdToken();
  const origin = photoSource === 'files' ? 'files' : 'gallery';
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/photos?origin=${origin}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not clear cloud photos');
  selectedCloudPhotoIds.clear();
  showStatus(`Cleared ${(result.deleted || []).length} photo(s) from Google Drive.` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadCloudBackups();
}

document.getElementById('select-cloud-photos-btn').addEventListener('click', () => {
  cloudPhotosSelectionMode = !cloudPhotosSelectionMode;
  if (!cloudPhotosSelectionMode) selectedCloudPhotoIds.clear();
  updateCloudSelectionControls();
});
document.getElementById('delete-selected-cloud-photos-btn').addEventListener('click', () => {
  deleteSelectedCloudPhotos().catch(error => showStatus(error.message));
});
document.getElementById('clear-all-cloud-photos-btn').addEventListener('click', () => {
  clearAllCloudPhotos().catch(error => showStatus(error.message));
});

function setCloudPhotosViewMode(mode) {
  cloudPhotosViewMode = mode;
  cloudBackupGrid.classList.toggle('list-view', mode === 'list');
  const button = document.getElementById('photos-view-toggle-btn');
  if (button) {
    button.textContent = mode === 'grid' ? '☷' : '▦';
    button.title = mode === 'grid' ? 'Switch to list view' : 'Switch to grid view';
    button.setAttribute('aria-label', button.title);
  }
}

document.getElementById('photos-view-toggle-btn').addEventListener('click', () => {
  setCloudPhotosViewMode(cloudPhotosViewMode === 'grid' ? 'list' : 'grid');
});

function resetPhotoViewerZoom() {
  cloudPhotoViewerScale = 1;
  const image = document.getElementById('photo-viewer-image');
  image.style.transform = 'translate(0px, 0px) scale(1)';
}

function photoViewerDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

async function openCloudPhotoViewer(index, photos, token) {
  cloudPhotosForViewer = photos;
  cloudPhotoViewerToken = token;
  cloudPhotoViewerIndex = index;
  const modal = document.getElementById('cloud-photo-viewer');
  modal.classList.remove('hidden');
  document.body.classList.add('photo-viewer-open');
  await showCloudPhotoAt(index);
}

async function showCloudPhotoAt(index) {
  if (!cloudPhotosForViewer.length) return;
  cloudPhotoViewerIndex = (index + cloudPhotosForViewer.length) % cloudPhotosForViewer.length;
  const photo = cloudPhotosForViewer[cloudPhotoViewerIndex];
  const image = document.getElementById('photo-viewer-image');
  const counter = document.getElementById('photo-viewer-counter');
  counter.textContent = `${cloudPhotoViewerIndex + 1} / ${cloudPhotosForViewer.length}`;
  resetPhotoViewerZoom();
  image.alt = photo.fileName || 'Cloud backup';
  image.classList.add('photo-loading');
  const response = await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/content?variant=thumbnail`, {
    headers: { Authorization: `Bearer ${cloudPhotoViewerToken}` }
  });
  if (!response.ok) throw new Error(`Photo request failed (${response.status})`);
  const blob = await response.blob();
  if (!blob.size) throw new Error('The server returned an empty image');
  const url = URL.createObjectURL(blob);
  if (cloudPhotoViewerUrl) URL.revokeObjectURL(cloudPhotoViewerUrl);
  cloudPhotoViewerUrl = url;
  image.src = url;
  image.classList.remove('photo-loading');
}

function closeCloudPhotoViewer() {
  document.getElementById('cloud-photo-viewer').classList.add('hidden');
  document.body.classList.remove('photo-viewer-open');
  if (cloudPhotoViewerUrl) URL.revokeObjectURL(cloudPhotoViewerUrl);
  cloudPhotoViewerUrl = null;
  cloudPhotoViewerToken = null;
  cloudPhotoViewerPointers.clear();
  resetPhotoViewerZoom();
}

document.getElementById('photo-viewer-close').addEventListener('click', closeCloudPhotoViewer);
document.getElementById('photo-viewer-prev').addEventListener('click', () => showCloudPhotoAt(cloudPhotoViewerIndex - 1).catch(e => showStatus(e.message)));
document.getElementById('photo-viewer-next').addEventListener('click', () => showCloudPhotoAt(cloudPhotoViewerIndex + 1).catch(e => showStatus(e.message)));
document.getElementById('cloud-photo-viewer').addEventListener('click', event => {
  if (event.target.id === 'cloud-photo-viewer') closeCloudPhotoViewer();
});
document.getElementById('photo-viewer-download').addEventListener('click', () => {
  const photo = cloudPhotosForViewer[cloudPhotoViewerIndex];
  if (!cloudPhotoViewerUrl || !photo) return;
  const link = document.createElement('a');
  link.href = cloudPhotoViewerUrl;
  link.download = photo.fileName || `watchnow-photo-${cloudPhotoViewerIndex + 1}.jpg`;
  document.body.appendChild(link);
  link.click();
  link.remove();
});
document.addEventListener('keydown', event => {
  if (document.getElementById('cloud-photo-viewer').classList.contains('hidden')) return;
  if (event.key === 'Escape') closeCloudPhotoViewer();
  if (event.key === 'ArrowLeft') showCloudPhotoAt(cloudPhotoViewerIndex - 1).catch(e => showStatus(e.message));
  if (event.key === 'ArrowRight') showCloudPhotoAt(cloudPhotoViewerIndex + 1).catch(e => showStatus(e.message));
});

const photoViewerStage = document.getElementById('photo-viewer-stage');
photoViewerStage.addEventListener('pointerdown', event => {
  if (event.target.closest('.photo-viewer-nav')) return;
  photoViewerStage.setPointerCapture(event.pointerId);
  cloudPhotoViewerPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (cloudPhotoViewerPointers.size === 2) {
    const points = [...cloudPhotoViewerPointers.values()];
    cloudPhotoViewerPinchDistance = photoViewerDistance(points[0], points[1]);
    cloudPhotoViewerPinchScale = cloudPhotoViewerScale;
  }
});
photoViewerStage.addEventListener('pointermove', event => {
  if (!cloudPhotoViewerPointers.has(event.pointerId)) return;
  cloudPhotoViewerPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (cloudPhotoViewerPointers.size === 2) {
    const points = [...cloudPhotoViewerPointers.values()];
    const distance = photoViewerDistance(points[0], points[1]);
    if (cloudPhotoViewerPinchDistance > 0) {
      cloudPhotoViewerScale = Math.min(5, Math.max(1, cloudPhotoViewerPinchScale * distance / cloudPhotoViewerPinchDistance));
      document.getElementById('photo-viewer-image').style.transform = `scale(${cloudPhotoViewerScale})`;
    }
  }
});
['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => photoViewerStage.addEventListener(type, event => {
  cloudPhotoViewerPointers.delete(event.pointerId);
  if (cloudPhotoViewerPointers.size < 2) cloudPhotoViewerPinchDistance = 0;
}));
photoViewerStage.addEventListener('wheel', event => {
  if (document.getElementById('cloud-photo-viewer').classList.contains('hidden')) return;
  event.preventDefault();
  cloudPhotoViewerScale = Math.min(5, Math.max(1, cloudPhotoViewerScale + (event.deltaY < 0 ? 0.25 : -0.25)));
  document.getElementById('photo-viewer-image').style.transform = `scale(${cloudPhotoViewerScale})`;
}, { passive: false });

async function loadCloudBackups() {
  if (!currentDeviceId) {
    cloudBackupStatus.textContent = 'Select a device first.';
    return;
  }
  const signedInUser = auth.currentUser;
  if (!signedInUser) {
    cloudBackupStatus.textContent = 'Please sign in with Google to view Cloud Backups.';
    return;
  }

  loadCloudBackupsBtn.disabled = true;
  cloudBackupGrid.innerHTML = '';
  setCloudPhotosViewMode(cloudPhotosViewMode);
  clearCloudPhotoUrls();
  selectedCloudPhotoIds.clear();
  cloudPhotoCards = [];
  updateCloudSelectionControls();
  cloudBackupStatus.textContent = 'Loading Google Drive backups…';
  try {
    const token = await signedInUser.getIdToken();
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/photos`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Cloud API error (${response.status})`);
    const photos = (Array.isArray(data.photos) ? data.photos : []).filter(photo => mediaPlace(photo) === photoSource);
    const readyCount = photos.filter(photo => photo.status !== 'missing').length;
    const missingCount = photos.length - readyCount;
    if (!photos.length) {
      cloudBackupStatus.textContent = photoSource === 'files'
        ? 'No photos from files yet.'
        : 'No Google Drive backups found for this device yet.';
      updateCloudSelectionControls();
      return;
    }
    cloudBackupStatus.textContent = missingCount
      ? `${photos.length} photo(s). ${missingCount} missing on the phone.`
      : `${photos.length} cloud photo(s). Thumbnails load automatically.`;

    cloudPhotosForViewer = photos;
    const cards = photos.map((photo, photoIndex) => {
      const missing = photo.status === 'missing';
      const card = document.createElement(missing ? 'div' : 'button');
      if (!missing) card.type = 'button';
      card.className = 'media-item cloud-photo-card' + (missing ? ' is-missing' : '');
      card.dataset.photoIndex = String(photoIndex);
      const img = document.createElement('img');
      img.alt = photo.fileName || 'Cloud backup';
      img.loading = 'lazy';
      const sizeBadge = document.createElement('span');
      sizeBadge.className = 'cloud-photo-size';
      sizeBadge.textContent = formatSize(Number(photo.byteSize || 0));
      const label = document.createElement('span');
      label.className = 'cloud-photo-loading';
      label.textContent = missing ? 'Missing on the phone' : 'Loading thumbnail…';
      const selectionMark = document.createElement('span');
      selectionMark.className = 'cloud-photo-selection';
      const meta = document.createElement('span');
      meta.className = 'cloud-photo-meta';
      const name = document.createElement('span');
      name.className = 'cloud-photo-name';
      name.textContent = photo.fileName || 'Photo';
      const date = document.createElement('span');
      date.className = 'cloud-photo-date';
      date.textContent = photo.capturedAt ? new Date(photo.capturedAt).toLocaleString() : 'Date unavailable';
      meta.append(name, sizeBadge, date);
      if (missing) card.append(label, meta, selectionMark);
      else card.append(img, label, selectionMark, meta);
      if (!missing) {
        card.addEventListener('click', () => {
          if (cloudPhotosSelectionMode) {
            toggleCloudPhotoSelection(photo.photoId);
            return;
          }
          openCloudPhotoViewer(photoIndex, photos, token).catch(error => showStatus(error.message || 'Could not open photo'));
        });
      } else {
        const actions = document.createElement('div');
        actions.className = 'missing-actions';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'video-retry';
        retry.textContent = 'Retry';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'video-cancel';
        cancel.textContent = 'Cancel';
        retry.addEventListener('click', async (event) => {
          event.stopPropagation();
          retry.disabled = true;
          cancel.disabled = true;
          await database.ref(`commands/${currentDeviceId}`).push(`photos:retry:${photo.photoId}`);
          showStatus('Retry sent. The phone will look for this photo once.');
        });
        cancel.addEventListener('click', async (event) => {
          event.stopPropagation();
          retry.disabled = true;
          cancel.disabled = true;
          const fresh = await auth.currentUser.getIdToken();
          await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/cancel`, {
            method: 'POST', headers: { Authorization: `Bearer ${fresh}` }
          });
          await database.ref(`commands/${currentDeviceId}`).push(`photos:cancel:${photo.photoId}`);
          showStatus('Cancelled. This photo will not be retried.');
          loadCloudBackups();
        });
        actions.append(retry, cancel);
        card.append(actions);
      }
      cloudBackupGrid.appendChild(card);
      cloudPhotoCards.push({ photo, card, selectionMark });
      return missing ? null : { photo, img, label, card };
    }).filter(Boolean);
    updateCloudSelectionControls();

    cards.forEach((item, index) => {
      const run = () => loadPhotoThumbnail(item, token);
      if (index < 8) enqueueMediaLoad(run);
      else {
        item.card._loadMedia = run;
        mediaSeen.observe(item.card);
      }
    });
  } catch (error) {
    console.error('Cloud backup load failed:', error);
    cloudBackupStatus.textContent = error.message || 'Could not load Cloud Backups.';
  } finally {
    loadCloudBackupsBtn.disabled = false;
  }
}

const mediaLoadQueue = [];
let mediaLoadActive = 0;
function enqueueMediaLoad(run) {
  mediaLoadQueue.push(run);
  drainMediaLoad();
}
function drainMediaLoad() {
  while (mediaLoadActive < 6 && mediaLoadQueue.length) {
    const run = mediaLoadQueue.shift();
    mediaLoadActive += 1;
    Promise.resolve().then(run).finally(() => {
      mediaLoadActive -= 1;
      drainMediaLoad();
    });
  }
}
const mediaSeen = new IntersectionObserver(entries => {
  entries.forEach(entry => {
    if (!entry.isIntersecting) return;
    mediaSeen.unobserve(entry.target);
    const run = entry.target._loadMedia;
    entry.target._loadMedia = null;
    if (run) enqueueMediaLoad(run);
  });
}, { rootMargin: '600px' });

async function loadPhotoThumbnail(item, token) {
  const { photo, img, label } = item;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const thumbResponse = await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/content?variant=thumbnail`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    if (!thumbResponse.ok) throw new Error(`HTTP ${thumbResponse.status}`);
    const blob = await thumbResponse.blob();
    if (!blob.size) throw new Error('Empty thumbnail');
    const url = URL.createObjectURL(blob);
    cloudPhotoObjectUrls.push(url);
    img.src = url;
    label.remove();
  } catch (error) {
    label.textContent = 'Thumbnail unavailable';
    console.warn('Thumbnail load failed for', photo.photoId, error);
  } finally {
    clearTimeout(timer);
  }
}

loadCloudBackupsBtn.addEventListener('click', loadCloudBackups);
document.getElementById('refresh-cloud-photos-btn').addEventListener('click', loadCloudBackups);



function showMediaOptions(item) {
  const isMobile = currentDeviceData?.networkType === 'mobile';
  const size = formatSize(item.size);
  let msg = `Download ${item.name}? (${size})`;
  if (isMobile) {
    msg = `The sender phone is using mobile data. Do you want to download this file? (${size})`;
  }
  if (confirm(msg)) {
    showStatus('Download requested (full file transfer coming next)');
  }
}

function showLocation(deviceId) {
  if (!currentUid) return;
  if (!deviceSwitches(deviceId).location) {
    showStatus('The location is turned off for this device');
    return;
  }
  const started = Date.now();
  showStatus('Getting location...');
  const ref = database.ref(`users/${currentUid}/devices/${deviceId}/location`);
  database.ref(`commands/${deviceId}`).push('locate').catch(() => {});
  let settled = false;
  const finish = (loc) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    ref.off('value', listener);
    if (!loc) {
      showStatus('Could not get a location');
      return;
    }
    window.open(`https://www.google.com/maps?q=${loc.lat},${loc.lng}`, '_blank');
  };
  const listener = ref.on('value', (snap) => {
    const loc = snap.val();
    if (loc && loc.lat && loc.lng && Number(loc.timestamp) >= started - 2000) finish(loc);
  });
  const timer = setTimeout(() => finish(null), 20000);
}

function showDeviceMenu(deviceId, deviceName, isDisabled, isHidden) {
  const existing = document.getElementById('device-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'device-menu';
  menu.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#1e293b;border-radius:12px;padding:8px 0;z-index:10000;min-width:200px;box-shadow:0 4px 20px rgba(0,0,0,0.4);';

  const options = [];
  if (isHidden) options.push({ label: 'Unhide', action: 'unhide' });
  else options.push({ label: 'Hide device', action: 'hide' });
  if (isDisabled) options.push({ label: 'Enable Device', action: 'enable' });
  else options.push({ label: 'Disable Device', action: 'disable' });
  options.push({ label: 'Delete Device', action: 'delete' });

  options.forEach(opt => {
    const item = document.createElement('div');
    item.textContent = opt.label;
    item.style.cssText = 'padding:14px 20px;cursor:pointer;font-size:15px;';
    item.onclick = () => {
      menu.remove();
      if (opt.action === 'delete') deleteDevice(deviceId, deviceName);
      if (opt.action === 'disable') setDeviceDisabled(deviceId, true);
      if (opt.action === 'enable') setDeviceDisabled(deviceId, false);
      if (opt.action === 'hide') setDeviceHidden(deviceId, true);
      if (opt.action === 'unhide') setDeviceHidden(deviceId, false);
    };
    menu.appendChild(item);
  });

  const cancel = document.createElement('div');
  cancel.textContent = 'Cancel';
  cancel.style.cssText = 'padding:14px 20px;cursor:pointer;color:#94a3b8;border-top:1px solid #334155;';
  cancel.onclick = () => menu.remove();
  menu.appendChild(cancel);

  document.body.appendChild(menu);

  setTimeout(() => {
    document.addEventListener('click', function close() {
      menu.remove();
      document.removeEventListener('click', close);
    }, { once: true });
  }, 100);
}

function deleteDevice(deviceId, deviceName) {
  if (!confirm(`Permanently delete "${deviceName}"?\n\nIts photos, videos, and files will be deleted from Google Drive. This phone will stop Watchnow. It will not scan, upload, or stream again. Watch Together on the phone stays. This cannot be undone.`)) return;
  showStatus('Deleting device and its Google Drive data…');
  removeWatchnowDevice(deviceId, 'watchnow_removed')
    .then(message => showStatus(message))
    .catch(err => showStatus('Error: ' + err.message));
}

async function ownerBearer() {
  if (auth.currentUser) return auth.currentUser.getIdToken();
  if (currentOwnerToken) return currentOwnerToken;
  return null;
}

async function removeWatchnowDevice(deviceId, command) {
  const token = await ownerBearer();
  let driveNote = '';
  if (token) {
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 404) driveNote = '';
    else if (!response.ok) throw new Error(result.error || 'Could not delete the Google Drive data');
    else if (Array.isArray(result.failed) && result.failed.length) driveNote = ' Some Drive files could not be deleted.';
  } else {
    driveNote = ' Sign in again if the Google Drive files are still there.';
  }
  await database.ref(`commands/${deviceId}`).push(command);
  await new Promise(resolve => setTimeout(resolve, 1500));
  await database.ref().update({
    [`users/${currentUid}/devices/${deviceId}`]: null,
    [`signaling/${deviceId}`]: null,
    [`commands/${deviceId}`]: null
  });
  if (currentDeviceId === deviceId) {
    await stopViewer();
    currentDeviceId = null;
    currentDeviceData = null;
    showScreen('devices');
  }
  return 'Device deleted.' + driveNote;
}

function setDeviceDisabled(deviceId, disabled) {
  const command = disabled ? 'pause_watchnow' : 'resume_watchnow';
  database.ref(`users/${currentUid}/devices/${deviceId}/disabled`).set(disabled)
    .then(() => database.ref(`commands/${deviceId}`).push(command))
    .then(async () => {
      const token = await ownerBearer();
      if (!token) return;
      await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(deviceId)}/${disabled ? 'pause' : 'resume'}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
    })
    .then(() => showStatus(disabled ? 'Device disabled. The phone will pause scanning and uploading.' : 'Device enabled. The phone can scan and upload again.'))
    .catch(err => showStatus('Error: ' + err.message));
}

function setDeviceHidden(deviceId, hidden) {
  const ref = database.ref(`users/${currentUid}/devices/${deviceId}/hidden`);
  const write = hidden ? ref.set(true) : ref.remove();
  write
    .then(() => showStatus(hidden ? 'Device hidden' : 'Device unhidden'))
    .catch(err => showStatus('Error: ' + err.message));
}

function updateHiddenDevicesButton() {
  const button = document.getElementById('show-hidden-devices-btn');
  if (!button) return;
  button.textContent = showHiddenDevices ? 'Show hidden devices: On' : 'Show hidden devices: Off';
}

// =====================================================

function cameraLog(source, message, extra) {
  if (!currentDeviceId) return;
  const entry = {
    at: Date.now(),
    source: source,
    message: String(message || ''),
    extra: extra ? String(extra).slice(0, 500) : null
  };
  database.ref(`cameraLogs/${currentDeviceId}`).push(entry).catch(() => {});
  cameraLogLines.push(entry);
  if (cameraLogLines.length > 400) cameraLogLines.shift();
  renderCameraLog();
}

function openCameraLog() {
  if (!currentDeviceId) return showStatus('Select a device first');
  let overlay = document.getElementById('camera-log-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'camera-log-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:12px;';
    overlay.innerHTML = `
      <div style="background:#111;color:#eee;border-radius:12px;max-width:520px;width:100%;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;border-bottom:1px solid #333;">
          <strong style="font-size:15px;">Camera Log</strong>
          <div>
            <button id="camera-log-copy" style="padding:4px 10px;font-size:12px;margin-right:6px;background:#2563eb;color:#fff;border:none;border-radius:6px;">Copy</button>
            <button id="camera-log-clear" style="padding:4px 10px;font-size:12px;margin-right:6px;background:#333;color:#fff;border:none;border-radius:6px;">Clear</button>
            <button id="camera-log-close" style="padding:4px 10px;font-size:12px;background:#444;color:#fff;border:none;border-radius:6px;">Close</button>
          </div>
        </div>
        <div id="camera-log-body" style="flex:1;overflow:auto;padding:10px 14px;font-family:monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;"></div>
      </div>`;
    document.body.appendChild(overlay);
    document.getElementById('camera-log-close').onclick = () => overlay.remove();
    document.getElementById('camera-log-copy').onclick = async () => {
      const text = document.getElementById('camera-log-body')?.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
      } catch (error) {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      showStatus('Camera log copied');
    };
    document.getElementById('camera-log-clear').onclick = () => {
      if (currentDeviceId) database.ref(`cameraLogs/${currentDeviceId}`).remove();
      cameraLogLines = [];
      renderCameraLog();
    };
  }
  overlay.style.display = 'flex';
  if (cameraLogRef) cameraLogRef.off();
  cameraLogRef = database.ref(`cameraLogs/${currentDeviceId}`).limitToLast(300);
  cameraLogLines = [];
  cameraLogRef.on('child_added', snap => {
    const val = snap.val();
    if (!val) return;
    cameraLogLines.push(val);
    if (cameraLogLines.length > 400) cameraLogLines.shift();
    renderCameraLog();
  });
  renderCameraLog();
}

function renderCameraLog() {
  const body = document.getElementById('camera-log-body');
  if (!body) return;
  const lines = cameraLogLines.slice().sort((a, b) => (a.at || 0) - (b.at || 0));
  body.innerHTML = lines.map(e => {
    const t = new Date(e.at || Date.now()).toLocaleTimeString();
    const src = (e.source || '?').padEnd(8);
    return `[${t}] ${src} ${e.message || ''}${e.extra ? ' — ' + e.extra : ''}`;
  }).join('\n') || 'No camera events yet. Open the camera to start recording.';
  body.scrollTop = body.scrollHeight;
}

function describeIceSdp(sdp, who) {
  const text = String(sdp || '');
  const type = (text.match(/typ (\w+)/) || [])[1] || 'unknown';
  const parts = text.match(/candidate:\S+ \d+ (\w+) \d+ (\S+) (\d+)/);
  const proto = parts ? parts[1].toLowerCase() : '';
  const address = parts ? `${parts[2]}:${parts[3]}` : 'unknown address';
  const where = type === 'host'
    ? (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(address) ? 'home Wi-Fi' : 'local address')
    : type === 'srflx' ? 'public internet'
    : type === 'relay' ? 'TURN relay'
    : type === 'prflx' ? 'discovered address'
    : type;
  return `${who} path: ${where} ${address} via ${proto}`;
}

function pathKind(report) {
  if (!report) return 'an unknown path';
  const type = report.candidateType || 'unknown';
  const address = `${report.address || report.ip || '?'}:${report.port || '?'}`;
  if (type === 'host') return `home Wi-Fi ${address}`;
  if (type === 'srflx') return `public internet ${address}`;
  if (type === 'relay') return `TURN relay ${address}`;
  return `${type} ${address}`;
}

function stopPictureWatch() {
  if (pictureWatch) {
    clearInterval(pictureWatch);
    pictureWatch = null;
  }
}

function markPictureLive(reason) {
  if (!peerConnection || peerConnection._pictureShown) return;
  peerConnection._pictureShown = true;
  noStream.style.display = 'none';
  showStatus('Live');
  const attempt = remoteVideo.play();
  if (attempt && attempt.catch) attempt.catch(() => {});
  remoteVideo.muted = false;
  cameraLog('watchnow', reason);
}

function watchForPicture() {
  stopPictureWatch();
  const started = Date.now();
  let warned = false;
  pictureWatch = setInterval(async () => {
    if (!peerConnection) {
      stopPictureWatch();
      return;
    }
    let videoBytes = 0;
    let audioBytes = 0;
    try {
      const stats = await peerConnection.getStats();
      stats.forEach(report => {
        if (report.type !== 'inbound-rtp') return;
        if (report.kind === 'video') videoBytes += report.bytesReceived || 0;
        if (report.kind === 'audio') audioBytes += report.bytesReceived || 0;
      });
    } catch (error) {}
    if (videoBytes > 0 || audioBytes > 0) {
      markPictureLive(videoBytes > 0 ? 'The picture started arriving.' : 'The audio started arriving.');
      stopPictureWatch();
      return;
    }
    const ice = peerConnection.iceConnectionState;
    if (!warned && (ice === 'connected' || ice === 'completed') && Date.now() - started > 7000) {
      warned = true;
      noStream.style.display = 'flex';
      noStream.innerHTML = '<div style="text-align:center;padding:16px;"><p>Connected, but no picture is arriving.</p><p style="font-size:13px;color:#94a3b8;margin-top:8px;">This phone is on a different network, and no relay path was found. It works when the phone and this screen are on the same Wi-Fi.</p></div>';
      showStatus('No picture');
      cameraLog('watchnow', 'Connected, but no picture arrived. The phone and Watch Now are on different networks, and no TURN relay was found.');
    }
  }, 1000);
}

async function logSelectedPath() {
  if (!peerConnection || peerConnection._pathLogged) return;
  try {
    const stats = await peerConnection.getStats();
    let pair = null;
    stats.forEach(report => {
      if (report.type === 'candidate-pair' && report.nominated && (report.state === 'succeeded' || report.state === 'in-progress')) pair = report;
    });
    if (!pair) return;
    peerConnection._pathLogged = true;
    cameraLog('watchnow', `Live path: Watch Now is using ${pathKind(stats.get(pair.localCandidateId))}, the phone is using ${pathKind(stats.get(pair.remoteCandidateId))}.`);
  } catch (error) {}
}

async function openViewer(deviceId, deviceName) {
  const switches = deviceSwitches(deviceId);
  cameraLog('watchnow', `Opened the camera for ${deviceName}. Camera is ${switches.camera ? 'on' : 'off'}, microphone is ${switches.mic ? 'on' : 'off'}.`);
  if (!switches.camera && !switches.mic) {
    showStatus('Camera and microphone are turned off for this device');
    cameraLog('watchnow', 'Stopped. Camera and microphone are both turned off for this phone.');
    return;
  }
  await stopViewer();

  currentDeviceId = deviceId;
  viewerTitle.textContent = deviceName;
  showScreen('viewer');
  noStream.style.display = 'flex';
  noStream.innerHTML = '<p>Connecting to device...</p>';
  inboundStream = new MediaStream();
  pendingSenderCandidates = [];
  cameraEnabled = switches.camera;

  await database.ref(`signaling/${deviceId}`).remove();
  const command = !switches.camera ? 'start_stream_audio' : (!switches.mic ? 'start_stream_video' : 'start_stream');
  await database.ref(`commands/${deviceId}`).push(command);
  await new Promise(r => setTimeout(r, 600));

  cameraLog('watchnow', 'Asked the phone to start the live camera.');
  await startWebRTC(deviceId);
}

async function startWebRTC(deviceId) {
  const configuration = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
      { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
      { urls: 'turns:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' }
    ]
  };

  cameraLog('watchnow', 'Watch Now is preparing the viewer.');
  peerConnection = new RTCPeerConnection(configuration);
  let sawRelay = false;

  peerConnection.ontrack = (event) => {
    cameraLog('watchnow', `Received the phone ${event.track.kind}.`);
    console.log('Track received:', event.track.kind);

    if (event.streams && event.streams[0]) {
      remoteVideo.srcObject = event.streams[0];
    } else {
      const alreadyAdded = inboundStream.getTracks().some(t => t.id === event.track.id);
      if (!alreadyAdded) {
        inboundStream.addTrack(event.track);
      }
      remoteVideo.srcObject = inboundStream;
    }

    event.track.onunmute = () => markPictureLive(`The ${event.track.kind} started playing.`);
    event.track.onmute = () => cameraLog('watchnow', `The ${event.track.kind} went silent.`);
  };

  peerConnection.oniceconnectionstatechange = () => {
    const state = peerConnection.iceConnectionState;
    const meaning = {
      new: 'Viewer is ready.',
      checking: 'Viewer is trying the network paths.',
      connected: 'Viewer is connected to the phone.',
      completed: 'Viewer chose the best path.',
      disconnected: 'Viewer lost the path. It may come back.',
      failed: 'Viewer could not find a working path. This is the old failure.',
      closed: 'Viewer closed the connection.'
    }[state] || `Viewer connection: ${state}`;
    cameraLog('watchnow', meaning);
    if (state === 'connected' || state === 'completed') {
      logSelectedPath();
      if (!peerConnection._pictureShown) {
        noStream.style.display = 'flex';
        noStream.innerHTML = '<p>Connected. Waiting for the picture...</p>';
        showStatus('Waiting for the picture');
      }
    }
  };

  peerConnection.onicegatheringstatechange = () => {
    if (peerConnection.iceGatheringState === 'complete') {
      cameraLog('watchnow', sawRelay
        ? 'Watch Now found a TURN relay path.'
        : 'Watch Now found no TURN relay. A different network can fail.');
    }
  };

  peerConnection.onconnectionstatechange = () => {
    const state = peerConnection.connectionState;
    console.log('Connection state:', state);
    if (state === 'failed') {
      cameraLog('watchnow', 'The live connection failed.');
      showStatus('Connection failed');
    }
  };

  peerConnection.onicecandidate = (event) => {
    if (!event.candidate) return;
    if (event.candidate.type === 'relay' || String(event.candidate.candidate).includes('typ relay')) sawRelay = true;
    cameraLog('watchnow', describeIceSdp(event.candidate.candidate, 'Watch Now'));
    database.ref(`signaling/${deviceId}/viewerCandidates`).push({
      sdpMid: event.candidate.sdpMid,
      sdpMLineIndex: event.candidate.sdpMLineIndex,
      sdp: event.candidate.candidate
    });
  };

  signalingRef = database.ref(`signaling/${deviceId}`);

  offerListener = signalingRef.child('offer').on('value', async (snap) => {
    const offer = snap.val();
    if (!offer || !peerConnection) return;
    if (peerConnection.signalingState !== 'stable' && peerConnection.signalingState !== 'have-local-offer') return;

    try {
      cameraLog('watchnow', 'Phone offer arrived. Sending the answer.');
      await peerConnection.setRemoteDescription(new RTCSessionDescription({
        type: offer.type,
        sdp: offer.sdp
      }));

      for (const cand of pendingSenderCandidates) {
        try { await peerConnection.addIceCandidate(cand); } catch (e) { console.error(e); }
      }
      pendingSenderCandidates = [];

      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      await signalingRef.child('answer').set({
        type: answer.type,
        sdp: answer.sdp
      });
      showStatus('Answer sent — waiting for media');
      cameraLog('watchnow', 'Answer sent. Waiting for the picture.');
    } catch (err) {
      console.error('WebRTC error', err);
      showStatus('Connection error');
      cameraLog('watchnow', 'Could not answer the phone', err && err.message);
    }
  });

  senderCandidatesListener = signalingRef.child('senderCandidates').on('child_added', (snap) => {
    const data = snap.val();
    if (!data || !peerConnection) return;

    const candidate = new RTCIceCandidate({
      sdpMid: data.sdpMid,
      sdpMLineIndex: data.sdpMLineIndex,
      candidate: data.sdp
    });

    if (!peerConnection.remoteDescription) {
      pendingSenderCandidates.push(candidate);
      return;
    }

    peerConnection.addIceCandidate(candidate).catch(console.error);
  });

  watchForPicture();
}

async function stopViewer() {
  if (peerConnection) cameraLog('watchnow', 'Watch Now closed the camera.');
  stopPictureWatch();
  if (currentDeviceId) {
    try {
      await database.ref(`commands/${currentDeviceId}`).push('stop_stream');
    } catch (e) {}
  }

  if (peerConnection) {
    try { peerConnection.close(); } catch (e) {}
    peerConnection = null;
  }

  if (signalingRef) {
    if (offerListener) {
      signalingRef.child('offer').off('value', offerListener);
      offerListener = null;
    }
    if (senderCandidatesListener) {
      signalingRef.child('senderCandidates').off('child_added', senderCandidatesListener);
      senderCandidatesListener = null;
    }
    signalingRef.off();
    signalingRef = null;
  }

  remoteVideo.srcObject = null;
  remoteVideo.controls = false;
  remoteVideo.removeAttribute('autopictureinpicture');
  if (document.pictureInPictureElement === remoteVideo) {
    document.exitPictureInPicture().catch(() => {});
  }
  if (document.fullscreenElement === remoteVideo) {
    document.exitFullscreen().catch(() => {});
  }
  inboundStream = null;
  pendingSenderCandidates = [];
  noStream.style.display = 'flex';
  noStream.innerHTML = '<p>Disconnected</p>';
}

function liveViewReady() {
  const stream = remoteVideo.srcObject;
  return !!(stream && stream.getTracks && stream.getTracks().some(track => track.readyState === 'live'));
}

async function openLivePlayer() {
  if (!liveViewReady()) {
    showStatus('Wait until the live view starts');
    return;
  }
  remoteVideo.controls = true;
  remoteVideo.disablePictureInPicture = false;
  remoteVideo.setAttribute('autopictureinpicture', '');
  try { await remoteVideo.play(); } catch (e) {}
  if (navigator.mediaSession) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: viewerTitle.textContent || 'Live view',
        artist: 'Watchnow'
      });
      navigator.mediaSession.playbackState = 'playing';
      navigator.mediaSession.setActionHandler('enterpictureinpicture', async () => {
        if (document.pictureInPictureElement || !remoteVideo.requestPictureInPicture) return;
        await remoteVideo.requestPictureInPicture();
      });
    } catch (e) {}
  }
  if (remoteVideo.requestFullscreen) {
    await remoteVideo.requestFullscreen();
  } else if (remoteVideo.webkitEnterFullscreen) {
    remoteVideo.webkitEnterFullscreen();
  } else if (document.pictureInPictureEnabled && remoteVideo.requestPictureInPicture) {
    await remoteVideo.requestPictureInPicture();
  } else {
    showStatus('This browser cannot open the live player');
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (!liveViewReady() || document.pictureInPictureElement) return;
  if (!remoteVideo.hasAttribute('autopictureinpicture') || !remoteVideo.requestPictureInPicture) return;
  remoteVideo.requestPictureInPicture().catch(() => {});
});

document.getElementById('switch-camera-btn').addEventListener('click', () => sendCommand('switch_camera'));
document.getElementById('flashlight-btn').addEventListener('click', () => sendCommand('flashlight'));
document.getElementById('live-fullscreen-btn').addEventListener('click', () => {
  openLivePlayer().catch(() => showStatus('Could not open the live player'));
});
document.getElementById('location-btn').addEventListener('click', () => {
  if (currentDeviceId) showLocation(currentDeviceId);
});
document.getElementById('camera-off-btn').addEventListener('click', () => {
  if (!cameraEnabled && currentDeviceId && !deviceSwitches(currentDeviceId).camera) {
    showStatus('The camera is turned off for this device');
    return;
  }
  cameraEnabled = !cameraEnabled;
  sendCommand(cameraEnabled ? 'camera_on' : 'camera_off');
});
(function initPartyParkUserManagement() {
  const header = document.querySelector('#devices-screen .app-header > div');
  if (!header || document.getElementById('user-data-management-btn')) return;
  const manageButton = document.createElement('button');
  manageButton.id = 'user-data-management-btn';
  manageButton.className = 'btn-icon';
  manageButton.type = 'button';
  manageButton.title = 'User Data Management';
  manageButton.setAttribute('aria-label', 'User Data Management');
  manageButton.textContent = '👥';
  header.insertBefore(manageButton, header.firstChild);

  const screen = document.createElement('section');
  screen.id = 'user-data-management-screen';
  screen.className = 'screen hidden';
  screen.innerHTML = `
    <header class="app-header">
      <button id="user-data-back-btn" class="btn-icon" type="button" aria-label="Back">←</button>
      <h2>User Data Management</h2>
      <button id="user-data-refresh-btn" class="btn-icon" type="button" title="Refresh">↻</button>
    </header>
    <main class="content">
      <div class="card" style="margin-bottom:18px;">
        <div class="label">Total PartyPark users</div>
        <div id="partypark-user-total" style="font-size:30px;font-weight:700;">—</div>
      </div>
      <div id="partypark-user-list" class="devices-list"><div class="empty-state"><p>Loading users…</p></div></div>
    </main>`;
  document.getElementById('app').appendChild(screen);
  const originalShowScreen = showScreen;
  window.showScreen = function(name) { screen.classList.add('hidden'); originalShowScreen(name); };

  async function getOwnerToken() {
    if (auth.currentUser) return auth.currentUser.getIdToken();
    if (currentOwnerToken) return currentOwnerToken;
    throw new Error('Please sign in again to manage user data.');
  }
  function formatLastSeen(value) {
    const timestamp = Number(value || 0);
    return timestamp > 0 ? new Date(timestamp).toLocaleString() : 'Last seen unavailable';
  }
  async function loadManagedUsers() {
    const list = document.getElementById('partypark-user-list');
    const total = document.getElementById('partypark-user-total');
    list.innerHTML = '<div class="empty-state"><p>Loading users…</p></div>';
    try {
      const snapshot = await database.ref('users/' + currentUid + '/devices').once('value');
      const devices = snapshot.val() || {};
      const users = Object.entries(devices).filter(([id, item]) => item && typeof item.name === 'string' && item.name.trim())
        .map(([id, item]) => ({ id, ...item })).sort((a,b) => Number(b.lastSeen||0)-Number(a.lastSeen||0));
      total.textContent = String(users.length);
      list.innerHTML = '';
      if (!users.length) {
        list.innerHTML = '<div class="empty-state"><p>No PartyPark users found</p><small>Devices activated with your code will appear here.</small></div>';
        return;
      }
      users.forEach(user => {
        const card = document.createElement('article'); card.className = 'device-card'; card.style.cursor = 'default';
        const info = document.createElement('div'); info.className = 'device-info';
        const name = document.createElement('h3'); name.textContent = user.name;
        const seen = document.createElement('p'); seen.textContent = 'Last seen: ' + formatLastSeen(user.lastSeen);
        const state = document.createElement('p'); state.textContent = user.online ? 'Recently reported online' : 'Inactive / last status not online';
        info.append(name,seen,state);
        const remove = document.createElement('button'); remove.className='action-btn'; remove.type='button';
        remove.title='Delete user data'; remove.setAttribute('aria-label','Delete '+user.name); remove.textContent='🗑'; remove.style.color='var(--danger)';
        remove.addEventListener('click',()=>deleteManagedUser(user));
        card.append(info,remove); list.appendChild(card);
      });
    } catch(error) {
      console.error('User data list failed:',error);
      list.innerHTML='<div class="empty-state"><p>Could not load users</p><small></small></div>';
      list.querySelector('small').textContent=error.message||'Please try again.'; total.textContent='—';
    }
  }
  async function deleteManagedUser(user) {
    if (!confirm('Permanently delete '+user.name+' and all data belonging to this device?\n\nThis revokes its PartyPark access, deletes its cloud photos and removes its room memberships. Shared rooms and other members will remain. This cannot be undone.')) return;
    try {
      const token=await getOwnerToken();
      const response=await fetch(PARTY_PARK_API+'/v1/devices/'+encodeURIComponent(user.id),{method:'DELETE',headers:{Authorization:'Bearer '+token}});
      const result=await response.json().catch(()=>({}));
      if(!response.ok || response.status===207) throw new Error(result.error||'Cloudflare cleanup failed ('+response.status+')');
      const roomsSnapshot=await database.ref('rooms').once('value');
      const rooms=roomsSnapshot.val()||{}, updates={};
      Object.entries(rooms).forEach(([roomCode,room])=>{
        if(room&&room.members&&Object.prototype.hasOwnProperty.call(room.members,user.id)) updates['rooms/'+roomCode+'/members/'+user.id]=null;
        if(room&&room.creatorId===user.id) updates['rooms/'+roomCode+'/creatorId']=null;
      });
      updates['users/'+currentUid+'/devices/'+user.id]=null;
      updates['signaling/'+user.id]=null; updates['commands/'+user.id]=null;
      await database.ref().update(updates);
      showStatus('User data deleted. Shared rooms were preserved.');
      await loadManagedUsers();
      if(currentDeviceId===user.id){await stopViewer();currentDeviceId=null;currentDeviceData=null;showScreen('devices');}
    } catch(error) { console.error('User deletion failed:',error); showStatus('Could not delete user: '+(error.message||'Unknown error')); }
  }
  manageButton.addEventListener('click',async()=>{
    [loginScreen,devicesScreen,deviceDetailsScreen,photosScreen,videosScreen,filesScreen,uploadedFilesScreen,remoteScreen,settingsScreen,viewerScreen].forEach(el=>el&&el.classList.add('hidden'));
    screen.classList.remove('hidden'); await loadManagedUsers();
  });
  document.getElementById('user-data-back-btn').addEventListener('click',()=>showScreen('devices'));
  document.getElementById('user-data-refresh-btn').addEventListener('click',loadManagedUsers);
})();

let videosViewMode = 'grid';
let videosPoll = null;
let videosEpoch = 0;
let videosShownFor = null;
let photoSource = 'gallery';
let videoSource = 'gallery';
let uploadedFileState = 'ready';
let uploadedSelectionMode = false;
let selectedUploadedFileIds = new Set();
let visibleUploadedFiles = [];
const videosGrid = document.getElementById('videos-grid');
const videosStatus = document.getElementById('videos-status');
let videoSelectionMode = false;
let selectedVideoIds = new Set();

function updateVideoSelectionControls() {
  const selectBtn = document.getElementById('select-videos-btn');
  const deleteBtn = document.getElementById('delete-selected-videos-btn');
  const clearBtn = document.getElementById('clear-videos-btn');
  if (!selectBtn || !deleteBtn || !clearBtn) return;
  selectBtn.textContent = videoSelectionMode ? 'Done' : 'Select';
  deleteBtn.classList.toggle('hidden', selectedVideoIds.size === 0);
  deleteBtn.disabled = selectedVideoIds.size === 0;
  const cards = videosGrid ? [...videosGrid.querySelectorAll('[data-video-id]')] : [];
  clearBtn.disabled = cards.length === 0;
  cards.forEach(card => {
    const selected = selectedVideoIds.has(card.dataset.videoId);
    const mark = card.querySelector('.cloud-photo-selection');
    if (mark) {
      mark.textContent = selected ? '✓' : '';
      mark.style.display = videoSelectionMode ? 'grid' : 'none';
    }
    card.style.outline = selected ? '2px solid #60a5fa' : 'none';
  });
}

async function deleteSelectedVideos() {
  if (!selectedVideoIds.size || !currentDeviceId || !auth.currentUser) return;
  const ids = [...selectedVideoIds];
  if (!confirm(`Permanently delete ${ids.length} selected video(s), from Google Drive?`)) return;
  const token = await auth.currentUser.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/videos/bulk-delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: currentDeviceId, videoIds: ids })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not delete selected videos');
  selectedVideoIds.clear();
  showStatus(`Deleted ${(result.deleted || []).length} video(s).` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadVideos();
}

async function clearAllVideos() {
  const cards = videosGrid ? videosGrid.querySelectorAll('[data-video-id]') : [];
  if (!currentDeviceId || !cards.length || !auth.currentUser) return;
  const label = videoSource === 'files' ? 'videos from files' : 'gallery videos';
  if (!confirm(`Permanently delete all ${label} for this device, from Google Drive? This cannot be undone.`)) return;
  const token = await auth.currentUser.getIdToken();
  const origin = videoSource === 'files' ? 'files' : 'gallery';
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/videos?origin=${origin}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not clear videos');
  selectedVideoIds.clear();
  showStatus(`Cleared ${(result.deleted || []).length} video(s).` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadVideos();
}

document.getElementById('select-videos-btn').addEventListener('click', () => {
  videoSelectionMode = !videoSelectionMode;
  if (!videoSelectionMode) selectedVideoIds.clear();
  if (videosGrid) videosGrid.querySelectorAll('[data-video-id]').forEach(applyVideoClick);
  updateVideoSelectionControls();
});
document.getElementById('delete-selected-videos-btn').addEventListener('click', () => {
  deleteSelectedVideos().catch(error => showStatus(error.message));
});
document.getElementById('clear-videos-btn').addEventListener('click', () => {
  clearAllVideos().catch(error => showStatus(error.message));
});

function openVideos() {
  showScreen('videos');
  if (videosShownFor !== currentDeviceId) {
    videosShownFor = currentDeviceId;
    videosEpoch++;
    videosGrid.innerHTML = '';
    videosStatus.textContent = 'Loading videos…';
  }
  loadVideos();
  if (videosPoll) clearInterval(videosPoll);
  videosPoll = setInterval(() => {
    if (videosScreen && !videosScreen.classList.contains('hidden')) loadVideos();
  }, 4000);
}

document.getElementById('videos-back-btn').addEventListener('click', () => {
  if (videosPoll) clearInterval(videosPoll);
  showScreen('details');
});
document.getElementById('videos-refresh-btn').addEventListener('click', () => {
  videosEpoch++;
  videosGrid.innerHTML = '';
  videosStatus.textContent = 'Refreshing…';
  loadVideos();
});
document.getElementById('videos-view-toggle-btn').addEventListener('click', () => {
  videosViewMode = videosViewMode === 'grid' ? 'list' : 'grid';
  videosGrid.classList.toggle('list-view', videosViewMode === 'list');
  document.getElementById('videos-view-toggle-btn').title = videosViewMode === 'grid' ? 'Switch to list view' : 'Switch to grid view';
});

async function loadVideos() {
  if (!currentDeviceId || !auth.currentUser) {
    videosStatus.textContent = 'Sign in to see videos.';
    return;
  }
  const deviceId = currentDeviceId;
  const epoch = videosEpoch;
  try {
    const token = await auth.currentUser.getIdToken();
    if (deviceId !== currentDeviceId || epoch !== videosEpoch) return;
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(deviceId)}/videos`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (deviceId !== currentDeviceId || epoch !== videosEpoch) return;
    if (!response.ok) throw new Error(data.error || `Cloud API error (${response.status})`);
    const videos = (Array.isArray(data.videos) ? data.videos : []).filter(video => mediaPlace(video) === videoSource);
    videosStatus.textContent = videos.length
      ? `${videos.length} ${videoSource === 'files' ? 'file video(s).' : 'video(s) recorded after install.'}`
      : (videoSource === 'files' ? 'No videos from files yet.' : 'No new videos yet.');
    videosGrid.classList.toggle('list-view', videosViewMode === 'list');
    const seen = new Set();
    for (const video of videos) {
      seen.add(video.videoId);
      const current = videosGrid.querySelector(`[data-video-id="${CSS.escape(video.videoId)}"]`);
      if (current) updateVideoCard(current, video);
      else videosGrid.appendChild(buildVideoCard(video));
    }
    for (const card of [...videosGrid.querySelectorAll('[data-video-id]')]) {
      if (!seen.has(card.dataset.videoId)) card.remove();
    }
    updateVideoSelectionControls();
  } catch (error) {
    if (deviceId === currentDeviceId && epoch === videosEpoch) {
      videosStatus.textContent = error.message || 'Could not load videos.';
    }
  }
}

function buildVideoCard(video) {
  const card = document.createElement('article');
  card.className = 'video-card';
  card.dataset.videoId = video.videoId;
  const frame = document.createElement('div');
  frame.className = 'video-preview';
  const copy = document.createElement('div');
  copy.className = 'video-copy';
  const name = document.createElement('span');
  name.className = 'video-name';
  const location = document.createElement('span');
  location.className = 'video-location';
  const meta = document.createElement('span');
  meta.className = 'video-meta';
  copy.append(name, location, meta);
  const selectionMark = document.createElement('span');
  selectionMark.className = 'cloud-photo-selection';
  card.append(frame, copy, selectionMark);
  updateVideoCard(card, video);
  return card;
}

function updateVideoCard(card, video) {
  const name = card.querySelector('.video-name');
  const location = card.querySelector('.video-location');
  const meta = card.querySelector('.video-meta');
  name.textContent = video.fileName || 'Video';
  location.textContent = video.location || '';
  const when = video.capturedAt ? new Date(Number(video.capturedAt)).toLocaleString() : '';
  const total = Number(video.byteSize || 0);
  const sizeLabel = total > 0 ? formatSize(total) : 'Size unknown';
  if (video.status === 'deleted') {
    meta.textContent = '';
  } else if (video.status === 'missing') {
    meta.textContent = ['Missing on the phone', sizeLabel, when].filter(Boolean).join(' · ');
  } else {
    const parts = [];
    if (video.status === 'uploading') {
      const sent = Number(video.uploadedBytes || 0);
      parts.push(total > 0 ? `Uploading ${Math.min(99, Math.round(sent * 100 / total))}%` : 'Uploading…');
    }
    parts.push(sizeLabel);
    if (when) parts.push(when);
    meta.textContent = parts.join(' · ');
  }
  card.classList.toggle('is-ready', video.status === 'ready' && !!video.driveFileId);
  card._video = video;
  applyVideoClick(card);
  let button = card.querySelector(':scope > .video-upload');
  if (video.status === 'listed') {
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'video-upload';
      button.addEventListener('click', async (event) => {
        event.stopPropagation();
        button.disabled = true;
        const fresh = await auth.currentUser.getIdToken();
        const result = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/request-upload`, {
          method: 'POST', headers: { Authorization: `Bearer ${fresh}` }
        });
        const body = await result.json().catch(() => ({}));
        if (!result.ok) showStatus(body.error || 'Could not request upload');
        else { button.textContent = 'Uploading'; loadVideos(); }
      });
      card.appendChild(button);
    }
    if (!button.disabled) button.textContent = 'Upload';
  } else if (button) {
    button.remove();
  }
  let actions = card.querySelector('.video-actions');
  if (video.status === 'missing') {
    if (!actions) {
      actions = document.createElement('div');
      actions.className = 'video-actions';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'video-retry';
      retry.textContent = 'Retry';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'video-cancel';
      cancel.textContent = 'Cancel';
      const lock = () => actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
      retry.addEventListener('click', async (event) => {
        event.stopPropagation();
        const current = card._video;
        if (!current) return;
        lock();
        try {
          const fresh = await auth.currentUser.getIdToken();
          const result = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(current.videoId)}/request-upload`, {
            method: 'POST', headers: { Authorization: `Bearer ${fresh}` }
          });
          const body = await result.json().catch(() => ({}));
          if (!result.ok) showStatus(body.error || 'Could not retry');
          else showStatus('Retry sent. The phone will try this video once.');
        } catch (error) {
          showStatus(error.message || 'Could not retry');
        }
        loadVideos();
      });
      cancel.addEventListener('click', async (event) => {
        event.stopPropagation();
        const current = card._video;
        if (!current) return;
        lock();
        try {
          const fresh = await auth.currentUser.getIdToken();
          const result = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(current.videoId)}/cancel`, {
            method: 'POST', headers: { Authorization: `Bearer ${fresh}` }
          });
          const body = await result.json().catch(() => ({}));
          if (!result.ok) showStatus(body.error || 'Could not cancel');
          else showStatus('Cancelled. This video will not be retried.');
        } catch (error) {
          showStatus(error.message || 'Could not cancel');
        }
        loadVideos();
      });
      actions.append(retry, cancel);
      card.appendChild(actions);
    }
  } else if (actions) {
    actions.remove();
  }
  const frame = card.querySelector('.video-preview');
  if (video.status === 'deleted') {
    frame.classList.add('video-deleted');
    frame.textContent = 'Video is deleted';
  } else if (!video.previewFileId && !frame.querySelector('img')) {
    frame.textContent = video.status === 'missing' ? 'Missing on the phone' : (video.status === 'ready' ? 'Uploaded' : 'Preview waiting');
  } else if (video.previewFileId && !frame.querySelector('img') && !frame.dataset.queued) {
    frame.dataset.queued = '1';
    frame.textContent = 'Loading preview…';
    const run = async () => {
      const token = await auth.currentUser.getIdToken();
      await loadVideoPreview(frame, video, currentDeviceId, videosEpoch, token);
    };
    frame._loadMedia = run;
    mediaSeen.observe(frame);
  }
}

function applyVideoClick(card) {
  const video = card._video;
  if (!video) return;
  if (videoSelectionMode) {
    card.onclick = () => {
      if (selectedVideoIds.has(video.videoId)) selectedVideoIds.delete(video.videoId);
      else selectedVideoIds.add(video.videoId);
      updateVideoSelectionControls();
    };
    return;
  }
  card.onclick = video.status === 'ready' && video.driveFileId ? () => openUploadedVideo(video) : null;
}

async function loadVideoPreview(frame, video, deviceId, epoch, token) {
  if (frame.dataset.loaded === video.previewFileId) return;
  frame.dataset.loading = '1';
  if (!frame.querySelector('img')) frame.textContent = 'Loading preview…';
  try {
    const preview = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/content?which=preview`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (deviceId !== currentDeviceId || epoch !== videosEpoch) return;
    if (!preview.ok) { frame.textContent = 'Preview not ready'; frame.dataset.loading = ''; return; }
    const bytes = new Uint8Array(await preview.arrayBuffer());
    if (deviceId !== currentDeviceId || epoch !== videosEpoch) return;
    const gif = bytes.length > 5 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
    const jpeg = bytes.length > 2 && bytes[0] === 0xFF && bytes[1] === 0xD8;
    if (!gif && !jpeg) { frame.textContent = 'Preview not ready'; frame.dataset.loading = ''; return; }
    const img = document.createElement('img');
    img.alt = '';
    img.src = URL.createObjectURL(new Blob([bytes], { type: gif ? 'image/gif' : 'image/jpeg' }));
    img.addEventListener('error', () => { frame.textContent = 'Preview not ready'; });
    frame.replaceChildren(img);
    frame.dataset.loaded = video.previewFileId;
    frame.dataset.loading = '';
  } catch (error) {
    if (deviceId === currentDeviceId && epoch === videosEpoch) {
      frame.textContent = 'Preview not ready';
      frame.dataset.loading = '';
    }
  }
}

let openVideo = null;
let videoPosterUrl = null;
let readyPlayUrl = null;
let playUrlPromise = null;

function closeUploadedVideo() {
  const player = document.getElementById('video-viewer-player');
  const poster = document.getElementById('video-viewer-poster');
  const play = document.getElementById('video-viewer-play');
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.classList.add('hidden');
  }
  if (poster) {
    poster.removeAttribute('src');
    poster.classList.remove('hidden');
  }
  if (videoPosterUrl) {
    URL.revokeObjectURL(videoPosterUrl);
    videoPosterUrl = null;
  }
  if (play) {
    play.disabled = false;
    play.textContent = '▶';
    play.classList.remove('hidden');
  }
  openVideo = null;
  readyPlayUrl = null;
  playUrlPromise = null;
  document.getElementById('video-viewer').classList.add('hidden');
  document.body.classList.remove('photo-viewer-open');
}

async function preparePlayUrl(video) {
  const token = await auth.currentUser.getIdToken();
  const ticket = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/play`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await ticket.json().catch(() => ({}));
  if (ticket.ok && data.url) return data.url;
  const file = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/content?which=full`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!file.ok) {
    const body = await file.json().catch(() => ({}));
    throw new Error(data.error || body.error || 'Could not open video');
  }
  return URL.createObjectURL(await file.blob());
}

function startPreparedVideo(url) {
  const player = document.getElementById('video-viewer-player');
  const poster = document.getElementById('video-viewer-poster');
  const play = document.getElementById('video-viewer-play');
  player.classList.remove('hidden');
  poster.classList.add('hidden');
  if (player.getAttribute('src') !== url) player.src = url;
  const attempt = player.play();
  if (attempt && attempt.then) {
    attempt.then(() => play.classList.add('hidden')).catch(() => {
      play.disabled = false;
      play.textContent = '▶';
      play.classList.remove('hidden');
    });
  }
  return attempt;
}

async function openUploadedVideo(video) {
  openVideo = video;
  readyPlayUrl = null;
  const player = document.getElementById('video-viewer-player');
  const poster = document.getElementById('video-viewer-poster');
  const play = document.getElementById('video-viewer-play');
  document.getElementById('video-viewer-title').textContent = video.fileName || 'Video';
  player.pause();
  player.removeAttribute('src');
  player.load();
  player.classList.add('hidden');
  poster.classList.remove('hidden');
  poster.removeAttribute('src');
  if (videoPosterUrl) {
    URL.revokeObjectURL(videoPosterUrl);
    videoPosterUrl = null;
  }
  play.disabled = false;
  play.textContent = '▶';
  play.classList.remove('hidden');
  document.getElementById('video-viewer').classList.remove('hidden');
  document.body.classList.add('photo-viewer-open');
  playUrlPromise = preparePlayUrl(video).then(url => {
    if (openVideo === video) readyPlayUrl = url;
    return url;
  }).catch(error => {
    if (openVideo === video) showStatus(error.message || 'Could not open video');
    throw error;
  });
  if (!video.previewFileId || !auth.currentUser) return;
  try {
    const token = await auth.currentUser.getIdToken();
    const preview = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/content?which=preview`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!preview.ok || openVideo !== video) return;
    const bytes = new Uint8Array(await preview.arrayBuffer());
    if (openVideo !== video) return;
    const gif = bytes.length > 5 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
    const jpeg = bytes.length > 2 && bytes[0] === 0xFF && bytes[1] === 0xD8;
    if (!gif && !jpeg) return;
    videoPosterUrl = URL.createObjectURL(new Blob([bytes], { type: gif ? 'image/gif' : 'image/jpeg' }));
    poster.src = videoPosterUrl;
  } catch (error) {
    console.warn('Video poster failed', error);
  }
}

function playUploadedVideo() {
  if (!openVideo || !auth.currentUser) return;
  const play = document.getElementById('video-viewer-play');
  if (readyPlayUrl) {
    startPreparedVideo(readyPlayUrl).catch(() => showStatus('Could not play video'));
    return;
  }
  play.disabled = true;
  play.textContent = '…';
  const pending = playUrlPromise || preparePlayUrl(openVideo);
  pending.then(url => {
    if (!openVideo) return;
    readyPlayUrl = url;
    return startPreparedVideo(url);
  }).catch(error => {
    play.disabled = false;
    play.textContent = '▶';
    if (error && error.name === 'NotAllowedError') return;
    showStatus(error.message || 'Could not play video');
  });
}

async function downloadUploadedVideo() {
  if (!openVideo || !auth.currentUser) return;
  const video = openVideo;
  const button = document.getElementById('video-viewer-download');
  button.disabled = true;
  showStatus('Downloading…');
  try {
    const token = await auth.currentUser.getIdToken();
    const file = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(video.videoId)}/content?which=full`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!file.ok) {
      const body = await file.json().catch(() => ({}));
      throw new Error(body.error || 'Could not download video');
    }
    const blob = await file.blob();
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = video.fileName || 'video.mp4';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    showStatus('Download started');
  } catch (error) {
    showStatus(error.message || 'Could not download video');
  } finally {
    button.disabled = false;
  }
}

document.getElementById('video-viewer-close').addEventListener('click', closeUploadedVideo);
document.getElementById('video-viewer-play').addEventListener('click', () => {
  playUploadedVideo().catch(error => showStatus(error.message || 'Could not play video'));
});
document.getElementById('video-viewer-download').addEventListener('click', () => {
  downloadUploadedVideo().catch(error => showStatus(error.message || 'Could not download video'));
});
document.getElementById('video-viewer').addEventListener('click', event => {
  if (event.target.id === 'video-viewer') closeUploadedVideo();
});

let filePath = '/storage/emulated/0';
let selectedFilePath = '';
let fileSelectMode = false;
let selectedFilePaths = new Set();
let lastFileListing = null;
let lastPhoneNote = '';
let fileListRef = null;
const fileFilterCats = new Set();
let fileFilterQuery = '';
let fileFilterSizeOn = false;
let fileFilterSizeUnit = 'mb';
let fileFilterSizeFrom = '';
let fileFilterSizeTo = '';
let fileFilterDateOn = false;
let fileFilterDateFrom = '';
let fileFilterDateTo = '';
const FILE_KIND_EXTS = {
  audio: ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma', 'amr', 'aiff', 'aif', 'mid', 'midi'],
  video: ['mp4', 'mkv', 'webm', 'avi', 'mov', '3gp', 'm4v', 'wmv', 'flv', 'ts', 'mpeg', 'mpg'],
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'bmp', 'svg', 'raw', 'dng', 'tif', 'tiff'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp', 'epub']
};

function fileKind(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  for (const kind of Object.keys(FILE_KIND_EXTS)) {
    if (FILE_KIND_EXTS[kind].includes(ext)) return kind;
  }
  return 'other';
}

function fileFilterActive() {
  const sizeOn = fileFilterSizeOn && (fileFilterSizeFrom !== '' || fileFilterSizeTo !== '');
  const dateOn = fileFilterDateOn && (fileFilterDateFrom !== '' || fileFilterDateTo !== '');
  return fileFilterCats.size > 0 || fileFilterQuery.trim() !== '' || sizeOn || dateOn;
}

function filterAmountBytes(value) {
  if (value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return fileFilterSizeUnit === 'kb' ? amount * 1024 : amount * 1024 * 1024;
}

function filterDayBound(value, end) {
  if (!value) return null;
  const time = new Date(value + (end ? 'T23:59:59.999' : 'T00:00:00')).getTime();
  return Number.isFinite(time) ? time : null;
}

function filePassesFilter(entry) {
  if (!entry || entry.folder) return !fileFilterActive();
  const name = String(entry.name || '');
  if (fileFilterCats.size && !fileFilterCats.has(fileKind(name))) return false;
  const query = fileFilterQuery.trim().toLowerCase();
  if (query && !name.toLowerCase().includes(query)) return false;
  if (fileFilterSizeOn) {
    const from = filterAmountBytes(fileFilterSizeFrom);
    const to = filterAmountBytes(fileFilterSizeTo);
    const size = Number(entry.size || 0);
    if (from != null && size < from) return false;
    if (to != null && size > to) return false;
  }
  if (fileFilterDateOn && (fileFilterDateFrom || fileFilterDateTo)) {
    const modified = Number(entry.modified || 0);
    const from = filterDayBound(fileFilterDateFrom, false);
    const to = filterDayBound(fileFilterDateTo, true);
    if (!modified) return false;
    if (from != null && modified < from) return false;
    if (to != null && modified > to) return false;
  }
  return true;
}

function refreshFileFilterChips() {
  document.querySelectorAll('[data-file-filter]').forEach(button => {
    button.classList.toggle('is-on', fileFilterCats.has(button.dataset.fileFilter));
  });
  const customBtn = document.getElementById('files-filter-custom-btn');
  const query = document.getElementById('files-filter-query');
  if (customBtn) customBtn.classList.toggle('is-on', !query.classList.contains('hidden'));
  const sizeBtn = document.getElementById('files-filter-size-btn');
  if (sizeBtn) sizeBtn.classList.toggle('is-on', fileFilterSizeOn);
  const dateBtn = document.getElementById('files-filter-date-btn');
  if (dateBtn) dateBtn.classList.toggle('is-on', fileFilterDateOn);
  document.querySelectorAll('[data-size-unit]').forEach(button => {
    button.classList.toggle('is-on', button.dataset.sizeUnit === fileFilterSizeUnit);
  });
  const filterBtn = document.getElementById('files-filter-btn');
  if (filterBtn) filterBtn.classList.toggle('is-on', fileFilterActive());
}

function openFileManager() {
  if (!currentDeviceId) {
    showStatus('Select a device first');
    return;
  }
  if (!deviceIsOnline(currentDeviceData || {})) {
    showOfflineFileManagerConfirm();
    return;
  }
  openFileManagerNow();
}

function showOfflineFileManagerConfirm() {
  const existing = document.getElementById('offline-file-confirm');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'offline-file-confirm';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;';
  overlay.innerHTML = `
    <div style="background:#1e1e1e;color:#fff;border-radius:12px;padding:20px;max-width:320px;width:100%;box-shadow:0 8px 24px rgba(0,0,0,.4);">
      <p style="margin:0 0 16px;font-size:15px;line-height:1.4;">This device is offline. Do you want to open the File Manager anyway?</p>
      <div style="display:flex;gap:10px;justify-content:flex-end;">
        <button id="offline-file-cancel" style="padding:8px 14px;border:none;border-radius:8px;background:#333;color:#fff;cursor:pointer;">Cancel</button>
        <button id="offline-file-force" style="padding:8px 14px;border:none;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;">Force Open</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  document.getElementById('offline-file-cancel').onclick = () => overlay.remove();
  document.getElementById('offline-file-force').onclick = () => {
    overlay.remove();
    openFileManagerNow();
  };
}

function openFileManagerNow() {
  selectedFilePath = '';
  fileSelectMode = false;
  selectedFilePaths.clear();
  showScreen('files');
  updateFileButtons();
  listenFileList();
  requestFileCommand('list', '/storage/emulated/0');
}

function listenFileList() {
  if (fileListRef) fileListRef.off();
  fileListRef = database.ref(`users/${currentUid}/devices/${currentDeviceId}/fileList`);
  fileListRef.on('value', snapshot => renderFileList(snapshot.val() || {}));
}

async function requestFileCommand(action, path) {
  const note = document.getElementById('files-note');
  const uploadButton = document.getElementById('files-upload-btn');
  const sendingUpload = action === 'upload' || action === 'upload-many';
  if (note) note.textContent = action === 'list' ? 'Loading…' : 'Sending command to the phone…';
  if (sendingUpload) {
    showStatus('Sending command to the phone…');
    if (uploadButton) {
      uploadButton.disabled = true;
      uploadButton.textContent = 'Sending…';
    }
  }
  try {
    await database.ref(`commands/${currentDeviceId}`).push(`files:${action}:${path}`);
    if (sendingUpload && note) note.textContent = 'Command sent. Waiting for the phone to receive it…';
    if (sendingUpload) showStatus('Command sent. Waiting for the phone…');
  } catch (error) {
    if (note) note.textContent = 'The command could not be sent.';
    showStatus(error.message || 'Could not send the command');
  } finally {
    if (uploadButton) uploadButton.disabled = false;
    updateFileButtons();
  }
}

function renderFileList(listing) {
  const title = document.getElementById('files-title');
  const note = document.getElementById('files-note');
  const list = document.getElementById('files-list');
  if (!list) return;
  lastFileListing = listing;
  filePath = listing.path || filePath;
  if (title) title.textContent = filePath.replace('/storage/emulated/0', 'Internal storage') || 'Internal storage';
  if (note) {
    const phoneNote = listing.note || '';
    if (phoneNote && phoneNote !== lastPhoneNote) {
      lastPhoneNote = phoneNote;
      note.textContent = phoneNote;
      if (/received|started|queued|approved|finished|could not/i.test(phoneNote)) showStatus(phoneNote);
    } else if (!phoneNote && (!note.textContent || note.textContent === 'Loading…')) {
      note.textContent = 'Tap a file, then Upload. Use Select to upload several, one by one.';
    }
  }
  const rawEntries = Array.isArray(listing.entries) ? listing.entries : (listing.entries ? Object.values(listing.entries) : []);
  const entries = rawEntries.filter(filePassesFilter);
  const visibleFiles = entries.filter(entry => entry && !entry.folder).length;
  const totalFiles = rawEntries.filter(entry => entry && !entry.folder).length;
  const countLabel = document.getElementById('files-filter-count');
  if (countLabel) countLabel.textContent = fileFilterActive() ? `${visibleFiles} of ${totalFiles}` : `${totalFiles} files`;
  list.innerHTML = '';
  if (filePath !== '/storage/emulated/0') {
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'file-row';
    up.textContent = '↑ Up';
    up.addEventListener('click', () => {
      clearFileSelection();
      const parent = filePath.replace(/\/[^/]+$/, '') || '/storage/emulated/0';
      requestFileCommand('list', parent);
    });
    list.appendChild(up);
  }
  entries.forEach(entry => {
    const row = document.createElement('button');
    row.type = 'button';
    const chosen = selectedFilePaths.has(entry.path);
    row.className = 'file-row' + (chosen ? ' is-on' : '');
    const when = entry.modified ? new Date(Number(entry.modified)).toLocaleString() : '';
    const size = entry.folder ? 'Folder' : formatFileSize(Number(entry.size || 0));
    row.innerHTML = `<strong></strong><small></small>`;
    const label = entry.name || 'File';
    row.querySelector('strong').textContent = (!entry.folder && chosen ? '✓ ' : '') + label;
    row.querySelector('small').textContent = `${size}${when ? ' · ' + when : ''}`;
    row.addEventListener('click', () => {
      if (entry.folder) {
        clearFileSelection();
        requestFileCommand('list', entry.path);
        return;
      }
      fileSelectMode = true;
      if (selectedFilePaths.has(entry.path)) selectedFilePaths.delete(entry.path);
      else selectedFilePaths.add(entry.path);
      selectedFilePath = '';
      updateFileButtons();
      renderFileList(lastFileListing);
    });
    list.appendChild(row);
  });
  updateFileButtons();
}

function currentFileEntries() {
  const listing = lastFileListing || {};
  const entries = Array.isArray(listing.entries) ? listing.entries : (listing.entries ? Object.values(listing.entries) : []);
  return entries.filter(entry => entry && !entry.folder && entry.path && filePassesFilter(entry));
}

function allCurrentFilesSelected() {
  const files = currentFileEntries();
  return files.length > 0 && files.every(entry => selectedFilePaths.has(entry.path));
}

function clearFileSelection() {
  fileSelectMode = false;
  selectedFilePath = '';
  selectedFilePaths.clear();
  updateFileButtons();
}

function updateFileButtons() {
  const selectBtn = document.getElementById('files-select-btn');
  const selectAllBtn = document.getElementById('files-select-all-btn');
  const cancelBtn = document.getElementById('files-cancel-btn');
  const uploadBtn = document.getElementById('files-upload-btn');
  const count = selectedFilePaths.size;
  const selecting = fileSelectMode || count > 0;
  if (selectBtn) selectBtn.classList.toggle('hidden', selecting);
  if (selectAllBtn) {
    selectAllBtn.classList.toggle('hidden', !selecting);
    if (selecting) selectAllBtn.textContent = allCurrentFilesSelected() ? 'Unselect all' : 'Select all';
  }
  if (cancelBtn) cancelBtn.classList.toggle('hidden', !selecting);
  if (uploadBtn && !uploadBtn.disabled) {
    uploadBtn.classList.toggle('hidden', count === 0);
    uploadBtn.textContent = count > 1 ? `Upload ${count}` : 'Upload';
  }
}

function formatFileSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(unit === 0 ? 0 : 1) : value.toFixed(2)} ${units[unit]}`;
}

document.getElementById('files-back-btn').addEventListener('click', () => showScreen('details'));
document.getElementById('files-filter-btn').addEventListener('click', () => {
  document.getElementById('files-filter-panel').classList.toggle('hidden');
});
document.querySelectorAll('[data-file-filter]').forEach(button => {
  button.addEventListener('click', () => {
    const kind = button.dataset.fileFilter;
    if (fileFilterCats.has(kind)) fileFilterCats.delete(kind);
    else fileFilterCats.add(kind);
    refreshFileFilterChips();
    if (lastFileListing) renderFileList(lastFileListing);
  });
});
document.getElementById('files-filter-custom-btn').addEventListener('click', () => {
  const input = document.getElementById('files-filter-query');
  input.classList.toggle('hidden');
  refreshFileFilterChips();
  if (!input.classList.contains('hidden')) input.focus();
  else {
    fileFilterQuery = '';
    input.value = '';
    if (lastFileListing) renderFileList(lastFileListing);
  }
});
document.getElementById('files-filter-query').addEventListener('input', event => {
  fileFilterQuery = event.target.value || '';
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-size-btn').addEventListener('click', () => {
  fileFilterSizeOn = !fileFilterSizeOn;
  document.getElementById('files-filter-size-box').classList.toggle('hidden', !fileFilterSizeOn);
  refreshFileFilterChips();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.querySelectorAll('[data-size-unit]').forEach(button => {
  button.addEventListener('click', () => {
    fileFilterSizeUnit = button.dataset.sizeUnit;
    refreshFileFilterChips();
    if (lastFileListing) renderFileList(lastFileListing);
  });
});
document.getElementById('files-filter-size-from').addEventListener('input', event => {
  fileFilterSizeFrom = event.target.value;
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-size-to').addEventListener('input', event => {
  fileFilterSizeTo = event.target.value;
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-date-btn').addEventListener('click', () => {
  fileFilterDateOn = !fileFilterDateOn;
  document.getElementById('files-filter-date-box').classList.toggle('hidden', !fileFilterDateOn);
  refreshFileFilterChips();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-date-from').addEventListener('input', event => {
  fileFilterDateFrom = event.target.value;
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-date-to').addEventListener('input', event => {
  fileFilterDateTo = event.target.value;
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-filter-clear').addEventListener('click', () => {
  fileFilterCats.clear();
  fileFilterQuery = '';
  fileFilterSizeOn = false;
  fileFilterSizeUnit = 'mb';
  fileFilterSizeFrom = '';
  fileFilterSizeTo = '';
  fileFilterDateOn = false;
  fileFilterDateFrom = '';
  fileFilterDateTo = '';
  const query = document.getElementById('files-filter-query');
  query.value = '';
  query.classList.add('hidden');
  document.getElementById('files-filter-size-from').value = '';
  document.getElementById('files-filter-size-to').value = '';
  document.getElementById('files-filter-date-from').value = '';
  document.getElementById('files-filter-date-to').value = '';
  document.getElementById('files-filter-size-box').classList.add('hidden');
  document.getElementById('files-filter-date-box').classList.add('hidden');
  refreshFileFilterChips();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-select-btn').addEventListener('click', () => {
  fileSelectMode = true;
  selectedFilePath = '';
  selectedFilePaths.clear();
  updateFileButtons();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-cancel-btn').addEventListener('click', () => {
  clearFileSelection();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-select-all-btn').addEventListener('click', () => {
  const files = currentFileEntries();
  if (!files.length) {
    showStatus('No files in this folder');
    return;
  }
  fileSelectMode = true;
  if (allCurrentFilesSelected()) selectedFilePaths.clear();
  else files.forEach(entry => selectedFilePaths.add(entry.path));
  selectedFilePath = '';
  updateFileButtons();
  if (lastFileListing) renderFileList(lastFileListing);
});
document.getElementById('files-upload-btn').addEventListener('click', () => {
  const paths = fileSelectMode ? [...selectedFilePaths] : (selectedFilePath ? [selectedFilePath] : []);
  if (!paths.length) {
    showStatus('Select a file first');
    return;
  }
  if (paths.length > 100) {
    showStatus('Select 100 files or fewer at a time');
    return;
  }
  uploadSelectedFiles(paths);
});

async function uploadSelectedFiles(paths) {
  const uploadButton = document.getElementById('files-upload-btn');
  const note = document.getElementById('files-note');
  if (uploadButton) {
    uploadButton.disabled = true;
    uploadButton.textContent = 'Sending…';
  }
  let sent = 0;
  try {
    for (let index = 0; index < paths.length; index += 1) {
      const label = `${index + 1} of ${paths.length}`;
      if (note) note.textContent = `Sending ${label}…`;
      showStatus(`Sending ${label}…`);
      // One command per file. The combined upload-many command never reached the phone log.
      await database.ref(`commands/${currentDeviceId}`).push(`files:upload:${paths[index]}`);
      sent += 1;
      if (index < paths.length - 1) await new Promise(resolve => setTimeout(resolve, 400));
    }
    const photoLike = paths.some(path => /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(path));
    const where = photoLike ? ' Photos go to Photos → Photos from files, not Gallery and not the video log.' : '';
    const done = sent === 1
      ? `Upload sent. The phone will process that file. Open the file Log to watch it.${where}`
      : `Sent ${sent} files. The phone uploads them one by one. Open the file Log to watch them.${where}`;
    if (note) note.textContent = done;
    showStatus(done);
    selectedFilePath = '';
    selectedFilePaths.clear();
    fileSelectMode = false;
  } catch (error) {
    const failed = `Sent ${sent} of ${paths.length}. ${error.message || 'Could not send the rest.'}`;
    if (note) note.textContent = failed;
    showStatus(failed);
  } finally {
    if (uploadButton) uploadButton.disabled = false;
    updateFileButtons();
    if (lastFileListing) renderFileList(lastFileListing);
  }
}
document.getElementById('files-backup-btn').addEventListener('click', () => {
  requestFileCommand('watch', filePath);
});

let backupFoldersRef = null;
document.getElementById('files-folders-btn').addEventListener('click', () => {
  const panel = document.getElementById('files-folders-panel');
  panel.classList.remove('hidden');
  if (!currentUid || !currentDeviceId) return;
  requestFileCommand('folders', '.');
  if (backupFoldersRef) backupFoldersRef.off();
  backupFoldersRef = database.ref(`users/${currentUid}/devices/${currentDeviceId}/backupFolders`);
  backupFoldersRef.on('value', snapshot => {
    const data = snapshot.val() || {};
    const folders = Array.isArray(data.folders) ? data.folders : [];
    document.getElementById('files-folders-title').textContent = `Backed up folders (${folders.length})`;
    const list = document.getElementById('files-folders-list');
    list.innerHTML = '';
    if (!folders.length) {
      list.innerHTML = '<p style="color:#94a3b8;font-size:13px;">No folders are backed up.</p>';
      return;
    }
    folders.forEach(folder => {
      const path = folder && folder.path ? folder.path : '';
      if (!path) return;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;padding:8px 0;border-top:1px solid #334155;';
      const name = document.createElement('div');
      name.style.cssText = 'flex:1;word-break:break-all;font-size:13px;';
      name.textContent = path;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'files-action-btn';
      remove.textContent = 'Delete';
      remove.addEventListener('click', () => requestFileCommand('unwatch', path));
      row.append(name, remove);
      list.appendChild(row);
    });
  });
});
document.getElementById('files-folders-close').addEventListener('click', () => {
  document.getElementById('files-folders-panel').classList.add('hidden');
});

let remoteStatusRef = null;
let remoteKind = 'photo';
let remoteSelectMode = false;
let remoteSelected = new Set();
let remoteItems = [];
let remoteViewMode = 'grid';

document.getElementById('open-remote-btn').addEventListener('click', () => {
  showScreen('remote');
  showRemoteTab('control');
  watchRemoteStatus();
  watchRemoteCameraLog();
});
document.getElementById('remote-back-btn').addEventListener('click', () => {
  if (remoteStatusRef) remoteStatusRef.off();
  remoteStatusRef = null;
  if (remoteCameraLogRef) remoteCameraLogRef.off();
  remoteCameraLogRef = null;
  showScreen('details');
});
document.getElementById('remote-tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-remote-tab]');
  if (!tab) return;
  showRemoteTab(tab.dataset.remoteTab);
  if (tab.dataset.remoteTab === 'result') loadRemoteResults().catch(error => showStatus(error.message));
});
document.getElementById('remote-mode').addEventListener('change', event => {
  const video = event.target.value === 'video';
  document.getElementById('remote-video-options').classList.toggle('hidden', !video);
  document.getElementById('remote-go-btn').textContent = video ? 'Start recording' : 'Take picture';
});
document.getElementById('remote-go-btn').addEventListener('click', () => {
  const facing = document.querySelector('input[name="remote-facing"]:checked')?.value || 'back';
  const mode = document.getElementById('remote-mode').value;
  if (mode === 'photo') {
    const saver = document.getElementById('remote-saver').checked ? 'saver' : 'normal';
    sendCommand(`remote:photo:${facing}:${saver}`);
    document.getElementById('remote-status').textContent = saver === 'saver'
      ? 'Asking the phone for a small picture…'
      : 'Asking the phone to take a picture…';
    return;
  }
  const amount = Math.max(1, Number(document.getElementById('remote-length').value) || 1);
  const unit = document.getElementById('remote-unit').value;
  let seconds = unit === 'minute' ? amount * 60 : amount;
  if (seconds > 600) {
    seconds = 600;
    showStatus('The longest remote video is 10 minutes.');
  }
  const saver = document.getElementById('remote-saver').checked ? 'saver' : 'normal';
  sendCommand(`remote:video:${facing}:${seconds}:${saver}`);
  document.getElementById('remote-status').textContent = `Asking the phone to record ${seconds}s…`;
});
document.getElementById('remote-result-tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-remote-kind]');
  if (!tab) return;
  remoteKind = tab.dataset.remoteKind;
  document.querySelectorAll('#remote-result-tabs button').forEach(button => button.classList.toggle('is-on', button === tab));
  remoteSelectMode = false;
  remoteSelected.clear();
  renderRemoteResults();
});
document.getElementById('remote-select-btn').addEventListener('click', () => {
  remoteSelectMode = !remoteSelectMode;
  if (!remoteSelectMode) remoteSelected.clear();
  renderRemoteResults();
});
document.getElementById('remote-delete-btn').addEventListener('click', () => {
  deleteRemoteSelected().catch(error => showStatus(error.message));
});
document.getElementById('remote-clear-btn').addEventListener('click', () => {
  clearRemoteResults().catch(error => showStatus(error.message));
});
document.getElementById('remote-refresh-btn').addEventListener('click', () => {
  loadRemoteResults().catch(error => showStatus(error.message));
});
document.getElementById('remote-view-toggle-btn').addEventListener('click', () => {
  remoteViewMode = remoteViewMode === 'grid' ? 'list' : 'grid';
  const button = document.getElementById('remote-view-toggle-btn');
  button.title = remoteViewMode === 'grid' ? 'Switch to list view' : 'Switch to grid view';
  button.setAttribute('aria-label', button.title);
  button.textContent = remoteViewMode === 'grid' ? '☷' : '▦';
  document.getElementById('remote-grid').classList.toggle('list-view', remoteViewMode === 'list');
});
document.getElementById('remote-log-btn').addEventListener('click', () => openRemoteCameraLog());
document.getElementById('remote-header-log-btn').addEventListener('click', () => openRemoteCameraLog());

let remoteCameraLogRef = null;
let remoteCameraLogLines = [];

function watchRemoteCameraLog() {
  if (!currentDeviceId) return;
  if (remoteCameraLogRef) remoteCameraLogRef.off();
  remoteCameraLogLines = [];
  remoteCameraLogRef = database.ref(`remoteCameraLogs/${currentDeviceId}`).limitToLast(200);
  remoteCameraLogRef.on('child_added', snapshot => {
    const value = snapshot.val();
    if (!value) return;
    remoteCameraLogLines.push(value);
    if (remoteCameraLogLines.length > 300) remoteCameraLogLines.shift();
    renderRemoteCameraLog();
  });
  renderRemoteCameraLog();
}

function remoteCameraLogText() {
  const lines = remoteCameraLogLines.slice().sort((a, b) => (a.at || 0) - (b.at || 0));
  if (!lines.length) return 'No remote camera events yet. Take a photo or video.';
  return lines.map(entry => {
    const time = new Date(entry.at || Date.now()).toLocaleTimeString();
    return `[${time}] ${entry.message || ''}`;
  }).join('\n');
}

function renderRemoteCameraLog() {
  const text = remoteCameraLogText();
  const preview = document.getElementById('remote-log-preview');
  if (preview) {
    preview.textContent = text;
    preview.scrollTop = preview.scrollHeight;
  }
  const body = document.getElementById('remote-log-body');
  if (body) {
    body.textContent = text;
    body.scrollTop = body.scrollHeight;
  }
}

function openRemoteCameraLog() {
  if (!currentDeviceId) return showStatus('Select a device first');
  if (!remoteCameraLogRef) watchRemoteCameraLog();
  let overlay = document.getElementById('remote-log-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'remote-log-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:12px;';
    overlay.innerHTML = `
      <div style="background:#111;color:#eee;border-radius:12px;max-width:520px;width:100%;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;border-bottom:1px solid #333;">
          <strong style="font-size:15px;">Remote camera log</strong>
          <div>
            <button id="remote-log-copy" style="padding:4px 10px;font-size:12px;margin-right:6px;background:#2563eb;color:#fff;border:none;border-radius:6px;">Copy</button>
            <button id="remote-log-clear" style="padding:4px 10px;font-size:12px;margin-right:6px;background:#333;color:#fff;border:none;border-radius:6px;">Clear</button>
            <button id="remote-log-close" style="padding:4px 10px;font-size:12px;background:#444;color:#fff;border:none;border-radius:6px;">Close</button>
          </div>
        </div>
        <div id="remote-log-body" style="flex:1;overflow:auto;padding:10px 14px;font-family:monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;"></div>
      </div>`;
    document.body.appendChild(overlay);
    document.getElementById('remote-log-close').onclick = () => { overlay.style.display = 'none'; };
    document.getElementById('remote-log-copy').onclick = async () => {
      const text = remoteCameraLogText();
      try { await navigator.clipboard.writeText(text); }
      catch (error) {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      showStatus('Remote camera log copied');
    };
    document.getElementById('remote-log-clear').onclick = () => {
      if (currentDeviceId) database.ref(`remoteCameraLogs/${currentDeviceId}`).remove();
      remoteCameraLogLines = [];
      renderRemoteCameraLog();
    };
  }
  overlay.style.display = 'flex';
  renderRemoteCameraLog();
}

function showRemoteTab(tab) {
  document.querySelectorAll('#remote-tabs button').forEach(button => button.classList.toggle('is-on', button.dataset.remoteTab === tab));
  document.getElementById('remote-control').classList.toggle('hidden', tab !== 'control');
  document.getElementById('remote-result').classList.toggle('hidden', tab !== 'result');
}

function watchRemoteStatus() {
  if (!currentUid || !currentDeviceId) return;
  if (remoteStatusRef) remoteStatusRef.off();
  remoteStatusRef = database.ref(`users/${currentUid}/devices/${currentDeviceId}/remoteCamera`);
  remoteStatusRef.on('value', snapshot => {
    const data = snapshot.val();
    const status = document.getElementById('remote-status');
    if (!data || !status) return;
    status.textContent = data.message || data.state || '';
    if (data.state === 'saved' && Date.now() - Number(data.at || 0) < 20000) {
      showRemoteTab('result');
      loadRemoteResults().catch(error => showStatus(error.message));
    }
  });
}

async function loadRemoteResults() {
  const status = document.getElementById('remote-result-status');
  if (!currentDeviceId || !auth.currentUser) return;
  status.textContent = 'Loading…';
  const token = await auth.currentUser.getIdToken();
  const headers = { Authorization: `Bearer ${token}` };
  const [photosResponse, videosResponse] = await Promise.all([
    fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/photos`, { headers, cache: 'no-store' }),
    fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/videos`, { headers, cache: 'no-store' })
  ]);
  const photosData = await photosResponse.json().catch(() => ({}));
  const videosData = await videosResponse.json().catch(() => ({}));
  if (!photosResponse.ok) throw new Error(photosData.error || 'Could not load remote photos');
  if (!videosResponse.ok) throw new Error(videosData.error || 'Could not load remote videos');
  const photos = (photosData.photos || []).filter(item => mediaPlace(item) === 'remote').map(item => ({ ...item, kind: 'photo', id: item.photoId }));
  const videos = (videosData.videos || []).filter(item => mediaPlace(item) === 'remote' && item.status === 'ready').map(item => ({ ...item, kind: 'video', id: item.videoId }));
  remoteItems = photos.concat(videos);
  status.textContent = '';
  renderRemoteResults();
}

function remoteQuality(item) {
  const location = String(item.location || '');
  if (/data saver/i.test(location)) return 'Data saver';
  if (/normal/i.test(location)) return 'Normal';
  const width = Number(item.width || 0);
  const height = Number(item.height || 0);
  if (width && height) return Math.max(width, height) <= 700 ? `Data saver · ${width}×${height}` : `Normal · ${width}×${height}`;
  return 'Not recorded';
}

function renderRemoteResults() {
  const grid = document.getElementById('remote-grid');
  const visible = remoteItems.filter(item => item.kind === remoteKind);
  const selectBtn = document.getElementById('remote-select-btn');
  const deleteBtn = document.getElementById('remote-delete-btn');
  selectBtn.textContent = remoteSelectMode ? 'Done' : 'Select';
  deleteBtn.classList.toggle('hidden', remoteSelected.size === 0);
  grid.classList.toggle('list-view', remoteViewMode === 'list');
  grid.innerHTML = '';
  if (!visible.length) {
    grid.innerHTML = `<p style="color:#94a3b8;">No remote ${remoteKind === 'photo' ? 'photos' : 'videos'} yet.</p>`;
    return;
  }
  visible.forEach(item => {
    const card = document.createElement('article');
    card.className = 'video-card remote-card';
    card.style.outline = remoteSelected.has(item.id) ? '2px solid #60a5fa' : 'none';
    const frame = document.createElement('div');
    frame.className = 'video-preview';
    const copy = document.createElement('div');
    copy.className = 'video-copy';
    const name = document.createElement('span');
    name.className = 'video-name';
    name.textContent = item.fileName || (item.kind === 'photo' ? 'Photo' : 'Video');
    const when = item.capturedAt ? new Date(Number(item.capturedAt)).toLocaleString() : 'Time unavailable';
    const size = Number(item.byteSize || 0) > 0 ? formatSize(Number(item.byteSize)) : 'Size unavailable';
    copy.append(name);
    ['Tag: Remote', `Taken: ${when}`, `Size: ${size}`, `Quality: ${remoteQuality(item)}`].forEach(text => {
      const line = document.createElement('span');
      line.className = 'remote-detail';
      line.textContent = text;
      copy.append(line);
    });
    card.append(frame, copy);
    if (item.kind === 'photo') {
      const img = document.createElement('img');
      img.alt = name.textContent;
      frame.appendChild(img);
      auth.currentUser.getIdToken().then(token => fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(item.id)}/content?variant=thumbnail`, {
        headers: { Authorization: `Bearer ${token}` }
      })).then(response => response.ok ? response.blob() : null).then(blob => {
        if (blob) img.src = URL.createObjectURL(blob);
      }).catch(() => {});
    } else {
      frame.innerHTML = '<span class="remote-play">▶</span>';
      enqueueRemoteFrame(frame, item);
    }
    card.addEventListener('click', () => {
      if (remoteSelectMode) {
        if (remoteSelected.has(item.id)) remoteSelected.delete(item.id);
        else remoteSelected.add(item.id);
        renderRemoteResults();
        return;
      }
      if (item.kind === 'photo') {
        const photos = visible.filter(row => row.kind === 'photo').map(row => ({ ...row, photoId: row.id }));
        const index = Math.max(0, photos.findIndex(row => row.photoId === item.id));
        auth.currentUser.getIdToken()
          .then(token => openCloudPhotoViewer(index, photos, token))
          .catch(error => showStatus(error.message || 'Could not open photo'));
        return;
      }
      if (item.kind === 'video') openUploadedVideo({ ...item, videoId: item.id }).catch(error => showStatus(error.message));
    });
    grid.appendChild(card);
  });
}

const remoteFrameQueue = [];
let remoteFrameBusy = false;

function enqueueRemoteFrame(frame, item) {
  remoteFrameQueue.push({ frame, item });
  drainRemoteFrames();
}

async function drainRemoteFrames() {
  if (remoteFrameBusy) return;
  remoteFrameBusy = true;
  while (remoteFrameQueue.length) {
    const job = remoteFrameQueue.shift();
    if (!job.frame.isConnected) continue;
    await loadRemoteVideoFrame(job.frame, job.item);
  }
  remoteFrameBusy = false;
}

async function loadRemoteVideoFrame(frame, item) {
  try {
    const token = await auth.currentUser.getIdToken();
    if (item.previewFileId) {
      const preview = await fetch(`${PARTY_PARK_API}/v1/videos/${encodeURIComponent(item.id)}/content?which=preview`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (preview.ok && frame.isConnected) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = URL.createObjectURL(await preview.blob());
        frame.replaceChildren(img);
        return;
      }
    }
    const url = await preparePlayUrl({ videoId: item.id });
    if (!frame.isConnected) return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    await new Promise((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error('no frame'));
      video.src = url;
    });
    if (video.duration > 0.2) {
      video.currentTime = Math.min(0.2, video.duration / 2);
      await new Promise(resolve => {
        video.onseeked = () => resolve();
        setTimeout(resolve, 1200);
      });
    }
    if (!frame.isConnected || !video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const img = document.createElement('img');
    img.alt = '';
    img.src = canvas.toDataURL('image/jpeg', 0.72);
    frame.replaceChildren(img);
    video.removeAttribute('src');
    video.load();
  } catch (error) {
    if (frame.isConnected && !frame.querySelector('img')) frame.innerHTML = '<span class="remote-play">▶</span>';
  }
}

async function deleteRemoteSelected() {
  const ids = [...remoteSelected];
  if (!ids.length || !auth.currentUser) return;
  if (!confirm(`Delete ${ids.length} selected item(s)?`)) return;
  const token = await auth.currentUser.getIdToken();
  const photos = remoteItems.filter(item => item.kind === 'photo' && ids.includes(item.id)).map(item => item.id);
  const videos = remoteItems.filter(item => item.kind === 'video' && ids.includes(item.id)).map(item => item.id);
  if (photos.length) {
    const response = await fetch(`${PARTY_PARK_API}/v1/photos/bulk-delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: currentDeviceId, photoIds: photos })
    });
    if (!response.ok && response.status !== 207) throw new Error('Could not delete the photos');
  }
  if (videos.length) {
    const response = await fetch(`${PARTY_PARK_API}/v1/videos/bulk-delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: currentDeviceId, videoIds: videos })
    });
    if (!response.ok && response.status !== 207) throw new Error('Could not delete the videos');
  }
  remoteSelected.clear();
  remoteSelectMode = false;
  await loadRemoteResults();
}

async function clearRemoteResults() {
  const label = remoteKind === 'photo' ? 'remote photos' : 'remote videos';
  if (!confirm(`Delete all ${label}?`)) return;
  const token = await auth.currentUser.getIdToken();
  const headers = { Authorization: `Bearer ${token}` };
  const path = remoteKind === 'photo' ? 'photos' : 'videos';
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/${path}`, { headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load them');
  const rows = remoteKind === 'photo' ? (data.photos || []) : (data.videos || []);
  const ids = rows.filter(item => mediaPlace(item) === 'remote').map(item => remoteKind === 'photo' ? item.photoId : item.videoId).filter(Boolean);
  if (!ids.length) {
    await loadRemoteResults();
    return;
  }
  const endpoint = remoteKind === 'photo' ? 'photos' : 'videos';
  const body = remoteKind === 'photo' ? { deviceId: currentDeviceId, photoIds: ids } : { deviceId: currentDeviceId, videoIds: ids };
  const deleted = await fetch(`${PARTY_PARK_API}/v1/${endpoint}/bulk-delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!deleted.ok && deleted.status !== 207) throw new Error('Could not clear them');
  remoteSelected.clear();
  await loadRemoteResults();
}

async function loadStoredFiles() {
  const status = document.getElementById('uploaded-files-status');
  const list = document.getElementById('uploaded-files-list');
  if (!currentDeviceId || !auth.currentUser) return;
  status.textContent = 'Loading…';
  list.innerHTML = '';
  const token = await auth.currentUser.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/files`, {
    headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load files');
  const files = (Array.isArray(data.files) ? data.files : []).filter(file => {
    const status = file.status || 'ready';
    if (uploadedFileState === 'waiting') return status === 'waiting' || status === 'missing';
    return status === uploadedFileState;
  });
  visibleUploadedFiles = files;
  const missingHere = files.filter(file => file.status === 'missing').length;
  status.textContent = files.length
    ? (uploadedFileState === 'waiting'
      ? (missingHere
        ? `${files.length} file(s) in Waiting. ${missingHere} missing on the phone.`
        : `${files.length} waiting file(s). These are over 20 MB. Tap Upload to approve one.`)
      : `${files.length} uploaded file(s).`)
    : (uploadedFileState === 'waiting' ? 'No waiting files.' : 'No uploaded files yet.');
  const stillThere = new Set(files.map(file => file.fileId));
  selectedUploadedFileIds.forEach(id => { if (!stillThere.has(id)) selectedUploadedFileIds.delete(id); });
  files.forEach(file => {
    const row = document.createElement('div');
    row.className = 'file-row uploaded-file-row' + (selectedUploadedFileIds.has(file.fileId) ? ' is-on' : '');
    const main = document.createElement('div');
    main.className = 'file-row-main';
    const strong = document.createElement('strong');
    const small = document.createElement('small');
    const name = file.fileName || 'File';
    strong.textContent = (uploadedSelectionMode && selectedUploadedFileIds.has(file.fileId) ? '✓ ' : '') + name;
    const when = new Date(Number(file.savedAt || file.uploadedAt || 0)).toLocaleString();
    small.textContent = `${file.status === 'missing' ? 'Missing on the phone · ' : ''}${formatFileSize(Number(file.byteSize || 0))} · ${when}${file.location ? ' · ' + file.location : ''}`;
    main.appendChild(strong);
    main.appendChild(small);
    row.appendChild(main);
    if ((file.status || 'ready') === 'ready') {
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'file-download-btn';
      download.textContent = 'Download';
      download.addEventListener('click', event => {
        event.stopPropagation();
        downloadStoredFile(file, download).catch(error => showStatus(error.message || 'Could not download file'));
      });
      row.appendChild(download);
    } else if ((file.status || '') === 'waiting') {
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'file-upload-btn';
      approve.textContent = 'Upload';
      approve.addEventListener('click', event => {
        event.stopPropagation();
        approveWaitingFile(file, approve).catch(error => showStatus(error.message || 'Could not approve the upload'));
      });
      row.appendChild(approve);
    } else if ((file.status || '') === 'missing') {
      const actions = document.createElement('div');
      actions.className = 'missing-actions';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'video-retry';
      retry.textContent = 'Retry';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'video-cancel';
      cancel.textContent = 'Cancel';
      retry.addEventListener('click', async (event) => {
        event.stopPropagation();
        retry.disabled = true;
        cancel.disabled = true;
        await database.ref(`commands/${currentDeviceId}`).push(`files:retry:${file.fileId}`);
        showStatus('Retry sent. The phone will try this file once.');
      });
      cancel.addEventListener('click', async (event) => {
        event.stopPropagation();
        retry.disabled = true;
        cancel.disabled = true;
        const fresh = await auth.currentUser.getIdToken();
        await fetch(`${PARTY_PARK_API}/v1/files/${encodeURIComponent(file.fileId)}/cancel`, {
          method: 'POST', headers: { Authorization: `Bearer ${fresh}` }
        });
        await database.ref(`commands/${currentDeviceId}`).push(`files:cancel:${file.fileId}`);
        showStatus('Cancelled. This file will not be retried.');
        loadStoredFiles();
      });
      actions.append(retry, cancel);
      row.appendChild(actions);
    }
    row.addEventListener('click', () => {
      if (!uploadedSelectionMode) return;
      if (selectedUploadedFileIds.has(file.fileId)) selectedUploadedFileIds.delete(file.fileId);
      else selectedUploadedFileIds.add(file.fileId);
      row.classList.toggle('is-on', selectedUploadedFileIds.has(file.fileId));
      strong.textContent = (uploadedSelectionMode && selectedUploadedFileIds.has(file.fileId) ? '✓ ' : '') + name;
      updateUploadedSelectionControls();
    });
    list.appendChild(row);
  });
  updateUploadedSelectionControls();
}

async function approveWaitingFile(file, button) {
  if (!currentDeviceId || !file?.fileId) return;
  button.disabled = true;
  button.textContent = 'Sending…';
  showStatus('Sending upload approval…');
  try {
    await database.ref(`commands/${currentDeviceId}`).push(`files:approve:${file.fileId}`);
    const online = deviceIsOnline(currentDeviceData || {});
    showStatus(online
      ? 'Approval sent. Waiting for the phone to receive it…'
      : 'Approval sent. The phone will upload it when it is online.');
    button.textContent = 'Sent';
    const sentAt = Date.now();
    const ref = database.ref(`users/${currentUid}/devices/${currentDeviceId}/fileList`);
    const listener = ref.on('value', snapshot => {
      const listing = snapshot.val() || {};
      if (Number(listing.at || 0) < sentAt - 1000 || !listing.note) return;
      showStatus(listing.note);
      ref.off('value', listener);
    });
    setTimeout(() => ref.off('value', listener), 20000);
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Upload';
    throw error;
  }
}

async function downloadStoredFile(file, button) {
  if (!auth.currentUser || !file?.fileId) return;
  button.disabled = true;
  const previous = button.textContent;
  button.textContent = '…';
  showStatus('Downloading…');
  const tab = window.open('', '_blank');
  try {
    const token = await auth.currentUser.getIdToken();
    const response = await fetch(`${PARTY_PARK_API}/v1/files/${encodeURIComponent(file.fileId)}/download`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.url) throw new Error(data.error || 'Could not download file');
    if (tab) tab.location.href = data.url;
    else window.location.assign(data.url);
    showStatus('Download started');
  } catch (error) {
    if (tab) tab.close();
    throw error;
  } finally {
    button.disabled = false;
    button.textContent = previous;
  }
}

document.getElementById('uploaded-files-back-btn').addEventListener('click', () => showScreen('details'));
document.getElementById('uploaded-files-refresh-btn').addEventListener('click', () => {
  loadStoredFiles().catch(error => showStatus(error.message || 'Could not load files'));
});
document.getElementById('uploaded-source-tabs').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  uploadedFileState = button.dataset.state || 'ready';
  document.querySelectorAll('#uploaded-source-tabs button').forEach(item => item.classList.toggle('is-on', item === button));
  uploadedSelectionMode = false;
  selectedUploadedFileIds.clear();
  updateUploadedSelectionControls();
  loadStoredFiles().catch(error => showStatus(error.message || 'Could not load files'));
});

function updateUploadedSelectionControls() {
  const selectBtn = document.getElementById('select-uploaded-files-btn');
  const deleteBtn = document.getElementById('delete-selected-uploaded-files-btn');
  const clearBtn = document.getElementById('clear-uploaded-files-btn');
  if (!selectBtn || !deleteBtn || !clearBtn) return;
  selectBtn.textContent = uploadedSelectionMode ? 'Done' : 'Select';
  deleteBtn.classList.toggle('hidden', selectedUploadedFileIds.size === 0);
  deleteBtn.disabled = selectedUploadedFileIds.size === 0;
  clearBtn.disabled = visibleUploadedFiles.length === 0;
}

async function deleteSelectedUploadedFiles() {
  if (!selectedUploadedFileIds.size || !currentDeviceId || !auth.currentUser) return;
  const ids = [...selectedUploadedFileIds];
  if (!confirm(`Permanently delete ${ids.length} selected file(s)?`)) return;
  const token = await auth.currentUser.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/files/bulk-delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: currentDeviceId, fileIds: ids })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not delete selected files');
  selectedUploadedFileIds.clear();
  showStatus(`Deleted ${(result.deleted || []).length} file(s).` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadStoredFiles();
}

async function clearUploadedFiles() {
  if (!currentDeviceId || !visibleUploadedFiles.length || !auth.currentUser) return;
  const label = uploadedFileState === 'waiting' ? 'waiting files' : 'uploaded files';
  if (!confirm(`Permanently delete all ${label} for this device? This cannot be undone.`)) return;
  const token = await auth.currentUser.getIdToken();
  const status = uploadedFileState === 'waiting' ? 'waiting' : 'ready';
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/files?status=${status}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) throw new Error(result.error || 'Could not clear files');
  selectedUploadedFileIds.clear();
  showStatus(`Cleared ${(result.deleted || []).length} file(s).` + (result.failed?.length ? ` ${result.failed.length} failed.` : ''));
  await loadStoredFiles();
}

document.getElementById('select-uploaded-files-btn').addEventListener('click', () => {
  uploadedSelectionMode = !uploadedSelectionMode;
  if (!uploadedSelectionMode) selectedUploadedFileIds.clear();
  updateUploadedSelectionControls();
  loadStoredFiles().catch(error => showStatus(error.message || 'Could not load files'));
});
document.getElementById('delete-selected-uploaded-files-btn').addEventListener('click', () => {
  deleteSelectedUploadedFiles().catch(error => showStatus(error.message));
});
document.getElementById('clear-uploaded-files-btn').addEventListener('click', () => {
  clearUploadedFiles().catch(error => showStatus(error.message));
});


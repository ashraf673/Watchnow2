// =====================================================
// Watchnow - Main Application Logic
// =====================================================

// DOM Elements
const loginScreen = document.getElementById('login-screen');
const devicesScreen = document.getElementById('devices-screen');
const deviceDetailsScreen = document.getElementById('device-details-screen');
const photosScreen = document.getElementById('photos-screen');
const settingsScreen = document.getElementById('settings-screen');
const viewerScreen = document.getElementById('viewer-screen');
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
let currentDeviceId = null;
let currentDeviceData = null;
let peerConnection = null;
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
  div.style.cssText = 'position:fixed;bottom:20px;left:20px;right:20px;background:#1e293b;color:white;padding:12px;border-radius:8px;z-index:9999;font-size:14px;text-align:center;';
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

auth.onAuthStateChanged(async (user) => {
  if (user) {
    currentUser = user;
    currentUid = user.uid;
    localStorage.setItem('watchnow_uid', currentUid);
    await ensureActivationCode(user.uid);
    showScreen('devices');
    loadDevices();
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
  loadDevices();
}

// =====================================================
// Logout
// =====================================================

logoutBtn.addEventListener('click', async () => {
  localStorage.removeItem('watchnow_uid');
  currentUid = null;
  currentUser = null;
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
  if (currentUid) {
    const snap = await database.ref(`users/${currentUid}/activationCode`).once('value');
    const code = snap.val() || 'Not found';
    activationCodeDisplay.textContent = code;
    if (code && code !== 'Not found') {
      generateQR(code);
    }
  }
});

settingsBackBtn.addEventListener('click', () => {
  showScreen('devices');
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
  settingsScreen.classList.add('hidden');
  viewerScreen.classList.add('hidden');

  if (name === 'login') loginScreen.classList.remove('hidden');
  if (name === 'devices') devicesScreen.classList.remove('hidden');
  if (name === 'details') deviceDetailsScreen.classList.remove('hidden');
  if (name === 'photos') photosScreen.classList.remove('hidden');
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

function loadDevices() {
  if (!currentUid) return;

  const devicesRef = database.ref(`users/${currentUid}/devices`);

  devicesRef.on('value', (snapshot) => {
    const devices = snapshot.val() || {};
    renderDevices(devices);
  });
}

function renderDevices(devices) {
  const deviceIds = Object.keys(devices);

  const cards = devicesList.querySelectorAll('.device-card');
  cards.forEach(card => card.remove());

  const oldDisabled = document.getElementById('disabled-section');
  if (oldDisabled) oldDisabled.remove();

  const activeDevices = [];
  const disabledDevices = [];

  deviceIds.forEach(id => {
    if (devices[id].disabled) {
      disabledDevices.push({ id, ...devices[id] });
    } else {
      activeDevices.push({ id, ...devices[id] });
    }
  });

  if (activeDevices.length === 0 && disabledDevices.length === 0) {
    emptyState.style.display = 'block';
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

  const statusText = isDisabled ? 'Disabled' : (device.online ? 'Online' : 'Offline');

  card.innerHTML = `
    <div class="device-info">
      <h3>${device.name || 'Unknown Device'}</h3>
      <p>${statusText}</p>
      <p style="font-size:13px; margin-top:4px;">${networkIcon} ${signal} &nbsp; 🔋 ${battery}</p>
    </div>
    <div class="device-actions">
      <button class="action-btn menu-btn" title="More">⋮</button>
    </div>
  `;

  card.addEventListener('click', (e) => {
    if (e.target.closest('.menu-btn')) return;
    openDeviceDetails(device);
  });

  const menuBtn = card.querySelector('.menu-btn');
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showDeviceMenu(device.id, device.name, isDisabled);
  });

  return card;
}

function openDeviceDetails(device) {
  currentDeviceId = device.id;
  currentDeviceData = device;
  detailsTitle.textContent = device.name || 'Device';

  const battery = device.battery != null ? device.battery + '%' : 'Unknown';
  const network = device.networkType === 'wifi' ? 'Wi-Fi' : (device.networkType === 'mobile' ? 'Mobile Data' : 'Unknown');
  const bars = getSignalBars(device.signalBars || 0);

  deviceStatusInfo.innerHTML = `
    <div><strong>Network:</strong> ${network} ${bars}</div>
    <div style="margin-top:8px;"><strong>Battery:</strong> ${battery}</div>
  `;

  showScreen('details');
}

document.getElementById('open-camera-btn').addEventListener('click', () => {
  if (currentDeviceId) openViewer(currentDeviceId, currentDeviceData?.name || 'Device');
});

document.getElementById('open-location-btn').addEventListener('click', () => {
  if (currentDeviceId) showLocation(currentDeviceId);
});

document.getElementById('open-photos-btn').addEventListener('click', () => {
  if (currentDeviceId) openPhotos();
});

document.getElementById('open-files-btn').addEventListener('click', () => {
  showStatus('File Manager coming soon');
});

function openPhotos() {
  showScreen('photos');
  cloudBackupGrid.innerHTML = '';
  cloudBackupStatus.textContent = 'Compressed photos stored in Google Drive appear here.';
  loadCloudBackups();
}


const PARTY_PARK_API = 'https://partypark-backend.a6h7a3.workers.dev';
let cloudPhotoObjectUrls = [];

function clearCloudPhotoUrls() {
  cloudPhotoObjectUrls.forEach(url => URL.revokeObjectURL(url));
  cloudPhotoObjectUrls = [];
}


async function renderPendingPhotoDecisionPanel(token) {
  const old = document.getElementById('pending-photo-decision-panel');
  if (old) old.remove();
  if (!currentDeviceId) return;

  const panel = document.createElement('section');
  panel.id = 'pending-photo-decision-panel';
  panel.style.cssText = 'margin:12px 0;padding:16px;border:1px solid #475569;border-radius:12px;background:#1e293b;color:#e2e8f0;';
  const heading = document.createElement('h3');
  heading.textContent = 'Compressed photo queue';
  heading.style.cssText = 'margin:0 0 6px;font-size:16px;';
  const summary = document.createElement('p');
  summary.textContent = 'Checking Partypark compressed-photo queue…';
  summary.style.cssText = 'font-size:13px;margin:0 0 12px;';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
  panel.append(heading, summary, actions);
  cloudBackupStatus.insertAdjacentElement('afterend', panel);

  let data;
  try {
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/pending-photos`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
    });
    data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Pending queue request failed (${response.status})`);
  } catch (error) {
    console.error('Could not load compressed-photo queue:', error);
    summary.textContent = 'Compressed queue status is unavailable. Owner controls are hidden until it can be checked.';
    return;
  }

  const photos = Array.isArray(data.photos) ? data.photos : [];
  const totalBytes = Number(data.totalBytes) || 0;
  const thresholdBytes = Number(data.thresholdBytes) || 52428800;
  const thresholdReached = totalBytes >= thresholdBytes;
  summary.textContent = photos.length
    ? `${formatSize(totalBytes)} in ${photos.length} compressed photo(s). ` +
      (thresholdReached
        ? '50 MB threshold reached — choose which pending photos Partypark should upload.'
        : 'Below 50 MB — Partypark uploads compressed photos automatically.')
    : 'No pending compressed photos. Existing cloud photos are not affected by queue decisions.';

  if (!thresholdReached) return;

  const sendDecision = async (action, photoIds) => {
    const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/pending-photo-decisions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, photoIds })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not save compressed-photo decision');
    showStatus('Decision saved. Partypark will apply it when it next connects.');
    await renderPendingPhotoDecisionPanel(token);
  };

  const makeButton = (label, color, callback) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.style.cssText = `padding:10px 12px;border:0;border-radius:8px;background:${color};color:white;font-weight:600;cursor:pointer;`;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await callback(); }
      catch (error) { showStatus(error.message); button.disabled = false; }
    });
    return button;
  };

  actions.append(
    makeButton('Upload Everything', '#b91c1c', () => sendDecision('upload_all')),
    makeButton('Cancel', '#7f1d1d', () => {
      if (confirm("Cancel pending uploads and delete Partypark's private queued compressed copies? Existing cloud photos will remain untouched.")) {
        return sendDecision('cancel_all');
      }
    }),
    makeButton('Custom Upload', '#991b1b', () => {
      const existing = panel.querySelector('.custom-compressed-selection');
      if (existing) existing.remove();
      const custom = document.createElement('div');
      custom.className = 'custom-compressed-selection';
      custom.style.cssText = 'margin-top:14px;max-height:300px;overflow:auto;';
      const chosen = new Set();
      const total = document.createElement('p');
      total.textContent = 'Selected: 0 B';
      const list = document.createElement('div');
      photos.forEach(photo => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 0;border-top:1px solid #475569;font-size:12px;';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = photo.photoId;
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) chosen.add(photo.photoId);
          else chosen.delete(photo.photoId);
          const bytes = photos.filter(item => chosen.has(item.photoId))
            .reduce((sum, item) => sum + Number(item.byteSize || 0), 0);
          total.textContent = `Selected: ${formatSize(bytes)} (${chosen.size} photos)`;
        });
        const name = document.createElement('span');
        name.textContent = photo.fileName || 'Photo';
        const size = document.createElement('small');
        size.textContent = formatSize(photo.byteSize || 0);
        size.style.marginLeft = 'auto';
        row.append(checkbox, name, size);
        list.append(row);
      });
      const submit = document.createElement('button');
      submit.type = 'button';
      submit.textContent = 'Upload selected';
      submit.style.cssText = 'margin-top:10px;padding:9px 12px;border:0;border-radius:8px;background:#dc2626;color:white;font-weight:600;';
      submit.addEventListener('click', async () => {
        if (!chosen.size) return showStatus('Select at least one compressed photo');
        submit.disabled = true;
        try { await sendDecision('upload_selected', [...chosen]); }
        catch (error) { showStatus(error.message); submit.disabled = false; }
      });
      custom.append(total, list, submit);
      panel.append(custom);
    })
  );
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

function toggleCloudPhotoSelection(photoId) {
  if (selectedCloudPhotoIds.has(photoId)) selectedCloudPhotoIds.delete(photoId);
  else selectedCloudPhotoIds.add(photoId);
  updateCloudSelectionControls();
}

async function deleteSelectedCloudPhotos() {
  if (!selectedCloudPhotoIds.size || !currentDeviceId) return;
  const ids = [...selectedCloudPhotoIds];
  if (!confirm(`Permanently delete ${ids.length} selected cloud photo backup(s) from Google Drive?`)) return;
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
  if (!confirm('Permanently delete ALL cloud photo backups for this device from Google Drive? This cannot be undone.')) return;
  const user = auth.currentUser;
  if (!user) return showStatus('Please sign in again to clear cloud photos.');
  const token = await user.getIdToken();
  const response = await fetch(`${PARTY_PARK_API}/v1/devices/${encodeURIComponent(currentDeviceId)}/photos`, {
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
    const photos = Array.isArray(data.photos) ? data.photos : [];
    await renderPendingPhotoDecisionPanel(token);
    if (!photos.length) {
      cloudBackupStatus.textContent = 'No Google Drive backups found for this device yet.';
      updateCloudSelectionControls();
      return;
    }
    cloudBackupStatus.textContent = `${photos.length} compressed cloud photo(s). Tap a photo to view it or use Download to save it.`;

    const cards = photos.map(photo => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'media-item';
      card.style.cssText = 'position:relative;aspect-ratio:1;background:#1e293b;border:0;border-radius:8px;overflow:hidden;color:#e2e8f0;padding:0;cursor:pointer;';
      const img = document.createElement('img');
      img.alt = photo.fileName || 'Cloud backup';
      img.loading = 'lazy';
      img.style.cssText = 'width:100%;height:100%;object-fit:cover;';
      const sizeBadge = document.createElement('span');
      sizeBadge.textContent = 'Compressed · ' + formatSize(Number(photo.byteSize || 0));
      sizeBadge.style.cssText = 'position:absolute;top:6px;left:6px;z-index:2;padding:3px 6px;border-radius:5px;background:rgba(15,23,42,.88);color:#fff;font-size:10px;pointer-events:none;';
      const label = document.createElement('span');
      label.textContent = 'Loading thumbnail…';
      label.style.cssText = 'position:absolute;left:4px;right:4px;top:40%;font-size:11px;overflow-wrap:anywhere;';
      const selectionMark = document.createElement('span');
      selectionMark.textContent = '';
      selectionMark.style.cssText = 'display:none;position:absolute;top:6px;right:6px;z-index:3;width:24px;height:24px;border-radius:50%;background:#2563eb;color:white;place-items:center;font-weight:700;pointer-events:none;';
      const date = document.createElement('small');
      date.textContent = photo.capturedAt ? new Date(photo.capturedAt).toLocaleString() : '';
      date.style.cssText = 'position:absolute;bottom:5px;left:5px;right:5px;font-size:9px;color:#fff;text-shadow:0 1px 3px #000;pointer-events:none;';
      const downloadButton = document.createElement('span');
      downloadButton.textContent = '↓';
      downloadButton.title = 'Download compressed photo';
      downloadButton.style.cssText = 'position:absolute;right:6px;bottom:6px;z-index:4;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;background:rgba(15,23,42,.9);color:#fff;font-size:18px;font-weight:700;cursor:pointer;';
      downloadButton.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (cloudPhotosSelectionMode || card.dataset.downloadLoading === '1') return;
        card.dataset.downloadLoading = '1';
        try {
          const response = await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/content?variant=compressed`, {
            headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
          });
          if (!response.ok) throw new Error(`Download failed (${response.status})`);
          const blob = await response.blob();
          if (!blob.size) throw new Error('The server returned an empty photo');
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = photo.fileName || 'partypark-photo.jpg';
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1500);
          showStatus('Compressed photo downloaded');
        } catch (error) {
          showStatus(error.message || 'Could not download compressed photo');
        } finally {
          delete card.dataset.downloadLoading;
        }
      });
      card.append(img, sizeBadge, label, selectionMark, date, downloadButton);
      card.addEventListener('click', async () => {
        if (cloudPhotosSelectionMode) {
          toggleCloudPhotoSelection(photo.photoId);
          return;
        }
        if (card.dataset.fullLoading === '1') return;
        card.dataset.fullLoading = '1';
        try {
          const fullResponse = await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/content?variant=compressed`, {
            headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
          });
          if (!fullResponse.ok) throw new Error(`Photo request failed (${fullResponse.status})`);
          const blob = await fullResponse.blob();
          if (!blob.size) throw new Error('The server returned an empty image');
          const url = URL.createObjectURL(blob);
          cloudPhotoObjectUrls.push(url);
          img.src = url;
          label.remove();
          sizeBadge.textContent = 'Compressed · ' + formatSize(Number(photo.byteSize || 0));
          card.title = photo.fileName || 'Cloud backup';
        } catch (error) {
          showStatus(error.message || 'Could not load photo');
        } finally {
          delete card.dataset.fullLoading;
        }
      });
      cloudBackupGrid.appendChild(card);
      cloudPhotoCards.push({ photo, card, selectionMark });
      return { photo, img, label };
    });
    updateCloudSelectionControls();

    let nextIndex = 0;
    const loadWorker = async () => {
      while (nextIndex < cards.length) {
        const index = nextIndex++;
        const { photo, img, label } = cards[index];
        try {
          const thumbResponse = await fetch(`${PARTY_PARK_API}/v1/photos/${encodeURIComponent(photo.photoId)}/content?variant=thumbnail`, {
            headers: { Authorization: `Bearer ${token}` }, cache: 'no-store'
          });
          if (!thumbResponse.ok) throw new Error(`HTTP ${thumbResponse.status}`);
          const blob = await thumbResponse.blob();
          if (!blob.size) throw new Error('Empty thumbnail');
          const url = URL.createObjectURL(blob);
          cloudPhotoObjectUrls.push(url);
          img.src = url;
          label.remove();
        } catch (error) {
          label.textContent = 'Compressed photo unavailable';
          console.warn('Thumbnail load failed for', photo.photoId, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, cards.length) }, loadWorker));
  } catch (error) {
    console.error('Cloud backup load failed:', error);
    cloudBackupStatus.textContent = error.message || 'Could not load Cloud Backups.';
  } finally {
    loadCloudBackupsBtn.disabled = false;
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
  database.ref(`users/${currentUid}/devices/${deviceId}/location`).once('value').then(snap => {
    const loc = snap.val();
    if (loc && loc.lat && loc.lng) {
      const url = `https://www.google.com/maps?q=${loc.lat},${loc.lng}`;
      window.open(url, '_blank');
    } else {
      showStatus('No location available yet');
    }
  }).catch(() => showStatus('Failed to load location'));
}

function showDeviceMenu(deviceId, deviceName, isDisabled) {
  const existing = document.getElementById('device-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'device-menu';
  menu.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#1e293b;border-radius:12px;padding:8px 0;z-index:10000;min-width:200px;box-shadow:0 4px 20px rgba(0,0,0,0.4);';

  const options = isDisabled
    ? [{ label: 'Enable Device', action: 'enable' }, { label: 'Delete Device', action: 'delete' }]
    : [{ label: 'Disable Device', action: 'disable' }, { label: 'Delete Device', action: 'delete' }];

  options.forEach(opt => {
    const item = document.createElement('div');
    item.textContent = opt.label;
    item.style.cssText = 'padding:14px 20px;cursor:pointer;font-size:15px;';
    item.onclick = () => {
      menu.remove();
      if (opt.action === 'delete') deleteDevice(deviceId, deviceName);
      if (opt.action === 'disable') setDeviceDisabled(deviceId, true);
      if (opt.action === 'enable') setDeviceDisabled(deviceId, false);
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
  if (!confirm(`Permanently delete "${deviceName}"?\n\nThis device will never reconnect to your account.`)) return;

  database.ref(`users/${currentUid}/devices/${deviceId}`).remove()
    .then(() => showStatus('Device deleted'))
    .catch(err => showStatus('Error: ' + err.message));
}

function setDeviceDisabled(deviceId, disabled) {
  database.ref(`users/${currentUid}/devices/${deviceId}/disabled`).set(disabled)
    .then(() => showStatus(disabled ? 'Device disabled' : 'Device enabled'))
    .catch(err => showStatus('Error: ' + err.message));
}

// =====================================================
// Live Viewer (WebRTC)
// =====================================================

async function openViewer(deviceId, deviceName) {
  await stopViewer();

  currentDeviceId = deviceId;
  viewerTitle.textContent = deviceName;
  showScreen('viewer');
  noStream.style.display = 'flex';
  noStream.innerHTML = '<p>Connecting to device...</p>';
  inboundStream = new MediaStream();
  pendingSenderCandidates = [];
  cameraEnabled = true;

  await database.ref(`signaling/${deviceId}`).remove();
  await database.ref(`commands/${deviceId}`).push('start_stream');
  await new Promise(r => setTimeout(r, 600));

  await startWebRTC(deviceId);
}

async function startWebRTC(deviceId) {
  const configuration = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ]
  };

  peerConnection = new RTCPeerConnection(configuration);

  peerConnection.ontrack = (event) => {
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

    event.track.onunmute = () => {
      noStream.style.display = 'none';
      remoteVideo.play().catch(err => console.warn('Playback blocked:', err));
    };
  };

  peerConnection.onconnectionstatechange = () => {
    console.log('Connection state:', peerConnection.connectionState);
    if (peerConnection.connectionState === 'connected') {
      showStatus('Live');
    } else if (peerConnection.connectionState === 'failed') {
      showStatus('Connection failed');
    }
  };

  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      database.ref(`signaling/${deviceId}/viewerCandidates`).push({
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
        sdp: event.candidate.candidate
      });
    }
  };

  signalingRef = database.ref(`signaling/${deviceId}`);

  offerListener = signalingRef.child('offer').on('value', async (snap) => {
    const offer = snap.val();
    if (!offer || !peerConnection) return;
    if (peerConnection.signalingState !== 'stable' && peerConnection.signalingState !== 'have-local-offer') return;

    try {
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
    } catch (err) {
      console.error('WebRTC error', err);
      showStatus('Connection error');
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
}

async function stopViewer() {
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
  inboundStream = null;
  pendingSenderCandidates = [];
  noStream.style.display = 'flex';
  noStream.innerHTML = '<p>Disconnected</p>';
}

document.getElementById('switch-camera-btn').addEventListener('click', () => sendCommand('switch_camera'));
document.getElementById('flashlight-btn').addEventListener('click', () => sendCommand('flashlight'));
document.getElementById('location-btn').addEventListener('click', () => {
  if (currentDeviceId) showLocation(currentDeviceId);
});
document.getElementById('camera-off-btn').addEventListener('click', () => {
  cameraEnabled = !cameraEnabled;
  sendCommand(cameraEnabled ? 'camera_on' : 'camera_off');
});
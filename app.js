(() => {
  'use strict';

  // ==============================================================
  // 1. KONFIGURASI WEB APP GOOGLE APPS SCRIPT & KEAMANAN AUTH
  // ==============================================================
  const GAS_URL = "https://script.google.com/macros/s/AKfycbycOnRCQqVl65n79biPf16Q5UyLYrsL3NA8q0HJ1id08539OoLeZnmuwW8EGrXqgjQz/exec";
  const AUTH_SALT = "Hidroponik Monitoring";
  const ADMIN_PASSWORD_HASH = "61bd74ec390c6f7d85320d99986d064b76148f564fb66bef9b1e106506a9d7e5";
  const MAX_LOGIN_ATTEMPTS = 5;
  const LOCKOUT_MS = 30000;
  const CONTROL_COOLDOWN_MS = 12000; // Cegah polling menimpa state tombol selama 12 detik setelah perintah dikirim

  let sessionAuthKey = sessionStorage.getItem('hydroAdminKey') || "";
  let failedAttempts = 0;
  let lockoutUntil = 0;

  // Penanda cooldown per kontrol agar polling tidak membalikkan sakelar sebelum server/ESP32 selesai update
  const controlCooldowns = {
    mode: 0,
    a: 0,
    b: 0,
    ph: 0,
    circ: 0
  };

  let activeExportData = [];
  const todayString = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  const currentMonthString = todayString.substring(0, 7);
  let currentExportDate = todayString;

  let lastSuhu = null;
  let lastPh = null;
  let lastEc = null;
  let prevSuhu = null;
  let prevPh = null;
  let prevEc = null;
  let lastStatusDiag = "NORMAL";

  function isPumpActive(val) {
    return val === true || val === "true" || val === "ON" || val === 1 || val === "1";
  }

  async function sha256Hex(message) {
    if (window.crypto && window.crypto.subtle) {
      const data = new TextEncoder().encode(message);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hashBuffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    }
    return sha256Fallback(message);
  }

  function sha256Fallback(ascii) {
    const rightRotate = (value, amount) => (value >>> amount) | (value << (32 - amount));
    const maxWord = Math.pow(2, 32);
    let result = '';
    const words = [];
    const asciiBitLength = ascii.length * 8;
    const hash = [];
    const k = [];
    let primeCounter = 0;
    const isComposite = {};

    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
      }
    }

    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (let i = 0; i < ascii.length; i++) {
      const j = ascii.charCodeAt(i);
      words[i >> 2] |= j << (((3 - i) % 4) * 8);
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;

    for (let j = 0; j < words.length;) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash.slice(0);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15], w2 = w[i - 2];
        const a = hash[0], e = hash[4];
        const temp1 = hash[7]
          + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
          + ((e & hash[5]) ^ (~e & hash[6]))
          + k[i]
          + (w[i] = (i < 16) ? w[i] : (
            w[i - 16]
            + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
            + w[i - 7]
            + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0);
        const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
          + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash[7] = hash[6]; hash[6] = hash[5]; hash[5] = hash[4];
        hash[4] = (hash[3] + temp1) | 0;
        hash[3] = hash[2]; hash[2] = hash[1]; hash[1] = hash[0];
        hash[0] = (temp1 + temp2) | 0;
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (let i = 0; i < 8; i++) {
      for (let j = 3; j + 1; j--) {
        const b = (hash[i] >> (j * 8)) & 255;
        result += ((b < 16) ? '0' : '') + b.toString(16);
      }
    }
    return result;
  }

  // ==============================================================
  // 2. NOTIFIKASI TOAST & DIALOG KONFIRMASI NON-BLOCKING
  // ==============================================================
  const toastRegion = document.getElementById('toast-region');
  const modalConfirm = document.getElementById('modal-confirm');
  const confirmTitle = document.getElementById('modal-confirm-title');
  const confirmDesc = document.getElementById('modal-confirm-desc');

  function showToast(message, type = 'success', duration = 3500) {
    if (!toastRegion) return;
    const item = document.createElement('div');
    item.className = `toast-item ${type === 'warn' ? 'warn' : type === 'danger' ? 'danger' : ''}`;

    const textSpan = document.createElement('span');
    textSpan.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Tutup notifikasi');
    closeBtn.textContent = 'x';

    item.append(textSpan, closeBtn);
    toastRegion.appendChild(item);

    requestAnimationFrame(() => item.classList.add('visible'));

    let timerId = null;
    const dismiss = () => {
      clearTimeout(timerId);
      item.classList.remove('visible');
      setTimeout(() => item.remove(), 200);
    };

    closeBtn.addEventListener('click', dismiss);
    if (duration > 0) {
      timerId = setTimeout(dismiss, duration);
      item.addEventListener('mouseenter', () => clearTimeout(timerId));
      item.addEventListener('mouseleave', () => {
        timerId = setTimeout(dismiss, 1800);
      });
    }
  }

  function showConfirmDialog(title, description) {
    if (!modalConfirm || typeof modalConfirm.showModal !== 'function') {
      return Promise.resolve(window.confirm(description));
    }
    if (confirmTitle) confirmTitle.textContent = title;
    if (confirmDesc) confirmDesc.textContent = description;

    return new Promise((resolve) => {
      const onClose = () => {
        const confirmed = modalConfirm.returnValue === 'confirm';
        modalConfirm.returnValue = '';
        modalConfirm.removeEventListener('close', onClose);
        resolve(confirmed);
      };
      modalConfirm.addEventListener('close', onClose);
      modalConfirm.showModal();
    });
  }

  // ==============================================================
  // 3. JAM REAL-TIME & PENGATUR TEMA (PERSISTEN)
  // ==============================================================
  const htmlEl = document.documentElement;
  const btnTheme = document.getElementById('btn-theme');
  const ICON_MOON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const ICON_SUN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';

  function applyTheme(theme) {
    htmlEl.setAttribute('data-theme', theme);
    if (btnTheme) btnTheme.innerHTML = theme === 'dark' ? ICON_MOON : ICON_SUN;
    localStorage.setItem('hydroTheme', theme);
  }

  const savedTheme = localStorage.getItem('hydroTheme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    applyTheme(savedTheme);
  }

  if (btnTheme) {
    btnTheme.addEventListener('click', () => {
      const isDark = htmlEl.getAttribute('data-theme') === 'dark';
      applyTheme(isDark ? 'light' : 'dark');
    });
  }

  const dateFormatter = new Intl.DateTimeFormat('id-ID', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta'
  });
  const timeFormatter = new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Jakarta'
  });
  let lastRenderedDate = '';

  function updateClock() {
    const elDate = document.getElementById('rt-date');
    const elTime = document.getElementById('rt-time');
    if (!elDate || !elTime) return;

    const now = new Date();
    const formattedDate = dateFormatter.format(now).toUpperCase();
    if (formattedDate !== lastRenderedDate) {
      elDate.textContent = formattedDate;
      lastRenderedDate = formattedDate;
    }
    elTime.textContent = timeFormatter.format(now);
  }
  setInterval(updateClock, 1000);
  updateClock();

  // ==============================================================
  // 4. SISTEM AUTH ADMIN & KONTROL MANUAL
  // ==============================================================
  let isAdmin = false;
  const btnAuth = document.getElementById('btn-auth');
  const modalLogin = document.getElementById('modal-login');
  const btnLoginCancel = document.getElementById('btn-login-cancel');
  const btnLoginSubmit = document.getElementById('btn-login-submit');
  const btnTogglePass = document.getElementById('btn-toggle-pass');
  const loginError = document.getElementById('login-error');
  const inputPass = document.getElementById('login-pass');
  const adminElements = document.querySelectorAll('.admin-only');

  const toggleMode = document.getElementById('toggle-mode');
  const toggleA = document.getElementById('toggle-a');
  const toggleB = document.getElementById('toggle-b');
  const togglePh = document.getElementById('toggle-ph');
  const toggleCirc = document.getElementById('toggle-circ');

  function updateDosingInputsState() {
    const isAuto = toggleMode ? toggleMode.checked : true;
    const canControlDosing = isAdmin && !isAuto;
    if (toggleA) toggleA.disabled = !canControlDosing;
    if (toggleB) toggleB.disabled = !canControlDosing;
    if (togglePh) togglePh.disabled = !canControlDosing;
    if (toggleCirc) toggleCirc.disabled = !isAdmin;
  }

  function setAdminMode(status) {
    isAdmin = status;
    adminElements.forEach(el => el.classList.toggle('locked', !status));

    if (toggleMode) toggleMode.disabled = !status;
    updateDosingInputsState();

    if (btnAuth) {
      if (status) {
        btnAuth.textContent = 'Logout Admin';
        btnAuth.classList.add('logged-in');
        sessionStorage.setItem('hydroAdminLoggedIn', 'true');
      } else {
        btnAuth.textContent = 'Login Admin';
        btnAuth.classList.remove('logged-in');
        sessionStorage.removeItem('hydroAdminLoggedIn');
        sessionStorage.removeItem('hydroAdminKey');
        sessionAuthKey = '';
      }
    }
  }

  function openLoginModal() {
    if (!modalLogin) return;
    if (loginError) loginError.style.display = 'none';
    if (inputPass) {
      inputPass.value = '';
      inputPass.type = 'password';
    }
    if (btnTogglePass) btnTogglePass.textContent = 'Lihat';
    if (typeof modalLogin.showModal === 'function') {
      modalLogin.showModal();
    } else {
      modalLogin.setAttribute('open', '');
    }
    if (inputPass) inputPass.focus();
  }

  function closeLoginModal() {
    if (!modalLogin) return;
    if (typeof modalLogin.close === 'function' && modalLogin.open) {
      modalLogin.close();
    } else {
      modalLogin.removeAttribute('open');
    }
  }

  if (sessionStorage.getItem('hydroAdminLoggedIn') === 'true' && sessionAuthKey) {
    setAdminMode(true);
  } else {
    setAdminMode(false);
  }

  if (btnAuth) {
    btnAuth.addEventListener('click', async () => {
      if (isAdmin) {
        const ok = await showConfirmDialog('Logout Admin', 'Keluar dari mode Admin? Kontrol pompa dan target akan dikunci kembali.');
        if (ok) {
          setAdminMode(false);
          showToast('Berhasil logout dari mode Admin.', 'warn');
        }
      } else {
        openLoginModal();
      }
    });
  }

  document.querySelectorAll('.admin-only').forEach(ctrl => {
    ctrl.addEventListener('click', (e) => {
      if (!isAdmin) {
        e.stopPropagation();
        openLoginModal();
      }
    });
  });

  ['card-a', 'card-b', 'card-ph'].forEach(id => {
    const card = document.getElementById(id);
    if (!card) return;
    card.addEventListener('click', (e) => {
      if (isAdmin && toggleMode && toggleMode.checked && e.target.closest('.switch')) {
        showToast('Matikan Otomasi Dosing terlebih dahulu untuk kontrol pompa manual.', 'warn');
      }
    });
  });

  if (btnTogglePass && inputPass) {
    btnTogglePass.addEventListener('click', () => {
      const isHidden = inputPass.type === 'password';
      inputPass.type = isHidden ? 'text' : 'password';
      btnTogglePass.textContent = isHidden ? 'Tutup' : 'Lihat';
      inputPass.focus();
    });
  }

  if (btnLoginCancel) {
    btnLoginCancel.addEventListener('click', closeLoginModal);
  }

  if (btnLoginSubmit) {
    btnLoginSubmit.addEventListener('click', async () => {
      const now = Date.now();
      if (now < lockoutUntil) {
        const sisa = Math.ceil((lockoutUntil - now) / 1000);
        if (loginError) {
          loginError.textContent = `Terlalu banyak percobaan. Coba lagi dalam ${sisa} detik.`;
          loginError.style.display = 'block';
        }
        return;
      }

      const rawPass = inputPass ? inputPass.value : '';
      if (!rawPass) {
        if (loginError) {
          loginError.textContent = 'Masukkan kata sandi terlebih dahulu.';
          loginError.style.display = 'block';
        }
        return;
      }

      const digest = await sha256Hex(AUTH_SALT + rawPass);
      if (digest === ADMIN_PASSWORD_HASH) {
        failedAttempts = 0;
        lockoutUntil = 0;
        sessionAuthKey = rawPass;
        sessionStorage.setItem('hydroAdminKey', rawPass);
        setAdminMode(true);
        closeLoginModal();
        showToast('Login Admin berhasil.');
      } else {
        failedAttempts += 1;
        if (failedAttempts >= MAX_LOGIN_ATTEMPTS) {
          lockoutUntil = Date.now() + LOCKOUT_MS;
          failedAttempts = 0;
        }
        if (loginError) {
          const sisaLock = lockoutUntil > Date.now() ? ` Tunggu ${LOCKOUT_MS / 1000} detik.` : '';
          loginError.textContent = `Kata sandi salah.${sisaLock}`;
          loginError.style.display = 'block';
        }
        if (inputPass) {
          inputPass.select();
          inputPass.focus();
        }
      }
    });
  }

  if (inputPass && btnLoginSubmit) {
    inputPass.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        btnLoginSubmit.click();
      }
    });
  }

  // Kirim perintah kontrol dengan cooldown anti-revert & penanganan error jaringan
  async function kirimKontrolKeServer(payload, controlKey = null, cardEl = null) {
    if (!GAS_URL || !GAS_URL.startsWith("https://")) return false;
    if (!sessionAuthKey) {
      showToast('Sesi admin habis, silakan login ulang.', 'danger');
      setAdminMode(false);
      openLoginModal();
      return false;
    }

    if (controlKey && controlKey in controlCooldowns) {
      controlCooldowns[controlKey] = Date.now() + CONTROL_COOLDOWN_MS;
    }
    if (cardEl) cardEl.classList.add('pending-sync');

    clearTimeout(pollTimerId);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      await fetch(GAS_URL, {
        method: "POST",
        mode: "no-cors",
        body: JSON.stringify({ ...payload, auth_key: sessionAuthKey }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      return true;
    } catch (err) {
      clearTimeout(timeoutId);
      console.error("Gagal mengirim kontrol ke server:", err);
      showToast('Gagal mengirim perintah ke server. Periksa koneksi.', 'danger');
      return false;
    } finally {
      if (cardEl) cardEl.classList.remove('pending-sync');
      scheduleNextPoll();
    }
  }

  if (toggleMode) {
    toggleMode.addEventListener('change', async (e) => {
      if (!isAdmin) return;
      const isAuto = e.target.checked;
      const txtMode = document.getElementById('txt-mode');
      if (txtMode) txtMode.textContent = isAuto ? "Otomasi Dosing" : "Mode Manual";
      updateDosingInputsState();

      const ok = await kirimKontrolKeServer({ action: "set_mode", otomatis: isAuto }, 'mode');
      if (ok) {
        showToast(isAuto ? 'Mode Otomasi Dosing diaktifkan.' : 'Mode Manual diaktifkan.');
      } else {
        e.target.checked = !isAuto;
        if (txtMode) txtMode.textContent = !isAuto ? "Otomasi Dosing" : "Mode Manual";
        updateDosingInputsState();
      }
    });
  }

  function bindPumpToggle(toggleEl, prefix, targetName, isCirculation = false) {
    if (!toggleEl) return;
    toggleEl.addEventListener('change', async (e) => {
      if (!isAdmin) return;
      if (!isCirculation && toggleMode && toggleMode.checked) return;

      const nextState = e.target.checked;
      const cardEl = document.getElementById(`card-${prefix}`);

      if (isCirculation) updateCirculationUI(nextState);
      else updatePumpUI(prefix, nextState);

      const ok = await kirimKontrolKeServer(
        { action: "set_pump", target: targetName, state: nextState },
        prefix,
        cardEl
      );

      if (!ok) {
        if (isCirculation) updateCirculationUI(!nextState);
        else updatePumpUI(prefix, !nextState);
      } else {
        showToast(`${targetName.replace('_', ' ').toUpperCase()}: ${nextState ? 'Menyala' : 'Mati'}`);
      }
    });
  }

  bindPumpToggle(toggleA, 'a', 'pompa_a');
  bindPumpToggle(toggleB, 'b', 'pompa_b');
  bindPumpToggle(togglePh, 'ph', 'pompa_ph');
  bindPumpToggle(toggleCirc, 'circ', 'pompa_sirkulasi', true);

  // ==============================================================
  // 5. BATAS TARGET MIN-MAX NUTRISI
  // ==============================================================
  let minEc = parseFloat(localStorage.getItem('minEc')) || 1000;
  let maxEc = parseFloat(localStorage.getItem('maxEc')) || 1200;
  let minPh = parseFloat(localStorage.getItem('minPh')) || 5.8;
  let maxPh = parseFloat(localStorage.getItem('maxPh')) || 6.2;
  let minSuhu = parseFloat(localStorage.getItem('minSuhu')) || 22.0;
  let maxSuhu = parseFloat(localStorage.getItem('maxSuhu')) || 28.0;

  function renderRangeLabels() {
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };

    setVal('in-min-ec', minEc);
    setVal('in-max-ec', maxEc);
    setVal('in-min-ph', minPh);
    setVal('in-max-ph', maxPh);
    setVal('in-min-suhu', minSuhu);
    setVal('in-max-suhu', maxSuhu);

    setText('lbl-range-ec', `${minEc} - ${maxEc}`);
    setText('lbl-range-ph', `${minPh.toFixed(1)} - ${maxPh.toFixed(1)}`);
    setText('lbl-range-suhu', `${minSuhu.toFixed(1)} - ${maxSuhu.toFixed(1)}`);

    if (lastSuhu !== null && lastPh !== null && lastEc !== null) {
      updateSensorCards(lastSuhu, lastPh, lastEc, lastStatusDiag);
    }
  }
  renderRangeLabels();

  const setupSaveBtn = (btnId, minId, maxId, sMin, sMax, setMin, setMax, act) => {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      if (!isAdmin) return;
      const minV = parseFloat(document.getElementById(minId)?.value);
      const maxV = parseFloat(document.getElementById(maxId)?.value);
      if (!isNaN(minV) && !isNaN(maxV) && minV < maxV) {
        setMin(minV); setMax(maxV);
        localStorage.setItem(sMin, minV);
        localStorage.setItem(sMax, maxV);
        renderRangeLabels();
        const ok = await kirimKontrolKeServer({ action: "set_target", ...act(minV, maxV) });
        if (ok) showToast('Pengaturan target disimpan.');
      } else {
        showToast('Nilai Min harus lebih kecil dari Max.', 'warn');
      }
    });
  };

  setupSaveBtn('btn-save-ec', 'in-min-ec', 'in-max-ec', 'minEc', 'maxEc', v => minEc = v, v => maxEc = v, (min, max) => ({ min_ec: min, max_ec: max }));
  setupSaveBtn('btn-save-ph', 'in-min-ph', 'in-max-ph', 'minPh', 'maxPh', v => minPh = v, v => maxPh = v, (min, max) => ({ min_ph: min, max_ph: max }));
  setupSaveBtn('btn-save-suhu', 'in-min-suhu', 'in-max-suhu', 'minSuhu', 'maxSuhu', v => minSuhu = v, v => maxSuhu = v, (min, max) => ({ min_suhu: min, max_suhu: max }));

  // ==============================================================
  // 6. INISIALISASI CHART.JS & FILTER INTERAKTIF
  // ==============================================================
  let currentChartMode = 'today';
  let todayDataSeries = [];
  let allHourlyData = [];
  let historyHourlySeries = [];

  const chartCanvas = document.getElementById('sensorChart');
  let sensorChart = null;

  if (chartCanvas && typeof Chart !== 'undefined') {
    const ctx = chartCanvas.getContext('2d');
    sensorChart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          { label: 'pH Air', borderColor: '#3b82f6', backgroundColor: 'rgba(59,130,246,0.08)', fill: true, data: [], tension: 0.2, pointRadius: 1.5, pointHoverRadius: 4, spanGaps: true, yAxisID: 'y' },
          { label: 'Nutrisi (ppm)', borderColor: '#10b981', backgroundColor: 'rgba(16,185,129,0.08)', fill: true, data: [], tension: 0.2, pointRadius: 1.5, pointHoverRadius: 4, spanGaps: true, yAxisID: 'y1' },
          { label: 'Suhu (°C)', borderColor: '#f59e0b', backgroundColor: 'rgba(245,158,11,0.08)', data: [], tension: 0.2, pointRadius: 1.5, pointHoverRadius: 4, spanGaps: true, yAxisID: 'y' }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 0 },
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          zoom: {
            pan: { enabled: true, mode: 'x' },
            zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'x' }
          }
        },
        scales: {
          x: { ticks: { color: '#8b98a9', font: { size: 10 }, maxRotation: 0, maxTicksLimit: 10 }, grid: { color: 'rgba(148,163,184,0.08)' } },
          y: { type: 'linear', position: 'left', ticks: { color: '#8b98a9', font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.08)' } },
          y1: { type: 'linear', position: 'right', ticks: { color: '#10b981', font: { size: 10 } }, grid: { drawOnChartArea: false } }
        }
      }
    });
  }

  document.querySelectorAll('.ds-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      if (!sensorChart) return;
      const idx = Number(chip.dataset.ds);
      const isVisible = sensorChart.isDatasetVisible(idx);
      sensorChart.setDatasetVisibility(idx, !isVisible);
      chip.classList.toggle('active', !isVisible);
      sensorChart.update('none');
    });
  });

  function updateChartStats(phArr, ecArr, suhuArr) {
    const formatStat = (arr, decimals = 1) => {
      const valid = arr.filter(v => typeof v === 'number' && !isNaN(v));
      if (valid.length === 0) return '--';
      let min = valid[0], max = valid[0], sum = 0;
      for (let i = 0; i < valid.length; i++) {
        const v = valid[i];
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
      }
      const avg = sum / valid.length;
      return `${min.toFixed(decimals)} / ${avg.toFixed(decimals)} / ${max.toFixed(decimals)}`;
    };

    const elPh = document.getElementById('stat-ph');
    const elEc = document.getElementById('stat-ec');
    const elSuhu = document.getElementById('stat-suhu');
    if (elPh) elPh.textContent = formatStat(phArr, 2);
    if (elEc) elEc.textContent = formatStat(ecArr, 0);
    if (elSuhu) elSuhu.textContent = formatStat(suhuArr, 1);
  }

  const btnResetZoom = document.getElementById('btn-reset-zoom');
  if (btnResetZoom && sensorChart) {
    btnResetZoom.addEventListener('click', () => sensorChart.resetZoom());
  }

  // ==============================================================
  // 7. PEMUATAN DATA GRAFIK & CACHE INSTAN
  // ==============================================================
  const TODAY_CACHE_KEY = `hydroCacheToday_${todayString}`;
  const LATEST_CACHE_KEY = 'hydroCacheLatest';

  function saveTodayCache() {
    try {
      localStorage.setItem(TODAY_CACHE_KEY, JSON.stringify(todayDataSeries.slice(-600)));
    } catch (_) {}
  }

  function hydrateFromCache() {
    try {
      const cachedToday = localStorage.getItem(TODAY_CACHE_KEY);
      if (cachedToday) {
        const parsed = JSON.parse(cachedToday);
        if (Array.isArray(parsed) && parsed.length > 0) {
          todayDataSeries = parsed;
          activeExportData = parsed.slice();
          renderTodayChart();
        }
      }
      const cachedLatest = localStorage.getItem(LATEST_CACHE_KEY);
      if (cachedLatest) {
        const d = JSON.parse(cachedLatest);
        if (d && d.suhu !== undefined) {
          lastSuhu = d.suhu;
          lastPh = d.ph;
          lastEc = d.ppm;
          lastStatusDiag = d.err_sensor || "NORMAL";
          updateSensorCards(d.suhu, d.ph, d.ppm, d.err_sensor);
          updatePumpUI('a', isPumpActive(d.pompa_a));
          updatePumpUI('b', isPumpActive(d.pompa_b));
          updatePumpUI('ph', isPumpActive(d.pompa_ph));
          updateCirculationUI(isPumpActive(d.pompa_sirkulasi));
        }
      }
    } catch (_) {}
  }

  async function loadTodayData() {
    if (!GAS_URL) return;
    const counter = document.getElementById('log-counter');
    if (counter && todayDataSeries.length === 0) counter.textContent = "Memuat...";

    try {
      const res = await fetch(`${GAS_URL}?action=read_today`, { method: "GET", redirect: "follow" });
      const json = await res.json();
      if (json.status === "success" && Array.isArray(json.data)) {
        todayDataSeries = [];
        activeExportData = [];
        currentExportDate = todayString;

        json.data.forEach(item => {
          const d = new Date(item.waktu);
          const tglWaktu = `${d.toLocaleDateString('id-ID')} ${d.toLocaleTimeString('id-ID', { hour12: false, timeZone: 'Asia/Jakarta' })}`;
          const jam = d.toLocaleTimeString('id-ID', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

          const rowObj = { fullTime: tglWaktu, time: jam, ph: Number(item.ph), ec: Math.round(Number(item.ppm)), suhu: Number(item.suhu), status: item.err_sensor };
          todayDataSeries.push(rowObj);
          activeExportData.push(rowObj);
        });

        if (json.data.length > 0) {
          lastRecordedTimestamp = json.data[json.data.length - 1].waktu;
        }
        saveTodayCache();
        if (currentChartMode === 'today') renderTodayChart();
      }
    } catch (err) {
      console.warn("Gagal memuat data hari ini:", err);
    }
  }

  function renderTodayChart() {
    if (!sensorChart) return;
    const phArr = todayDataSeries.map(i => i.ph);
    const ecArr = todayDataSeries.map(i => i.ec);
    const suhuArr = todayDataSeries.map(i => i.suhu);

    sensorChart.data.labels = todayDataSeries.map(i => i.time);
    sensorChart.data.datasets[0].data = phArr;
    sensorChart.data.datasets[1].data = ecArr;
    sensorChart.data.datasets[2].data = suhuArr;
    sensorChart.update('none');
    updateChartStats(phArr, ecArr, suhuArr);

    const counter = document.getElementById('log-counter');
    if (counter) counter.textContent = `${todayDataSeries.length} sampel (${todayString})`;
  }

  async function loadDataByDate(dateStr) {
    if (!GAS_URL) return;
    const logCounter = document.getElementById('log-counter');
    if (logCounter) logCounter.textContent = `Memuat ${dateStr}...`;

    try {
      const res = await fetch(`${GAS_URL}?action=read_by_date&date=${dateStr}`, { method: "GET", redirect: "follow" });
      const json = await res.json();

      if (json.status === "success" && Array.isArray(json.data)) {
        currentExportDate = dateStr;
        activeExportData = [];

        if (json.data.length === 0) {
          if (logCounter) logCounter.textContent = `0 sampel (${dateStr})`;
          if (sensorChart) {
            sensorChart.data.labels = [];
            sensorChart.data.datasets.forEach(ds => ds.data = []);
            sensorChart.update('none');
          }
          updateChartStats([], [], []);
          return;
        }

        const labels = [], phPoints = [], ecPoints = [], suhuPoints = [];
        json.data.forEach(item => {
          const d = new Date(item.waktu);
          const tglWaktu = `${d.toLocaleDateString('id-ID')} ${d.toLocaleTimeString('id-ID', { hour12: false, timeZone: 'Asia/Jakarta' })}`;
          const jam = d.toLocaleTimeString('id-ID', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

          labels.push(jam);
          phPoints.push(Number(item.ph));
          ecPoints.push(Math.round(Number(item.ppm)));
          suhuPoints.push(Number(item.suhu));

          activeExportData.push({ fullTime: tglWaktu, time: jam, ph: Number(item.ph), ec: Math.round(Number(item.ppm)), suhu: Number(item.suhu), status: item.err_sensor });
        });

        if (sensorChart) {
          sensorChart.data.labels = labels;
          sensorChart.data.datasets[0].data = phPoints;
          sensorChart.data.datasets[1].data = ecPoints;
          sensorChart.data.datasets[2].data = suhuPoints;
          sensorChart.update('none');
        }
        updateChartStats(phPoints, ecPoints, suhuPoints);

        if (logCounter) logCounter.textContent = `${json.data.length} sampel (${dateStr})`;
      }
    } catch (err) {
      console.error(`Gagal mengambil data tanggal ${dateStr}:`, err);
      showToast(`Gagal memuat data tanggal ${dateStr}.`, 'danger');
    }
  }

  async function loadHourlyHistoryForMonth(monthStr) {
    if (!GAS_URL) return;
    const counter = document.getElementById('log-counter');
    if (counter) counter.textContent = `Memuat ${monthStr}...`;

    try {
      if (allHourlyData.length === 0) {
        const res = await fetch(`${GAS_URL}?action=read_hourly_history`, { method: "GET", redirect: "follow" });
        const json = await res.json();
        if (json.status === "success" && Array.isArray(json.data)) {
          allHourlyData = json.data;
        }
      }

      historyHourlySeries = allHourlyData.filter(item => item.bucket && item.bucket.startsWith(monthStr));
      currentExportDate = monthStr;
      renderHistoryChart(monthStr);
    } catch (err) {
      console.warn("Gagal memuat riwayat per jam:", err);
    }
  }

  function renderHistoryChart(monthStr = "") {
    if (!sensorChart) return;
    const phArr = historyHourlySeries.map(i => Number(i.avg_ph));
    const ecArr = historyHourlySeries.map(i => Math.round(Number(i.avg_ppm)));
    const suhuArr = historyHourlySeries.map(i => Number(i.avg_suhu));

    sensorChart.data.labels = historyHourlySeries.map(i => i.label);
    sensorChart.data.datasets[0].data = phArr;
    sensorChart.data.datasets[1].data = ecArr;
    sensorChart.data.datasets[2].data = suhuArr;
    sensorChart.update('none');
    updateChartStats(phArr, ecArr, suhuArr);

    const counter = document.getElementById('log-counter');
    if (counter) {
      counter.textContent = `${historyHourlySeries.length} jam (${monthStr})`;
    }
  }

  const btnModeToday = document.getElementById('btn-mode-today');
  const btnModeHistory = document.getElementById('btn-mode-history');
  const wrapperDateFilter = document.getElementById('wrapper-date-filter');
  const wrapperMonthFilter = document.getElementById('wrapper-month-filter');
  const inputDateFilter = document.getElementById('input-date-filter');
  const inputMonthFilter = document.getElementById('input-month-filter');
  const btnQuickToday = document.getElementById('btn-quick-today');
  const selectMonth = document.getElementById('select-month');
  const selectYear = document.getElementById('select-year');
  const btnQuickMonth = document.getElementById('btn-quick-month');

  function getSelectedMonthPeriod() {
    if (!selectYear || !selectMonth) return currentMonthString;
    const monthPeriod = `${selectYear.value}-${selectMonth.value}`;
    if (inputMonthFilter) inputMonthFilter.value = monthPeriod;
    return monthPeriod;
  }

  function setMonthPeriodUI(yearMonthStr) {
    if (!yearMonthStr) return;
    const [year, month] = yearMonthStr.split('-');
    if (selectYear) selectYear.value = year;
    if (selectMonth) selectMonth.value = month;
    if (inputMonthFilter) inputMonthFilter.value = yearMonthStr;
  }

  if (inputDateFilter) {
    inputDateFilter.max = todayString;
    inputDateFilter.value = todayString;
  }
  setMonthPeriodUI(currentMonthString);

  if (btnModeToday) {
    btnModeToday.addEventListener('click', () => {
      btnModeToday.classList.add('active');
      if (btnModeHistory) btnModeHistory.classList.remove('active');
      if (wrapperDateFilter) wrapperDateFilter.style.display = 'flex';
      if (wrapperMonthFilter) wrapperMonthFilter.style.display = 'none';

      const selectedDate = inputDateFilter ? inputDateFilter.value : todayString;
      if (selectedDate === todayString) {
        currentChartMode = 'today';
        renderTodayChart();
      } else {
        currentChartMode = 'custom_date';
        loadDataByDate(selectedDate);
      }
    });
  }

  if (btnModeHistory) {
    btnModeHistory.addEventListener('click', () => {
      currentChartMode = 'history';
      btnModeHistory.classList.add('active');
      if (btnModeToday) btnModeToday.classList.remove('active');
      if (wrapperDateFilter) wrapperDateFilter.style.display = 'none';
      if (wrapperMonthFilter) wrapperMonthFilter.style.display = 'flex';
      loadHourlyHistoryForMonth(getSelectedMonthPeriod());
    });
  }

  if (inputDateFilter) {
    inputDateFilter.addEventListener('change', async (e) => {
      const selectedDate = e.target.value;
      if (!selectedDate) return;
      if (selectedDate === todayString) {
        currentChartMode = 'today';
        loadTodayData();
      } else {
        currentChartMode = 'custom_date';
        await loadDataByDate(selectedDate);
      }
    });
  }

  if (btnQuickToday) {
    btnQuickToday.addEventListener('click', () => {
      if (inputDateFilter) inputDateFilter.value = todayString;
      currentChartMode = 'today';
      btnModeToday.classList.add('active');
      if (btnModeHistory) btnModeHistory.classList.remove('active');
      if (wrapperDateFilter) wrapperDateFilter.style.display = 'flex';
      if (wrapperMonthFilter) wrapperMonthFilter.style.display = 'none';
      loadTodayData();
    });
  }

  function onMonthYearChange() {
    loadHourlyHistoryForMonth(getSelectedMonthPeriod());
  }
  if (selectMonth) selectMonth.addEventListener('change', onMonthYearChange);
  if (selectYear) selectYear.addEventListener('change', onMonthYearChange);

  if (btnQuickMonth) {
    btnQuickMonth.addEventListener('click', () => {
      setMonthPeriodUI(currentMonthString);
      loadHourlyHistoryForMonth(currentMonthString);
    });
  }

  hydrateFromCache();
  loadTodayData();

  // ==============================================================
  // 8. POLLING REAL-TIME ANTI-OVERLAP & VISIBILITY-AWARE
  // ==============================================================
  let lastRecordedTimestamp = null;
  let pollTimerId = null;
  let isFetchingLatest = false;

  const syncPill = document.getElementById('sync-status');
  const syncText = document.getElementById('sync-text');
  const btnRefreshNow = document.getElementById('btn-refresh-now');

  function setSyncState(state, text) {
    if (syncPill) {
      syncPill.classList.remove('syncing', 'error');
      if (state === 'syncing' || state === 'error') syncPill.classList.add(state);
    }
    if (syncText) syncText.textContent = text;
    if (btnRefreshNow) btnRefreshNow.classList.toggle('spinning', state === 'syncing');
  }

  async function fetchLatestFromSheets() {
    if (!GAS_URL || !GAS_URL.startsWith("https://") || isFetchingLatest) return;
    isFetchingLatest = true;
    setSyncState('syncing', 'Sync...');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(`${GAS_URL}?action=read_latest`, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
      const json = await response.json();

      if (json.status === "success" && json.data) {
        prevSuhu = lastSuhu;
        prevPh = lastPh;
        prevEc = lastEc;

        lastSuhu = json.data.suhu;
        lastPh = json.data.ph;
        lastEc = json.data.ppm;
        lastStatusDiag = json.data.err_sensor || "NORMAL";

        try {
          localStorage.setItem(LATEST_CACHE_KEY, JSON.stringify(json.data));
        } catch (_) {}

        updateSensorCards(json.data.suhu, json.data.ph, json.data.ppm, json.data.err_sensor);

        // Hanya sinkronkan UI pompa & mode jika tidak sedang dalam masa cooldown perintah admin
        const now = Date.now();
        if (now > controlCooldowns.a) updatePumpUI('a', isPumpActive(json.data.pompa_a));
        if (now > controlCooldowns.b) updatePumpUI('b', isPumpActive(json.data.pompa_b));
        if (now > controlCooldowns.ph) updatePumpUI('ph', isPumpActive(json.data.pompa_ph));
        if (now > controlCooldowns.circ) updateCirculationUI(isPumpActive(json.data.pompa_sirkulasi));

        if (json.data.waktu !== lastRecordedTimestamp) {
          lastRecordedTimestamp = json.data.waktu;

          const d = new Date(json.data.waktu);
          const tglWaktu = `${d.toLocaleDateString('id-ID')} ${d.toLocaleTimeString('id-ID', { hour12: false, timeZone: 'Asia/Jakarta' })}`;
          const jam = d.toLocaleTimeString('id-ID', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

          const rowObj = {
            fullTime: tglWaktu,
            time: jam,
            ph: Number(json.data.ph),
            ec: Math.round(Number(json.data.ppm)),
            suhu: Number(json.data.suhu),
            status: json.data.err_sensor
          };

          todayDataSeries.push(rowObj);
          saveTodayCache();

          if (currentChartMode === 'today') {
            activeExportData.push(rowObj);
            renderTodayChart();
          }
        }

        if (json.data.otomatis !== undefined && toggleMode && now > controlCooldowns.mode) {
          const isAuto = Boolean(json.data.otomatis);
          if (toggleMode.checked !== isAuto) {
            toggleMode.checked = isAuto;
            const txtMode = document.getElementById('txt-mode');
            if (txtMode) txtMode.textContent = isAuto ? "Otomasi Dosing" : "Mode Manual";
            updateDosingInputsState();
          }
        }

        const waktuServer = new Date(json.data.waktu).getTime();
        const selisihDetik = Math.abs(Math.floor((Date.now() - waktuServer) / 1000));
        if (!isNaN(waktuServer) && selisihDetik > 120) {
          tandaiEspOffline(selisihDetik);
        }

        setSyncState('ok', timeFormatter.format(new Date()));
      }
    } catch (err) {
      clearTimeout(timeoutId);
      console.error("Gagal sinkronisasi data dari Sheets:", err);
      setSyncState('error', 'Gagal sync');
    } finally {
      isFetchingLatest = false;
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    clearTimeout(pollTimerId);
    if (document.visibilityState === 'visible') {
      pollTimerId = setTimeout(fetchLatestFromSheets, 4000);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      fetchLatestFromSheets();
    } else {
      clearTimeout(pollTimerId);
    }
  });

  if (btnRefreshNow) {
    btnRefreshNow.addEventListener('click', () => {
      clearTimeout(pollTimerId);
      fetchLatestFromSheets();
      loadTodayData();
    });
  }

  fetchLatestFromSheets();

  // ==============================================================
  // 9. PEMBARUAN TAMPILAN KARTU, TREN & RANGE METER
  // ==============================================================
  function updateTrendBadge(id, current, previous, decimals) {
    const el = document.getElementById(id);
    if (!el) return;
    const cur = Number(current);
    const prev = Number(previous);
    if (previous === null || previous === undefined || isNaN(cur) || isNaN(prev)) {
      el.textContent = 'Live';
      el.className = 'trend-badge';
      return;
    }
    const diff = cur - prev;
    const threshold = decimals === 0 ? 1 : 0.01;
    if (Math.abs(diff) < threshold) {
      el.textContent = 'Stabil';
      el.className = 'trend-badge';
    } else if (diff > 0) {
      el.textContent = `+${diff.toFixed(decimals)}`;
      el.className = 'trend-badge up';
    } else {
      el.textContent = `${diff.toFixed(decimals)}`;
      el.className = 'trend-badge down';
    }
  }

  function updateRangeMeter(id, val, min, max) {
    const el = document.getElementById(id);
    if (!el || isNaN(val)) return;
    const span = Math.max(max - min, 0.1);
    const viewMin = min - span * 0.5;
    const viewMax = max + span * 0.5;
    const pct = Math.max(6, Math.min(100, ((val - viewMin) / (viewMax - viewMin)) * 100));
    el.style.width = `${pct.toFixed(1)}%`;
  }

  function updateSensorCards(suhu, ph, ec, statusDiag = "NORMAL") {
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    const numPh = Number(ph);
    const numEc = Number(ec);
    const numSuhu = Number(suhu);

    setVal('val-ph', !isNaN(numPh) ? numPh.toFixed(2) : '--');
    setVal('val-ec', !isNaN(numEc) ? Math.round(numEc) : '--');
    setVal('val-suhu', !isNaN(numSuhu) ? numSuhu.toFixed(1) : '--');

    updateTrendBadge('trend-ph', numPh, prevPh, 2);
    updateTrendBadge('trend-ec', numEc, prevEc, 0);
    updateTrendBadge('trend-suhu', numSuhu, prevSuhu, 1);

    updateRangeMeter('bar-ph', numPh, minPh, maxPh);
    updateRangeMeter('bar-ec', numEc, minEc, maxEc);
    updateRangeMeter('bar-suhu', numSuhu, minSuhu, maxSuhu);

    const boxPh = document.getElementById('box-ph');
    const boxEc = document.getElementById('box-ec');
    const boxSuhu = document.getElementById('box-suhu');

    const isPhLow = !isNaN(numPh) && numPh < minPh;
    const isPhHigh = !isNaN(numPh) && numPh > maxPh;
    const isEcLow = !isNaN(numEc) && numEc < minEc;
    const isEcHigh = !isNaN(numEc) && numEc > maxEc;
    const isSuhuLow = !isNaN(numSuhu) && numSuhu < minSuhu;
    const isSuhuHigh = !isNaN(numSuhu) && numSuhu > maxSuhu;

    if (boxPh) {
      boxPh.classList.remove('status-warn', 'status-danger');
      if (isPhLow || isPhHigh) boxPh.classList.add(isPhHigh ? 'status-danger' : 'status-warn');
    }
    if (boxEc) {
      boxEc.classList.remove('status-warn', 'status-danger');
      if (isEcLow || isEcHigh) boxEc.classList.add(isEcHigh ? 'status-danger' : 'status-warn');
    }
    if (boxSuhu) {
      boxSuhu.classList.remove('status-warn', 'status-danger');
      if (isSuhuLow || isSuhuHigh) boxSuhu.classList.add(isSuhuHigh ? 'status-danger' : 'status-warn');
    }

    const badge = document.getElementById('overall-badge');
    if (badge) {
      const isNormalDiag = !statusDiag || statusDiag.toUpperCase().includes("NORMAL");

      if (!isNormalDiag) {
        badge.textContent = `ANOMALI: ${statusDiag}`;
        badge.className = "badge-pill danger";
      } else if (isEcLow || isPhLow) {
        badge.textContent = "KURANG (DOSING DIPERLUKAN)";
        badge.className = "badge-pill warn";
      } else if (isEcHigh || isPhHigh || isSuhuHigh) {
        badge.textContent = "MELEBIHI BATAS MAKSIMAL";
        badge.className = "badge-pill danger";
      } else if (isSuhuLow) {
        badge.textContent = "SUHU DI BAWAH TARGET";
        badge.className = "badge-pill warn";
      } else {
        badge.textContent = "RENTANG IDEAL PAKCOY";
        badge.className = "badge-pill";
      }
    }
  }

  function updatePumpUI(prefix, isOn) {
    const toggleEl = document.getElementById(`toggle-${prefix}`);
    const dotEl    = document.getElementById(`dot-${prefix}`);
    const txtEl    = document.getElementById(`status-txt-${prefix}`);
    const cardEl   = document.getElementById(`card-${prefix}`);

    if (toggleEl && toggleEl.checked !== isOn) toggleEl.checked = isOn;
    if (dotEl) {
      dotEl.className = isOn ? (prefix === 'ph' ? "dot on-blue" : "dot on") : "dot";
    }
    if (txtEl) txtEl.textContent = isOn ? "Menyala" : "Mati";
    if (cardEl) {
      cardEl.classList.toggle('active-pump', isOn && prefix !== 'ph');
      cardEl.classList.toggle('active-ph', isOn && prefix === 'ph');
    }
  }

  function updateCirculationUI(isOn) {
    const toggleEl = document.getElementById('toggle-circ');
    const dotEl    = document.getElementById('dot-circ');
    const txtEl    = document.getElementById('status-txt-circ');
    const cardEl   = document.getElementById('card-circ');

    if (toggleEl && toggleEl.checked !== isOn) toggleEl.checked = isOn;
    if (dotEl) dotEl.className = isOn ? "dot on-cyan" : "dot";
    if (txtEl) txtEl.textContent = isOn ? "Menyala" : "Mati";
    if (cardEl) cardEl.classList.toggle('active-circulation', isOn);
  }

  function tandaiEspOffline(selisihDetik) {
    const badge = document.getElementById('overall-badge');
    if (badge) {
      badge.className = "badge-pill danger";
      const menit = Math.floor(selisihDetik / 60);
      const jam = Math.floor(menit / 60);
      let strWaktu = `${selisihDetik} dtk`;
      if (jam > 0) strWaktu = `${jam} jam ${menit % 60} mnt`;
      else if (menit > 0) strWaktu = `${menit} mnt`;
      badge.textContent = `ESP32 OFFLINE (${strWaktu} lalu)`;
    }
  }

  // ==============================================================
  // 10. UNDUH CSV & RESET CACHE
  // ==============================================================
  const btnDownload = document.getElementById('btn-download');
  if (btnDownload) {
    btnDownload.addEventListener('click', () => {
      if (currentChartMode === 'history') {
        if (!historyHourlySeries || historyHourlySeries.length === 0) {
          showToast(`Tidak ada data untuk bulan ${currentExportDate}.`, 'warn');
          return;
        }
        let csvContent = "\uFEFFJam / Periode,Rata-rata pH,Rata-rata Nutrisi TDS (PPM),Rata-rata Suhu Air (°C),Jumlah Sampel\n";
        historyHourlySeries.forEach(r => {
          csvContent += `"${r.label}",${Number(r.avg_ph).toFixed(2)},${Math.round(Number(r.avg_ppm))},${Number(r.avg_suhu).toFixed(1)},${r.samples || 0}\n`;
        });
        downloadCsvFile(csvContent, `Log_RataRata_PerJam_${currentExportDate}.csv`);
        return;
      }

      const dateInput = document.getElementById('input-date-filter');
      const targetDate = (dateInput && dateInput.value) ? dateInput.value : currentExportDate;

      if (!activeExportData || activeExportData.length === 0) {
        showToast(`Tidak ada data sensor untuk tanggal ${targetDate}.`, 'warn');
        return;
      }

      let csvContent = "\uFEFFWaktu Pencatatan,pH Air,Nutrisi TDS (PPM),Suhu Air (°C),Diagnosa Sensor\n";
      activeExportData.forEach(r => {
        csvContent += `"${r.fullTime}",${Number(r.ph).toFixed(2)},${Math.round(Number(r.ec))},${Number(r.suhu).toFixed(1)},"${r.status || 'NORMAL'}"\n`;
      });
      downloadCsvFile(csvContent, `Log_Hidroponik_Pakcoy_${targetDate}.csv`);
    });
  }

  function downloadCsvFile(content, filename) {
    const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Berhasil mengunduh ${filename}`);
  }

  const btnResetCache = document.getElementById('btn-reset-cache');
  if (btnResetCache) {
    btnResetCache.addEventListener('click', async () => {
      const ok = await showConfirmDialog(
        'Reset Cache Lokal',
        'Hapus seluruh cache riwayat lokal di browser ini? Data asli di Google Sheets tetap aman.'
      );
      if (!ok) return;
      allHourlyData = [];
      todayDataSeries = [];
      historyHourlySeries = [];
      activeExportData = [];
      localStorage.removeItem(TODAY_CACHE_KEY);
      localStorage.removeItem(LATEST_CACHE_KEY);
      if (sensorChart) {
        sensorChart.data.labels = [];
        sensorChart.data.datasets.forEach(ds => ds.data = []);
        sensorChart.update('none');
      }
      updateChartStats([], [], []);
      loadTodayData();
      showToast('Cache riwayat lokal berhasil dibersihkan.');
    });
  }
})();

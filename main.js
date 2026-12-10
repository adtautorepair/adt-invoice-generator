const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const nodemailer = require('nodemailer');
const { autoUpdater } = require('electron-updater');

let win;
let isQuitting = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    backgroundColor: '#0b2e6b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile('invoice-generator.html');
  // open external links in the system browser, not inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) { shell.openExternal(url); return { action: 'deny' }; }
    return { action: 'allow' };
  });
  // When the main window is closed, fully quit — destroy any lingering hidden
  // PDF/print/email windows first so the app never stays alive in the background.
  win.on('closed', () => {
    win = null;
    BrowserWindow.getAllWindows().forEach(w => { try { w.destroy(); } catch (e) {} });
    if (!isQuitting) { isQuitting = true; app.quit(); }
  });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  // Check GitHub for a newer version, download in the background, install on next restart.
  if (app.isPackaged) {
    autoUpdater.autoDownload = true;
    autoUpdater.on('update-downloaded', (info) => {
      dialog.showMessageBox(win, {
        type: 'info',
        title: 'Update ready',
        message: 'A new version (' + (info && info.version || '') + ') has been downloaded. It will be installed when you close the app.',
        buttons: ['Restart now', 'Later']
      }).then((r) => { if (r.response === 0) autoUpdater.quitAndInstall(); });
    });
    autoUpdater.on('error', (err) => { console.error('autoUpdater error:', err && err.message); });
    try { autoUpdater.checkForUpdatesAndNotify(); } catch (e) { console.error(e); }
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

/* ---------- helpers ---------- */
function writeTempHtml(html) {
  const p = path.join(os.tmpdir(), 'adt-invoice-' + Date.now() + '.html');
  fs.writeFileSync(p, html, 'utf8');
  return p;
}
async function loadHiddenWindow(html) {
  const w = new BrowserWindow({ show: false, webPreferences: { offscreen: false } });
  const tmp = writeTempHtml(html);
  await w.loadFile(tmp);
  await new Promise(r => setTimeout(r, 300)); // let the embedded logo image decode
  w._tmp = tmp;
  return w;
}
function cleanupHiddenWindow(w) {
  try { if (w._tmp && fs.existsSync(w._tmp)) fs.unlinkSync(w._tmp); } catch (e) {}
  try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) {}
}
async function renderPdfBuffer(html) {
  const w = await loadHiddenWindow(html);
  try {
    return await w.webContents.printToPDF({
      printBackground: true,
      pageSize: 'Letter',
      margins: { marginType: 'custom', top: 0.4, bottom: 0.35, left: 0.5, right: 0.5 }
    });
  } finally { cleanupHiddenWindow(w); }
}

/* ---------- Save / open PDF ---------- */
ipcMain.handle('invoice:savePdf', async (e, { html, defaultName }) => {
  try {
    const pdf = await renderPdfBuffer(html);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: defaultName || 'invoice.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.writeFileSync(filePath, pdf);
    shell.openPath(filePath);
    return { ok: true, filePath };
  } catch (err) { return { ok: false, error: String(err) }; }
});

/* ---------- Render to PDF and open it (instant clean preview, no browser header) ---------- */
ipcMain.handle('invoice:openPdf', async (e, { html, name }) => {
  try {
    const pdf = await renderPdfBuffer(html);
    const safe = (name || 'invoice').replace(/[^\w.\- ]+/g, '_');
    const p = path.join(os.tmpdir(), safe + '.pdf');
    fs.writeFileSync(p, pdf);
    await shell.openPath(p);
    return { ok: true, path: p };
  } catch (err) { return { ok: false, error: String(err) }; }
});

/* ---------- Print to a physical printer (clean, no browser header) ---------- */
ipcMain.handle('invoice:print', async (e, { html }) => {
  const w = await loadHiddenWindow(html);
  return await new Promise((resolve) => {
    w.webContents.print(
      { silent: false, printBackground: true, margins: { marginType: 'custom', top: 36, bottom: 36, left: 36, right: 36 } },
      (success, reason) => { cleanupHiddenWindow(w); resolve({ ok: success, reason }); }
    );
  });
});

/* ---------- Email via SMTP (Gmail), with the invoice PDF attached ---------- */
function makeTransport(o) {
  const port = parseInt(o.port) || 465;
  return nodemailer.createTransport({
    host: o.host || 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user: o.user, pass: (o.pass || '').replace(/\s+/g, '') }
  });
}
ipcMain.handle('mail:test', async (e, o) => {
  try {
    const t = makeTransport(o);
    await t.verify();
    await t.sendMail({
      from: o.fromName ? `"${o.fromName}" <${o.user}>` : o.user,
      to: o.user,
      subject: 'Test email - AD&T Invoice Generator',
      text: 'This is a test from your Invoice Generator. If you received it, your email is connected correctly.'
    });
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('mail:send', async (e, o) => {
  try {
    const t = makeTransport(o);
    const attachments = [];
    if (o.invoiceHtml) {
      const pdf = await renderPdfBuffer(o.invoiceHtml);
      attachments.push({ filename: (o.pdfName || 'invoice') + '.pdf', content: pdf });
    }
    await t.sendMail({
      from: o.fromName ? `"${o.fromName}" <${o.user}>` : o.user,
      to: o.to,
      subject: o.subject,
      text: o.text,
      attachments
    });
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

/* ---------- AI note helper (Google Gemini free tier) ---------- */
async function callGemini(apiKey, model, prompt) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(apiKey);
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3 } };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}
// Ask the API which models this key can actually use, and pick a good text model.
async function pickModel(apiKey) {
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey));
    const data = await res.json().catch(() => ({}));
    const models = (data && data.models || []).filter(m =>
      (m.supportedGenerationMethods || []).includes('generateContent') &&
      !/vision|image|imagen|tts|audio|embedding|aqa|gemma/i.test(m.name || ''));
    const byPref = (re) => models.find(m => re.test(m.name || ''));
    const chosen = byPref(/flash-lite-latest/i) || byPref(/flash-lite/i) || byPref(/flash-latest/i) || byPref(/flash/i) || byPref(/latest/i) || models[0];
    return chosen ? String(chosen.name).replace(/^models\//, '') : null;
  } catch (e) { return null; }
}
// Stream a Gemini response, calling onDelta(text) for each chunk as it arrives.
// genExtra is merged into generationConfig (used to try different speed/thinking settings).
async function streamGemini(apiKey, model, prompt, onDelta, genExtra) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':streamGenerateContent?alt=sse&key=' + encodeURIComponent(apiKey);
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: Object.assign({ temperature: 0.3 }, genExtra || {}) };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) { const data = await res.json().catch(() => ({})); return { ok: false, res, data }; }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.startsWith('data:')) {
        const j = line.slice(5).trim();
        if (j && j !== '[DONE]') {
          try {
            const obj = JSON.parse(j);
            const d = obj && obj.candidates && obj.candidates[0] && obj.candidates[0].content
              && obj.candidates[0].content.parts && obj.candidates[0].content.parts[0] && obj.candidates[0].content.parts[0].text;
            if (d) { full += d; onDelta(d); }
          } catch (_) {}
        }
      }
    }
  }
  return { ok: true, text: full.trim() };
}
// Turn off the slow "thinking" step for speed, but NEVER let that break the call.
// Model generations disagree on how: Gemini 3.x wants thinkingLevel:"minimal",
// Gemini 2.5 wants thinkingBudget:0, and some reject both (400). So we try the fast
// options first and always fall back to a plain request that every model accepts.
async function streamWithSpeed(apiKey, model, prompt, onDelta) {
  const speedModes = [
    { thinkingConfig: { thinkingLevel: 'minimal' } }, // Gemini 3.x fast path
    { thinkingConfig: { thinkingBudget: 0 } },         // Gemini 2.5 fast path
    {}                                                 // universal fallback — always works
  ];
  let r;
  for (let i = 0; i < speedModes.length; i++) {
    r = await streamGemini(apiKey, model, prompt, onDelta, speedModes[i]);
    if (r.ok) return r;
  }
  return r; // last attempt was the plain request; caller inspects the error
}
ipcMain.handle('ai:improve', async (e, o) => {
  try {
    if (!o.apiKey) return { ok: false, error: 'No Gemini API key set (Settings > AI note helper).' };
    if (!o.text) return { ok: false, error: 'Nothing to improve.' };
    const prompt = (o.kind === 'draft')
      ? 'You are a professional service writer at a Canadian auto repair shop. Based only on the list of parts and labour below, write a "work performed" summary for a customer invoice. Aim for a moderate paragraph of about 2 to 4 flowing sentences in warm, professional Canadian English, past tense — keep it concise, not a single terse line and not a bullet list. Describe the services naturally, and you may add brief, generally-true context about the purpose of a standard service (for example, that a tire rotation promotes even tread wear). You may add a short neutral closing such as noting that the work was completed, but do NOT assume or state that the customer will pick up the vehicle or was waiting. Do NOT invent any specific parts, quantities, prices, measurements, findings, problems, or future recommendations that are not in the list. Return only the summary, with no preamble, labels, headings, or quotation marks.\n\nExample:\nItems:\n- Oil change (synthetic) (labour)\n- Tire rotation (labour)\n- Cabin air filter (part)\nOutput: We performed a full synthetic oil change to help keep the engine running smoothly, and rotated the tires to promote even tread wear. The cabin air filter was also replaced to help maintain clean airflow inside the vehicle. All work was completed successfully.\n\nNow write the summary for these items:\n' + o.text
      : (o.kind === 'line')
      ? 'You are a service writer at a Canadian auto repair shop. Rewrite the rough text into a short, professional invoice line-item description (a brief phrase in title style, not a full sentence), using standard automotive service terminology and correct Canadian English. Include only what is mentioned; do not invent parts, quantities, or details. Return only the phrase, no quotation marks or preamble.\n\nExample:\nInput: chang oil\nOutput: Synthetic oil change\n\nExample:\nInput: frunt brake pad\nOutput: Front brake pad replacement\n\nNow rewrite this line item:\n' + o.text
      : 'You are a professional service writer at a Canadian auto repair shop. Rewrite the technician\'s rough note into a clear, concise, professional work description for a customer invoice. Use standard automotive service language, correct Canadian English, past tense, proper capitalization and punctuation, and industry-standard phrasing (Replaced, Performed, Installed, Inspected, Diagnosed, etc.). Include only the work and parts actually mentioned — do not invent details, quantities, prices, or recommendations. Keep it professional and to the point. Return only the rewritten description, with no preamble, labels, or quotation marks.\n\nExample:\nInput: customr make changes to oil and change 3 winder tires\nOutput: Performed oil change service and replaced 3 winter tires.\n\nNow rewrite this note:\n' + o.text;
    const onDelta = (d) => { try { e.sender.send('ai:chunk', { reqId: o.reqId, delta: d }); } catch (_) {} };
    let model = (o.model && String(o.model).trim()) || 'gemini-flash-lite-latest';
    if (model === 'gemini-flash-latest') model = 'gemini-flash-lite-latest'; // upgrade old default to the faster Flash-Lite
    let r = await streamWithSpeed(o.apiKey, model, prompt, onDelta);
    // If the chosen model is retired/unavailable for this key, auto-discover a working one and retry once.
    if (!r.ok && /not found|not available|no longer available|not supported|unsupported|permission|does not have access/i.test(JSON.stringify(r.data || {}))) {
      const alt = await pickModel(o.apiKey);
      if (alt && alt !== model) { model = alt; r = await streamWithSpeed(o.apiKey, alt, prompt, onDelta); }
    }
    if (!r.ok) return { ok: false, error: (r.data && r.data.error && r.data.error.message) || ('HTTP ' + (r.res && r.res.status)) };
    if (!r.text) return { ok: false, error: 'No response from the AI. Check your API key.' };
    return { ok: true, text: r.text, model };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

/* ---------- Auto-backup to a folder (e.g. a Google Drive synced folder) ---------- */
ipcMain.handle('backup:pickFolder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Choose your backup folder (tip: pick a folder inside Google Drive or OneDrive)',
    properties: ['openDirectory', 'createDirectory']
  });
  if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, folder: filePaths[0] };
});
ipcMain.handle('backup:write', async (e, o) => {
  try {
    if (!o.folder) return { ok: false, error: 'No backup folder set.' };
    const root = path.join(o.folder, 'AD&T Invoice Backups');
    const now = new Date();
    const yearDir = path.join(root, String(now.getFullYear()));
    fs.mkdirSync(yearDir, { recursive: true });
    // Always-current full backup at the top level...
    fs.writeFileSync(path.join(root, 'latest-backup.json'), o.content, 'utf8');
    // ...plus a dated daily snapshot filed under the year.
    const stamp = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
    fs.writeFileSync(path.join(yearDir, 'backup-' + stamp + '.json'), o.content, 'utf8');
    return { ok: true, path: root };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

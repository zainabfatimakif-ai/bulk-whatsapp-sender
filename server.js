const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const path = require('path');
const qrcode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const fs = require('fs');

// True when running as the single .exe built by build.js (Node "single executable" feature).
let IS_PACKAGED = false;
try {
  IS_PACKAGED = require('node:sea').isSea();
} catch (_) {}

// When packaged as an .exe, keep the WhatsApp login next to the .exe (the bundle itself is read-only).
const BASE_DIR = IS_PACKAGED ? path.dirname(process.execPath) : __dirname;

// Keep the window readable if something goes wrong instead of closing instantly.
process.on('uncaughtException', (e) => console.error('Unexpected error:', e));

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});
const uploadFields = upload.fields([
  { name: 'contacts', maxCount: 1 },
  { name: 'attachment', maxCount: 1 },
]);

// The build script embeds the page into html-embedded.js; when running normally we read index.html.
let INDEX_HTML;
try {
  INDEX_HTML = require('./html-embedded');
} catch (_) {
  INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
}
app.get('/', (req, res) => res.type('html').send(INDEX_HTML));

/* ---------- live events (SSE) ---------- */
const clients = new Set();
const logs = []; // in-memory log, capped
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}

app.get('/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  clients.add(res);
  res.write(`event: wa\ndata: ${JSON.stringify(wa)}\n\n`);
  res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`);
  res.write(`event: history\ndata: ${JSON.stringify(logs)}\n\n`);
  req.on('close', () => clients.delete(res));
});

/* ---------- WhatsApp connection ---------- */
const wa = { state: 'starting', qr: null, info: null };

// Use the Chrome/Edge already installed on this computer if we can find one.
// This avoids failures when Puppeteer's own Chromium download is missing or blocked.
// You can also force a path:  set CHROME_PATH=C:\path\to\chrome.exe  (then npm start)
function findBrowser() {
  const fs = require('fs');
  const env = process.env;
  const candidates = [
    env.CHROME_PATH,
    env['ProgramFiles'] && env['ProgramFiles'] + '\\Google\\Chrome\\Application\\chrome.exe',
    env['ProgramFiles(x86)'] && env['ProgramFiles(x86)'] + '\\Google\\Chrome\\Application\\chrome.exe',
    env['LOCALAPPDATA'] && env['LOCALAPPDATA'] + '\\Google\\Chrome\\Application\\chrome.exe',
    env['ProgramFiles(x86)'] && env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
    env['ProgramFiles'] && env['ProgramFiles'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}
const browserPath = findBrowser();
console.log('Browser:', browserPath || '(none found, using Puppeteer bundled Chromium)');

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(BASE_DIR, '.wwebjs_auth') }),
  puppeteer: {
    headless: true,
    executablePath: browserPath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  },
});
function setWa(patch) {
  Object.assign(wa, patch);
  broadcast('wa', wa);
}
client.on('qr', async (qr) => setWa({ state: 'qr', qr: await qrcode.toDataURL(qr) }));
client.on('authenticated', () => setWa({ state: 'authenticated', qr: null }));
client.on('ready', () => setWa({ state: 'ready', qr: null, info: client.info?.wid?.user || null }));
client.on('auth_failure', (m) => setWa({ state: 'auth_failure', qr: null, info: String(m) }));
client.on('disconnected', (r) => setWa({ state: 'disconnected', qr: null, info: String(r) }));
if (!browserPath && IS_PACKAGED) {
  setWa({
    state: 'error',
    info: 'Google Chrome or Microsoft Edge was not found on this computer. Install Chrome, then restart this program.',
  });
} else {
  // WhatsApp Web sometimes reloads itself while we attach to it ("Execution context was destroyed").
  // It usually works on the next try, so retry a few times before giving up.
  (async () => {
    const MAX_TRIES = 4;
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      try {
        setWa({ state: 'starting', info: attempt > 1 ? `Retrying (${attempt}/${MAX_TRIES})…` : null });
        await client.initialize();
        return;
      } catch (e) {
        console.error(`WhatsApp failed to start (try ${attempt}/${MAX_TRIES}):`, e.message || e);
        try { await client.destroy(); } catch (_) {}
        if (attempt === MAX_TRIES) {
          setWa({ state: 'error', info: e.message || String(e) });
          return;
        }
        await delay(3000);
      }
    }
  })();
}
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));

/* ---------- contacts parsing ---------- */
const PHONE_HEADERS = ['phone', 'number', 'mobile', 'whatsapp', 'cell', 'tel', 'telephone', 'contact'];
const NAME_HEADERS = ['name', 'fullname', 'full name'];

// Merge fields: any column header can be used in a message as {header}.
// Case, spaces and symbols are ignored ({First Name} = {firstname}), and common synonyms are understood.
const ALIAS = {
  fullname: 'name',
  first: 'firstname', fname: 'firstname', givenname: 'firstname',
  last: 'lastname', lname: 'lastname', surname: 'lastname', familyname: 'lastname',
  mail: 'email', emailaddress: 'email', emailid: 'email',
  website: 'url', link: 'url', site: 'url', weburl: 'url', websiteurl: 'url',
  companyname: 'company', organization: 'company', organisation: 'company', org: 'company', business: 'company', firm: 'company',
};
function canonKey(s) {
  const k = String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ALIAS[k] || k;
}
// {field} or {field|fallback text used when the cell is blank}
const PLACEHOLDER_RE = /\{\s*([A-Za-z0-9 _-]+?)\s*(?:\|([^{}]*))?\}/g;
// header names accepted for the message-id column (spaces, dashes, underscores and case are ignored)
const MSG_HEADERS = ['messageid', 'msgid', 'messageno', 'messagenumber', 'msgno', 'message', 'msg'];
const MAX_MESSAGES = 20;

function normalizeNumber(raw, defaultCc) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (defaultCc && d.startsWith('0')) d = defaultCc.replace(/\D/g, '') + d.slice(1);
  return d;
}

function parseContacts(buffer, defaultCc) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, blankrows: false });
  if (!rows.length) return [];

  const head = rows[0].map((h) => String(h ?? '').trim().toLowerCase());
  let phoneCol = head.findIndex((h) => PHONE_HEADERS.includes(h));
  let nameCol = head.findIndex((h) => NAME_HEADERS.includes(h));
  let msgCol = head.findIndex((h) => MSG_HEADERS.includes(h.replace(/[^a-z0-9]/g, '')));
  let start = 1;
  if (phoneCol === -1) {
    // no recognizable header: first column = phone, second = name (no message id column)
    phoneCol = 0;
    nameCol = rows[0].length > 1 ? 1 : -1;
    msgCol = -1;
    start = 0;
  }

  // Every other column becomes a merge field.
  const fieldCols = []; // { key, label, idx }
  if (start === 1) {
    const usedKeys = new Set();
    rows[0].forEach((h, idx) => {
      const label = String(h ?? '').trim();
      if (!label || idx === phoneCol || idx === msgCol) return;
      const key = canonKey(label);
      if (!key || usedKeys.has(key)) return;
      usedKeys.add(key);
      fieldCols.push({ key, label, idx });
    });
  } else if (nameCol >= 0) {
    fieldCols.push({ key: 'name', label: 'name', idx: nameCol });
  }

  const seen = new Set();
  const out = [];
  for (const row of rows.slice(start)) {
    const rawPhone = row[phoneCol];
    if (rawPhone === undefined || rawPhone === '') continue;
    const number = normalizeNumber(rawPhone, defaultCc);
    const key = number || String(rawPhone);
    if (seen.has(key)) continue;
    seen.add(key);

    // message id: blank or no column -> message 1; otherwise must be a whole number 1..MAX_MESSAGES
    let msgId = 1;
    let msgOk = true;
    const msgRaw = msgCol >= 0 ? String(row[msgCol] ?? '').trim() : '';
    if (msgRaw !== '') {
      const n = Number(msgRaw);
      if (Number.isInteger(n) && n >= 1 && n <= MAX_MESSAGES) msgId = n;
      else {
        msgId = null;
        msgOk = false;
      }
    }

    const fields = {};
    for (const fc of fieldCols) {
      const v = row[fc.idx];
      fields[fc.key] = v === undefined || v === null ? '' : String(v).trim();
    }
    fields.phone = number;
    if (!fields.name) {
      const joined = [fields.firstname, fields.lastname].filter(Boolean).join(' ');
      if (joined) fields.name = joined;
    }

    out.push({
      name: fields.name || '',
      fields,
      raw: String(rawPhone),
      number,
      valid: number.length >= 8 && number.length <= 15,
      msgId,
      msgOk,
      msgRaw,
    });
  }
  out.hasMsgCol = msgCol >= 0;

  // fields the user may put in a message
  const fieldList = fieldCols.map(({ key, label }) => ({ key, label }));
  if (!fieldList.some((f) => f.key === 'name') && fieldList.some((f) => f.key === 'firstname' || f.key === 'lastname')) {
    fieldList.unshift({ key: 'name', label: 'name (first + last)' });
  }
  if (!fieldList.some((f) => f.key === 'phone')) fieldList.push({ key: 'phone', label: 'phone' });
  out.fieldList = fieldList;
  out.fieldKeys = new Set(fieldList.map((f) => f.key));
  return out;
}

app.post('/api/parse', uploadFields, (req, res) => {
  try {
    const f = req.files?.contacts?.[0];
    if (!f) return res.status(400).json({ error: 'No contacts file uploaded.' });
    const list = parseContacts(f.buffer, req.body.defaultCc);
    const idCounts = {};
    for (const c of list) if (c.msgOk) idCounts[c.msgId] = (idCounts[c.msgId] || 0) + 1;
    res.json({
      count: list.length,
      invalid: list.filter((c) => !c.valid).length,
      preview: list.slice(0, 5),
      hasMsgCol: !!list.hasMsgCol,
      fields: list.fieldList || [],
      idCounts,
      badIds: list.filter((c) => !c.msgOk).length,
    });
  } catch (e) {
    res.status(400).json({ error: 'Could not read that file: ' + e.message });
  }
});

/* ---------- queue ---------- */
const job = {
  status: 'idle', // idle | running | paused | stopped | done
  total: 0,
  sent: 0,
  failed: 0,
  index: 0,
  nextInMs: 0,
};
function pushJob() {
  broadcast('job', job);
}
function addLog(entry) {
  entry.time = new Date().toISOString();
  logs.push(entry);
  if (logs.length > 5000) logs.shift();
  broadcast('log', entry);
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// returns false if the job was stopped while waiting
async function waitWhilePaused() {
  while (job.status === 'paused') await delay(250);
  return job.status !== 'stopped';
}

// interruptible sleep: the countdown freezes while paused
async function gapSleep(ms) {
  let remaining = ms;
  let tick = 0;
  while (remaining > 0) {
    if (job.status === 'stopped') return false;
    if (job.status === 'paused') {
      await delay(250);
      continue;
    }
    await delay(250);
    remaining -= 250;
    if (++tick % 4 === 0) {
      job.nextInMs = Math.max(remaining, 0);
      pushJob();
    }
  }
  job.nextInMs = 0;
  return job.status !== 'stopped';
}

// Fills {fields} from the contact's row. Returns the text plus any fields that were blank
// (a blank field with no {field|fallback} means this contact is skipped rather than sent a broken message).
function render(template, c) {
  const missing = [];
  const text = template.replace(PLACEHOLDER_RE, (m, key, fallback) => {
    const value = String(c.fields?.[canonKey(key)] ?? '').trim();
    if (value) return value;
    if (fallback !== undefined) return fallback.trim();
    missing.push(key.trim());
    return '';
  });
  return { text: text.replace(/[ \t]+\n/g, '\n').trim(), missing };
}

// Placeholders in a message that the sheet has no column for (and no fallback given).
function unknownFields(template, fieldKeys) {
  const out = [];
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    if (m[2] === undefined && !fieldKeys.has(canonKey(m[1]))) out.push(m[1].trim());
  }
  return out;
}

// Workaround for a known whatsapp-web.js bug: since a recent WhatsApp Web update, sending an image/file fails with
// "Data passed to getter must include an id property ... but got undefined" because the prepared media object
// carries a private "__x_id" that overwrites the message id. Until the library ships its own fix
// (github.com/wwebjs/whatsapp-web.js/issues/201922) we strip that property inside the WhatsApp page.
async function patchMediaSend() {
  try {
    const result = await client.pupPage.evaluate(() => {
      const W = window.WWebJS;
      if (!W || typeof W.processMediaData !== 'function') return 'processMediaData not found';
      if (W.__wsPatched) return 'already applied';
      const orig = W.processMediaData;
      W.processMediaData = async function (...args) {
        const r = await orig.apply(this, args);
        if (r && typeof r === 'object') {
          try { delete r.__x_id; } catch (_) {}
          if (Object.prototype.hasOwnProperty.call(r, '__x_id')) {
            const copy = Object.assign(Object.create(Object.getPrototypeOf(r)), r);
            delete copy.__x_id;
            return copy;
          }
        }
        return r;
      };
      W.__wsPatched = true;
      return 'applied';
    });
    console.log('Image-sending fix:', result);
  } catch (e) {
    console.error('Could not apply image-sending fix:', e.message || e);
  }
}

async function runJob(contacts, messages, media, minS, maxS) {
  if (media) await patchMediaSend();
  job.status = 'running';
  job.total = contacts.length;
  job.sent = 0;
  job.failed = 0;
  job.index = 0;
  job.nextInMs = 0;
  pushJob();

  while (job.index < contacts.length) {
    if (!(await waitWhilePaused())) break;
    const c = contacts[job.index];
    let attempted = false;
    try {
      if (!c.valid) throw new Error('Invalid phone number: ' + c.raw);
      const template = messages[c.msgId - 1];
      if (template === undefined) throw new Error(`Message ${c.msgId} does not exist`);
      const { text, missing } = render(template, c);
      if (missing.length) throw new Error('Skipped: blank value in the sheet for ' + missing.map((m) => '{' + m + '}').join(', '));
      attempted = true;
      // Step 1: check the number is on WhatsApp. This lookup is fragile when WhatsApp changes its site,
      // so if the lookup itself CRASHES (not "number not found") we carry on and let the send decide.
      let chatId = c.number + '@c.us';
      try {
        const id = await client.getNumberId(c.number);
        if (!id) throw Object.assign(new Error('Number is not registered on WhatsApp'), { notRegistered: true });
        chatId = id._serialized;
      } catch (e) {
        if (e.notRegistered) throw e;
        console.error('Number lookup crashed (continuing anyway):', e.message);
      }

      // Step 2: send. sendSeen:false avoids another call that often breaks after WhatsApp updates.
      try {
        if (media) {
          await client.sendMessage(chatId, media.data, {
            caption: text || undefined,
            sendMediaAsDocument: media.asDocument,
            sendSeen: false,
          });
        } else {
          await client.sendMessage(chatId, text, { sendSeen: false });
        }
      } catch (e) {
        e.message = (media ? 'Sending the attachment failed: ' : 'Sending the message failed: ') + (e.message || e);
        throw e;
      }
      job.sent++;
      addLog({ name: c.name, number: c.number || c.raw, msgId: c.msgId, ok: true, detail: messages.length > 1 ? `Sent (message ${c.msgId})` : 'Sent' });
    } catch (e) {
      job.failed++;
      addLog({ name: c.name, number: c.number || c.raw, msgId: c.msgId, ok: false, detail: e.message || String(e) });
    }
    job.index++;
    pushJob();

    if (job.index < contacts.length && attempted) {
      const gap = (minS + Math.random() * (maxS - minS)) * 1000;
      if (!(await gapSleep(gap))) break;
    }
  }

  if (job.status !== 'stopped') job.status = 'done';
  job.nextInMs = 0;
  if (job.status === 'stopped') {
    addLog({ name: '', number: '', ok: false, detail: `Stopped. ${job.total - job.index} contact(s) not processed.` });
  }
  pushJob();
}

app.post('/api/start', uploadFields, (req, res) => {
  if (wa.state !== 'ready') return res.status(400).json({ error: 'WhatsApp is not connected yet. Scan the QR code first.' });
  if (job.status === 'running' || job.status === 'paused') return res.status(400).json({ error: 'A job is already running.' });

  const f = req.files?.contacts?.[0];
  if (!f) return res.status(400).json({ error: 'Upload a contact list (CSV or Excel).' });

  // messages: JSON array of up to 20 texts; message N is sent to contacts whose "message id" is N
  let messages = null;
  try {
    messages = JSON.parse(req.body.messages || 'null');
  } catch (_) {}
  if (!Array.isArray(messages) && req.body.message !== undefined) messages = [String(req.body.message)];
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_MESSAGES) {
    return res.status(400).json({ error: `Add between 1 and ${MAX_MESSAGES} messages.` });
  }
  messages = messages.map((m) => String(m ?? ''));
  const att = req.files?.attachment?.[0];
  if (!messages.some((m) => m.trim()) && !att) return res.status(400).json({ error: 'Write a message or attach a file.' });

  let minS = Number(req.body.minGap);
  let maxS = Number(req.body.maxGap);
  if (!Number.isFinite(minS) || !Number.isFinite(maxS)) return res.status(400).json({ error: 'Invalid gap values.' });
  if (minS < 5) return res.status(400).json({ error: 'Minimum gap must be at least 5 seconds.' });
  if (maxS < minS) maxS = minS;

  let contacts;
  try {
    contacts = parseContacts(f.buffer, req.body.defaultCc);
  } catch (e) {
    return res.status(400).json({ error: 'Could not read contacts file: ' + e.message });
  }
  if (!contacts.length) return res.status(400).json({ error: 'No contacts found in that file.' });

  // Check every contact has a usable message BEFORE sending anything.
  const problems = [];
  const badRows = contacts.filter((c) => !c.msgOk);
  if (badRows.length) {
    problems.push(
      `${badRows.length} row(s) have a message id that is not a whole number from 1 to ${MAX_MESSAGES} (first one: "${badRows[0].msgRaw}" for ${badRows[0].raw}).`
    );
  }
  const used = [...new Set(contacts.filter((c) => c.msgOk).map((c) => c.msgId))].sort((a, b) => a - b);
  const missing = used.filter((id) => {
    const t = messages[id - 1];
    return t === undefined || (!t.trim() && !att);
  });
  if (missing.length) {
    problems.push(
      `Your contact list uses message id ${missing.join(', ')}, but ${missing.length > 1 ? 'those messages are' : 'that message is'} empty or not added.`
    );
  }
  const unknown = [];
  for (const id of used) {
    const t = messages[id - 1];
    if (!t) continue;
    for (const f of new Set(unknownFields(t, contacts.fieldKeys))) unknown.push(`{${f}} (Message ${id})`);
  }
  if (unknown.length) {
    problems.push(
      `These fields have no matching column in your sheet: ${unknown.join(', ')}. Columns found: ${contacts.fieldList.map((f) => f.label).join(', ')}.`
    );
  }
  if (problems.length) return res.status(400).json({ error: problems.join(' ') });

  let media = null;
  if (att) {
    media = {
      data: new MessageMedia(att.mimetype, att.buffer.toString('base64'), att.originalname),
      asDocument: !/^(image|video)\//.test(att.mimetype),
    };
  }

  logs.length = 0;
  broadcast('history', logs);
  runJob(contacts, messages, media, minS, maxS).catch((e) => {
    job.status = 'stopped';
    addLog({ name: '', number: '', ok: false, detail: 'Job crashed: ' + e.message });
    pushJob();
  });
  res.json({ ok: true, total: contacts.length });
});

/* ---------- download the log as an Excel file ---------- */
function pad2(n) { return String(n).padStart(2, '0'); }
function localStamp(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
app.get('/api/log.xlsx', (req, res) => {
  const header = ['#', 'Time', 'Name', 'Phone', 'Message ID', 'Status', 'Details'];
  const rows = logs.map((l, i) => [
    i + 1,
    localStamp(new Date(l.time)),
    l.name || '',
    l.number ? String(l.number) : '', // keep as text so Excel does not turn it into 9.23E+11
    l.msgId ?? '',
    l.number || l.name ? (l.ok ? 'SENT' : 'FAILED') : 'INFO',
    l.detail || '',
  ]);
  const sent = logs.filter((l) => (l.number || l.name) && l.ok).length;
  const failed = logs.filter((l) => (l.number || l.name) && !l.ok).length;

  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  ws['!cols'] = [{ wch: 5 }, { wch: 20 }, { wch: 22 }, { wch: 16 }, { wch: 11 }, { wch: 9 }, { wch: 60 }];
  ws['!autofilter'] = { ref: `A1:G${Math.max(rows.length + 1, 1)}` };
  const summary = XLSX.utils.aoa_to_sheet([
    ['Total contacts processed', sent + failed],
    ['Sent', sent],
    ['Failed', failed],
    ['Exported at', localStamp(new Date())],
  ]);
  summary['!cols'] = [{ wch: 26 }, { wch: 22 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Log');
  XLSX.utils.book_append_sheet(wb, summary, 'Summary');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const d = new Date();
  const name = `whatsapp-log-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}.xlsx`;
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Cache-Control': 'no-store',
  });
  res.send(buf);
});

app.post('/api/pause', (req, res) => {
  if (job.status === 'running') {
    job.status = 'paused';
    pushJob();
  }
  res.json({ status: job.status });
});
app.post('/api/resume', (req, res) => {
  if (job.status === 'paused') {
    job.status = 'running';
    pushJob();
  }
  res.json({ status: job.status });
});
app.post('/api/stop', (req, res) => {
  if (job.status === 'running' || job.status === 'paused') {
    job.status = 'stopped';
    pushJob();
  }
  res.json({ status: job.status });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log('WhatsApp Sender is running. Keep this window open while sending.');
  console.log('Open ' + url);
  // Open the page automatically when running as the packaged program.
  if (IS_PACKAGED && !process.env.NO_OPEN) {
    const { exec } = require('child_process');
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. WhatsApp Sender may already be running: close the other window, then start again.`);
  } else {
    console.error('Server error:', e.message);
  }
  setTimeout(() => process.exit(1), 15000); // leave the message on screen for a while
});

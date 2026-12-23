// ============================================================
//  UIB AI ENGINE SWITCH — Claude (cloud), the office AI, or Ollama here
//  ------------------------------------------------------------
//  Every AI feature calls the Supabase "claude" function with an
//  Anthropic Messages request. When the engine is Ollama, this file
//  answers those calls from an Ollama server instead, in the same
//  shape, so no feature needs to change:
//    • system + messages  → Ollama /api/chat messages
//    • images             → Ollama "images" (vision model)
//    • PDFs               → text via pdf.js; scanned pages → images
//    • stream:true        → replayed as Anthropic-style SSE events
//  "office" is the agency's own AI computer, reached from any device through
//  the Supabase "local-ai" function (see LOCAL-AI-SETUP.md). "ollama" is an
//  Ollama on the very computer the page is open on.
//  Settings: agency default in app_store "aiSettings" (admins), with an
//  optional per-device override (localStorage "uibAiDevice"), because
//  Ollama lives on one machine. If Ollama can't be reached and fallback
//  is on, the call goes to Claude as before.
// ============================================================
(function () {
    'use strict';
    const A = window.UIBAuth || {};
    const SB = A.SUPABASE_URL || ((window.UIB_CONFIG || {}).SUPABASE_URL || 'https://jgjmobktucyimupelfxd.supabase.co');
    const ANON = A.SUPABASE_ANON || '';
    const DEFAULTS = { engine: 'claude', url: 'http://localhost:11434', model: 'llama3.1:8b', visionModel: 'llama3.2-vision', fallback: true, officeModel: 'maxai-122b' };
    // Calls that ask for this model are transcribing money line by line
    // (commission statements); they stay on Claude when the office AI is on.
    const KEEP_ON_CLAUDE = /^claude-sonnet-5-5/;
    const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
    const _fetch = window.fetch.bind(window);
    let agency = null, agencyAt = 0;

    function deviceCfg() { try { return JSON.parse(localStorage.getItem('uibAiDevice') || 'null'); } catch (e) { return null; } }
    async function agencyCfg() {
        if (agency && Date.now() - agencyAt < 5 * 60 * 1000) return agency;
        try {
            const tok = (A.token && A.token()) || ANON;
            const r = await _fetch(SB + '/rest/v1/app_store?select=value&key=eq.aiSettings', { headers: { apikey: ANON, Authorization: 'Bearer ' + tok } });
            const rows = r.ok ? await r.json() : [];
            agency = Object.assign({}, DEFAULTS, (rows[0] && rows[0].value) || {});
        } catch (e) { agency = agency || Object.assign({}, DEFAULTS); }
        agencyAt = Date.now();
        return agency;
    }
    async function settings() { return Object.assign({}, await agencyCfg(), deviceCfg() || {}); }

    // ── PDF → text (and page images for scans) ─────────────────
    let pdfjsLoading = null;
    function loadPdfJs() {
        if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
        if (pdfjsLoading) return pdfjsLoading;
        pdfjsLoading = new Promise((res, rej) => {
            const s = document.createElement('script'); s.src = PDFJS + 'pdf.min.js';
            s.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js'; res(window.pdfjsLib); };
            s.onerror = () => rej(new Error('Could not load the PDF reader.'));
            document.head.appendChild(s);
        });
        return pdfjsLoading;
    }
    function b64ToBytes(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
    async function pdfToParts(b64) {
        const lib = await loadPdfJs();
        const doc = await lib.getDocument({ data: b64ToBytes(b64) }).promise;
        const pages = Math.min(doc.numPages, 40);
        let text = '';
        for (let i = 1; i <= pages; i++) {
            const pg = await doc.getPage(i); const tc = await pg.getTextContent();
            text += `\n--- Page ${i} ---\n` + tc.items.map(t => t.str).join(' ');
        }
        const images = [];
        if (text.replace(/--- Page \d+ ---|\s/g, '').length < 40 * pages) {   // scanned: little or no text layer
            for (let i = 1; i <= Math.min(pages, 6); i++) {
                const pg = await doc.getPage(i); const vp = pg.getViewport({ scale: 1.6 });
                const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
                await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
                images.push(c.toDataURL('image/jpeg', 0.85).split(',')[1]);
            }
        }
        return { text: text.trim(), images, pages: doc.numPages };
    }

    // ── Anthropic request → Ollama request ─────────────────────
    async function toOllama(p, cfg) {
        const msgs = [];
        if (p.system) msgs.push({ role: 'system', content: Array.isArray(p.system) ? p.system.map(b => b.text || '').join('\n') : String(p.system) });
        let usesImages = false;
        for (const m of (p.messages || [])) {
            if (typeof m.content === 'string') { msgs.push({ role: m.role, content: m.content }); continue; }
            const texts = [], images = [];
            for (const b of (m.content || [])) {
                if (b.type === 'text') texts.push(b.text || '');
                else if (b.type === 'image' && b.source && b.source.data) images.push(b.source.data);
                else if (b.type === 'document' && b.source && b.source.data) {
                    const d = await pdfToParts(b.source.data);
                    texts.push(`[Attached PDF, ${d.pages} page(s)]\n${d.text || '(no text layer — see the page images)'}`);
                    images.push(...d.images);
                }
            }
            const out = { role: m.role, content: texts.join('\n\n') };
            if (images.length) { out.images = images; usesImages = true; }
            msgs.push(out);
        }
        return {
            model: usesImages ? (cfg.visionModel || cfg.model) : cfg.model,
            messages: msgs, stream: false,
            options: { num_predict: Math.min(p.max_tokens || 4096, 16000), temperature: typeof p.temperature === 'number' ? p.temperature : 0.2 },
        };
    }

    // ── Ollama reply → Anthropic-shaped Response ───────────────
    function asAnthropic(text, model, stream, stop) {
        stop = stop || 'end_turn';
        if (!stream) {
            return new Response(JSON.stringify({ id: 'ollama', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: stop }),
                { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, data))}\n\n`;
        const body = ev('message_start', { message: { id: 'ollama', type: 'message', role: 'assistant', model, content: [] } })
            + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
            + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
            + ev('content_block_stop', { index: 0 })
            + ev('message_delta', { delta: { stop_reason: stop } })
            + ev('message_stop', {});
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }

    async function viaOllama(p, cfg) {
        const req = await toOllama(p, cfg);
        const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10 * 60 * 1000);
        try {
            const r = await _fetch(cfg.url.replace(/\/+$/, '') + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req), signal: ctl.signal });
            if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(`Ollama returned HTTP ${r.status}: ${t.slice(0, 200)}`); }
            const data = await r.json();
            return { text: (data.message && data.message.content) || '', model: req.model };
        } finally { clearTimeout(timer); }
    }

    // ── Office AI: same request, through Supabase to the office PC ──
    async function officeFetch(init) {
        const tok = (A.token && A.token()) || ANON;
        return _fetch(SB + '/functions/v1/local-ai', Object.assign({ headers: { apikey: ANON, Authorization: 'Bearer ' + tok, 'content-type': 'application/json' } }, init));
    }
    async function officeError(r) { const d = await r.json().catch(() => ({})); return new Error(d.error || d.message || ('HTTP ' + r.status)); }
    async function viaOffice(p, cfg) {
        const model = cfg.officeModel || DEFAULTS.officeModel;
        const req = await toOllama(p, { model, visionModel: model });
        const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 7 * 60 * 1000);
        try {
            const r = await officeFetch({ method: 'POST', body: JSON.stringify(req), signal: ctl.signal });
            if (!r.ok) throw await officeError(r);
            // JSON lines; blank ones only keep the connection open.
            let text = '', end = null;
            for (const line of (await r.text()).split('\n')) {
                if (!line.trim()) continue;
                const d = JSON.parse(line);
                if (d.error) throw new Error(d.error);
                text += (d.message && d.message.content) || '';
                if (d.done) end = d;
            }
            if (!end) throw new Error('The answer was cut off.');
            if (!text.trim()) throw new Error('The answer was empty.');
            // Ran out of room: half a JSON answer is worse than asking Claude.
            const cut = end.done_reason === 'length';
            if (cut && cfg.fallback !== false) throw new Error('The answer was too long for the office AI.');
            return { text, model, stop: cut ? 'max_tokens' : 'end_turn' };
        } finally { clearTimeout(timer); }
    }
    async function testOffice() {
        const r = await officeFetch({ method: 'GET' });
        if (!r.ok) throw await officeError(r);
        return ((await r.json()).models || []).map(m => m.name);
    }

    // ── Intercept calls to the claude function ─────────────────
    window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (!/\/functions\/v1\/claude(\?|$)/.test(url) || !init || !init.body) return window.__uibAiNext(input, init);
        const cfg = await settings();
        const office = cfg.engine === 'office';
        if (!office && cfg.engine !== 'ollama') return window.__uibAiNext(input, init);
        let p; try { const raw = JSON.parse(init.body); p = raw.body || raw; } catch (e) { return window.__uibAiNext(input, init); }
        if (office && KEEP_ON_CLAUDE.test(p.model || '')) return window.__uibAiNext(input, init);
        try {
            const out = await (office ? viaOffice : viaOllama)(p, cfg);
            if (window.UIBAudit) UIBAudit.log('ai_request', office ? 'office' : 'ollama', { model: out.model });
            return asAnthropic(out.text, out.model, p.stream === true, out.stop);
        } catch (e) {
            console.warn('Local AI call failed:', e);
            if (cfg.fallback !== false) { if (window.UIBAudit) UIBAudit.log('ai_request', 'claude-fallback', { reason: String(e.message || e).slice(0, 120) }); return window.__uibAiNext(input, init); }
            return new Response(JSON.stringify({ error: { type: 'ollama_error', message: office ? 'Office AI: ' + (e.message || e) : 'The local AI (Ollama) could not be reached at ' + cfg.url + '. ' + (e.message || e) } }), { status: 502, headers: { 'content-type': 'application/json' } });
        }
    };
    window.__uibAiNext = _fetch;

    // ── Attachments: shared by every AI chat ───────────────────
    // What one message may carry. Base64 adds a third, and the AI refuses
    // requests over 32 MB.
    const MAX_ATTACH_BYTES = 18 * 1024 * 1024;
    const MAX_IMAGE_SIDE = 1568;    // the AI shrinks anything larger anyway

    // Screenshots pasted into a chat box, as files with names of their own
    // (the browser calls every one "image.png"). Cells or text copied from
    // Office also carry a picture; those paste as text, so this returns [].
    let pasteCount = 0;
    function pastedFiles(e) {
        const cd = e.clipboardData;
        const files = Array.from((cd && cd.files) || []);
        if (!files.length || (cd.getData('text/plain') || '').trim()) return [];
        return files.map(f => {
            if (!/^image\.\w+$/i.test(f.name || 'image.png')) return f;
            const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            const d = new Date(), p = n => String(n).padStart(2, '0');
            return new File([f], `Screenshot ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())} #${++pasteCount}.${ext}`, { type: f.type });
        });
    }

    // A picture as the AI should get it: { media_type, data }. Phone photos are
    // scaled down so several fit in one message; small ones go as they are.
    async function imageForAI(file) {
        let bmp;
        try { bmp = await createImageBitmap(file); }
        catch (e) { throw new Error('this picture format can\'t be opened here. Save it as JPG or PNG and try again.'); }
        const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bmp.width, bmp.height));
        let out = file;
        if (scale < 1 || !/^image\/(png|jpeg)$/.test(file.type) || file.size > 3 * 1024 * 1024) {
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
            const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
            g.drawImage(bmp, 0, 0, c.width, c.height);
            out = await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('this picture could not be read.')), 'image/jpeg', 0.9));
        }
        bmp.close();
        const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error('the file could not be read.')); r.readAsDataURL(out); });
        return { media_type: out.type, data: url.split(',')[1] };
    }

    // Word, Excel and text files, as text. null for anything else.
    const MAX_DOC_CHARS = 150000;
    const scripts = {};
    function loadScript(src) {
        return scripts[src] || (scripts[src] = new Promise((res, rej) => {
            const s = document.createElement('script'); s.src = src; s.onload = res;
            s.onerror = () => { delete scripts[src]; rej(new Error('the file reader could not be loaded. Check your connection and try again.')); };
            document.head.appendChild(s);
        }));
    }
    async function documentText(file) {
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        let text;
        if (ext === 'docx') {
            if (!window.mammoth) await loadScript('https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js');
            try { text = (await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value; }
            catch (e) { throw new Error('this Word file could not be read. Save it as PDF and try again.'); }
        } else if (ext === 'xlsx' || ext === 'xls') {
            if (!window.XLSX) await loadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js');
            try {
                const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
                text = wb.SheetNames.map(n => `=== Sheet: ${n} ===\n` + window.XLSX.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false })).join('\n');
            } catch (e) { throw new Error('this Excel file could not be read. Save it again as .xlsx and try again.'); }
        } else if (ext === 'doc') {
            throw new Error('old Word files (.doc) can\'t be read. Save it as .docx or PDF and try again.');
        } else if (/^(csv|tsv|txt|md|json|htm|html|eml)$/.test(ext) || /^text\//.test(file.type)) {
            text = await file.text();
        } else return null;
        if (!text.replace(/=== Sheet: .* ===|[\s,]/g, '')) throw new Error('no text was found in this file.');
        return { text: text.slice(0, MAX_DOC_CHARS), truncated: text.length > MAX_DOC_CHARS };
    }

    // ── Client records (amsClientData): shared by both apps' chats ──
    const CLIENT_FIELDS = {
        companyName: 'Company name', dba: 'DBA', fein: 'FEIN', entityType: 'Entity type', yearStarted: 'Year started', bizDesc: 'Nature of business',
        firstName: 'First name', lastName: 'Last name', contactFirst: 'Contact first name', contactLast: 'Contact last name', contactTitle: 'Contact title',
        dob: 'Date of birth', gender: 'Gender', marital: 'Marital status', ssn4: 'SSN (last 4)', phone1: 'Phone', phone2: 'Phone 2', email: 'Email',
        prefContact: 'Preferred contact', address: 'Address', city: 'City', state: 'State', zip: 'ZIP',
        dlNum: "Driver's license #", dlState: 'DL state', dlExp: 'DL expires', language: 'Language', referral: 'Referred by'
    };
    const CLIENT_CONTACT_SHAPE = `{ "companyName": "business name", "dba": "", "fein": "", "entityType": "", "yearStarted": "", "bizDesc": "nature of business", "contactFirst": "business owner or contact", "contactLast": "", "contactTitle": "", "firstName": "person only", "lastName": "person only", "dob": "YYYY-MM-DD", "gender": "Male|Female", "marital": "Single|Married|Divorced|Widowed", "ssn4": "last 4 of SSN only", "phone1": "", "phone2": "", "email": "", "prefContact": "", "address": "street address", "city": "", "state": "2-letter", "zip": "", "dlNum": "", "dlState": "2-letter", "dlExp": "YYYY-MM-DD", "language": "", "referral": "" }`;
    const CLIENT_OTHER_RULE = '"otherInfo" holds EVERY other fact in the documents that has no field of its own (e.g. spouse, prior carrier, claims, mortgagee, coverages, limits, deductibles, property details, payment plan), as {"label": "", "value": ""}, so nothing is lost. Never put a full Social Security, bank account or card number anywhere: last 4 digits only.';

    const clean = v => (v == null || typeof v === 'object') ? '' : String(v).trim();
    // Last line of defence for the rule above, whatever the AI wrote.
    const mask = s => clean(s).replace(/\b\d{3}-\d{2}-(\d{4})\b/g, '***-**-$1').replace(/\b(?:\d{4}[ -]?){3}\d{1,7}\b/g, n => '****' + n.replace(/\D/g, '').slice(-4));
    const SECRET = /\bssn\b|social sec|\baccount\b|routing|credit card|debit card|card (number|no|#)/i;
    const other = o => SECRET.test(o.label || '') ? mask(o.value).replace(/\d(?:[ -]?\d){7,}/g, n => '****' + n.replace(/\D/g, '').slice(-4)) : mask(o.value);

    // Adds what was read to a client record. Blanks are filled; a value already
    // on file is never replaced, only reported. The rest goes into one note.
    // c: { contact, drivers, vehicles, policies, otherInfo }
    function fillClient(rec, c, by, files) {
        const filled = [], different = [];
        const ct = c.contact || {};
        Object.keys(CLIENT_FIELDS).forEach(f => {
            let v = clean(ct[f]);
            if (f === 'ssn4') v = v.replace(/\D/g, '').slice(-4);
            if (!v) return;
            if (!clean(rec[f])) { rec[f] = v; filled.push([CLIENT_FIELDS[f], v]); }
            else if (clean(rec[f]).toLowerCase() !== v.toLowerCase()) different.push([CLIENT_FIELDS[f], clean(rec[f]), v]);
        });
        const lines = [];
        const list = a => Array.isArray(a) ? a.filter(x => x && typeof x === 'object') : [];
        list(c.drivers).forEach(d => lines.push('Driver: ' + [mask([d.firstName, d.lastName].filter(Boolean).join(' ')), d.dob && 'born ' + clean(d.dob), d.dl && 'license ' + clean(d.dl)].filter(Boolean).join(', ')));
        list(c.vehicles).forEach(v => lines.push('Vehicle: ' + [[v.year, v.make, v.model].filter(Boolean).join(' '), v.vin && 'VIN ' + clean(v.vin)].filter(Boolean).join(', ')));
        list(c.policies).forEach(p => lines.push('Policy: ' + [p.company, p.lineOfBusiness, p.policyNumber && '#' + p.policyNumber, p.effectiveDate && 'effective ' + p.effectiveDate, p.expirationDate && 'expires ' + p.expirationDate, p.totalPremium && 'premium $' + p.totalPremium].map(clean).filter(Boolean).join(', ')));
        different.forEach(([label, , v]) => lines.push(`${label} in the document is different: ${v}`));
        list(c.otherInfo).forEach(o => { if (clean(o.value)) lines.push(`${mask(o.label) || 'Other'}: ${other(o)}`); });
        const now = new Date();
        if (lines.length) {
            const text = `Read by Max AI${files && files.length ? ' from ' + files.join(', ') : ''}:\n` + lines.join('\n');
            const notes = Array.isArray(rec.notes) ? rec.notes : [];
            if (!notes.some(n => n && n.text === text)) {
                rec.notes = notes.concat({ text, author: by || 'Max AI', date: now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) });
            }
        }
        rec.updatedAt = now.toISOString();
        return { filled, different, lines };
    }

    // Chats resend the whole conversation every time. Keep the newest
    // attachments and replace the ones that no longer fit with a note.
    function trimAttachments(messages) {
        let room = MAX_ATTACH_BYTES * 4 / 3;
        for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (!Array.isArray(m.content)) continue;
            const size = m.content.reduce((n, b) => n + ((b.source && b.source.data) || '').length, 0);
            if (!size) continue;
            if (size <= room || i === messages.length - 1) { room -= size; continue; }
            room = 0;
            m.content = m.content.map(b => b.source ? { type: 'text', text: '[attached earlier, no longer available; ask the user to attach it again if you need it]' } : b);
        }
        return messages;
    }

    // ── Settings helpers for the admin screen ──────────────────
    async function testOllama(url) {
        const base = String(url || DEFAULTS.url).replace(/\/+$/, '');
        try {
            const r = await _fetch(base + '/api/tags');
            if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { reason: 'http' });
            const d = await r.json(); return (d.models || []).map(m => m.name);
        } catch (e) {
            if (e.reason) throw e;
            // Tell apart "Ollama isn't running" from "Ollama is running but
            // refuses this site": an opaque request still reaches a running
            // server even when the site isn't in OLLAMA_ORIGINS.
            let running = false;
            try { await _fetch(base + '/api/tags', { mode: 'no-cors' }); running = true; } catch (err) {}
            throw Object.assign(new Error(running ? 'origin' : 'down'), { reason: running ? 'origin' : 'down' });
        }
    }
    async function saveAgency(v) {
        const tok = (A.token && A.token()) || ANON;
        const res = await _fetch(SB + '/rest/v1/app_store', { method: 'POST', headers: { apikey: ANON, Authorization: 'Bearer ' + tok, 'content-type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify([{ key: 'aiSettings', value: Object.assign({}, DEFAULTS, v), updated_at: new Date().toISOString() }]) });
        if (!res.ok) throw new Error('Could not save (HTTP ' + res.status + ').');
        agency = Object.assign({}, DEFAULTS, v); agencyAt = Date.now();
    }
    function saveDevice(v) { try { if (v) localStorage.setItem('uibAiDevice', JSON.stringify(v)); else localStorage.removeItem('uibAiDevice'); } catch (e) {} }
    window.UIBAI = { settings, agencyCfg, deviceCfg, saveAgency, saveDevice, testOllama, testOffice, DEFAULTS,
        pastedFiles, imageForAI, documentText, trimAttachments, MAX_ATTACH_BYTES,
        CLIENT_FIELDS, CLIENT_CONTACT_SHAPE, CLIENT_OTHER_RULE, fillClient };
})();

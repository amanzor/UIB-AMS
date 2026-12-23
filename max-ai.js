// ============================================================
//  MAX AI — local document reader for the AMS (Ollama)
//  ------------------------------------------------------------
//  A chat box that talks to an Ollama server (default the user's own
//  computer, http://localhost:11434) running a vision model (default
//  qwen3.5:4b). Drop a screenshot or PDF while a client is open: Max
//  reads it, and shows the changes it would make to that client's
//  contact info and policies. Nothing is saved until you tick what you
//  want and press Apply.
//
//  Ollama must allow the AMS sites to call it. On the computer running
//  Ollama, set the environment variable
//      OLLAMA_ORIGINS=https://uib-ams.vercel.app,https://uib-binderbook.vercel.app
//  and restart Ollama.
// ============================================================
(function () {
    'use strict';
    if (window.MaxAI) return;

    const CFG_KEY = 'maxAiConfig';
    const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    function cfg() {
        let c = {};
        try { c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}') || {}; } catch (e) {}
        return { engine: c.engine === 'ollama' ? 'ollama' : 'claude', url: (c.url || 'http://localhost:11434').replace(/\/+$/, ''), model: c.model || 'qwen3.5:4b' };
    }
    function saveCfg(c) { try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (e) {} }

    // Contact fields Max may fill, with labels for the review table.
    const FIELDS = [
        ['companyName', 'Company name'], ['dba', 'DBA'], ['fein', 'FEIN'], ['entityType', 'Entity type'], ['bizDesc', 'Nature of business'],
        ['firstName', 'First name'], ['lastName', 'Last name'],
        ['contactFirst', 'Contact first name'], ['contactLast', 'Contact last name'], ['contactTitle', 'Contact title'],
        ['dob', 'Date of birth'], ['phone1', 'Phone'], ['phone2', 'Phone 2'], ['email', 'Email'],
        ['address', 'Street address'], ['city', 'City'], ['state', 'State'], ['zip', 'ZIP'],
        ['dlNum', "Driver's license #"], ['dlState', 'DL state'], ['dlExp', 'DL expiration']
    ];
    const POL_FIELDS = [['company', 'Carrier'], ['lineOfBusiness', 'Line of business'], ['effectiveDate', 'Effective'], ['expirationDate', 'Expiration'], ['totalPremium', 'Premium']];

    const SYSTEM = `You read insurance documents and screenshots (dec pages, ID cards, applications, carrier portal screens, renewal notices) for an insurance agency.
Return ONLY a JSON object, no other text, in this shape (omit anything you cannot read; never guess):
{"contact":{"companyName":"","dba":"","fein":"","entityType":"","bizDesc":"","firstName":"","lastName":"","contactFirst":"","contactLast":"","contactTitle":"","dob":"YYYY-MM-DD","phone1":"","phone2":"","email":"","address":"","city":"","state":"2-letter","zip":"","dlNum":"","dlState":"","dlExp":"YYYY-MM-DD"},
 "policies":[{"policyNumber":"","company":"","lineOfBusiness":"","effectiveDate":"YYYY-MM-DD","expirationDate":"YYYY-MM-DD","totalPremium":0}],
 "summary":"one short sentence describing the document"}
For a business: put the business in companyName and the owner/contact person in contactFirst/contactLast/contactTitle. For a person: use firstName/lastName.`;

    let pending = [];   // { name, images:[b64], text }
    let busy = false;
    let lastResult = null;

    // ── UI ───────────────────────────────────────────────────
    function build() {
        if (document.getElementById('maxAiPanel')) return;
        const p = document.createElement('div');
        p.id = 'maxAiPanel';
        p.style.cssText = 'display:flex;width:100%;height:620px;max-height:calc(100vh - 220px);min-height:420px;background:#fff;border:1px solid #cbd5e1;border-radius:16px;box-shadow:0 6px 20px rgba(15,23,42,.08);flex-direction:column;overflow:hidden;font-family:inherit;';
        p.innerHTML = `
          <div style="background:linear-gradient(135deg,#0f172a,#334155);color:#fff;padding:12px 14px;display:flex;align-items:center;gap:8px;">
            <div style="flex:1;"><div style="font-weight:800;font-size:15px;">🤖 Max AI</div>
              <div id="maxAiSub" style="font-size:11px;opacity:.8;"></div></div>
            <button type="button" onclick="MaxAI.teach()" title="Teach Max your agency's CSR procedures (admins)" style="background:rgba(255,255,255,.15);border:none;color:#fff;border-radius:8px;padding:5px 8px;cursor:pointer;">📘 Teach</button>
            <button type="button" onclick="MaxAI.settings()" title="Settings" style="background:rgba(255,255,255,.15);border:none;color:#fff;border-radius:8px;padding:5px 8px;cursor:pointer;">⚙</button>
          </div>
          <div id="maxAiMsgs" style="flex:1;overflow-y:auto;padding:12px;background:#f8fafc;display:flex;flex-direction:column;gap:10px;font-size:13px;"></div>
          <div id="maxAiFiles" style="display:none;padding:6px 12px;background:#eef2ff;font-size:12px;color:#3730a3;"></div>
          <div id="maxAiDrop" style="padding:10px;border-top:1px solid #e2e8f0;display:flex;gap:8px;align-items:flex-end;">
            <button type="button" onclick="document.getElementById('maxAiFile').click()" title="Attach screenshots or PDFs (several at once)" style="flex-shrink:0;width:40px;height:40px;border-radius:10px;border:1.5px solid #cbd5e1;background:#fff;cursor:pointer;font-size:18px;">📎</button>
            <input type="file" id="maxAiFile" accept="image/*,application/pdf" multiple style="display:none;">
            <textarea id="maxAiInput" rows="2" placeholder="Drop or paste screenshots and PDFs, or ask Max…" style="flex:1;border:1.5px solid #cbd5e1;border-radius:10px;padding:8px 10px;font-size:13px;font-family:inherit;resize:none;"></textarea>
            <button type="button" id="maxAiSend" onclick="MaxAI.send()" style="flex-shrink:0;height:40px;padding:0 14px;border:none;border-radius:10px;background:#0f172a;color:#fff;font-weight:700;cursor:pointer;">Send</button>
          </div>`;
        (document.getElementById('tabMaxAi') || document.body).appendChild(p);
        document.getElementById('maxAiFile').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
        document.getElementById('maxAiInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
        document.getElementById('maxAiInput').addEventListener('paste', e => {
            const files = window.UIBAI && UIBAI.pastedFiles ? UIBAI.pastedFiles(e) : [...(e.clipboardData && e.clipboardData.files || [])];
            if (files.length) { e.preventDefault(); addFiles(files); }
        });
        p.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); });
        p.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); addFiles(e.dataTransfer.files); });
        say('assistant', 'Hi! I\'m your CSR assistant for this client. Drop a **screenshot or PDF** (dec page, renewal offer, cancellation notice) or just tell me what to do — e.g. **"renew the Progressive auto, same policy #, new premium $1,240"**, **"cancel the home policy effective 12/31, insured request"** or **"update her phone to 305-555-1234"**. I open the normal form pre-filled; nothing is saved until you press **Save / Apply**.');
        refreshSub();
    }
    // Max's "Claude" setting follows the agency's AI Engine (uib-ai.js), which
    // may be answering from the office AI server instead.
    let agencyEngine = 'Claude';
    async function readAgencyEngine() {
        if (!window.UIBAI) return;
        try { const s = await UIBAI.settings(); agencyEngine = s.engine === 'office' ? 'Office AI' : s.engine === 'ollama' ? 'Ollama' : 'Claude'; refreshSub(); } catch (e) {}
    }
    function refreshSub() {
        const s = document.getElementById('maxAiSub'); if (!s) return;
        const c = cfg();
        const client = activeClientName();
        s.textContent = `${c.engine === 'ollama' ? 'Qwen (' + c.model + ')' : agencyEngine} · ${client ? 'Client: ' + client : 'No client open'}`;
    }
    function toggle() { if (typeof amsShowTab === 'function') amsShowTab('maxAi'); }
    // Place the chat box inside the client page's Max AI tab.
    function mount(hostId) {
        build();
        const host = document.getElementById(hostId), p = document.getElementById('maxAiPanel');
        if (host && p && p.parentElement !== host) host.appendChild(p);
        refreshSub(); readAgencyEngine();
        setTimeout(() => document.getElementById('maxAiInput')?.focus(), 50);
    }
    function say(who, html, raw) {
        const box = document.getElementById('maxAiMsgs'); if (!box) return null;
        const d = document.createElement('div');
        d.style.cssText = who === 'user'
            ? 'align-self:flex-end;background:#0f172a;color:#fff;border-radius:12px 12px 2px 12px;padding:8px 11px;max-width:85%;white-space:pre-wrap;'
            : 'align-self:flex-start;background:#fff;border:1px solid #e2e8f0;border-radius:12px 12px 12px 2px;padding:9px 11px;max-width:95%;';
        d.innerHTML = raw ? html : esc(html).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
        box.appendChild(d); box.scrollTop = box.scrollHeight;
        return d;
    }

    // ── Files ────────────────────────────────────────────────
    function readAsDataURL(f) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); }); }
    function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s); }); }
    async function pdfToImages(file) {
        if (!window.pdfjsLib) { await loadScript(PDFJS); window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; }
        const doc = await window.pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
        const images = []; let text = '';
        for (let i = 1; i <= Math.min(doc.numPages, 4); i++) {
            const page = await doc.getPage(i);
            try { const tc = await page.getTextContent(); text += tc.items.map(t => t.str).join(' ') + '\n'; } catch (e) {}
            const vp = page.getViewport({ scale: 1.6 });
            const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
            await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
            images.push(c.toDataURL('image/jpeg', 0.85).split(',')[1]);
        }
        return { images, text: text.trim().slice(0, 12000) };
    }
    async function addFiles(list) {
        build();
        for (const f of [...(list || [])]) {
            try {
                if (/pdf/i.test(f.type) || /\.pdf$/i.test(f.name)) {
                    const r = await pdfToImages(f);
                    const pdf64 = (await readAsDataURL(f)).split(',')[1];
                    pending.push({ name: f.name, images: r.images, text: r.text, pdf: pdf64 });
                } else if (/^image\//.test(f.type)) {
                    const img = await UIBAI.imageForAI(f);
                    pending.push({ name: f.name || 'screenshot.png', images: [img.data], mime: img.media_type, text: '' });
                } else { say('assistant', `I can read screenshots and PDFs — "${f.name}" isn't one.`); }
            } catch (e) { say('assistant', 'Could not read ' + f.name + ': ' + (e.message || e)); }
        }
        showFiles();
    }
    function removeFile(i) { pending.splice(i, 1); showFiles(); }
    function showFiles() {
        const fl = document.getElementById('maxAiFiles');
        fl.style.display = pending.length ? '' : 'none';
        fl.innerHTML = pending.map((p, i) => `📎 ${esc(p.name)} <a href="#" onclick="MaxAI.removeFile(${i});return false;" title="Remove" style="text-decoration:none;font-weight:700;">✕</a>`).join(' · ') + (pending.length ? ' <a href="#" onclick="MaxAI.clearFiles();return false;" style="margin-left:6px;">clear</a>' : '');
    }
    function clearFiles() { pending = []; const fl = document.getElementById('maxAiFiles'); if (fl) fl.style.display = 'none'; }

    // ── Ollama ───────────────────────────────────────────────
    // Claude through the AMS's existing "claude" Supabase helper (works anywhere).
    async function claudeAsk(system, text, files) {
        if (typeof aiCallAPI !== 'function') throw new Error('The Claude helper is not available on this page.');
        const content = [];
        (files || []).forEach((f, i) => {
            if (files.length > 1) content.push({ type: 'text', text: `Attached file ${i + 1} of ${files.length}: ${f.name}` });
            if (f.pdf) content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.pdf } });
            else f.images.forEach(b64 => content.push({ type: 'image', source: { type: 'base64', media_type: f.mime || 'image/png', data: b64 } }));
        });
        content.push({ type: 'text', text });
        const r = await aiCallAPI(system, [{ role: 'user', content }], 4000);
        return String((r && r.text) || '');
    }
    async function ask(system, text, files, json) {
        if (cfg().engine === 'claude') return claudeAsk(system, text, files);
        const images = (files || []).flatMap(f => f.images);
        const user = { role: 'user', content: text }; if (images.length) user.images = images;
        return ollama([{ role: 'system', content: system }, user], json);
    }
    async function ollama(messages, json) {
        const c = cfg();
        let res;
        try {
            res = await fetch(c.url + '/api/chat', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: c.model, messages, stream: false, think: false, format: json ? 'json' : undefined, options: { temperature: 0 } })
            });
        } catch (e) {
            throw new Error(`Can't reach Ollama at ${c.url}. Make sure Ollama is running on this computer and allows this site: set OLLAMA_ORIGINS=${location.origin} (then restart Ollama).`);
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('Ollama HTTP ' + res.status) + (res.status === 404 ? ` — is the model "${c.model}" pulled? Run: ollama pull ${c.model}` : ''));
        return String((data.message && data.message.content) || '');
    }

    // ── Client context ───────────────────────────────────────
    function activeKey() { return (typeof amsActiveKey !== 'undefined' && amsActiveKey) ? amsActiveKey : ''; }
    function activeClientName() { const k = activeKey(); const c = k && typeof amsClientIndex !== 'undefined' ? amsClientIndex[k] : null; return c ? c.displayName : ''; }

    async function send() {
        if (busy) return;
        build();
        const input = document.getElementById('maxAiInput');
        const text = (input.value || '').trim();
        if (!text && !pending.length) return;
        const files = pending; clearFiles(); input.value = '';
        say('user', (files.length ? files.map(f => '📎 ' + f.name).join('\n') + (text ? '\n' : '') : '') + text);
        busy = true; const sendBtn = document.getElementById('maxAiSend'); sendBtn.disabled = true;
        const wait = say('assistant', files.length ? `🔎 Reading ${files.length > 1 ? 'the ' + files.length + ' files' : 'the document'}… (this can take up to a minute)` : '…');
        try {
            if (files.length) {
                const pdfText = cfg().engine === 'ollama' ? files.filter(f => f.text).map(f => files.length > 1 ? '--- ' + f.name + ' ---\n' + f.text : f.text).join('\n') : '';
                const userMsg = (text ? text + '\n\n' : '') + (files.length > 1 ? 'Extract the client and policy information from all ' + files.length + ' attached files. Combine them into ONE JSON object: one contact, and every different policy once in "policies".' : 'Extract the client and policy information from the attached document.') + (pdfText ? '\n\nText found in the PDF:\n' + pdfText : '');
                const out = await ask(SYSTEM, userMsg, files, true);
                wait.remove();
                let obj = null;
                try { obj = JSON.parse(out); } catch (e) { const m = out.match(/\{[\s\S]*\}/); if (m) try { obj = JSON.parse(m[0]); } catch (e2) {} }
                if (!obj) { say('assistant', "I couldn't read structured information from that document. Try a clearer screenshot."); return; }
                review(obj);
            } else {
                if (cfg().engine === 'claude') { const out = await csrChat(text); wait.remove(); showCsrReply(out); }
                else {
                    const ctx = activeClientName() ? `The user is looking at the AMS client "${activeClientName()}".` : '';
                    const out = await ask('You are Max, a helpful assistant inside an insurance agency management system. Be brief. ' + ctx, text, [], false);
                    wait.remove(); say('assistant', out || '(no answer)');
                }
            }
        } catch (e) { wait.remove(); say('assistant', '❌ ' + (e.message || e)); }
        finally { busy = false; sendBtn.disabled = false; refreshSub(); }
    }

    // ── Review & apply ───────────────────────────────────────
    function norm(v) { return String(v == null ? '' : v).trim(); }
    function review(obj) {
        lastResult = obj;
        const key = activeKey();
        const contact = obj.contact || {};
        const pols = Array.isArray(obj.policies) ? obj.policies.filter(p => p && (p.policyNumber || p.company)) : [];
        if (!key) {
            say('assistant', (obj.summary ? obj.summary + '\n\n' : '') + 'I read the document, but no client is open. Open the client in the AMS, then send it again so I can update them.');
            return;
        }
        const cur = (amsGetClientData()[key]) || {};
        const rows = FIELDS.map(([k, label]) => {
            const nv = norm(contact[k]); if (!nv) return '';
            const ov = norm(cur[k]); if (nv.toLowerCase() === ov.toLowerCase()) return '';
            return `<tr><td><input type="checkbox" class="maxai-c" data-k="${k}" checked></td><td style="font-weight:600;">${esc(label)}</td>
                <td style="color:#94a3b8;text-decoration:${ov ? 'line-through' : 'none'};">${esc(ov || '—')}</td><td style="color:#047857;font-weight:600;">${esc(nv)}</td></tr>`;
        }).join('');
        const client = amsClientIndex[key];
        const polRows = pols.map((p, i) => {
            const num = norm(p.policyNumber).toUpperCase().replace(/\s+/g, '');
            const match = (client.policies || []).find(x => num && norm(x.policyNumber).toUpperCase().replace(/\s+/g, '') === num);
            const changes = POL_FIELDS.map(([k, label]) => {
                const nv = norm(p[k]); if (!nv || nv === '0') return '';
                const ov = match ? norm(match[k] || (k === 'effectiveDate' ? match.effDate : '')) : '';
                if (match && nv.toLowerCase() === ov.toLowerCase()) return '';
                return `${esc(label)}: ${ov ? `<s style="color:#94a3b8;">${esc(ov)}</s> → ` : ''}<b style="color:#047857;">${esc(nv)}</b>`;
            }).filter(Boolean);
            if (!changes.length) return '';
            return `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:7px 9px;margin-top:6px;">
                <label style="display:flex;gap:6px;align-items:flex-start;"><input type="checkbox" class="maxai-p" data-i="${i}" ${match ? 'checked' : ''}>
                <span><b>${esc(p.policyNumber || 'No policy #')}</b> ${match ? '<span style="color:#1d4ed8;font-size:11px;">update existing</span>' : '<span style="color:#b45309;font-size:11px;">not on this client — tick to add as a new policy</span>'}<br>${changes.join('<br>')}</span></label></div>`;
        }).join('');
        if (!rows && !polRows) { say('assistant', (obj.summary ? obj.summary + '\n\n' : '') + 'Everything in this document already matches ' + client.displayName + '. Nothing to update.'); return; }
        say('assistant', `${obj.summary ? esc(obj.summary) + '<br><br>' : ''}Proposed updates for <b>${esc(client.displayName)}</b> — untick anything you don't want:
            ${rows ? `<table style="width:100%;border-collapse:collapse;font-size:12px;margin-top:6px;"><tbody>${rows}</tbody></table>` : ''}
            ${polRows ? `<div style="margin-top:8px;font-weight:700;">Policies</div>${polRows}` : ''}
            <button type="button" onclick="MaxAI.apply(this)" style="margin-top:10px;background:#047857;color:#fff;border:none;border-radius:8px;padding:8px 14px;font-weight:700;cursor:pointer;">✓ Apply to ${esc(client.displayName)}</button>`, true);
    }

    function apply(btn) {
        const key = activeKey(); const obj = lastResult;
        if (!key || !obj) return;
        const box = btn.closest('div');
        const contacts = amsGetClientData();
        const rec = contacts[key] || (contacts[key] = {});
        let n = 0;
        box.querySelectorAll('.maxai-c:checked').forEach(c => { const k = c.dataset.k; const v = norm((obj.contact || {})[k]); if (v) { rec[k] = v; n++; } });
        if (n) { rec.updatedAt = new Date().toISOString(); amsSave('amsClientData', contacts); }
        let pn = 0;
        const picks = [...box.querySelectorAll('.maxai-p:checked')].map(c => obj.policies[+c.dataset.i]).filter(Boolean);
        if (picks.length) {
            const binder = amsGetBinderData();
            const client = amsClientIndex[key];
            picks.forEach((p, i) => {
                const num = norm(p.policyNumber).toUpperCase().replace(/\s+/g, '');
                let e = num && binder.find(x => amsClientKey(x.customerName) === key && norm(x.policyNumber).toUpperCase().replace(/\s+/g, '') === num);
                if (!e) {
                    e = { id: Date.now() + i, entryDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), customerName: client.displayName,
                          agent: (client.policies[0] && client.policies[0].agent) || '', policyType: 'New', policyNumber: p.policyNumber || '', policyStatus: 'Active' };
                    binder.push(e);
                }
                POL_FIELDS.forEach(([k]) => { const v = norm(p[k]); if (v && v !== '0') e[k] = k === 'totalPremium' ? (parseFloat(v.replace(/[$,]/g, '')) || e[k]) : v; });
                if (p.effectiveDate) e.effDate = p.effectiveDate;
                e.updatedAt = Date.now();
                pn++;
            });
            amsSave('binderData', binder);
        }
        if (window.UIBAudit) try { UIBAudit.log('max_ai_update', amsClientIndex[key] && amsClientIndex[key].displayName, { fields: n, policies: pn }); } catch (e) {}
        btn.disabled = true; btn.textContent = `✓ Applied (${n} field${n !== 1 ? 's' : ''}${pn ? `, ${pn} polic${pn !== 1 ? 'ies' : 'y'}` : ''})`;
        try { amsBuildClientIndex(); amsLoadClientDetail(key); } catch (e) {}
    }

    // ── CSR mode: chat with knowledge of the open client, propose actions ──
    // Max never changes anything by itself: each proposed action opens the
    // AMS's own Renew / Cancel form pre-filled (you review and press Save),
    // and client-detail updates go through the same Apply review card.
    const CSR_PLAYBOOK = `You are Max, a senior personal & commercial lines insurance CSR at Universal Insurance Brokers (UIB), a Florida independent agency. You work inside the agency's AMS on ONE open client.
How you work:
- Be accurate and brief. Use only the client data given (contact + policies list). Never invent policy numbers, premiums, carriers or dates. If something needed is missing, ask for it (e.g. "What's the renewal premium on the carrier's offer?").
- Florida/independent-agency practice: renewals usually keep the same policy number unless the carrier issues a new one; a rewrite (Renew A-B) moves the client to a new carrier/policy; cancellations need an effective date and reason; non-pay cancellations follow the carrier's notice; always note what the insured was told.
- When the user asks you to DO something, include ONE fenced json block at the very end:
\`\`\`json
{"actions":[
 {"type":"renew","policyIndex":0,"keepPolicyNumber":true,"newPolicyNumber":"","premium":0,"effectiveDate":"YYYY-MM-DD","termMonths":6,"memo":""},
 {"type":"rewrite","policyIndex":0,"newCarrier":"","newPolicyNumber":"","premium":0,"effectiveDate":"YYYY-MM-DD","termMonths":6,"memo":""},
 {"type":"cancel","policyIndex":0,"date":"YYYY-MM-DD","reason":"Insured Request|Non-Payment|Replacement Coverage|Sold Vehicle / Property|Rewritten with Another Carrier|Carrier / Underwriting|Other","note":""},
 {"type":"update","fields":{"phone1":"","email":"","address":"","city":"","state":"","zip":""}}
]}
\`\`\`
- policyIndex is the "i" of the policy in the list. Only include fields you know; omit the rest. Renewal effective date defaults to the policy's current expiration date.
- A rewrite (Renew A-B) moves the client to a new carrier: ALWAYS ask for the new carrier's premium if you don't have it (it is almost never the old premium). The old policy gets cancelled as "Rewritten with Another Carrier" effective the new start date — the form asks for confirmation.
- Before proposing a new policy, check the policies list for the same carrier + policy number (that would be a duplicate) and say so.
- Outside the json, explain in 1–3 sentences what will happen and anything the CSR must still do (e.g. get signed cancellation request, verify payment).`;
    let csrHistory = [], csrKnowledge = null;
    function loadCsrKnowledge() {
        if (csrKnowledge !== null) return Promise.resolve(csrKnowledge);
        return fetch(AMS_SB_URL + '/rest/v1/app_store?select=value&key=eq.maxAiCsrKnowledge', { headers: AMS_SB_HEADERS })
            .then(r => r.ok ? r.json() : []).then(rows => (csrKnowledge = (rows[0] && rows[0].value && rows[0].value.text) || ''))
            .catch(() => (csrKnowledge = ''));
    }
    function clientSnapshot() {
        const key = activeKey(); const client = key && amsClientIndex[key]; if (!client) return null;
        const cur = (amsGetClientData()[key]) || {};
        const contact = {}; FIELDS.forEach(([k]) => { if (cur[k]) contact[k] = cur[k]; });
        const policies = (client.policies || []).map((p, i) => ({ i, policyNumber: p.policyNumber || '', carrier: p.company || '', line: p.lineOfBusiness || p.policyType || '',
            type: p.policyType || '', status: p.policyStatus || '', effective: p.effectiveDate || p.effDate || '', expiration: p.expirationDate || '', premium: p.totalPremium || 0, agent: p.agent || '' }));
        return { client: client.displayName, contact, policies, today: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) };
    }
    async function csrChat(text) {
        const snap = clientSnapshot();
        const kb = await loadCsrKnowledge();
        const sys = [{ type: 'text', text: CSR_PLAYBOOK + (kb ? '\n\nAGENCY PROCEDURES (follow these):\n' + kb : ''), cache_control: { type: 'ephemeral' } },
            { type: 'text', text: snap ? 'OPEN CLIENT (JSON):\n' + JSON.stringify(snap) : 'No client is open. Ask the user to open a client for actions.' }];
        csrHistory.push({ role: 'user', content: text });
        const reply = await aiCallAPI(sys, csrHistory.slice(-8), 3000);
        const out = (reply && (reply.text || reply)) || '';
        csrHistory.push({ role: 'assistant', content: String(out) });
        return String(out);
    }
    let lastActions = [];
    function showCsrReply(out) {
        const m = out.match(/```json\s*([\s\S]*?)```/);
        let acts = [];
        if (m) { try { acts = (JSON.parse(m[1]).actions || []).filter(a => a && a.type); } catch (e) {} }
        const textPart = out.replace(/```json[\s\S]*?```/, '').trim();
        say('assistant', textPart || (acts.length ? 'Here is what I would do:' : '(no answer)'));
        if (!acts.length) return;
        lastActions = acts;
        const client = amsClientIndex[activeKey()] || { policies: [] };
        const label = a => {
            const p = client.policies[a.policyIndex] || {};
            const pol = esc((p.company || '') + ' ' + (p.policyNumber || ''));
            if (a.type === 'renew') return `🔄 Renew ${pol}` + (a.keepPolicyNumber ? ' (same #)' : a.newPolicyNumber ? ' → #' + esc(a.newPolicyNumber) : '') + (a.premium ? ' · $' + esc(a.premium) : '');
            if (a.type === 'rewrite') return `🔁 Rewrite (Renew A-B) ${pol}`;
            if (a.type === 'cancel') return `⛔ Cancel ${pol}` + (a.date ? ' eff ' + esc(a.date) : '') + (a.reason ? ' · ' + esc(a.reason) : '');
            if (a.type === 'update') return `✏️ Update client details (${Object.keys(a.fields || {}).length} field(s))`;
            return esc(a.type);
        };
        say('assistant', 'Review each step — it opens the normal form pre-filled; nothing saves until you press Save there:<div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">' +
            acts.map((a, i) => `<button type="button" onclick="MaxAI.runAction(${i})" style="text-align:left;background:#fff;border:1.5px solid #0f172a;border-radius:8px;padding:7px 10px;font-weight:600;cursor:pointer;">${label(a)}</button>`).join('') + '</div>', true);
    }
    function runAction(i) {
        const a = lastActions[i], key = activeKey(); if (!a || !key) return;
        const setv = (id, v) => { const el = document.getElementById(id); if (el && v != null && v !== '') { el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); } };
        if (a.type === 'update') { review({ contact: a.fields || {}, policies: [], summary: 'Client details from our conversation.' }); return; }
        const idx = +a.policyIndex;
        if (!(amsClientIndex[key] && amsClientIndex[key].policies[idx])) { say('assistant', 'I could not find that policy on this client.'); return; }
        if (a.type === 'renew') {
            amsPolicyRenew(key, idx);
            setTimeout(() => {
                const k = document.getElementById('amsRnwRenewKeepNum');
                if (a.keepPolicyNumber && k) { k.checked = true; if (typeof amsRnwRenewKeepNum === 'function') amsRnwRenewKeepNum(true); }
                else setv('amsRnwRenewPolicyNum', a.newPolicyNumber);
                setv('amsRnwRenewPremium', a.premium || '');
                setv('amsRnwRenewEff', a.effectiveDate);
                if (a.termMonths) setv('amsRnwRenewTerm', String(a.termMonths));
                setv('amsRnwRenewMemo', a.memo);
                try { amsRnwRenewSyncExp(); amsRnwRenewPremiumChange(); } catch (e) {}
            }, 60);
        } else if (a.type === 'rewrite') {
            amsPolicyRenewAB(key, idx);
            setTimeout(() => {
                const to = document.getElementById('amsRnwAbTo');
                if (to && a.newCarrier) { const o = [...to.options].find(x => x.value.toLowerCase() === String(a.newCarrier).toLowerCase()); if (o) to.value = o.value; else { to.value = '__other'; setv('amsRnwAbToOther', a.newCarrier); } to.dispatchEvent(new Event('change')); }
                setv('amsRnwAbPolicyNum', a.newPolicyNumber); setv('amsRnwAbPremium', a.premium || ''); setv('amsRnwAbEff', a.effectiveDate);
                if (a.termMonths) setv('amsRnwAbTerm', String(a.termMonths));
                setv('amsRnwAbMemo', a.memo); try { amsRnwAbSyncExp(); } catch (e) {}
            }, 60);
        } else if (a.type === 'cancel') {
            amsPolicyCancel(key, idx);
            setTimeout(() => {
                setv('amsRnwCancelDate', a.date);
                const r = document.getElementById('amsRnwCancelReason');
                if (r && a.reason) { const opt = [...r.options].find(o => o.value.toLowerCase() === String(a.reason).toLowerCase()); r.value = opt ? opt.value : 'Other'; r.dispatchEvent(new Event('change')); if (!opt) setv('amsRnwCancelOther', a.reason); }
                setv('amsRnwCancelNote', a.note);
            }, 60);
        }
    }
    // Admins teach Max the agency's own procedures (saved for everyone).
    function teach() {
        const isAdmin = window.UIBAuth && UIBAuth.isAdmin && UIBAuth.isAdmin();
        if (!isAdmin) { say('assistant', 'Only admins can change what Max knows.'); return; }
        loadCsrKnowledge().then(kb => {
            let o = document.getElementById('maxAiTeach'); if (o) o.remove();
            o = document.createElement('div'); o.id = 'maxAiTeach';
            o.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.5);z-index:10060;display:flex;align-items:center;justify-content:center;padding:16px;';
            o.innerHTML = `<div style="background:#fff;border-radius:14px;width:min(760px,100%);max-height:90vh;display:flex;flex-direction:column;overflow:hidden;">
              <div style="background:linear-gradient(135deg,#0f172a,#334155);color:#fff;padding:12px 14px;font-weight:800;">📘 Teach Max — agency CSR procedures</div>
              <div style="padding:12px 14px;font-size:12.5px;color:#475569;">Paste your own procedures, scripts and carrier rules. Max follows them for every client. Example topics: renewal steps, when the policy # changes, cancellation rules per carrier, non-pay process, what to note on every call, required documents, fees, payment options.</div>
              <textarea id="maxAiTeachText" style="margin:0 14px;min-height:340px;border:1.5px solid #cbd5e1;border-radius:10px;padding:10px;font:13px/1.5 inherit;">${esc(kb)}</textarea>
              <div style="display:flex;gap:8px;justify-content:flex-end;padding:12px 14px;"><button type="button" onclick="document.getElementById('maxAiTeach').remove()" style="border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:8px 14px;cursor:pointer;">Cancel</button>
              <button type="button" onclick="MaxAI.saveTeach()" style="border:none;background:#0f172a;color:#fff;border-radius:8px;padding:8px 14px;font-weight:700;cursor:pointer;">Save</button></div></div>`;
            document.body.appendChild(o);
        });
    }
    function saveTeach() {
        const t = document.getElementById('maxAiTeachText').value;
        fetch(AMS_SB_URL + '/rest/v1/app_store', { method: 'POST', headers: Object.assign({}, AMS_SB_HEADERS, { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
            body: JSON.stringify([{ key: 'maxAiCsrKnowledge', value: { text: t, updatedAt: new Date().toISOString() }, updated_at: new Date().toISOString() }]) })
            .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); csrKnowledge = t; document.getElementById('maxAiTeach').remove(); say('assistant', '📘 Saved — I\'ll follow these procedures from now on.'); })
            .catch(e => alert('Could not save: ' + e.message));
    }

    function settings() {
        const c = cfg();
        const eng = prompt('Which AI should Max use?\n\n1 = The agency setting (Claude or the office AI, set in the Binder Book under AI Engine)\n2 = Qwen on Ollama (only on computers running Ollama)', c.engine === 'ollama' ? '2' : '1');
        if (eng === null) return;
        if (String(eng).trim() !== '2') { saveCfg(Object.assign({}, c, { engine: 'claude' })); refreshSub(); readAgencyEngine(); say('assistant', 'Using the agency setting ✓'); return; }
        c.engine = 'ollama';
        const url = prompt('Ollama address (on this computer it is usually http://localhost:11434):', c.url); if (url === null) return;
        const model = prompt('Model name (must be pulled in Ollama, e.g. qwen3.5:4b):', c.model); if (model === null) return;
        saveCfg({ engine: 'ollama', url: url.trim() || c.url, model: model.trim() || c.model });
        refreshSub();
        fetch(cfg().url + '/api/tags').then(r => r.json()).then(d => {
            const names = (d.models || []).map(m => m.name);
            say('assistant', names.length ? `Connected ✓ Models on this Ollama: ${names.join(', ')}` + (names.includes(cfg().model) ? '' : `\n\n⚠ "${cfg().model}" is not pulled yet. Run: ollama pull ${cfg().model}`) : 'Connected, but no models are pulled yet.');
        }).catch(() => say('assistant', `Can't reach Ollama at ${cfg().url}. Check it's running and OLLAMA_ORIGINS includes ${location.origin}.`));
    }

    window.MaxAI = { toggle, mount, send, apply, settings, clearFiles, removeFile, addFiles, runAction, teach, saveTeach };
    function boot() { setInterval(refreshSub, 3000); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();

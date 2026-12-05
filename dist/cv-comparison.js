// CV Karşılaştırma: aday CV'lerini görev tanımına ve birbirine göre /api/cv-compare ile değerlendirir.
(function () {
  const STORAGE_KEY = 'skillbridge_cv_comparisons';
  const MAX_CANDIDATES = 8;
  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  const MAX_CV_CHARS = 20000;
  const MODES = { skills: 'Yetenek ve Yetkinlik Değerlendirmesi', culture: 'Kültürel Uyum Değerlendirmesi' };

  let draft = null;

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function notify(message) { if (typeof window.toast === 'function') window.toast(message); }

  // ---------- Dosya okuma ----------
  async function inflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // DOCX bir ZIP arşividir; merkezi dizinden word/document.xml dosyasını bulup çözer.
  async function readZipEntry(buffer, name) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Dosya geçerli bir DOCX değil.');
    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const decoder = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const localOffset = view.getUint32(offset + 42, true);
      const entryName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
      if (entryName === name) {
        const localName = view.getUint16(localOffset + 26, true);
        const localExtra = view.getUint16(localOffset + 28, true);
        const start = localOffset + 30 + localName + localExtra;
        const data = bytes.subarray(start, start + compressedSize);
        if (method === 0) return decoder.decode(data);
        if (method === 8) return decoder.decode(await inflateRaw(data));
        throw new Error('DOCX sıkıştırma yöntemi desteklenmiyor.');
      }
      offset += 46 + nameLength + extraLength + commentLength;
    }
    throw new Error('DOCX içinde belge metni bulunamadı.');
  }

  function docxXmlToText(xml) {
    return xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(?:br|cr)\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  async function extractDocxText(buffer) {
    return docxXmlToText(await readZipEntry(buffer, 'word/document.xml'));
  }

  async function readFileText(file) {
    const name = file.name.toLowerCase();
    if (file.size > MAX_FILE_BYTES) throw new Error(file.name + ': dosya 5 MB sınırını aşıyor.');
    if (name.endsWith('.docx')) return extractDocxText(await file.arrayBuffer());
    if (name.endsWith('.txt') || name.endsWith('.md')) return (await file.text()).trim();
    if (name.endsWith('.pdf') || name.endsWith('.doc')) throw new Error(file.name + ': PDF ve eski DOC biçimi henüz okunamıyor. DOCX/TXT olarak kaydedin ya da metni yapıştırın.');
    throw new Error(file.name + ': desteklenmeyen dosya türü. DOCX, TXT veya MD kullanın.');
  }

  // ---------- Kayıtlı oturumlar ----------
  function loadSessions() {
    try { const list = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
  }
  function saveSessions(list) { localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, 50))); }

  function sessionRows() {
    const sessions = loadSessions();
    if (!sessions.length) {
      return '<tr><td colspan="6" class="cvc-empty"><strong>Henüz karşılaştırma yok.</strong><span>Görev tanımını ve aday CV\'lerini ekleyerek ilk karşılaştırmayı başlatın.</span><button class="primary" onclick="showNewComparisonModal()">Yeni Karşılaştırma Başlat</button></td></tr>';
    }
    return sessions.map(s => {
      const top = (s.result.candidates || []).find(c => c.rank === 1);
      return '<tr>' +
        '<td class="cvc-strong">' + esc(s.result.title) + '</td>' +
        '<td>' + esc(s.result.modeLabel) + (s.result.withJobDescription ? ' · görev tanımına göre' : ' · adaylar arası') + '</td>' +
        '<td>' + s.result.candidates.length + ' aday</td>' +
        '<td>' + (top ? esc(top.label) + ' <span class="cvc-score-chip">' + top.score + '</span>' : '—') + '</td>' +
        '<td>' + esc(new Date(s.result.createdAt).toLocaleString('tr-TR')) + '</td>' +
        '<td class="cvc-actions"><button class="secondary" onclick="cvComparison.openReport(\'' + esc(s.id) + '\')">Raporu Gör</button>' +
        '<button class="secondary cvc-danger" aria-label="Oturumu sil" onclick="cvComparison.removeSession(\'' + esc(s.id) + '\')">Sil</button></td>' +
        '</tr>';
    }).join('');
  }

  function refreshSessionTable() {
    const body = document.getElementById('cvc-session-body');
    if (body) body.innerHTML = sessionRows();
  }

  function removeSession(id) {
    const session = loadSessions().find(s => s.id === id);
    if (!session || !confirm('"' + session.result.title + '" karşılaştırması silinsin mi?')) return;
    saveSessions(loadSessions().filter(s => s.id !== id));
    refreshSessionTable();
    notify('Karşılaştırma silindi');
  }

  // ---------- Sayfa ----------
  window.comparisonPage = function () {
    return layout(`
      <section class="cvc-page">
        <div class="prompt-head">
          <div>
            <span class="eyebrow">YAPAY ZEKA İLE</span>
            <h2>CV Karşılaştırma</h2>
            <p>Aday CV'lerini görev tanımına göre puanlayın ve birbiriyle kıyaslayın. Değerlendirme yalnızca CV'deki kanıtlara dayanır; isim, yaş, cinsiyet gibi bilgiler puanlamada kullanılmaz, e-posta ve telefon numaraları yapay zekaya gönderilmeden gizlenir.</p>
          </div>
          <button class="primary" onclick="showNewComparisonModal()">Yeni Karşılaştırma Başlat</button>
        </div>
        <section class="generated-case-card cvc-card">
          <div class="cvc-card-head"><h3>Karşılaştırma Oturumları</h3><small>Raporlar bu tarayıcıda saklanır; CV metinleri saklanmaz.</small></div>
          <div class="table-wrap">
            <table class="cvc-table">
              <thead><tr><th>OTURUM BAŞLIĞI</th><th>TÜRÜ</th><th>ADAY SAYISI</th><th>EN UYGUN ADAY</th><th>TARİH</th><th></th></tr></thead>
              <tbody id="cvc-session-body">${sessionRows()}</tbody>
            </table>
          </div>
        </section>
      </section>`, 'CV Karşılaştırma');
  };

  // ---------- Yeni karşılaştırma ----------
  function candidateListHtml() {
    if (!draft.candidates.length) return '<p class="cvc-hint">Henüz CV eklenmedi. En fazla ' + MAX_CANDIDATES + ' CV ekleyebilirsiniz.</p>';
    return draft.candidates.map((c, i) =>
      '<div class="cvc-candidate">' +
      '<label><span>Aday etiketi</span><input value="' + esc(c.label) + '" maxlength="80" oninput="cvComparison.renameCandidate(' + i + ', this.value)"></label>' +
      '<small>' + esc(c.source) + ' · ' + c.text.length.toLocaleString('tr-TR') + ' karakter' + (c.truncated ? ' (ilk ' + MAX_CV_CHARS.toLocaleString('tr-TR') + ' karakter kullanılacak)' : '') + '</small>' +
      '<button type="button" class="secondary cvc-danger" aria-label="' + esc(c.label) + ' adayını çıkar" onclick="cvComparison.removeCandidate(' + i + ')">Çıkar</button>' +
      '</div>').join('');
  }

  function refreshCandidates() {
    const box = document.getElementById('cvc-candidates');
    if (box) box.innerHTML = candidateListHtml();
    const count = document.getElementById('cvc-count');
    if (count) count.textContent = draft.candidates.length + ' / ' + MAX_CANDIDATES;
  }

  function setError(message) {
    const box = document.getElementById('cvc-error');
    if (!box) return;
    box.hidden = !message;
    box.textContent = message || '';
  }

  function addCandidate(label, text, source) {
    if (draft.candidates.length >= MAX_CANDIDATES) throw new Error('En fazla ' + MAX_CANDIDATES + ' CV eklenebilir.');
    const clean = String(text || '').trim();
    if (clean.length < 80) throw new Error(label + ': CV metni çok kısa ya da okunamadı.');
    let unique = label, n = 2;
    while (draft.candidates.some(c => c.label.toLocaleLowerCase('tr') === unique.toLocaleLowerCase('tr'))) unique = label + ' (' + n++ + ')';
    draft.candidates.push({ label: unique, text: clean.slice(0, MAX_CV_CHARS), truncated: clean.length > MAX_CV_CHARS, source });
  }

  async function addCvFiles(files) {
    setError('');
    const errors = [];
    for (const file of Array.from(files || [])) {
      try { addCandidate(file.name.replace(/\.[^.]+$/, ''), await readFileText(file), file.name); }
      catch (error) { errors.push(error.message); }
    }
    refreshCandidates();
    if (errors.length) setError(errors.join(' '));
  }

  async function loadJobFile(file) {
    if (!file) return;
    setError('');
    try {
      document.getElementById('cvc-job').value = await readFileText(file);
      document.getElementById('cvc-job-file').textContent = file.name + ' yüklendi';
    } catch (error) { setError(error.message); }
  }

  function addPastedCv() {
    setError('');
    const label = document.getElementById('cvc-paste-label');
    const text = document.getElementById('cvc-paste-text');
    try {
      addCandidate(label.value.trim() || 'Aday ' + (draft.candidates.length + 1), text.value, 'Yapıştırılan metin');
      label.value = ''; text.value = '';
      refreshCandidates();
    } catch (error) { setError(error.message); }
  }

  window.showNewComparisonModal = function () {
    draft = { candidates: [] };
    document.querySelector('.cvc-modal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal cvc-modal';
    modal.innerHTML = `
      <div class="modal-card cvc-modal-card" role="dialog" aria-modal="true" aria-labelledby="cvc-modal-title">
        <div class="modal-head"><div><span class="eyebrow">CV KARŞILAŞTIRMA</span><h2 id="cvc-modal-title">Yeni Karşılaştırma Başlat</h2></div><button type="button" aria-label="Kapat" onclick="this.closest('.modal').remove()">✕</button></div>
        <div class="cvc-body">
          <div class="cvc-grid cvc-grid-2-1">
            <label><span>Karşılaştırma oturumu başlığı</span><input id="cvc-title" maxlength="150" placeholder="Örn: Kıdemli React Geliştirici Seçimi"></label>
            <label><span>Karşılaştırma türü</span><select id="cvc-mode">${Object.entries(MODES).map(([k, v]) => '<option value="' + k + '">' + v + '</option>').join('')}</select></label>
          </div>
          <label><span>1. Görev tanımı ve aranan nitelikler</span><textarea id="cvc-job" rows="6" placeholder="Görev tanımını yapıştırın veya dosyadan yükleyin. Boş bırakırsanız adaylar yalnızca birbiriyle kıyaslanır (en az 2 CV gerekir)."></textarea></label>
          <div class="cvc-file-row"><button type="button" class="secondary" onclick="document.getElementById('cvc-job-input').click()">Görev Tanımı Dosyası Seç</button><span id="cvc-job-file">DOCX, TXT veya MD</span><input id="cvc-job-input" type="file" hidden accept=".docx,.txt,.md" onchange="cvComparison.loadJobFile(this.files[0]);this.value=''"></div>
          <div class="cvc-section-head"><span>2. Aday CV'leri</span><b id="cvc-count">0 / ${MAX_CANDIDATES}</b></div>
          <div class="cvc-dropzone" role="button" tabindex="0" onclick="document.getElementById('cvc-cv-input').click()" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();document.getElementById('cvc-cv-input').click()}" ondragover="event.preventDefault();this.classList.add('dragging')" ondragleave="this.classList.remove('dragging')" ondrop="event.preventDefault();this.classList.remove('dragging');cvComparison.addCvFiles(event.dataTransfer.files)">
            <strong>CV dosyalarını sürükleyin veya seçin</strong><span>Birden fazla DOCX, TXT veya MD seçebilirsiniz (dosya başına en fazla 5 MB)</span>
          </div>
          <input id="cvc-cv-input" type="file" hidden multiple accept=".docx,.txt,.md" onchange="cvComparison.addCvFiles(this.files);this.value=''">
          <details class="cvc-paste"><summary>CV metnini yapıştırarak ekle</summary>
            <label><span>Aday etiketi</span><input id="cvc-paste-label" maxlength="80" placeholder="Örn: Aday A"></label>
            <label><span>CV metni</span><textarea id="cvc-paste-text" rows="5"></textarea></label>
            <button type="button" class="secondary" onclick="cvComparison.addPastedCv()">Adayı Ekle</button>
          </details>
          <div id="cvc-candidates" class="cvc-candidates"></div>
          <p id="cvc-error" class="cvc-error" role="alert" hidden></p>
        </div>
        <div class="cvc-footer"><button type="button" class="secondary" onclick="this.closest('.modal').remove()">Vazgeç</button><button type="button" id="cvc-submit" class="primary" onclick="cvComparison.submit()">CV'leri Karşılaştır</button></div>
      </div>`;
    document.body.append(modal);
    refreshCandidates();
    document.getElementById('cvc-title').focus();
  };

  function collectPayload() {
    const title = document.getElementById('cvc-title').value.trim();
    const jobDescription = document.getElementById('cvc-job').value.trim();
    if (!title) throw new Error('Karşılaştırma oturumu başlığını girin.');
    if (!draft.candidates.length) throw new Error('En az bir aday CV\'si ekleyin.');
    if (!jobDescription && draft.candidates.length < 2) throw new Error('Görev tanımı girmediğinizde en az iki CV ekleyin.');
    if (jobDescription && jobDescription.length < 40) throw new Error('Görev tanımı en az 40 karakter olmalıdır.');
    return {
      title,
      mode: document.getElementById('cvc-mode').value,
      jobDescription,
      candidates: draft.candidates.map(c => ({ label: c.label.trim(), text: c.text }))
    };
  }

  async function submit() {
    setError('');
    let payload;
    try { payload = collectPayload(); } catch (error) { return setError(error.message); }
    const button = document.getElementById('cvc-submit');
    button.disabled = true;
    button.textContent = 'Karşılaştırılıyor…';
    try {
      const response = await fetch('/api/cv-compare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await response.json().catch(() => ({ error: 'Sunucu geçerli yanıt vermedi.' }));
      if (!response.ok) throw new Error(data.error || 'Karşılaştırma başarısız oldu.');
      const session = { id: 'cmp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), result: data };
      saveSessions([session, ...loadSessions()]);
      document.querySelector('.cvc-modal')?.remove();
      refreshSessionTable();
      openReport(session.id);
      notify('CV karşılaştırması tamamlandı');
    } catch (error) {
      setError(error.message);
      button.disabled = false;
      button.textContent = 'CV\'leri Karşılaştır';
    }
  }

  // ---------- Rapor ----------
  function listHtml(items, empty) {
    return items && items.length ? '<ul>' + items.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul>' : '<p class="cvc-hint">' + empty + '</p>';
  }

  function reportText(result) {
    const lines = ['CV KARŞILAŞTIRMA RAPORU', 'Oturum: ' + result.title, 'Tür: ' + result.modeLabel, 'Tarih: ' + new Date(result.createdAt).toLocaleString('tr-TR'), '', 'ÖZET', result.summary, '', 'ÖLÇÜTLER', ...result.criteria.map(c => '- ' + c), ''];
    result.candidates.forEach(c => {
      lines.push((c.rank ? c.rank + '. ' : '') + c.label + ' — ' + (c.score ?? '-') + '/100 (' + c.fit + ')');
      lines.push('Güçlü yönler:', ...c.strengths.map(s => '  + ' + s));
      lines.push('Eksikler:', ...c.gaps.map(s => '  - ' + s));
      if (c.evidence.length) lines.push('CV\'den kanıtlar:', ...c.evidence.map(s => '  • ' + s));
      lines.push('Öneri: ' + c.recommendation, '');
    });
    lines.push('Not: Bu rapor yapay zeka tarafından CV metinlerine dayanarak üretilmiştir; nihai karar insan değerlendirmesiyle verilmelidir.');
    return lines.join('\n');
  }

  function downloadReport(id) {
    const session = loadSessions().find(s => s.id === id);
    if (!session) return;
    const blob = new Blob([reportText(session.result)], { type: 'text/plain;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = session.result.title.replace(/[^a-zA-Z0-9ğüşöçıİĞÜŞÖÇ _-]/g, '') + ' - CV Karşılaştırma.txt';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  function openReport(id) {
    const session = loadSessions().find(s => s.id === id);
    if (!session) return notify('Rapor bulunamadı');
    const r = session.result;
    document.querySelector('.cvc-report')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal cvc-report';
    const fitClass = { 'Güçlü': 'strong', 'Orta': 'medium', 'Zayıf': 'weak' };
    modal.innerHTML = `
      <div class="modal-card cvc-modal-card" role="dialog" aria-modal="true" aria-labelledby="cvc-report-title">
        <div class="modal-head"><div><span class="eyebrow">${esc(r.modeLabel)}</span><h2 id="cvc-report-title">${esc(r.title)}</h2><p class="sub">${r.candidates.length} aday · ${r.withJobDescription ? 'görev tanımına göre' : 'adaylar arası'} · ${esc(new Date(r.createdAt).toLocaleString('tr-TR'))}</p></div><button type="button" aria-label="Kapat" onclick="this.closest('.modal').remove()">✕</button></div>
        <div class="cvc-body">
          <section class="cvc-summary"><h3>Özet</h3><p>${esc(r.summary)}</p>${r.criteria.length ? '<div class="cvc-chips">' + r.criteria.map(c => '<span>' + esc(c) + '</span>').join('') + '</div>' : ''}</section>
          ${r.missing && r.missing.length ? '<p class="cvc-error">Şu adaylar için sonuç alınamadı: ' + esc(r.missing.join(', ')) + '</p>' : ''}
          <div class="table-wrap"><table class="cvc-table"><thead><tr><th>SIRA</th><th>ADAY</th><th>UYUM PUANI</th><th>DÜZEY</th></tr></thead><tbody>
            ${r.candidates.map(c => '<tr><td>' + (c.rank ?? '—') + '</td><td class="cvc-strong">' + esc(c.label) + '</td><td><div class="cvc-bar" aria-label="' + (c.score ?? 0) + ' / 100"><i style="width:' + (c.score ?? 0) + '%"></i></div><b>' + (c.score ?? '—') + '</b></td><td><span class="cvc-fit cvc-fit-' + (fitClass[c.fit] || 'none') + '">' + esc(c.fit) + '</span></td></tr>').join('')}
          </tbody></table></div>
          ${r.candidates.map(c => `
            <article class="cvc-candidate-report">
              <h4>${c.rank ? c.rank + '. ' : ''}${esc(c.label)} <span class="cvc-fit cvc-fit-${fitClass[c.fit] || 'none'}">${esc(c.fit)}${c.score !== null ? ' · ' + c.score + '/100' : ''}</span></h4>
              <div class="cvc-grid"><div><h5>Güçlü yönler</h5>${listHtml(c.strengths, 'Belirtilmedi')}</div><div><h5>Eksikler / riskler</h5>${listHtml(c.gaps, 'Belirtilmedi')}</div></div>
              ${c.evidence.length ? '<h5>CV\'den kanıtlar</h5>' + listHtml(c.evidence, '') : ''}
              <p class="cvc-recommendation"><b>Öneri:</b> ${esc(c.recommendation)}</p>
            </article>`).join('')}
          <p class="cvc-hint">Bu rapor yapay zeka tarafından yalnızca CV metinlerine dayanarak üretilmiştir (${esc(r.model || '')}). Nihai karar insan değerlendirmesiyle verilmelidir.</p>
        </div>
        <div class="cvc-footer"><button type="button" class="secondary" onclick="cvComparison.downloadReport('${esc(id)}')">Raporu İndir</button><button type="button" class="primary" onclick="this.closest('.modal').remove()">Kapat</button></div>
      </div>`;
    document.body.append(modal);
  }

  // ---------- Stil ----------
  if (typeof document !== 'undefined' && !document.getElementById('cvc-styles')) {
    const style = document.createElement('style');
    style.id = 'cvc-styles';
    style.textContent = `
      .cvc-page{padding:20px}.cvc-page .prompt-head{margin-bottom:24px}
      .cvc-card{padding:0}.cvc-card-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:20px;border-bottom:1px solid #e2e8f0;flex-wrap:wrap}.cvc-card-head h3{margin:0;font-size:16px;color:#0f172a}.cvc-card-head small{color:#64748b}
      .cvc-table{width:100%;border-collapse:collapse;text-align:left}.cvc-table th{padding:12px 16px;background:#f8fafc;color:#64748b;font-size:12px;font-weight:600}.cvc-table td{padding:14px 16px;border-top:1px solid #e2e8f0;color:#475569;vertical-align:middle}
      .cvc-strong{font-weight:600;color:#0f172a!important}.cvc-actions{display:flex;gap:8px;justify-content:flex-end}.cvc-actions button{padding:6px 12px;font-size:12px}
      .cvc-empty{text-align:center;padding:40px 16px!important}.cvc-empty strong,.cvc-empty span{display:block;margin-bottom:8px}.cvc-empty span{color:#64748b}
      .cvc-score-chip{display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:#ede9fe;color:#6d28d9;font-size:12px;font-weight:700}
      .cvc-danger{color:#b91c1c!important}
      .cvc-modal,.cvc-report{z-index:1000}
      .cvc-modal-card{max-width:860px;width:calc(100vw - 32px);max-height:calc(100vh - 32px);display:flex;flex-direction:column;padding:0;overflow:hidden}
      .cvc-modal-card .modal-head{padding:20px 24px;border-bottom:1px solid #e2e8f0}
      .cvc-body{padding:20px 24px;overflow:auto;display:flex;flex-direction:column;gap:16px}
      .cvc-body label{display:flex;flex-direction:column;gap:6px}.cvc-body label>span,.cvc-section-head span{font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase}
      .cvc-body input,.cvc-body select,.cvc-body textarea{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}
      .cvc-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.cvc-grid-2-1{grid-template-columns:2fr 1fr}
      .cvc-file-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;color:#64748b;font-size:13px}
      .cvc-section-head{display:flex;justify-content:space-between;align-items:center}
      .cvc-dropzone{border:2px dashed #cbd5e1;border-radius:10px;padding:24px;text-align:center;cursor:pointer;background:#fafafa;display:flex;flex-direction:column;gap:6px}.cvc-dropzone span{color:#64748b;font-size:13px}.cvc-dropzone.dragging,.cvc-dropzone:focus-visible{border-color:#7c3aed;background:#f5f3ff;outline:none}
      .cvc-paste summary{cursor:pointer;font-weight:600;color:#475569}.cvc-paste[open]{display:flex;flex-direction:column;gap:10px}
      .cvc-candidates{display:flex;flex-direction:column;gap:8px}.cvc-candidate{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:12px;align-items:end;padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px}.cvc-candidate small{color:#64748b;padding-bottom:10px}
      .cvc-hint{color:#64748b;font-size:13px;margin:0}.cvc-error{margin:0;padding:10px 12px;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:13px}
      .cvc-footer{display:flex;justify-content:flex-end;gap:12px;padding:16px 24px;border-top:1px solid #e2e8f0;background:#fff}
      .cvc-summary h3{margin:0 0 6px}.cvc-summary p{margin:0;color:#334155;line-height:1.55}.cvc-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.cvc-chips span{padding:4px 10px;border-radius:999px;background:#f1f5f9;color:#334155;font-size:12px}
      .cvc-bar{display:inline-block;width:120px;height:8px;border-radius:999px;background:#e2e8f0;overflow:hidden;margin-right:8px;vertical-align:middle}.cvc-bar i{display:block;height:100%;background:#7c3aed}
      .cvc-fit{display:inline-block;padding:3px 8px;border-radius:6px;font-size:12px;font-weight:700}.cvc-fit-strong{background:#dcfce7;color:#15803d}.cvc-fit-medium{background:#fef9c3;color:#a16207}.cvc-fit-weak{background:#fee2e2;color:#b91c1c}.cvc-fit-none{background:#f1f5f9;color:#475569}
      .cvc-candidate-report{border:1px solid #e2e8f0;border-radius:10px;padding:16px}.cvc-candidate-report h4{margin:0 0 10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.cvc-candidate-report h5{margin:8px 0 4px;color:#475569}.cvc-candidate-report ul{margin:0;padding-left:18px;color:#334155}.cvc-recommendation{margin:10px 0 0;color:#334155}
      @media (max-width:640px){.cvc-grid,.cvc-grid-2-1{grid-template-columns:1fr}.cvc-candidate{grid-template-columns:1fr}.cvc-candidate small{padding:0}.cvc-actions{flex-direction:column}}
    `;
    document.head.append(style);
  }

  window.cvComparison = {
    addCvFiles, loadJobFile, addPastedCv, submit, openReport, downloadReport, removeSession,
    removeCandidate(i) { draft.candidates.splice(i, 1); refreshCandidates(); },
    renameCandidate(i, value) { if (draft.candidates[i]) draft.candidates[i].label = value; },
    extractDocxText, docxXmlToText, reportText
  };
})();

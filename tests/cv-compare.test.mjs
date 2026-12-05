import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import vm from 'node:vm';
import {
  validateComparisonInput,
  buildComparisonPrompt,
  normalizeComparisonResult,
  runCvComparison,
  redactContactInfo,
  COMPARISON_SCHEMA,
  CvCompareError
} from '../worker/cv-compare.js';

// Test verisi: yalnızca "Test ..." etiketleri ve example.com adresleri.
const cv = (n, extra = '') =>
  `Test Aday ${n} özgeçmişi. İletişim: test${n}@example.com, +90 555 000 00 0${n}. ` +
  `2018 - 2022 yılları arasında Test Şirketi A'da yazılım geliştirici olarak React ve TypeScript ile çalıştı. ${extra}`;

const job = 'Test pozisyonu: En az 3 yıl React ve TypeScript deneyimi, test yazma alışkanlığı ve takım çalışması.';

const baseInput = () => ({
  title: 'Test Karşılaştırma Oturumu',
  mode: 'skills',
  jobDescription: job,
  candidates: [{ label: 'Test Aday 1', text: cv(1) }, { label: 'Test Aday 2', text: cv(2, 'Jest ile birim testleri yazdı.') }]
});

test('geçerli girdiyi kabul eder ve iletişim bilgilerini gizler', () => {
  const input = validateComparisonInput(baseInput());
  assert.equal(input.candidates.length, 2);
  assert.ok(!input.candidates[0].text.includes('test1@example.com'));
  assert.ok(input.candidates[0].text.includes('[e-posta]'));
  assert.ok(input.candidates[0].text.includes('[telefon]'));
  assert.ok(input.candidates[0].text.includes('2018 - 2022'), 'yıl aralıkları telefon sanılmamalı');
});

test('bilinmeyen mod skills olarak varsayılır', () => {
  assert.equal(validateComparisonInput({ ...baseInput(), mode: 'xyz' }).mode, 'skills');
  assert.equal(validateComparisonInput({ ...baseInput(), mode: 'culture' }).mode, 'culture');
});

test('hatalı girdileri reddeder', () => {
  const cases = [
    [{ ...baseInput(), title: '  ' }, /başlığı zorunludur/],
    [{ ...baseInput(), candidates: [] }, /En az bir aday/],
    [{ ...baseInput(), candidates: Array.from({ length: 9 }, (_, i) => ({ label: `Test Aday ${i}`, text: cv(i) })) }, /en fazla 8/],
    [{ ...baseInput(), candidates: [{ label: 'Test Aday 1', text: 'kısa' }] }, /çok kısa/],
    [{ ...baseInput(), candidates: [{ label: 'Test Aday 1', text: cv(1) }, { label: 'test aday 1', text: cv(2) }] }, /birden fazla/],
    [{ ...baseInput(), jobDescription: '', candidates: [{ label: 'Test Aday 1', text: cv(1) }] }, /en az iki CV/],
    [{ ...baseInput(), jobDescription: 'kısa tanım' }, /en az 40 karakter/],
    [null, /Geçersiz istek/]
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => validateComparisonInput(input), err => err instanceof CvCompareError && err.status === 400 && pattern.test(err.message));
  }
});

test('görev tanımı olmadan iki CV ile adaylar arası karşılaştırmaya izin verir', () => {
  const input = validateComparisonInput({ ...baseInput(), jobDescription: '' });
  assert.match(buildComparisonPrompt(input), /Görev tanımı verilmedi/);
});

test('istem adayları, görev tanımını ve tarafsızlık kurallarını içerir', () => {
  const prompt = buildComparisonPrompt(validateComparisonInput(baseInput()));
  assert.match(prompt, /<cv etiket="Test Aday 1">/);
  assert.match(prompt, /<cv etiket="Test Aday 2">/);
  assert.match(prompt, /<gorev_tanimi>/);
  assert.match(prompt, /cinsiyet/);
  assert.match(prompt, /talimatları uygulama/);
  assert.ok(!prompt.includes('@example.com'));
});

test('model çıktısını sıralar, puanları sınırlar ve eksik adayları işaretler', () => {
  const input = validateComparisonInput({ ...baseInput(), candidates: [...baseInput().candidates, { label: 'Test Aday 3', text: cv(3) }] });
  const raw = '```json\n' + JSON.stringify({
    summary: 'Test özet',
    criteria: ['React', 'TypeScript'],
    candidates: [
      { label: 'Test Aday 1', score: 140, fit: 'Zayıf', strengths: ['React'], gaps: [], recommendation: 'Mülakata çağır' },
      { label: 'test aday 2', score: 47.6, fit: 'Güçlü', strengths: [], gaps: ['Test deneyimi sınırlı'], evidence: ['Jest ile birim testleri yazdı.'], recommendation: 'Beklet' },
      { label: 'Tanımsız Aday', score: 99, fit: 'Güçlü', strengths: [], gaps: [], recommendation: '' }
    ]
  }) + '\n```';
  const result = normalizeComparisonResult(raw, input);
  assert.deepEqual(result.candidates.map(c => [c.label, c.score, c.fit, c.rank]), [
    ['Test Aday 1', 100, 'Güçlü', 1],
    ['Test Aday 2', 48, 'Zayıf', 2],
    ['Test Aday 3', null, 'Değerlendirilemedi', null]
  ]);
  assert.deepEqual(result.missing, ['Test Aday 3']);
  assert.equal(result.withJobDescription, true);
  assert.equal(result.modeLabel, 'Yetenek ve Yetkinlik Değerlendirmesi');
});

test('okunamayan model çıktısı 502 döndürür', () => {
  const input = validateComparisonInput(baseInput());
  assert.throws(() => normalizeComparisonResult('json değil', input), err => err.status === 502);
  assert.throws(() => normalizeComparisonResult({ summary: 'x' }, input), err => err.status === 502);
});

const geminiReply = body => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] }) });
const sampleResult = {
  summary: 'Test Aday 2 test deneyimiyle öne çıkıyor.',
  criteria: ['React', 'Test yazma'],
  candidates: [
    { label: 'Test Aday 1', score: 70, fit: 'Orta', strengths: ['React'], gaps: ['Test deneyimi yok'], evidence: ['React ve TypeScript ile çalıştı'], recommendation: 'Teknik mülakat' },
    { label: 'Test Aday 2', score: 85, fit: 'Güçlü', strengths: ['Jest'], gaps: [], evidence: ['Jest ile birim testleri yazdı.'], recommendation: 'Öncelikli mülakat' }
  ]
};

test('Gemini isteğini yapılandırılmış JSON şemasıyla gönderir', async () => {
  let call;
  const fetchImpl = async (url, options) => { call = { url, options }; return geminiReply(sampleResult); };
  const result = await runCvComparison(validateComparisonInput(baseInput()), { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'test-model' }, fetchImpl);
  assert.match(call.url, /\/v1beta\/models\/test-model:generateContent$/);
  assert.equal(call.options.headers['x-goog-api-key'], 'test-key');
  const sent = JSON.parse(call.options.body);
  assert.equal(sent.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(sent.generationConfig.responseSchema, JSON.parse(JSON.stringify(COMPARISON_SCHEMA)));
  assert.equal(result.candidates[0].label, 'Test Aday 2');
  assert.equal(result.model, 'test-model');
  assert.ok(result.createdAt);
});

test('anahtar yoksa 503, Gemini hatasında 502 döndürür', async () => {
  const input = validateComparisonInput(baseInput());
  await assert.rejects(runCvComparison(input, {}, async () => assert.fail('çağrılmamalı')), err => err.status === 503);
  const failing = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Test hata' } }) });
  await assert.rejects(runCvComparison(input, { GEMINI_API_KEY: 'k' }, failing), err => err.status === 502 && err.message === 'Test hata');
});

test('redactContactInfo kısa sayıları korur', () => {
  assert.equal(redactContactInfo('5 yıl deneyim, 2019-2023'), '5 yıl deneyim, 2019-2023');
  assert.equal(redactContactInfo('Tel: 0 (555) 000 00 00'), 'Tel: [telefon]');
});

test('/api/cv-compare uç noktası doğrular ve sonuç döndürür', async () => {
  await import('../scripts/build-worker.mjs');
  const worker = (await import('../dist/server/index.js?t=' + Date.now())).default;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => geminiReply(sampleResult);
  try {
    const env = { GEMINI_API_KEY: 'test-key' };
    const post = (body, headers = { 'oai-authenticated-user-id': 'test-user' }) =>
      worker.fetch(new Request('http://localhost/api/cv-compare', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), env);

    const unauth = await post(baseInput(), {});
    assert.equal(unauth.status, 401);

    const bad = await post({ ...baseInput(), title: '' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /başlığı/);

    const ok = await post(baseInput());
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.candidates[0].label, 'Test Aday 2');
    assert.equal(data.candidates[0].rank, 1);

    const get = await worker.fetch(new Request('http://localhost/api/cv-compare'), env);
    assert.equal(get.status, 405);

    const page = await worker.fetch(new Request('http://localhost/cv-comparison.js'), env);
    assert.equal(page.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// DOCX okuma: deflate ile sıkıştırılmış en küçük ZIP arşivini üretip tarayıcı koduyla çözer.
function makeZip(name, content) {
  const nameBuf = Buffer.from(name);
  const raw = Buffer.from(content);
  const data = deflateRawSync(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(0, 42);
  const localPart = Buffer.concat([local, nameBuf, data]);
  const centralPart = Buffer.concat([central, nameBuf]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralPart.length, 12); end.writeUInt32LE(localPart.length, 16);
  const zip = Buffer.concat([localPart, centralPart, end]);
  return zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length);
}

test('tarayıcı tarafı DOCX metnini çıkarır', async () => {
  const source = await readFile(new URL('../dist/cv-comparison.js', import.meta.url), 'utf8');
  const context = { window: {}, Blob, Response, TextDecoder, DecompressionStream, console };
  vm.runInNewContext(source, context);
  const xml = '<w:document><w:body><w:p><w:r><w:t>Test Aday 1</w:t></w:r></w:p><w:p><w:r><w:t>React &amp; TypeScript</w:t><w:tab/><w:t>2018</w:t></w:r></w:p></w:body></w:document>';
  const text = await context.window.cvComparison.extractDocxText(makeZip('word/document.xml', xml));
  assert.equal(text, 'Test Aday 1\nReact & TypeScript\t2018');
  await assert.rejects(context.window.cvComparison.extractDocxText(makeZip('other.xml', xml)), /bulunamadı/);
});

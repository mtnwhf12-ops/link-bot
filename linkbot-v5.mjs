// link bot - single file build
import http from 'node:http';

// Link resolver: follows redirect chains and ad interstitials without running JS.
// Works in Node 20+ and Cloudflare Workers (uses global fetch/URL only).

const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36';
const MAX_HOPS = 15;
const HTML_LIMIT = 512 * 1024;
const FETCH_TIMEOUT = 12000;

// Ad gateways that normally need a real browser click / captcha. We still try to
// pull the target out of the page, but we tell the user it may need a manual pass.
const HARD_HOSTS = [
  'linkvertise.com','linkvertise.net','up-to-down.net','file-upload.net',
  'ouo.io','ouo.press','ouo.app','adf.ly','adfoc.us','sh.st','shrinkme.io',
  'shrinke.me','shrinkearn.com','gplinks.co','gplinks.in','exe.io','exey.io',
  'za.gl','clk.sh','mboost.me','bstlar.com','boost.ink','loot-link.com',
  'lootlinks.com','social-unlock.com','sub2unlock.net','sub2unlock.io',
  'tii.ai','tei.ai','cuty.io','shrinkforearn.in','ez4short.com','cpmlink.net',
  'yoshare.net','clicksfly.com','linkfly.link','srt.am','oko.sh'
];

// Trackers / ad servers that should never be treated as the real destination.
const AD_HOST_RE = /(doubleclick|googlesyndication|google-analytics|googletagmanager|adservice|adsystem|amazon-adsystem|scorecardresearch|taboola|outbrain|popads|propellerads|onclickads|adsterra|hilltopads|juicyads|exoclick|trafficjunky|mgid|revcontent|zedo|adnxs|criteo|smartadserver|pubmatic|rubiconproject|openx|yieldmo|sharethrough|triplelift|teads|spotxchange|freewheel|innovid|sizmek|yandex\.ru\/ads|facebook\.com\/tr)/i;

// Wrapper parameters that carry the real destination.
const WRAP_PARAMS = ['url','u','q','target','to','r','redirect','redirect_url','redir','dest','destination','link','goto','out','next','continue','href','dl','download','file','src','source','target_url','realurl','real_url','adurl','ad_url'];

const BLOCKED_HOST_RE = /(^|\.)(localhost|local|internal|home\.arpa|localdomain)$/i;

let ALLOW_LOCAL = false;
function setAllowLocal(v) { ALLOW_LOCAL = v; }

function checkUrl(raw, base) {
  let u;
  try { u = new URL(raw, base); } catch { return { ok: false, reason: 'bad_url' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'scheme', url: u.href };
  if (u.username || u.password) return { ok: false, reason: 'creds', url: u.href };
  if (ALLOW_LOCAL) return { ok: true, url: u.href };
  const host = u.hostname.toLowerCase();
  if (!host) return { ok: false, reason: 'host' };
  if (BLOCKED_HOST_RE.test(host)) return { ok: false, reason: 'local', url: u.href };
  if (host.startsWith('[') || host.includes(':')) return { ok: false, reason: 'local', url: u.href };
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const p = m.slice(1).map(Number);
    if (p.some(n => n > 255)) return { ok: false, reason: 'bad_url' };
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return { ok: false, reason: 'local', url: u.href };
    if (p[0] === 169 && p[1] === 254) return { ok: false, reason: 'local', url: u.href };
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return { ok: false, reason: 'local', url: u.href };
    if (p[0] === 192 && p[1] === 168) return { ok: false, reason: 'local', url: u.href };
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return { ok: false, reason: 'local', url: u.href };
    if (p[0] >= 224) return { ok: false, reason: 'local', url: u.href };
  }
  if (u.port && u.port !== '80' && u.port !== '443') return { ok: false, reason: 'port', url: u.href };
  return { ok: true, url: u.href };
}

function samePage(a, b) {
  try { const x = new URL(a), y = new URL(b); return x.href === y.href; } catch { return false; }
}

function looksLikeTarget(cand, base) {
  const c = checkUrl(cand, base);
  if (!c.ok) return null;
  if (samePage(c.url, base)) return null;
  let host = '';
  try { host = new URL(c.url).hostname; } catch {}
  if (AD_HOST_RE.test(host)) return null;
  return c.url;
}

function tryParam(raw, base) {
  let u;
  try { u = new URL(raw, base); } catch { return null; }
  for (const [k, v] of u.searchParams) {
    const key = k.toLowerCase();
    if (!WRAP_PARAMS.includes(key)) continue;
    if (/^https?:\/\//i.test(v)) { const t = looksLikeTarget(v, raw); if (t) return t; }
    if (/^[A-Za-z0-9+/=_-]{16,}$/.test(v)) {
      try {
        const dec = Buffer.from ? Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') : atob(v);
        if (/^https?:\/\//i.test(dec)) { const t = looksLikeTarget(dec, raw); if (t) return t; }
      } catch {}
    }
    // Some sites put the target directly in the path: /go/https://host/x
    const idx = v.indexOf('http');
    if (idx > 0 && /^https?:\/\//i.test(v.slice(idx))) {
      const t = looksLikeTarget(v.slice(idx), raw); if (t) return t;
    }
  }
  const path = decodeURIComponent(u.pathname || '');
  const pi = path.indexOf('http');
  if (pi > 0 && /^https?:\/\//i.test(path.slice(pi))) {
    const t = looksLikeTarget(path.slice(pi), raw); if (t) return t;
  }
  return null;
}

function metaRefresh(html, base) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (!/http-equiv\s*=\s*["']?refresh/i.test(tag)) continue;
    const c = tag.match(/content\s*=\s*["']([^"']+)["']/i);
    if (!c) continue;
    const m = c[1].match(/url\s*=\s*['"]?([^'";]+)/i);
    if (m) { const t = looksLikeTarget(m[1].trim(), base); if (t) return { url: t, kind: 'meta-refresh' }; }
  }
  return null;
}

function jsRedirect(html, base) {
  const pats = [
    /(?:window\.|document\.|top\.)?location(?:\.href)?\s*=\s*['"]([^'"\s]+)['"]/gi,
    /(?:window\.|document\.|top\.)?location\.(?:replace|assign)\(\s*['"]([^'"]+)['"]\s*\)/gi,
    /(?:window\.)?open\(\s*['"](https?:\/\/[^'"]+)['"]/gi,
  ];
  for (const re of pats) {
    let m;
    while ((m = re.exec(html))) {
      const t = looksLikeTarget(m[1], base);
      if (t) return { url: t, kind: 'js-redirect' };
    }
  }
  return null;
}

function jsonHint(html, base) {
  const re = /"(?:targetUrl|target_url|downloadUrl|download_url|finalUrl|final_url|redirectUrl|redirect_url|destinationUrl|destination_url|realUrl|real_url|adUrl|ad_url)"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
    const t = looksLikeTarget(raw, base);
    if (t) return { url: t, kind: 'embedded-json' };
  }
  const dataRe = /data-(?:target|url|href|link|destination)\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  while ((m = dataRe.exec(html))) {
    const t = looksLikeTarget(m[1], base);
    if (t) return { url: t, kind: 'data-attribute' };
  }
  return null;
}

const CLICK_TEXT = /(continue|click here|click to|proceed|download|get link|skip ad|متابعة|استمرار|تحميل|اضغط|تخطي|تخطّي|الرابط|هنا)/i;

function anchorHint(html, base) {
  const re = /<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi;
  let best = null, m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const text = m[2].replace(/<[^>]*>/g, ' ').trim();
    const hm = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hm) continue;
    const href = hm[1];
    if (/^(javascript:|#|mailto:|tel:)/i.test(href)) continue;
    const t = looksLikeTarget(href, base);
    if (!t) continue;
    let score = 0;
    if (CLICK_TEXT.test(text)) score += 3;
    if (/class\s*=\s*["'][^"']*(btn|button|continue|download|submit|primary)/i.test(attrs)) score += 2;
    if (/\.(apk|zip|rar|7z|mp4|mp3|pdf|exe|dmg|ipa|iso|mkv|apks|xapk)(\?|$)/i.test(t)) score += 4;
    if (/id\s*=\s*["'][^"']*(download|continue|btn|next)/i.test(attrs)) score += 1;
    if (!best || score > best.score) best = { url: t, kind: 'link', score };
  }
  if (best && best.score >= 3) return { url: best.url, kind: best.kind };
  return null;
}

const ASSET_RE = /\.(css|js|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|webp|avif|json|map|html?)(\?|#|$)/i;
const FILE_RE = /\.(apk|apks|xapk|zip|rar|7z|tar|gz|mp4|mkv|mp3|m4a|pdf|docx?|xlsx?|pptx?|exe|msi|dmg|ipa|iso|epub|srt)(\?|#|$)/i;

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// True when the page is a gate/stall page rather than real content. Guessing a
// redirect out of a normal page is how you get a wrong answer, so this gate
// decides whether the loose heuristics (JS, embedded JSON, any anchor) may run.
function looksInterstitial(html) {
  const text = visibleText(html);
  if (text.length < 400) return true;
  const marker = /(redirecting|please wait|you will be redirected|click to continue|click here to continue|skip ad|continue to (?:the )?(?:download|link)|جاري التحويل|سيتم تحويلك|انتظر|اضغط هنا|متابعة|تخطي)/i;
  return marker.test(text) && text.length < 5000;
}

// On a normal page, only a link that points straight at a file counts.
function fileAnchor(html, base) {
  const re = /<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi;
  let best = null, m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const text = m[2].replace(/<[^>]*>/g, ' ').trim();
    const hm = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hm) continue;
    const t = looksLikeTarget(hm[1], base);
    if (!t) continue;
    if (!FILE_RE.test(t)) continue;
    const score = (CLICK_TEXT.test(text) ? 2 : 0) + (/download|تحميل/i.test(text + attrs) ? 2 : 0);
    if (!best || score > best.score) best = { url: t, kind: 'file-link', score };
  }
  if (best && best.score >= 2) return best;
  return null;
}

function extractHint(html, base, interstitial) {
  const meta = metaRefresh(html, base);
  if (meta) return meta;
  if (interstitial) {
    const js = jsRedirect(html, base);
    if (js && !ASSET_RE.test(js.url)) return js;
    const j = jsonHint(html, base);
    if (j && !ASSET_RE.test(j.url)) return j;
    const a = anchorHint(html, base);
    if (a) return a;
    return null;
  }
  return fileAnchor(html, base);
}

function fileNameFrom(cd, url) {
  if (cd) {
    const star = cd.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i);
    if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { return star[1].trim(); } }
    const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plain) return plain[1].trim();
  }
  try { const p = new URL(url).pathname.split('/').filter(Boolean).pop(); if (p && /\./.test(p)) return decodeURIComponent(p); } catch {}
  return null;
}

function isFileType(ct, cd) {
  if (cd && /attachment/i.test(cd)) return true;
  if (!ct) return false;
  if (ct.includes('text/html') || ct.includes('application/xhtml')) return false;
  if (ct.includes('application/json') || ct.includes('text/plain')) return false;
  if (ct.includes('application/xml') || ct.includes('text/xml')) return false;
  return true;
}

async function resolveChain(input, opts = {}) {
  const started = Date.now();
  const deadline = opts.deadlineMs || 25000;
  const notes = [];
  const hops = [];
  let current = String(input || '').trim();
  if (!/^https?:\/\//i.test(current)) {
    if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(current)) current = 'https://' + current;
    else return { ok: false, error: 'not_a_url', input, finalUrl: current, hops, notes };
  }
  let final = null;
  for (let i = 0; i < MAX_HOPS; i++) {
    const chk = checkUrl(current);
    if (!chk.ok) {
      if (chk.reason === 'local' || chk.reason === 'scheme' || chk.reason === 'creds' || chk.reason === 'port') {
        return { ok: false, error: 'blocked_' + chk.reason, finalUrl: current, hops, notes };
      }
      return { ok: false, error: chk.reason, finalUrl: current, hops, notes };
    }
    current = chk.url;
    if (Date.now() - started > deadline) {
      return { ok: false, error: 'timeout', finalUrl: current, hops, notes };
    }
    let res;
    try {
      res = await fetch(current, {
        redirect: 'manual',
        headers: { 'user-agent': UA, 'accept': 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'ar,en;q=0.8' },
        signal: AbortSignal.timeout(opts.timeout || FETCH_TIMEOUT),
      });
    } catch (e) {
      return { ok: false, error: 'fetch_failed', detail: String(e && e.message || e), finalUrl: current, hops, notes };
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const cd = res.headers.get('content-disposition') || '';
    const loc = res.headers.get('location');

    if (res.status >= 300 && res.status < 400 && loc) {
      let next;
      try { next = new URL(loc, current).href; } catch { next = loc; }
      hops.push({ url: current, status: res.status, kind: 'http-redirect', to: next });
      try { await res.body?.cancel(); } catch {}
      current = next;
      continue;
    }

    if (isFileType(ct, cd)) {
      const len = Number(res.headers.get('content-length') || 0) || null;
      try { await res.body?.cancel(); } catch {}
      final = {
        ok: true, finalUrl: current, hops, notes,
        file: { isFile: true, contentType: ct.split(';')[0], contentLength: len, filename: fileNameFrom(cd, current) },
      };
      return final;
    }

    // A shortener that answers with nothing but a URL in plain text.
    // HTML or other page: read a bounded slice and look for a redirect hint.
    let html = '';
    if (ct.includes('html') || ct.includes('text/plain') || !ct) {
      try {
        const reader = res.body.getReader();
        const dec = new TextDecoder('utf-8');
        let got = 0;
        while (got < HTML_LIMIT) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value.byteLength;
          html += dec.decode(value, { stream: true });
        }
        try { await reader.cancel(); } catch {}
      } catch {}
    } else {
      try { await res.body?.cancel(); } catch {}
    }

    if (html) {
      const interstitial = looksInterstitial(html);
      const hint = extractHint(html, current, interstitial);
      if (hint) {
        hops.push({ url: current, status: res.status, kind: hint.kind, to: hint.url });
        current = hint.url;
        continue;
      }
      const bare = visibleText(html).trim();
      if (/^https?:\/\/\S+$/.test(bare) && bare !== current) {
        const t = looksLikeTarget(bare, current);
        if (t) { hops.push({ url: current, status: res.status, kind: 'plain-url', to: t }); current = t; continue; }
      }
      if (interstitial) {
        const p = tryParam(current, current);
        if (p) { hops.push({ url: current, status: res.status, kind: 'url-parameter', to: p }); current = p; continue; }
      }
    }

    // Nothing to follow. Report where we stopped.
    const host = (() => { try { return new URL(current).hostname.replace(/^www\./, ''); } catch { return ''; } })();
    const hard = HARD_HOSTS.some(h => host === h || host.endsWith('.' + h));
    const captcha = /captcha|cf-challenge|g-recaptcha|hcaptcha/i.test(html);
    if (hard) notes.push('ad_gateway');
    if (captcha) notes.push('captcha');
    if (res.status === 403 || res.status === 429) notes.push('blocked_by_site');
    return {
      ok: true, finalUrl: current, hops, notes,
      status: res.status,
      file: { isFile: false, contentType: ct.split(';')[0] || null, contentLength: null, filename: null },
      manual: hard || captcha,
    };
  }
  return { ok: false, error: 'too_many_redirects', finalUrl: current, hops, notes };
}

// Reads an APK in memory: unzips AndroidManifest.xml and pulls out package,
// versionName and versionCode. No JS from the file is ever executed.

const SIG_EOCD = 0x06054b50, SIG_CD = 0x02014b50, SIG_LOCAL = 0x04034b50;

function u16(dv, o) { return dv.getUint16(o, true); }
function u32(dv, o) { return dv.getUint32(o, true); }

function readZipEntries(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.byteLength;
  let eocd = -1;
  const floor = Math.max(0, len - 66000);
  for (let i = len - 22; i >= floor; i--) {
    if (u32(dv, i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = u16(dv, eocd + 10);
  let p = u32(dv, eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > len || u32(dv, p) !== SIG_CD) break;
    const method = u16(dv, p + 10);
    const compSize = u32(dv, p + 20);
    const uncompSize = u32(dv, p + 24);
    const nameLen = u16(dv, p + 28);
    const extraLen = u16(dv, p + 30);
    const commentLen = u16(dv, p + 32);
    const localOff = u32(dv, p + 42);
    const name = new TextDecoder('utf-8').decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compSize, uncompSize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRaw(data) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([data]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function readEntry(bytes, entry) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.localOff;
  if (u32(dv, p) !== SIG_LOCAL) return null;
  const nameLen = u16(dv, p + 26);
  const extraLen = u16(dv, p + 28);
  const start = p + 30 + nameLen + extraLen;
  const raw = bytes.subarray(start, start + (entry.compSize || entry.uncompSize));
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRaw(raw);
  return null;
}

function readStringPool(dv, bytes, off) {
  const headerSize = u16(dv, off + 2);
  const stringCount = u32(dv, off + 8);
  const flags = u32(dv, off + 16);
  const stringsStart = u32(dv, off + 20);
  const utf8 = (flags & 0x100) !== 0;
  const out = [];
  for (let i = 0; i < stringCount; i++) {
    const so = off + stringsStart + u32(dv, off + headerSize + i * 4);
    if (so >= bytes.byteLength) { out.push(''); continue; }
    try {
      if (utf8) {
        let p = so;
        let n = bytes[p++];
        if (n & 0x80) { n = ((n & 0x7f) << 8) | bytes[p++]; }
        let skip = bytes[p++];
        if (skip & 0x80) { skip = ((skip & 0x7f) << 8) | bytes[p++]; }
        out.push(new TextDecoder('utf-8').decode(bytes.subarray(p, p + n)));
      } else {
        let p = so;
        let n = u16(dv, p); p += 2;
        if (n & 0x8000) { n = ((n & 0x7fff) << 16) | u16(dv, p); p += 2; }
        out.push(new TextDecoder('utf-16le').decode(bytes.subarray(p, p + n * 2)));
      }
    } catch { out.push(''); }
  }
  return out;
}

// Binary XML (AXML) parser: enough to read the <manifest> element's attributes.
function parseManifest(axmlBytes) {
  const bytes = axmlBytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 8 || u16(dv, 0) !== 0x0003) return null;
  let p = u16(dv, 2);
  let pool = [];
  const result = { package: null, versionName: null, versionCode: null, labelRef: null };
  while (p + 8 <= bytes.byteLength) {
    const type = u16(dv, p);
    const headerSize = u16(dv, p + 2);
    const size = u32(dv, p + 4);
    if (size < 8) break;
    if (type === 0x0001) { pool = readStringPool(dv, bytes, p); }
    else if (type === 0x0102) {
      const ext = p + headerSize;
      const nameIdx = u32(dv, ext + 4);
      const elName = pool[nameIdx];
      const attrStart = u16(dv, ext + 8);
      const attrSize = u16(dv, ext + 10);
      const attrCount = u16(dv, ext + 12);
      if (elName === 'manifest') {
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          const aname = pool[u32(dv, a + 4)];
          const rawValue = u32(dv, a + 8);
          const dataType = bytes[a + 15];
          const data = u32(dv, a + 16);
          const strVal = dataType === 0x03 ? (rawValue !== 0xffffffff ? pool[rawValue] : pool[data]) : null;
          if (aname === 'package') result.package = strVal;
          else if (aname === 'versionName') result.versionName = strVal;
          else if (aname === 'versionCode') result.versionCode = dataType === 0x10 ? data : (strVal || null);
          else if (aname === 'label') result.labelRef = strVal || (dataType === 0x01 ? 'ref:' + data : null);
        }
        return result;
      }
    }
    p += size;
  }
  return result.package ? result : null;
}

// Full check: is this byte blob an installable APK, and which app is it?
async function inspectApk(bytes) {
  if (!bytes || bytes.byteLength < 4) return { ok: false, reason: 'empty' };
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'PK\x03\x04') {
    return { ok: false, reason: 'not_zip', magic: magic.replace(/[^\x20-\x7e]/g, '?') };
  }
  const entries = readZipEntries(bytes);
  if (!entries) return { ok: false, reason: 'bad_zip' };
  const names = entries.map(e => e.name);
  const manifest = entries.find(e => e.name === 'AndroidManifest.xml');
  const hasDex = names.some(n => /^classes\d*\.dex$/.test(n));
  const innerApks = names.filter(n => /\.apk$/i.test(n));
  if (!manifest) {
    if (innerApks.length === 1) {
      const inner = await readEntry(bytes, entries.find(e => e.name === innerApks[0]));
      const sub = await inspectApk(inner);
      return { ...sub, nested: innerApks[0] };
    }
    if (names.some(n => /\.apks$/i.test(n)) || names.some(n => n.startsWith('split_'))) {
      return { ok: false, reason: 'split_bundle', files: names.slice(0, 12) };
    }
    return { ok: false, reason: 'not_apk', files: names.slice(0, 12) };
  }
  const raw = await readEntry(bytes, manifest);
  if (!raw) return { ok: false, reason: 'manifest_unreadable' };
  const m = parseManifest(raw);
  if (!m || !m.package) return { ok: false, reason: 'manifest_unreadable' };
  return {
    ok: true,
    package: m.package,
    versionName: m.versionName || null,
    versionCode: m.versionCode || null,
    hasDex,
    size: bytes.byteLength,
    entries: entries.length,
  };
}

function expectedPackageFromUrl(url) {
  try {
    const u = new URL(url);
    const id = u.searchParams.get('id');
    if (id && /^[a-zA-Z][\w]*(\.[\w]+)+$/.test(id)) return id;
    const m = u.pathname.match(/\/([a-zA-Z][\w]*\.[\w]+(?:\.[\w]+)+)\//);
    if (m) return m[1];
    const p = u.searchParams.get('package') || u.searchParams.get('pkg');
    if (p && /\./.test(p)) return p;
  } catch {}
  return null;
}

// One job: take a link, walk the ad chain, end up with the app file itself.




const APK_URL_RE = /(?:https?:)?\/\/[^\s"'<>\\)]+?\.(?:apk|apks|xapk)(?:\?[^\s"'<>\\]*)?/gi;

function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '');
}

// The app name a page is selling: og:title, <title>, or the first big heading.
function expectedAppName(html) {
  const clean = (t) => t
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*[|\u2013\u2014\-\u00b7:]\s*[^|\u2013\u2014\-\u00b7:]{0,40}$/, '')
    .replace(/\b(apk|apks|download|free|latest|mod|install|for android|for pc|تحميل|تنزيل|تطبيق)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 1. a link that points straight at an APK, with the app name as its text
  const a = html.match(/<a\b[^>]+href=["'][^"']+\.apk[^"']*["'][^>]*>([\s\S]{0,120}?)<\/a>/i);
  if (a) {
    const t = clean(a[1]);
    if (t.length >= 3 && t.length <= 60) return t;
  }
  // 2. a title or h1 that itself says apk or تطبيق — a shortener's own landing
  //    page mentions "download" and even .apk in passing, but never in its title
  const grab = (re) => { const m = html.match(re); return m ? m[1] : null; };
  const titles = [
    grab(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']{2,120})["']/i),
    grab(/<title[^>]*>([^<]{2,140})<\/title>/i),
    grab(/<h1[^>]*>([^<]{2,100})<\/h1>/i),
  ].filter(Boolean);
  for (const raw of titles) {
    if (!/\bapk\b|تطبيق|أبك/i.test(raw)) continue;
    const t = clean(raw);
    if (t.length >= 3 && t.length <= 60) return t;
  }
  return null;
}

// Does the file we got look like the app the page names?
function nameAgrees(expected, pkg, filename) {
  if (!expected) return null;
  const hay = normName((pkg || '') + ' ' + (filename || ''));
  if (!hay) return false;
  const n = normName(expected);
  if (n.length >= 3 && hay.includes(n)) return true;
  const STOP = new Set(['for','and','the','new','with','free','app','apps','version','android','plus','pro','mod','apk','download']);
  const words = String(expected).toLowerCase().split(/[^a-z0-9\u0600-\u06FF]+/).filter(w => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
  if (!words.length) return null;
  // the first distinctive word has to show up; with several words, at least two do
  if (!hay.includes(words[0])) return false;
  if (words.length >= 3) return words.filter(w => hay.includes(w)).length >= 2;
  return true;
}

function findApkLinks(html, base) {
  const out = [];
  let m;
  APK_URL_RE.lastIndex = 0;
  while ((m = APK_URL_RE.exec(html))) {
    let raw = m[0].replace(/\\\//g, '/');
    if (raw.startsWith('//')) raw = 'https:' + raw;
    const c = checkUrl(raw, base);
    if (c.ok && !out.includes(c.url)) out.push(c.url);
    if (out.length >= 8) break;
  }
  return out;
}

async function fetchBytes(url, maxBytes, deadlineMs) {
  const started = Date.now();
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36', 'accept': '*/*' },
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) return { ok: false, reason: 'http_' + res.status };
  const len = Number(res.headers.get('content-length') || 0);
  if (len && len > maxBytes) return { ok: false, reason: 'too_big', size: len };
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, reason: 'too_big', size: total }; }
    chunks.push(value);
    if (Date.now() - started > deadlineMs) { try { await reader.cancel(); } catch {} return { ok: false, reason: 'timeout' }; }
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { ok: true, bytes: buf, contentType: (res.headers.get('content-type') || '').split(';')[0], url: res.url || url };
}

async function pageHtml(url) {
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36', 'accept': 'text/html,*/*;q=0.8' },
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    return { html: text.slice(0, 800 * 1024), status: r.status, url: r.url || url };
  } catch (e) { return { html: '', status: 0, url, error: String(e && e.message) }; }
}

async function verifyAndPack(target, chain, expected, maxBytes, opts) {
  const dl = await fetchBytes(target, maxBytes, opts.downloadMs || 90000);
  if (!dl.ok) return { stage: 'download', ok: false, error: dl.reason, size: dl.size, finalUrl: target, chain, expected, contentType: dl.contentType };
  const info = await inspectApk(dl.bytes);
  if (!info.ok) {
    return { stage: 'verify', ok: false, error: info.reason, finalUrl: target, chain, expected, contentType: dl.contentType, bytes: dl.bytes.byteLength, files: info.files || [] };
  }
  return {
    stage: 'done', ok: true, finalUrl: target,
    apk: { package: info.package, versionName: info.versionName, versionCode: info.versionCode, hasDex: info.hasDex },
    size: dl.bytes.byteLength, contentType: dl.contentType || 'application/vnd.android.package-archive',
    chain, expected, match: expected ? expected.toLowerCase() === String(info.package).toLowerCase() : null,
    bytes: dl.bytes,
  };
}

// Full run. Returns a verdict the bot can read out to him.
async function grabApp(inputUrl, opts = {}) {
  const maxBytes = opts.maxBytes || 60 * 1024 * 1024;
  const expected = expectedPackageFromUrl(inputUrl);
  const chain = [];
  const tried = [];

  const r = await resolveChain(inputUrl, { deadlineMs: opts.resolveMs || 22000, timeout: 9000 });
  chain.push(...(r.hops || []));
  tried.push({ stage: 'resolve', ok: !!r.ok, error: r.error });
  if (!r.ok && r.error !== 'too_many_redirects' && r.error !== 'timeout') {
    return { stage: 'resolve', ok: false, error: r.error, finalUrl: r.finalUrl, chain, expected, tried };
  }

  let target = null;
  let stopInfo = { finalUrl: (r && r.finalUrl) || inputUrl, error: 'no_apk_link' };

  if (r.ok && r.file && r.file.isFile) {
    target = r.finalUrl;
  } else if (r.ok) {
    const page = await pageHtml(r.finalUrl);
    tried.push({ stage: 'page', status: page.status });
    if (page.status === 403 || page.status === 429) {
      stopInfo = { finalUrl: r.finalUrl, error: 'site_blocked', status: page.status };
    }
    const cands = findApkLinks(page.html, page.url);
    for (const c of cands) {
      const rr = await resolveChain(c, { deadlineMs: 15000, timeout: 9000 });
      chain.push(...(rr.hops || []));
      if (rr.ok && rr.file && rr.file.isFile) { target = rr.finalUrl; break; }
      if (rr.ok && /\.(apk|apks|xapk)$/i.test(rr.finalUrl)) { target = rr.finalUrl; break; }
    }
    if (!target) stopInfo = { finalUrl: page.url || r.finalUrl, error: page.status === 403 ? 'site_blocked' : 'no_apk_link', candidates: cands.slice(0, 3) };
  }

  // Nothing plain worked: walk it in a real browser (timer and click gates).
  if (!target && opts.browser !== false) {
    const w = await walkGateway(inputUrl, { budgetMs: opts.browserMs || 150000 });
    tried.push({ stage: 'browser', ok: w.ok, error: w.error, clicks: (w.log || []).filter(l => l.startsWith('clicking')).length, elapsed: w.elapsed });
    if (w.ok && w.isFile) {
      target = w.finalUrl;
      chain.push({ url: inputUrl, status: 200, kind: 'browser-walk', to: target });
    } else if (w.ok && w.html) {
      const c2 = findApkLinks(w.html, w.pageUrl || w.finalUrl);
      for (const c of c2) {
        const rr = await resolveChain(c, { deadlineMs: 15000, timeout: 9000 });
        chain.push(...(rr.hops || []));
        if (rr.ok && rr.file && rr.file.isFile) { target = rr.finalUrl; break; }
      }
      if (!target) {
        const rr = await resolveChain(w.pageUrl || w.finalUrl, { deadlineMs: 20000, timeout: 9000 });
        chain.push(...(rr.hops || []));
        if (rr.ok && rr.file && rr.file.isFile) target = rr.finalUrl;
      }
      if (!target) stopInfo = { finalUrl: w.pageUrl || w.finalUrl, error: 'gateway_unfinished', step: w.lastStep || null, browserLog: (w.log || []).slice(-6) };
    } else if (!w.ok) {
      stopInfo = { finalUrl: inputUrl, error: w.error === 'no_playwright' || w.error === 'no_chrome' ? 'no_browser' : 'gateway_failed', browserLog: (w.log || []).slice(-6), detail: w.detail };
    }
  } else if (!target && opts.browser === false) {
    tried.push({ stage: 'browser', ok: false, error: 'disabled' });
  }

  if (!target) return { stage: 'walk', ok: false, ...stopInfo, chain, expected, tried };

  const out = await verifyAndPack(target, chain, expected, maxBytes, opts);
  out.tried = tried;
  if (out.ok) {
    // Name gate: refuse to hand over an app that is not the one the page sells.
    let pageName = null;
    try {
      const src = await pageHtml(inputUrl);
      pageName = expectedAppName(src.html || '');
    } catch {}
    out.pageName = pageName;
    const agrees = nameAgrees(pageName, out.apk.package, out.finalUrl.split('/').pop());
    if (agrees === false) {
      return {
        stage: 'verify', ok: false, error: 'name_mismatch',
        expectedName: pageName, actualPackage: out.apk.package, actualVersion: out.apk.versionName,
        finalUrl: target, chain, tried, size: out.size,
      };
    }
    out.nameChecked = agrees === null ? null : agrees === true;
  }
  return out;
}

// Walks timer-and-click ad gateways with a real headless Chrome.
// Used only when the plain resolver cannot get to a file on its own.
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36';

const CLICK_RE = /(تابع|متابعة|استمرار|متابعه|التالي|تحميل|اضغط|تخطي|تخطّي|أكمل|اكمل|continue|next|download|click here|skip|proceed|get link|open|reward)/i;
const GATE_FILE_RE = /\.(apk|apks|xapk|zip)(\?|#|$)/i; // never ad creatives: no mp4, webm, png

async function chromePath() {
  const fs = await import('node:fs');
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable'];
  for (const c of cands) { if (c && fs.existsSync(c)) return c; }
  return null;
}

async function loadPlaywright() {
  for (const mod of ['playwright-core', 'playwright']) {
    try { const m = await import(mod); return m; } catch {}
  }
  return null;
}

// Marks the most likely "continue" control in the page and returns it.
const MARK_SCRIPT = (reSrc) => `
  (() => {
    const RE = new RegExp(${JSON.stringify(reSrc)}, 'i');
    const els = [...document.querySelectorAll('button, a, [role="button"], input[type=submit], [onclick], [data-href]')];
    const seen = [];
    for (const el of els) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 14) continue;
      const text = ((el.innerText || el.value || el.getAttribute('aria-label') || '') + '').trim().slice(0, 80);
      const cls = (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) + '';
      const disabled = !!el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled|inactive/i.test(cls) || st.pointerEvents === 'none' || Number(st.opacity) < 0.6;
      const score = (RE.test(text) ? 3 : 0) + (el.tagName === 'BUTTON' ? 1 : 0) + (r.width > 150 ? 1 : 0) + (/btn|button|continue|next|download/i.test(cls) ? 1 : 0);
      seen.push({ text, disabled, score, cls: cls.slice(0, 60), tag: el.tagName, href: el.getAttribute('href') || '' });
    }
    document.querySelectorAll('[data-bot-pick]').forEach(e => e.removeAttribute('data-bot-pick'));
    const pick = seen.filter(s => s.score >= 3);
    const enabled = pick.filter(s => !s.disabled).sort((a, b) => b.score - a.score)[0];
    const any = pick.sort((a, b) => b.score - a.score)[0];
    if (!enabled && !any) return { found: false, all: seen.slice(0, 8) };
    const chosen = enabled || any;
    // find the element again and mark it
    for (const el of els) {
      const text = ((el.innerText || el.value || el.getAttribute('aria-label') || '') + '').trim().slice(0, 80);
      const cls = (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) + '';
      if (text === chosen.text && cls.slice(0, 60) === chosen.cls) { el.setAttribute('data-bot-pick', '1'); break; }
    }
    return { found: !!document.querySelector('[data-bot-pick="1"]'), chosen, disabled: !enabled };
  })()
`;

async function walkGateway(startUrl, opts = {}) {
  const pw = await loadPlaywright();
  if (!pw) return { ok: false, error: 'no_playwright' };
  const exe = await chromePath();
  if (!exe) return { ok: false, error: 'no_chrome' };
  const budgetMs = opts.budgetMs || 200000;
  const started = Date.now();
  const log = [];
  let browser;
  try {
    browser = await pw.chromium.launch({ executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'] });
    const ctx = await browser.newContext({
      userAgent: MOBILE_UA, viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true,
      locale: 'ar-EG', timezoneId: 'Africa/Cairo',
    });
    const files = new Set();
    const noteFile = (u) => { if (u && GATE_FILE_RE.test(u) && !/\.(js|css|png|jpe?g|gif|svg|woff2?)(\?|$)/i.test(u)) files.add(u); };
    const page = await ctx.newPage();
    page.on('request', r => noteFile(r.url()));
    page.on('response', r => noteFile(r.url()));
    const extras = [];
    ctx.on('page', p => { extras.push(p); });

    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    log.push('opened ' + page.url());

    let clicks = 0;
    let disabledWaits = 0;
    let lastStep = null;
    while (Date.now() - started < budgetMs && clicks < 18) {
      if (files.size) break;
      for (const p of extras.splice(0)) {
        // an ad opened in a new tab: let it run, tap its skip control if it has
        // one, then close it and come back to the gateway
        try {
          await p.waitForTimeout(3000);
          const u = p.url();
          noteFile(u);
          try {
            const skip = await p.evaluate(() => {
              const RE = /(skip reward|skip ad|تخطي|تخطّي|skip|close|إغلاق)/i;
              const els = [...document.querySelectorAll('button, a, [role="button"], [onclick]')];
              for (const el of els) {
                const t = ((el.innerText || el.getAttribute('aria-label') || '') + '').trim();
                if (RE.test(t) && t.length < 40) {
                  const r = el.getBoundingClientRect();
                  if (r.width > 10 && r.height > 10) { el.setAttribute('data-bot-skip', '1'); return t; }
                }
              }
              return null;
            });
            if (skip) { await p.click('[data-bot-skip="1"]', { timeout: 4000, force: true }); log.push('tapped skip in ad'); }
          } catch {}
          await p.waitForTimeout(3000);
          if (!p.isClosed()) await p.close();
          log.push('closed popup ' + u.slice(0, 80));
        } catch {}
      }
      try { await page.bringToFront(); } catch {}
      // a direct file link already on the page?
      const href = await page.evaluate((src) => {
        const RE = new RegExp(src, 'i');
        for (const a of document.querySelectorAll('a[href]')) {
          const h = a.href || '';
          if (/\.(apk|apks|xapk)(\?|#|$)/i.test(h)) return h;
          if (RE.test(a.innerText || '') && /\.(apk|apks|xapk)/i.test(h)) return h;
        }
        return null;
      }, GATE_FILE_RE.source);
      if (href) { files.add(href); log.push('found file link'); break; }

      try {
        const stp = await page.evaluate(() => { const m = (document.body.innerText || '').match(/(\d)\s*(?:\/|من)\s*(\d)/); return m ? m[0] : null; });
        if (stp) lastStep = stp;
      } catch {}
      let pick;
      try { pick = await page.evaluate(MARK_SCRIPT(CLICK_RE.source)); } catch (e) { pick = { found: false }; }
      if (pick && pick.found) {
        if (pick.disabled) {
          log.push('waiting for "' + (pick.chosen && pick.chosen.text || '') + '" to enable');
          disabledWaits++;
          if (disabledWaits >= 12) {
            // some gateways leave the button looking disabled and only listen for
            // the click; after ~40s of waiting, force it once
            try {
              await page.evaluate(() => {
                const el = document.querySelector('[data-bot-pick="1"]');
                if (el) { el.removeAttribute('disabled'); el.classList.remove('disabled'); el.style.pointerEvents = 'auto'; el.style.opacity = '1'; }
              });
              log.push('forcing a disabled continue button');
              await page.click('[data-bot-pick="1"]', { timeout: 6000, force: true });
              clicks++;
              disabledWaits = 0;
            } catch (e) { log.push('force click failed'); }
          }
          await page.waitForTimeout(2500);
          continue;
        }
        disabledWaits = 0;
        log.push('clicking "' + (pick.chosen && pick.chosen.text || '').slice(0, 40) + '"');
        try {
          await page.click('[data-bot-pick="1"]', { timeout: 8000, force: true });
          clicks++;
        } catch (e) { log.push('click failed ' + (e.message || '').slice(0, 60)); }
        await page.waitForTimeout(3500);
        continue;
      }
      // nothing to click: maybe a timer is still running
      const stepText = await page.evaluate(() => {
        const m = (document.body.innerText || '').match(/(\d+)\s*(?:\/|من)\s*3|step\s*(\d)\s*of\s*3/i);
        return m ? m[0] : null;
      });
      if (stepText) { lastStep = stepText; log.push('step ' + stepText); }
      await page.waitForTimeout(2000);
    }

    const finalUrl = [...files][0] || page.url();
    const result = { ok: true, finalUrl, isFile: files.size > 0, log, lastStep, elapsed: Date.now() - started };
    if (!files.size) {
      // no file seen: hand back the page we ended on so the caller can keep looking
      result.pageUrl = page.url();
      result.html = (await page.content().catch(() => '')).slice(0, 400000);
    }
    return result;
  } catch (e) {
    return { ok: false, error: 'browser_failed', detail: String(e && e.message || e).slice(0, 300), log };
  } finally {
    try { if (browser) await browser.close(); } catch {}
  }
}

// Shared Telegram bot logic. Used by worker.mjs (Cloudflare) and poll.mjs (any node host).


const DEFAULT_MAX_FILE = 20 * 1024 * 1024; // 20 MB: safely under Telegram's 50 MB bot upload limit

function apiBase(token) {
  const base = (globalThis.process && process.env && process.env.TG_API_BASE) || 'https://api.telegram.org/';
  return base.replace(/\/?$/, '/') + 'bot' + token + '/';
}

async function tg(token, method, payload) {
  const res = await fetch(apiBase(token) + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  try { return await res.json(); } catch { return { ok: false }; }
}

function extractUrl(text) {
  if (!text) return null;
  const m = text.match(/https?:\/\/[^\s<>"']+/i);
  if (m) return m[0].replace(/[)\],.،؛]+$/, '');
  const bare = text.match(/(?:^|\s)((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?)/i);
  if (bare) return 'https://' + bare[1];
  return null;
}

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }

function fmtSize(n) {
  if (!n) return '';
  const mb = n / (1024 * 1024);
  if (mb >= 1) return mb.toFixed(1) + ' ميجا';
  return Math.round(n / 1024) + ' كيلو';
}

function buildReply(r) {
  if (!r.ok) {
    switch (r.error) {
      case 'not_a_url': return 'ابعتلي لينك بيبدأ بـ http أو https.';
      case 'blocked_local': return 'اللينك ده بيوصل لعنوان داخلي أو محلي، ومش هفتحه.';
      case 'blocked_scheme': return 'بفتح لينكات http و https بس.';
      case 'blocked_port': return 'اللينك على بورت غريب، مش هفتحه.';
      case 'too_many_redirects': return 'اللينك بيلف على نفسه من غير ما يوصل لحاجة.\nآخر عنوان: ' + r.finalUrl;
      case 'timeout': return 'الموقع خد وقت طويل. آخر عنوان وصلتله:\n' + r.finalUrl;
      case 'fetch_failed': return 'مقدرتش أفتح اللينك. آخر عنوان:\n' + r.finalUrl;
      default: return 'مقدرتش أحل اللينك. آخر عنوان:\n' + r.finalUrl;
    }
  }
  const out = [];
  const path = [];
  for (const h of r.hops) { const x = hostOf(h.url); if (path[path.length - 1] !== x) path.push(x); }
  const endHost = hostOf(r.finalUrl);
  if (path[path.length - 1] !== endHost) path.push(endHost);

  if (r.file && r.file.isFile) {
    out.push('✅ اللينك المباشر:');
    out.push(r.finalUrl);
    if (r.file.filename || r.file.contentLength) {
      out.push('');
      out.push('📦 ' + (r.file.filename || 'ملف') + (r.file.contentLength ? ' — ' + fmtSize(r.file.contentLength) : ''));
    }
  } else {
    out.push('✅ آخر لينك وصلت له:');
    out.push(r.finalUrl);
    if (r.manual) out.push('\n⚠️ الصفحة دي فيها إعلان أو تحقق محتاج ضغطة منك، مش هعديها لوحدي.');
    else if ((r.notes || []).includes('blocked_by_site')) out.push('\n⚠️ الموقع رفض يفتح معايا (حماية بوتات). اللينك اللي فوق هو آخر حاجة وصلتلها.');
  }
  if (path.length > 1) out.push('\nالمسار: ' + path.join(' ← '));
  return out.join('\n');
}

async function downloadFile(url, maxBytes) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) return { ok: false, reason: 'http_' + res.status };
  const len = Number(res.headers.get('content-length') || 0);
  if (len && len > maxBytes) return { ok: false, reason: 'too_big', size: len };
  const chunks = []; let total = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, reason: 'too_big', size: total }; }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { ok: true, bytes: buf, contentType: res.headers.get('content-type') || 'application/octet-stream' };
}

async function sendDocument(token, chatId, file, filename, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  if (caption) fd.append('caption', caption.slice(0, 1024));
  fd.append('document', new Blob([file.bytes], { type: file.contentType }), filename || 'file.bin');
  const res = await fetch(apiBase(token) + 'sendDocument', { method: 'POST', body: fd });
  try { return await res.json(); } catch { return { ok: false }; }
}

function buildAppReply(r) {
  if (r.ok) {
    const out = ['✅ ' + (r.apk.package || '') + (r.apk.versionName ? ' — إصدار ' + r.apk.versionName : '')];
    if (r.apk.versionCode) out.push('كود الإصدار: ' + r.apk.versionCode);
    out.push('الحجم: ' + fmtSize(r.size));
    if ((r.tried || []).some(t => t.stage === 'browser' && t.ok)) out.push('عدّيت خطوات الإعلانات بمتصفح حقيقي.');
    if (r.nameChecked === true && r.pageName) out.push('اتأكدت إنه نفس التطبيق اللي في الصفحة: ' + r.pageName);
    if (r.nameChecked === null && (r.tried || []).some(t => t.stage === 'browser')) out.push('مفيش اسم تطبيق في اللينك ده أتأكد منه، فشوف الباكدج فوق.');
    if (r.match === false) {
      out.push('\n⚠️ اللينك كان بيقول تطبيق ' + r.expected + '، والملف اللي جواه ' + r.apk.package + '.');
    }
    return out.join('\n');
  }
  switch (r.error) {
    case 'not_a_url': return 'ابعتلي لينك بيبدأ بـ http أو https.';
    case 'blocked_local': return 'اللينك ده بيوصل لعنوان داخلي، ومش هفتحه.';
    case 'blocked_scheme': return 'بفتح لينكات http و https بس.';
    case 'blocked_port': return 'اللينك على بورت غريب، مش هفتحه.';
    case 'too_many_redirects': return 'اللينك بيلف على نفسه من غير ما يوصل لحاجة.\nآخر عنوان: ' + r.finalUrl;
    case 'timeout': return 'الموقع خد وقت طويل ومكملش. آخر عنوان:\n' + r.finalUrl;
    case 'fetch_failed': return 'مقدرتش أفتح اللينك. آخر عنوان:\n' + r.finalUrl;
    case 'site_blocked': return 'الموقع رفض يفتح معايا (حماية بوتات). مش هقدر أوصل للملف من هنا.\nآخر عنوان: ' + r.finalUrl;
    case 'no_apk_link': return 'وصلت لصفحة تحميل بس ملف التطبيق مش ظاهر فيها (بيتبني بجافاسكريبت). مش هخمّن.\nالصفحة: ' + r.finalUrl;
    case 'too_big': return 'الملف أكبر من الحد اللي أقدر أنزّله (' + fmtSize(r.size) + ').';
    case 'not_zip': return 'اللي في آخر اللينك مش تطبيق، ده ' + (r.contentType || 'ملف تاني') + '. مش هبعتهولك.';
    case 'not_apk': return 'وصلت لملف مضغوط عادي، مش تطبيق أندرويد (مفيش AndroidManifest). اللي جواه: ' + ((r.files || []).slice(0, 4).join(', ') || 'ملفات').replace(/</g, '');
    case 'split_bundle': return 'ده ملف أجزاء (.apks/.xapk) مش تطبيق واحد يتثبت. مش هبعته.';
    case 'name_mismatch': return 'مش هبعت الملف ده. الصفحة بتقول التطبيق «' + (r.expectedName || '') + '»، والملف اللي جواه تطبيق تاني: ' + (r.actualPackage || '') + (r.actualVersion ? ' ' + r.actualVersion : '') + '.';
    case 'gateway_unfinished': {
      const step = r.step ? 'وقف عند الخطوة ' + String(r.step).replace(' / ', ' من ') : 'وقف في نص خطوات الإعلانات';
      return 'اللينك ده وراه خطوات إعلانات، والموقع ' + step + ' وماوصلش لملف التطبيق. مش هبعتلك حاجة غير التطبيق نفسه.';
    }
    case 'gateway_failed': return 'اللينك ده محتاج متصفح حقيقي، والمتصفح وقف أو الموقع رفضه. آخر صفحة:\n' + (r.finalUrl || '');
    case 'no_browser': return 'اللينك ده محتاج متصفح حقيقي يتخطى الإعلانات، ومفيش متصفح متاح على السيرفر دلوقتي.';
    case 'manifest_unreadable': return 'نزّلت الملف بس مقدرتش أقرأ بيانات التطبيق جواه، فمش هبعته وأنا مش متأكد.';
    default: return 'مقدرتش أوصل لتطبيق من اللينك ده (' + (r.error || 'سبب غير معروف') + ').';
  }
}

async function handleMessage(msg, env) {
  const token = env.BOT_TOKEN;
  const chatId = msg.chat && msg.chat.id;
  if (!chatId || !token) return;
  const owner = (env.OWNER_ID || '').trim();
  if (owner && String(chatId) !== owner) {
    await tg(token, 'sendMessage', { chat_id: chatId, text: 'البوت ده مش متاح للاستخدام العام.' });
    return;
  }
  const text = msg.text || msg.caption || '';
  if (/^\/(start|help)\b/i.test(text.trim())) {
    await tg(token, 'sendMessage', {
      chat_id: chatId,
      text: 'ابعتلي لينك تطبيق وراه إعلانات، وأنا هفتح السلسلة كلها وأبعتلك ملف التطبيق نفسه هنا، مكتوب معاه اسم الباكدج والإصدار.',
      disable_web_page_preview: true,
    });
    return;
  }
  const url = extractUrl(text);
  if (!url) {
    await tg(token, 'sendMessage', { chat_id: chatId, text: 'مفيش لينك في الرسالة.' });
    return;
  }
  await tg(token, 'sendChatAction', { chat_id: chatId, action: 'typing' });
  const maxSend = (Number(env.MAX_FILE_MB || 0) || 49) * 1024 * 1024;
  console.log('REQ chat=' + chatId + ' url=' + url);
  const r = await grabApp(url, { maxBytes: 60 * 1024 * 1024 });
  console.log('RES url=' + url + ' stage=' + r.stage + ' ok=' + r.ok + ' err=' + (r.error || '-') +
    ' pkg=' + (r.apk && r.apk.package || '-') + ' ver=' + (r.apk && r.apk.versionName || '-') +
    ' size=' + (r.size || 0) + ' final=' + (r.finalUrl || '-') +
    ' tried=' + JSON.stringify((r.tried || []).map(t => t.stage + ':' + (t.ok ? 'ok' : (t.error || 'no')))));
  await tg(token, 'sendMessage', { chat_id: chatId, text: buildAppReply(r), disable_web_page_preview: true });
  if (!r.ok || !r.bytes) return;
  if (r.size > maxSend) {
    await tg(token, 'sendMessage', {
      chat_id: chatId,
      text: 'التطبيق ' + fmtSize(r.size) + '، وتليجرام مش بيسمح للبوتات تبعت ملف أكبر من 50 ميجا. ده اللينك المباشر لنفس الملف:\n' + r.finalUrl,
      disable_web_page_preview: true,
    });
    return;
  }
  await tg(token, 'sendChatAction', { chat_id: chatId, action: 'upload_document' });
  const name = (r.apk.package || 'app') + (r.apk.versionName ? '-' + r.apk.versionName : '') + '.apk';
  const caption = r.apk.package + (r.apk.versionName ? ' v' + r.apk.versionName : '') + (r.apk.versionCode ? ' (' + r.apk.versionCode + ')' : '') + ' — ' + fmtSize(r.size);
  const sent = await sendDocument(token, chatId, { bytes: r.bytes, contentType: 'application/vnd.android.package-archive' }, name, caption);
  if (!sent.ok) {
    await tg(token, 'sendMessage', { chat_id: chatId, text: 'تليجرام رفض الملف (' + (sent.description || 'خطأ') + '). اللينك المباشر:\n' + r.finalUrl, disable_web_page_preview: true });
  }
}

async function handleUpdate(update, env) {
  if (update && update.message) await handleMessage(update.message, env);
}


// Webhook server for any always-on node host (Render free, Railway, a VPS).
// Telegram posts updates here; we answer 200 at once and work in the background.



const port = Number(process.env.PORT || 8080);
const secret = (process.env.WEBHOOK_SECRET || '').trim();

const POLL = process.argv.includes('--poll') || (process.env.MODE || '') === 'poll';

if (POLL) {
  // Long-poll mode: for a host that runs the process without a public URL.
  const token = process.env.BOT_TOKEN;
  if (!token) { console.error('BOT_TOKEN missing'); process.exit(1); }
  const runSeconds = Number(process.env.RUN_SECONDS || 0);
  const started = Date.now();
  let offset = 0;
  const loop = async () => {
    while (true) {
      if (runSeconds && Date.now() - started > runSeconds * 1000) break;
      try {
        const res = await fetch('https://api.telegram.org/bot' + token + '/getUpdates?timeout=50&offset=' + offset + '&allowed_updates=%5B%22message%22%5D', { signal: AbortSignal.timeout(70000) });
        const data = await res.json();
        if (data.ok && Array.isArray(data.result)) {
          for (const u of data.result) {
            offset = u.update_id + 1;
            try { await handleUpdate(u, process.env); } catch (e) { console.error('update failed', e && e.message); }
          }
        } else if (!data.ok) {
          console.error('getUpdates:', data.description || 'error');
          await new Promise(r => setTimeout(r, 5000));
        }
      } catch (e) {
        console.error('poll error', e && e.message);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
    process.exit(0);
  };
  loop();
} else {
http.createServer((req, res) => {
  if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('link bot ok'); }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) { res.writeHead(403); return res.end(); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on('end', () => {
    res.writeHead(200); res.end('ok');
    try {
      const update = JSON.parse(body);
      handleUpdate(update, process.env).catch(e => console.error('handler', e && e.message));
    } catch (e) { console.error('bad update', e && e.message); }
  });
}).listen(port, () => console.log('listening on ' + port));
}

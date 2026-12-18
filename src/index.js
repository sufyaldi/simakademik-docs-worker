/**
 * Cloudflare Worker — Proxy & cache dokumentasi SEVIMA untuk Portal SIM Akademik IAIN Parepare
 * ---------------------------------------------------------------------------------------------
 * Sumber : https://knowledge.sevima.com (Next.js / KnowledgeBase.com, data di <script id="__NEXT_DATA__">)
 * Fungsi : 1) menembus CORS (browser tidak bisa fetch langsung ke knowledge.sevima.com)
 *          2) mengubah HTML Next.js menjadi JSON rapi
 *          3) membersihkan HTML artikel (hapus script/event handler, tulis ulang link internal)
 *          4) cache di edge + cadangan "stale" bila SEVIMA sedang down
 *
 * Endpoint:
 *   GET /api/index[?topics=a,b] -> daftar topik yang diizinkan + daftar judul artikel (untuk menu & pencarian)
 *   GET /api/topic/:slug        -> satu topik + artikelnya
 *   GET /api/article/:slug      -> isi artikel (HTML sudah dibersihkan)
 *   GET /api/search?q=kata      -> pencarian judul artikel di semua topik yang diizinkan
 *   GET /api/health             -> cek status
 *
 * Deploy: Workers & Pages > Create > Worker > tempel file ini > Deploy.
 * Variabel opsional (Settings > Variables):
 *   TOPICS          = a-modul-akademik,m-feeder-dan-pddikti,changelog-modul-akademik
 * Istilah: "SIAKAD Cloud" -> "Sisfokampus", "SEVIMA Platform" -> "Sisfokampus IAIN Parepare", "SEVIMA" -> "IAIN Parepare"
 *   ALLOWED_ORIGINS = https://akademik.sisfo.iainpare.ac.id,https://www.iainpare.ac.id
 */

const SOURCE = 'https://knowledge.sevima.com';

const DEFAULT_TOPICS = [
  'a-modul-akademik',
  'm-feeder-dan-pddikti',
  'changelog-modul-akademik',
  'g-modul-e-learning-edlink',
  'changelog-modul-e-learning-edlink',
];

const DEFAULT_ORIGINS = [
  'https://akademik.sisfo.iainpare.ac.id',
  'https://elearning.sisfo.iainpare.ac.id',
  'https://www.iainpare.ac.id',
];

const TTL_INDEX = 6 * 3600;      // 6 jam
const TTL_ARTICLE = 24 * 3600;   // 24 jam
const TTL_STALE = 30 * 86400;    // cadangan 30 hari bila sumber gagal
const CACHE_VER = 'v4';          // naikkan bila format/istilah berubah agar cache lama tidak dipakai

/* Penyesuaian istilah untuk IAIN Parepare (hanya teks, bukan URL) */
function rebrand(text) {
  if (!text) return text;
  return String(text)
    .replace(/(?<![.\/@\w-])SIAKAD[\s-]*Cloud(?![\w-]|\.\w)/gi, 'Sisfokampus')
    .replace(/(?<![.\/@\w-])SIAKAD(?!\w|\.\w)/gi, 'Sisfokampus')
    .replace(/(?<![.\/@\w-])SEVIMA[\s-]*Platform(?![\w-]|\.\w)/gi, 'Sisfokampus IAIN Parepare')
    .replace(/(?<![.\/@\w-])SEVIMA(?!\w|\.\w)/gi, 'IAIN Parepare');
}
function rebrandHtml(html) {
  // hanya ganti teks di antara tag, atribut (href/src) tidak disentuh
  return String(html || '').replace(/>([^<]+)</g, (m, t) => '>' + rebrand(t) + '<');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, cors);

    const allTopics = listEnv(env.TOPICS, DEFAULT_TOPICS);
    const wanted = listEnv(url.searchParams.get('topics'), []).filter((t) => allTopics.includes(t));
    const topics = wanted.length ? wanted : allTopics; // dipakai /api/index & /api/search
    const path = url.pathname.replace(/\/+$/, '');

    try {
      if (path === '/api/health') return json({ ok: true, source: SOURCE, topics: allTopics }, 200, cors);

      if (path === '/api/index') {
        const data = await cached(ctx, 'index:' + topics.join(','), TTL_INDEX, () => buildIndex(topics));
        return json(data, 200, cors, TTL_INDEX);
      }

      if (path.startsWith('/api/topic/')) {
        const slug = cleanSlug(path.slice('/api/topic/'.length));
        if (!allTopics.includes(slug)) return json({ error: 'Topik tidak tersedia' }, 404, cors);
        const data = await cached(ctx, 'topic:' + slug, TTL_INDEX, () => fetchTopic(slug));
        return json(data, 200, cors, TTL_INDEX);
      }

      if (path.startsWith('/api/article/')) {
        const slug = cleanSlug(path.slice('/api/article/'.length));
        const data = await cached(ctx, 'article:' + slug, TTL_ARTICLE, () => fetchArticle(slug));
        // Cegah Worker dipakai sebagai proxy umum: hanya artikel dari topik yang diizinkan
        if (data.topic && !allTopics.includes(data.topic.slug)) {
          return json({ error: 'Artikel di luar cakupan portal', source: data.sourceUrl }, 404, cors);
        }
        return json(data, 200, cors, TTL_ARTICLE);
      }

      if (path === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (q.length < 2) return json({ q, results: [] }, 200, cors);
        const index = await cached(ctx, 'index:' + topics.join(','), TTL_INDEX, () => buildIndex(topics));
        const words = q.split(/\s+/).filter(Boolean);
        const results = [];
        for (const t of index.topics) {
          for (const a of t.articles) {
            const title = a.title.toLowerCase();
            if (words.every((w) => title.includes(w))) {
              results.push({ ...a, topic: { slug: t.slug, name: t.name }, score: title.startsWith(words[0]) ? 2 : 1 });
            }
          }
        }
        results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'id'));
        return json({ q, total: results.length, results: results.slice(0, 50) }, 200, cors, 600);
      }

      return json({ error: 'Not found', endpoints: ['/api/index', '/api/topic/:slug', '/api/article/:slug', '/api/search?q='] }, 404, cors);
    } catch (err) {
      return json({ error: 'Gagal mengambil data dari sumber', detail: String(err.message || err) }, 502, cors);
    }
  },
};

/* ------------------------------------------------------------------ */
/* Ambil & parsing data dari knowledge.sevima.com                      */
/* ------------------------------------------------------------------ */

async function fetchNextData(slug) {
  const pageUrl = `${SOURCE}/${slug ? slug + '/' : ''}`;
  const res = await fetch(pageUrl, {
    headers: {
      'User-Agent': 'IAINParepare-SIMAkademik-Docs/1.0 (+https://akademik.sisfo.iainpare.ac.id)',
      Accept: 'text/html',
    },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Sumber merespons ${res.status} untuk ${pageUrl}`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Struktur halaman sumber berubah (__NEXT_DATA__ tidak ditemukan)');
  const nd = JSON.parse(m[1]);
  if (nd?.props?.pageProps?.isPageNotFound || nd?.props?.isPageNotFound) throw new Error('Halaman tidak ditemukan di sumber');
  return { pageProps: nd.props.pageProps || {}, pageUrl };
}

async function fetchHomeTopics() {
  const { pageProps } = await fetchNextData('');
  return (pageProps.topics || []).map((t) => ({ slug: t.slug, name: rebrand(t.name) }));
}

async function fetchTopic(slug) {
  const { pageProps, pageUrl } = await fetchNextData(slug);
  const t = pageProps.topic;
  if (!t) throw new Error('Data topik tidak ditemukan');
  return {
    slug: t.slug,
    name: rebrand(t.name),
    sourceUrl: pageUrl,
    total: (t.articles || []).length,
    articles: (t.articles || []).map((a) => ({ slug: a.slug, title: rebrand(a.title) })),
    fetchedAt: new Date().toISOString(),
  };
}

async function buildIndex(topics) {
  // urutan & nama mengikuti beranda sumber; topik yang diizinkan saja
  let names = {};
  try {
    (await fetchHomeTopics()).forEach((t) => (names[t.slug] = t.name));
  } catch (_) { /* tetap lanjut walau beranda gagal */ }

  const results = await Promise.allSettled(topics.map((s) => fetchTopic(s)));
  const list = results
    .map((r, i) => (r.status === 'fulfilled' ? r.value : { slug: topics[i], name: names[topics[i]] || topics[i], total: 0, articles: [], error: true }))
    .map((t) => ({ ...t, name: names[t.slug] || t.name }));

  return {
    source: SOURCE,
    totalArticles: list.reduce((n, t) => n + t.total, 0),
    topics: list,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchArticle(slug) {
  const { pageProps, pageUrl } = await fetchNextData(slug);
  const a = pageProps.article;
  if (!a) throw new Error('Data artikel tidak ditemukan');
  const topic = pageProps.articleTopic || null;
  const html = rebrandHtml(await sanitize(a.content || ''));
  const list = topic?.articles || [];
  const idx = list.findIndex((x) => x.slug === a.slug);
  return {
    slug: a.slug,
    title: rebrand(a.title),
    html,
    excerpt: rebrand((a.plainText || '').replace(/\s+/g, ' ').trim().slice(0, 220)),
    updatedAt: a.updatedAt ? new Date(a.updatedAt).toISOString() : null,
    sourceUrl: pageUrl,
    topic: topic ? { slug: topic.slug, name: rebrand(topic.name) } : null,
    prev: idx > 0 ? { slug: list[idx - 1].slug, title: rebrand(list[idx - 1].title) } : null,
    next: idx >= 0 && idx < list.length - 1 ? { slug: list[idx + 1].slug, title: rebrand(list[idx + 1].title) } : null,
    fetchedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Pembersihan HTML artikel (HTMLRewriter)                             */
/* ------------------------------------------------------------------ */

async function sanitize(html) {
  const sourceHost = new URL(SOURCE).host;
  const rewriter = new HTMLRewriter()
    .on('script, style, link, meta, form, input, button, textarea, select, object, embed, noscript', {
      element(el) { el.remove(); },
    })
    .on('iframe', {
      element(el) {
        const src = el.getAttribute('src') || '';
        if (!/^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com|player\.vimeo\.com|drive\.google\.com)\//.test(src)) el.remove();
        else { el.setAttribute('loading', 'lazy'); el.setAttribute('allowfullscreen', ''); }
      },
    })
    .on('*', {
      element(el) {
        const drop = [];
        for (const [name, value] of el.attributes) {
          if (/^on/i.test(name) || name === 'style' && /expression|url\(/i.test(value)) drop.push(name);
          if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(value)) drop.push(name);
        }
        drop.forEach((n) => el.removeAttribute(n));
      },
    })
    .on('a[href]', {
      element(el) {
        const href = el.getAttribute('href');
        let u;
        try { u = new URL(href, SOURCE); } catch (_) { return; }
        if (u.host === sourceHost) {
          const slug = u.pathname.replace(/^\/|\/$/g, '');
          if (slug && !slug.includes('/')) { el.setAttribute('href', '#/artikel/' + slug); el.setAttribute('data-sak-internal', slug); return; }
        }
        if (/^https?:/.test(u.protocol)) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
      },
    })
    .on('img', {
      element(el) {
        const src = el.getAttribute('src');
        if (src) { try { el.setAttribute('src', new URL(src, SOURCE).href); } catch (_) {} }
        el.setAttribute('loading', 'lazy');
        el.setAttribute('decoding', 'async');
      },
    });

  const res = rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  return await res.text();
}

/* ------------------------------------------------------------------ */
/* Cache: segar di edge + cadangan stale bila sumber gagal             */
/* ------------------------------------------------------------------ */

async function cached(ctx, key, ttl, producer) {
  key = CACHE_VER + ':' + key;
  const cache = caches.default;
  const freshKey = new Request('https://cache.local/fresh/' + encodeURIComponent(key));
  const staleKey = new Request('https://cache.local/stale/' + encodeURIComponent(key));

  const hit = await cache.match(freshKey);
  if (hit) return hit.json();

  try {
    const data = await producer();
    const body = JSON.stringify(data);
    ctx.waitUntil(Promise.all([
      cache.put(freshKey, new Response(body, { headers: { 'Cache-Control': `public, max-age=${ttl}` } })),
      cache.put(staleKey, new Response(body, { headers: { 'Cache-Control': `public, max-age=${TTL_STALE}` } })),
    ]));
    return data;
  } catch (err) {
    const stale = await cache.match(staleKey);
    if (stale) { const d = await stale.json(); d.stale = true; return d; }
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Utilitas                                                            */
/* ------------------------------------------------------------------ */

function corsHeaders(origin, env) {
  const allowed = listEnv(env.ALLOWED_ORIGINS, DEFAULT_ORIGINS);
  const ok = allowed.includes('*') || allowed.includes(origin) || /^https?:\/\/localhost(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin || allowed[0] : allowed[0],
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function json(data, status, headers, maxAge = 0) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? `public, max-age=${Math.min(maxAge, 3600)}` : 'no-store',
      'X-Content-Source': SOURCE,
    },
  });
}

function listEnv(v, fallback) {
  return v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : fallback;
}

function cleanSlug(s) {
  return decodeURIComponent(s).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 200);
}

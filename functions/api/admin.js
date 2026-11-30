// /api/admin —— 官网工况线索的口令后台接口（Cloudflare Pages Functions + D1）
//
// 鉴权：请求头 X-Admin-Key 必须等于环境变量 ADMIN_TOKEN（secret_text）。
// 没有账号体系、没有 Cookie、没有第三方依赖：口令错就问不出任何东西。
// 失败次数按 IP 计数（10 分钟 8 次），防止暴力猜口令。

const WINDOW = 10 * 60 * 1000;
const MAX_FAIL = 8;
const fails = new Map();

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function ipOf(request) {
  return request.headers.get('CF-Connecting-IP') || '0.0.0.0';
}

// 等长比较 + 逐字符异或，避免按字符提前返回泄露口令前缀
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function blocked(ip) {
  const now = Date.now();
  const arr = (fails.get(ip) || []).filter((t) => now - t < WINDOW);
  fails.set(ip, arr);
  return arr.length >= MAX_FAIL;
}

function markFail(ip) {
  const arr = fails.get(ip) || [];
  arr.push(Date.now());
  fails.set(ip, arr);
}

function clean(v, n) {
  return typeof v === 'string' ? v.trim().slice(0, n || 200) : '';
}

export async function onRequest(context) {
  const { request, env } = context;
  const ip = ipOf(request);

  if (!env.ADMIN_TOKEN) return json({ ok: false, error: 'admin_not_configured' }, 503);
  if (blocked(ip)) return json({ ok: false, error: 'too_many_attempts' }, 429);

  const key = request.headers.get('X-Admin-Key') || '';
  if (!sameSecret(key, env.ADMIN_TOKEN)) {
    markFail(ip);
    return json({ ok: false, error: 'unauthorized' }, 401);
  }

  if (!env.DB) return json({ ok: false, error: 'db_not_bound' }, 503);

  const url = new URL(request.url);

  if (request.method === 'GET') {
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const size = Math.min(100, Math.max(10, parseInt(url.searchParams.get('size') || '30', 10) || 30));
    const q = clean(url.searchParams.get('q'), 40);
    const status = clean(url.searchParams.get('status'), 20);

    const where = [];
    const args = [];
    if (q) {
      where.push('(company LIKE ? OR person LIKE ? OR phone LIKE ? OR place LIKE ?)');
      const like = '%' + q + '%';
      args.push(like, like, like, like);
    }
    if (status === 'new' || status === 'contacted' || status === 'quoted' || status === 'won' || status === 'invalid') {
      where.push('status = ?');
      args.push(status);
    }
    const sql = where.length ? ' WHERE ' + where.join(' AND ') : '';

    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM inquiries' + sql).bind(...args).first('n');
    const rows = await env.DB.prepare(
      'SELECT id, company, person, phone, email, place, capacity, source, purpose, note, ref, utm_source, utm_medium, utm_campaign, ip, ua, status, created_at FROM inquiries' +
        sql +
        ' ORDER BY id DESC LIMIT ? OFFSET ?'
    )
      .bind(...args, size, (page - 1) * size)
      .all();

    return json({
      ok: true,
      total: total || 0,
      page,
      size,
      items: rows.results || [],
    });
  }

  if (request.method === 'POST') {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: 'bad_json' }, 400);
    }
    const id = parseInt(body && body.id, 10);
    const status = clean(body && body.status, 20);
    if (!id || !['new', 'contacted', 'quoted', 'won', 'invalid'].includes(status)) {
      return json({ ok: false, error: 'bad_params' }, 400);
    }
    await env.DB.prepare('UPDATE inquiries SET status = ? WHERE id = ?').bind(status, id).run();
    return json({ ok: true });
  }

  if (request.method === 'DELETE') {
    const id = parseInt(url.searchParams.get('id') || '', 10);
    if (!id) return json({ ok: false, error: 'bad_params' }, 400);
    await env.DB.prepare('DELETE FROM inquiries WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }

  return json({ ok: false, error: 'method_not_allowed' }, 405);
}

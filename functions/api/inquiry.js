// POST /api/inquiry —— 官网「提交工况」表单的接收端（Cloudflare Pages Functions）
//
// 三条通道，互不依赖，任一成功即视为提交成功：
//   env.DB（D1 数据库）  主通道：结构化落库，可用 /admin 口令后台查看、流转、导出
//   INQUIRY_WEBHOOK      可选：飞书多维表格自动化 webhook（结构化落表）/ 群机器人（纯文本）
//   INQUIRY_WEBHOOK_TOKEN 可选：多维表格开了「凭证校验」时填 Bearer token
//   RESEND_API_KEY       可选：Resend 邮件 API Key
//   INQUIRY_EMAIL_TO     可选：收件邮箱（多个用逗号分隔）
//   INQUIRY_EMAIL_FROM   可选：发件地址（需在 Resend 里已验证过的域名）
//
// 一个通道都没配时返回 503 { error: 'not_configured' }，前端据此提示改用电话/邮箱。
// 本站不落库、不写 D1/KV：一条工况只做即时转发，减少个人信息留存面。

const MAX = { company: 80, person: 40, phone: 40, email: 120, place: 80, capacity: 30, note: 800 };

// 基础频次限制：同一 IP 10 分钟内最多 6 次，超限返回 429。
// 只在当前 isolate 内存里计数，属于尽力而为的第一道闸，不落库、不写 KV。
const RATE = { windowMs: 10 * 60 * 1000, max: 6, keep: 4000 };
const hits = new Map();

function overLimit(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);
  arr.push(now);
  if (hits.size > RATE.keep) {
    for (const [k, v] of hits) {
      if (!v.length || now - v[v.length - 1] > RATE.windowMs) hits.delete(k);
    }
  }
  hits.set(ip, arr);
  return arr.length > RATE.max;
}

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

function clip(v, n) {
  return typeof v === 'string' ? v.trim().slice(0, n) : '';
}

// 短字段压成单行，避免换行/制表符把转发消息的结构打乱
function one(v, n) {
  return clip(v, n).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || '0.0.0.0';
}

function buildText(d) {
  const lines = [
    '【官网工况提交】',
    `公司：${d.company}`,
    `联系人：${d.person}`,
    `电话/微信：${d.phone}`,
    d.email ? `邮箱：${d.email}` : '',
    d.place ? `项目地：${d.place}` : '',
    d.capacity ? `需求水量：${d.capacity} t/d` : '',
    d.source ? `源水：${d.source}` : '',
    d.use ? `用途：${d.use}` : '',
    d.note ? `补充：${d.note}` : '',
    (d.utm_source || d.utm_medium || d.utm_campaign)
      ? `渠道：${[d.utm_source, d.utm_medium, d.utm_campaign].filter(Boolean).join(' / ')}`
      : '',
    `来源页：${d.ref}`,
    `时间：${d.ts}（UTC）`,
    `IP：${d.ip}`,
  ];
  return lines.filter(Boolean).join('\n');
}

// 飞书多维表格「自动化 → 接收到 webhook 时」的地址，需要结构化 JSON 才能落成字段
function isBaseAutomation(url) {
  return /base\/automation|open-apis\/automation|automation\/webhook/i.test(url);
}

// 提交时间统一成北京时间字符串（飞书日期字段能直接解析，人看也不别扭）
function shanghaiTime() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

// 多维表格字段名与本站字段的对应关系，键名即自动化里「第 1 步」可见的字段
function buildRecord(d, text) {
  return {
    company: d.company,
    person: d.person,
    phone: d.phone,
    email: d.email,
    place: d.place,
    capacity: d.capacity,
    source: d.source,
    use: d.use,
    note: d.note,
    ref: d.ref,
    ts: shanghaiTime(),
    ip: d.ip,
    summary: text,                                                     // 便于存档的整段文本
  };
}

async function postWebhook(url, text, d, token) {
  let payload;
  if (isBaseAutomation(url)) {
    payload = buildRecord(d, text);                                    // 飞书多维表格自动化 webhook
  } else if (/qyapi\.weixin\.qq\.com/.test(url)) {
    payload = { msgtype: 'text', text: { content: text } };            // 企业微信群机器人
  } else if (/open\.(feishu|larksuite)\.(cn|larksuite\.com)|open\.larksuite/.test(url)) {
    payload = { msg_type: 'text', content: { text } };                 // 飞书自定义机器人
  } else {
    payload = { text };                                                // 通用端点
  }
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;                // 多维表格开了凭证校验时用
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error('webhook ' + res.status);
  return true;
}

async function sendMail(env, d, text) {
  const key = env.RESEND_API_KEY;
  const to = (env.INQUIRY_EMAIL_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!key || !to.length) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.INQUIRY_EMAIL_FROM || 'onboarding@resend.dev',
      to,
      subject: `官网工况：${d.company}｜${d.capacity || '水量待定'} t/d`,
      text,
    }),
  });
  if (!res.ok) throw new Error('resend ' + res.status);
  return true;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

  // 只接受本站页面发来的请求：浏览器的跨站 POST 会带 Origin，一律核对同源
  const origin = request.headers.get('Origin') || '';
  if (origin && origin !== new URL(request.url).origin) {
    return json({ ok: false, error: 'forbidden_origin' }, 403);
  }

  if (overLimit(clientIp(request))) {
    return new Response(JSON.stringify({ ok: false, error: 'rate_limited' }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Retry-After': '600',
      },
    });
  }

  let raw;
  try {
    raw = await request.json();
  } catch (e) {
    return json({ ok: false, error: 'bad_json' }, 400);
  }
  if (!raw || typeof raw !== 'object') return json({ ok: false, error: 'bad_payload' }, 400);

  // 蜜罐：机器人填了隐藏字段，直接假装成功，不给对方反馈
  if (typeof raw.website === 'string' && raw.website.trim() !== '') {
    return json({ ok: true, skipped: true });
  }

  const d = {
    company: one(raw.company, MAX.company),
    person: one(raw.person, MAX.person),
    phone: one(raw.phone, MAX.phone),
    email: one(raw.email, MAX.email),
    place: one(raw.place, MAX.place),
    capacity: one(raw.capacity, MAX.capacity),
    source: one(raw.source, 40),
    use: one(raw.use, 40),
    note: clip(raw.note, MAX.note),
    ref: one(raw.ref, 200),
    utm_source: one(raw.utm_source, 60),
    utm_medium: one(raw.utm_medium, 60),
    utm_campaign: one(raw.utm_campaign, 60),
    ts: one(raw.ts, 40),
    ip: clientIp(request),
  };

  if (!d.company || !d.person || !d.phone) return json({ ok: false, error: 'missing_fields' }, 400);
  if (d.phone.replace(/\D/g, '').length < 7) return json({ ok: false, error: 'bad_phone' }, 400);
  if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return json({ ok: false, error: 'bad_email' }, 400);

  const text = buildText(d);
  const store = env.DB;
  const hook = env.INQUIRY_WEBHOOK;
  const mailReady = !!(env.RESEND_API_KEY && env.INQUIRY_EMAIL_TO);

  if (!store && !hook && !mailReady) return json({ ok: false, error: 'not_configured' }, 503);

  const results = { db: false, webhook: false, mail: false };
  const errors = [];

  // 主通道：落库。字段名固定，管理后台按这套列读取
  if (store) {
    try {
      await store
        .prepare(
          'INSERT INTO inquiries (company, person, phone, email, place, capacity, source, purpose, note, ref, utm_source, utm_medium, utm_campaign, ip, ua, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(
          d.company,
          d.person,
          d.phone,
          d.email,
          d.place,
          d.capacity,
          d.source,
          d.use,
          d.note,
          d.ref,
          d.utm_source,
          d.utm_medium,
          d.utm_campaign,
          d.ip,
          one(request.headers.get('User-Agent'), 300),
          shanghaiTime()
        )
        .run();
      results.db = true;
    } catch (e) {
      errors.push('db: ' + e.message);
    }
  }

  if (hook) {
    try { results.webhook = await postWebhook(hook, text, d, env.INQUIRY_WEBHOOK_TOKEN); } catch (e) { errors.push('webhook: ' + e.message); }
  }
  if (mailReady) {
    try { results.mail = await sendMail(env, d, text); } catch (e) { errors.push('mail: ' + e.message); }
  }

  if (results.db || results.webhook || results.mail) return json({ ok: true, channels: results });
  return json({ ok: false, error: 'delivery_failed', detail: errors.join('; ').slice(0, 200) }, 502);
}

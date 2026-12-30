const hits = new Map();
const KEYS = '0123456789abcdefghijklmnopqrstuvwxyz';
const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const RULES = `You are an expert pixel artist editing a shared canvas.
- First work out what the current art shows and where its parts are.
- For an edit ("add", "change", "make it..."), copy the current art and change only the cells needed. New parts must match its position, scale and style.
- For a new subject, ignore the current art, centre it and keep the background transparent.
- Add nothing that was not asked for. "Solid" or "plain" means one flat color. A face means the head only.
- Subjects get a dark outline and 2 or 3 shades per material.
- title: up to 6 words naming the work. done: false if you could not do the request. note: one short sentence on the result or what is missing.`;

export default async function handler(req, res) {
  const fail = (code, error) => res.status(code).json({ error });
  if (req.method !== 'POST') return fail(405, 'Use POST.');
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0];
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 5) return fail(429, 'Too many requests. Wait a minute.');
  hits.set(ip, [...recent, now]);

  const { prompt, n, pixels, history } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 300 ||
      ![16, 32].includes(n) || !Array.isArray(pixels) || pixels.length !== n * n)
    return fail(400, 'Bad request.');

  const used = [...new Set(pixels.filter(isColor))].slice(0, 36);
  const rows = Array.from({ length: n }, (_, y) => pixels.slice(y * n, y * n + n)
    .map(c => used.includes(c) ? KEYS[used.indexOf(c)] : '.').join(''));
  const past = (Array.isArray(history) ? history : []).slice(-5).map(h => String(h).slice(0, 300));
  const text = `Canvas ${n}x${n}. "." is transparent.
Palette: ${used.map((c, i) => `${KEYS[i]}=${c}`).join(' ') || 'empty canvas'}
Current art (row number, then cells):
${rows.map((r, i) => `${String(i + 1).padStart(2)} ${r}`).join('\n')}
Earlier requests: ${past.join(' | ') || 'none'}
Request now: ${prompt}
Return exactly ${n} rows of ${n} characters, without row numbers.`;

  const S = { type: 'STRING' };
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: RULES }] },
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          plan: S,
          palette: { type: 'ARRAY', items: { type: 'OBJECT', properties: { key: S, color: S }, required: ['key', 'color'] } },
          rows: { type: 'ARRAY', items: S, minItems: n, maxItems: n },
          title: S, done: { type: 'BOOLEAN' }, note: S
        },
        required: ['plan', 'palette', 'rows', 'title', 'done', 'note'],
        propertyOrdering: ['plan', 'palette', 'rows', 'title', 'done', 'note']
      }
    }
  });

  const models = [...new Set([process.env.GEMINI_MODEL || 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])];
  let status = 502;
  for (const model of models) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        body
      });
      if (!r.ok) { status = r.status; console.error(model, r.status, await r.text()); continue; }
      const data = await r.json();
      const out = JSON.parse(data.candidates[0].content.parts.map(p => p.text || '').join(''));
      if (out.rows.length !== n || out.rows.some(row => row.length !== n)) throw new Error('Wrong grid size');
      const palette = Object.fromEntries(out.palette.map(p => [p.key, p.color]));
      const result = out.rows.flatMap(row => [...row].map(k => isColor(palette[k]) ? palette[k].toLowerCase() : null));
      return res.status(200).json({ pixels: result, title: out.title, done: out.done, note: out.note });
    } catch (e) { console.error(model, e); }
  }
  return status === 429 ? fail(429, 'Gemini quota reached. Try later.') : fail(502, 'The drawing failed. Try again.');
}

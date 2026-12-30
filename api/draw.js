const hits = new Map(); // best-effort limit, resets when the function restarts
const KEYS = '0123456789abcdefghijklmnopqrstuvwxyz';

export default async function handler(req, res) {
  const fail = (code, error) => res.status(code).json({ error });
  if (req.method !== 'POST') return fail(405, 'Use POST.');
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0];
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 5) return fail(429, 'Too many requests. Wait a minute.');
  hits.set(ip, [...recent, now]);

  const { prompt, n, pixels } = req.body || {};
  const color = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 300 ||
      ![16, 32].includes(n) || !Array.isArray(pixels) || pixels.length !== n * n)
    return fail(400, 'Bad request.');

  const used = [...new Set(pixels.filter(color))].slice(0, 36);
  const palette = Object.fromEntries(used.map((c, i) => [KEYS[i], c]));
  const rows = Array.from({ length: n }, (_, y) => pixels.slice(y * n, y * n + n)
    .map(c => used.includes(c) ? KEYS[used.indexOf(c)] : '.').join(''));

  const text = `You are a pixel artist. Canvas is ${n}x${n}. Current art ("." is transparent):
palette ${JSON.stringify(palette)}
${rows.join('\n')}
Request: ${prompt}
If it edits the current art, keep the rest unchanged; otherwise draw anew. Use clear outlines and shading.
Return JSON only: {"palette":{"a":"#rrggbb"},"rows":[exactly ${n} strings of ${n} characters, each a palette key or "."]}`;

  try {
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    if (!r.ok) {
      console.error(r.status, await r.text());
      return fail(r.status === 429 ? 429 : 502, r.status === 429 ? 'Gemini quota reached. Try later.' : 'Gemini request failed.');
    }
    const data = await r.json();
    const art = JSON.parse(data.candidates[0].content.parts.map(p => p.text || '').join(''));
    const out = [];
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const c = art.palette[String(art.rows[y] || '')[x]];
      out.push(color(c) ? c.toLowerCase() : null);
    }
    res.status(200).json({ pixels: out });
  } catch (e) {
    console.error(e);
    fail(502, 'The drawing came back unreadable. Try again.');
  }
}

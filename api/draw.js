const hits = new Map();
const KEYS = '0123456789abcdefghijklmnopqrstuvwxyz';
const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const NAMED = { black: '#000000', white: '#ffffff', red: '#d63b4a', blue: '#3b82f6', green: '#4caf50', yellow: '#ffd23f' };
// Plain outline requests are done in code: exact, instant, no Gemini call.
const OUTLINE = /^\s*(?:please\s+)?(?:add|draw|give(?: me)?)\s+(?:an?\s+)?(black|white|red|blue|green|yellow)\s+outline(?:\s+(?:to|around)\s+(?:(?:my|the|this)\s+(?:drawing|art|image|sprite)|it))?\s*[.!]?\s*$/i;

function outline(pixels, n, color) {
  return pixels.map((c, i) => {
    if (c) return c;
    const x = i % n;
    const touches = (x > 0 && pixels[i - 1]) || (x < n - 1 && pixels[i + 1]) || pixels[i - n] || pixels[i + n];
    return touches ? color : null;
  });
}

const RULES = `You are an expert pixel artist. x is the column, y is the row, from 0 at the top left.
You draw with "ops", applied in order, later ones on top: rect (filled), ellipse (filled, fits the box x1,y1 to x2,y2) and line. A single cell is a rect with x1=x2 and y1=y2. Key "." erases.
mode "edit": change the current art. Only touch what was asked; everything else stays. mode "new": a new subject on a blank canvas.
New art: plan proportions first, fill most of the canvas, build big shapes, then shading (2 or 3 shades, light from top left), then small details that make it recognisable.
Set outline=true to have a dark outline added around the shapes automatically; never draw outlines yourself.
Add nothing that was not asked for. title: up to 6 words. done: false if you could not do it. note: one short sentence.`;

function draw(grid, n, op, color) {
  const [x1, x2] = [op.x1, op.x2].sort((a, b) => a - b), [y1, y2] = [op.y1, op.y2].sort((a, b) => a - b);
  const set = (x, y) => { if (x >= 0 && x < n && y >= 0 && y < n) grid[y * n + x] = color; };
  if (op.t === 'line') {
    const steps = Math.min(64, Math.max(x2 - x1, y2 - y1, 1));
    for (let i = 0; i <= steps; i++)
      set(Math.round(op.x1 + (op.x2 - op.x1) * i / steps), Math.round(op.y1 + (op.y2 - op.y1) * i / steps));
    return;
  }
  for (let y = Math.max(0, y1); y <= Math.min(n - 1, y2); y++)
    for (let x = Math.max(0, x1); x <= Math.min(n - 1, x2); x++) {
      const dx = (x - (x1 + x2) / 2) / ((x2 - x1 + 1) / 2), dy = (y - (y1 + y2) / 2) / ((y2 - y1 + 1) / 2);
      if (op.t !== 'ellipse' || dx * dx + dy * dy <= 1) set(x, y);
    }
}

export default async function handler(req, res) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0];
  const quota = () => {
    const list = (hits.get(ip) || []).filter(t => Date.now() - t < 60000);
    return { left: Math.max(0, 6 - list.length), reset: list.length ? 60000 - (Date.now() - list[0]) : 0 };
  };
  const fail = (code, error) => res.status(code).json({ error, ...quota() });
  if (req.method !== 'POST') return fail(405, 'Use POST.');
  const { prompt, n, pixels, history } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 300 ||
      ![16, 32].includes(n) || !Array.isArray(pixels) || pixels.length !== n * n)
    return fail(400, 'Bad request.');
  const current = pixels.map(c => (isColor(c) ? c : null));

  const simple = prompt.match(OUTLINE);
  if (simple && current.some(Boolean)) {
    return res.status(200).json({ pixels: outline(current, n, NAMED[simple[1].toLowerCase()]),
      title: 'Added outline', done: true, note: 'Done without using Gemini.', ...quota() });
  }

  const pro = req.body.tier === 'pro';
  const cost = pro ? 3 : 1;
  if (quota().left < cost) return fail(429, 'Not enough credits. Wait for them to renew.');
  hits.set(ip, [...(hits.get(ip) || []).filter(t => Date.now() - t < 60000), ...Array(cost).fill(Date.now())]);
  // Pro spends paid API credit, so it stays locked unless PRO_CODE is set and matches.
  if (pro && (!process.env.PRO_CODE || req.body.code !== process.env.PRO_CODE)) return fail(403, 'Wrong or missing Pro code.');

  const used = [...new Set(current.filter(Boolean))].slice(0, 36);
  const rows = Array.from({ length: n }, (_, y) => current.slice(y * n, y * n + n)
    .map(c => (used.includes(c) ? KEYS[used.indexOf(c)] : '.')).join(''));
  const past = (Array.isArray(history) ? history : []).slice(-5).map(h => String(h).slice(0, 300));
  const text = `Canvas ${n}x${n}. "." is transparent.
Palette: ${used.map((c, i) => `${KEYS[i]}=${c}`).join(' ') || 'empty canvas'}
Current art (y, then cells):
${rows.map((r, y) => `${String(y).padStart(2)} ${r}`).join('\n')}
Earlier requests: ${past.join(' | ') || 'none'}
Request: ${prompt}
Put every color you use that is not listed above in "palette", with a one-character key.`;

  const S = { type: 'STRING' }, I = { type: 'INTEGER' };
  const list = props => ({ type: 'ARRAY', items: { type: 'OBJECT', properties: props, required: Object.keys(props) } });
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: RULES }] },
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      ...(pro && { thinkingConfig: { thinkingLevel: 'low' } }),
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          mode: { type: 'STRING', enum: ['edit', 'new'] }, plan: S,
          palette: list({ key: S, color: S }),
          ops: list({ t: { type: 'STRING', enum: ['rect', 'ellipse', 'line'] }, x1: I, y1: I, x2: I, y2: I, key: S }),
          outline: { type: 'BOOLEAN' },
          title: S, done: { type: 'BOOLEAN' }, note: S
        },
        required: ['mode', 'plan', 'palette', 'ops', 'outline', 'title', 'done', 'note'],
        propertyOrdering: ['mode', 'plan', 'palette', 'ops', 'outline', 'title', 'done', 'note']
      }
    }
  });

  const models = pro ? [process.env.GEMINI_PRO_MODEL || 'gemini-4-neon'] : [...new Set([process.env.GEMINI_MODEL || 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])];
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
      const palette = Object.fromEntries(used.map((c, i) => [KEYS[i], c]));
      for (const p of out.palette) if (isColor(p.color)) palette[p.key] = p.color.toLowerCase();
      let result = out.mode === 'edit' ? [...current] : Array(n * n).fill(null);
      for (const op of out.ops) if (op.key === '.' || palette[op.key]) draw(result, n, op, palette[op.key] || null);
      if (out.outline) result = outline(result, n, '#1d2140');
      console.log('drawn with', model, out.mode);
      return res.status(200).json({ pixels: result, title: out.title, done: out.done, note: out.note, ...quota() });
    } catch (e) { console.error(model, e); }
  }
  if (pro) return fail(502, `Pro model failed (${status}). Check billing and the model name.`);
  return status === 429 ? fail(429, 'Gemini quota reached. Try later.') : fail(502, 'The drawing failed. Try again.');
}

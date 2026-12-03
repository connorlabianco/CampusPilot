// Settings › Advanced › "Use your own API key": any provider's key instead of the free Google one. OpenAI's API (and
// any service that speaks it, given its address) or Anthropic's. Text only: lecture files go as their text, so slides
// that are mostly pictures, handwriting or figures work less well. Requests go straight from this browser to the
// provider; the key stays in this browser (and the student's own sync folder).
export const PRESETS = {
  openai: { name: "OpenAI", base: "https://api.openai.com/v1" },
  anthropic: { name: "Anthropic", base: "https://api.anthropic.com/v1" },
};
/** Which kind of key this looks like: "gemini" (Google), "anthropic", or "openai" (OpenAI or any compatible service). */
export function keyKind(key) {
  const k = String(key || "").trim();
  if (/^AIza[0-9A-Za-z_-]{30,45}$/.test(k)) return "gemini";
  if (/^sk-ant-/.test(k)) return "anthropic";
  return "openai";
}
const originOf = (base) => { try { return `${new URL(base).origin}/*`; } catch { return null; } };
export const originsFor = (rec) => [originOf(rec.base || PRESETS[rec.provider]?.base)].filter(Boolean);

class OwnError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }
async function fail(res) {
  let msg = res.statusText;
  try { const j = await res.json(); msg = j.error?.message || j.message || msg; } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403) return new OwnError("key", "Your API key isn't working.");
  if (res.status === 429) return new OwnError("limit", "Your API key's limit is used up for now.");
  if (res.status >= 500) return new OwnError("busy", "The service is busy right now.");
  return new OwnError("other", `The service said: ${msg}`);
}

/** Text of Gemini-style contents ([{ role, parts: [{ text } | files] }]); files are left out (sent as text elsewhere). */
const textOf = (c) => c.parts.map((p) => p.text || "").filter(Boolean).join("\n\n");

/**
 * Streams an answer from the student's own key. rec: { key, provider, model, base }. Returns { text, model }.
 * Errors carry .kind like Gemini's (key, limit, busy, offline, other), so callers handle both the same way.
 */
export async function ownGenerate(rec, contents, { onText, signal, system = null, json = false } = {}) {
  const base = String(rec.base || PRESETS[rec.provider]?.base || "").replace(/\/$/, "");
  const msgs = contents.map((c) => ({ role: c.role === "model" ? "assistant" : "user", content: textOf(c) }));
  let res;
  try {
    if (rec.provider === "anthropic") {
      res = await fetch(`${base}/messages`, { method: "POST", signal, headers: { "x-api-key": rec.key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", "Content-Type": "application/json" },
        body: JSON.stringify({ model: rec.model, max_tokens: 16000, stream: true, ...(system ? { system } : {}), messages: msgs }) });
    } else {
      res = await fetch(`${base}/chat/completions`, { method: "POST", signal, headers: { Authorization: `Bearer ${rec.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: rec.model, stream: true, ...(json ? { response_format: { type: "json_object" } } : {}), messages: [...(system ? [{ role: "system", content: system }] : []), ...msgs] }) });
    }
  } catch (e) { if (e.name === "AbortError") throw e; throw new OwnError("offline", "Couldn't reach the service. Check your internet connection."); }
  if (!res.ok) throw await fail(res);
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "", text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      const piece = rec.provider === "anthropic" ? (j.type === "content_block_delta" ? j.delta?.text || "" : "") : j.choices?.[0]?.delta?.content || "";
      if (piece) { text += piece; onText?.(text); }
    }
  }
  if (!text.trim()) throw new OwnError("busy", "The service sent an empty answer.");
  return { text, model: rec.model };
}

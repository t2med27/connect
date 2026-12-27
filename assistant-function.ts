// T2MED Connect - AI assistant function for Supabase (Edge Function named "assistant")
// It keeps the Gemini key secret: the website sends the question here, this function adds the key and asks Gemini.
// Only people signed in with the team code can use it.

import { createClient } from "jsr:@supabase/supabase-js@2";

// Allow the website to call this function from the browser
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Helper: send a JSON answer back to the website
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  // The browser first checks that it may call the function
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "bad_request" }, 405);

  // 1. Make sure the caller is signed in with the team code
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? "";
  const sb = createClient(url, anon);
  const { data: userData } = await sb.auth.getUser(token);
  if (!userData?.user) return reply({ error: "unauthorized" }, 401);

  // 2. Read the request from the website
  let body: { system?: string; messages?: { role: string; text: string }[]; images?: { mime: string; data: string }[] };
  try { body = await req.json(); } catch { return reply({ error: "bad_request" }, 400); }
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return reply({ error: "no_key" }, 500);

  // 3. Build the conversation in the shape Gemini expects
  const messages = (body.messages || []).filter((m) => m && m.text);
  const contents = messages.map((m, i) => {
    const parts: Record<string, unknown>[] = [{ text: String(m.text).slice(0, 200000) }];
    // pictures go with the last message only
    if (i === messages.length - 1) {
      for (const img of (body.images || []).slice(0, 4)) parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
    }
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });

  // 4. Ask Gemini. If the first model is not available on the free plan, try a lighter one.
  const models = [Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash", "gemini-3.5-flash-lite"];
  let lastStatus = 500;
  for (const model of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: String(body.system || "").slice(0, 400000) }] },
        contents,
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
      }),
    });
    lastStatus = res.status;
    if (res.ok) {
      const data = await res.json();
      const text = (data?.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
      if (!text) return reply({ error: "empty" }, 502);
      return reply({ text, model });
    }
    // 429 means too many requests right now: no point trying another model
    if (res.status === 429) return reply({ error: "rate_limited" }, 429);
  }
  return reply({ error: "upstream", status: lastStatus }, 502);
});

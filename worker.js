import { DurableObject } from "cloudflare:workers";

const BAD = /(fuck\w*|bitch\w*|asshole|চুদ\S*|চোদ\S*|খানকি\S*|(?<![^\s,.!?।])(মাগি|মাগী|বাল)(?![^\s,.!?।]))/gi;
const LINK = /(https?:\/\/|www\.)\S+|\b\S+\.(com|net|org|xyz|me|bd)\b\S*/gi;
const PHONE = /[+]?[0-9০-৯](?:[\s-]?[0-9০-৯]){7,}/g;
const clean = t => t.replace(BAD, "***").replace(LINK, "[লিংক বাদ]").replace(PHONE, "[নম্বর বাদ]");

const ADMIN = `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin</title><body style="font-family:sans-serif;max-width:600px;margin:auto;padding:16px">
<h2>রিপোর্ট</h2><input id="k" type="password" placeholder="পাসওয়ার্ড"> <button id="go">দেখুন</button><div id="list"></div>
<script>
const call = (path, opt) => fetch(path, { ...opt, headers: { "x-key": encodeURIComponent(k.value) } });
go.onclick = async () => {
  const res = await call("/api/reports");
  list.textContent = res.ok ? "" : "ভুল পাসওয়ার্ড";
  if (!res.ok) return;
  const all = await res.json();
  if (!all.length) list.textContent = "কোনো রিপোর্ট নেই";
  for (const r of all) {
    const box = document.createElement("pre"), b = document.createElement("button");
    box.style.cssText = "white-space:pre-wrap;border:1px solid #ccc;padding:10px";
    box.textContent = r.at + "\\\\nআইডি: " + r.reported + "\\\\n" + r.chat + "\\\\n";
    b.textContent = "ব্যান করুন";
    b.onclick = async () => {
      if (!confirm("ব্যান করবেন?")) return;
      const done = await call("/api/ban?report=" + encodeURIComponent(r.key), { method: "POST" });
      b.textContent = done.ok ? "ব্যান হয়েছে" : "হয়নি";
    };
    box.append(b); list.append(box);
  }
};
</script>`;

export default {
  fetch(req, env) {
    return env.CHAT.get(env.CHAT.idFromName("main")).fetch(req);
  }
};

export class Chat extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/admin")
      return new Response(ADMIN, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname.startsWith("/api/")) {
      if (!this.env.ADMIN_KEY || req.headers.get("x-key") !== encodeURIComponent(this.env.ADMIN_KEY))
        return new Response("Forbidden", { status: 403 });
      if (url.pathname === "/api/reports") {
        const list = await this.ctx.storage.list({ prefix: "report:", reverse: true, limit: 100 });
        return Response.json([...list].map(([key, r]) => ({ key, ...r })));
      }
      const r = req.method === "POST" && await this.ctx.storage.get(url.searchParams.get("report") || "");
      if (!r) return new Response("Not found", { status: 404 });
      await this.ctx.storage.put(`ban:${r.reported}`, Infinity);
      if (r.ip) await this.ctx.storage.put(`ban:${r.ip}`, Date.now() + 86400000);
      for (const w of this.ctx.getWebSockets()) {
        if (w.deserializeAttachment().id === r.reported) { this.end(w); w.close(4003, "banned"); }
      }
      return new Response("OK");
    }
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Stranger Chat server OK");
    const id = (url.searchParams.get("id") || "").slice(0, 40) || crypto.randomUUID();
    const data = new TextEncoder().encode((req.headers.get("CF-Connecting-IP") || "") + (this.env.ADMIN_KEY || ""));
    const ip = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", data))));
    const [client, server] = Object.values(new WebSocketPair());
    if (await this.ctx.storage.get(`ban:${id}`) > Date.now() || await this.ctx.storage.get(`ban:${ip}`) > Date.now()) {
      server.accept();
      server.close(4003, "banned");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server, [id]); // আইডি ট্যাগ: দ্রুত খুঁজে পাওয়ার জন্য
    server.serializeAttachment({ id, ip, waiting: false, peer: null, last: null, blocked: [], t: 0 });
    this.send(server, { type: "online", n: this.ctx.getWebSockets().length });
    this.count();
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }
  patch(ws, data) { ws.serializeAttachment({ ...ws.deserializeAttachment(), ...data }); }
  find(id) { return this.ctx.getWebSockets(id).find(w => w.readyState === 1); }

  // অডিও কল: দুজনে অন্তত ৩টি করে মেসেজ পাঠালে এবং অপরজন রাজি হলে তবেই
  async call(ws, d) {
    const me = ws.deserializeAttachment(), peer = me.peer && this.find(me.peer);
    if (!peer) return;
    const other = peer.deserializeAttachment();
    if (other.peer !== me.id) return;
    const pair = me.id + "|" + other.id;
    if ((me.sig || 0) > 80) return;
    me.sig = (me.sig || 0) + 1;

    if (d.action === "end") {
      me.asked = me.live = other.asked = other.live = false;
      ws.serializeAttachment(me); peer.serializeAttachment(other);
      return this.send(peer, { type: "call", action: "end" });
    }
    if (d.action === "ask") {
      if ((me.n || 0) < 3 || (other.n || 0) < 3 || me.asked || me.live) return;
      me.asked = true; ws.serializeAttachment(me);
      return this.send(peer, { type: "call", action: "ask" });
    }
    if (d.action === "accept") {
      if (!other.asked || other.live) return;
      other.asked = false; other.live = me.live = true;
      ws.serializeAttachment(me); peer.serializeAttachment(other);
      const ice = await this.turn();
      // অপেক্ষার মধ্যে চ্যাট বা কল শেষ হয়ে থাকলে কিছু পাঠানো হবে না
      const a = ws.deserializeAttachment(), b = peer.deserializeAttachment();
      if (!a.live || !b.live || a.id + "|" + b.id !== pair || a.peer !== b.id) return;
      if (!ice) {
        a.live = b.live = false; ws.serializeAttachment(a); peer.serializeAttachment(b);
        this.send(ws, { type: "call", action: "fail" });
        return this.send(peer, { type: "call", action: "fail" });
      }
      this.send(ws, { type: "call", action: "start", ice, caller: false });
      return this.send(peer, { type: "call", action: "start", ice, caller: true });
    }
    ws.serializeAttachment(me);
    if (me.live && ["offer", "answer", "ice"].includes(d.action)) this.send(peer, { type: "call", action: d.action, data: d.data });
  }

  async turn() {
    const { TURN_KEY_ID: key, TURN_KEY_API_TOKEN: token } = this.env;
    if (!key || !token) return null;
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${key}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 3600 })
      });
      return r.ok ? (await r.json()).iceServers : null;
    } catch { return null; }
  }

  // অনলাইন সংখ্যা সবাইকে সর্বোচ্চ ৫ সেকেন্ডে একবার পাঠানো হয়
  count() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const all = this.ctx.getWebSockets().filter(w => w.readyState === 1);
      all.forEach(w => this.send(w, { type: "online", n: all.length }));
    }, 5000);
  }

  end(ws) {
    const me = ws.deserializeAttachment();
    this.patch(ws, { waiting: false, peer: null });
    const other = me.peer && this.find(me.peer);
    if (other && other.deserializeAttachment().peer === me.id) {
      this.patch(other, { peer: null });
      this.send(other, { type: "left" });
    }
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 8000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    const me = ws.deserializeAttachment();

    if (m.type === "find") {
      this.end(ws);
      const blocked = Array.isArray(m.blocked) ? m.blocked.slice(-20).map(x => String(x).slice(0, 40)) : [];
      const other = this.ctx.getWebSockets().find(w => {
        const o = w.deserializeAttachment();
        return w !== ws && o.waiting && o.id !== me.id && !blocked.includes(o.id) && !o.blocked.includes(me.id);
      });
      if (!other) return this.patch(ws, { waiting: true, blocked });
      const o = other.deserializeAttachment();
      this.patch(ws, { n: 0, sig: 0, asked: false, live: false, waiting: false, peer: o.id, last: o.id, lastIp: o.ip, blocked });
      this.patch(other, { n: 0, sig: 0, asked: false, live: false, waiting: false, peer: me.id, last: me.id, lastIp: me.ip });
      this.send(ws, { type: "matched", other: o.id });
      this.send(other, { type: "matched", other: me.id });
    } else if (m.type === "msg") {
      const text = clean(String(m.text || "").trim().slice(0, 500));
      const other = me.peer && this.find(me.peer);
      if (!text || !other || Date.now() - me.t < 800) return;
      this.patch(ws, { t: Date.now(), n: (me.n || 0) + (text.startsWith("::") ? 0 : 1) });
      this.send(ws, { type: "msg", text, mine: true });
      this.send(other, { type: "msg", text, mine: false });
    } else if (m.type === "call") {
      await this.call(ws, m);
    } else if (m.type === "typing") {
      const other = me.peer && this.find(me.peer);
      if (other) this.send(other, { type: "typing" });
    } else if (m.type === "stop") {
      this.end(ws);
    } else if (m.type === "report" && me.last) {
      await this.ctx.storage.put(`report:${Date.now()}:${crypto.randomUUID()}`, {
        reporter: me.id, reported: me.last, ip: me.lastIp,
        chat: String(m.chat || "").slice(0, 6000), at: new Date().toISOString()
      });
    }
  }

  webSocketClose(ws) { this.end(ws); this.count(); }
  webSocketError(ws) { this.webSocketClose(ws); }
}

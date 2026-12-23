import { DurableObject } from "cloudflare:workers";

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
    if (url.pathname === "/reports") {
      if (!this.env.ADMIN_KEY || url.searchParams.get("key") !== this.env.ADMIN_KEY)
        return new Response("Forbidden", { status: 403 });
      const list = await this.ctx.storage.list({ prefix: "report:", reverse: true, limit: 100 });
      return Response.json([...list.values()]);
    }
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Stranger Chat server OK");
    const id = (url.searchParams.get("id") || "").slice(0, 40) || crypto.randomUUID();
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, waiting: false, peer: null, last: null, blocked: [], t: 0 });
    this.count();
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }
  patch(ws, data) { ws.serializeAttachment({ ...ws.deserializeAttachment(), ...data }); }
  find(id) { return this.ctx.getWebSockets().find(w => w.deserializeAttachment().id === id); }

  count(leaving) {
    const all = this.ctx.getWebSockets().filter(w => w !== leaving);
    all.forEach(w => this.send(w, { type: "online", n: all.length }));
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
      this.patch(ws, { waiting: false, peer: o.id, last: o.id, blocked });
      this.patch(other, { waiting: false, peer: me.id, last: me.id });
      this.send(ws, { type: "matched", other: o.id });
      this.send(other, { type: "matched", other: me.id });
    } else if (m.type === "msg") {
      const text = String(m.text || "").trim().slice(0, 500);
      const other = me.peer && this.find(me.peer);
      if (!text || !other || Date.now() - me.t < 800) return;
      this.patch(ws, { t: Date.now() });
      this.send(ws, { type: "msg", text, mine: true });
      this.send(other, { type: "msg", text, mine: false });
    } else if (m.type === "stop") {
      this.end(ws);
    } else if (m.type === "report" && me.last) {
      await this.ctx.storage.put(`report:${Date.now()}:${crypto.randomUUID()}`, {
        reporter: me.id, reported: me.last,
        chat: String(m.chat || "").slice(0, 6000), at: new Date().toISOString()
      });
    }
  }

  webSocketClose(ws) { this.end(ws); this.count(ws); }
  webSocketError(ws) { this.webSocketClose(ws); }
}

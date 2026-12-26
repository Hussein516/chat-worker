import base, { ChatRoom as BaseRoom, KICK_MESSAGE, reply } from "./index.js";

const USERS = {
  Joy: "ReplicatedStorage.RE127504827820",
  H: "111988512514109762737899JXWFKeBC",
  General: "PY-ATZK-PCKZ-IQY8-46JJASRT",
};
const ACTIONS = {
  kick: "طرد",
  ban: "حظر",
  unban: "فك الحظر",
  mute: "كتم",
  unmute: "فك الكتم",
  delete: "حذف رسالة",
  clearprofile: "حذف صورة ونبذة",
};
const PAGE = 20;
const UNITS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const pad = (prefix, n) => prefix + String(n).padStart(10, "0");

function toMs(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "inf") return 0;
  const m = v.match(/^(\d+)\s*([smhdw])$/);
  return m && Number(m[1]) > 0 ? Number(m[1]) * UNITS[m[2]] : null;
}

export class ChatRoom extends BaseRoom {
  async loadState() {
    await super.loadState();
    this.panels = new Set();
    this.seq = (await this.ctx.storage.get("seq")) || 0;
    this.lseq = (await this.ctx.storage.get("lseq")) || 0;
  }

  changed() {
    for (const ws of this.panels) reply(ws, { type: "changed" });
  }

  async persist(msg) {
    this.seq += 1;
    await this.ctx.storage.put({ [pad("m:", this.seq)]: msg, seq: this.seq });
    this.changed();
  }

  async record(entry) {
    this.lseq += 1;
    await this.ctx.storage.put({ [pad("l:", this.lseq)]: { at: Date.now(), ...entry }, lseq: this.lseq });
    this.changed();
  }

  async saveReports() {
    await super.saveReports();
    this.changed();
  }

  async fetch(request) {
    await this.ready;
    const upgrade = request.headers.get("Upgrade") === "websocket";
    if (upgrade && new URL(request.url).pathname === "/panel-ws") {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.panelSession(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return super.fetch(request);
  }

  panelSession(ws) {
    const gone = () => this.panels.delete(ws);
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
    ws.addEventListener("message", async (event) => {
      let d;
      try {
        d = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      await this.ready;
      if (!d || !Object.hasOwn(USERS, d.user) || USERS[d.user] !== d.key) return reply(ws, { type: "denied" });
      this.panels.add(ws);
      await this.prune();
      if (d.action === "punish") {
        reply(ws, { type: "result", ...(await this.punish(d)) });
      } else if (d.action === "dismiss") {
        const report = this.reports.find((r) => r.id === d.reportId);
        this.reports = this.reports.filter((r) => r.id !== d.reportId);
        await this.saveReports();
        if (report) {
          await this.record({ action: "تجاهل بلاغ", target: report.target, by: d.user, source: "الموقع", message: report.text, link: report.link });
        }
        reply(ws, { type: "result", ok: true, msg: "تم إغلاق البلاغ" });
      } else if (d.action === "export") {
        const messages = await this.ctx.storage.list({ prefix: "m:" });
        const log = await this.ctx.storage.list({ prefix: "l:" });
        reply(ws, { type: "export", messages: [...messages.values()], log: [...log.values()] });
      } else {
        const pages = Math.max(1, Math.ceil(this.seq / PAGE));
        const page = Math.min(pages, Math.max(1, Math.floor(Number(d.page)) || pages));
        const messages = await this.ctx.storage.list({ start: pad("m:", (page - 1) * PAGE + 1), end: pad("m:", page * PAGE + 1) });
        const log = await this.ctx.storage.list({ prefix: "l:", reverse: true, limit: 200 });
        reply(ws, {
          type: "state",
          asked: d.page,
          page,
          pages,
          messages: [...messages.values()],
          reports: [...this.reports].reverse(),
          log: [...log.values()],
        });
      }
    });
  }

  async punish(d) {
    const kind = d.kind;
    const name = String(d.target || "").trim();
    const lower = name.toLowerCase();
    const why = String(d.reason || "").trim().slice(0, 200) || KICK_MESSAGE;
    const fail = (msg) => ({ ok: false, msg });
    const timed = kind === "ban" || kind === "mute";
    const ms = timed ? toMs(d.duration) : 0;

    if (!Object.hasOwn(ACTIONS, kind)) return fail("أمر غير معروف");
    if (kind === "delete" && !d.messageId) return fail("حدّد رسالة أولًا");
    if (kind !== "delete" && !name) return fail("حدّد رسالة أو اكتب اسم المستخدم");
    if (lower === this.ownerLower() && ["kick", "ban", "mute"].includes(kind)) return fail("لا يمكن معاقبة المالك");
    if (ms === null) return fail("مدة غير صحيحة، استخدم 1m أو 1h أو 1d أو 1w أو inf");

    const message = String(d.message || this.lastMessage(name)).slice(0, 300);
    const online = this.online(name);
    let msg;

    if (kind === "kick") {
      if (!online.length) return fail(name + " غير متصل حاليًا");
      this.kickList(online, why, "kick");
      msg = "تم طرد " + name;
    } else if (kind === "ban") {
      this.bannedUsers.add(lower);
      if (ms) this.until[lower] = Date.now() + ms;
      else delete this.until[lower];
      await this.saveBanned();
      this.kickList(online, why, "ban");
      msg = "تم حظر " + name + (online.length ? "" : " (غير متصل الآن)");
    } else if (kind === "unban") {
      if (!this.bannedUsers.delete(lower)) return fail(name + " غير محظور");
      delete this.until[lower];
      await this.saveBanned();
      msg = "تم فك الحظر عن " + name;
    } else if (kind === "mute") {
      this.gmuted.add(lower);
      if (ms) this.muteUntil[lower] = Date.now() + ms;
      else delete this.muteUntil[lower];
      await this.saveMuted();
      for (const [ws] of online) reply(ws, { type: "system", message: "تم كتمك، السبب: " + why });
      msg = "تم كتم " + name;
    } else if (kind === "unmute") {
      if (!this.gmuted.delete(lower)) return fail(name + " غير مكتوم");
      delete this.muteUntil[lower];
      await this.saveMuted();
      msg = "تم فك الكتم عن " + name;
    } else if (kind === "delete") {
      this.removeMessage(String(d.messageId));
      msg = "تم حذف الرسالة من الشات";
    } else {
      await this.clearProfile(name);
      msg = "تم حذف صورة ونبذة " + name;
    }

    if (d.reportId && !kind.startsWith("un")) {
      this.reports = this.reports.filter((r) => r.id !== d.reportId);
      await this.saveReports();
    }

    await this.record({
      action: ACTIONS[kind],
      target: name,
      by: d.user,
      source: "الموقع",
      reason: timed || kind === "kick" ? why : "",
      duration: timed ? d.duration : "",
      message,
      link: String(d.link || "").slice(0, 200),
    });
    return { ok: true, msg };
  }
}

export default base;

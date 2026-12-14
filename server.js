// Apex Arena online server — serves the game (index.html) and runs the online lobby.
// Players connect with a username; the host invites friends by username; a
// match room relays everyone's position updates and hits to the others.
// There is NO chat: the only things sent between players are names,
// invites, positions/health and hits.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, "index.html");

const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/" || url === "/index.html") {
    fs.readFile(INDEX, (err, data) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        return res.end("index.html is missing next to server.js");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(data);
    });
  } else if (url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
let nextId = 1;
const clients = new Map(); // id -> client
const rooms = new Map(); // hostId -> { host, members: Set<id> }

function send(c, m) {
  if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(m));
}
function cleanName(n) {
  n = String(n || "").replace(/[^\w .\-]/g, "").trim().slice(0, 16);
  return n || "Player";
}
function uniqueName(n, selfId) {
  const base = n;
  let k = 2;
  const taken = (x) => [...clients.values()].some((c) => c.id !== selfId && c.name && c.name.toLowerCase() === x.toLowerCase());
  while (taken(n)) n = base.slice(0, 13) + k++;
  return n;
}
function findByName(n) {
  n = String(n || "").toLowerCase();
  return [...clients.values()].find((c) => c.name && c.name.toLowerCase() === n);
}
function broadcastOnline() {
  const names = [...clients.values()].filter((c) => c.name).map((c) => c.name);
  for (const c of clients.values()) send(c, { t: "online", names });
}
function members(r) {
  return [...r.members].map((id) => clients.get(id)).filter(Boolean);
}
function sendLobby(r) {
  const list = members(r).map((c) => ({ id: c.id, name: c.name }));
  for (const c of members(r)) send(c, { t: "lobby", host: r.host, members: list });
}
function leaveRoom(c) {
  if (!c.room) return;
  const r = rooms.get(c.room);
  c.room = null;
  if (!r) return;
  r.members.delete(c.id);
  if (r.host === c.id) {
    for (const m of members(r)) {
      m.room = null;
      send(m, { t: "hostLeft" });
    }
    rooms.delete(c.id);
  } else {
    if (c.name) {
      if (!r.ghosts) r.ghosts = new Map();
      r.ghosts.set(c.name.toLowerCase(), Date.now()); // they can rejoin for 2 minutes
    }
    for (const m of members(r)) send(m, { t: "left", id: c.id, name: c.name });
    sendLobby(r);
  }
}

wss.on("connection", (ws) => {
  const c = { ws, id: nextId++, name: null, room: null, winStart: Date.now(), winCount: 0, alive: true };
  clients.set(c.id, c);
  ws.on("pong", () => (c.alive = true));
  ws.on("message", (raw) => {
    const now = Date.now();
    if (now - c.winStart > 1000) {
      c.winStart = now;
      c.winCount = 0;
    }
    if (++c.winCount > 150) return; // flood guard
    let m;
    try {
      m = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!m || typeof m.t !== "string") return;
    switch (m.t) {
      case "hello": {
        c.name = uniqueName(cleanName(m.name), c.id);
        send(c, { t: "welcome", id: c.id, name: c.name });
        broadcastOnline();
        if (c.room) sendLobby(rooms.get(c.room));
        else {
          // REJOIN: someone who dropped out of a match in the last 2 minutes goes straight back in
          const key = c.name.toLowerCase();
          for (const r of rooms.values()) {
            const when = r.ghosts && r.ghosts.get(key);
            if (when && Date.now() - when < 120000) {
              r.ghosts.delete(key);
              r.members.add(c.id);
              c.room = r.host;
              const host = clients.get(r.host);
              send(c, { t: "joined", host: r.host, hostName: host ? host.name : "" });
              send(host, { t: "rejoined", id: c.id, name: c.name });
              sendLobby(r);
              break;
            }
          }
        }
        break;
      }
      case "ping":
        send(c, { t: "pong", c: m.c });
        break;
      case "startTo": {
        const r = rooms.get(c.id);
        const to = clients.get(m.to);
        if (r && to && r.members.has(to.id)) send(to, { t: "start", cfg: m.cfg });
        break;
      }
      case "invite": {
        if (!c.name) break;
        const to = findByName(m.to);
        if (!to || to === c) {
          send(c, { t: "inviteFail", to: String(m.to || "").slice(0, 16), slot: m.slot, why: to ? "self" : "offline" });
          break;
        }
        if (c.room && rooms.get(c.room) && rooms.get(c.room).host !== c.id) {
          send(c, { t: "inviteFail", to: to.name, slot: m.slot, why: "notHost" });
          break;
        }
        if (!c.room) {
          rooms.set(c.id, { host: c.id, members: new Set([c.id]) });
          c.room = c.id;
        }
        send(to, { t: "invited", from: c.id, fromName: c.name, mode: String(m.mode || "").slice(0, 8), slot: String(m.slot || "").slice(0, 20) });
        send(c, { t: "inviteSent", to: to.name, slot: m.slot });
        break;
      }
      case "inviteReply": {
        const host = clients.get(m.host);
        if (!host) {
          send(c, { t: "inviteGone" });
          break;
        }
        if (!m.accept) {
          send(host, { t: "declined", name: c.name, slot: m.slot });
          break;
        }
        const r = rooms.get(host.id);
        if (!r) {
          send(c, { t: "inviteGone" });
          break;
        }
        leaveRoom(c);
        r.members.add(c.id);
        c.room = host.id;
        send(c, { t: "joined", host: host.id, hostName: host.name });
        send(host, { t: "accepted", id: c.id, name: c.name, slot: m.slot });
        sendLobby(r);
        break;
      }
      case "leave":
        leaveRoom(c);
        break;
      case "start": {
        const r = rooms.get(c.id);
        if (!r) break;
        for (const x of members(r)) if (x !== c) send(x, { t: "start", cfg: m.cfg });
        break;
      }
      case "state":
      case "hit": {
        if (!c.room) break;
        const r = rooms.get(c.room);
        if (!r) break;
        m.from = c.id;
        const s = JSON.stringify(m);
        for (const x of members(r))
          if (x !== c && (m.to == null || m.to === x.id) && x.ws.readyState === 1) x.ws.send(s);
        break;
      }
    }
  });
  ws.on("close", () => {
    leaveRoom(c);
    clients.delete(c.id);
    broadcastOnline();
  });
});

// keep connections alive and drop dead ones
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    try {
      c.ws.ping();
    } catch (e) {}
  }
}, 25000);

server.listen(PORT, () => console.log("Apex Arena server running on port " + PORT));

const VERSION = "1.0.0";
const MAX_MESSAGE_LENGTH = 2000;
const HISTORY_LIMIT = 100;

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders
    }
  });

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
}

function decodeJwtPart(value) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

async function verifyJwt(token, secret) {
  if (!secret || typeof token !== "string" || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const header = decodeJwtPart(parts[0]);
    const claims = decodeJwtPart(parts[1]);
    if (header.alg !== "HS256" || !claims.sub || typeof claims.sub !== "string") return null;

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp <= now) return null;
    if (typeof claims.nbf === "number" && claims.nbf > now) return null;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1])
    );
    return valid ? claims : null;
  } catch {
    return null;
  }
}

function tokenFromRequest(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

function hasRoomAccess(claims, room) {
  return Array.isArray(claims.rooms) && claims.rooms.includes(room);
}

function roomFromPath(pathname, prefix, suffix = "") {
  if (!pathname.startsWith(prefix) || (suffix && !pathname.endsWith(suffix))) return null;
  const value = pathname.slice(prefix.length, suffix ? -suffix.length : undefined);
  return /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/estado")) {
      return json({
        servicio: "APLI-COMUNICACIONES",
        estado: "activo",
        version: VERSION,
        modulos: ["estado", "chat-privado-websocket", "historial-persistente"],
        autenticacion: "JWT HS256",
        nota: "El servicio requiere un JWT firmado por APLI-DB para acceder a las salas."
      });
    }

    const isSocket = url.pathname.startsWith("/chat/");
    const historyRoom = request.method === "GET"
      ? roomFromPath(url.pathname, "/api/chat/", "/historial")
      : null;
    const room = isSocket
      ? roomFromPath(url.pathname, "/chat/")
      : historyRoom;

    if (!room || (!isSocket && !historyRoom)) {
      return json({ error: "Ruta no encontrada." }, 404);
    }

    if (isSocket && request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Esta ruta requiere una conexion WebSocket." }, 426);
    }

    if (!env.APLI_JWT_SECRET) {
      return json({ error: "Autenticacion no configurada. Define el secreto APLI_JWT_SECRET en Cloudflare." }, 503);
    }

    let token = tokenFromRequest(request);
    let selectedProtocol = null;

    if (isSocket) {
      const protocols = (request.headers.get("Sec-WebSocket-Protocol") || "")
        .split(",").map(value => value.trim()).filter(Boolean);
      selectedProtocol = protocols.includes("apli-chat") ? "apli-chat" : null;
      const authProtocol = protocols.find(value => value.startsWith("apli-auth."));
      if (!token && authProtocol) token = authProtocol.slice("apli-auth.".length);
      if (!selectedProtocol) return json({ error: "Subprotocolo apli-chat requerido." }, 400);
    }

    const claims = await verifyJwt(token, env.APLI_JWT_SECRET);
    if (!claims) return json({ error: "Token ausente, vencido o invalido." }, 401);
    if (!hasRoomAccess(claims, room)) return json({ error: "No tienes permiso para entrar en esta sala." }, 403);

    const identityHeaders = new Headers(request.headers);
    identityHeaders.set("X-APLI-USER", claims.sub);
    identityHeaders.set("X-APLI-NAME", typeof claims.name === "string" ? claims.name.slice(0, 80) : "Usuario");

    const internalUrl = new URL(request.url);
    internalUrl.pathname = isSocket ? "/internal/socket" : "/internal/history";
    const internalRequest = new Request(internalUrl, {
      method: request.method,
      headers: identityHeaders,
      body: request.method === "GET" ? undefined : request.body
    });

    const id = env.CHAT_ROOMS.idFromName(room);
    const response = await env.CHAT_ROOMS.get(id).fetch(internalRequest);

    if (isSocket && response.status === 101) {
      const headers = new Headers(response.headers);
      headers.set("Sec-WebSocket-Protocol", selectedProtocol);
      return new Response(response.body, {
        status: 101,
        webSocket: response.webSocket,
        headers
      });
    }
    return response;
  }
};

export class ChatRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const userId = request.headers.get("X-APLI-USER");
    const userName = request.headers.get("X-APLI-NAME") || "Usuario";
    if (!userId) return json({ error: "Identidad interna ausente." }, 401);

    if (url.pathname === "/internal/history" && request.method === "GET") {
      const messages = await this.ctx.storage.get("messages") || [];
      return json({ sala: this.ctx.id.toString(), mensajes: messages.slice(-50) });
    }

    if (url.pathname !== "/internal/socket" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "Ruta interna no encontrada." }, 404);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({ userId, userName });
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({
      tipo: "conectado",
      servicio: "APLI-COMUNICACIONES",
      usuario: userId
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH + 500) {
      socket.send(JSON.stringify({ tipo: "error", mensaje: "Mensaje demasiado grande o no valido." }));
      return;
    }

    let data;
    try {
      data = JSON.parse(message);
    } catch {
      socket.send(JSON.stringify({ tipo: "error", mensaje: "El mensaje debe ser JSON valido." }));
      return;
    }

    if (!data || typeof data.contenido !== "string" || !data.contenido.trim() ||
        data.contenido.length > MAX_MESSAGE_LENGTH) {
      socket.send(JSON.stringify({ tipo: "error", mensaje: "El texto debe tener entre 1 y 2000 caracteres." }));
      return;
    }

    const identity = socket.deserializeAttachment() || {};
    const outgoing = {
      tipo: "mensaje",
      id: crypto.randomUUID(),
      usuario: identity.userId || "desconocido",
      nombre: identity.userName || "Usuario",
      contenido: data.contenido.trim(),
      fecha: new Date().toISOString()
    };

    const messages = await this.ctx.storage.get("messages") || [];
    messages.push(outgoing);
    await this.ctx.storage.put("messages", messages.slice(-HISTORY_LIMIT));

    const payload = JSON.stringify(outgoing);
    for (const connection of this.ctx.getWebSockets()) {
      try {
        connection.send(payload);
      } catch {
        // La conexion pudo haberse cerrado.
      }
    }
  }

  webSocketClose(socket, code) {
    try {
      socket.close(code || 1000, "Conexion cerrada");
    } catch {
      // La conexion ya estaba cerrada.
    }
  }

  webSocketError(socket) {
    try {
      socket.close(1011, "Error de conexion");
    } catch {
      // La conexion ya estaba cerrada.
    }
  }
}

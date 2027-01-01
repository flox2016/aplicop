const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/api/estado") {
      return json({
        servicio: "APLI-COMUNICACIONES",
        estado: "activo",
        version: "0.1.0",
        modulos: ["estado", "chat-websocket"],
        aviso: "Prototipo inicial. Requiere autenticacion antes de usar con datos reales."
      });
    }

    if (url.pathname.startsWith("/chat/")) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "Esta ruta requiere una conexion WebSocket." }, 426);
      }

      const room = url.pathname.slice("/chat/".length);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(room)) {
        return json({ error: "Identificador de sala no valido." }, 400);
      }

      const id = env.CHAT_ROOMS.idFromName(room);
      return env.CHAT_ROOMS.get(id).fetch(request);
    }

    return json({ error: "Ruta no encontrada." }, 404);
  }
};

export class ChatRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({
      tipo: "conectado",
      servicio: "APLI-COMUNICACIONES",
      sala: new URL(request.url).pathname.split("/").pop()
    }));

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, message) {
    if (typeof message !== "string" || message.length > 4000) {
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

    if (!data || typeof data.contenido !== "string" || data.contenido.length > 2000) {
      socket.send(JSON.stringify({ tipo: "error", mensaje: "Falta un contenido de texto valido." }));
      return;
    }

    const outgoing = JSON.stringify({
      tipo: "mensaje",
      contenido: data.contenido,
      fecha: new Date().toISOString()
    });

    for (const connection of this.ctx.getWebSockets()) {
      try {
        connection.send(outgoing);
      } catch {
        // La conexion pudo haberse cerrado.
      }
    }
  }

  webSocketClose(socket, code, reason, wasClean) {
    try {
      socket.close(code, "Conexion cerrada");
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

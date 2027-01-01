# APLI-COMUNICACIONES

Servicio de comunicaciones de APLI COP para Cloudflare Workers + Durable Objects.

## Estado de esta version

- Endpoint publico de estado: `GET /api/estado`.
- Salas de chat por WebSocket.
- Verificacion de JWT HS256 antes de permitir entrar a una sala.
- Autorizacion por sala mediante el claim `rooms`.
- Historial persistente: conserva los ultimos 100 mensajes por sala; la API devuelve los ultimos 50.
- Los Durable Objects mantienen las salas aunque la PC del usuario este apagada.

**Importante:** este servicio no crea cuentas ni emite tokens. APLI-DB debe emitir JWT firmados con el mismo secreto configurado en Cloudflare. Mientras APLI-DB no tenga una API publica y un emisor de tokens compatible, el chat no se puede conectar a las cuentas reales. El servicio rechaza conexiones si falta el secreto o el token.

## Requisitos del JWT

El token debe estar firmado con HS256 y contener:

- `sub`: identificador estable del usuario.
- `exp`: vencimiento Unix en segundos.
- `rooms`: lista de identificadores de salas a las que ese usuario puede acceder.
- `name`: nombre visible (opcional).

Ejemplo de claims (solo ilustrativo; no es un token valido):

```json
{
  "sub": "usuario-123",
  "name": "Usuario",
  "rooms": ["privada-123-456", "grupo-789"],
  "exp": 1893456000
}
```

APLI-DB debe decidir qué usuarios pertenecen a cada sala y firmar el token en el servidor. Nunca guardar el secreto de firma en el navegador ni en archivos del repositorio.

## Despliegue en Cloudflare

Desde la carpeta `comunicaciones`:

```bash
npm install
npx wrangler secret put APLI_JWT_SECRET
npm run deploy
```

Cuando Wrangler lo solicite, pegar el secreto privado compartido de forma segura entre APLI-DB y este Worker. No publicarlo en GitHub, mensajes, ni código del frontend.

El archivo `wrangler.jsonc` ya declara el Durable Object `CHAT_ROOMS` y su migración SQLite.

## API

### Estado

`GET /api/estado`

No requiere autenticacion. Devuelve version y estado del servicio.

### Historial de una sala

`GET /api/chat/{sala}/historial`

Requiere `Authorization: Bearer {JWT}`. El usuario debe tener el identificador de sala dentro de `rooms`.

### Chat en tiempo real

`wss://TU-WORKER/chat/{sala}`

La API WebSocket del navegador no permite establecer el header Authorization. Conectar usando los subprotocolos:

```js
const socket = new WebSocket(url, [
  "apli-chat",
  "apli-auth." + jwt
]);
```

Enviar:

```json
{ "contenido": "Hola" }
```

Los eventos recibidos tienen `tipo: "conectado"`, `tipo: "mensaje"` o `tipo: "error"`.

## Limites y funciones pendientes

Esta entrega implementa chat autenticado e historial. Todavia no implementa llamadas de voz/video, señalizacion WebRTC, TURN, compartir pantalla, efectos de camara, ubicacion en vivo, notificaciones ni sincronizacion de contactos. Esas funciones requieren cambios adicionales en el frontend y, para identidad/contactos, integración real con APLI-DB. No se deben presentar como disponibles hasta probarlas de punta a punta.

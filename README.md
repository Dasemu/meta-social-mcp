# SocialMCP

Servidor MCP **HTTP** para publicar y gestionar contenido propio en Facebook Pages e Instagram
(cuentas profesionales) usando la Graph API oficial de Meta.

Publica y responde en **tus propias páginas/cuentas** (una o varias). Los únicos mensajes privados que
envía son las *respuestas privadas* que Meta permite a quien comenta en una publicación propia (un
mensaje por comentario, en los 7 días siguientes); no inicia conversaciones con terceros.

## 1. Requisitos previos en Meta

- Una **Página de Facebook** de la que seas admin.
- Una **cuenta de Instagram profesional** (Business o Creator) **vinculada a esa página**.
- Una app en [developers.facebook.com/apps](https://developers.facebook.com/apps), tipo "Business", con los productos:
  - **Facebook Login for Business**
  - **Instagram Graph API**

## 2. Obtener el token de acceso

1. En el panel de tu app, ve a **Graph API Explorer**.
2. Selecciona tu app y en "Permisos" añade los que necesites (ver tabla de la sección 6).
3. Genera el token de acceso (será uno "corto", de ~1 hora).
4. Copia ese token, tu **App ID** y **App Secret** (Configuración > Básica de la app) a tu `.env`:

```bash
cp .env.example .env
# rellena META_ACCESS_TOKEN (el corto), META_APP_ID, META_APP_SECRET
```

5. Instala dependencias y convierte el token en uno de larga duración (60 días):

```bash
npm install
npm run extend-token
```

6. Copia el token resultante a `META_ACCESS_TOKEN` en tu `.env` (sobrescribe el corto).

## 3. Obtener Page ID, Instagram Business ID y token de pagina

```bash
npm run get-ids
```

Copia `META_PAGE_ID` y `META_IG_BUSINESS_ID` de tu pagina al `.env`. Este comando tambien imprime el
**Page Access Token** de cada pagina — sustituye `META_ACCESS_TOKEN` por ese valor (no el token de
usuario) para que `publish_post` y el resto de herramientas operen correctamente sobre la pagina.
Como sale de un token de usuario ya de larga duracion, el Page Access Token resultante no caduca
(mientras no cambies la contrasena de la cuenta ni revoques el token), asi que no hace falta
renovarlo aparte con `extend-token`.

Si en su lugar configuras un token de usuario o de usuario del sistema con la pagina asignada, el
servidor obtiene solo el Page Access Token de esa pagina (`GET {pageId}?fields=access_token`), lo
guarda en memoria una hora y lo usa en todas las llamadas de la cuenta. Asi se evitan los errores
`190/2069032` ("nueva experiencia de las paginas") y `#200 publish_actions` al publicar en Facebook.

## 4. Arrancar el servidor

```bash
npm start
```

Por defecto escucha en `http://127.0.0.1:3300/mcp` (configurable con `PORT`/`HOST` en `.env`).
El servidor es **stateless** (sin sesión persistente): cada petición JSON-RPC se atiende de forma
independiente, tal como recomienda el SDK para streamable HTTP sin estado.

Si defines `MCP_AUTH_TOKEN` en `.env`, todas las peticiones deberán incluir la cabecera
`Authorization: Bearer <ese valor>`.

### Desplegar con remote-mcp-manager

Se puede instalar con [remote-mcp-manager](https://github.com/Dasemu/remote-mcp-manager) desde la URL de este
repositorio: lo construye con Node (`npm start`), inyecta `HOST`/`PORT` y sirve el MCP en
`https://<tu-dominio>/mcp/<slug>` con token bearer. Rellena en la instalación `META_ACCESS_TOKEN` (o
`META_ACCOUNTS` y sus tokens), `META_APP_ID`, `META_APP_SECRET`, `META_PAGE_ID` y `META_IG_BUSINESS_ID`. El
manager, además del MCP, puede publicar los archivos: pon en la instalación
`MEDIA_BASE_URL=https://<tu-dominio>/files/<slug>`, `MEDIA_SIGNING_SECRET` (>= 32 caracteres),
`MCP_PUBLIC_FILE_PATHS=media` y `MCP_PUBLIC_UPLOAD_PATHS=upload`.

## 5. Conectar el MCP a un cliente

Como es un servidor HTTP, se añade por URL en vez de por comando. Ejemplo (Claude Code):

```bash
claude mcp add --transport http socialmcp http://127.0.0.1:3300/mcp
```

## 4b. Varias cuentas (opcional)

Por defecto el servidor usa una sola cuenta (`META_ACCESS_TOKEN`, `META_PAGE_ID`,
`META_IG_BUSINESS_ID`). Para gestionar varias, define `META_ACCOUNTS` como un array JSON y pasa
`account: "<alias>"` en cualquier herramienta (sin él se usa `META_DEFAULT_ACCOUNT` o la primera):

```bash
META_ACCOUNTS='[
  {"alias":"marca","tokenEnv":"META_TOKEN_MARCA","pageId":"123","igId":"178..."},
  {"alias":"creador","tokenEnv":"META_TOKEN_CREADOR","igId":"178...","api":"instagram"}
]'
META_TOKEN_MARCA=...      # token de usuario del sistema o de Pagina
META_TOKEN_CREADOR=...    # token de "Instagram API with Instagram Login"
```

- `api: "facebook"` (por defecto) usa `graph.facebook.com` con un token de Página o de **usuario del
  sistema** del Business Manager (recomendado: no caduca ni se invalida al cambiar la contraseña).
- `api: "instagram"` usa `graph.instagram.com` con un token de Instagram Login, para cuentas
  profesionales sin Página de Facebook vinculada (solo Instagram).
- `list_accounts` con `verify: true` comprueba cada token y dice exactamente qué falla.

## Errores

Los errores de la Graph API se devuelven con un tipo y si tiene sentido reintentar:
`TOKEN_INVALIDATED` (190/460, cambio de contraseña), `TOKEN_EXPIRED` (190/463), `TOKEN_INVALID`,
`PERMISSION_DENIED`, `RATE_LIMIT`, `MEDIA_NOT_READY`, `TRANSIENT` e `INVALID_PARAMETER`, junto con
la acción recomendada.

## 6. Herramientas disponibles

| Herramienta | Qué hace | Endpoint(s) Graph API | Permisos necesarios |
|---|---|---|---|
| `publish_post` | Publica ya en Facebook y/o Instagram: texto, imagen, video, enlace, o un **carrusel** (2-10 elementos) via `media`. Instagram exige `imageUrl`/`videoUrl`/`media`. | `POST /{page-id}/feed`, `/photos`, `/videos` · `POST /{ig-id}/media` + `/media_publish` | `pages_manage_posts`, `pages_show_list`, `instagram_basic`, `instagram_content_publish` |
| `list_accounts` | Lista las cuentas configuradas y, con `verify`, comprueba sus tokens. | `GET /{page-id}`, `GET /{ig-id}` | — |
| `publish_container` | Publica un contenedor de Instagram ya creado (tras un `MEDIA_NOT_READY`). | `POST /{ig-id}/media_publish` | `instagram_content_publish` |
| `upload_media` | Deja un archivo en una URL pública de este servidor a partir de `sourceUrl` (descarga) o de `dataBase64`, para usarla en `publish_post`. | — (no llama a Graph API) | — |
| `upload_media_file` | Recibe una imagen o video que el usuario adjuntó en Claude (subida de archivos MCP, extensión experimental `io.modelcontextprotocol/files`) y devuelve su URL pública para `publish_post`. Necesita `MEDIA_SIGNING_SECRET`. | — (no llama a Graph API) | — |
| `create_upload_url` | Devuelve una URL firmada para subir un archivo local con `PUT` (p. ej. `curl --data-binary`) sin pasar base64 por el contexto. | — | — |
| `send_private_reply` | Envía un mensaje privado a quien dejó un comentario (1 por comentario, en 7 días). | `POST /{ig-id}/messages` · `POST /{page-id}/messages` con `recipient={comment_id}` | IG: `instagram_manage_comments`, `instagram_manage_messages` (o `instagram_business_manage_comments` con Instagram Login) · FB: `pages_messaging` |
| `process_keyword_comments` | "Comenta PALABRA": DM automático (y respuesta pública opcional) a cada comentario con la palabra clave, sin repetir. | comentarios + `POST /{id}/messages` | igual que `send_private_reply` |
| `publish_story` | Publica una historia de Instagram (imagen o vídeo). | `POST /{ig-id}/media` (`media_type=STORIES`) + `media_publish` | `instagram_content_publish` |
| `list_scheduled_posts` | Posts programados pendientes de la Página. | `GET /{page-id}/scheduled_posts` | `pages_read_engagement` |
| `delete_post` | Borra un post de FB (o cancela uno programado) o un comentario. | `DELETE /{id}` | `pages_manage_posts` / `instagram_manage_comments` |
| `hide_comment` | Oculta o muestra un comentario. | `POST /{comment-id}` (`hide` / `is_hidden`) | `instagram_manage_comments` / `pages_manage_engagement` |
| `list_conversations` / `get_conversation` | Bandeja de DMs de Instagram o Messenger. | `GET /{page-id}/conversations?platform=…` | `instagram_manage_messages` / `pages_messaging` |
| `send_message` | Envía un DM a quien ya escribió (ventana de 24 h). | `POST /{page-id}/messages` con `recipient={id}` | igual que arriba |
| `list_posts` | Lee el histórico de publicaciones propias (FB o IG). | `GET /{page-id}/posts` · `GET /{ig-id}/media` | `pages_read_engagement`, `pages_show_list`, `instagram_basic` |
| `list_comments` | Lista comentarios de un post/media propio, o respuestas de un comentario. | `GET /{object-id}/comments` | `pages_read_engagement`, `pages_manage_engagement` (FB) · `instagram_basic`, `instagram_manage_comments` (IG) |
| `get_comment` | Lee el detalle de un comentario por ID. | `GET /{comment-id}` | igual que `list_comments` |
| `reply_comment` | Responde a un comentario propio. | `POST /{comment-id}/comments` (FB) · `POST /{comment-id}/replies` (IG) | `pages_manage_engagement` (FB) · `instagram_basic`, `instagram_manage_comments` (IG) |
| `get_post_insights` | Metricas de un post/media propio (impresiones, alcance, interacciones...). | `GET /{post-id}/insights` (FB) · `GET /{ig-media-id}/insights` (IG) | `read_insights` (FB) · `instagram_basic`, `instagram_manage_insights` (IG) |
| `get_account_insights` | Metricas agregadas de la propia Page/cuenta IG (alcance, seguidores...). | `GET /{page-id}/insights` (FB) · `GET /{ig-id}/insights` (IG) | `read_insights` (FB) · `instagram_basic`, `instagram_manage_insights` (IG) |

Todos los permisos anteriores requieren, además, `business_management` si la app opera sobre
activos gestionados desde Business Manager, y que la app haya pasado **App Review** de Meta para
usarlos fuera del modo de desarrollo/testers.

### "Comenta PALABRA" (`process_keyword_comments`)

Pensada para ejecutarse cada pocos minutos desde una tarea programada. Guarda los comentarios ya
atendidos en `STATE_DIR/handled-comments.json` (por defecto `./state`), así que nunca manda dos DMs
por el mismo comentario. Coincide por palabra completa sin distinguir mayúsculas ni tildes, ignora los
comentarios de la propia cuenta y los de más de 7 días, y para en seco si el token falla o falta un
permiso (`stoppedEarly`). Un comentario que da error se reintenta hasta 3 veces.

`publish_post` acepta `scheduledTime` para programar posts de **Facebook** (entre 10 min y 30 días);
Instagram no permite programar por API.

### Carrusel (varias imágenes/videos en un post)

Pasa `media: [{ url, type }, ...]` (2 a 10 elementos, `type` es `"image"` o `"video"`) en vez de
`imageUrl`/`videoUrl`. En Facebook cada elemento se sube sin publicar y se referencia desde el post
via `attached_media`; en Instagram se crean *child containers* (`is_carousel_item=true`) agrupados
en un container padre `media_type=CAROUSEL`.

### Opciones de Instagram en `publish_post`

`instagram: { collaborators, coverUrl, thumbOffsetMs, shareToFeed, altText, aiGenerated }`:
`collaborators` invita hasta 3 cuentas como coautoras (el post sale también en su perfil al
aceptar), `coverUrl`/`thumbOffsetMs`/`shareToFeed` son solo para reels y `altText` para imágenes
(en carruseles, `media[].altText`). `aiGenerated: true` pone la etiqueta de IA de Instagram
(`is_ai_generated`) en reels, imágenes y carruseles; en estos va solo en el contenedor padre. No se
aplica a Facebook ni a `publish_story`.

### Subir contenido local (`upload_media` / `create_upload_url`)

Meta exige que `imageUrl`/`videoUrl` sean URLs públicas — no vale una ruta local. `upload_media`
recibe el archivo codificado en base64, lo guarda en `MEDIA_DIR` y lo sirve en
`MEDIA_BASE_URL/media/<archivo>` (el mismo dominio público donde ya corre este MCP, sin necesidad
de un túnel aparte). Con `MEDIA_SIGNING_SECRET` esa URL va firmada y caduca a los `MEDIA_RETENTION_DAYS` días; sin
firma se responde 403. Mejor que base64: `upload_media` con `sourceUrl` descarga el archivo de una URL,
y `create_upload_url` da una URL firmada (requiere `MEDIA_SIGNING_SECRET`) a la que subir el archivo
con `curl -X PUT -H 'Content-Type: image/png' --data-binary @archivo '<uploadUrl>'`. El resultado se pasa directamente como `imageUrl`/`videoUrl`/`media[].url` a
`publish_post`. Los archivos se borran automáticamente pasados `MEDIA_RETENTION_DAYS` días (por
defecto 7), y el tamaño máximo por archivo es `MAX_UPLOAD_MB` MB (por defecto 50).

#### Archivos adjuntos de Claude (`upload_media_file`)

`upload_media_file` usa la extensión experimental de transferencia de archivos de MCP: la primera llamada solo lleva los metadatos del archivo y el servidor responde con una URL de subida (la misma ranura firmada de `create_upload_url`, `credentials: "omit"`); Claude hace el `PUT` y repite la llamada con `requestState`, y el servidor comprueba tamaño y SHA-256 y devuelve la URL pública. Requisitos: `MEDIA_BASE_URL` apunta a un host público que pasa `/upload/` y `/media/` a este servidor (con remote-mcp-manager, `https://<tu-dominio>/files/<slug>` y las variables `MCP_PUBLIC_*_PATHS`) y Anthropic ha aprobado ese host para el conector. El servidor corre sobre el SDK 2.x de MCP (`@modelcontextprotocol/server`, zod 4) y sigue atendiendo a clientes de 2025 sin estado.

### Insights (`get_post_insights` / `get_account_insights`)

Meta renombra y deprecia metricas de insights entre versiones de la Graph API con cierta
frecuencia. Ambas herramientas usan un conjunto de metricas por defecto razonable, pero si Meta
responde con un error de metrica invalida hay que pasar `metrics` explicitamente con los nombres
vigentes para tu `META_GRAPH_VERSION` (ver la referencia de [Page Insights](https://developers.facebook.com/docs/graph-api/reference/page/insights)
e [Instagram Insights](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/insights)
en la documentacion de Meta). Si el error es de permisos (`#10`/`#200`), falta el scope
`read_insights` / `instagram_manage_insights` en el token — hay que volver a autorizar la app con
ese permiso añadido.

Dos comportamientos confirmados en la practica (Graph API v26.0) que conviene tener en cuenta:

- **`get_account_insights` manda `period=day` si se omite** (Instagram lo exige). Las metricas de
  Instagram que requieren `metric_type=total_value` (`profile_views`, `views`...) no estan soportadas.
- **`get_post_insights` en Facebook siempre manda `period` explicito (por defecto `lifetime`)**.
  Si se omite `period`, Meta puede aplicar internamente una ventana de fechas reciente y estrecha
  y devolver `data: []` para cualquier post fuera de ella, sin error — parece que no hay datos
  cuando en realidad falta el parametro. Nunca se manda `since`/`until` en insights de post: no
  tiene sentido combinarlos con `period=lifetime` (que ya es "desde que se publico").
- **La familia `post_impressions*` y `post_engaged_users` esta retirada** (error `#100`) en v26.0.
  El default actual usa `post_clicks`, `post_reactions_by_type_total`, `post_reactions_like_total`
  y `post_activity_by_action_type` (validas para cualquier tipo de post). Para posts de video/reel
  tambien estan disponibles `post_video_views`, `post_video_view_time`,
  `post_video_avg_time_watched` y `blue_reels_play_count` (fallan con `#100` en posts sin video,
  por eso no van en el default) — pasalas explicitamente en `metrics` cuando el post sea de video.

## 7. Limitaciones importantes

- **Instagram no admite publicaciones de solo texto**: siempre necesita `imageUrl`, `videoUrl` o
  `media`, accesibles por una **URL pública** (no vale una ruta local ni una URL que requiera login;
  usa `upload_media` para convertir un archivo local en una URL pública).
- Los videos/reels de Instagram (y los elementos de video en un carrusel) necesitan tiempo de
  procesamiento: `publish_post` espera automáticamente a que el contenedor esté listo
  (`IG_VIDEO_TIMEOUT_SECONDS`, 300 s por defecto; imágenes `IG_IMAGE_TIMEOUT_SECONDS`, 60 s). Si se
  agota, devuelve `MEDIA_NOT_READY` con el `containerId` para terminar con `publish_container`.
- Instagram no tiene programación nativa de publicaciones ni este servidor la implementa;
  `publish_post` publica siempre de inmediato.

## 8. Notas de cumplimiento

Este servidor solo publica y responde en las páginas/cuentas que tú administras. No automatiza
mensajes directos, comentarios en cuentas ajenas, solicitudes de amistad/seguimiento, ni scraping —
ese tipo de automatización viola las políticas de Meta y queda fuera del alcance de esta herramienta.

import { z } from "zod";
import {
  publishFacebookPost,
  publishInstagramPost,
  publishInstagramContainer,
  listFacebookPosts,
  listInstagramMedia,
  listComments,
  getComment,
  replyFacebookComment,
  replyInstagramComment,
  sendPrivateReply,
  verifyAccount,
  getFacebookPostInsights,
  getInstagramMediaInsights,
  getFacebookPageInsights,
  getInstagramAccountInsights,
  publishInstagramStory,
  listScheduledFacebookPosts,
  deleteObject,
  hideComment,
  listConversations,
  getConversationMessages,
  sendDirectMessage,
} from "./graph.js";
import { processKeywordComments } from "./engagement.js";
import { saveMedia, saveMediaFromUrl, createUploadSlot, checkMime, maxUploadBytes, uploadedMedia } from "./media.js";
import {
  callDeclares,
  fileToolInput,
  FileTransferRefusal,
  InvalidRequestState,
  PendingUploads,
} from "./file-transfer.js";
import crypto from "crypto";
import fs from "fs";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { getAccount, listAccountConfigs, requirePageId, requireIgId } from "./accounts.js";
import { redact, redactText } from "./redact.js";

function text(payload) {
  return { content: [{ type: "text", text: JSON.stringify(redact(payload), null, 2) }] };
}

// Los errores de la Graph API llevan kind/retryable para que el cliente sepa que hacer.
function errorText(err) {
  const extra =
    err && err.name === "GraphApiError"
      ? `\n${JSON.stringify({ kind: err.kind, retryable: err.retryable, code: err.code, subcode: err.subcode, fbtrace_id: err.fbtraceId })}`
      : "";
  return { content: [{ type: "text", text: redactText(`Error: ${err.message}${extra}`) }], isError: true };
}

const accountSchema = z
  .string()
  .optional()
  .describe("Alias de la cuenta (ver list_accounts). Si se omite se usa la cuenta por defecto.");

const usernameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._]{1,30}$/, "username de Instagram sin @")
  .transform((u) => u.replace(/^@/, ""));

const pendingUploads = new PendingUploads();
const UPLOAD_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/quicktime"];

export function registerTools(server) {
  server.registerTool(
    "list_accounts",
    {
      title: "Listar cuentas configuradas",
      description:
        "Lista las cuentas (Paginas de Facebook / cuentas de Instagram) que este servidor puede usar, " +
        "con su alias para el parametro `account`. Con verify=true comprueba ademas que cada token " +
        "funciona y devuelve el nombre/username real o el error concreto (p. ej. token caducado).",
      inputSchema: {
        verify: z.boolean().default(false),
      },
    },
    async ({ verify }) => {
      try {
        const out = [];
        for (const acc of listAccountConfigs()) {
          const row = {
            alias: acc.alias,
            isDefault: acc.isDefault,
            api: acc.api,
            facebook: Boolean(acc.pageId) && acc.api !== "instagram",
            instagram: Boolean(acc.igId),
            pageId: acc.pageId,
            igId: acc.igId,
          };
          if (verify) {
            try {
              row.verified = await verifyAccount(acc);
              row.ok = true;
            } catch (err) {
              row.ok = false;
              row.error = err.message;
              if (err.kind) row.errorKind = err.kind;
            }
          }
          out.push(row);
        }
        return text(out);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "publish_post",
    {
      title: "Publicar en Facebook/Instagram",
      description:
        "Publica contenido propio en la Facebook Page y/o cuenta profesional de Instagram de la cuenta elegida. " +
        "Instagram exige imageUrl/videoUrl o media (no admite publicaciones de solo texto). " +
        "Para publicar un carrusel (varias imagenes/videos deslizables en un mismo post) usa `media` " +
        "con 2 a 10 elementos en vez de imageUrl/videoUrl. Las opciones `instagram` (colaboradores, portada " +
        "del reel, share_to_feed, alt text, etiqueta de IA) solo se aplican a Instagram. Si la respuesta es MEDIA_NOT_READY, " +
        "no se ha publicado: usa publish_container con el containerId que indica el error.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram", "both"]),
        message: z.string().describe("Texto del post o caption"),
        imageUrl: z.string().url().optional().describe("URL publica de una imagen (post de un solo elemento)"),
        videoUrl: z.string().url().optional().describe("URL publica de un video (IG lo publica como Reel)"),
        linkUrl: z.string().url().optional().describe("Solo Facebook: enlace a incluir en un post de texto"),
        media: z
          .array(
            z.object({
              url: z.string().url(),
              type: z.enum(["image", "video"]).default("image"),
              altText: z.string().max(1000).optional().describe("Solo IG, imagenes: texto alternativo"),
            })
          )
          .min(2)
          .max(10)
          .optional()
          .describe(
            "Lista de 2 a 10 elementos para publicar un carrusel. Sustituye a imageUrl/videoUrl."
          ),
        scheduledTime: z
          .string()
          .optional()
          .describe(
            "Solo Facebook: fecha ISO 8601 (con zona, p. ej. 2026-12-15T19:00:00+01:00) o Unix para programar " +
              "el post en Facebook (entre 10 min y 30 dias). Instagram no permite programar por API."
          ),
        instagram: z
          .object({
            collaborators: z
              .array(usernameSchema)
              .max(3)
              .optional()
              .describe(
                "Hasta 3 usernames (sin @) invitados como colaboradores: el post aparece tambien en su perfil " +
                  "cuando aceptan la invitacion. Reels, imagenes y carruseles."
              ),
            coverUrl: z.string().url().optional().describe("Solo reels: URL publica de un JPEG de portada (9:16)"),
            thumbOffsetMs: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe("Solo reels: milisegundo del fotograma de miniatura (ignorado si hay coverUrl)"),
            shareToFeed: z.boolean().optional().describe("Solo reels: mostrar tambien en el feed (por defecto si)"),
            altText: z.string().max(1000).optional().describe("Solo imagen unica: texto alternativo"),
            aiGenerated: z
              .boolean()
              .optional()
              .describe(
                "true = pone la etiqueta de IA de Instagram. Usalo con contenido realista hecho con IA (voz, video o " +
                  "imagen). Reels, imagenes y carruseles. Hay que indicarlo al publicar; en Facebook no tiene efecto."
              ),
          })
          .optional(),
      },
    },
    async ({ account, platform, message, imageUrl, videoUrl, linkUrl, media, scheduledTime, instagram }) => {
      try {
        if (scheduledTime && platform !== "facebook") {
          throw new Error("scheduledTime solo funciona con platform=facebook: Instagram no admite programar por API");
        }
        const acc = getAccount(account);
        const results = { account: acc.alias };
        if (platform === "facebook" || platform === "both") {
          try {
            results.facebook = await publishFacebookPost({
              account: acc,
              pageId: requirePageId(acc),
              message,
              imageUrl,
              videoUrl,
              linkUrl,
              media,
              scheduledTime,
            });
          } catch (err) {
            if (platform !== "both") throw err;
            results.facebookError = err.message;
          }
        }
        if (platform === "instagram" || platform === "both") {
          try {
            results.instagram = await publishInstagramPost({
              account: acc,
              igBusinessId: requireIgId(acc),
              imageUrl,
              videoUrl,
              caption: message,
              media,
              options: instagram || {},
            });
          } catch (err) {
            if (platform !== "both") throw err;
            results.instagramError = err.message;
          }
        }
        // Con "both", un fallo parcial no oculta lo que si se publico.
        if (results.facebookError && results.instagramError) {
          return errorText(new Error(`Facebook: ${results.facebookError}\nInstagram: ${results.instagramError}`));
        }
        return text(results);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "publish_container",
    {
      title: "Publicar un contenedor de Instagram ya creado",
      description:
        "Publica un contenedor de Instagram que ya se creo (por ejemplo tras un MEDIA_NOT_READY por timeout " +
        "de procesado del video). Espera a que este listo y lo publica, sin volver a subir el archivo.",
      inputSchema: {
        account: accountSchema,
        containerId: z.string(),
      },
    },
    async ({ account, containerId }) => {
      try {
        const acc = getAccount(account);
        return text(
          await publishInstagramContainer({ account: acc, igBusinessId: requireIgId(acc), containerId })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "upload_media",
    {
      title: "Subir imagen/video para publicar",
      description:
        "Deja un archivo (imagen o video) en una URL publica servida por este servidor, para usarla luego en " +
        "publish_post (imageUrl/videoUrl/media). Preferible a base64: pasa `sourceUrl` (URL descargable, p. ej. " +
        "una URL firmada de un generador o un enlace compartido) o usa create_upload_url para subir un archivo " +
        "local con curl. `dataBase64` sigue aceptandose para archivos pequenos. " +
        "Los archivos se borran automaticamente tras unos dias (retencion configurable).",
      inputSchema: {
        sourceUrl: z.string().url().optional().describe("URL http(s) de la que descargar el archivo"),
        filename: z.string().optional().describe("Nombre de archivo original, ej. foto.jpg"),
        mimeType: z
          .string()
          .optional()
          .describe("Tipo MIME, ej. image/jpeg o video/mp4 (obligatorio con dataBase64)"),
        dataBase64: z.string().optional().describe("Contenido del archivo codificado en base64 (solo archivos pequenos)"),
      },
    },
    async ({ sourceUrl, filename, mimeType, dataBase64 }) => {
      try {
        if (sourceUrl && dataBase64) throw new Error("Pasa sourceUrl o dataBase64, no ambos");
        if (sourceUrl) return text(await saveMediaFromUrl({ sourceUrl, filename, mimeType }));
        if (!dataBase64) throw new Error("Falta sourceUrl o dataBase64 (o usa create_upload_url)");
        return text(saveMedia({ filename, mimeType, dataBase64 }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "upload_media_file",
    {
      title: "Subir un archivo adjunto para publicar",
      description:
        "Recibe una imagen o video que el usuario adjunto en Claude (subida de archivos MCP) y lo deja en una URL " +
        "publica de este servidor para usarla en publish_post (imageUrl/videoUrl/media). Devuelve `url`. " +
        "Requiere un cliente con soporte de subida de archivos; si no, usa upload_media con sourceUrl o " +
        "create_upload_url.",
      inputSchema: fileToolInput(
        {},
        { accept: UPLOAD_MIME_TYPES, maxSize: maxUploadBytes(), description: "Imagen (JPEG, PNG, WebP, GIF) o video (MP4, MOV)." }
      ),
      annotations: { title: "Subir un archivo adjunto para publicar", readOnlyHint: false, destructiveHint: true },
    },
    async ({ file }, ctx) => {
      try {
        const args = { file };
        const state = ctx.mcpReq.requestState();
        if (state === undefined) {
          if (file.data !== undefined) throw new FileTransferRefusal("Esta herramienta no acepta los datos del archivo en la llamada.");
          if (!Number.isInteger(file.size) || file.size <= 0) throw new FileTransferRefusal("El archivo esta vacio.");
          if (file.size > maxUploadBytes()) throw new FileTransferRefusal(`El archivo supera el limite de ${maxUploadBytes() / (1024 * 1024)}MB`);
          if (!callDeclares(ctx, "upload")) throw new FileTransferRefusal("Esta app no puede enviar archivos a este conector, asi que la herramienta no se ejecuto.");
          checkMime(file.mimeType);
          const slot = createUploadSlot({ filename: file.name, mimeType: file.mimeType, expiresInSeconds: 3600 });
          const storedName = new URL(slot.url).pathname.split("/").pop();
          const requestState = pendingUploads.create("upload_media_file", args, { storedName, size: file.size });
          return {
            resultType: "input_required",
            requestState,
            _meta: {
              "io.modelcontextprotocol/files": {
                uploads: [{ fileId: file.id, url: slot.uploadUrl, method: "PUT", headers: slot.headers, credentials: "omit" }],
              },
            },
          };
        }
        const pending = pendingUploads.consume(state, "upload_media_file", args);
        const stored = uploadedMedia(pending.storedName);
        if (!stored || stored.sizeBytes !== pending.size) {
          if (stored) fs.unlinkSync(stored.path);
          throw new FileTransferRefusal("El archivo no llego completo. Repite la subida.");
        }
        if (file.digest?.value) {
          const actual = crypto.createHash("sha256").update(fs.readFileSync(stored.path)).digest("base64url");
          if (actual !== file.digest.value) {
            fs.unlinkSync(stored.path);
            throw new FileTransferRefusal("El SHA-256 del archivo no coincide con su digest.");
          }
        }
        return text({ url: stored.url, storedName: pending.storedName, sizeBytes: stored.sizeBytes });
      } catch (err) {
        if (err instanceof InvalidRequestState) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid or expired requestState");
        if (err instanceof FileTransferRefusal) return errorText(err);
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "create_upload_url",
    {
      title: "Crear URL de subida directa",
      description:
        "Devuelve una URL firmada (caduca en minutos) para subir un archivo local con un PUT, p. ej. " +
        "`curl -sf -X PUT -H 'Content-Type: image/png' --data-binary @slide.png '<uploadUrl>'`, y la URL publica " +
        "(`url`) en la que quedara para publish_post. Evita pasar el archivo en base64 por el contexto. " +
        "Pide una URL por archivo.",
      inputSchema: {
        filename: z.string().describe("Nombre de archivo, ej. slide-01.png (solo se usa la extension)"),
        mimeType: z.string().describe("Tipo MIME exacto que se enviara en Content-Type, ej. image/png o video/mp4"),
        expiresInSeconds: z.number().int().min(60).max(3600).default(900),
      },
    },
    async ({ filename, mimeType, expiresInSeconds }) => {
      try {
        return text(createUploadSlot({ filename, mimeType, expiresInSeconds }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "list_posts",
    {
      title: "Listar historico de publicaciones propias",
      description:
        "Lee el historico de publicaciones de la propia Facebook Page o de la propia cuenta de Instagram de la cuenta elegida.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        limit: z.number().int().min(1).max(100).default(10),
        after: z.string().optional().describe("Cursor de paginacion (paging.cursors.after de la respuesta anterior)"),
      },
    },
    async ({ account, platform, limit, after }) => {
      try {
        const acc = getAccount(account);
        const data =
          platform === "facebook"
            ? await listFacebookPosts({ account: acc, pageId: requirePageId(acc), limit, after })
            : await listInstagramMedia({ account: acc, igBusinessId: requireIgId(acc), limit, after });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "list_comments",
    {
      title: "Listar comentarios",
      description:
        "Lista los comentarios de una publicacion propia (post de Facebook o media de Instagram), " +
        "o las respuestas anidadas de un comentario si se pasa un comment-id con isComment=true.",
      inputSchema: {
        account: accountSchema,
        platform: z
          .enum(["facebook", "instagram"])
          .default("facebook")
          .describe("Plataforma del objeto: los campos de los comentarios de IG y FB son distintos"),
        objectId: z.string().describe("ID del post, media o comentario del que listar comentarios/respuestas"),
        isComment: z.boolean().default(false).describe("true si objectId es un comentario (lista sus respuestas)"),
        limit: z.number().int().min(1).max(100).default(25),
        after: z.string().optional().describe("Cursor de paginacion"),
      },
    },
    async ({ account, platform, objectId, isComment, limit, after }) => {
      try {
        const data = await listComments({ account: getAccount(account), platform, objectId, isComment, limit, after });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "get_comment",
    {
      title: "Leer un comentario",
      description: "Obtiene el detalle de un comentario concreto por su ID (valido para FB e IG).",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]).default("facebook"),
        commentId: z.string(),
      },
    },
    async ({ account, platform, commentId }) => {
      try {
        const data = await getComment({ account: getAccount(account), platform, commentId });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "reply_comment",
    {
      title: "Responder a un comentario",
      description:
        "Responde publicamente a un comentario existente en una publicacion propia. " +
        "En Facebook crea un comentario anidado; en Instagram usa el edge de respuestas. " +
        "Para escribir por privado a quien comento, usa send_private_reply.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        commentId: z.string(),
        message: z.string(),
      },
    },
    async ({ account, platform, commentId, message }) => {
      try {
        const acc = getAccount(account);
        const data =
          platform === "facebook"
            ? await replyFacebookComment({ account: acc, commentId, message })
            : await replyInstagramComment({ account: acc, commentId, message });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "send_private_reply",
    {
      title: "Responder por privado a un comentario",
      description:
        "Envia un mensaje privado (DM) a la persona que dejo un comentario en una publicacion propia " +
        "(p. ej. para mandar un enlace a quien comenta una palabra clave). Limites de Meta: UN solo mensaje " +
        "por comentario y como maximo 7 dias despues del comentario; despues solo se puede seguir si la persona " +
        "responde (ventana de 24 h). Requiere permisos de mensajeria en el token (Instagram: " +
        "instagram_manage_comments + instagram_manage_messages, o instagram_business_manage_comments con " +
        "Instagram Login; Facebook: pages_messaging con token de Pagina). Guarda que comentarios ya tienen " +
        "respuesta privada para no repetir: un segundo intento sobre el mismo comentario falla.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        commentId: z.string(),
        message: z.string().min(1).max(1000),
      },
    },
    async ({ account, platform, commentId, message }) => {
      try {
        const acc = getAccount(account);
        const ownerId = platform === "facebook" ? requirePageId(acc) : requireIgId(acc);
        const data = await sendPrivateReply({ account: acc, platform, ownerId, commentId, message });
        return text({ account: acc.alias, commentId, ...data });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "get_post_insights",
    {
      title: "Metricas de una publicacion",
      description:
        "Obtiene metricas (impresiones, alcance, interacciones...) de un post propio de Facebook " +
        "o media propia de Instagram. Requiere el permiso read_insights (FB) / instagram_manage_insights " +
        "(IG) en el token. Si Meta responde con error de metrica invalida (metricas obsoletas o renombradas " +
        "segun la version de la Graph API), pasa `metrics` con los nombres vigentes para tu version.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        objectId: z.string().describe("ID del post (Facebook) o de la media (Instagram)"),
        metrics: z
          .array(z.string())
          .optional()
          .describe("Metricas a pedir. Si se omite se usa un conjunto por defecto razonable."),
        period: z
          .enum(["day", "week", "days_28", "lifetime"])
          .default("lifetime")
          .describe(
            "Solo Facebook: periodo de agregacion. Por defecto lifetime (desde que se publico); " +
              "sin period explicito, Meta puede aplicar una ventana de fechas reciente y estrecha " +
              "y devolver data:[] para posts fuera de ella."
          ),
      },
    },
    async ({ account, platform, objectId, metrics, period }) => {
      try {
        const acc = getAccount(account);
        const data =
          platform === "facebook"
            ? await getFacebookPostInsights({ account: acc, postId: objectId, metrics, period })
            : await getInstagramMediaInsights({ account: acc, mediaId: objectId, metrics });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "get_account_insights",
    {
      title: "Metricas de la Pagina/cuenta",
      description:
        "Obtiene metricas agregadas de la Facebook Page o cuenta de Instagram de la cuenta elegida " +
        "(alcance, impresiones, seguidores...). Requiere el permiso read_insights (FB) / " +
        "instagram_manage_insights (IG) en el token.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        metrics: z
          .array(z.string())
          .optional()
          .describe("Metricas a pedir. Si se omite se usa un conjunto por defecto razonable."),
        period: z
          .enum(["day", "week", "days_28"])
          .optional()
          .describe("Periodo de agregacion de las metricas"),
        since: z.string().optional().describe("Fecha/timestamp de inicio del rango"),
        until: z.string().optional().describe("Fecha/timestamp de fin del rango"),
      },
    },
    async ({ account, platform, metrics, period, since, until }) => {
      try {
        const acc = getAccount(account);
        const data =
          platform === "facebook"
            ? await getFacebookPageInsights({ account: acc, pageId: requirePageId(acc), metrics, period, since, until })
            : await getInstagramAccountInsights({
                account: acc,
                igBusinessId: requireIgId(acc),
                metrics,
                period,
                since,
                until,
              });
        return text(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "process_keyword_comments",
    {
      title: "Comenta PALABRA y te lo mando por DM",
      description:
        "Automatiza las campanas de 'comenta PALABRA': revisa los comentarios de las ultimas publicaciones " +
        "(o de postIds), y a cada comentario que contenga una palabra clave (sin distinguir mayusculas ni tildes, " +
        "palabra completa) le envia UNA respuesta privada con `message`, y opcionalmente una respuesta publica " +
        "(rota entre publicReplies). Recuerda los comentarios ya atendidos, asi que se puede ejecutar cada pocos " +
        "minutos sin duplicar. Plantillas: {username} (@usuario), {name} y {keyword}. Ignora los comentarios " +
        "de la propia cuenta y los de hace mas de 7 dias (limite de Meta). Usa dryRun=true para ver que haria. " +
        "Si el token falla o falta un permiso, para y lo indica en stoppedEarly.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["instagram", "facebook"]).default("instagram"),
        keywords: z.array(z.string().min(1)).min(1).describe("Palabras clave, ej. [\"SKILLS\"] o [\"MENTORIA\"]"),
        message: z.string().min(1).max(1000).describe("Texto del DM, ej. 'Hola {username}! Aqui tienes...'"),
        publicReplies: z
          .array(z.string().min(1).max(300))
          .optional()
          .describe("Respuestas publicas (se van alternando para no repetir siempre la misma), ej. 'Te lo he mandado por DM {username} 📩'"),
        postIds: z.array(z.string()).optional().describe("Solo estas publicaciones (por defecto, las ultimas postsLimit)"),
        postsLimit: z.number().int().min(1).max(50).default(10),
        maxSends: z.number().int().min(1).max(200).default(50).describe("Tope de DMs por ejecucion"),
        dryRun: z.boolean().default(false),
      },
    },
    async ({ account, platform, keywords, message, publicReplies, postIds, postsLimit, maxSends, dryRun }) => {
      try {
        const acc = getAccount(account);
        return text(
          await processKeywordComments({ acc, platform, keywords, message, publicReplies, postIds, postsLimit, maxSends, dryRun })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "publish_story",
    {
      title: "Publicar una historia de Instagram",
      description:
        "Publica una historia (24 h) en la cuenta de Instagram elegida a partir de una imagen o un video " +
        "accesibles por URL publica (9:16 recomendado; video hasta 60 s). Las historias no llevan texto: " +
        "va incrustado en la imagen o el video. La API no permite stickers de enlace ni encuestas.",
      inputSchema: {
        account: accountSchema,
        imageUrl: z.string().url().optional(),
        videoUrl: z.string().url().optional(),
      },
    },
    async ({ account, imageUrl, videoUrl }) => {
      try {
        const acc = getAccount(account);
        return text({ account: acc.alias, ...(await publishInstagramStory({ account: acc, igBusinessId: requireIgId(acc), imageUrl, videoUrl })) });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "list_scheduled_posts",
    {
      title: "Posts programados de Facebook",
      description: "Lista los posts programados (publish_post con scheduledTime) pendientes de la Pagina de Facebook.",
      inputSchema: { account: accountSchema, limit: z.number().int().min(1).max(100).default(25) },
    },
    async ({ account, limit }) => {
      try {
        const acc = getAccount(account);
        return text(await listScheduledFacebookPosts({ account: acc, pageId: requirePageId(acc), limit }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "delete_post",
    {
      title: "Borrar un post o comentario",
      description:
        "Borra un post de Facebook (tambien uno programado, para cancelarlo) o un comentario de FB/IG por su ID. " +
        "Instagram no permite borrar publicaciones por API. No se puede deshacer.",
      inputSchema: { account: accountSchema, objectId: z.string() },
    },
    async ({ account, objectId }) => {
      try {
        return text(await deleteObject({ account: getAccount(account), objectId }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "hide_comment",
    {
      title: "Ocultar o mostrar un comentario",
      description:
        "Oculta (hide=true) o vuelve a mostrar un comentario en una publicacion propia. Un comentario oculto " +
        "solo lo ven su autor y sus amigos: util para spam u ofensas sin borrarlo.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["facebook", "instagram"]),
        commentId: z.string(),
        hide: z.boolean().default(true),
      },
    },
    async ({ account, platform, commentId, hide }) => {
      try {
        return text(await hideComment({ account: getAccount(account), platform, commentId, hide }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "list_conversations",
    {
      title: "Bandeja de DMs",
      description:
        "Lista las conversaciones privadas (DMs) de Instagram o Messenger de la cuenta, de mas reciente a mas " +
        "antigua, con el ultimo mensaje de cada una. Requiere instagram_manage_messages (o " +
        "instagram_business_manage_messages con Instagram Login) / pages_messaging.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["instagram", "messenger"]).default("instagram"),
        limit: z.number().int().min(1).max(100).default(20),
        after: z.string().optional(),
      },
    },
    async ({ account, platform, limit, after }) => {
      try {
        return text(await listConversations({ account: getAccount(account), platform, limit, after }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "get_conversation",
    {
      title: "Leer una conversacion de DMs",
      description: "Devuelve los participantes y los ultimos mensajes de una conversacion (ID de list_conversations).",
      inputSchema: {
        account: accountSchema,
        conversationId: z.string(),
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ account, conversationId, limit }) => {
      try {
        return text(await getConversationMessages({ account: getAccount(account), conversationId, limit }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "send_message",
    {
      title: "Enviar un DM",
      description:
        "Envia un mensaje privado a una persona que ya escribio a la cuenta (recipientId = su id en " +
        "participants/from de get_conversation). Meta solo lo permite dentro de las 24 h siguientes a su ultimo " +
        "mensaje. Para escribir a alguien que solo ha comentado, usa send_private_reply.",
      inputSchema: {
        account: accountSchema,
        platform: z.enum(["instagram", "messenger"]).default("instagram"),
        recipientId: z.string(),
        message: z.string().min(1).max(1000),
      },
    },
    async ({ account, platform, recipientId, message }) => {
      try {
        return text(await sendDirectMessage({ account: getAccount(account), platform, recipientId, message }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

}

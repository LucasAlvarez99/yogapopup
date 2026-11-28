import { createEndpoint, HttpError, readJson } from "../_shared/http.ts";
import { parseUuid } from "../_shared/validate.ts";
import { enforceRateLimit, LIMITS } from "../_shared/rate-limit.ts";
import type { HandlerDeps } from "../_shared/ports.ts";

/** Debajo de esto no vale la pena "continuar": se empieza de cero. */
const MIN_RESUME_SECONDS = 5;
/** Igual que public.save_progress(): pasado el 95 % la clase cuenta como terminada. */
const COMPLETED_RATIO = 0.95;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Quién pide un video sin sesión (para el límite de pedidos): la IP que reenvía el proxy, o un valor fijo. */
function clientKey(req: Request): string {
  const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return ip || "unknown";
}

/**
 * POST { class_id }
 * Usuario autenticado (o, SOLO para un video de acceso "público", cualquiera sin sesión). Devuelve una URL de video
 * firmada y con vencimiento SOLO si hay acceso (public.can_access_class), más el punto donde retomar. Conocer la URL
 * de la página o el id de una clase no alcanza para ver el video. Sin sesión y sin video público: 401, como siempre.
 */
export function createHandler(deps: HandlerDeps) {
  const { r2, repo, auth, limiter, config } = deps;

  /** Arma la respuesta (el permiso ya se comprobó). Sin usuario no hay progreso que retomar. */
  async function respond(classId: string, userId: string | null) {
    const row = await repo.getClass(classId);
    if (!row) throw new HttpError(404, "class_not_found", "Class not found");
    if (!row.r2_object_key || row.video_status !== "ready") {
      throw new HttpError(409, "video_not_ready", "The video is not ready yet");
    }

    const [signed, progress] = await Promise.all([
      r2.signPlayback(row.r2_object_key, config.playbackTtlSeconds),
      userId ? repo.getProgress(userId, row.id) : Promise.resolve(null),
    ]);

    const seconds = progress?.progress_seconds ?? 0;
    const finished = row.duration_seconds != null && seconds >= row.duration_seconds * COMPLETED_RATIO;
    const resume = seconds < MIN_RESUME_SECONDS || finished ? 0 : seconds;

    return {
      class_id: row.id,
      title: row.title,
      duration_seconds: row.duration_seconds,
      video_url: signed.url,
      expires_at: signed.expiresAt,
      resume_seconds: resume,
      completed: progress?.completed ?? false,
    };
  }

  return createEndpoint({
    methods: ["POST"],
    allowedOrigins: config.allowedOrigins,
    run: async (req) => {
      if (!req.headers.get("authorization")) {
        // Un pedido sin sesión solo sirve para un video público; para todo lo demás (o un cuerpo inválido) es 401 y no
        // toca el contador. El límite por IP recién se aplica cuando el video es público.
        const body: Record<string, unknown> = await readJson(req).catch(() => ({}));
        const classId = typeof body.class_id === "string" && UUID.test(body.class_id) ? body.class_id : null;
        if (!classId || !(await auth.canAccessAnonymously(classId))) {
          throw new HttpError(401, "unauthenticated", "Missing or invalid Authorization header");
        }
        await enforceRateLimit(limiter, "playback", `anon:${clientKey(req)}`, LIMITS.playback);
        return await respond(classId, null);
      }

      const user = await auth.requireUser(req);
      await enforceRateLimit(limiter, "playback", user.id, LIMITS.playback);
      const classId = parseUuid((await readJson(req)).class_id, "class_id");

      // Se decide primero el permiso: quien no tiene acceso no averigua si la clase existe.
      if (!(await user.canAccessClass(classId))) {
        throw new HttpError(403, "no_access", "You don't have access to this class");
      }
      return await respond(classId, user.id);
    },
  });
}

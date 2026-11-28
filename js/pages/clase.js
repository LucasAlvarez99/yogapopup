import * as session from '../lib/session.js';
import { supabase } from '../lib/supabase.js';
import { canAccessClass, getClass, getClassOffer, getClassMinTier, getMyProgressMap, getPlayback, listCourseLessons, listPublishedClasses, saveProgress, saveProgressOnUnload } from '../lib/api.js';
import { AppError, messageFor } from '../lib/errors.js';
import { formatClock, formatMinutes, isUuid, levelLabel, percent } from '../lib/format.js';
import { cfg, page, paymentsEnabled } from '../lib/env.js';
import { el, icon, mount } from '../lib/dom.js';
import { boot } from '../ui/boot.js';
import { openAuth } from '../ui/auth-modal.js';
import { toast } from '../ui/toast.js';
import { VideoPlayer } from '../components/video-player.js';
import { ProgressReporter } from '../lib/progress-reporter.js';
import { classCard } from '../components/class-card.js';
import { buyClassBox } from '../ui/pay-class.js';
import { subscriptionOffered, tierPicker } from '../ui/subscribe-box.js';
import { tiersFromMin } from '../lib/tiers.js';

/**
 * Detalle de clase + reproductor de un video.
 * Estados del escenario: cargando · sin sesión · sin acceso · video en preparación · no encontrada · error · reproduciendo.
 * El permiso lo decide SIEMPRE la función `playback` en el servidor; aquí solo se muestra el resultado.
 */
const stage = document.getElementById('stage');
const info = document.getElementById('info');
const side = document.getElementById('side');
const classId = new URLSearchParams(location.search).get('id');

let player = null;
let reporter = null;
let seekTimer = null;
// Cursos: esta página es de un curso (kind 'course') o de un video que pertenece a uno. El acceso y la compra son SIEMPRE los del curso.
let course = null; // fila del curso (null = video suelto)
let lessons = []; // videos publicados del curso, en su orden
let offerId = classId; // lo que se compra o se pide al elegir un nivel: el curso, si el video es parte de uno

const hrefOf = (id) => `${page('clase.html')}?id=${encodeURIComponent(id)}`;
const videosLabel = (n) => (n === 1 ? '1 video' : `${n} videos`);

const $gate = ({ ico, title, text, action }) =>
  mount(stage, el('div', { class: 'clase-gate', role: 'status' }, icon(ico), el('h2', { class: 'h5 text-white m-0' }, title), text ? el('p', {}, text) : null, action));

const goVideoteca = () => el('a', { class: 'btn btn-outline-light-pill btn-sm', href: page('videoteca.html') }, 'Ver otras clases');

/**
 * Sin acceso: si la clase se vende suelta y/o hay suscripción, se ofrecen las opciones de compra DEBAJO del escenario
 * (los botones de PayPal necesitan más alto que el reproductor). El acceso lo concede el servidor al confirmar el pago.
 */
async function offerAccess() {
  document.getElementById('accessOptions')?.remove();
  let offer = null;
  if (paymentsEnabled) {
    try { offer = await getClassOffer(offerId); } catch { /* sin precio disponible: solo queda el aviso */ }
  }
  const boxes = [];
  if (offer) boxes.push(buyClassBox({ classId: offerId, offer, onPurchased: () => { toast(course ? '¡Gracias! Ya podés ver el curso.' : '¡Gracias! Ya podés ver la clase.', { type: 'success' }); start(); } }));
  if (subscriptionOffered()) {
    // Solo se ofrecen los niveles que ven ESTA clase (si no se pudieron leer, se ofrecen todos).
    const minTier = session.isLoggedIn() ? await getClassMinTier(offerId) : null;
    const allowedTiers = minTier == null ? null : tiersFromMin(minTier);
    boxes.push(tierPicker({ allowedTiers, onActive: (r) => { if (r === 'active') start(); } }));
  }
  if (boxes.length === 0) return false;
  const card = el('section', { class: 'yp-card pp-options mt-3', id: 'accessOptions' },
    el('h2', { class: 'yp-block-title' }, course ? 'Cómo acceder a este curso' : 'Cómo acceder a esta clase'),
    ...boxes.flatMap((b, i) => (i === 0 ? [b] : [el('p', { class: 'text-center text-muted small my-3' }, '— o —'), b])));
  info.append(card);
  return true;
}

function stopPlayer() {
  clearTimeout(seekTimer);
  reporter?.flush('unload');
  player?.destroy();
  player = null;
  reporter = null;
}

function renderInfo(c, resume) {
  document.title = `${c.title} · Yoga Pop Up`;
  const tags = [
    el('span', { class: 'tag tag-light', style: 'position:static' }, levelLabel(c.level)),
    c.category ? el('span', { class: 'tag tag-mint', style: 'position:static' }, c.category) : null,
    c.duration_seconds ? el('span', { class: 'tag tag-light', style: 'position:static' }, formatMinutes(c.duration_seconds)) : null,
  ];
  const isCourse = c.kind === 'course';
  if (isCourse) tags.push(el('span', { class: 'tag tag-light', style: 'position:static' }, `Curso · ${videosLabel(lessons.length)}`));
  mount(info,
    course && !isCourse ? el('a', { class: 'small d-inline-block mb-2', href: hrefOf(course.id), translate: 'no' }, icon('arrow-left'), ` ${course.title}`) : null,
    el('h1', { class: 'clase-title', translate: 'no' }, c.title),
    el('div', { class: 'clase-meta' }, ...tags),
    resume > 0 && c.duration_seconds
      ? el('p', { class: 'text-muted' }, icon('clock-history'), ` Llevas ${percent(resume, c.duration_seconds)} % · retomas en ${formatClock(resume)}`) : null,
    c.description ? el('p', { class: 'clase-desc', translate: 'no' }, c.description) : null);
}

/** Lista numerada de los videos del curso (el actual resaltado, los terminados con tilde). */
function lessonsList(progress = {}) {
  return el('ol', { class: 'list-group list-group-flush course-lessons' }, ...lessons.map((l, i) => {
    const current = l.id === classId;
    return el('li', { class: 'list-group-item d-flex gap-2 align-items-center px-0' },
      el('span', { class: 'text-muted small' }, String(i + 1)),
      el('a', { class: `flex-grow-1 text-decoration-none${current ? ' fw-semibold' : ''}`, href: hrefOf(l.id), 'aria-current': current ? 'true' : null, translate: 'no' }, l.title),
      l.duration_seconds ? el('small', { class: 'text-muted' }, formatMinutes(l.duration_seconds)) : null,
      progress[l.id]?.completed ? icon('check2') : current ? icon('play-fill') : null);
  }));
}

async function loadCourse(cls) {
  course = null;
  lessons = [];
  offerId = classId;
  if (cls.kind !== 'course' && !cls.course_id) return;
  try {
    course = cls.kind === 'course' ? cls : await getClass(cls.course_id);
    if (!course) return;
    offerId = course.id;
    lessons = await listCourseLessons(course.id);
  } catch { /* sin la lista del curso la página igual funciona: se ve el video o la ficha */ }
}

async function renderMore() {
  if (course) {
    const progress = session.isLoggedIn() ? await getMyProgressMap().catch(() => ({})) : {};
    return mount(side, el('h2', { class: 'yp-block-title' }, 'Videos del curso'), lessonsList(progress));
  }
  try {
    const others = (await listPublishedClasses({ limit: 4 })).filter((x) => x.id !== classId).slice(0, 3);
    if (others.length === 0) return;
    mount(side, el('h2', { class: 'yp-block-title' }, 'Más clases'), ...others.map((c) => classCard(c, { col: 'col-12' })));
  } catch { /* sección opcional */ }
}

function mountPlayer(cls, pb) {
  const durationHint = pb.duration_seconds ?? cls.duration_seconds ?? 0;
  reporter = !session.isLoggedIn() ? null : new ProgressReporter({ // sin cuenta no hay progreso que guardar
    save: (s) => saveProgress(classId, s),
    saveOnUnload: (s) => saveProgressOnUnload(classId, s),
    initialSeconds: pb.resume_seconds > 0 ? pb.resume_seconds : null,
    intervalMs: cfg.PROGRESS_INTERVAL_SECONDS * 1000,
    onError: (err, n) => {
      console.warn('No se pudo guardar el progreso:', err?.message);
      if (n === 3) toast('No estamos pudiendo guardar tu progreso. Comprueba tu conexión.', { type: 'error' });
    },
  });
  player = new VideoPlayer(stage, {
    title: cls.title,
    poster: cls.thumbnail_url || undefined,
    resumeAt: pb.resume_seconds,
    durationHint,
    source: { url: pb.video_url, expiresAt: pb.expires_at },
    // La URL firmada vence: el reproductor pide otra al servidor (que vuelve a comprobar el permiso).
    getSource: async () => {
      const fresh = await getPlayback(classId);
      return { url: fresh.video_url, expiresAt: fresh.expires_at };
    },
    onTime: (t, d, playing) => reporter?.update(t, d, playing),
    onPause: () => reporter?.flush('pause'),
    onSeek: () => { clearTimeout(seekTimer); seekTimer = setTimeout(() => reporter?.flush('seek'), 1500); },
    onEnded: () => reporter?.flush('ended'),
  });
}

/** Página de un curso: la ficha, la lista de sus videos y (según el acceso) el botón para empezar o las opciones para acceder. */
async function startCourse(cls) {
  renderInfo(cls, 0);
  const progress = session.isLoggedIn() ? await getMyProgressMap().catch(() => ({})) : {};
  mount(side, el('h2', { class: 'yp-block-title' }, 'Videos del curso'), lessons.length ? lessonsList(progress) : el('p', { class: 'text-muted small' }, 'Todavía no hay videos.'));
  if (lessons.length === 0) return $gate({ ico: 'hourglass-split', title: 'Este curso todavía no tiene videos', text: 'Vuelve pronto.', action: goVideoteca() });
  if (!session.isLoggedIn()) {
    return $gate({ ico: 'lock', title: 'Inicia sesión para ver este curso', text: 'Es gratis crear tu cuenta y retomar donde lo dejaste.',
      action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: () => openAuth({ message: 'Necesitas una cuenta para ver los cursos.' }) }, 'Iniciar sesión o crear cuenta') });
  }
  let allowed;
  try { allowed = await canAccessClass(cls.id); } catch (err) {
    return $gate({ ico: 'exclamation-triangle', title: 'No pudimos cargar el curso', text: messageFor(err),
      action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: start }, icon('arrow-repeat'), ' Reintentar') });
  }
  if (allowed) {
    const started = lessons.some((l) => progress[l.id]);
    const next = lessons.find((l) => !progress[l.id]?.completed) ?? lessons[0];
    return $gate({ ico: 'collection-play', title: videosLabel(lessons.length), text: 'Elegí un video de la lista o empezá por el primero que te falte.',
      action: el('a', { class: 'btn btn-brand btn-sm', href: hrefOf(next.id) }, icon('play-fill'), started ? ' Continuar el curso' : ' Empezar el curso') });
  }
  const hasOptions = await offerAccess();
  return $gate({ ico: 'lock-fill', title: 'Este curso no está incluido en tu acceso',
    text: hasOptions ? 'Es un contenido restringido. Abajo podés elegir cómo acceder.' : 'Es un contenido restringido. Explora las clases disponibles para ti.', action: goVideoteca() });
}

async function start() {
  stopPlayer();
  document.getElementById('accessOptions')?.remove();
  if (!isUuid(classId)) return $gate({ ico: 'question-circle', title: 'No encontramos esta clase', action: goVideoteca() });
  if (!supabase) return $gate({ ico: 'gear', title: 'Falta configurar Supabase', text: 'Completa js/config.js para ver las clases.' });

  mount(stage, el('div', { class: 'clase-gate', role: 'status', 'aria-label': 'Cargando' }, el('span', { class: 'spinner-border text-light mx-auto' })));

  let cls;
  try {
    cls = await getClass(classId);
  } catch (err) {
    return $gate({ ico: 'exclamation-triangle', title: 'No pudimos cargar la clase', text: messageFor(err),
      action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: start }, icon('arrow-repeat'), ' Reintentar') });
  }
  if (!cls) return $gate({ ico: 'question-circle', title: 'No encontramos esta clase', text: 'Puede que ya no esté disponible.', action: goVideoteca() });
  await loadCourse(cls);
  if (cls.kind === 'course') return startCourse(cls);
  renderInfo(cls, 0);
  renderMore();

  if (!session.isLoggedIn() && cls.access_level !== 'public') { // las clases públicas (p. ej. la bienvenida) se ven sin cuenta
    return $gate({ ico: 'lock', title: 'Inicia sesión para ver esta clase', text: 'Es gratis crear tu cuenta y retomar donde lo dejaste.',
      action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: () => openAuth({ message: 'Necesitas una cuenta para ver las clases.' }) }, 'Iniciar sesión o crear cuenta') });
  }

  try {
    const pb = await getPlayback(classId);
    renderInfo(cls, pb.resume_seconds);
    mountPlayer(cls, pb);
  } catch (err) {
    const code = err instanceof AppError ? err.code : '';
    if (code === 'no_access') {
      const hasOptions = await offerAccess();
      return $gate({ ico: 'lock-fill', title: course ? 'Este video es parte de un curso que no está incluido en tu acceso' : 'Esta clase no está incluida en tu acceso',
        text: hasOptions ? 'Es un contenido restringido. Abajo podés elegir cómo acceder.' : 'Es un contenido restringido. Explora las clases disponibles para ti.', action: goVideoteca() });
    }
    if (code === 'video_not_ready') return $gate({ ico: 'hourglass-split', title: 'Estamos preparando este video', text: 'Vuelve en unos minutos.', action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: start }, 'Comprobar de nuevo') });
    if (code === 'class_not_found') return $gate({ ico: 'question-circle', title: 'No encontramos esta clase', action: goVideoteca() });
    if (code === 'unauthenticated') return $gate({ ico: 'lock', title: 'Tu sesión venció', text: 'Inicia sesión de nuevo para continuar.', action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: () => openAuth() }, 'Iniciar sesión') });
    $gate({ ico: 'exclamation-triangle', title: 'No pudimos preparar el video', text: messageFor(err),
      action: el('button', { type: 'button', class: 'btn btn-brand btn-sm', onclick: start }, icon('arrow-repeat'), ' Reintentar') });
  }
}

// Guardado al ocultar o cerrar la pestaña (y al navegar a otra página): keepalive, sobrevive al cierre.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') reporter?.flush('hidden'); });
window.addEventListener('pagehide', () => reporter?.flush('unload'));

await boot('videoteca');
// Solo cambios reales de usuario reinician la página (no el refresco de token ni el foco de la pestaña).
session.onChange((_s, event) => { if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') start(); });
await start();

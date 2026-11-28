-- =============================================================================
-- YogaPop Up · Acceso "pública": un video que ve TODO el mundo, con o sin cuenta (p. ej. el video de bienvenida)
--
--   access_level = 'free'       -> hay que iniciar sesión (no cuesta nada).            (sin cambios)
--   access_level = 'restricted' -> suscripción o compra.                               (sin cambios)
--   access_level = 'public'     -> NUEVO: se reproduce sin cuenta. No se vende ni lleva nivel.
--
--   Solo cambia can_access_class: una clase pública publicada y lista se ve sin sesión (anon incluido).
--   El resto de las reglas (admin, nivel, compra suelta, cursos que heredan del padre) queda igual.
-- =============================================================================

alter table public.classes drop constraint classes_access_level_check;
alter table public.classes
  add constraint classes_access_level_check check (access_level in ('free', 'restricted', 'public'));

create or replace function public.can_access_class(p_class_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    public.is_admin()
    or exists (
      select 1
      from public.classes c
      left join public.classes p on p.id = c.course_id
      where c.id = p_class_id
        and c.is_published
        and c.video_status = 'ready'
        and (c.course_id is null or p.is_published)
        and (
          coalesce(p.access_level, c.access_level) = 'public'
          or (
            auth.uid() is not null
            and (
              coalesce(p.access_level, c.access_level) = 'free'
              or exists (
                select 1 from public.entitlements e
                where e.user_id = auth.uid()
                  and (e.expires_at is null or e.expires_at > now())
                  and (
                    (e.scope = 'all' and (e.tier is null or e.tier >= coalesce(p.min_tier, c.min_tier)))
                    or (e.scope = 'class' and e.class_id = coalesce(p.id, c.id))
                  )
              )
            )
          )
        )
    );
$$;

-- Quien no inició sesión (rol anon) también puede preguntar; solo recibe true para clases públicas.
grant execute on function public.can_access_class(uuid) to anon;

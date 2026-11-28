-- Acceso "pública": un video que se ve con o sin cuenta (p. ej. el de bienvenida). Lo demás queda como estaba.
-- Usuarios PROPIOS (b0..b1).
insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-4000-8000-0000000000b0', 'pub-user@test.dev', '{}'),
  ('00000000-0000-4000-8000-0000000000b1', 'pub-admin@test.dev', '{}');
update public.profiles set role = 'admin' where id = '00000000-0000-4000-8000-0000000000b1';

create table t.pubtest (name text primary key, id uuid);
grant all on t.pubtest to public;
create function t.pubid(n text) returns uuid language sql as $$ select id from t.pubtest where name = n $$;
grant execute on function t.pubid(text) to public;

do $$ declare pub uuid; frei uuid; rest uuid; draft uuid; pend uuid; course uuid; lesson uuid; begin
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published)
    values ('Bienvenida', 'public', 'ready', 'k/bienvenida', true) returning id into pub;
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published)
    values ('Gratis con cuenta', 'free', 'ready', 'k/free', true) returning id into frei;
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published, min_tier)
    values ('Restringida', 'restricted', 'ready', 'k/rest', true, 1) returning id into rest;
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published)
    values ('Pública sin publicar', 'public', 'ready', 'k/draft', false) returning id into draft;
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published)
    values ('Pública sin video listo', 'public', 'pending', 'k/pend', false) returning id into pend; -- la base no deja publicar sin video listo
  insert into public.classes (title, kind, access_level, video_status, is_published)
    values ('Curso público', 'course', 'public', 'ready', true) returning id into course;
  insert into public.classes (title, access_level, video_status, r2_object_key, is_published, course_id)
    values ('Video del curso público', 'restricted', 'ready', 'k/lesson', true, course) returning id into lesson;
  insert into t.pubtest values ('pub', pub), ('free', frei), ('rest', rest), ('draft', draft), ('pend', pend), ('lesson', lesson);

  -- La constraint admite 'public' y sigue rechazando valores raros
  begin
    insert into public.classes (title, access_level, video_status) values ('x', 'secreta', 'ready');
    raise exception 'debió fallar';
  exception when check_violation then null; end;

  -- Sin sesión (anon): ve SOLO la pública publicada y lista
  set local role anon;
  assert public.can_access_class(pub), 'sin cuenta se ve la clase pública';
  assert not public.can_access_class(frei), 'sin cuenta no se ve la gratis (pide cuenta)';
  assert not public.can_access_class(rest), 'sin cuenta no se ve la restringida';
  assert not public.can_access_class(draft), 'una pública sin publicar no se ve';
  assert not public.can_access_class(pend), 'una pública sin video listo no se ve';
  assert public.can_access_class(lesson), 'los videos de un curso público heredan el acceso público';
  assert not public.can_access_class(gen_random_uuid()), 'un id inexistente: false';
  reset role;

  -- Con cuenta sin compra: la pública y la gratis sí; la restringida no (igual que antes)
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000b0', true);
  set local role authenticated;
  assert public.can_access_class(pub), 'con cuenta también se ve la pública';
  assert public.can_access_class(frei), 'la gratis sigue viéndose con cuenta';
  assert not public.can_access_class(rest), 'la restringida sigue bloqueada sin compra';
  assert not public.can_access_class(draft), 'sin publicar sigue oculta';
  reset role;

  -- Admin: todo
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000b1', true);
  set local role authenticated;
  assert public.can_access_class(draft), 'el admin ve todo';
  reset role;
end $$;

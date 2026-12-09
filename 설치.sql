-- 학생 작품 전시관 서버 설치
-- 슈퍼베이스 SQL Editor에 통째로 붙여넣고 Run을 누르세요. 여러 번 실행해도 안전합니다.
create extension if not exists pgcrypto with schema extensions;

-- 1) 설정 한 줄: 작품 받기 켜기/끄기
create table if not exists public.settings (
  id int primary key default 1 check (id = 1),
  accepting boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.settings (id) values (1) on conflict do nothing;

-- 2) 선생님: 처음 로그인한 계정 하나가 선생님이 된다
create table if not exists public.teachers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- 3) 작품(전시에 보이는 정보만)
create table if not exists public.works (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  type text not null check (type in ('drawing','code')),
  title text not null check (char_length(title) between 1 and 60),
  author text not null check (char_length(author) between 1 and 20),
  klass text not null check (char_length(klass) between 1 and 20),
  about text not null default '' check (char_length(about) <= 500),
  url text check (url is null or url ~* '^https?://'),
  reason text not null default '',
  rev int not null default 1,
  files_in text not null default 'inbox' check (files_in in ('inbox','gallery')),
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

-- 4) 학생 정보(선생님만 읽음)
create table if not exists public.students (
  work_id uuid primary key references public.works(id) on delete cascade,
  klass text not null, no text, name text,
  key text not null,
  pin_hash text not null
);
create index if not exists students_key on public.students(key);

-- 5) 비밀번호 연속 실패 막기
create table if not exists public.pin_guard (
  key text primary key, fails int not null default 0, locked_until timestamptz
);

-- 잠금 규칙
alter table public.settings enable row level security;
alter table public.teachers enable row level security;
alter table public.works enable row level security;
alter table public.students enable row level security;
alter table public.pin_guard enable row level security;
revoke all on public.students, public.pin_guard, public.teachers from anon;

create or replace function public.is_teacher() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.teachers where user_id = auth.uid())
$$;

drop policy if exists settings_read on public.settings;
create policy settings_read on public.settings for select using (true);
drop policy if exists settings_teacher on public.settings;
create policy settings_teacher on public.settings for update to authenticated using (public.is_teacher()) with check (public.is_teacher());

drop policy if exists works_read on public.works;
create policy works_read on public.works for select using (status = 'approved' or public.is_teacher());
drop policy if exists works_teacher on public.works;
create policy works_teacher on public.works for all to authenticated using (public.is_teacher()) with check (public.is_teacher());

drop policy if exists students_teacher on public.students;
create policy students_teacher on public.students for all to authenticated using (public.is_teacher()) with check (public.is_teacher());
drop policy if exists teachers_self on public.teachers;
create policy teachers_self on public.teachers for select to authenticated using (user_id = auth.uid());

-- 도우미 함수
create or replace function public._key(p_klass text, p_no text, p_name text) returns text
language sql immutable as $$
  select lower(regexp_replace(coalesce(p_klass,''), '\s', '', 'g')) || '|' ||
         ltrim(regexp_replace(coalesce(p_no,''), '\s', '', 'g'), '0') || '|' ||
         regexp_replace(coalesce(p_name,''), '\s', '', 'g')
$$;

-- 학년·반 비교용: "2학년 3반", "2-3", "2 학년 3 반"을 모두 "2-3"으로 본다
create or replace function public._kkey(p text) returns text
language sql immutable as $$
  select case when coalesce(p, '') ~ '\d+\D+\d+'
    then ((regexp_match(p, '(\d+)\D+(\d+)'))[1]::int)::text || '-' || ((regexp_match(p, '(\d+)\D+(\d+)'))[2]::int)::text
    else lower(regexp_replace(coalesce(p, ''), '\s', '', 'g')) end
$$;

-- 비밀번호 연속 실패 막기: 같은 반 + 같은 인터넷 주소에서 8번 틀리면 5분 잠금
create or replace function public._guard_key(p_klass text) returns text
language sql stable as $$
  select 'k:' || public._kkey(p_klass) || '|' || coalesce(split_part(current_setting('request.headers', true)::json->>'x-forwarded-for', ',', 1), '')
$$;

create or replace function public._pin_locked(p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select locked_until > now() from public.pin_guard where key = p_key), false)
$$;

create or replace function public._pin_result(p_key text, p_ok boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_ok then
    delete from public.pin_guard where key = p_key;
  else
    insert into public.pin_guard (key, fails) values (p_key, 1)
    on conflict (key) do update set fails = public.pin_guard.fails + 1;
    update public.pin_guard set fails = 0, locked_until = now() + interval '5 minutes'
     where key = p_key and fails >= 8;
  end if;
end $$;

create or replace function public._pending_count(p_key text, p_except uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.works w join public.students s on s.work_id = w.id
   where s.key = p_key and w.status = 'pending' and w.id is distinct from p_except
$$;

-- 같은 반의 다른 학생이 이미 쓰는 비밀번호인가(학년·반+비밀번호만으로 내 작품을 찾으므로 겹치면 안 된다)
create or replace function public._pin_taken(p_klass text, p_pin text, p_key text) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from public.students s
    where public._kkey(s.klass) = public._kkey(p_klass) and s.key is distinct from p_key and s.pin_hash = crypt(p_pin, s.pin_hash))
$$;

-- 이 학년·반 + 비밀번호로 열리는 작품인가
create or replace function public._owns(p_id uuid, p_klass text, p_pin text) returns text
language sql stable security definer set search_path = public, extensions as $$
  select s.key from public.students s
   where s.work_id = p_id and public._kkey(s.klass) = public._kkey(p_klass) and s.pin_hash = crypt(p_pin, s.pin_hash)
$$;

-- 옛 모양(반·번호·이름·비밀번호) 함수는 지운다
drop function if exists public.my_works(text, text, text, text);
drop function if exists public.edit_work(uuid, text, text, text, text, text, text, text, text, text, boolean);
drop function if exists public.withdraw_work(uuid, text, text, text, text);

-- 학생: 올리기 (실명·번호는 선생님 확인용으로 받는다)
create or replace function public.submit_work(p_type text, p_title text, p_author text, p_klass text, p_about text, p_url text, p_no text, p_name text, p_pin text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare k text := public._key(p_klass, p_no, p_name); v_id uuid;
begin
  if not (select accepting from public.settings where id = 1) then return jsonb_build_object('ok', false, 'why', 'closed'); end if;
  if coalesce(p_pin, '') !~ '^\d{4}$' then return jsonb_build_object('ok', false, 'why', 'pin'); end if;
  if btrim(coalesce(p_no, '')) = '' or btrim(coalesce(p_name, '')) = '' then return jsonb_build_object('ok', false, 'why', 'who'); end if;
  if public._pending_count(k, null) >= 3 then return jsonb_build_object('ok', false, 'why', 'limit'); end if;
  if public._pin_taken(p_klass, p_pin, k) then return jsonb_build_object('ok', false, 'why', 'pintaken'); end if;
  insert into public.works (type, title, author, klass, about, url)
  values (p_type, btrim(p_title), btrim(p_author), btrim(p_klass), coalesce(p_about, ''), nullif(btrim(coalesce(p_url, '')), ''))
  returning id into v_id;
  insert into public.students (work_id, klass, no, name, key, pin_hash)
  values (v_id, btrim(p_klass), btrim(p_no), btrim(p_name), k, crypt(p_pin, gen_salt('bf', 8)));
  return jsonb_build_object('ok', true, 'id', v_id, 'rev', 1);
end $$;

-- 학생: 우리 반 작품 보기 (학년·반만. 상태·돌려받은 이유까지 보이고, 고치기·내리기는 비밀번호)
drop function if exists public.my_works(text, text);
create or replace function public.my_works(p_klass text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('ok', true, 'works', coalesce(jsonb_agg(jsonb_build_object('id', w.id, 'type', w.type, 'title', w.title, 'author', w.author,
           'klass', w.klass, 'about', w.about, 'url', w.url, 'status', w.status, 'reason', w.reason,
           'rev', w.rev, 'files_in', w.files_in, 'submitted_at', w.submitted_at) order by w.submitted_at desc), '[]'::jsonb))
    from public.works w join public.students s on s.work_id = w.id
   where public._kkey(s.klass) = public._kkey(p_klass)
$$;

-- 학생: 고치기·내리기 전에 이 작품의 비밀번호가 맞는지
create or replace function public.check_work_pin(p_id uuid, p_klass text, p_pin text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare g text := public._guard_key(p_klass); k text;
begin
  if public._pin_locked(g) then return jsonb_build_object('ok', false, 'why', 'locked'); end if;
  k := public._owns(p_id, p_klass, p_pin);
  perform public._pin_result(g, k is not null);
  if k is null then return jsonb_build_object('ok', false, 'why', 'nomatch'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- 학생: 고쳐 다시 내기 (p_new_file이면 판 번호를 올리고 새 파일을 받는다)
create or replace function public.edit_work(p_id uuid, p_klass text, p_pin text,
  p_title text, p_author text, p_about text, p_url text, p_new_file boolean)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare g text := public._guard_key(p_klass); k text; v_rev int;
begin
  if not (select accepting from public.settings where id = 1) then return jsonb_build_object('ok', false, 'why', 'closed'); end if;
  if public._pin_locked(g) then return jsonb_build_object('ok', false, 'why', 'locked'); end if;
  k := public._owns(p_id, p_klass, p_pin);
  perform public._pin_result(g, k is not null);
  if k is null then return jsonb_build_object('ok', false, 'why', 'nomatch'); end if;
  if public._pending_count(k, p_id) >= 3 then return jsonb_build_object('ok', false, 'why', 'limit'); end if;
  update public.works set title = btrim(p_title), author = btrim(p_author),
         about = coalesce(p_about, ''), url = nullif(btrim(coalesce(p_url, '')), ''),
         status = 'pending', reason = '', reviewed_at = null, submitted_at = now(),
         rev = rev + (case when p_new_file then 1 else 0 end),
         files_in = (case when p_new_file then 'inbox' else files_in end)
   where id = p_id returning rev into v_rev;
  return jsonb_build_object('ok', true, 'id', p_id, 'rev', v_rev);
end $$;

-- 학생: 내 작품 내리기
create or replace function public.withdraw_work(p_id uuid, p_klass text, p_pin text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare g text := public._guard_key(p_klass); k text;
begin
  if public._pin_locked(g) then return jsonb_build_object('ok', false, 'why', 'locked'); end if;
  k := public._owns(p_id, p_klass, p_pin);
  perform public._pin_result(g, k is not null);
  if k is null then return jsonb_build_object('ok', false, 'why', 'nomatch'); end if;
  delete from public.works where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

-- 선생님: 처음 로그인하면 선생님 자리 차지(이미 있으면 아무 일 없음)
create or replace function public.claim_teacher() returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return false; end if;
  if not exists (select 1 from public.teachers) then insert into public.teachers (user_id) values (auth.uid()); end if;
  return public.is_teacher();
end $$;

create or replace function public.storage_usage() returns bigint
language plpgsql stable security definer set search_path = public, storage as $$
begin
  if not public.is_teacher() then return null; end if;
  return (select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects where bucket_id in ('inbox','gallery'));
end $$;

create or replace function public.purge_names() returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_teacher() then raise exception 'teacher only'; end if;
  update public.students set no = null, name = null, key = 'erased|' || work_id;
end $$;

create or replace function public.reset_pin(p_id uuid, p_pin text) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not public.is_teacher() then raise exception 'teacher only'; end if;
  if coalesce(p_pin, '') !~ '^\d{4}$' then raise exception 'pin must be 4 digits'; end if;
  if public._pin_taken((select klass from public.students where work_id = p_id), p_pin, (select key from public.students where work_id = p_id)) then
    raise exception 'pin taken in class' using hint = 'pintaken';
  end if;
  update public.students set pin_hash = crypt(p_pin, gen_salt('bf', 8)) where work_id = p_id;
  delete from public.pin_guard where key like 'k:' || public._kkey((select klass from public.students where work_id = p_id)) || '|%';
end $$;

-- 올리기 허락 확인(보관 칸 규칙에서 씀): 받는 중 + 30분 안에 만든 대기 작품의 지금 판 경로만
create or replace function public.can_upload(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select (select accepting from public.settings where id = 1) and exists (
    select 1 from public.works w
     where w.id::text = split_part(p_name, '/', 1) and w.status = 'pending' and w.files_in = 'inbox'
       and w.submitted_at > now() - interval '30 minutes'
       and split_part(p_name, '/', 2) in ('r' || w.rev || '-thumb.jpg', 'r' || w.rev || '-full.jpg', 'r' || w.rev || '-work.txt'))
$$;

-- 함수 실행 권한: 슈퍼베이스 기본 권한까지 모두 거둔 뒤 필요한 것만 준다(_로 시작하는 내부 함수는 아무에게도 안 줌)
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.submit_work(text,text,text,text,text,text,text,text,text),
  public.my_works(text), public.check_work_pin(uuid,text,text),
  public.edit_work(uuid,text,text,text,text,text,text,boolean),
  public.withdraw_work(uuid,text,text),
  public.can_upload(text), public.is_teacher() to anon, authenticated;
grant execute on function public.claim_teacher(), public.storage_usage(), public.purge_names(), public.reset_pin(uuid,text) to authenticated;

-- 보관 칸: 대기함(잠김) · 전시실(공개)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('inbox', 'inbox', false, 5242880, array['image/jpeg','text/plain']),
  ('gallery', 'gallery', true, 5242880, array['image/jpeg','text/plain'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists inbox_put on storage.objects;
create policy inbox_put on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'inbox' and public.can_upload(name));
drop policy if exists files_teacher on storage.objects;
create policy files_teacher on storage.objects for all to authenticated
  using (bucket_id in ('inbox','gallery') and public.is_teacher())
  with check (bucket_id in ('inbox','gallery') and public.is_teacher());

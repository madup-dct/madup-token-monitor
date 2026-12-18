-- 0028_inquiry_log.sql: 문의하기 저장 — 본문·화면·버전·이미지 경로와 처리 상태, 사용자별 횟수 제한(10분 5건)·중복 방지
--
-- 앱 → Edge Function `inquiry`(supabase/functions/inquiry)가 사용자 JWT 로 아래 RPC 를 부른다(auth.uid() 로 본인 행만).
-- 이미지는 비공개 버킷 `inquiry-images` 에 함수가 service 키로만 올린다. storage.objects 정책은 두지 않는다
-- (앱 사용자·anon 은 업로드·읽기·목록 모두 불가).
-- 이름·이메일은 저장하지 않는다. 필요하면 운영자가 user_id → profiles 로 조회한다.
-- 서아·지희는 Edge Function `inquiry-feed`(범위 키, service 키는 함수 안에만)로 읽고 상태를 바꾼다.
-- 계약: docs/SUPABASE_SETUP.md 10·11절
--
-- 상태: pending(접수 중) → new → triaged → assigned → done / held
-- 흐름: take_inquiry_slot(request_id) → 이미지 업로드 → finish_inquiry(...) / 실패 시 release_inquiry_slot(id)
--   - 같은 사용자·같은 request_id 가 이미 접수됨(pending 아님) → 'duplicate'(저장된 결과 반환, 다시 저장하지 않음)
--   - 같은 request_id 가 pending 이고 2분 이내 → 'in_progress'(409)
--   - pending 이 2분 넘게 남아 있으면(함수가 중간에 죽음) 그 행을 이어받는다
--   - 최근 10분 행이 5개 이상 → 'rate_limited'(429, retry_after 초)
-- 보존: 0027 과 같은 컷오프(이번 달 + 직전 2개월) 이전의 done/held 행, 1일 넘은 pending 행을 지운다.
--   이미지 파일은 SQL 로 지울 수 없어(storage.protect_delete 트리거) `inquiry-feed` 의 purge 가
--   Storage API 로 먼저 지우고 purge_inquiry_rows 로 행을 지운다.

-- ============================================================
-- 1) 테이블
-- ============================================================
create table inquiry_log (
  id                 bigint generated always as identity primary key,
  user_id            uuid not null references profiles on delete cascade,
  request_id         uuid not null,
  status             text not null default 'pending'
                     check (status in ('pending', 'new', 'triaged', 'assigned', 'done', 'held')),
  message            text check (message is null or char_length(message) between 1 and 2000),
  screen             text check (screen is null or screen in (
                       'dashboard', 'team', 'company', 'team_manage', 'admin',
                       'limits', 'user_detail', 'settings', 'other')),
  app_version        text check (app_version is null
                       or app_version ~ '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,20})?$'),
  image_paths        text[] not null default '{}' check (cardinality(image_paths) <= 3),
  attachments_failed smallint not null default 0 check (attachments_failed between 0 and 3),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (user_id, request_id),
  -- 접수가 끝난 행은 본문·화면·버전이 있어야 한다
  check (status = 'pending' or (message is not null and screen is not null and app_version is not null)),
  check (cardinality(image_paths) + attachments_failed <= 3)
);

create index inquiry_log_user_created_idx on inquiry_log (user_id, created_at desc);

-- 앱(anon/authenticated)은 테이블을 직접 읽거나 쓰지 못한다. 아래 security definer RPC 로만 접근.
-- Supabase 기본 권한(default privileges)이 anon/authenticated 에 테이블·시퀀스 권한을 주므로 명시적으로 회수한다.
alter table inquiry_log enable row level security;
revoke all on table inquiry_log from public, anon, authenticated;
revoke all on sequence inquiry_log_id_seq from public, anon, authenticated;

-- ============================================================
-- 2) 이미지 버킷 — 비공개, 장당 2MiB, PNG/JPEG. storage.objects 정책 없음(service 키만 접근)
-- ============================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('inquiry-images', 'inquiry-images', false, 2097152, array['image/png', 'image/jpeg'])
on conflict (id) do nothing;

-- ============================================================
-- 3) 칸 잡기 — 횟수 판정과 행 추가를 사용자별 잠금 안에서 한 번에 한다(동시 요청이 6건째를 통과하지 못하게)
-- ============================================================
create or replace function take_inquiry_slot(p_request_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  uid        uuid := auth.uid();
  win        constant interval := interval '10 minutes';
  lim        constant int := 5;
  stale      constant interval := interval '2 minutes';
  existing   inquiry_log%rowtype;
  new_id     bigint;
  recent     int;
  oldest     timestamptz;
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_request_id is null then
    raise exception 'request_id required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('inquiry_log:' || uid::text, 0));

  select * into existing from inquiry_log where user_id = uid and request_id = p_request_id;
  if found then
    if existing.status <> 'pending' then
      return jsonb_build_object(
        'outcome', 'duplicate',
        'id', existing.id,
        'attachments_attached', cardinality(existing.image_paths),
        'attachments_failed', existing.attachments_failed
      );
    end if;
    if existing.updated_at > now() - stale then
      return jsonb_build_object(
        'outcome', 'in_progress',
        'id', existing.id,
        'retry_after', greatest(1, ceil(extract(epoch from (existing.updated_at + stale - now()))))::int
      );
    end if;
    -- 처리 중 표시가 오래됨 → 이어받는다. 이 행은 이미 횟수에 들어가 있다.
    update inquiry_log set updated_at = now() where id = existing.id;
    return jsonb_build_object('outcome', 'ok', 'id', existing.id);
  end if;

  select count(*), min(created_at) into recent, oldest
  from inquiry_log
  where user_id = uid and created_at > now() - win;

  if recent >= lim then
    return jsonb_build_object(
      'outcome', 'rate_limited',
      'retry_after', greatest(1, ceil(extract(epoch from (oldest + win - now()))))::int
    );
  end if;

  insert into inquiry_log (user_id, request_id) values (uid, p_request_id) returning id into new_id;
  return jsonb_build_object('outcome', 'ok', 'id', new_id);
end;
$$;

-- ============================================================
-- 4) 접수 완료 — 본인 pending 행만 new 로. 사용자가 함수를 거치지 않고 PostgREST 로 직접 불러도
--    같은 검증을 받도록 값을 여기서 다시 검사한다(트리거 없음)
-- ============================================================
create or replace function finish_inquiry(
  p_id bigint,
  p_message text,
  p_screen text,
  p_app_version text,
  p_image_paths text[],
  p_failed int
)
returns boolean
language plpgsql security definer
set search_path = public
as $$
declare
  uid   uuid := auth.uid();
  paths text[] := coalesce(p_image_paths, '{}');
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_message is null or btrim(p_message) = '' or char_length(p_message) > 2000 then
    raise exception 'invalid message' using errcode = '22023';
  end if;
  if p_screen is null or p_screen not in (
       'dashboard', 'team', 'company', 'team_manage', 'admin',
       'limits', 'user_detail', 'settings', 'other') then
    raise exception 'invalid screen' using errcode = '22023';
  end if;
  if p_app_version is null or p_app_version !~ '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,20})?$' then
    raise exception 'invalid app_version' using errcode = '22023';
  end if;
  if p_failed is null or p_failed < 0 or cardinality(paths) + p_failed > 3 then
    raise exception 'invalid image count' using errcode = '22023';
  end if;
  -- 이미지 경로는 이 문의 id 폴더의 1~3번 PNG/JPEG 만, 번호 중복 없이
  if exists (
       select 1 from unnest(paths) as p
        where p is null or p !~ ('^' || p_id::text || '/[1-3]\.(png|jpg)$')
     )
     or (select count(distinct split_part(p, '.', 1)) from unnest(paths) as p) <> cardinality(paths) then
    raise exception 'invalid image path' using errcode = '22023';
  end if;

  update inquiry_log
     set status = 'new',
         message = p_message,
         screen = p_screen,
         app_version = p_app_version,
         image_paths = paths,
         attachments_failed = p_failed,
         updated_at = now()
   where id = p_id and user_id = uid and status = 'pending';
  return found;
end;
$$;

-- ============================================================
-- 5) 칸 돌려주기 — 저장 실패 시. 본인 pending 행만 지운다(접수된 행은 지우지 않는다)
-- ============================================================
create or replace function release_inquiry_slot(p_id bigint)
returns boolean
language plpgsql security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  delete from inquiry_log where id = p_id and user_id = uid and status = 'pending';
  return found;
end;
$$;

-- 함수 EXECUTE 는 기본이 PUBLIC(+ Supabase 기본 권한으로 anon)이라 회수하고 로그인 사용자에게만 준다.
revoke all on function take_inquiry_slot(uuid) from public, anon;
revoke all on function finish_inquiry(bigint, text, text, text, text[], int) from public, anon;
revoke all on function release_inquiry_slot(bigint) from public, anon;
grant execute on function take_inquiry_slot(uuid) to authenticated;
grant execute on function finish_inquiry(bigint, text, text, text, text[], int) to authenticated;
grant execute on function release_inquiry_slot(bigint) to authenticated;

-- ============================================================
-- 6) 보존 — inquiry-feed(service 키)만 부른다. 이미지는 함수가 Storage API 로 먼저 지운다
-- ============================================================
-- 지울 후보: 컷오프(0027 retention_cutoff_date, KST) 이전 done/held, 1일 넘게 남은 pending. 한 번에 최대 50행
create or replace function inquiry_purge_candidates(p_limit int)
returns setof bigint
language sql stable security definer
set search_path = public
as $$
  select id
    from inquiry_log
   where (status in ('done', 'held')
          and created_at < timezone('Asia/Seoul', retention_cutoff_date()::timestamp))
      or (status = 'pending' and updated_at < now() - interval '1 day')
   order by id
   limit least(greatest(coalesce(p_limit, 50), 1), 50)
$$;

-- 행 삭제. 후보를 뽑은 뒤 상태가 바뀐 행(예: pending 이어받기)은 같은 조건으로 다시 걸러 지우지 않는다
create or replace function purge_inquiry_rows(p_ids bigint[])
returns setof bigint
language sql volatile security definer
set search_path = public
as $$
  delete from inquiry_log
   where id = any(coalesce(p_ids, '{}'))
     and ((status in ('done', 'held')
           and created_at < timezone('Asia/Seoul', retention_cutoff_date()::timestamp))
       or (status = 'pending' and updated_at < now() - interval '1 day'))
  returning id
$$;

revoke all on function inquiry_purge_candidates(int) from public, anon, authenticated;
revoke all on function purge_inquiry_rows(bigint[]) from public, anon, authenticated;
grant execute on function inquiry_purge_candidates(int) to service_role;
grant execute on function purge_inquiry_rows(bigint[]) to service_role;

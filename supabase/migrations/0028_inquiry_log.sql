-- 0028_inquiry_log.sql: 문의하기 접수 기록 — 사용자별 횟수 제한(10분 5건)과 같은 문의 재전송 중복 방지
--
-- Edge Function `inquiry`(supabase/functions/inquiry)가 사용자 JWT 로 아래 RPC 만 호출한다(service_role 미사용).
-- 문의 본문·이미지·이름은 저장하지 않는다. 슬랙 메시지 위치(slack_ts)와 붙은 이미지 수만 남긴다.
-- 계약: .omc/features/inquiry/API.md (4·7절)
--
-- 흐름: take_inquiry_slot(request_id) → 슬랙 게시 → finish_inquiry(...) / 실패 시 release_inquiry_slot(id)
--   - 같은 사용자·같은 request_id 가 이미 posted → 'duplicate'(저장된 결과 반환, 다시 게시하지 않음)
--   - 같은 request_id 가 pending 이고 2분 이내 → 'in_progress'(409)
--   - pending 이 2분 넘게 남아 있으면(함수가 중간에 죽음) 그 행을 이어받는다
--   - 최근 10분 행이 5개 이상 → 'rate_limited'(429, retry_after 초)

-- ============================================================
-- 1) 테이블
-- ============================================================
create table inquiry_log (
  id                   bigint generated always as identity primary key,
  user_id              uuid not null references profiles on delete cascade,
  request_id           uuid not null,
  status               text not null default 'pending' check (status in ('pending', 'posted')),
  slack_ts             text check (slack_ts is null or length(slack_ts) <= 64),
  attachments_attached smallint not null default 0 check (attachments_attached between 0 and 3),
  attachments_failed   smallint not null default 0 check (attachments_failed between 0 and 3),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (user_id, request_id)
);

create index inquiry_log_user_created_idx on inquiry_log (user_id, created_at desc);

-- 앱(anon/authenticated)은 테이블을 직접 읽거나 쓰지 못한다. 아래 security definer RPC 로만 접근.
-- Supabase 기본 권한(default privileges)이 anon/authenticated 에 테이블·시퀀스 권한을 주므로 명시적으로 회수한다.
alter table inquiry_log enable row level security;
revoke all on table inquiry_log from public, anon, authenticated;
revoke all on sequence inquiry_log_id_seq from public, anon, authenticated;

-- ============================================================
-- 2) 칸 잡기 — 횟수 판정과 행 추가를 사용자별 잠금 안에서 한 번에 한다(동시 요청이 6건째를 통과하지 못하게)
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
    if existing.status = 'posted' then
      return jsonb_build_object(
        'outcome', 'duplicate',
        'id', existing.id,
        'attachments_attached', existing.attachments_attached,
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
-- 3) 접수 완료 기록 — 본인 pending 행만
-- ============================================================
create or replace function finish_inquiry(p_id bigint, p_slack_ts text, p_attached int, p_failed int)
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
  update inquiry_log
     set status = 'posted',
         slack_ts = p_slack_ts,
         attachments_attached = p_attached,
         attachments_failed = p_failed,
         updated_at = now()
   where id = p_id and user_id = uid and status = 'pending';
  return found;
end;
$$;

-- ============================================================
-- 4) 칸 돌려주기 — 게시 실패 시. 본인 pending 행만 지운다(posted 는 지우지 않는다)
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
revoke all on function finish_inquiry(bigint, text, int, int) from public, anon;
revoke all on function release_inquiry_slot(bigint) from public, anon;
grant execute on function take_inquiry_slot(uuid) to authenticated;
grant execute on function finish_inquiry(bigint, text, int, int) to authenticated;
grant execute on function release_inquiry_slot(bigint) to authenticated;

-- ============================================================
-- 5) 보존 — 0027 과 같은 컷오프(이번 달 + 직전 2개월) 이전 행 삭제
-- ============================================================
create or replace function purge_old_inquiry_log()
returns bigint
language plpgsql security definer
set search_path = public
as $$
declare
  n bigint;
begin
  delete from inquiry_log
   where created_at < timezone('Asia/Seoul', retention_cutoff_date()::timestamp);
  get diagnostics n = row_count;
  return n;
end;
$$;

-- 전 사용자 행을 지우므로 pg_cron(postgres)과 DB 관리자만 호출한다.
revoke all on function purge_old_inquiry_log() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('purge-old-inquiry-log', '20 15 * * *', 'select purge_old_inquiry_log()');
    raise notice 'pg_cron 스케줄 등록: purge-old-inquiry-log (매일 15:20 UTC = 00:20 KST)';
  else
    raise notice 'pg_cron 미설치 — purge_old_inquiry_log() 자동 스케줄을 건너뛴다. 확장 활성화 후 이 do 블록 재실행 필요.';
  end if;
end $$;

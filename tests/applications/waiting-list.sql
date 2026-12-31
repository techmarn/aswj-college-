-- Run only on a disposable migrated database with psql -v ON_ERROR_STOP=1.
begin;
set local plpgsql.check_asserts = on;

insert into auth.users (id,email,email_confirmed_at)
select ('10000000-0000-4000-8000-00000000000'||i)::uuid, 'queue'||i||'@example.test', now()
from generate_series(0,5) i;
insert into public.classes (id,name,capacity,registration_enabled) values
  ('20000000-0000-4000-8000-000000000001','Test queue',2,true),
  ('20000000-0000-4000-8000-000000000002','Other queue',5,true);
insert into public.applications (id,student_id,class_id,submitted_at,admin_notes)
select ('30000000-0000-4000-8000-00000000000'||i)::uuid,
       ('10000000-0000-4000-8000-00000000000'||i)::uuid,
       ('20000000-0000-4000-8000-00000000000'||case when i=5 then 2 else 1 end)::uuid,
       now() + i * interval '1 minute', 'note '||i
from generate_series(1,5) i;

set local role authenticated;
set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000001","app_metadata":{"role":"student"}}';
do $$
begin
  assert not exists(select 1 from public.admin_waiting_list_summary());
  perform public.admin_process_waiting_list(array['30000000-0000-4000-8000-000000000001']::uuid[],'waitlisted');
  assert false, 'Student changed a queue';
exception when insufficient_privilege then null;
end $$;

set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000000","app_metadata":{"role":"admin"}}';
do $$
declare
  q uuid := '20000000-0000-4000-8000-000000000001';
  a uuid := '30000000-0000-4000-8000-000000000001';
  b uuid := '30000000-0000-4000-8000-000000000002';
  c uuid := '30000000-0000-4000-8000-000000000003';
  d uuid := '30000000-0000-4000-8000-000000000004';
  e uuid := '30000000-0000-4000-8000-000000000005';
begin
  begin
    perform public.admin_decide_application(a,'declined');
    assert false, 'A stale client could still decline';
  exception when raise_exception then null;
  end;
  assert public.admin_process_waiting_list(array[d,b,e,c],'waitlisted')=4;
  assert public.admin_process_waiting_list(array[a],'waitlisted','reviewed')=1;
  assert (select array_agg(id order by waitlist_position) from public.applications where class_id=q)=array[a,b,c,d];
  assert (select waitlist_position from public.applications where id=e)=1;
  assert (select waiting=4 and occupied=0 and pending=0 from public.admin_waiting_list_summary() where class_id=q);
  assert (select admin_notes from public.get_application_admin_notes(array[b]))='note 2';
  assert (select admin_notes from public.get_application_admin_notes(array[a]))='reviewed';
  assert public.admin_process_waiting_list(array[b],'accepted')=1;
  begin
    perform public.admin_process_waiting_list(array[b],'waitlisted');
    assert false, 'Stale decision withdrew an accepted student';
  exception when sqlstate 'P1001' then null;
  end;
  begin
    perform public.admin_process_waiting_list(array[a,c],'accepted');
    assert false, 'Over-capacity batch accepted';
  exception when raise_exception then
    assert sqlerrm like '%full%';
  end;
  assert (select waiting=3 and occupied=1 from public.admin_waiting_list_summary() where class_id=q);
  assert (select waitlist_position from public.applications where id=c)=2;
  assert public.admin_delete_applications(array[a])=1;
  assert (select waitlist_position from public.applications where id=c)=1;
  assert public.admin_process_waiting_list(array[c],'accepted')=1;
  assert (select waiting=1 and occupied=2 from public.admin_waiting_list_summary() where class_id=q);
  assert (select waitlist_position from public.applications where id=d)=1;
  assert (select waitlist_position from public.applications where id=e)=1;
  update public.enrolments set status='suspended', suspended_at=now() where application_id=b;
  assert (select occupied=2 from public.admin_waiting_list_summary() where class_id=q);
  update public.classes set capacity=3 where id=q;
  assert public.admin_process_waiting_list(array[d,e],'accepted')=2;
  assert (select waiting=0 and occupied=3 from public.admin_waiting_list_summary() where class_id=q);
end $$;
reset role;
do $$
begin
  assert (select count(*) from public.notifications where template_key='application_waitlisted')=5;
  assert (select count(*) from private.email_deliveries where template_key='application_waitlisted')=5;
  assert (select template_payload->>'waitlist_position' from private.email_deliveries
          where template_key='application_waitlisted' and application_id='30000000-0000-4000-8000-000000000001')='1';
  assert (select count(*) from private.email_deliveries where template_key='application_accepted')=4;
  assert not exists(select 1 from private.email_deliveries where template_key='application_declined');
  assert (select count(*) from public.enrolments where status='enrolled')=3;
end $$;
rollback;

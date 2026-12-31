-- Use psql -v ON_ERROR_STOP=1 on a disposable migrated database.
begin;
set local plpgsql.check_asserts = on;

insert into auth.users (id, email, email_confirmed_at) values
  ('10000000-0000-4000-8000-000000000001', 'application-admin@example.test', now()),
  ('10000000-0000-4000-8000-000000000002', 'applicant@example.test', now());

insert into public.classes (id, name, capacity, registration_enabled)
select ('20000000-0000-4000-8000-00000000000' || i)::uuid, 'Test ' || i, 12, true
from generate_series(1, 4) i;

insert into public.applications (id, student_id, class_id, status, waitlist_position)
select ('30000000-0000-4000-8000-00000000000' || i)::uuid,
       '10000000-0000-4000-8000-000000000002',
       ('20000000-0000-4000-8000-00000000000' || i)::uuid,
       state::public.application_status, case when state = 'waitlisted' then 1 end
from unnest(array['pending', 'accepted', 'waitlisted', 'declined']) with ordinality as t(state, i);
insert into public.enrolments (application_id, student_id, class_id)
select id, student_id, class_id from public.applications
where id = '30000000-0000-4000-8000-000000000002';

-- An in-flight message must stop the entire batch, even for a valid admin.
savepoint sending;
update private.email_deliveries
set dispatch_status = 'processing', lease_worker_id = gen_random_uuid(),
    lease_expires_at = now() + interval '2 minutes'
where application_id = '30000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000001","app_metadata":{"role":"admin"}}';
do $$
begin
  perform public.admin_delete_applications(array[
    '30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000004'
  ]::uuid[]);
  assert false, 'Deletion allowed while an email was being sent';
exception when lock_not_available then null;
end $$;
rollback to sending;

set local role authenticated;
set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000002","app_metadata":{"role":"student"}}';
do $$
begin
  perform public.admin_delete_applications(array['30000000-0000-4000-8000-000000000001']::uuid[]);
  raise exception 'Student was allowed to delete';
exception when insufficient_privilege then null;
end $$;

set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000001","app_metadata":{"role":"admin"}}';
do $$
declare
  pending_id uuid := '30000000-0000-4000-8000-000000000001';
  accepted_id uuid := '30000000-0000-4000-8000-000000000002';
  waitlisted_id uuid := '30000000-0000-4000-8000-000000000003';
  declined_id uuid := '30000000-0000-4000-8000-000000000004';
begin
  begin
    perform public.admin_delete_applications(array[pending_id, accepted_id]);
    assert false, 'Accepted application could be deleted';
  exception when raise_exception then null;
  end;
  assert (select count(*) from public.applications where id in (pending_id, accepted_id)) = 2;
  assert public.admin_delete_applications(array[pending_id, waitlisted_id]) = 2;
  assert public.admin_delete_applications(array[declined_id]) = 1;
  assert not exists (select 1 from public.applications where id in (pending_id, waitlisted_id, declined_id));
  assert exists (select 1 from public.enrolments where application_id = accepted_id and status = 'enrolled');
  begin
    perform public.admin_decide_application(pending_id, 'accepted');
    assert false, 'A stale review accepted a deleted application';
  exception when raise_exception then null;
  end;
end $$;

reset role;
do $$
begin
  assert (select count(*) from public.audit_log where action = 'application_deleted'
          and actor_id = '10000000-0000-4000-8000-000000000001') = 3;
  assert (select count(*) from private.email_deliveries
          where student_id = '10000000-0000-4000-8000-000000000002'
          and template_key = 'application_received' and dispatch_status = 'blocked'
          and last_error_code = 'superseded') = 3;
  assert not exists (select 1 from public.notifications
                     where student_id = '10000000-0000-4000-8000-000000000002');
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"10000000-0000-4000-8000-000000000002","app_metadata":{"role":"student"}}';
do $$
declare
  result_row record;
begin
  assert (select count(*) from public.applications) = 1, 'Deleted applications visible to student';
  for i in 1..2 loop
    select * into result_row from public.student_submit_class_application(
      '20000000-0000-4000-8000-000000000001', 'Example', 'Student', '2000-01-01', '0400000000',
      p_privacy_notice_version => '2026-08-14'
    );
    assert result_row.result = (case when i = 1 then 'created' else 'already_exists' end);
    assert result_row.application_id <> '30000000-0000-4000-8000-000000000001';
  end loop;
  assert (select count(*) from public.applications where status = 'pending') = 1;
end $$;

-- A fresh external response can reapply too, without reviving the deleted row.
reset role;
insert into public.external_form_course_mappings (provider, external_course_name, class_id)
values ('microsoft_forms', 'Test application deletion', '20000000-0000-4000-8000-000000000003');
do $$
declare
  form_id uuid;
  result_row record;
  fresh_application_id uuid;
begin
  for i in 1..2 loop
    insert into public.external_form_submissions
      (provider, external_form_id, external_response_id, payload, normalized_email, selected_course)
    values ('microsoft_forms', 'test-reapply', 'test-response-' || i, '{}',
            'applicant@example.test', 'Test application deletion')
    returning id into form_id;
    select * into result_row from public.process_external_form_submission(form_id);
    if i = 1 then
      assert result_row.result_code = 'application_created';
      fresh_application_id := result_row.result_application_id;
      assert fresh_application_id <> '30000000-0000-4000-8000-000000000003';
    else
      assert result_row.result_code = 'duplicate_application';
      assert result_row.result_application_id = fresh_application_id;
    end if;
  end loop;
end $$;
rollback;

import { requireAdmin } from '../../../lib/supabase/server';
import type { ApplicationAdminRow } from './ApplicationsClient';

type AdminClient = Awaited<ReturnType<typeof requireAdmin>>['supabase'];

type ClassCounts = {
  class_id: string;
  class_name: string;
  term: string | null;
  active: boolean;
  capacity: number;
  occupied: number;
  waiting: number;
  pending: number;
};

export async function getClassQueues(supabase: AdminClient) {
  const { data, error } = await supabase.rpc('admin_waiting_list_summary');
  if (error) throw error;
  return ((data ?? []) as ClassCounts[]).map(row => ({
    id: row.class_id,
    label: [row.class_name, row.term].filter(Boolean).join(' — '),
    active: row.active,
    capacity: row.capacity,
    occupied: row.occupied,
    available: row.active ? Math.max(0, row.capacity - row.occupied) : 0,
    waiting: row.waiting,
    pending: row.pending,
  }));
}

export type ClassQueue = Awaited<ReturnType<typeof getClassQueues>>[number];

export async function getApplicationRows(
  supabase: AdminClient, classes: ClassQueue[], classId?: string, waitingOnly = false
) {
  const byId = new Map(classes.map(c => [c.id, c]));
  if (waitingOnly && !classId) throw new Error('Select a class.');
  const rows: ApplicationAdminRow[] = [];
  // Fetch each page in a stable order. A long queue must not disappear behind
  // the newest 500 applications across the college.
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    let request = supabase.from('applications')
      .select(`
        id,
        status,
        waitlist_position,
        source,
        external_response_id,
        submitted_at,
        reviewed_at,
        profiles!applications_student_id_fkey(
          id,
          first_name,
          last_name,
          email,
          mobile,
          date_of_birth,
          emergency_contact_name,
          emergency_contact_mobile
        ),
        class_id
      `);
    if (classId) request = request.eq('class_id', classId);
    if (waitingOnly) request = request.eq('status', 'waitlisted').order('waitlist_position');
    const { data, error } = await request.order('submitted_at', { ascending: false })
      .order('id').range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!data?.length) break;

    const applicationIds = (data ?? []).map((row: any) => row.id);
    const noteResult = applicationIds.length
      ? await supabase.rpc('get_application_admin_notes', {
          p_application_ids: applicationIds,
        })
      : { data: [], error: null };

    if (noteResult.error) throw noteResult.error;
    const notes = new Map<string, string>(
      (noteResult.data ?? []).map((row: any): [string, string] => [
        String(row.application_id),
        String(row.admin_notes ?? ''),
      ])
    );

    for (const row of data as any[]) {
      const course = byId.get(row.class_id);
      rows.push({
        id: row.id,
        studentId: row.profiles?.id ?? '',
        name: `${row.profiles?.first_name ?? ''} ${row.profiles?.last_name ?? ''}`.trim() || 'Unnamed applicant',
        firstName: row.profiles?.first_name ?? '',
        lastName: row.profiles?.last_name ?? '',
        email: row.profiles?.email ?? '',
        mobile: row.profiles?.mobile ?? '',
        dateOfBirth: row.profiles?.date_of_birth ?? null,
        emergencyContactName: row.profiles?.emergency_contact_name ?? '',
        emergencyContactMobile: row.profiles?.emergency_contact_mobile ?? '',
        classId: row.class_id,
        className: course?.label ?? 'Unknown class',
        classCapacity: course?.capacity ?? 0,
        classEnrolled: course?.occupied ?? 0,
        classActive: course?.active ?? false,
        status: row.status,
        waitlistPosition: row.waitlist_position,
        source: row.source ?? 'portal',
        externalResponseId: row.external_response_id ?? '',
        submittedAt: row.submitted_at,
        reviewedAt: row.reviewed_at,
        adminNotes: notes.get(row.id) ?? '',
      });
    }
    if (data.length < pageSize) break;
  }
  return rows;
}

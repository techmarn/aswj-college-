'use server';

import { revalidatePath } from 'next/cache';
import { scheduleImmediateEmailDelivery } from '../../../lib/email/immediate';
import { requireAdmin } from '../../../lib/supabase/server';
import { normalizeBulkIds } from '../../../lib/bulk-actions';

export type ApplicationDecision = 'accepted' | 'waitlisted';

export type ApplicationRegistrationDetails = {
  applicationId: string;
  studentFirstName: string;
  studentLastName: string;
  dateOfBirth: string;
  emailAddress: string;
  phoneNumber: string;
  guardianFullName: string | null;
  guardianPhoneNumber: string | null;
  medicalLearningAllergyNotes: string | null;
  previousStudies: string | null;
  whatsappOptIn: boolean;
  privacyNoticeVersion: string;
  consentedAt: string;
};

function refreshApplicationViews() {
  revalidatePath('/admin/applications');
  revalidatePath('/admin/waiting-list');
  revalidatePath('/admin');
  revalidatePath('/admin/students');
  revalidatePath('/admin/classes');
  revalidatePath('/student');
}

export async function getApplicationRegistrationDetails(
  applicationId: string
): Promise<ApplicationRegistrationDetails | null> {
  const { supabase } = await requireAdmin();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(applicationId)) {
    throw new Error('Application not found.');
  }

  const { data, error } = await supabase
    .rpc('get_application_registration_details', {
      p_application_id: applicationId,
    })
    .maybeSingle();

  if (error) throw new Error('Registration details could not be loaded.');
  if (!data) return null;
  const row = data as Record<string, unknown>;

  return {
    applicationId: String(row.application_id),
    studentFirstName: String(row.student_first_name),
    studentLastName: String(row.student_last_name),
    dateOfBirth: String(row.date_of_birth),
    emailAddress: String(row.email_address),
    phoneNumber: String(row.phone_number),
    guardianFullName: row.guardian_full_name ? String(row.guardian_full_name) : null,
    guardianPhoneNumber: row.guardian_phone_number ? String(row.guardian_phone_number) : null,
    medicalLearningAllergyNotes: row.medical_learning_allergy_notes
      ? String(row.medical_learning_allergy_notes)
      : null,
    previousStudies: row.previous_studies ? String(row.previous_studies) : null,
    whatsappOptIn: Boolean(row.whatsapp_opt_in),
    privacyNoticeVersion: String(row.privacy_notice_version),
    consentedAt: String(row.consented_at),
  };
}

export async function acceptApplication(applicationId: string, note?: string) {
  const { supabase } = await requireAdmin();
  const { error } = await supabase.rpc('admin_decide_application', {
    p_application_id: applicationId,
    p_decision: 'accepted',
    p_note: note?.trim() || null,
  });

  if (error) throw new Error(error.message);

  scheduleImmediateEmailDelivery('application_decision');
  refreshApplicationViews();
}

export async function processWaitingList(
  applicationIds: string[],
  decision: ApplicationDecision,
  note?: string
) {
  const { supabase } = await requireAdmin();
  if (decision !== 'accepted' && decision !== 'waitlisted') throw new Error('Invalid action.');
  const ids = normalizeBulkIds(applicationIds, 'application', 'applications');
  const { data, error } = await supabase.rpc('admin_process_waiting_list', {
    p_application_ids: ids,
    p_decision: decision,
    p_note: note?.trim() ?? null,
  });
  if (error?.code === 'P1001') {
    return { error: 'An application or class has changed. No changes were made. Refresh and review the list.' };
  }
  if (error?.code === 'P0001' && error.message.includes('is full')) {
    return { error: 'There are not enough places. No one was accepted. Refresh and select fewer students.' };
  }
  if (error || data !== ids.length) throw new Error('Could not confirm the waiting list update.');
  scheduleImmediateEmailDelivery('application_decision', { batchCount: Math.ceil(ids.length / 10) });
  refreshApplicationViews();
  return { processed: ids.length };
}

export async function acceptApplications(applicationIds: string[]) {
  const ids = normalizeBulkIds(applicationIds, 'application', 'applications');
  const { supabase } = await requireAdmin();
  const { data, error } = await supabase.rpc('admin_accept_applications_bulk', {
    p_application_ids: ids,
  });

  if (error) throw new Error(error.message);

  scheduleImmediateEmailDelivery('bulk_application_acceptance', {
    batchCount: Math.ceil(ids.length / 10),
  });
  refreshApplicationViews();
  return { processed: Number(data ?? ids.length) };
}

export async function deleteApplications(applicationIds: string[]) {
  const { supabase } = await requireAdmin();
  const ids = normalizeBulkIds(applicationIds, 'application', 'applications');
  const { data, error } = await supabase.rpc('admin_delete_applications', {
    p_application_ids: ids,
  });

  if (error?.code === '55P03') {
    return { error: 'An application email is being sent. Nothing was deleted. Try again shortly.' };
  }
  if (error?.code === 'P0001') {
    return { error: 'Nothing was deleted. An application is no longer available or has a current enrolment. Review the refreshed list.' };
  }
  if (error || data !== ids.length) throw new Error('Could not confirm application deletion.');

  refreshApplicationViews();
  revalidatePath('/admin/email-delivery');
  return { processed: ids.length };
}

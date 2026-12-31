# ASWJ College application — v0.10

Four connected interfaces support the college registration and attendance workflow:

- **ASWJ College Admin** — applications, classes, waitlists, the attendance roster at `/admin/check-in`, consecutive-absence reviews, suspension/reinstatement, notifications and audit history.
- **ASWJ College Teacher Attendance** — a mobile-first roster at `/teacher/check-in`, limited to each teacher's assigned classes.
- **ASWJ College Staff Scanner** — an authenticated camera and manual-token check-in screen at `/scanner` for authorised teachers and administrators, with no student roster.
- **ASWJ College Student Portal** — application outcomes, per-class enrolment and attendance status, warnings, notifications, QR identity and Apple/Google Wallet student passes.

## Application waiting lists

- In **Admin → Applications**, review one pending application or select up to 100 and choose **Move to waiting list**. To move everyone remaining in one class, select that class under Pending with no search or selections. Confirm the count before proceeding. No rejection is sent.
- **Admin → Waiting List** shows capacity, places taken (including suspended enrolments), places available and students waiting by class. Select **View list** to review, accept or remove applications. Positions follow the original submission date within the class and close up automatically. Delete uses the existing confirmed soft delete.
- An available place is flagged on Overview but never filled automatically. Acceptance rechecks capacity under a class lock; a stale or oversized waiting-list batch makes no changes. Waiting list and acceptance decisions use their existing portal notifications and email templates.
- Apply the `admin_waiting_list` migration after `admin_delete_applications` and before releasing the pages. Run `tests/applications/waiting-list.sql` only on an empty disposable migrated database with psql and ON_ERROR_STOP enabled.

## v0.10 changes

- Authenticated, on-demand Apple Wallet and Google Wallet student passes for accepted students.
- One opaque pass identity per student, issued only with a current active enrolment and backed by the existing QR attendance token.
- No email, phone, date-of-birth, guardian, medical, allergy or learning data in wallet payloads.
- Dev/Production safety rails for provider credentials, environment URLs and Supabase project refs.
- Student Portal wallet actions with the official Google Wallet button and an unchanged QR fallback.
- Standalone authenticated scanner at `/scanner` for camera scans and manual QR-token entry only; student rosters remain on `/admin/check-in` and `/teacher/check-in`.
- The scanner uses the same teacher, administrator and super-administrator attendance authorization, including teacher class-assignment restrictions, without exposing a student roster.
- Next.js 16.4.0 security update and zero known npm audit findings at verification time.

## v0.9 changes

- Dedicated teacher portal at `/teacher/check-in`, with automatic role-based login routing.
- Teachers can see and record attendance only for active classes assigned to them with a complete schedule for the current Sydney date.
- Attendance-safe roster API exposes names and roll state without student contact, guardian, date-of-birth, medical or learning information.
- Idempotent QR scans and roll closure prevent duplicate scans, overwritten check-in times and duplicate closure audit events.
- Teachers cannot change a closed roll; administrators retain correction access.
- Responsive Android-friendly scanner, manual fallback and 48-pixel attendance controls.
- Server-side validation prevents a class from being assigned to a non-staff profile.

## v0.8 changes

- Native, account-based class application form at `/student/apply`.
- Public `/apply` entry point for student sign-in or account creation.
- Class choices come directly from active classes explicitly enabled under **Admin → Classes**.
- Explicit per-class Portal application switch, defaulting off so test/internal classes are never exposed accidentally.
- Atomic duplicate-safe submission using the authenticated student identity and confirmed Auth email.
- Private application snapshots for guardian, wellbeing, allergy and previous-study answers, loaded only when an administrator opens one application.
- Existing pending review, acceptance, waitlist, enrolment, notification and Student Portal workflows preserved.
- Microsoft Forms ingestion retained only as a protected legacy fallback.

## v0.7 changes

- Immutable Microsoft Forms response intake using the confirmed workbook fields.
- Exact, administrator-controlled mapping for the five real Shariah course labels.
- Existing Student Portal profile matching by normalized email without fabricated Auth users.
- Duplicate response and student/class application protection.
- Protected Forms Imports review, course assignment and reprocessing flow.

## v0.6 changes

- Student application timeline with pending, accepted, waitlisted, declined and withdrawn states.
- Per-class attendance totals, recent session history and configurable absence warnings.
- Student notification inbox with secure read/unread acknowledgement.
- Portal notices for application decisions, warnings, reviews, suspension, excused attendance and reinstatement.
- Sydney-local recorded attendance bounded by enrolment/reinstatement dates, so open rolls and inactive periods do not create false absences.
- Valid automatic review closure after attendance corrections.
- Atomic application, attendance-review and check-in workflows with audit and notification writes in the same transaction.
- Admin review notes protected from student Data API access.
- Preserved enrolment and attendance history when an accepted application outcome changes.
- Admin → Applications: Delete or Delete selected (up to 100) removes unaccepted applications from both portals after confirmation. This is a soft delete, not a data purge: snapshots, prior communications and the audit trail remain. No decline notice is sent. Students may submit a fresh application when registration is open. Accepted applications and current enrolments are protected.
  Apply the `admin_delete_applications` migration before releasing these controls. Run `tests/applications/delete-applications.sql` against a disposable migrated database to verify the workflow.
- Restored audit events for QR check-in, manual attendance and roll closure.
- Next.js 16.3.0 with an npm lockfile and production TypeScript configuration.

## Local development

```bash
npm install
npm run dev
```

Run `npm run build` for the production compile and route check.

`preview.html` remains available as a static interface reference. Live application and portal workflows require the Supabase values described in `.env.example`.

## Live setup

See `docs/SUPABASE_SETUP.md`, `docs/LIVE_STATUS.md`,
`docs/NATIVE_REGISTRATION.md`, `docs/TEACHER_ATTENDANCE.md` and
`docs/EMAIL_DELIVERY.md`. Wallet provider setup and device testing are in
`docs/WALLET_PASSES.md`.

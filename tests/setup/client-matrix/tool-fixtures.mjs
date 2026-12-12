export function toolFixtures(downloadPath) {
  const courseId = 101;
  const topicId = 202;
  const folderId = 303;
  const userId = 404;
  return {
    get_my_courses: {},
    get_my_grades: { courseId },
    get_upcoming_due_dates: { courseId },
    export_due_dates_calendar: { courseId, downloadPath },
    get_calendar_events: { courseId },
    get_assignments: { courseId },
    get_assignment_rubric: { courseId, assignmentId: folderId },
    get_assignment_files: { courseId, folderId },
    get_rubrics_for_object: { courseId, folderId },
    get_announcements: { courseId },
    get_announcement_files: { courseId, newsId: 505 },
    get_discussions: { courseId },
    get_course_content: { courseId },
    search_course: { courseId, query: "midterm" },
    get_syllabus: { courseId, downloadPath },
    get_video_transcript: { courseId, topicId },
    download_file: { courseId, topicId, downloadPath },
    download_course_files: { courseId, downloadPath },
    get_whats_new: { courseId },
    mark_course_files_saved: { courseId, topics: [{ topicId }] },
    get_roster: { courseId },
    get_my_groups: { courseId },
    get_available_groups: { courseId },
    get_classlist_emails: { courseId },
    get_dropbox_folders: { courseId },
    get_dropbox_submissions: { courseId, folderId },
    get_dropbox_user_submissions: { courseId, folderId, userId },
    get_dropbox_feedback: { courseId, folderId, entityType: "user", entityId: userId },
    download_dropbox_submission_file: { courseId, folderId, submissionId: 606, fileId: 707, downloadPath },
  };
}

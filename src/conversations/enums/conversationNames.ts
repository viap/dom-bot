export enum CONVERSATION_NAMES {
  //COMMON
  NOTIFICATIONS = "notifications",
  //USERS
  USER_EDIT = "user_edit",
  USER_SET_PASSWORD = "user_set-password",
  USER_TO_PSYCHOLOGIST = "user_to-psychologist",
  USER_ADD_ROLE = "user_add-role",
  USER_REMOVE_ROLE = "user_remove-role",
  //CLIENTS
  CLIENT_ADD = "client_add",
  CLIENT_EDIT = "client_edit",
  CLIENT_DELETE = "client_delete",
  COURSE_ARCHIVE = "course_archive",
  COURSE_RESTORE = "course_restore",
  //THERAPY_REQUESTS
  THERAPY_REQUEST_ADD = "therapy-request_add",
  THERAPY_REQUEST_EDIT = "therapy-request_edit",
  THERAPY_REQUEST_DELETE = "therapy-request_delete",
  THERAPY_REQUEST_CLOSE = "therapy-request_close",
  THERAPY_REQUEST_ACCEPT = "therapy-request_accept",
  THERAPY_REQUEST_WAITING = "therapy-request_waiting",
  THERAPY_REQUEST_REJECT = "therapy-request_reject",
  THERAPY_REQUEST_TRANSFER = "therapy-request_transfer",
  //THERAPY_SESSIONS
  THERAPY_SESSION_ADD = "therapy-session_add",
  THERAPY_SESSION_EDIT = "therapy-session_edit",
  THERAPY_SESSION_SHOW = "therapy-session_show",
  THERAPY_SESSION_DELETE = "therapy-session_delete",
  THERAPY_SESSIONS_PERSONAL_STATISTIC = "therapy-sessions_personal-statistic",
  THERAPY_SESSIONS_GENERAL_STATISTIC = "therapy-sessions_general-statistic",
  //OTHERS
  TERMS_AGREEMENT = "terms_agreement",
  REQUISITES = "requsites",
  QUIZ_PROGRESS = "quiz_progress",
  SELECT_QUIZ = "select_quiz",
  SELECT_MENU_ITEM = "select_menu_item",
}

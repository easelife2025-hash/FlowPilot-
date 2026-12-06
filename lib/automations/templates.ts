import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export interface TemplatePermissionItem {
  serviceId: GoogleServiceId;
  scope: string;
  label: string;
  reason: string;
}

export interface TemplateCustomField {
  key: string;
  label: string;
  placeholder: string;
  defaultValue: string;
  hint?: string;
}

export interface AutomationTemplate {
  id: string;
  category: GoogleServiceId;
  title: string;
  shortDescription: string;
  problemSolved: string;
  requiredServices: GoogleServiceId[];
  trigger: string;
  actions: string[];
  permissions: TemplatePermissionItem[];
  customFields: TemplateCustomField[];
  buildInstruction: (values: Record<string, string>) => string;
}

export const AUTOMATION_TEMPLATES: AutomationTemplate[] = [
  // ---------------------------------------------------------------------------
  // GMAIL
  // ---------------------------------------------------------------------------
  {
    id: 'gmail-identify-important-emails',
    category: 'gmail',
    title: 'Identify important emails',
    shortDescription:
      'Spot urgent client requests, deadlines, and priority senders in your inbox.',
    problemSolved:
      'Prevents time-sensitive messages from getting buried under newsletters, automated alerts, and routine CC threads.',
    requiredServices: ['gmail'],
    trigger:
      'Runs when you inspect your inbox or on your chosen priority check cadence for unread inbox threads.',
    actions: [
      'Scans recent incoming Gmail subjects, senders, and thread snippets.',
      'Highlights messages matching your priority contacts, urgent keywords, or response deadlines.',
      'Prepares a plain-language priority digest with direct context for quick triage.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read Gmail messages & thread metadata',
        reason: 'Required to inspect senders, subjects, and recent unread threads.',
      },
    ],
    customFields: [
      {
        key: 'prioritySenders',
        label: 'Priority senders or domains',
        placeholder: 'e.g. clients, billing@, team@company.com',
        defaultValue: 'VIP clients and direct team senders',
      },
      {
        key: 'urgentKeywords',
        label: 'Urgency keywords to flag',
        placeholder: 'e.g. urgent, deadline, approval, invoice due',
        defaultValue: 'urgent, approval, deadline, today',
      },
    ],
    buildInstruction: (v) =>
      `Scan unread Gmail threads to flag important messages from ${v.prioritySenders || 'priority senders'} or containing "${v.urgentKeywords || 'urgent, deadline'}", and summarize action items.`,
  },
  {
    id: 'gmail-prepare-followup-drafts',
    category: 'gmail',
    title: 'Prepare follow-up drafts',
    shortDescription:
      'Draft polite follow-up replies for unanswered threads waiting on a response.',
    problemSolved:
      'Eliminates manual drafting for routine check-ins while keeping you in complete control before anything is sent.',
    requiredServices: ['gmail'],
    trigger:
      'Triggered when sent or active conversations have no reply after your selected wait window.',
    actions: [
      'Identifies email threads awaiting a reply past your follow-up window.',
      'Reads recent thread context so the reply references the actual topic.',
      'Saves a ready-to-review reply in your Gmail Drafts folder without sending automatically.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read Gmail threads',
        reason: 'Checks whether a thread has received a reply and gathers context.',
      },
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.compose',
        label: 'Create Gmail drafts',
        reason: 'Saves proposed follow-up replies directly into your Drafts folder.',
      },
    ],
    customFields: [
      {
        key: 'waitDays',
        label: 'Wait window before drafting',
        placeholder: 'e.g. 3 business days',
        defaultValue: '3 business days',
      },
      {
        key: 'tone',
        label: 'Draft tone',
        placeholder: 'e.g. Warm, concise, professional',
        defaultValue: 'Concise and polite',
      },
    ],
    buildInstruction: (v) =>
      `Find Gmail conversations waiting for a response after ${v.waitDays || '3 business days'} and save ${v.tone || 'concise and polite'} follow-up replies in Drafts for review.`,
  },
  {
    id: 'gmail-categorise-incoming-emails',
    category: 'gmail',
    title: 'Categorise incoming emails',
    shortDescription:
      'Group arriving messages into clear buckets like Clients, Finance, and Operations.',
    problemSolved:
      'Stops inbox clutter by sorting incoming messages into consistent operational categories.',
    requiredServices: ['gmail'],
    trigger:
      'Runs against new unread messages arriving in your primary Gmail inbox.',
    actions: [
      'Inspects sender domain, subject line, and message intent.',
      'Assigns each message to your defined categories (such as Clients, Billing, Support, or Receipts).',
      'Produces an organized summary grouped by category.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read incoming Gmail messages',
        reason: 'Analyzes sender and subject information to classify messages.',
      },
    ],
    customFields: [
      {
        key: 'categories',
        label: 'Categories to use',
        placeholder: 'e.g. Clients, Invoices, Scheduling, Newsletters',
        defaultValue: 'Clients, Invoices, Scheduling, Operations',
      },
      {
        key: 'scopeWindow',
        label: 'Inbox batch size',
        placeholder: 'e.g. Latest 25 unread emails',
        defaultValue: 'Latest 25 unread emails',
      },
    ],
    buildInstruction: (v) =>
      `Review ${v.scopeWindow || 'recent unread emails'} in Gmail and categorise each message into: ${v.categories || 'Clients, Invoices, Scheduling, Operations'}.`,
  },
  {
    id: 'gmail-extract-invoice-info',
    category: 'gmail',
    title: 'Extract invoice information',
    shortDescription:
      'Pull vendor names, invoice numbers, amounts, and due dates from billing emails.',
    problemSolved:
      'Removes tedious copy-pasting from billing emails into finance trackers and reduces missed due dates.',
    requiredServices: ['gmail', 'sheets'],
    trigger:
      'Runs when an email matches invoice or receipt keywords (e.g. "invoice", "receipt", "amount due").',
    actions: [
      'Finds billing emails and invoice messages in Gmail.',
      'Extracts vendor name, invoice ID, billing date, due date, and total amount.',
      'Prepares structured rows ready to append to your chosen Google Sheets ledger.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read billing emails',
        reason: 'Inspects invoice emails and billing summaries.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Find target spreadsheet',
        reason: 'Lets you pick which Google Sheet receives invoice rows.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        label: 'Append rows to Google Sheets',
        reason: 'Writes extracted invoice records into your tracking sheet.',
      },
    ],
    customFields: [
      {
        key: 'targetSheet',
        label: 'Target spreadsheet name',
        placeholder: 'e.g. 2026 Vendor Invoices',
        defaultValue: 'Vendor Invoices Ledger',
      },
      {
        key: 'matchQuery',
        label: 'Invoice keywords',
        placeholder: 'e.g. invoice, receipt, statement',
        defaultValue: 'invoice, receipt, payment due',
      },
    ],
    buildInstruction: (v) =>
      `Scan Gmail messages matching "${v.matchQuery || 'invoice, receipt'}" to extract vendor, invoice number, due date, and amount into Google Sheet "${v.targetSheet || 'Vendor Invoices Ledger'}".`,
  },
  {
    id: 'gmail-drive-sheets-invoice-processing',
    category: 'gmail',
    title: 'Process incoming PDF invoices (Gmail → Drive → Sheets)',
    shortDescription:
      'Detect invoice emails, validate PDF attachments, ask approval if unclear, prevent duplicates, archive PDFs in Drive, and update Sheets.',
    problemSolved:
      'Eliminates manual invoice triage, double-entry into expense spreadsheets, and lost vendor PDFs while protecting ledger accuracy.',
    requiredServices: ['gmail', 'drive', 'sheets'],
    trigger:
      'Triggered when a new incoming email matches your invoice criteria and includes a PDF invoice attachment.',
    actions: [
      'Checks incoming Gmail messages against your sender, keyword, and PDF attachment criteria.',
      'Extracts invoice number, vendor, date, due date, currency, and total amount directly from the PDF and email.',
      'Validates extracted data (pausing for your approval if any required field is unclear) and blocks duplicate invoices.',
      'Saves the PDF attachment to your selected Google Drive folder and appends the verified row to Google Sheets.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read incoming invoice emails & PDF attachments',
        reason: 'Detects matching billing messages and reads PDF invoice attachments.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Browse Drive destination folders',
        reason: 'Locates your chosen folder before archiving invoice PDFs.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.file',
        label: 'Save invoice PDFs to Drive',
        reason: 'Stores verified PDF invoices safely into your configured Drive folder.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Locate target Google Sheet',
        reason: 'Finds your expense spreadsheet and checks existing rows for duplicates.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        label: 'Update Google Sheets expense rows',
        reason: 'Appends structured invoice rows and skips existing duplicates.',
      },
    ],
    customFields: [
      {
        key: 'senderFilter',
        label: 'Optional sender / vendor filter',
        placeholder: 'e.g. billing@, vendor.com (leave blank for any sender)',
        defaultValue: '',
      },
      {
        key: 'matchQuery',
        label: 'Invoice email keywords',
        placeholder: 'e.g. invoice, tax invoice, receipt, amount due',
        defaultValue: 'invoice, tax invoice, receipt, amount due',
      },
      {
        key: 'attachmentTypes',
        label: 'Attachment filter',
        placeholder: 'e.g. pdf',
        defaultValue: 'pdf',
      },
      {
        key: 'fieldsToExtract',
        label: 'Fields to extract',
        placeholder: 'invoiceNumber, vendor, date, dueDate, currency, totalAmount',
        defaultValue: 'invoiceNumber, vendor, date, dueDate, currency, totalAmount',
      },
      {
        key: 'requiredFields',
        label: 'Required fields (pause for approval if unclear)',
        placeholder: 'invoiceNumber, vendor, date, dueDate, currency, totalAmount',
        defaultValue: 'invoiceNumber, vendor, date, dueDate, currency, totalAmount',
      },
      {
        key: 'destinationFolder',
        label: 'Google Drive folder for invoice PDFs',
        placeholder: 'e.g. Invoices / 2026',
        defaultValue: 'Invoices',
      },
      {
        key: 'filenameTemplate',
        label: 'Saved PDF filename rule',
        placeholder: '{vendor}_{invoiceNumber}_{date}.pdf',
        defaultValue: '{vendor}_{invoiceNumber}_{date}.pdf',
      },
      {
        key: 'targetSheet',
        label: 'Google Sheets spreadsheet name',
        placeholder: 'e.g. Expenses',
        defaultValue: 'Expenses',
      },
      {
        key: 'sheetTab',
        label: 'Worksheet tab name',
        placeholder: 'e.g. Invoices',
        defaultValue: 'Invoices',
      },
      {
        key: 'duplicateCheckBy',
        label: 'Duplicate detection identifier',
        placeholder: 'vendor_invoice_and_hash, invoice_number, or message_id',
        defaultValue: 'vendor_invoice_and_hash',
        hint: 'Compares normalized Vendor + Invoice Number, PDF SHA-256 hash, and existing Sheet rows.',
      },
    ],
    buildInstruction: (v) =>
      `Detect incoming invoice emails${
        v.senderFilter?.trim() ? ` from "${v.senderFilter.trim()}"` : ''
      } matching "${v.matchQuery || 'invoice'}" with ${
        v.attachmentTypes || 'PDF'
      } attachments, extract ${
        v.fieldsToExtract ||
        'invoiceNumber, vendor, date, dueDate, currency, totalAmount'
      }, pause for approval if unclear, skip duplicates, save PDFs to Drive "${
        v.destinationFolder || 'Invoices'
      }", and update Google Sheet "${v.targetSheet || 'Expenses'}".`,
  },

  // ---------------------------------------------------------------------------
  // GOOGLE DRIVE
  // ---------------------------------------------------------------------------
  {
    id: 'drive-organise-incoming-files',
    category: 'drive',
    title: 'Organise incoming files',
    shortDescription:
      'Sort newly added Drive files into structured folders by type or project.',
    problemSolved:
      'Prevents your Google Drive root folder from filling up with unlabelled PDFs, exports, and shared docs.',
    requiredServices: ['drive'],
    trigger:
      'Runs when inspecting unfiled items in your Drive root or designated Inbox folder.',
    actions: [
      'Lists unorganised files and inspects file names, types, and modified dates.',
      'Matches each file against your folder destination rules.',
      'Moves or files FlowPilot-managed items into their matching project folders.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Browse Drive folder & file names',
        reason: 'Identifies unfiled items and lists your destination folders.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.file',
        label: 'Organise FlowPilot-managed files',
        reason: 'Creates folders and moves files opened or managed with FlowPilot.',
      },
    ],
    customFields: [
      {
        key: 'sourceFolder',
        label: 'Source folder to watch',
        placeholder: 'e.g. My Drive / Incoming',
        defaultValue: 'Incoming Uploads',
      },
      {
        key: 'routingRule',
        label: 'Folder sorting rule',
        placeholder: 'e.g. Group PDFs into Finance and docs into Client Work',
        defaultValue: 'Group invoices into Finance, contracts into Legal, and assets into Projects',
      },
    ],
    buildInstruction: (v) =>
      `Inspect files inside Google Drive folder "${v.sourceFolder || 'Incoming Uploads'}" and organise them using rule: ${v.routingRule || 'Group by file type and project'}.`,
  },
  {
    id: 'drive-detect-duplicate-files',
    category: 'drive',
    title: 'Detect duplicate files',
    shortDescription:
      'Find repeated uploads, "Copy of..." clutter, and identically named files.',
    problemSolved:
      'Eliminates wasted Drive storage and prevents team members from editing outdated duplicate copies.',
    requiredServices: ['drive'],
    trigger:
      'Runs on demand or on your scheduled Drive hygiene check across selected folders.',
    actions: [
      'Scans file metadata including filename, size, MIME type, and modified timestamp.',
      'Flags exact duplicate sizes/names and versioned "(1)" or "Copy of" files.',
      'Reports duplicate candidates clearly so you decide before removing anything.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Read Drive file metadata',
        reason: 'Compares filenames, sizes, and timestamps without altering files.',
      },
    ],
    customFields: [
      {
        key: 'targetScope',
        label: 'Folder scope to scan',
        placeholder: 'e.g. All Drive folders or Shared Projects',
        defaultValue: 'All recent Drive folders',
      },
      {
        key: 'matchMode',
        label: 'Duplicate matching focus',
        placeholder: 'e.g. Same filename + file size, plus "Copy of" prefixes',
        defaultValue: 'Same filename and size, or Copy / (1) suffixes',
      },
    ],
    buildInstruction: (v) =>
      `Scan Google Drive (${v.targetScope || 'all recent folders'}) to detect duplicate files matching: ${v.matchMode || 'same name and size'}. Never delete files without approval.`,
  },
  {
    id: 'drive-rename-files-rules',
    category: 'drive',
    title: 'Rename files using naming rules',
    shortDescription:
      'Standardise messy filenames into a consistent YYYY-MM-DD format.',
    problemSolved:
      'Fixes inconsistent filenames like "Scan_004.pdf" or "final_v2_FINAL.docx" so search always works.',
    requiredServices: ['drive'],
    trigger:
      'Runs against files inside a selected folder that do not yet match your naming pattern.',
    actions: [
      'Reads existing filenames and creation dates inside your target folder.',
      'Generates clean standardised names using your prefix, date, and document category.',
      'Applies approved naming updates to FlowPilot-managed Drive files.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Inspect current Drive filenames',
        reason: 'Checks which files do not match your naming convention.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.file',
        label: 'Rename FlowPilot-managed files',
        reason: 'Updates filenames for files created or opened with FlowPilot.',
      },
    ],
    customFields: [
      {
        key: 'folderName',
        label: 'Target folder',
        placeholder: 'e.g. Client Contracts',
        defaultValue: 'Client Documents',
      },
      {
        key: 'pattern',
        label: 'Naming pattern',
        placeholder: 'e.g. YYYY-MM-DD_[Category]_[OriginalName]',
        defaultValue: 'YYYY-MM-DD_[Client]_[DocType]',
      },
    ],
    buildInstruction: (v) =>
      `Check files in Google Drive folder "${v.folderName || 'Client Documents'}" and standardise filenames to follow pattern ${v.pattern || 'YYYY-MM-DD_[Client]_[DocType]'}.`,
  },
  {
    id: 'drive-save-email-attachments',
    category: 'drive',
    title: 'Save email attachments into selected folders',
    shortDescription:
      'Route PDFs, receipts, and client documents from Gmail straight into Drive.',
    problemSolved:
      'Stops important attachments from staying trapped inside email threads where teammates cannot find them.',
    requiredServices: ['gmail', 'drive'],
    trigger:
      'Triggered when incoming Gmail messages arrive with attachments matching your sender or file-type filter.',
    actions: [
      'Checks recent Gmail threads for matching file attachments (such as PDFs or spreadsheets).',
      'Matches the sender or subject to your selected Google Drive destination folder.',
      'Uploads and logs the saved attachment in your chosen Drive folder.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read emails & attachments',
        reason: 'Inspects incoming messages and reads matching attachments.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Browse Drive destination folders',
        reason: 'Lets you target the exact Drive folder for saved files.',
      },
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.file',
        label: 'Save attachments into Drive',
        reason: 'Creates and organises uploaded attachments in Drive.',
      },
    ],
    customFields: [
      {
        key: 'fileTypes',
        label: 'Attachment types or keywords',
        placeholder: 'e.g. PDF invoices, signed agreements',
        defaultValue: 'PDF files from invoices or client threads',
      },
      {
        key: 'destinationFolder',
        label: 'Destination Drive folder',
        placeholder: 'e.g. Finance / 2026 Receipts',
        defaultValue: 'Email Attachments',
      },
    ],
    buildInstruction: (v) =>
      `Detect ${v.fileTypes || 'PDF attachments'} in Gmail and save them into Google Drive folder "${v.destinationFolder || 'Email Attachments'}".`,
  },

  // ---------------------------------------------------------------------------
  // GOOGLE SHEETS
  // ---------------------------------------------------------------------------
  {
    id: 'sheets-clean-spreadsheet-data',
    category: 'sheets',
    title: 'Clean spreadsheet data',
    shortDescription:
      'Trim stray spaces, normalise date/currency formats, and flag blank required cells.',
    problemSolved:
      'Prevents broken formulas and messy exports caused by inconsistent manual spreadsheet entries.',
    requiredServices: ['sheets'],
    trigger:
      'Runs when you inspect a target tracking sheet or after new batch imports.',
    actions: [
      'Reads rows and header structure from your selected Google Sheet.',
      'Identifies extra whitespace, inconsistent casing, malformed dates, and missing fields.',
      'Prepares clean normalised values and updates confirmed ranges.',
    ],
    permissions: [
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'List spreadsheets in Drive',
        reason: 'Allows you to select which workbook to clean.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        label: 'Read & update spreadsheet cells',
        reason: 'Reads raw values and applies approved formatting cleanup.',
      },
    ],
    customFields: [
      {
        key: 'workbookName',
        label: 'Spreadsheet name',
        placeholder: 'e.g. CRM Leads Master',
        defaultValue: 'Operations Tracker',
      },
      {
        key: 'cleanupRules',
        label: 'Normalisation rules',
        placeholder: 'e.g. Trim spaces, ISO dates, standardise phone & email casing',
        defaultValue: 'Trim whitespace, lowercase emails, standardise dates to YYYY-MM-DD',
      },
    ],
    buildInstruction: (v) =>
      `Inspect Google Sheet "${v.workbookName || 'Operations Tracker'}" and clean data using rules: ${v.cleanupRules || 'trim whitespace and standardise dates'}.`,
  },
  {
    id: 'sheets-detect-duplicate-rows',
    category: 'sheets',
    title: 'Detect duplicate rows',
    shortDescription:
      'Spot repeated emails, order IDs, or client entries across spreadsheet tabs.',
    problemSolved:
      'Stops double-counting revenue, contacting the same lead twice, or polluting master lists.',
    requiredServices: ['sheets'],
    trigger:
      'Runs on demand or before weekly reporting on your chosen Google Sheet.',
    actions: [
      'Reads rows from your selected spreadsheet tab in read-only mode.',
      'Compares key identifier columns (such as Email, Invoice #, or Order ID).',
      'Reports matching duplicate row numbers so you can review and merge safely.',
    ],
    permissions: [
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Find spreadsheet by name',
        reason: 'Displays your available spreadsheets in FlowPilot.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        label: 'Read spreadsheet rows (read-only)',
        reason: 'Compares columns safely without modifying cells.',
      },
    ],
    customFields: [
      {
        key: 'workbookName',
        label: 'Spreadsheet name',
        placeholder: 'e.g. Customer Signups',
        defaultValue: 'Customer Directory',
      },
      {
        key: 'keyColumn',
        label: 'Key column(s) to check',
        placeholder: 'e.g. Email Address or Order ID',
        defaultValue: 'Email Address and Invoice ID',
      },
    ],
    buildInstruction: (v) =>
      `Read Google Sheet "${v.workbookName || 'Customer Directory'}" and flag any duplicate rows sharing the same ${v.keyColumn || 'Email Address or ID'}.`,
  },
  {
    id: 'sheets-daily-sales-summary',
    category: 'sheets',
    title: 'Generate daily sales summaries',
    shortDescription:
      'Roll up daily orders, total revenue, and top items from transaction rows.',
    problemSolved:
      'Saves manual pivot-table work at the end of each day with an instant structured summary.',
    requiredServices: ['sheets'],
    trigger:
      'Runs at your end-of-day check-in or whenever triggered on your sales log.',
    actions: [
      'Reads today’s transactions from your sales Google Sheet.',
      'Calculates order count, gross total, average order value, and anomalies.',
      'Appends a clean daily summary row or brief.',
    ],
    permissions: [
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Find sales spreadsheet',
        reason: 'Locates your sales log workbook in Google Drive.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        label: 'Read sales rows & write daily summary',
        reason: 'Reads transactions and records the daily summary row.',
      },
    ],
    customFields: [
      {
        key: 'salesSheet',
        label: 'Sales workbook name',
        placeholder: 'e.g. Daily Orders 2026',
        defaultValue: 'Sales Log 2026',
      },
      {
        key: 'metrics',
        label: 'Metrics to include',
        placeholder: 'e.g. Total revenue, order count, refunds, top category',
        defaultValue: 'Total revenue, order count, and top product category',
      },
    ],
    buildInstruction: (v) =>
      `Read transactions from Google Sheet "${v.salesSheet || 'Sales Log 2026'}" and generate a daily summary covering ${v.metrics || 'total revenue and order count'}.`,
  },
  {
    id: 'sheets-create-reports',
    category: 'sheets',
    title: 'Create reports from spreadsheet data',
    shortDescription:
      'Turn raw spreadsheet tabs into clean operational digest reports.',
    problemSolved:
      'Transforms dense multi-column spreadsheets into readable executive summaries in seconds.',
    requiredServices: ['sheets'],
    trigger:
      'Runs weekly or whenever you request a fresh status report from a workbook.',
    actions: [
      'Reads key ranges and totals from your chosen Google Sheet.',
      'Highlights period-over-period changes, blockers, and overdue items.',
      'Formats a clear plain-language report ready to share or review.',
    ],
    permissions: [
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Locate target spreadsheet',
        reason: 'Lets you pick the source spreadsheet by name.',
      },
      {
        serviceId: 'sheets',
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        label: 'Read spreadsheet data (read-only)',
        reason: 'Reads source rows without altering underlying data.',
      },
    ],
    customFields: [
      {
        key: 'sourceSheet',
        label: 'Source spreadsheet',
        placeholder: 'e.g. Weekly Operations KPIs',
        defaultValue: 'Weekly Operations Sheet',
      },
      {
        key: 'reportFocus',
        label: 'Report focus',
        placeholder: 'e.g. Completed milestones, open blockers, budget variance',
        defaultValue: 'Completed items, pending tasks, and notable changes',
      },
    ],
    buildInstruction: (v) =>
      `Read Google Sheet "${v.sourceSheet || 'Weekly Operations Sheet'}" and compile a structured report highlighting ${v.reportFocus || 'completed items and pending tasks'}.`,
  },

  // ---------------------------------------------------------------------------
  // GOOGLE CALENDAR
  // ---------------------------------------------------------------------------
  {
    id: 'calendar-events-from-email',
    category: 'calendar',
    title: 'Create events from approved email requests',
    shortDescription:
      'Turn confirmed meeting emails into properly scheduled Google Calendar blocks.',
    problemSolved:
      'Removes back-and-forth manual event creation once a client or teammate confirms a time over email.',
    requiredServices: ['calendar', 'gmail'],
    trigger:
      'Runs when an email contains a confirmed meeting date/time and you review the proposed event.',
    actions: [
      'Scans approved Gmail threads for confirmed dates, times, durations, and attendees.',
      'Checks your Google Calendar availability before proposing the block.',
      'Creates the Google Calendar event after your confirmation.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read approved meeting emails',
        reason: 'Extracts confirmed time, topic, and attendee details.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View your calendar list',
        reason: 'Lets you pick which calendar receives the scheduled event.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events',
        label: 'Create confirmed calendar events',
        reason: 'Creates the event block once you confirm details.',
      },
    ],
    customFields: [
      {
        key: 'defaultDuration',
        label: 'Default meeting duration',
        placeholder: 'e.g. 30 minutes',
        defaultValue: '30 minutes',
      },
      {
        key: 'targetCalendar',
        label: 'Target calendar',
        placeholder: 'e.g. Primary calendar',
        defaultValue: 'Primary calendar',
      },
    ],
    buildInstruction: (v) =>
      `Find approved meeting requests in Gmail, check availability on "${v.targetCalendar || 'Primary calendar'}", and prepare ${v.defaultDuration || '30 minutes'} calendar events for confirmation.`,
  },
  {
    id: 'calendar-detect-conflicts',
    category: 'calendar',
    title: 'Detect scheduling conflicts',
    shortDescription:
      'Catch double-bookings, back-to-back fatigue, and overlapping calendar events.',
    problemSolved:
      'Surfaces calendar clashes early so you can reschedule before a meeting collision happens.',
    requiredServices: ['calendar'],
    trigger:
      'Runs against your upcoming 7–14 days on Google Calendar.',
    actions: [
      'Reads upcoming events across your selected Google Calendars.',
      'Detects overlapping start/end times and zero-buffer transitions.',
      'Lists conflicted meetings clearly with suggested open time slots.',
    ],
    permissions: [
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View calendars',
        reason: 'Checks events across your connected calendars.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
        label: 'Read upcoming calendar events',
        reason: 'Inspects event start and end times without modifying invites.',
      },
    ],
    customFields: [
      {
        key: 'lookahead',
        label: 'Lookahead window',
        placeholder: 'e.g. Next 7 days',
        defaultValue: 'Next 7 days',
      },
      {
        key: 'bufferRule',
        label: 'Minimum buffer between meetings',
        placeholder: 'e.g. 15 minutes',
        defaultValue: '15 minutes',
      },
    ],
    buildInstruction: (v) =>
      `Check Google Calendar over the ${v.lookahead || 'next 7 days'} to detect overlapping events or back-to-back meetings with less than ${v.bufferRule || '15 minutes'} buffer.`,
  },
  {
    id: 'calendar-meeting-reminders',
    category: 'calendar',
    title: 'Generate upcoming meeting reminders',
    shortDescription:
      'Build concise morning prep reminders with attendees, links, and agenda context.',
    problemSolved:
      'Helps you walk into every meeting prepared without scrambling for video links or agenda notes.',
    requiredServices: ['calendar'],
    trigger:
      'Runs ahead of your daily schedule or before upcoming high-priority meetings.',
    actions: [
      'Fetches today’s upcoming Google Calendar events in chronological order.',
      'Extracts meeting titles, start times, attendees, and descriptions.',
      'Creates a clean prep summary and reminder list.',
    ],
    permissions: [
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View calendars',
        reason: 'Identifies your primary and work calendars.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
        label: 'Read upcoming event details',
        reason: 'Collects start times, attendees, and event descriptions.',
      },
    ],
    customFields: [
      {
        key: 'leadTime',
        label: 'Reminder window',
        placeholder: 'e.g. Next 24 hours',
        defaultValue: 'Next 24 hours',
      },
      {
        key: 'includeNotes',
        label: 'Reminder details',
        placeholder: 'e.g. Time, attendees, meeting link, agenda notes',
        defaultValue: 'Start time, attendees, meeting link, and description notes',
      },
    ],
    buildInstruction: (v) =>
      `Review Google Calendar events in the ${v.leadTime || 'next 24 hours'} and generate clear prep reminders containing ${v.includeNotes || 'start time, attendees, and agenda notes'}.`,
  },
  {
    id: 'calendar-followup-tasks',
    category: 'calendar',
    title: 'Identify tasks requiring follow-up',
    shortDescription:
      'Surface recently completed meetings that have pending action items or next steps.',
    problemSolved:
      'Ensures post-meeting commitments and client check-ins do not slip through the cracks.',
    requiredServices: ['calendar'],
    trigger:
      'Runs after meetings end or during your daily review of recent calendar blocks.',
    actions: [
      'Reviews recently completed calendar events and descriptions.',
      'Identifies client calls, reviews, and 1:1s lacking a scheduled follow-up block.',
      'Compiles an actionable follow-up checklist.',
    ],
    permissions: [
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View calendar list',
        reason: 'Selects which calendars to review for recent meetings.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
        label: 'Read recent calendar events',
        reason: 'Reviews recently completed meetings and notes in read-only mode.',
      },
    ],
    customFields: [
      {
        key: 'lookbackWindow',
        label: 'Recent meeting lookback',
        placeholder: 'e.g. Past 48 hours',
        defaultValue: 'Past 48 hours',
      },
      {
        key: 'meetingTypes',
        label: 'Meeting keywords to track',
        placeholder: 'e.g. Client, Sync, Review, Kickoff',
        defaultValue: 'Client, Review, Demo, Sync',
      },
    ],
    buildInstruction: (v) =>
      `Review Google Calendar events from the ${v.lookbackWindow || 'past 48 hours'} matching "${v.meetingTypes || 'Client, Review, Sync'}" and list follow-up tasks requiring next steps.`,
  },
];

export const AUTOMATION_TEMPLATE_BY_ID: Record<string, AutomationTemplate> =
  Object.fromEntries(AUTOMATION_TEMPLATES.map((t) => [t.id, t]));

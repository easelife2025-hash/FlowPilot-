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
    id: 'drive-ai-classify-and-organise',
    category: 'drive',
    title: 'AI-classify & organise uploaded PDFs',
    shortDescription:
      'Detect new Drive uploads or PDFs, classify whether each document is an invoice, receipt, contract, or report, check duplicates & folder permissions, and move after approval.',
    problemSolved:
      'Eliminates manual sorting of uploaded PDFs and documents while checking folder write permissions, flagging duplicates without deleting anything, and asking you whenever classification confidence is uncertain.',
    requiredServices: ['drive'],
    trigger:
      'Triggered when a new PDF or matching file is uploaded or scanned in your selected Google Drive folder.',
    actions: [
      'Detects newly uploaded files, identifies each file type, and extracts readable content (including PDF analysis).',
      'Classifies each document with AI into Invoice, Receipt, Contract, or Report (asking you if uncertain).',
      'Checks destination folder write permissions and detects duplicate files before proposing moves.',
      'Shows an itemized organisation preview, moves approved files cleanly, and records a completion summary.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive',
        label: 'Read PDF/document content & move organised files (never deletes)',
        reason: 'Required to analyse document content, inspect destination folder permissions, and apply approved folder moves.',
      },
    ],
    customFields: [
      {
        key: 'sourceFolder',
        label: 'Folder to watch (leave "All" for recent uploads)',
        placeholder: 'e.g. Incoming PDFs or All',
        defaultValue: 'All',
      },
      {
        key: 'fileTypes',
        label: 'File types to process',
        placeholder: 'e.g. pdf',
        defaultValue: 'pdf',
      },
      {
        key: 'classificationFolders',
        label: 'Category to folder mapping',
        placeholder: 'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports',
        defaultValue: 'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports',
      },
    ],
    buildInstruction: (v) =>
      `Whenever I upload a new ${v.fileTypes || 'PDF'}${
        v.sourceFolder && !/^all$/i.test(v.sourceFolder.trim())
          ? ` in "${v.sourceFolder.trim()}"`
          : ''
      }, identify whether it is an invoice, receipt, contract or report, check for duplicates and folder permissions, ask me if uncertain, and move it to the appropriate folder (${v.classificationFolders || 'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports'}).`,
  },
  {
    id: 'drive-organise-incoming-files',
    category: 'drive',
    title: 'Organise & move files using custom rules',
    shortDescription:
      'Search Drive and Shared Drives, read document metadata & text, apply your organisation rules, and preview folder moves before applying.',
    problemSolved:
      'Keeps My Drive and Shared Drives tidy by sorting PDFs, Docs, Sheets, and project assets into structured folders while respecting ownership and showing a preview first.',
    requiredServices: ['drive'],
    trigger:
      'Runs when scanning your selected Drive folder or Shared Drives for unorganised files.',
    actions: [
      'Searches My Drive and Shared Drives with pagination and identifies each file type.',
      'Reads supported document metadata and text content (Docs, Sheets, Slides, CSV, TXT, PDF) and matches your custom organisation rules.',
      'Builds an itemized preview of every folder move and rename, checks ownership & permissions, and applies changes only after approval.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive',
        label: 'Search, read, move & rename Drive files (never deletes)',
        reason: 'Required to read supported content, move files between folders, and apply approved renames while respecting ownership.',
      },
    ],
    customFields: [
      {
        key: 'sourceFolder',
        label: 'Source folder to scan (leave "All" for entire Drive)',
        placeholder: 'e.g. Incoming Uploads or All',
        defaultValue: 'Incoming Uploads',
      },
      {
        key: 'targetFolder',
        label: 'Default fallback folder',
        placeholder: 'e.g. Organised Files / General',
        defaultValue: 'Organised Files',
      },
      {
        key: 'routingRule',
        label: 'Organisation rule description',
        placeholder: 'e.g. Route PDFs with invoice to Finance/Invoices and Docs to Client Work',
        defaultValue: 'Route PDFs/invoices to Finance/Invoices, spreadsheets to Finance/Reports, and docs to Projects',
      },
    ],
    buildInstruction: (v) =>
      `Search files inside "${v.sourceFolder || 'Incoming Uploads'}" (including Shared Drives), identify types and read supported content, apply organisation rules (${v.routingRule || 'by file type and keywords'}) moving to "${v.targetFolder || 'Organised Files'}", and show a preview before moving or renaming.`,
  },
  {
    id: 'drive-detect-duplicate-files',
    category: 'drive',
    title: 'Detect duplicate & old/unused files',
    shortDescription:
      'Find duplicates by file ID & checksums plus flag old/unused files — never permanently deletes anything.',
    problemSolved:
      'Eliminates storage bloat and outdated copies using reliable checksum, file ID, and inactivity audits without risking accidental deletion.',
    requiredServices: ['drive'],
    trigger:
      'Runs on demand or on your scheduled Drive hygiene check across My Drive and Shared Drives.',
    actions: [
      'Searches files across My Drive and Shared Drives with full pagination and file-type classification.',
      'Detects potential duplicates using file IDs, SHA-256/MD5 checksums, exact sizes, and copy-pattern filenames.',
      'Identifies old or unused files untouched past your day threshold and records all findings in automation history without deleting anything.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        label: 'Read Drive metadata, checksums & activity dates',
        reason: 'Compares file IDs, checksums, sizes, and last-viewed/modified timestamps in read-only mode.',
      },
    ],
    customFields: [
      {
        key: 'targetScope',
        label: 'Folder scope to scan',
        placeholder: 'e.g. All or Shared Projects',
        defaultValue: 'All',
      },
      {
        key: 'inactiveDays',
        label: 'Flag files unused for (days)',
        placeholder: 'e.g. 90',
        defaultValue: '90',
      },
    ],
    buildInstruction: (v) =>
      `Scan Google Drive (${v.targetScope || 'All'}, including Shared Drives) to detect duplicate files using file IDs and checksums and identify old or unused files inactive for ${v.inactiveDays || '90'} days. Never permanently delete files.`,
  },
  {
    id: 'drive-rename-files-rules',
    category: 'drive',
    title: 'Suggest meaningful names & rename Drive files',
    shortDescription:
      'Read supported document content, suggest descriptive filenames, preview every rename, and apply after approval.',
    problemSolved:
      'Fixes generic filenames like "Scan_004.pdf" or "Untitled" by reading document context and previewing clean names before saving.',
    requiredServices: ['drive'],
    trigger:
      'Runs against files inside a selected Drive folder or across recent uploads.',
    actions: [
      'Reads file metadata and supported document text (Docs, Sheets, Slides, TXT, CSV, PDF).',
      'Suggests meaningful, sanitized filenames preserving file extensions and matching your naming pattern.',
      'Shows a rename preview respecting file ownership & edit permissions before applying approved renames.',
    ],
    permissions: [
      {
        serviceId: 'drive',
        scope: 'https://www.googleapis.com/auth/drive',
        label: 'Read supported content & rename owned Drive files',
        reason: 'Reads document text to suggest meaningful names and applies approved renames.',
      },
    ],
    customFields: [
      {
        key: 'folderName',
        label: 'Source folder',
        placeholder: 'e.g. Client Documents or All',
        defaultValue: 'Client Documents',
      },
      {
        key: 'pattern',
        label: 'Optional naming pattern (leave blank for smart suggestions)',
        placeholder: 'e.g. {date}_{category}_{name}',
        defaultValue: '',
      },
    ],
    buildInstruction: (v) =>
      `Read files in Google Drive folder "${v.folderName || 'Client Documents'}", suggest meaningful filenames${v.pattern ? ` following "${v.pattern}"` : ''}, preview all changes while respecting ownership, and rename after approval.`,
  },
  {
    id: 'drive-save-email-attachments',
    category: 'drive',
    title: 'Save Gmail attachments with rules & deduplication',
    shortDescription:
      'Route PDFs, receipts, and documents from Gmail into organised Drive folders using custom rules and checksum checks.',
    problemSolved:
      'Automatically extracts Gmail attachments, prevents duplicate uploads via checksum matching, and files them into your chosen Drive structure.',
    requiredServices: ['gmail', 'drive'],
    trigger:
      'Triggered when incoming Gmail messages arrive with attachments matching your sender or file-type filter.',
    actions: [
      'Checks Gmail threads for matching file attachments (PDFs, Docs, spreadsheets, images).',
      'Matches custom organisation rules or selected destination folder and skips checksum duplicates.',
      'Uploads attachments safely to My Drive or Shared Drives and logs every saved file in history.',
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
        label: 'Browse Drive folders & checksums',
        reason: 'Finds destination folders and prevents duplicate uploads.',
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
        placeholder: 'e.g. pdf, csv, docx',
        defaultValue: 'pdf',
      },
      {
        key: 'destinationFolder',
        label: 'Destination Drive folder',
        placeholder: 'e.g. Finance / Receipts',
        defaultValue: 'Email Attachments',
      },
    ],
    buildInstruction: (v) =>
      `Detect ${v.fileTypes || 'PDF attachments'} in Gmail and save them into Google Drive folder "${v.destinationFolder || 'Email Attachments'}" with duplicate checksum checking.`,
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
    title: 'AI daily sales reporting & comparison',
    shortDescription:
      'Every evening, calculate total revenue, orders, and AOV, compare with yesterday, detect anomalies, and notify you.',
    problemSolved:
      'Automates end-of-day sales analysis with full source ranges, transparent formulas, and automatic pause on sheet structure changes.',
    requiredServices: ['sheets'],
    trigger:
      'Runs daily in the evening (or on your configured hourly, daily, weekly, or monthly schedule).',
    actions: [
      'Reads your selected sales spreadsheet and identifies relevant date, revenue, and order columns.',
      'Validates rows without inventing missing values, calculates metrics, compares periods, and flags unusual changes.',
      'Saves the readable report (with source data range & calculations) to your chosen destination and notifies you.',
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
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        label: 'Read sales rows (read-only)',
        reason: 'Reads transactions safely without altering source cells.',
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
        placeholder: 'e.g. Total revenue, number of orders, average order value',
        defaultValue: 'Total revenue, number of orders, average order value',
      },
      {
        key: 'comparisonPeriod',
        label: 'Period comparison',
        placeholder: 'today_vs_yesterday, this_week_vs_last_week, or month_to_date_vs_prior',
        defaultValue: 'today_vs_yesterday',
      },
      {
        key: 'reportDestination',
        label: 'Report destination',
        placeholder: 'in_app, sheets_tab, drive_doc, gmail_email',
        defaultValue: 'in_app',
      },
    ],
    buildInstruction: (v) =>
      `Every evening, analyse sales in Google Sheet "${v.salesSheet || 'Sales Log 2026'}", calculate ${v.metrics || 'total revenue, number of orders, and average order value'}, compare ${v.comparisonPeriod || 'today with yesterday'}, highlight unusual changes, and save the report to ${v.reportDestination || 'in_app'}.`,
  },
  {
    id: 'sheets-create-reports',
    category: 'sheets',
    title: 'Automated reporting from spreadsheet data',
    shortDescription:
      'Turn spreadsheet tabs into scheduled executive reports with period deltas and anomaly alerts.',
    problemSolved:
      'Transforms dense spreadsheets into reliable recurring reports that pause safely if columns change.',
    requiredServices: ['sheets'],
    trigger:
      'Runs on your configured schedule (hourly, daily, weekdays, weekly, or monthly).',
    actions: [
      'Reads key ranges from your Google Sheet and validates data without inventing missing values.',
      'Calculates metrics, compares selected periods, and highlights unusual shifts.',
      'Saves the formatted report with exact source ranges & calculations and notifies you.',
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
        label: 'Metrics & focus',
        placeholder: 'e.g. Total revenue, orders, average order value',
        defaultValue: 'Total revenue, number of orders, average order value',
      },
      {
        key: 'comparisonPeriod',
        label: 'Period comparison',
        placeholder: 'this_week_vs_last_week, today_vs_yesterday, or month_to_date_vs_prior',
        defaultValue: 'this_week_vs_last_week',
      },
    ],
    buildInstruction: (v) =>
      `Read Google Sheet "${v.sourceSheet || 'Weekly Operations Sheet'}" on schedule, calculate ${v.reportFocus || 'total revenue, orders, and average order value'}, compare ${v.comparisonPeriod || 'this_week_vs_last_week'}, and prepare an automated report.`,
  },

  // ---------------------------------------------------------------------------
  // GOOGLE CALENDAR
  // ---------------------------------------------------------------------------
  {
    id: 'calendar-ai-gmail-scheduling',
    category: 'calendar',
    title: 'AI Gmail meeting scheduler (3 open slots + draft reply)',
    shortDescription:
      'Detect meeting request emails, verify local availability, draft 3 open working-hour options, and create events only after time confirmation.',
    problemSolved:
      'Automates back-and-forth meeting scheduling in Gmail while strictly protecting your working hours, time zone, FreeBusy schedule, and approval control.',
    requiredServices: ['gmail', 'calendar'],
    trigger:
      'Runs when an incoming Gmail message requests a meeting, call, or availability check.',
    actions: [
      'Detects matching meeting-request emails and extracts requested date range, topic, and duration (or flags ambiguous dates for clarification).',
      'Checks Google Calendar FreeBusy availability in your local time zone across working hours, working days, and buffers to find 3 open slots.',
      'Prepares a Gmail reply draft with the 3 options waiting for approval, and creates the Calendar event only after you confirm the chosen time.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Detect incoming meeting request emails',
        reason: 'Reads meeting requests to extract requested dates and duration.',
      },
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.compose',
        label: 'Save reply drafts in Gmail',
        reason: 'Drafts scheduling replies with 3 open options for your review.',
      },
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.send',
        label: 'Send approved scheduling replies',
        reason: 'Sends your reply email only after explicit user approval.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events',
        label: 'Check availability & create confirmed events',
        reason: 'Verifies open slots in your working hours and books confirmed meetings.',
      },
    ],
    customFields: [
      {
        key: 'targetCalendar',
        label: 'Target calendar',
        placeholder: 'e.g. Primary calendar',
        defaultValue: 'Primary calendar',
      },
      {
        key: 'defaultDuration',
        label: 'Default meeting duration',
        placeholder: 'e.g. 30 minutes',
        defaultValue: '30 minutes',
      },
      {
        key: 'workingHours',
        label: 'Working hours & buffer',
        placeholder: 'e.g. 09:00-17:00 with 15 min buffer',
        defaultValue: '09:00-17:00 with 15 min buffer',
      },
      {
        key: 'defaultSlots',
        label: 'Suggested slots to propose',
        placeholder: 'e.g. 3',
        defaultValue: '3',
      },
    ],
    buildInstruction: (v) =>
      `When someone requests a meeting through Gmail, check "${v.targetCalendar || 'Primary calendar'}" availability during working hours (${v.workingHours || '09:00-17:00 with 15 min buffer'}) for a ${v.defaultDuration || '30 minutes'} meeting, draft a Gmail reply with ${v.defaultSlots || '3'} available times, wait for my approval before sending, and create the Calendar event only after the time is confirmed.`,
  },
  {
    id: 'calendar-events-from-email',
    category: 'calendar',
    title: 'Schedule meetings with availability & approval',
    shortDescription:
      'Check local working hours and FreeBusy availability before creating confirmed Google Calendar events.',
    problemSolved:
      'Eliminates double-booking and timezone mixups by always verifying open slots and pausing for your approval before creating invites.',
    requiredServices: ['calendar', 'gmail'],
    trigger:
      'Runs when a meeting email arrives or you review pending scheduling requests.',
    actions: [
      'Reads your calendar in your configured local time zone and checks FreeBusy availability.',
      'Enforces your working hours, meeting duration, and buffer time before proposing a slot.',
      'Prepares the event with custom reminders and attendee notifications, then pauses for approval.',
    ],
    permissions: [
      {
        serviceId: 'gmail',
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
        label: 'Read meeting request emails',
        reason: 'Extracts requested topic, attendees, and proposed timing.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View your calendar list',
        reason: 'Lets you pick which calendar account and time zone to use.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events',
        label: 'Create confirmed calendar events',
        reason: 'Creates the event block only after your explicit approval.',
      },
    ],
    customFields: [
      {
        key: 'targetCalendar',
        label: 'Target calendar',
        placeholder: 'e.g. Primary calendar or Work',
        defaultValue: 'Primary calendar',
      },
      {
        key: 'defaultDuration',
        label: 'Preferred meeting duration',
        placeholder: 'e.g. 30 minutes',
        defaultValue: '30 minutes',
      },
      {
        key: 'workingHours',
        label: 'Working hours & buffer',
        placeholder: 'e.g. 09:00-17:00 with 15 min buffer',
        defaultValue: '09:00-17:00 with 15 min buffer',
      },
    ],
    buildInstruction: (v) =>
      `Read meeting requests from Gmail, check availability on "${v.targetCalendar || 'Primary calendar'}" during ${v.workingHours || '09:00-17:00 with 15 min buffer'}, and create ${v.defaultDuration || '30 minutes'} Calendar events only after approval.`,
  },
  {
    id: 'calendar-check-availability-slots',
    category: 'calendar',
    title: 'Check availability & suggest open time slots',
    shortDescription:
      'Scan your calendar FreeBusy schedule in local time and suggest open meeting windows.',
    problemSolved:
      'Finds clean available slots respecting your working hours, preferred duration, and buffer rules in seconds.',
    requiredServices: ['calendar'],
    trigger:
      'Runs on demand or on your configured schedule to prepare ready-to-share meeting times.',
    actions: [
      'Queries Google Calendar events and FreeBusy blocks in your configured local time zone.',
      'Applies your working days, working hours, preferred duration, and buffer time.',
      'Suggests ranked available meeting slots without altering any events.',
    ],
    permissions: [
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View your calendars',
        reason: 'Identifies your selected calendar and its local time zone.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
        label: 'Read events & FreeBusy availability',
        reason: 'Calculates open time slots without modifying your calendar.',
      },
    ],
    customFields: [
      {
        key: 'workingHours',
        label: 'Working hours',
        placeholder: 'e.g. 09:00 to 17:00',
        defaultValue: '09:00 to 17:00',
      },
      {
        key: 'duration',
        label: 'Meeting duration & buffer',
        placeholder: 'e.g. 30 min duration, 15 min buffer',
        defaultValue: '30 min duration, 15 min buffer',
      },
    ],
    buildInstruction: (v) =>
      `Check Google Calendar availability using working hours ${v.workingHours || '09:00 to 17:00'} and ${v.duration || '30 min duration, 15 min buffer'}, and suggest available meeting time slots in my local time zone.`,
  },
  {
    id: 'calendar-detect-conflicts',
    category: 'calendar',
    title: 'Detect scheduling conflicts & buffer gaps',
    shortDescription:
      'Catch double-bookings, recurring clashes, and missing buffers with open replacement slots.',
    problemSolved:
      'Surfaces calendar clashes early in your local time zone and recommends open times to move conflicting meetings.',
    requiredServices: ['calendar'],
    trigger:
      'Runs against your upcoming 3–14 days on Google Calendar.',
    actions: [
      'Reads upcoming events (including expanded recurring series) in your local time zone.',
      'Detects overlapping start/end times and insufficient buffers between meetings.',
      'Lists every conflict alongside suggested open replacement time slots.',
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
      `Check Google Calendar over the ${v.lookahead || 'next 7 days'} to detect overlapping events or meetings with less than ${v.bufferRule || '15 minutes'} buffer and suggest available open slots.`,
  },
  {
    id: 'calendar-manage-changes-safely',
    category: 'calendar',
    title: 'Reschedule, cancel, or set reminders (with approval)',
    shortDescription:
      'Safely update event times, cancel meetings, or configure reminders with recurring & attendee controls.',
    problemSolved:
      'Prevents accidental series edits or unexpected invite blasts by requiring explicit approval first.',
    requiredServices: ['calendar'],
    trigger:
      'Runs when you inspect matching events to reschedule, cancel, or update reminder settings.',
    actions: [
      'Reads matching events and checks availability before proposing a new time.',
      'Shows recurring series vs single-occurrence scope and attendee notification impact.',
      'Applies updates, cancellations, or reminders and logs every change only after approval.',
    ],
    permissions: [
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        label: 'View calendars',
        reason: 'Resolves your selected calendar account and time zone.',
      },
      {
        serviceId: 'calendar',
        scope: 'https://www.googleapis.com/auth/calendar.events',
        label: 'Update or cancel approved events',
        reason: 'Applies reschedules, cancellations, and reminders once approved.',
      },
    ],
    customFields: [
      {
        key: 'targetEventQuery',
        label: 'Meeting keyword or title',
        placeholder: 'e.g. Client Sync',
        defaultValue: 'Weekly Sync',
      },
      {
        key: 'reminderRule',
        label: 'Reminder preference',
        placeholder: 'e.g. 15 minutes before via popup',
        defaultValue: '15 minutes before via popup',
      },
    ],
    buildInstruction: (v) =>
      `Find "${v.targetEventQuery || 'Weekly Sync'}" in Google Calendar, check availability before rescheduling, configure ${v.reminderRule || '15 minutes before via popup'} reminders, and require my approval before modifying or cancelling.`,
  },
  {
    id: 'calendar-meeting-reminders',
    category: 'calendar',
    title: 'Detect upcoming meetings & prep brief',
    shortDescription:
      'Build concise morning prep briefs with local times, attendees, video links, and conflicts.',
    problemSolved:
      'Helps you walk into every meeting prepared without scrambling for video links or agenda notes.',
    requiredServices: ['calendar'],
    trigger:
      'Runs ahead of your daily schedule or before upcoming high-priority meetings.',
    actions: [
      'Fetches upcoming Google Calendar events in chronological local-time order.',
      'Detects upcoming meetings, attendees, recurring status, conflicts, and free windows.',
      'Creates a clean prep brief and notification.',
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
        label: 'Lookahead window',
        placeholder: 'e.g. Next 24 hours',
        defaultValue: 'Next 24 hours',
      },
      {
        key: 'includeNotes',
        label: 'Brief details',
        placeholder: 'e.g. Start time, attendees, meeting link, agenda notes',
        defaultValue: 'Start time, attendees, meeting link, and description notes',
      },
    ],
    buildInstruction: (v) =>
      `Detect upcoming Google Calendar meetings in the ${v.leadTime || 'next 24 hours'} and generate clear reminders containing ${v.includeNotes || 'start time, attendees, and agenda notes'}.`,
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

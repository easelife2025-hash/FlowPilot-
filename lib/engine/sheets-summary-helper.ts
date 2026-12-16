import type { SheetsPreviewPlan } from './sheets-types';

export interface PlainEnglishSheetsSummary {
  headline: string;
  plainExplanation: string;
  safetyNote: string;
}

export function summarizeSheetsPreviewPlainEnglish(
  plan: Pick<
    SheetsPreviewPlan,
    | 'operationType'
    | 'spreadsheetTitle'
    | 'sheetTab'
    | 'readyChangeCount'
    | 'cellChanges'
    | 'appendedRows'
    | 'skippedFormulaCount'
    | 'skippedProtectedCount'
    | 'skippedDuplicateCount'
    | 'duplicateReport'
    | 'missingReport'
    | 'summaryReport'
    | 'comparisonResult'
  >
): PlainEnglishSheetsSummary {
  const sheetTitle = plan.spreadsheetTitle?.trim() || 'your spreadsheet';
  const tabName = plan.sheetTab?.trim() || 'Sheet1';
  const readyCount = plan.readyChangeCount ?? 0;

  let headline = `Reviewed "${sheetTitle}" (${tabName})`;
  let plainExplanation = `Checked values in "${tabName}" without modifying any existing data.`;

  switch (plan.operationType) {
    case 'generate_calculations': {
      headline = `Prepared ${readyCount} summary calculation cell${readyCount === 1 ? '' : 's'} (Totals & Averages)`;
      plainExplanation = `FlowPilot is adding footer/summary formulas (like SUM or AVERAGE) on "${tabName}" in "${sheetTitle}" so your existing data rows stay untouched.`;
      break;
    }
    case 'append_rows': {
      const rowCount = plan.appendedRows?.length || readyCount;
      headline = `Added ${rowCount} new expense row${rowCount === 1 ? '' : 's'} to "${sheetTitle}"`;
      plainExplanation = `Each row records extracted details (such as vendor, category, invoice date, and amount) into "${tabName}"${
        plan.skippedDuplicateCount > 0
          ? `, skipping ${plan.skippedDuplicateCount} duplicate item${plan.skippedDuplicateCount === 1 ? '' : 's'} already in your sheet`
          : ''
      }.`;
      break;
    }
    case 'clean_data':
    case 'standardize_formats': {
      headline =
        readyCount > 0
          ? `Prepared ${readyCount} clean-up edit${readyCount === 1 ? '' : 's'} in "${tabName}"`
          : `Checked "${tabName}" — formatting already looks consistent`;
      plainExplanation =
        readyCount > 0
          ? `Only the checked cells will be tidied (extra spaces, casing, dates, or number formatting) while formulas and locked cells stay safe.`
          : `No inconsistent formatting or stray values needed changes on "${tabName}".`;
      break;
    }
    case 'detect_duplicates': {
      const dupRows = plan.duplicateReport?.duplicateRowCount ?? 0;
      headline =
        dupRows > 0
          ? `Found ${dupRows} repeated row${dupRows === 1 ? '' : 's'} in "${tabName}"`
          : `No duplicate rows found in "${tabName}"`;
      plainExplanation =
        dupRows > 0
          ? `Grouped matching entries below so you can review exact row numbers before changing anything.`
          : `Scanned "${tabName}" and confirmed every checked row is unique.`;
      break;
    }
    case 'identify_missing': {
      const missingCount = plan.missingReport?.totalMissingCount ?? 0;
      headline =
        missingCount > 0
          ? `Found ${missingCount} blank or missing cell${missingCount === 1 ? '' : 's'}`
          : `No missing values found in "${tabName}"`;
      plainExplanation =
        missingCount > 0
          ? `Listed which columns have empty or placeholder values so nothing is guessed or silently filled.`
          : `All checked cells in "${tabName}" contain values.`;
      break;
    }
    case 'create_summary': {
      const rowTotal = plan.summaryReport?.totalRows ?? 0;
      headline = `Generated summary statistics across ${rowTotal} row${rowTotal === 1 ? '' : 's'}`;
      plainExplanation = `Calculated column totals, averages, and blank counts for "${tabName}" without changing your source table.`;
      break;
    }
    case 'compare_sheets': {
      const cmp = plan.comparisonResult;
      const added = cmp?.addedRows.length ?? 0;
      const removed = cmp?.removedRows.length ?? 0;
      const modified = cmp?.modifiedCells.length ?? 0;
      headline = `Compared "${cmp?.leftLabel || tabName}" vs "${cmp?.rightLabel || 'other tab'}"`;
      plainExplanation = `Found ${added} added row(s), ${removed} removed row(s), and ${modified} modified cell(s) without changing either worksheet.`;
      break;
    }
    case 'update_cells': {
      headline = `Prepared ${readyCount} cell edit${readyCount === 1 ? '' : 's'} in "${tabName}"`;
      plainExplanation = `Review each cell coordinate (like A1) and its old → new value below before applying.`;
      break;
    }
    default:
      break;
  }

  const safetyParts: string[] = [];
  if ((plan.skippedFormulaCount ?? 0) > 0) {
    safetyParts.push(
      `${plan.skippedFormulaCount} existing formula${plan.skippedFormulaCount === 1 ? '' : 's'} preserved`
    );
  }
  if ((plan.skippedProtectedCount ?? 0) > 0) {
    safetyParts.push(
      `${plan.skippedProtectedCount} locked cell${plan.skippedProtectedCount === 1 ? '' : 's'} untouched`
    );
  }
  if ((plan.skippedDuplicateCount ?? 0) > 0) {
    safetyParts.push(
      `${plan.skippedDuplicateCount} duplicate${plan.skippedDuplicateCount === 1 ? '' : 's'} skipped`
    );
  }

  const safetyNote =
    safetyParts.length > 0
      ? `Safety check: ${safetyParts.join(' · ')}.`
      : 'Safety check: Existing formulas and locked cells are protected.';

  return {
    headline,
    plainExplanation,
    safetyNote,
  };
}

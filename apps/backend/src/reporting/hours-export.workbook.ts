import writeXlsxFile, {
  getSheetData,
  type Cell,
  type Column,
} from 'write-excel-file/node';

import type {
  PeopleReport,
  PeopleReportRow,
} from './people/people-report.service';
import type { HoursExportRow } from './reporting.service';

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const MINUTES_PER_HOUR = 60;
const ENTRIES_SHEET = 'Time Entries';
const SUMMARY_SHEET = 'Employee Summary';

const HOURS_FORMAT = '0.00';
const DATE_FORMAT = 'yyyy-mm-dd';

const toHours = (minutes: number) => minutes / MINUTES_PER_HOUR;

const periodLabel = (isClosed: boolean) => (isClosed ? 'Closed' : 'Open');

const header = (title: string): Cell => ({
  value: title,
  type: String,
  fontWeight: 'bold',
});

/** Always a text cell, so a name starting with "=" is never run as a formula. */
const text = (value: string | null): Cell =>
  value === null ? null : { value, type: String };

const number = (value: number | null, format?: string): Cell =>
  value === null ? null : { value, type: Number, format };

/** An Excel date is a day, not a moment, so it is built at UTC midnight. */
const day = (date: string): Cell => ({
  value: new Date(`${date}T00:00:00Z`),
  type: Date,
  format: DATE_FORMAT,
});

const column = <T>(
  title: string,
  width: number,
  cell: (row: T) => Cell,
): Column<T> => ({ header: header(title), width, cell });

const ENTRY_COLUMNS: Column<HoursExportRow>[] = [
  column('Date', 12, (row) => day(row.date)),
  column('Person', 24, (row) => text(row.person)),
  column('Email', 28, (row) => text(row.email)),
  column('Client', 24, (row) => text(row.client)),
  column('Project', 24, (row) => text(row.project)),
  column('Activity', 20, (row) => text(row.activity)),
  column('Category', 16, (row) => text(row.category)),
  column('Billing', 14, (row) => text(row.billing)),
  column('Hours', 8, (row) => number(toHours(row.minutes), HOURS_FORMAT)),
  column('Period', 9, (row) => text(periodLabel(row.isPeriodClosed))),
];

const summaryColumns = (period: string): Column<PeopleReportRow>[] => [
  column('Person', 24, (person) => text(person.name)),
  column('Email', 28, (person) => text(person.email)),
  column('Team', 24, (person) =>
    text(person.teams.map((team) => team.name).join(', ') || null),
  ),
  column('Expected', 10, (person) =>
    number(toHours(person.expectedMinutes), HOURS_FORMAT),
  ),
  column('Logged', 10, (person) =>
    number(toHours(person.loggedMinutes), HOURS_FORMAT),
  ),
  // Nothing expected leaves nothing to measure against, as in Reports.
  column('Difference', 11, (person) =>
    number(
      person.expectedMinutes > 0
        ? toHours(person.loggedMinutes - person.expectedMinutes)
        : null,
      HOURS_FORMAT,
    ),
  ),
  column('Billable', 10, (person) =>
    number(toHours(person.billableMinutes), HOURS_FORMAT),
  ),
  column('Vacation', 10, (person) => number(person.vacationDays)),
  column('Sick leave', 10, (person) => number(person.sickLeaveDays)),
  column('Public holiday', 14, (person) => number(person.publicHolidayDays)),
  column('Part-day absences', 17, (person) =>
    number(toHours(person.partDayAbsenceMinutes), HOURS_FORMAT),
  ),
  column('Period', 9, () => text(period)),
];

/** A sheet whose bold header row stays in view while scrolling. */
const sheet = <T>(name: string, columns: Column<T>[], rows: T[]) => ({
  sheet: name,
  data: getSheetData(rows, columns),
  columns: columns.map(({ width }) => ({ width })),
  stickyRowsCount: 1,
});

/**
 * The hours export: each person's time entries, and a summary of each
 * person's hours and absences over the same finished days, as Reports' People
 * table shows them.
 */
export const buildHoursExportWorkbook = (
  rows: HoursExportRow[],
  summary: PeopleReport,
): Promise<Buffer> =>
  writeXlsxFile([
    sheet(ENTRIES_SHEET, ENTRY_COLUMNS, rows),
    sheet(
      SUMMARY_SHEET,
      summaryColumns(periodLabel(!summary.isProvisional)),
      summary.rows,
    ),
  ]).toBuffer();

/** "Mobile Squad" as "mobile-squad"; a name with no Latin letters or digits gives none. */
const fileNamePart = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * `worktrack-hours-2026-10-01-2026-10-31.xlsx`, the first day and the last day
 * counted, with the team between when the export is for one:
 * `worktrack-hours-mobile-squad-…`. Before any day is counted, it ends on the
 * first day.
 */
export const hoursExportFileName = (
  dateFrom: string,
  countedTo: string,
  teamName?: string | null,
) => {
  const team = teamName ? fileNamePart(teamName) : '';
  const lastDay = countedTo > dateFrom ? countedTo : dateFrom;
  return (
    ['worktrack-hours', team, dateFrom, lastDay].filter(Boolean).join('-') +
    '.xlsx'
  );
};

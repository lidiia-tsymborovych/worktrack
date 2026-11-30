import { strFromU8, unzipSync } from 'fflate';

import { HoursBilling } from './enums/hours-billing.enum';
import type {
  PeopleReport,
  PeopleReportRow,
} from './people/people-report.service';
import type { HoursExportRow } from './reporting.service';
import {
  buildHoursExportWorkbook,
  hoursExportFileName,
} from './hours-export.workbook';

const row: HoursExportRow = {
  date: '2026-09-15',
  person: 'Emma Clarke',
  email: 'emma.clarke@example.com',
  client: null,
  project: 'Tooling',
  activity: 'Backend',
  category: null,
  billing: HoursBilling.NON_BILLABLE,
  minutes: 450,
  isPeriodClosed: false,
};

const person = {
  name: 'Emma Clarke',
  email: 'emma.clarke@example.com',
  teams: [{ name: 'North' }, { name: 'South' }],
  expectedMinutes: 9600,
  loggedMinutes: 9900,
  billableMinutes: 6000,
  vacationDays: 3,
  sickLeaveDays: 1,
  publicHolidayDays: 0,
  partDayAbsenceMinutes: 145,
} as PeopleReportRow;

const report = (rows: PeopleReportRow[], isProvisional = false): PeopleReport =>
  ({ rows, isProvisional }) as PeopleReport;

const COLUMN = {
  date: 'A',
  email: 'C',
  client: 'D',
  project: 'E',
  category: 'G',
  hours: 'I',
  period: 'J',
};

const SUMMARY_COLUMN = {
  team: 'C',
  expected: 'D',
  logged: 'E',
  difference: 'F',
  billable: 'G',
  vacation: 'H',
  sickLeave: 'I',
  partDayAbsences: 'K',
  period: 'L',
};

interface ReadCell {
  value: string | number;
  isText: boolean;
  isFormula: boolean;
  format?: string;
  isBold: boolean;
}

interface ReadSheet {
  cell: (ref: string) => ReadCell | undefined;
  row: (index: number) => (string | number)[];
  rowCount: number;
  frozenRows: number;
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const DAY_MS = 24 * 60 * 60_000;

/** An Excel day number as the ISO date it stands for. */
const excelDay = (serial: string | number) =>
  new Date(EXCEL_EPOCH_MS + Number(serial) * DAY_MS).toISOString().slice(0, 10);

const unescapeXml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const attribute = (tag: string, name: string) =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

/**
 * Reads the file back from its XML, the way a spreadsheet app would see it:
 * each cell's value, whether it is text, a formula, bold, and its number
 * format. Enough for this export, not a general reader.
 */
const readWorkbook = async (
  rows: HoursExportRow[],
  summary = report([person]),
) => {
  const files = unzipSync(await buildHoursExportWorkbook(rows, summary));
  const xml = (path: string) => strFromU8(files[path]);

  const strings = [
    ...xml('xl/sharedStrings.xml').matchAll(/<si><t[^>]*>(.*?)<\/t><\/si>/gs),
  ].map(([, value]) => unescapeXml(value));

  const styles = xml('xl/styles.xml');
  const formats = new Map(
    [...styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"/g)].map(
      ([, id, code]) => [id, code],
    ),
  );
  const boldFonts = [...styles.matchAll(/<font>(.*?)<\/font>/gs)].map(
    ([, font]) => font.includes('<b/>'),
  );
  const cellStyles = [
    ...(/<cellXfs[^>]*>(.*?)<\/cellXfs>/s.exec(styles)?.[1] ?? '').matchAll(
      /<xf\b([^>]*)>/g,
    ),
  ].map(([, tag]) => ({
    format: formats.get(attribute(tag, 'numFmtId') ?? ''),
    isBold: boldFonts[Number(attribute(tag, 'fontId') ?? 0)] ?? false,
  }));

  const sheetNames = [
    ...xml('xl/workbook.xml').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g),
  ].map(([, name]) => unescapeXml(name));

  const readSheet = (index: number): ReadSheet => {
    const sheetXml = xml(`xl/worksheets/sheet${index + 1}.xml`);
    const cells = new Map<string, ReadCell>();

    for (const [, tag, body] of sheetXml.matchAll(
      /<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)/gs,
    )) {
      const raw = /<v>(.*?)<\/v>/s.exec(body ?? '')?.[1] ?? '';
      const isText = attribute(tag, 't') === 's';
      const style = cellStyles[Number(attribute(tag, 's') ?? 0)];

      cells.set(attribute(tag, 'r')!, {
        value: isText ? strings[Number(raw)] : Number(raw),
        isText,
        isFormula: (body ?? '').includes('<f>'),
        format: style?.format,
        isBold: style?.isBold ?? false,
      });
    }

    const rowCount = (sheetXml.match(/<row\b/g) ?? []).length;
    const row = (rowIndex: number) =>
      [...cells.entries()]
        .filter(([ref]) => ref.replace(/^[A-Z]+/, '') === String(rowIndex))
        .map(([, cell]) => cell.value);

    return {
      cell: (ref) => cells.get(ref),
      row,
      rowCount,
      frozenRows: Number(
        attribute(
          /<pane\b[^>]*\bstate="frozen"[^>]*/.exec(sheetXml)?.[0] ?? '',
          'ySplit',
        ) ?? 0,
      ),
    };
  };

  return {
    sheetNames,
    sheet: (name: string) => readSheet(sheetNames.indexOf(name)),
  };
};

const readSheet = async (rows: HoursExportRow[]) =>
  (await readWorkbook(rows)).sheet('Time Entries');

const readSummary = async (summary: PeopleReport) =>
  (await readWorkbook([row], summary)).sheet('Employee Summary');

describe('hours export workbook', () => {
  it('has the time entries, then the summary', async () => {
    const workbook = await readWorkbook([row]);

    expect(workbook.sheetNames).toEqual(['Time Entries', 'Employee Summary']);
  });

  it('has a bold, frozen header row and one row per export row', async () => {
    const sheet = await readSheet([row, { ...row, isPeriodClosed: true }]);

    expect(sheet.row(1)).toEqual([
      'Date',
      'Person',
      'Email',
      'Client',
      'Project',
      'Activity',
      'Category',
      'Billing',
      'Hours',
      'Period',
    ]);
    expect(sheet.cell('A1')?.isBold).toBe(true);
    expect(sheet.frozenRows).toBe(1);
    expect(sheet.rowCount).toBe(3);
  });

  it('writes the date as a date and hours as a number', async () => {
    const sheet = await readSheet([row]);
    const date = sheet.cell(`${COLUMN.date}2`)!;
    const hours = sheet.cell(`${COLUMN.hours}2`)!;

    expect(date.isText).toBe(false);
    // A whole day number: the day itself, with no time to shift it.
    expect(Number.isInteger(date.value)).toBe(true);
    expect(excelDay(date.value)).toBe('2026-09-15');
    expect(date.format).toBe('yyyy-mm-dd');
    expect(hours.value).toBe(7.5);
    expect(hours.format).toBe('0.00');
  });

  it('writes the email after the name, so two people with one name differ', async () => {
    const sheet = await readSheet([row]);

    expect(sheet.cell(`${COLUMN.email}2`)?.value).toBe(
      'emma.clarke@example.com',
    );
  });

  it('leaves a missing client and category empty', async () => {
    const sheet = await readSheet([row]);

    expect(sheet.cell(`${COLUMN.client}2`)).toBeUndefined();
    expect(sheet.cell(`${COLUMN.category}2`)).toBeUndefined();
  });

  it('marks each row open or closed', async () => {
    const sheet = await readSheet([row, { ...row, isPeriodClosed: true }]);

    expect(sheet.cell(`${COLUMN.period}2`)?.value).toBe('Open');
    expect(sheet.cell(`${COLUMN.period}3`)?.value).toBe('Closed');
  });

  it('keeps a name that looks like a formula as text', async () => {
    const cell = (
      await readSheet([{ ...row, project: '=HYPERLINK("x") & <b>' }])
    ).cell(`${COLUMN.project}2`)!;

    expect(cell.isText).toBe(true);
    expect(cell.isFormula).toBe(false);
    expect(cell.value).toBe('=HYPERLINK("x") & <b>');
  });

  describe('employee summary', () => {
    it('has a header row and one row per person', async () => {
      const sheet = await readSummary(report([person, person]));

      expect(sheet.row(1)).toEqual([
        'Person',
        'Email',
        'Team',
        'Expected',
        'Logged',
        'Difference',
        'Billable',
        'Vacation',
        'Sick leave',
        'Public holiday',
        'Part-day absences',
        'Period',
      ]);
      expect(sheet.rowCount).toBe(3);
    });

    it('writes hours as decimals, whole days off by reason and part-day hours apart', async () => {
      const sheet = await readSummary(report([person]));
      const value = (column: string) => sheet.cell(`${column}2`)?.value;

      expect(value(SUMMARY_COLUMN.team)).toBe('North, South');
      expect(value(SUMMARY_COLUMN.expected)).toBe(160);
      expect(value(SUMMARY_COLUMN.logged)).toBe(165);
      expect(value(SUMMARY_COLUMN.difference)).toBe(5);
      expect(value(SUMMARY_COLUMN.billable)).toBe(100);
      expect(value(SUMMARY_COLUMN.vacation)).toBe(3);
      expect(value(SUMMARY_COLUMN.sickLeave)).toBe(1);
      expect(value(SUMMARY_COLUMN.partDayAbsences)).toBeCloseTo(2.4167);
      expect(sheet.cell(`${SUMMARY_COLUMN.partDayAbsences}2`)?.format).toBe(
        '0.00',
      );
    });

    it('leaves the difference empty when nothing was expected', async () => {
      const sheet = await readSummary(
        report([{ ...person, expectedMinutes: 0 }]),
      );

      expect(sheet.cell(`${SUMMARY_COLUMN.difference}2`)).toBeUndefined();
    });

    it('reads Closed only when every month of the range is locked', async () => {
      const period = async (isProvisional: boolean) =>
        (await readSummary(report([person], isProvisional))).cell(
          `${SUMMARY_COLUMN.period}2`,
        )?.value;

      expect(await period(false)).toBe('Closed');
      expect(await period(true)).toBe('Open');
    });
  });

  it('names the file after the days counted, and the team when it is for one', () => {
    expect(hoursExportFileName('2026-09-01', '2026-09-30')).toBe(
      'worktrack-hours-2026-09-01-2026-09-30.xlsx',
    );
    expect(
      hoursExportFileName('2026-09-01', '2026-09-30', 'Mobile Squad & QA'),
    ).toBe('worktrack-hours-mobile-squad-qa-2026-09-01-2026-09-30.xlsx');
    expect(hoursExportFileName('2026-09-01', '2026-09-30', '★ ★')).toBe(
      'worktrack-hours-2026-09-01-2026-09-30.xlsx',
    );
    // Nothing counted yet: it ends on the first day.
    expect(hoursExportFileName('2026-09-01', '2026-08-31')).toBe(
      'worktrack-hours-2026-09-01-2026-09-01.xlsx',
    );
  });
});

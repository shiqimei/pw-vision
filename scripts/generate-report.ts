#!/usr/bin/env bun
import { parseArgs } from "util";
import { readFileSync, existsSync } from "fs";
import ExcelJS from "exceljs";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    results: { type: "string", default: "test-reports/results.json" },
    output: { type: "string", default: "test-reports/test-report.xlsx" },
    screenshots: { type: "string", default: "test-reports/screenshots" },
  },
});

interface TestResult {
  id: number | string;
  scenarioId?: string;
  description: string;
  steps: string[];
  expected: string;
  actual: string;
  status: "PASS" | "FAIL" | "ERROR";
  screenshots: string[];
  notes?: string;
}

interface TestReport {
  appName: string;
  url: string;
  timestamp: string;
  mode?: "requirements" | "explore";
  testPlanPath?: string;
  results: TestResult[];
}

let report: TestReport;

if (values.results!.endsWith(".jsonl")) {
  const lines = readFileSync(values.results!, "utf-8").trim().split("\n").filter((l) => l.trim());
  if (lines.length === 0) throw new Error("results.jsonl is empty");
  const meta = JSON.parse(lines[0]) as Omit<TestReport, "results">;
  const results = lines.slice(1).map((l) => JSON.parse(l) as TestResult);
  report = { ...meta, results };
} else {
  report = JSON.parse(readFileSync(values.results!, "utf-8"));
}

const passed = report.results.filter((r) => r.status === "PASS").length;
const failed = report.results.filter((r) => r.status === "FAIL").length;
const errors = report.results.filter((r) => r.status === "ERROR").length;

// Load scenario names from test plan (for scenario group headers)
const scenarioNames = new Map<string, string>();
if (report.testPlanPath && existsSync(report.testPlanPath)) {
  try {
    const plan = JSON.parse(readFileSync(report.testPlanPath, "utf-8"));
    for (const scenario of (plan.scenarios || [])) {
      scenarioNames.set(scenario.id, scenario.name);
    }
  } catch {
    // test plan unreadable — scenario headers show id only
  }
}

const workbook = new ExcelJS.Workbook();
const sheet = workbook.addWorksheet("测试报告");

const thinBorder: Partial<ExcelJS.Borders> = {
  top: { style: "thin" },
  left: { style: "thin" },
  bottom: { style: "thin" },
  right: { style: "thin" },
};

// Column widths (set early so merges work correctly)
sheet.columns = [
  { width: 8 },  // A: 测试点
  { width: 22 }, // B: 测试描述
  { width: 45 }, // C: 测试步骤
  { width: 28 }, // D: 预期结果
  { width: 28 }, // E: 实际结果
  { width: 12 }, // F: 测试结果
  { width: 28 }, // G: 备注
  { width: 35 }, // H: 截图
];

// --- Summary section ---
const summaryLabelStyle: Partial<ExcelJS.Style> = {
  font: { bold: true, size: 11 },
  fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } },
  border: thinBorder,
  alignment: { vertical: "middle", horizontal: "right" },
};
const summaryValueStyle: Partial<ExcelJS.Style> = {
  font: { size: 11 },
  border: thinBorder,
  alignment: { vertical: "middle", horizontal: "left" },
};

const isExploreMode = report.mode === "explore";
const appLabel = isExploreMode ? `${report.appName} (探索模式)` : report.appName;

// Count unique scenarios in explore mode
const scenarioCount = isExploreMode
  ? new Set(report.results.map((r) => r.scenarioId).filter(Boolean)).size
  : 0;

const row1 = sheet.addRow(["应用", appLabel, "地址", report.url]);
row1.height = 24;
row1.getCell(1).style = summaryLabelStyle as ExcelJS.Style;
row1.getCell(2).style = summaryValueStyle as ExcelJS.Style;
row1.getCell(3).style = summaryLabelStyle as ExcelJS.Style;
// Merge D1:H1 for long URL
sheet.mergeCells("D1:H1");
row1.getCell(4).style = { ...summaryValueStyle, font: { size: 10, color: { argb: "FF4472C4" } } } as ExcelJS.Style;

const resultSummary = isExploreMode
  ? `${scenarioCount} 场景 / ${report.results.length} 用例 — ${passed} 通过 / ${failed} 失败 / ${errors} 异常`
  : `${passed} 通过 / ${failed} 失败 / ${errors} 异常`;

const row2 = sheet.addRow(["日期", report.timestamp, "结果", resultSummary]);
row2.height = 24;
row2.getCell(1).style = summaryLabelStyle as ExcelJS.Style;
row2.getCell(2).style = summaryValueStyle as ExcelJS.Style;
row2.getCell(3).style = summaryLabelStyle as ExcelJS.Style;
sheet.mergeCells("D2:H2");
row2.getCell(4).style = summaryValueStyle as ExcelJS.Style;

// Blank separator row (thin)
const sepRow = sheet.addRow([]);
sepRow.height = 6;

// --- Header row ---
const headerRow = sheet.addRow([
  "测试点",
  "测试描述",
  "测试步骤",
  "预期结果",
  "实际结果",
  "测试结果",
  "备注",
  "截图",
]);
headerRow.height = 28;
headerRow.eachCell((cell) => {
  cell.font = { bold: true, size: 11, color: { argb: "FFFFFFFF" } };
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF4472C4" } };
  cell.border = thinBorder;
  cell.alignment = { vertical: "middle", horizontal: "center" };
});

// Freeze below header
sheet.views = [{ state: "frozen", ySplit: 4 }];

const statusColors: Record<string, string> = {
  PASS: "FF92D050",  // green
  FAIL: "FFFF4444",  // red
  ERROR: "FFFFC000", // orange
};

let imageIdx = 0;
let lastScenarioId: string | undefined;
let dataRowIndex = 0;

for (const r of report.results) {
  // Insert scenario group header row in explore mode
  if (isExploreMode && r.scenarioId && r.scenarioId !== lastScenarioId) {
    lastScenarioId = r.scenarioId;
    const rawName = scenarioNames.get(r.scenarioId);
    const scenarioName = rawName?.replace(/^测试点\d+\s*[-—]\s*/, "") ?? rawName;
    const scenarioLabel = scenarioName ? `${r.scenarioId}  ${scenarioName}` : r.scenarioId;
    const scenarioRow = sheet.addRow([scenarioLabel, "", "", "", "", "", "", ""]);
    scenarioRow.height = 24;
    const rowNum = scenarioRow.number;
    sheet.mergeCells(`A${rowNum}:H${rowNum}`);
    scenarioRow.getCell(1).font = { bold: true, size: 10, color: { argb: "FF333333" } };
    scenarioRow.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8E8E8" } };
    scenarioRow.getCell(1).border = thinBorder;
    scenarioRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    dataRowIndex = 0;
  }

  const isEvenRow = dataRowIndex % 2 === 1;
  const rowBg = isEvenRow ? "FFF5F7FA" : "FFFFFFFF";
  dataRowIndex++;

  const row = sheet.addRow([
    r.id,
    r.description,
    r.steps.join(" → "),
    r.expected,
    r.actual,
    r.status === "PASS" ? "通过" : r.status === "FAIL" ? "失败" : "异常",
    r.notes || "",
    "",
  ]);

  // Default row height & style for all data cells
  row.height = 60;
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.border = thinBorder;
    cell.alignment = {
      vertical: "middle",
      horizontal: colNumber === 1 || colNumber === 6 ? "center" : "left",
      wrapText: true,
    };
    cell.font = { size: 10 };
    if (colNumber !== 6) {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: rowBg } };
    }
  });

  // Color the status cell
  const statusCell = row.getCell(6);
  statusCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: statusColors[r.status] || "FFFFFFFF" },
  };
  statusCell.font = { bold: true, size: 10, color: { argb: r.status === "PASS" ? "FF000000" : "FFFFFFFF" } };

  // Embed screenshot for FAIL/ERROR
  if ((r.status === "FAIL" || r.status === "ERROR") && r.screenshots.length > 0) {
    const screenshotPath = `${values.screenshots}/${r.screenshots[r.screenshots.length - 1]}`;
    if (existsSync(screenshotPath)) {
      const imgId = workbook.addImage({
        filename: screenshotPath,
        extension: "png",
      });

      const rowNum = row.number;
      row.height = 160;

      sheet.addImage(imgId, {
        tl: { col: 7, row: rowNum - 1 },
        ext: { width: 350, height: 150 },
      });
      imageIdx++;
    }
  }
}

await workbook.xlsx.writeFile(values.output!);
console.log(`XLSX report written to ${values.output}`);

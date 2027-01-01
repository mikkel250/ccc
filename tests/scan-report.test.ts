import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FLOORS,
  findPrivatePaths,
  parseGitleaksCommitCount,
  reportExport,
  reportGitleaks,
  reportSemgrep,
  reportShellcheck,
  reportTrivy,
  reportZizmor,
} from "../scripts/security/scan-report.mjs";

/** Invented value standing in for matched text a scanner reports. */
const MATCHED_TEXT = "zz-matched-text-must-not-print";

function output(report: { lines: string[] }): string {
  return report.lines.join("\n");
}

function semgrepDoc(scanned: string[], extra: Record<string, unknown> = {}) {
  return { paths: { scanned }, results: [], errors: [], ...extra };
}

function manyPaths(count: number, dir: string): string[] {
  return Array.from({ length: count }, (_, i) => `${dir}/file-${i}.ts`);
}

describe("findPrivatePaths", () => {
  it("flags .env files and anything under a secrets directory", () => {
    assert.deepEqual(
      findPrivatePaths([
        ".env",
        ".env.local",
        "app/.env.production",
        "secrets/master-cv.json",
        "app/secrets/key.txt",
      ]),
      [".env", ".env.local", "app/.env.production", "secrets/master-cv.json", "app/secrets/key.txt"]
    );
  });

  it("allows .env.example and names that only resemble private paths", () => {
    assert.deepEqual(
      findPrivatePaths([".env.example", "app/api/lib/env.ts", "docs/secrets-handling.md", "tests/env.test.ts"]),
      []
    );
  });
});

describe("reportExport", () => {
  it("passes a tree with files and no private path", () => {
    const report = reportExport(["package.json", ".env.example"]);
    assert.equal(report.failed, false);
    assert.match(output(report), /^export: 2 files$/m);
  });

  it("fails and names each private path", () => {
    const report = reportExport(["package.json", "secrets/pack.json", ".env"]);
    assert.equal(report.failed, true);
    assert.match(output(report), /private path: secrets\/pack\.json/);
    assert.match(output(report), /private path: \.env$/m);
  });

  it("fails on an empty tree", () => {
    const report = reportExport([]);
    assert.equal(report.failed, true);
    assert.match(output(report), /no files to scan/);
  });
});

describe("reportShellcheck", () => {
  it("passes a clean report that covers enough files", () => {
    const report = reportShellcheck({ comments: [] }, FLOORS.shellcheckFiles);
    assert.equal(report.failed, false);
    assert.match(output(report), new RegExp(`^shellcheck: ${FLOORS.shellcheckFiles} files, 0 findings$`, "m"));
  });

  it("prints level, file, line and code but never the message", () => {
    const report = reportShellcheck(
      {
        comments: [
          { file: "dev/up.sh", line: 3, level: "warning", code: 2115, message: MATCHED_TEXT },
        ],
      },
      FLOORS.shellcheckFiles
    );
    assert.equal(report.failed, true);
    assert.match(output(report), /^ {2}warning dev\/up\.sh:3 SC2115$/m);
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("fails a clean report that covers too few files", () => {
    const report = reportShellcheck({ comments: [] }, FLOORS.shellcheckFiles - 1);
    assert.equal(report.failed, true);
    assert.match(output(report), /shellcheck: expected at least \d+ files/);
  });
});

describe("parseGitleaksCommitCount", () => {
  it("reads the commit count from the gitleaks log", () => {
    assert.equal(parseGitleaksCommitCount("8:13PM INF 690 commits scanned.\n8:13PM INF no leaks found\n"), 690);
  });

  it("returns 0 when the log has no count", () => {
    assert.equal(parseGitleaksCommitCount("8:13PM ERR something else\n"), 0);
    assert.equal(parseGitleaksCommitCount(""), 0);
  });
});

describe("reportGitleaks", () => {
  it("passes when commits were scanned and nothing was found", () => {
    const report = reportGitleaks([], 690);
    assert.equal(report.failed, false);
    assert.match(output(report), /^gitleaks: 690 commits scanned, 0 findings$/m);
  });

  it("prints rule, file, line and commit but never the match or secret", () => {
    const report = reportGitleaks(
      [
        {
          RuleID: "github-pat",
          File: "config/settings.txt",
          StartLine: 4,
          Commit: "0123456789abcdef0123456789abcdef01234567",
          Match: MATCHED_TEXT,
          Secret: MATCHED_TEXT,
          Message: MATCHED_TEXT,
          Email: "invented.person@example.invalid",
        },
      ],
      12
    );
    assert.equal(report.failed, true);
    assert.match(
      output(report),
      /^ {2}github-pat config\/settings\.txt:4 commit 0123456789abcdef0123456789abcdef01234567$/m
    );
    assert.equal(output(report).includes(MATCHED_TEXT), false);
    assert.equal(output(report).includes("invented.person"), false);
  });

  it("fails when no commits were scanned", () => {
    const report = reportGitleaks([], 0);
    assert.equal(report.failed, true);
    assert.match(output(report), /gitleaks: scanned no commits/);
  });
});

describe("reportTrivy", () => {
  it("passes a clean report that includes package-lock.json", () => {
    const report = reportTrivy({ Results: [{ Target: "package-lock.json" }] });
    assert.equal(report.failed, false);
    assert.match(output(report), /^trivy: 1 targets, 0 HIGH\/CRITICAL findings$/m);
  });

  it("lists a vulnerability with its package and versions", () => {
    const report = reportTrivy({
      Results: [
        {
          Target: "package-lock.json",
          Vulnerabilities: [
            {
              VulnerabilityID: "CVE-2000-0001",
              Severity: "HIGH",
              PkgName: "invented-package",
              InstalledVersion: "1.0.0",
              FixedVersion: "1.0.1, 2.0.0",
              Title: MATCHED_TEXT,
            },
          ],
        },
      ],
    });
    assert.equal(report.failed, true);
    assert.match(
      output(report),
      /^ {2}HIGH package-lock\.json CVE-2000-0001 invented-package 1\.0\.0 \(fixed in 1\.0\.1, 2\.0\.0\)$/m
    );
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("lists a failed misconfiguration and skips passed checks", () => {
    const report = reportTrivy({
      Results: [
        { Target: "package-lock.json" },
        {
          Target: "dev/Dockerfile",
          Misconfigurations: [
            { ID: "DS-0002", Severity: "HIGH", Status: "FAIL", CauseMetadata: { StartLine: 2 }, Message: MATCHED_TEXT },
            { ID: "DS-0001", Severity: "HIGH", Status: "PASS" },
          ],
        },
      ],
    });
    assert.equal(report.failed, true);
    assert.match(output(report), /^ {2}HIGH dev\/Dockerfile:2 DS-0002$/m);
    assert.equal(output(report).includes("DS-0001"), false);
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("lists a secret by rule, file and line but never its match", () => {
    const report = reportTrivy({
      Results: [
        { Target: "package-lock.json" },
        {
          Target: "config/settings.txt",
          Secrets: [{ RuleID: "github-pat", Severity: "CRITICAL", StartLine: 7, Match: MATCHED_TEXT, Code: { Lines: [{ Content: MATCHED_TEXT }] } }],
        },
      ],
    });
    assert.equal(report.failed, true);
    assert.match(output(report), /^ {2}CRITICAL config\/settings\.txt:7 github-pat$/m);
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("fails a clean report with no targets", () => {
    const report = reportTrivy({ Results: [] });
    assert.equal(report.failed, true);
    assert.match(output(report), /trivy: expected at least \d+ targets/);
  });

  it("fails a clean report that did not scan package-lock.json", () => {
    const report = reportTrivy({ Results: [{ Target: "dev/Dockerfile" }] });
    assert.equal(report.failed, true);
    assert.match(output(report), /trivy: package-lock\.json was not scanned/);
  });
});

describe("reportSemgrep", () => {
  const enough = [...manyPaths(FLOORS.semgrepFiles, "app"), "tests/route.test.ts"];

  it("passes a clean report that covers enough files and tests/", () => {
    const report = reportSemgrep(semgrepDoc(enough));
    assert.equal(report.failed, false);
    assert.match(
      output(report),
      new RegExp(`^semgrep: ${enough.length} files \\(1 under tests/\\), 0 findings, 0 errors$`, "m")
    );
  });

  it("prints severity, file, line and rule but never the matched lines", () => {
    const report = reportSemgrep(
      semgrepDoc(enough, {
        results: [
          {
            check_id: "javascript.lang.security.audit.spawn-shell-true.spawn-shell-true",
            path: "tests/route.test.ts",
            start: { line: 120 },
            extra: { severity: "ERROR", lines: MATCHED_TEXT, message: MATCHED_TEXT },
          },
        ],
      })
    );
    assert.equal(report.failed, true);
    assert.match(
      output(report),
      /^ {2}ERROR tests\/route\.test\.ts:120 javascript\.lang\.security\.audit\.spawn-shell-true\.spawn-shell-true$/m
    );
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("fails on a scanner error and prints its type and location but never its message", () => {
    const report = reportSemgrep(
      semgrepDoc(enough, {
        errors: [
          {
            type: ["PartialParsing", [{ path: "app/api/lib/gmail-body.ts", start: { line: 47 } }]],
            level: "warn",
            path: "app/api/lib/gmail-body.ts",
            message: MATCHED_TEXT,
          },
        ],
      })
    );
    assert.equal(report.failed, true);
    assert.match(output(report), /^ {2}error: PartialParsing app\/api\/lib\/gmail-body\.ts:47$/m);
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("fails a clean report that covers too few files", () => {
    const report = reportSemgrep(semgrepDoc(["app/a.ts", "tests/a.test.ts"]));
    assert.equal(report.failed, true);
    assert.match(output(report), /semgrep: expected at least \d+ files/);
  });

  it("fails a clean report that scanned nothing under tests/", () => {
    const report = reportSemgrep(semgrepDoc(manyPaths(FLOORS.semgrepFiles + 50, "app")));
    assert.equal(report.failed, true);
    assert.match(output(report), /semgrep: tests\/ was not scanned/);
  });
});

describe("reportZizmor", () => {
  it("passes a clean report over the expected workflow files", () => {
    const report = reportZizmor([], FLOORS.zizmorWorkflows);
    assert.equal(report.failed, false);
    assert.match(output(report), new RegExp(`^zizmor: ${FLOORS.zizmorWorkflows} workflow files, 0 findings$`, "m"));
  });

  it("prints severity, file, line and audit for the primary location", () => {
    const report = reportZizmor(
      [
        {
          ident: "unpinned-uses",
          desc: MATCHED_TEXT,
          ignored: false,
          determinations: { severity: "High" },
          locations: [
            {
              symbolic: { key: { Local: { verbatim_path: ".github/workflows/ci.yml" } }, kind: "Hidden" },
              concrete: { location: { start_point: { row: 3 } }, feature: MATCHED_TEXT },
            },
            {
              symbolic: { key: { Local: { verbatim_path: ".github/workflows/ci.yml" } }, kind: "Primary" },
              concrete: { location: { start_point: { row: 23 } }, feature: MATCHED_TEXT },
            },
          ],
        },
      ],
      2
    );
    assert.equal(report.failed, true);
    assert.match(output(report), /^ {2}High \.github\/workflows\/ci\.yml:24 unpinned-uses$/m);
    assert.equal(output(report).includes(MATCHED_TEXT), false);
  });

  it("counts an ignored finding without failing on it", () => {
    const report = reportZizmor(
      [
        {
          ident: "artipacked",
          ignored: true,
          determinations: { severity: "Medium" },
          locations: [],
        },
      ],
      2
    );
    assert.equal(report.failed, false);
    assert.match(output(report), /^zizmor: 2 workflow files, 0 findings, 1 ignored$/m);
  });

  it("fails when a workflow file is missing", () => {
    const report = reportZizmor([], FLOORS.zizmorWorkflows - 1);
    assert.equal(report.failed, true);
    assert.match(output(report), /zizmor: expected at least \d+ workflow files/);
  });
});

describe("a malformed report", () => {
  const scanned = [...manyPaths(FLOORS.semgrepFiles, "app"), "tests/route.test.ts"];
  const lockfile = { Target: "package-lock.json" };
  const files = FLOORS.shellcheckFiles;
  const workflows = FLOORS.zizmorWorkflows;

  const cases: [string, () => { lines: string[]; failed: boolean }, string][] = [
    ["shellcheck without comments", () => reportShellcheck({}, files), "shellcheck: malformed report: comments"],
    ["shellcheck with a non-object comment", () => reportShellcheck({ comments: ["x"] }, files), "shellcheck: malformed report: comments[]"],
    ["gitleaks that is not an array", () => reportGitleaks({}, 3), "gitleaks: malformed report: findings"],
    ["gitleaks that is null", () => reportGitleaks(null, 3), "gitleaks: malformed report: findings"],
    ["trivy without Results", () => reportTrivy({}), "trivy: malformed report: Results"],
    ["trivy with a result without a Target", () => reportTrivy({ Results: [lockfile, {}] }), "trivy: malformed report: Results[].Target"],
    [
      "trivy with Vulnerabilities of the wrong type",
      () => reportTrivy({ Results: [{ ...lockfile, Vulnerabilities: {} }] }),
      "trivy: malformed report: Vulnerabilities",
    ],
    [
      "trivy with Secrets of the wrong type",
      () => reportTrivy({ Results: [{ ...lockfile, Secrets: "x" }] }),
      "trivy: malformed report: Secrets",
    ],
    [
      "trivy with a misconfiguration without a Status",
      () => reportTrivy({ Results: [{ ...lockfile, Misconfigurations: [{ ID: "DS-0002" }] }] }),
      "trivy: malformed report: Misconfigurations[].Status",
    ],
    ["semgrep without results", () => reportSemgrep({ paths: { scanned }, errors: [] }), "semgrep: malformed report: results"],
    ["semgrep without errors", () => reportSemgrep({ paths: { scanned }, results: [] }), "semgrep: malformed report: errors"],
    [
      "semgrep with a scanned path that is not a string",
      () => reportSemgrep(semgrepDoc([...scanned, 1 as unknown as string])),
      "semgrep: malformed report: paths.scanned[]",
    ],
    ["semgrep without paths", () => reportSemgrep({ results: [], errors: [] }), "semgrep: malformed report: paths.scanned"],
    ["zizmor that is not an array", () => reportZizmor({}, workflows), "zizmor: malformed report: findings"],
    ["zizmor with a finding without ignored", () => reportZizmor([{ ident: "x" }], workflows), "zizmor: malformed report: findings[].ignored"],
  ];

  for (const [name, build, line] of cases) {
    it(`fails: ${name}`, () => {
      const report = build();
      assert.equal(report.failed, true);
      assert.ok(report.lines.includes(line), output(report));
    });
  }
});

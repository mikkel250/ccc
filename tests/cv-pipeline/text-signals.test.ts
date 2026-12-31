import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSupport,
  extractJobTerms,
  extractNumbers,
  extractTerms,
  hedgeClassesFor,
  normaliseText,
  numbersMatch,
  unsafePatternReason,
  type HedgeClass,
} from "../../app/api/lib/cv-pipeline/text-signals";

function matches(line: string, fact: string): boolean {
  const wanted = extractNumbers(line);
  const available = extractNumbers(fact);
  assert.ok(wanted.length > 0, `no number found in: ${line}`);
  return wanted.every((n) => available.some((m) => numbersMatch(n, m)));
}

describe("number extraction and matching", () => {
  const same: [string, string][] = [
    ["served 1,200 users", "1200 users"],
    ["served 1.2K users", "1,200 users"],
    ["a $1.2M budget", "budget of $1,200,000"],
    ["a $1.2 million budget", "budget of $1.2M"],
    ["$2B in volume", "2 billion dollars in volume"],
    ["cut cost 40%", "cut cost by 40 percent"],
    ["cut cost by forty percent", "cut cost 40%"],
    ["99.9% uptime", "uptime of 99.9 %"],
    ["made it 3x faster", "three times faster"],
    ["tripled output", "3x output"],
    ["from $50K to $100K", "$50-100K"],
    ["$50K", "$50K to $100K"],
    ["$1.5M", "$1.2M-$1.5M"],
    ["20K users", "10K-20K users"],
    ["twelve clinics", "12 clinics"],
    ["two dozen clinics", "24 clinics"],
    ["half a dozen clinics", "six clinics"],
    ["a hundred clinics", "100 clinics"],
    ["two hundred and fifty clinics", "250 clinics"],
    ["five thousand records", "5,000 records"],
    ["thousands of records", "sorted thousands of records"],
    ["halved the cost", "cut cost by 50%"],
    ["cut cost in half", "cut cost by 1/2"],
    ["cut cost by a third", "cut cost by 33%"],
    ["cut cost by a third", "cut cost by 33.3%"],
    ["cut cost by a third", "cut cost by 1/3"],
    ["cut cost by a quarter", "cut cost by 25%"],
    ["cut cost by two-thirds", "cut cost by 67%"],
    ["10+ years", "10 yrs"],
    ["a 3-day setup", "setup took three days"],
    ["cut from 40 minutes to 5", "from 40 minutes to 5 minutes"],
    ["30ms responses", "responses in 30 milliseconds"],
  ];
  for (const [line, fact] of same) {
    it(`"${line}" traces to "${fact}"`, () => assert.equal(matches(line, fact), true));
  }

  const different: [string, string][] = [
    ["cut cost 40%", "hired 40 people"],
    ["served 50K users", "served 50 users"],
    ["a $50K budget", "a €50K budget"],
    ["cut cost by a third", "served 33 clinics"],
    ["10 years of work", "a team of 10 engineers"],
    ["30 ms", "30 seconds"],
    ["tens of thousands of users", "thousands of users"],
    ["in 2019", "2,019 users"],
    ["doubled output", "3x output"],
    ["eleven clinics", "12 clinics"],
    ["10K-20K users", "10K users"],
  ];
  for (const [line, fact] of different) {
    it(`"${line}" does not trace to "${fact}"`, () => assert.equal(matches(line, fact), false));
  }

  it("marks plain four-digit years as years", () => {
    assert.deepEqual(
      extractNumbers("In 2021 we moved 2,021 records for $2021").map((n) => n.isYear),
      [true, false, false]
    );
  });

  it("leaves digits inside names, and idioms with one, out of the numbers", () => {
    for (const text of ["p95 on EC2 with K8s", "GPT-4", "version 3.11.2", "one of the teams", "a third-party API"]) {
      assert.deepEqual(extractNumbers(text), [], text);
    }
  });

  it("separates word ordinals so the checker can ignore them", () => {
    const [first, digit] = extractNumbers("the second hire, 10th overall");
    assert.equal(first.wordOrdinal, true);
    assert.equal(digit.wordOrdinal, false);
  });
});

describe("hedgeClassesFor", () => {
  const classes: HedgeClass[] = [
    { id: "approximate", label: "about", before: ["about", "~"], after: ["or so"] },
    { id: "estimate", label: "estimated", before: ["estimated"], wide: ["estimated"], after: ["estimated"] },
    { id: "upper_bound", label: "under", before: ["under", "no more than"], after: ["or less"] },
    { id: "lower_bound", label: "more than", before: ["over", "more than"], after: ["+", "or more"] },
  ];
  const config = { windowTokens: 4, wideWindowTokens: 8, afterWindowTokens: 3, ignore: ["over the past"], classes };
  function hedges(text: string, index = 0): string[] {
    const normalised = normaliseText(text);
    return [...hedgeClassesFor(normalised, extractNumbers(normalised), index, config)].sort();
  }

  it("finds a hedge just before or just after the number", () => {
    assert.deepEqual(hedges("cut cost by about 40%"), ["approximate"]);
    assert.deepEqual(hedges("cut cost by ~40%"), ["approximate"]);
    assert.deepEqual(hedges("an estimated saving of $40K"), ["estimate"]);
    assert.deepEqual(hedges("40+ tickets"), ["lower_bound"]);
    assert.deepEqual(hedges("40%+ of tickets"), ["lower_bound"]);
    assert.deepEqual(hedges("40 tickets or more"), ["lower_bound"]);
    assert.deepEqual(hedges("saved 40% (estimated)"), ["estimate"]);
  });

  it("shares a hedge across a range but not across separate numbers", () => {
    assert.deepEqual(hedges("about 30 to 40 people", 1), ["approximate"]);
    assert.deepEqual(hedges("about 30 people, 40 sites", 1), []);
  });

  it("prefers the longer phrase and skips ignored phrases and distant words", () => {
    assert.deepEqual(hedges("no more than 5 people"), ["upper_bound"]);
    assert.deepEqual(hedges("over the past 2 years"), []);
    assert.deepEqual(hedges("Estimated yearly saving for the whole clinic group: 40%"), ["estimate"]);
    assert.deepEqual(hedges("wrote about the very long journey of 5 people"), []);
  });
});

describe("terms", () => {
  const rules = { exempt: ["I", "May"], capitalisedOnly: ["team"], aliases: [["PostgreSQL", "Postgres"], ["AWS", "Amazon Web Services"]] };
  const texts = (text: string, all = false) => extractTerms(text, rules, { includeInitial: all }).map((t) => t.text);

  it("takes mid-sentence capitals, acronyms and names with inner capitals, digits or symbols", () => {
    assert.deepEqual(texts("Built APIs with Docker, GitHub, Node.js, C++ and EC2."), [
      "APIs", "Docker", "GitHub", "Node.js", "C++", "EC2",
    ]);
  });

  it("skips a plain first word unless asked, and skips exempt words and plain numbers", () => {
    assert.deepEqual(texts("Docker builds. Kafka too, says I in May of 2020 with 30ms"), []);
    assert.deepEqual(texts("Docker, Kafka", true), ["Docker", "Kafka"]);
  });

  it("treats spelling variants and aliases as the same term", () => {
    const support = buildSupport(["NodeJS on Postgres, CI/CD, Amazon Web Services, one API"], rules);
    for (const term of ["Node.js", "PostgreSQL", "CI", "CD", "AWS", "APIs"]) {
      const [found] = extractTerms(term, rules, { includeInitial: true });
      assert.equal(support.has(found.key), true, term);
    }
    const [other] = extractTerms("MySQL", rules, { includeInitial: true });
    assert.equal(support.has(other.key), false);
  });

  it("keeps .NET apart from the ordinary word net", () => {
    const [dotnet] = extractTerms(".NET", rules, { includeInitial: true });
    assert.equal(buildSupport(["net savings"], rules).has(dotnet.key), false);
  });

  it("collects names from a job description but not its ordinary words", () => {
    const jd = [
      "About The Role:",
      "- Kafka, Terraform and dbt",
      "- Snowflake",
      "Our Billing group cares about billing. Tools (e.g. Airflow). Join the Team.",
    ].join("\n");
    const terms = extractJobTerms(jd, rules);
    for (const key of ["kafka", "terraform", "snowflake", "airflow"]) assert.equal(terms.has(key), true, key);
    for (const key of ["role", "billing", "team"]) assert.equal(terms.has(key), false, key);
  });
});

describe("unsafePatternReason", () => {
  const MAX = 200;
  it("rejects backreferences, nested unlimited repeats and over-long patterns", () => {
    const unsafe: [string, string][] = [
      ["(a+)+$", "nested_quantifier"],
      ["(?:a*)*", "nested_quantifier"],
      ["(\\w+\\s?){2,}", "nested_quantifier"],
      ["((a+)b)*c", "nested_quantifier"],
      ["((?:a|b+)?)+", "nested_quantifier"],
      ["(?<word>[a-z]+\\s*)+end", "nested_quantifier"],
      ["(a)\\1", "backreference"],
      ["(?<n>a)\\k<n>", "backreference"],
      ["a".repeat(MAX + 1), "too_long"],
    ];
    for (const [source, reason] of unsafe) assert.equal(unsafePatternReason(source, MAX), reason, source);
  });

  it("accepts ordinary patterns, escaped brackets and repeats inside a character class", () => {
    const safe = [
      "\\bleverag(?:e|es|ed|ing)\\b",
      "\\ball\\s+(?:of\\s+)?(?:(?:the|our)\\s+)?(?<noun>[a-z0-9]+)",
      "(?<!\\b(?:above|at)\\s)\\bzero[\\s-]+(?!to\\b)(?<noun>[a-z]+)",
      "\\(a+\\)+",
      "(?:[+*]){1,3}x+",
      "(?:ab|cd){2,5}e*",
      "(?:[^)]+)\\s",
    ];
    for (const source of safe) assert.equal(unsafePatternReason(source, MAX), undefined, source);
  });
});

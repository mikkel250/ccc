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
  sentenceSpans,
  countsSameNoun,
  disallowedCharacters,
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
    // Multiplier signs with or without a space.
    ["made it 3 x faster", "3x faster"],
    ["made it 3× faster", "three times faster"],
    ["made it 3 × faster", "3x faster"],
    ["made it 3X faster", "tripled speed"],
    // Percent in every spelling is one unit; percentage points are another.
    ["cut it 35 percent", "cut it 35%"],
    ["cut it 35 pct", "cut it by 35 per cent"],
    ["a gain of 35 percentage points", "up 35 points"],
    ["a gain of 35 pp", "up 35 percentage points"],
    ["a 35-point gain", "up 35 percentage points"],
    // Number words, scale suffixes and currency signs.
    ["twenty clinics", "20 clinics"],
    ["seventeen clinics", "17 clinics"],
    ["3 engineers", "three engineers"],
    ["saved $120K", "saved $120,000"],
    ["saved $120k", "saved 120,000 dollars"],
    ["2bn requests", "2 billion requests"],
    ["5M users", "5 million users"],
    ["5m users", "5,000,000 users"],
    ["£3 million", "£3M"],
    // After an amount, `a quarter` is the period it is paid over, not a fraction.
    ["saved $20K a quarter", "saved $20K quarterly"],
    ["30 a quarter", "30 per quarter"],
    // Every spelling of a period, next to the amount or after what it counts.
    ["$120K/yr", "$120K a year"],
    ["$120K per annum", "$120K annually"],
    ["a $120K-a-year contract", "$120K yearly"],
    ["$120K (estimated) a year", "$120K each year"],
    ["$10K to $20K a month", "$10-20K monthly"],
    ["30 customer tickets daily", "30 customer tickets a day"],
    ["30 tickets per working day", "30 tickets/day"],
    ["40 weekly bookings", "40 bookings a week"],
    ["30 tickets a quarter", "30 tickets per quarter"],
    ["40 hours a week", "40 hrs/wk"],
    ["annual savings of $120K", "$120K a year"],
    ["$120K a year", "Annual savings of about $120K"],
    ["$120K a year", "yearly saving: $120K"],
    // The line may leave the period out.
    ["saved $120K", "saved $120K a year"],
    // A point in time is not a rate.
    ["hired 3 engineers a year later", "hired 3 engineers"],
    ["In 2021 monthly bookings rose", "started in 2021"],
    // A four-digit count is a quantity, with or without the separator.
    ["served 2000 users", "served 2,000 users"],
    ["served 2,019 users", "served 2019 users"],
    // Digits of any script, odd spaces and odd dashes.
    ["raised it by ٦٢%", "raised it by 62%"],
    ["raised it by ६२٪", "raised it by 62%"],
    ["served １２０ clinics", "served 120 clinics"],
    ["served 1٬200 users", "served 1,200 users"],
    ["served 85\u00A0clinics", "served 85 clinics"],
    ["made it 3\u2009x faster", "3x faster"],
    ["a 10\u202F% rise", "a 10% rise"],
    ["$50\u2013100K", "from $50K to $100K"],
    ["$50\u2012100K", "from $50K to $100K"],
    ["5\u22127 days", "5 to 7 days"],
  ];
  for (const [line, fact] of same) {
    it(`"${line}" traces to "${fact}"`, () => assert.equal(matches(line, fact), true));
  }

  const different: [string, string][] = [
    ["cut cost 40%", "hired 40 people"],
    ["served 50K users", "served 50 users"],
    ["a $50K budget", "a €50K budget"],
    ["cut cost by a third", "served 33 clinics"],
    // Without an amount before it, `a quarter` is still a fraction.
    ["cut cost by a quarter", "saved $20K quarterly"],
    ["saved $120K a month", "saved $120K a year"],
    ["saved $120K a month", "saved $120K"],
    ["saved $120K monthly", "saved $120K quarterly"],
    ["30 tickets an hour", "30 tickets a day"],
    ["30 tickets hourly", "30 customer tickets a day"],
    ["500 requests per second", "500 requests per minute"],
    ["40 weekly bookings", "40 daily bookings"],
    ["monthly savings: $120K", "annual savings: $120K"],
    ["weekly tickets: 30", "30 tickets per day"],
    ["monthly: $120K", "annual: $120K"],
    ["annual savings: $120K", "monthly target and annual savings: $120K monthly"],
    ["monthly savings of $120K", "$120K a year"],
    ["tickets fell a quarter", "30 tickets per quarter"],
    ["10 years of work", "a team of 10 engineers"],
    ["30 ms", "30 seconds"],
    ["tens of thousands of users", "thousands of users"],
    ["in 2019", "2,019 users"],
    ["doubled output", "3x output"],
    ["eleven clinics", "12 clinics"],
    ["10K-20K users", "10K users"],
    ["made it 3 x faster", "led three engineers"],
    ["made it 3x faster", "led 3 engineers"],
    ["made it 3 × faster", "cut it 3%"],
    ["cut it by 35 percentage points", "cut it by 35%"],
    ["cut it by 35 points", "cut it by 35 percent"],
    ["cut it by 35 pp", "cut it by about 35%"],
    ["cut it by 35%", "cut it by 35 percentage points"],
    ["cut it by a third", "cut it by 33 percentage points"],
    ["served 2019 users", "joined in 2019"],
    ["in 2019", "served 2019 users"],
    ["raised it by ٦٢%", "served 85 clinics with three engineers"],
    ["saved $120K", "saved $120"],
    ["twenty clinics", "12 clinics"],
  ];
  for (const [line, fact] of different) {
    it(`"${line}" does not trace to "${fact}"`, () => assert.equal(matches(line, fact), false));
  }

  it("reads a four-digit number before a counted noun as a quantity unless a date word leads it", () => {
    const years = (text: string) => extractNumbers(text).map((n) => n.isYear);
    assert.deepEqual(years("served 2000 users"), [false]);
    assert.deepEqual(years("since 2019 engineers have used it"), [true]);
    assert.deepEqual(years("shipped in 2021."), [true]);
    assert.deepEqual(years("rebuilt it in 2000 lines"), [false]);
    assert.deepEqual(years("in 2021 cut costs"), [true]);
    assert.deepEqual(years("the 2022 migration"), [true]);
    assert.deepEqual(years("2019 - 2021"), [true, true]);
  });

  it("names what each number counts", () => {
    const subjects = (text: string) => extractNumbers(text).map((n) => n.subject);
    assert.deepEqual(subjects("Led three engineers on a service for 85 clinics."), [["engineers"], ["clinics"]]);
    assert.deepEqual(subjects("software for 40 regional carriers"), [["regional", "carriers"]]);
    assert.deepEqual(subjects("answered 30+ customer tickets a day"), [["customer", "tickets"]]);
    assert.deepEqual(subjects("moved 5 GB files and 3 to 5 engineers"), [["files"], ["engineers"], ["engineers"]]);
    assert.deepEqual(subjects("cut it by 35% with caching, an estimated 40% of test claims"), [[], []]);
    assert.deepEqual(subjects("85 clinics, 3 engineers"), [["clinics"], ["engineers"]]);
  });

  it("tells when two numbers count the same noun, whatever stands before it", () => {
    const [three, clinics] = extractNumbers("Led three engineers on a service for 85 clinics.");
    const same = (text: string, other: typeof three) => countsSameNoun(extractNumbers(text)[0], other);
    assert.equal(same("85 senior engineers on call", three), true);
    assert.equal(same("one engineer", three), true);
    assert.equal(same("85 engineers building tools", three), true);
    assert.equal(same("three community clinics", clinics), true);
    assert.equal(same("85 sites", clinics), false);
    // A shared describing word is not a shared noun.
    assert.equal(same("3 new clinics", extractNumbers("85 new sites")[0]), false);
    assert.equal(same("40%", clinics), false);
  });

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

  it("reads a unit once: the second in `one second` is not also an ordinal", () => {
    for (const text of ["answers in one second", "answers in two seconds flat", "a delay of three seconds"]) {
      assert.deepEqual(extractNumbers(text).map((n) => n.readings[0].unit === "ordinal"), [false], text);
    }
    assert.deepEqual(extractNumbers("one second hire").map((n) => [n.raw, n.readings[0].value]), [["one", 1]]);
    assert.deepEqual(extractNumbers("the second hire in one second").map((n) => n.readings[0].unit === "ordinal"), [true, false]);
  });

  it("separates word ordinals so the checker can ignore them", () => {
    const [first, digit] = extractNumbers("the second hire, 10th overall");
    assert.equal(first.wordOrdinal, true);
    assert.equal(digit.wordOrdinal, false);
  });
});

describe("number extraction: work on a long text", () => {
  const LIST_CALLBACKS = ["some", "every", "find", "findIndex", "filter"] as const;

  /** How many times a callback of a list search ran inside `run`: a count of comparisons, not a time. */
  function countComparisons(run: () => void): number {
    const originals = LIST_CALLBACKS.map((name) => [name, Array.prototype[name]] as const);
    let calls = 0;
    for (const [name, original] of originals) {
      Object.defineProperty(Array.prototype, name, {
        configurable: true,
        writable: true,
        value(this: unknown[], test: (value: unknown, index: number, list: unknown[]) => unknown, thisArg?: unknown): unknown {
          return Reflect.apply(original, this, [
            (value: unknown, index: number, list: unknown[]) => {
              calls += 1;
              return test.call(thisArg, value, index, list);
            },
          ]);
        },
      });
    }
    try {
      run();
    } finally {
      for (const [name, original] of originals) {
        Object.defineProperty(Array.prototype, name, { configurable: true, writable: true, value: original });
      }
    }
    return calls;
  }

  // Each of these made every word or number look at every number found before it.
  const REPEATED = ["one ", "first ", "a quarter ", "$5 a quarter ", "1/3 ", "1/3 of one ", "3 to 5 ", "in 2019 users ", "twenty second ", "half a dozen "];

  for (const unit of REPEATED) {
    it(`does twice the comparisons, not four times, for twice the text: ${JSON.stringify(unit)} repeated`, () => {
      const small = countComparisons(() => extractNumbers(unit.repeat(1000)));
      const large = countComparisons(() => extractNumbers(unit.repeat(2000)));
      assert.ok(large <= small * 2.2 + 100, `${small} comparisons for 1,000 copies, ${large} for 2,000`);
    });
  }

  // A sentence reads the same wherever it stands, so a repeated text holds the numbers of one copy, moved along.
  const SENTENCES = [
    "It took one second. ",
    "It cost $20K a quarter. ",
    "About 1/3 of one team left. ",
    "From 3 to 5 teams, then twenty second place. ",
    "In 2019 users grew by half a dozen. ",
    "First, a quarter of 2,000 clinics. ",
    "A team of twenty-five served 85 clinics in two hundred and fifty days. ",
  ];

  for (const sentence of SENTENCES) {
    it(`reads each copy of a repeated sentence as it reads one: ${sentence.trim()}`, () => {
      const one = extractNumbers(sentence);
      assert.ok(one.length > 0);
      const copies = 40;
      const shifted = (by: number) =>
        one.map((signal) => ({
          ...signal,
          start: signal.start + by,
          end: signal.end + by,
          unitEnd: signal.unitEnd + by,
          ...(signal.periodEnd === undefined ? {} : { periodEnd: signal.periodEnd + by }),
        }));
      const expected = Array.from({ length: copies }, (_, copy) => shifted(copy * sentence.length)).flat();
      assert.deepEqual(extractNumbers(sentence.repeat(copies)), expected);
    });
  }
});

describe("hedgeClassesFor", () => {
  const classes: HedgeClass[] = [
    { id: "approximate", label: "about", before: ["about", "~"], after: ["or so"] },
    { id: "estimate", label: "estimated", before: ["estimated"], wide: ["estimated"], after: ["estimated"] },
    { id: "upper_bound", label: "under", before: ["under", "no more than"], after: ["or less"] },
    { id: "lower_bound", label: "more than", before: ["over", "more than"], after: ["+", "or more"] },
  ];
  const config = { windowTokens: 4, wideWindowTokens: 8, afterWindowTokens: 3, ignore: ["over the past"], classes };
  const joined = {
    ...config,
    abbreviations: ["est", "approx", "ca"],
    coordination: { joiners: ["and", "or", "plus", ","], fillers: ["a", "an", "another", "of", "by"] },
    classes: [
      { ...classes[0], before: ["about", "~", "approx", "ca."] },
      { ...classes[1], before: ["estimated", "est"], after: ["estimated", "est"] },
      { ...classes[2], changesValue: true },
      { ...classes[3], changesValue: true },
    ],
  };
  function joinedHedges(text: string, index = 0): string[] {
    const normalised = normaliseText(text);
    return [...hedgeClassesFor(normalised, extractNumbers(normalised), index, joined)].sort();
  }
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

  it("keeps a hedge across the full stop of a configured abbreviation", () => {
    assert.deepEqual(joinedHedges("Est. $120K saved"), ["estimate"]);
    assert.deepEqual(joinedHedges("Saved approx. 40 hours a week"), ["approximate"]);
    assert.deepEqual(joinedHedges("Served ca. 40 clinics"), ["approximate"]);
    assert.deepEqual(joinedHedges("Saved $120K (est.) a year"), ["estimate"]);
    // An ordinary full stop still ends the sentence.
    assert.deepEqual(joinedHedges("The saving was estimated. 40 people joined."), []);
    assert.deepEqual(joinedHedges("We looked at the west. 40 people joined."), []);
  });

  it("carries a hedge to the quantities joined to the one it stands before", () => {
    assert.deepEqual(joinedHedges("Estimated savings of $40K annually and $20K quarterly", 1), ["estimate"]);
    assert.deepEqual(joinedHedges("an estimated $40K a year plus another $20K a quarter", 1), ["estimate"]);
    assert.deepEqual(joinedHedges("about 30 people and 40 sites or 5 regions", 2), ["approximate"]);
    // A new statement, a semicolon or a full stop ends it.
    assert.deepEqual(joinedHedges("an estimated $40K a year and hired 3 engineers", 1), []);
    assert.deepEqual(joinedHedges("an estimated $40K a year; and $20K a quarter", 1), []);
    assert.deepEqual(joinedHedges("an estimated $40K a year. And $20K a quarter", 1), []);
    assert.deepEqual(joinedHedges("an estimated $40K for the whole of the eastern clinic group and $20K", 1), []);
    // A bound belongs to its own number; a trailing hedge does not travel forward.
    assert.deepEqual(joinedHedges("more than 40 clinics and 5 regions", 1), []);
    assert.deepEqual(joinedHedges("40+ clinics and 5 regions", 1), []);
    // A comma joins amounts of one unit, or items of a list that a joiner word closes.
    const list = "Estimated savings of $40K annually, $20K quarterly and $10K monthly";
    assert.deepEqual([0, 1, 2].map((i) => joinedHedges(list, i)), [["estimate"], ["estimate"], ["estimate"]]);
    assert.deepEqual(joinedHedges("an estimated $40K, $20K, $10K", 2), ["estimate"]);
    assert.deepEqual(joinedHedges("about 30 people, 40 sites and 5 regions", 1), ["approximate"]);
    assert.deepEqual(joinedHedges("about 30 people, 40 sites", 1), []);
    assert.deepEqual(joinedHedges("cut it by about 35%, hired 3 engineers and 4 designers", 1), []);
    // The joined number keeps its own hedge too.
    assert.deepEqual(joinedHedges("an estimated $40K and about $20K", 1), ["approximate", "estimate"]);
  });

  it("stays fast on a long list of amounts", () => {
    for (const item of ["$4K, ", "$4K, 5 clinics, "]) {
      const text = normaliseText(`about ${item.repeat(600)}`);
      const numbers = extractNumbers(text);
      const started = performance.now();
      numbers.forEach((_, i) => hedgeClassesFor(text, numbers, i, joined));
      assert.ok(performance.now() - started < 2000, item);
    }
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

  describe("known tools", () => {
    const known = { ...rules, capitalisedOnly: ["team", "Slack"], knownTools: ["Terraform", "Power BI", "Slack", "Kafka", "Node.js"] };
    const found = (text: string) => extractTerms(text, known).map((t) => t.text);

    it("checks a known tool in any case and at the start of a sentence", () => {
      assert.deepEqual(found("ran it on terraform and power bi with nodejs"), ["terraform", "power", "bi", "nodejs"]);
      assert.deepEqual(found("Kafka pipelines. Slack alerts. Terraform modules"), ["Kafka", "Slack", "Terraform"]);
    });

    it("leaves a tool that is also an ordinary word alone unless it is capitalised", () => {
      assert.deepEqual(found("picked up the slack with more power"), []);
      assert.deepEqual(found("sent alerts to Slack"), ["Slack"]);
    });

    it("makes a known tool a job term whatever its case", () => {
      const terms = extractJobTerms("we use terraform and kafka daily, and slack off never", known);
      assert.deepEqual([...terms].sort(), ["kafka", "terraform"]);
    });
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

describe("normaliseText", () => {
  it("writes every decimal digit in ASCII and every space and range dash plainly", () => {
    assert.equal(normaliseText("٦٢٪ ६२ １２ 𝟗"), "62% 62 12 9");
    assert.equal(normaliseText("85\u00A0clinics\u2009or\u202F90\tsites"), "85 clinics or 90 sites");
    assert.equal(normaliseText("5\u20137, 5\u20127, 5\u22127"), "5-7, 5-7, 5-7");
    assert.equal(normaliseText("line one\nline two — three"), "line one\nline two — three");
  });

  it("drops characters that print nothing and blanks trademark signs", () => {
    assert.equal(normaliseText("vo\u034Fss\u200Bbri\u2063dge\uFE0F"), "vossbridge");
    assert.equal(normaliseText("Terraform\u2122 Acme\u00AE \u00A9"), "Terraform  Acme   ");
  });

  it("is idempotent", () => {
    const once = normaliseText("½ of ٦٢٪\u00A0–\u2009“x”");
    assert.equal(normaliseText(once), once);
  });
});

describe("disallowedCharacters", () => {
  const extra = new Set(["\u2013", "\u00BD", "\u00D7", "\u00A0"]);
  it("accepts tab, printable ASCII, Latin letters and the configured characters", () => {
    assert.deepEqual(disallowedCharacters("A\tz~ 0-9 {}\u00A0\u2013 \u00BD \u00D7 \u00C0\u00FF\u0142\u1E9E\u1EF9", extra), []);
  });
  it("names every other character once, by code point", () => {
    assert.deepEqual(
      disallowedCharacters("a\u0430\u0430 \u200B\u00F7\u01C3 \n \u{1F600} \u00B2\u0301", extra),
      ["U+0430", "U+200B", "U+00F7", "U+01C3", "U+000A", "U+1F600", "U+00B2", "U+0301"]
    );
  });
});

describe("sentenceSpans", () => {
  const split = (text: string, short: string[] = []) =>
    sentenceSpans(text, short).map(({ start, end }) => text.slice(start, end).trim());

  it("splits on sentence ends but not on abbreviations or decimals", () => {
    const text = "I led e.g. three teams. Your depots need care! Est. 40 people came? I cut it 3.5 times\n\nyes";
    assert.deepEqual(split(text, ["est"]), [
      "I led e.g. three teams.", "Your depots need care!", "Est. 40 people came?", "I cut it 3.5 times", "yes",
    ]);
  });

  it("keeps a statement whole when it is unclear that it has ended", () => {
    // A line break alone, an ellipsis, a small letter after the stop, a listed short form.
    assert.deepEqual(split("I have run tools for\n500 depots"), ["I have run tools for\n500 depots"]);
    assert.deepEqual(split("I ran... 500 depots"), ["I ran... 500 depots"]);
    assert.deepEqual(split("I shipped v2. and then 500 depots"), ["I shipped v2. and then 500 depots"]);
    assert.deepEqual(split("I worked with Dr. Ash on 500 depots", ["dr"]), ["I worked with Dr. Ash on 500 depots"]);
    assert.deepEqual(split("I worked with Dr. Ash on 500 depots"), ["I worked with Dr.", "Ash on 500 depots"]);
  });
});

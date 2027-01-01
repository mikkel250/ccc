/**
 * A job posting, a plan and a draft for the invented pack in
 * `tests/fixtures/cv-pack`. The draft has every section filled and passes the
 * code check with that plan and posting.
 */
import type { Draft, Pack, Plan } from "../../app/api/lib/cv-pipeline/types";

export const FIXTURE_JOB = [
  "Fernhollow Freight is hiring a Product Engineer.",
  "You will work with React, PostgreSQL and Terraform on tools for 500 depots.",
  "We ship small changes often.",
].join("\n");

export function fixturePlan(pack: Pack): Plan {
  return {
    roleKind: "product-engineer",
    company: "Fernhollow Freight",
    jobTitle: "Product Engineer",
    headline: "Product Engineer",
    needs: [],
    leadWith: "",
    roles: [
      { roleId: "e0", treatment: "full", subroleIds: ["e0.s0", "e0.s1"] },
      { roleId: "e1", treatment: "full" },
      { roleId: "e2", treatment: "condensed" },
    ],
    sideProjectIds: ["p0"],
    // e2.b0's neighbour e1.b2 stays planned; sum0 is left out on purpose.
    factIds: Object.keys(pack.facts).filter((id) => id !== "sum0"),
    leaveOut: [],
    gaps: [],
    jdAsksForAiCoding: false,
    example: { name: null, close: false },
    letterAngle: "",
  };
}

/** A draft with every section filled that must produce no issues. */
export function cleanFixtureDraft(): Draft {
  return {
    cv: {
      headline: "Product Engineer",
      summary: {
        text: "Product engineer who has rebuilt a carrier portal in React and led a team of three. I like small, steady releases.",
        factIds: ["e0.s1.b0", "e1.b0"],
      },
      roles: [
        {
          roleId: "e0",
          blurb: { text: "Freight software for 40 regional carriers.", factIds: ["e0.blurb"] },
          projects: [
            {
              subroleId: "e0.s0",
              heading: { text: "Lantern: claims triage assistant (proof of concept)", factIds: ["e0.s0.h", "d.lan.5"] },
              tech: { text: "Python, AWS Lambda, S3", factIds: ["d.lan.5", "d.lan.20"] },
              bullets: [
                { text: "Handled an estimated 40% of test claims without a person.", factIds: ["d.lan.6"] },
                { text: "Typical answer time is under 2 seconds.", factIds: ["d.lan.7"] },
              ],
            },
            {
              subroleId: "e0.s1",
              heading: { text: "Harbor: carrier onboarding portal", factIds: ["e0.s1.h"] },
              bullets: [
                { text: "Cut carrier setup at Quillmere from three days to 4 hours.", factIds: ["e0.s1.b0"] },
                { text: "Moved 1.2K records to Postgres with zero downtime.", factIds: ["e0.s1.b1"] },
              ],
            },
          ],
        },
        {
          roleId: "e1",
          bullets: [
            { text: "Led three engineers on a booking service for 85 clinics.", factIds: ["e1.b0"] },
            { text: "Cut page load time by roughly 35% with caching.", factIds: ["e1.b1"] },
            { text: "Saved an estimated $120,000 a year by ending a vendor contract.", factIds: ["e1.b2"] },
          ],
        },
        { roleId: "e2", bullets: [{ text: "Answered 30+ tickets a day.", factIds: ["e2.b0"] }] },
      ],
      sideProjects: [
        { projectId: "p0", bullets: [{ text: "Weather alerts for hikers, built with TypeScript.", factIds: ["p0.b0"] }] },
      ],
      skills: [{ category: "Tools", items: ["React", "Postgres", "AWS", "Python"] }],
      educationIds: ["ed0"],
      certificationIds: ["ct0"],
    },
    letter: {
      greeting: "Dear Fernhollow Freight team,",
      paragraphs: [
        { text: "I am applying for the Product Engineer role at Fernhollow Freight.", factIds: [] },
        {
          text: "At Bramblewick Health I led three engineers on a booking tool for 85 clinics. Your 500 depots need the same care.",
          factIds: ["e1.b0"],
        },
        { text: "I would like to hear what the first months look like.", factIds: [] },
      ],
      closing: "Kind regards,",
    },
    reply: { text: "Thanks for writing. I have built portals in React and Node.js.", factIds: ["e0.s1.b0"] },
  };
}

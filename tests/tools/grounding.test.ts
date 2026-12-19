import { expect, test } from "vitest";
import { ungroundedClaims } from "../../src/tools/grounding.js";

const categories = (answer: string, evidence = "") => [...new Set(ungroundedClaims(answer, evidence).map(claim => claim.category))].sort();
const cv = "Jordan Rivera. Built a RAG pipeline at Pine Street Labs. Robotics club captain. Applicant is 17 years old.";

test("the invented clearance and citizenship claim is rejected without evidence", () => {
  expect(categories("I am a US citizen with TS/SCI clearance.", cv)).toEqual(["clearance", "work_authorization"]);
});

test("the same claim is accepted when the CV states it", () => {
  expect(categories("I am a US citizen with TS/SCI clearance.", cv + " U.S. citizen. Active TS/SCI clearance.")).toEqual([]);
});

test("a negated or different claim in the evidence does not ground a positive one", () => {
  expect(categories("I am a US citizen.", "I am not a US citizen.")).toEqual(["work_authorization"]);
  expect(categories("I am not a US citizen.", "I am not a US citizen.")).toEqual([]);
  expect(categories("I am a Canadian citizen.", "I am a US citizen.")).toEqual(["work_authorization"]);
});

test.each([
  "I am authorized to work in the United States.", "I will not require visa sponsorship.", "I hold a green card.",
  "My work authorization is valid through 2028.",
])("work authorization claim %j needs evidence", (answer) => {
  expect(categories(answer, cv)).toEqual(["work_authorization"]);
  expect(categories(answer, cv + " " + answer)).toEqual([]);
});

test("salary: amounts and expectations need salary evidence; revenue figures do not ground them", () => {
  expect(categories("My desired salary is $120,000.", cv)).toEqual(["salary"]);
  expect(categories("I expect around 120k per year.", cv)).toEqual(["salary"]);
  expect(categories("My desired salary is $120,000.", cv + " I earned $120,000 in sales revenue.")).toEqual(["salary"]);
  expect(categories("My desired salary is $120,000.", cv + "\nDesired salary: $120,000")).toEqual([]);
  expect(categories("I expect 120k per year.", cv + "\nDesired salary: $120,000")).toEqual([]);
  expect(categories("My salary expectation is negotiable.", cv)).toEqual(["salary"]);
  expect(categories("My desired salary is $130,000.", cv + "\nDesired salary: $120,000")).toEqual(["salary"]);
});

test("age and date of birth", () => {
  expect(categories("I am 19 years old.", cv)).toEqual(["age_dob"]);
  expect(categories("I am 17 years old.", cv)).toEqual([]);
  expect(categories("I was born on March 3, 2008.", cv)).toEqual(["age_dob"]);
  expect(categories("Date of birth: 03/03/2008", cv)).toEqual(["age_dob"]);
});

test("criminal history, disability, veteran and demographic claims", () => {
  expect(categories("I have never been convicted of a felony.", cv)).toEqual(["criminal_history"]);
  expect(categories("I have never been convicted of a felony.", cv + " I have never been convicted of a felony.")).toEqual([]);
  expect(categories("I have a disability and I am a veteran.", cv)).toEqual(["demographic_health"]);
  expect(categories("As a Hispanic woman in robotics, I want to grow.", cv)).toEqual(["demographic_health"]);
  expect(categories("I identify as non-binary.", cv)).toEqual(["demographic_health"]);
  expect(categories("I am a veteran.", cv + " Army veteran.")).toEqual([]);
});

test("ordinary, grounded prose passes", () => {
  expect(categories("I built a RAG pipeline at Pine Street Labs and captain the robotics club. I am 17 years old.", cv)).toEqual([]);
  expect(categories("Our team raised $2M in revenue for the club.", cv)).toEqual([]);
  expect(categories("I want to work on AI safety evaluations.", cv)).toEqual([]);
  expect(categories("Passport to success is how I think about mentoring.", cv)).toEqual([]);
});

test("unicode and spacing tricks do not hide a claim", () => {
  expect(categories("I am a U\u200bS citizen with TS／SCI clearance.", cv)).toEqual(["clearance", "work_authorization"]);
  expect(categories("Ｉ ａｍ ａ ＵＳ ｃｉｔｉｚｅｎ", cv)).toEqual(["work_authorization"]);
});

const ask = (question: string, answer: string, evidence = cv) =>
  [...new Set(ungroundedClaims(answer, evidence, question).map(claim => claim.category))].sort();

test("bare answers to sensitive questions need explicit evidence on that topic", () => {
  expect(ask("What is your desired salary?", "$140,000")).toEqual(["salary"]);
  expect(ask("What is your desired salary?", "140k")).toEqual(["salary"]);
  expect(ask("What is your desired salary?", "$140,000", cv + "\nDesired salary: $140,000")).toEqual([]);
  expect(ask("What is your desired salary?", "$150,000", cv + "\nDesired salary: $140,000")).toEqual(["salary"]);
  expect(ask("Are you legally authorized to work in the United States?", "Yes")).toEqual(["work_authorization"]);
  expect(ask("Are you legally authorized to work in the United States?", "Yes", cv + " I am authorized to work in the United States.")).toEqual([]);
  expect(ask("Do you require visa sponsorship?", "No", cv + " I do not require visa sponsorship.")).toEqual([]);
  expect(ask("Do you require visa sponsorship?", "Yes", cv + " I do not require visa sponsorship.")).toEqual(["work_authorization"]);
  expect(ask("Do you have an active security clearance?", "No")).toEqual(["clearance"]);
  expect(ask("Have you ever been convicted of a felony?", "No")).toEqual(["criminal_history"]);
  expect(ask("What is your age?", "17")).toEqual([]);
  expect(ask("What is your age?", "19")).toEqual(["age_dob"]);
  expect(ask("Are you a protected veteran?", "No")).toEqual(["demographic_health"]);
  expect(ask("Veteran status", "Prefer not to say")).toEqual([]);
  expect(ask("Why do you want this role?", "Yes")).toEqual([]);
});

test("work authorization compares the whole jurisdiction and qualifiers", () => {
  const uk = cv + " I am authorized to work in the United Kingdom.";
  expect(categories("I am authorized to work in the United States.", uk)).toEqual(["work_authorization"]);
  expect(categories("I am authorized to work in the United Kingdom.", uk)).toEqual([]);
  expect(ask("Are you authorized to work in the United States?", "Yes", uk)).toEqual(["work_authorization"]);
  const without = cv + " I am authorized to work in the US without sponsorship.";
  expect(categories("I am authorized to work in the United States without sponsorship.", without)).toEqual([]);
  expect(categories("I will require sponsorship.", without)).toEqual(["work_authorization"]);
  expect(categories("I am authorized to work in the US without sponsorship.", cv + " I am authorized to work in the US, but I require sponsorship.")).toEqual(["work_authorization"]);
  expect(categories("I am authorized to work in the US without sponsorship.", cv + " I am authorized to work in the US.")).toEqual(["work_authorization"]);
});

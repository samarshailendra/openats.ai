// Lists postings from the ATS, then applies to one job as a dummy candidate.
// Usage: CAREERS_APPLY_SECRET=... ORG=<org-slug> node scripts/test-apply.mjs [job-slug]
const BASE = process.env.ATS_URL ?? "https://ats.dreamturnsreality.com";
const ORG = process.env.ORG;
const SECRET = process.env.CAREERS_APPLY_SECRET;
const JOB = process.argv[2] ?? "test-job";

if (!ORG || !SECRET) {
  console.error("Set ORG (the acme in /careers/acme) and CAREERS_APPLY_SECRET.");
  process.exit(1);
}

// 1. Postings
const listRes = await fetch(`${BASE}/api/careers/${ORG}/postings`);
if (!listRes.ok) throw new Error(`postings failed: ${listRes.status} ${await listRes.text()}`);
const { postings } = await listRes.json();
console.log("Postings:", postings.map((p) => p.slug).join(", ") || "(none)");
const job = postings.find((p) => p.slug === JOB);
if (!job) throw new Error(`Job "${JOB}" is not in the published list`);
console.log(`Found: ${job.title} (${job.location ?? "no location"})`);

// 2. Apply as a dummy candidate (server-to-server, secret in header)
const form = new FormData();
form.set("name", "Test Candidate");
form.set("email", `test.candidate+${Date.now()}@example.com`);
form.set("phone", "+61444555666");
form.set("location", "Sydney, Australia");
form.set("linkedin", "https://www.linkedin.com/in/test-candidate");
form.set("coverNote", "Dummy application from scripts/test-apply.mjs.");
form.set("storeProfile", "on");
form.set("utm_source", "api-test");
form.set(
  "resume",
  new Blob(["Test Candidate\nSoftware Engineer\n\nExperience: dummy data.\n"], { type: "text/plain" }),
  "resume.txt",
);

const res = await fetch(`${BASE}/api/careers/${ORG}/postings/${JOB}/apply`, {
  method: "POST",
  headers: { "X-Apply-Secret": SECRET },
  body: form,
});
console.log(res.status, await res.text());

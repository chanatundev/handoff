# Hosted ATS form snapshots

Captured on 2026-11-30 with headless Chromium, the bundled sample profile,
`autoSubmit: false`, and smoke models. The HTML fixtures preserve the public
forms and controls, with scripts, external resources, and hidden values removed.
The offline tests serve these snapshots on an ephemeral loopback port.

| Board | Public API postings returned | Live dry run |
| --- | ---: | --- |
| Datadog · Greenhouse | 392 | Software Engineering Intern, posting `8114161`. Filled 11 fields including the local résumé attachment. |
| Palantir · Lever | 301 | Software Engineer, Internship, posting `7d69cf8a-06fd-4f05-bd84-27149db29c4d`. Filled 10 fields including the local résumé attachment and EEO decline options. |
| Zip · Ashby | 111 | Board API verified. |

Both browser runs ended at `handoff_ready` with zero outgoing write requests.
Required answers without enough profile evidence remained for review. The dry
runs exercised local file input attachment; the employer received no résumé or
application POST.

- [Datadog public job-board API](https://boards-api.greenhouse.io/v1/boards/datadog/jobs?content=true)
- [Palantir public postings API](https://api.lever.co/v0/postings/palantir?mode=json)
- [Zip public job-board API](https://api.ashbyhq.com/posting-api/job-board/zip)

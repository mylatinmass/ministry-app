# Ministry access requests

Ministry administrators can share an invite link from their Members page and review requests for that ministry. Super Admins can review all requests. Applicant data stays in the Ministry database. Approval sends a private email invitation, which activates membership when the applicant accepts it.

## Deployment

Apply the Ministry migrations before serving the new UI. The migration creates a link for each existing ministry. New ministries receive their own link when created.

Verify that a submission through a ministry invite link enters the appropriate ministry queue and the global queue. Rotate the link and confirm that the old address shows an expired-link message and pending requests stay in the queue.

## API

- `GET /api/ministry-access-request?ministry=<code>` returns the ministry name for a current invite link or a 404 for an expired code. The shareable address uses `/access-request/#<code>`, and the browser forwards the code to the API.
- `POST /api/ministry-access-request` accepts applicant details and an optional `ministryCode` or event ID. A ministry code fixes the destination ministry. The form hides the `website` field from applicants. If a submission fills that field, the server discards the request before saving it or notifying administrators.

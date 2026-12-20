# AJMCP roadmap

The admin UI has a persistent **Settings → Roadmap** checklist. Checked state and new items are stored in `DATA_DIR/settings.json`.

## AI provider routing

1. [x] Separate master routing buttons from provider credentials.
2. [x] Exclude disabled providers from master choices and fallbacks.
3. [x] Persist successful quota failover and move exhausted choices last.
4. [x] Check outbound email support. AJMCP initially lacked a mail transport.
5. [x] Add Zoho SMTP settings and password handling.
6. [x] Send test messages and optional saved failover alerts.
7. [ ] Verify Zoho delivery and failover in the running application.

8. [x] Identify running insurance and other API requests.
9. [x] Show live workload, idle time and pending sync.
10. [x] Add workload regression coverage and check syntax.
11. [x] Expand Activity to full screen with category tiles and All selected initially.

12. [x] Move ranked providers below 5% remaining behind available choices.
13. [x] Restore saved priority after confirmed recovery.
14. [x] Sync live ranks and add usage regression coverage.
15. [x] Replace reorder arrows with numbered drag and drop slots.

Manual verification pending.

## Insurance request handling

1. [x] Queue CLI requests and distinguish local capacity errors.
2. [x] Align insurance timeouts across AJMCP and AJOps.
3. [x] Request JSON only for insurance extraction.
4. [x] Check changed files and provide manual verification steps.
5. [x] Compact timeout controls.

6. [x] Same queueing for AadOS email reads (`email-review`); customers go ahead of long jobs, and wait up to 45 s when no fallback is set.
7. [x] Activity names every AI that failed, not only the first.

Runtime verification is pending. Check overlapping reads, local queue expiry, API fallback and JSON extraction.

## Insurance Activity

1. [x] Trace the assistant request and AJOps parser.
2. [x] Show the prompt, reply and policy preview per request.
3. [ ] Verify successful, empty and malformed replies in Admin Activity after static checks.

## Unified assistant and operational integration (Dec 2026)

- [x] 1. Review of AJCore, AJOps, AJMCP and the assistants
- [x] 2. Spam: wider rules, assistant-flagged spam, learning from staff
- [x] 3. Spam enforcement in AJOps; chat states in AJCore
- [x] 4. Action framework: registry, permissions, results, history
- [x] 5. Residential maintenance: tenancy check, work orders, photos, emergencies
- [x] 6. Staff notifications and group texts
- [x] 7. Conversation states, follow-ups, back-office tasks, business assignment
- [x] 8. Six assistants and central formatting rules
- [x] 9. Admin visibility
- [x] 10. Cross-app validation

Code complete and deployed (Dec 14, 2026). Pending, to be tested later by someone on the team:

- [ ] P1. Confirm the live assistants show the new versions (residential 0.0.6)
- [ ] P2. Maintenance by text from a current tenant's phone: work order number comes back, steps show in Action history; close the test order in Rentec
- [ ] P3. First group text, with a staff phone before any customer
- [ ] P4. Rentals page link opens without a login
- [ ] P5. Decide who gets the "new website chat" and "wants a person" texts

## FCC subscription OAuth review

- [ ] Obtain written OpenAI and Anthropic approval before using consumer subscription OAuth as an AJMCP server-side provider.
- [ ] Design encrypted OAuth token storage, refresh-token rotation, revocation, audit logging, and explicit per-admin consent.
- [ ] Implement OAuth provider adapters only after vendor approval and a security review.

FCC is MIT-licensed, but that license covers FCC's code—not access rights to OpenAI or Anthropic subscription services. AJMCP should continue using official API keys or official vendor CLI tools until the vendors explicitly authorize a third-party server gateway use case.

## Insurance PDF review

1. [x] Trace document retrieval and extraction.
2. [x] Render bounded PDF page images in AJOps.
3. [x] Route insurance images through compatible AJMCP providers.
4. [x] Preserve open-ended terms and flag conflicting results in AJCore.
5. [x] Add manual Vision reads and show extraction details.
6. [ ] Verify local builds against the two example documents.

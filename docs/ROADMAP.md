# AJMCP roadmap

The admin UI has a persistent **Settings → Roadmap** checklist. Checked state and new items are stored in `DATA_DIR/settings.json`.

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

Code complete and checked locally only. Open: first live group text on Zoom, first live work order from a conversation.

## FCC subscription OAuth review

- [ ] Obtain written OpenAI and Anthropic approval before using consumer subscription OAuth as an AJMCP server-side provider.
- [ ] Design encrypted OAuth token storage, refresh-token rotation, revocation, audit logging, and explicit per-admin consent.
- [ ] Implement OAuth provider adapters only after vendor approval and a security review.

FCC is MIT-licensed, but that license covers FCC's code—not access rights to OpenAI or Anthropic subscription services. AJMCP should continue using official API keys or official vendor CLI tools until the vendors explicitly authorize a third-party server gateway use case.

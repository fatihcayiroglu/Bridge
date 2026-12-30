# When personal data got out — DRAFT

*Continues [RUNBOOK-INCIDENT.md](../RUNBOOK-INCIDENT.md) (every such case is SEV-1). ⚖ Deadlines and wording by a lawyer.*

The clock starts when somebody of us has reasonable certainty, not when everything is understood. Under the GDPR
(Art. 33) the authority is to be told without delay and where possible **within 72 hours**; the Turkish KVKK board has set the same
72 hours. ⚖

1. **Write down the time** and who noticed what.
2. **Stop it**: close the hole, end sessions, change keys (`AP_ENCRYPTION_KEY_ROTATION_RUNBOOK.md`,
   `FEDERATION_KEY_ROTATION_RUNBOOK.md`). Keep logs and a copy of the state first; delete nothing.
3. **What and whose**: go through the [inventory](DATA-INVENTORY.md) line by line. For encrypted conversations only who, when and size
   can have got out, unless a device was involved. Password hashes and tokens count as got out if the database did.
4. **How bad**: many people? minors? passwords, private messages, addresses? already used by somebody?
5. **Tell the authority** unless a risk is unlikely: what happened, how many people, what follows, what was done, whom to ask.
   What is still unknown follows later.
6. **Tell the people** when the risk for them is high: in plain words, what it means for them and what to do. Not only by a
   message inside Bridge if accounts are affected.
7. **Tell others**: processors, other servers in the federation, operators who run the same version. A hole in the
   software goes through `SECURITY.md`.
8. **Record every case**, also one that was not reported, with the reason.
9. **Afterwards**: cause, what noticed it, what prevents it. At least one exercise a year.

Who does it: `[lead]`, `[deputy]`, `[contact for authorities]`, `[lawyer]`.

# Data inventory (draft)

Read from the code on 2026-12-24. The list of tables and what a deleted account does to each is
`server/lib/accountLifecycle.ts`; a test fails when a table with personal data is missing there. The legal bases are
for a lawyer ⚖.

## What is kept

| Data | Why | How long | When the account is deleted |
|---|---|---|---|
| User name, display name, e-mail, password hash, profile | the account | as long as the account | deleted or made anonymous |
| Sessions: a fixed word such as `firefox/linux`, no address | staying signed in, seeing one's sessions | 30 days without use | deleted |
| Security events of the account | the owner of the account sees them | 90 days | deleted |
| Passkeys, second factor | signing in | until removed | deleted |
| Messages in channels, direct and group messages, files | the conversation | until deleted, or as the channel expires them | text and files stay, the name goes |
| Encrypted conversations: unreadable bytes, who, when, size | delivery | 90 days | the bytes stay for the others without the name; files deleted |
| Friends, blocks, memberships, read positions, preferences | the service | until changed | deleted |
| Reports, with a copy of the reported message | moderation | 90 days after the end of the report | own reports deleted; name removed from others |
| Appeals | moderation | the words 90 days after the end | deleted |
| Moderation log: who did what to whom | security of a community | **no end** ⚖ | **kept** ⚖ |
| Push addresses of devices | notifications | until signed out | deleted |
| Error reports of the client: message and stack, no account and no address | finding faults | 24 hours, at most 100 | not linked |
| Request counters by address or account | against abuse | seconds to hours | expire |
| Known devices, for warnings about sign-ins | security | 30 days | expire |
| Backups | recovery | 7 days unless the operator changes it | expire |
| Server log | operation | the operator decides | the operator decides |

## Who else gets data

Only if the operator sets it up. Without that, nothing leaves the installation except what federation and people
themselves send.

| Service | Gets |
|---|---|
| Object storage (S3 and compatible) | uploaded files |
| E-mail service | address, and the text of the mail |
| Push services of Google, Apple and browsers | device address, notification |
| Captcha (hCaptcha, Turnstile) | address and browser of whoever solves it |
| AbuseIPDB | address, to look up its reputation |
| AI provider (Groq, OpenAI, OpenRouter, Gemini) | what is sent to the AI function; a model of one's own avoids it |
| Spotify | sign-in to Spotify, by one's own choice |
| Relay for calls (TURN) | addresses and encrypted media |
| Other Bridge servers and the Fediverse | what is written in shared places; deletion there cannot be forced |

## In the browser

`bridge_refresh` (stay signed in, 30 days) and `bridge_media` (show files, 7 days); two short ones while signing in through
another service. No cookie for advertising or statistics. Preferences and drafts are in the storage of the browser or
of the desktop client; the desktop client encrypts what it keeps.

## Rights, and where they are

| Right | Where |
|---|---|
| Copy of one's data | account settings: export; request to the operator |
| Deletion | account settings; communities one owns are handed over first |
| Correction | profile and account settings |
| Objection to a decision of moderators | *Decisions and appeals* in the desktop client |

## Known gaps

- The moderation log has no end and survives the deletion of an account.
- No question about age and no protection that depends on it.
- Error messages of the client may contain what somebody typed.
- The operator's log, and how long it is kept, is outside of Bridge.
- Web and mobile show no appeals yet.

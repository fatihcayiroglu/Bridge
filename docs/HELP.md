# Help

For people who use Bridge and for those who run a server. Setting one up: `DEPLOYMENT_GUIDE.md`, settings:
`CONFIGURATION.md`, moving and restoring: `BACKUP-RESTORE.md`. Security holes: `../SECURITY.md`, never a public issue.

## Questions

**I cannot sign in.** The form of the desktop client says why. After many attempts there is a wait, and it says how long. With a second
factor and no phone, use a backup code. Without those, only the operator of your server can help.

**How do I find something quickly?** `Ctrl+K` opens channels, people and every part of the settings.

**What does "drafts and waiting messages cannot be kept" mean?** The key store of the operating system could not be reached. Bridge does
not write unencrypted instead. *Try again* after unlocking the key store, or go on without keeping; then unsent messages are gone when Bridge closes.

**Who can read my messages?** In an ordinary conversation those who are in it, and in principle the operator of the server. A
conversation marked as encrypted only those in it. Compare the code on both sides to be sure who is there.

**Why do I not see old encrypted messages on a new device?** A device can read only what was sent after it joined. Restore the backup
with its key, or read them on the old device.

**The web version does not show an encrypted conversation.** Only the desktop client can read them for now.

**I was banned, removed or silenced, and it was a mistake.** Desktop client: settings, *Decisions and appeals*, within 30 days, once for
each decision. Somebody else than the first time decides, and the answer arrives there.

**Somebody troubles me.** Block them; report the message from its menu; choose in the profile who may write to you.

**How do I get my data, or delete my account?** Settings: export, or delete. Hand over communities you own first.

## When something does not work

| What you see | Look at |
|---|---|
| Nobody hears me | microphone permission of the system; the chosen device; the microphone button; may I speak in this channel? |
| Calls connect only at home | the server needs TURN: `DEPLOYMENT_GUIDE.md`; a company network may block UDP |
| Sound breaks up, picture missing | on a narrow link sound goes first and the picture waits; switch the camera or the screen off |
| The picture stays away after a bad moment | it returns by itself, usually within 15 seconds; if not, join again and tell us |
| Messages stay at "sending" | the connection; they go out by themselves when it is back |
| Uploads fail | size limit of the server; free space there |
| The desktop client looks wrong or does not start | update the graphics driver; reset the appearance in the settings |
| Server does not start | `/api/health/ready` says which part is missing |

A useful report says: version, operating system, what you did, what happened, what you expected. No passwords, no
messages of others.

## Known limits

- Encrypted conversations: desktop client only; not reviewed independently; calls and channels are not part of it.
- The desktop client has no signed releases yet. macOS and Linux are built and started automatically, but were not tried by
  people on their own computers.
- Controller Pass is off until its review.
- Translations other than Turkish and English were not checked by native speakers.
- Bridge was not checked for accessibility by an independent party, nor with screen readers on every system.
- Voice messages work in channels and direct messages, not in forums, groups and threads.
- Web and mobile show no appeals yet.

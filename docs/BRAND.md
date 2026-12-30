# Bridge brand

What Bridge looks like everywhere: the mark, its variants, colours, type, and the screens a person sees before there
is anything to show (directive 42). `docs/DESIGN_DIRECTION.md` has the reasons; this page has the rules.

## The mark

A suspension bridge: two towers, the cable between them, the deck and three hangers. No emoji, no letters, so it
looks the same at every size and on every platform.

| Variant | File | Use |
|---|---|---|
| Full colour | `client/brand/bridge-mark.svg` | app icons, the web page's icon, anywhere with room for the tile |
| Light | `client/brand/bridge-mark-light.svg` | on light backgrounds, without the tile |
| Dark | `client/brand/bridge-mark-dark.svg` | on dark backgrounds, without the tile; iOS dark icon |
| Monochrome | `client/brand/bridge-mark-mono.svg` | one colour (`currentColor`): tinted and themed icons, print, stamps |

Clear space around the mark: a quarter of its width on every side. Smallest size: 16 px for the full-colour tile,
20 px without it (the hangers disappear below that, the towers and deck stay readable).

Do not: recolour the full-colour tile, put the mark on the brand gradient without the tile, stretch it, add a
shadow or outline, or use Discord's purples (`#5865F2`, `#7289DA`, `#4752C4`; `scripts/check-brand-colors.sh`
refuses them in the source).

## Application icons

| Platform | Where | How it is made |
|---|---|---|
| Web (manifest, page icon) | `client/manifest.json`, `client/index.html` | the SVG marks; monochrome for `purpose: monochrome` |
| iOS | `native-mobile/ios/Bridge/Resources/Assets.xcassets/AppIcon.appiconset` | `node scripts/brand/render-icons.mjs`: 1024 px, with dark and tinted appearances |
| Android | `native-mobile/android/app/src/main/res/drawable/ic_launcher_*.xml` | vector: the brand gradient behind the white mark; the mark is also the monochrome (themed) icon |
| Desktop (GPUI) | `prototypes/gpui-client/shell/assets/icon.png` | rendered, 512 px |
| Electron | `electron/assets/icon.png`, `electron/assets/icon.svg` | rendered, 512 px |

`node scripts/brand/render-icons.mjs --check` fails when a rendered icon no longer matches its mark;
`scripts/brand/brand.test.mjs` checks the rest (below).

## Colours

The source of truth is `client/css/tokens.css`; TypeScript copies are in `server/lib/brandDefaults.ts`.

| Name | Value | Use |
|---|---|---|
| Brand blue | `#2d9cdb` (`--brand-hex`), `hsl(210, 88%, 58%)` | primary action, links |
| Gradient | `#3b8fef` → `#f5a623` | the tile of the mark |
| Amber | `hsl(38, 95%, 58%)` (`--accent`) | highlights, the cables of the mark |
| Teal | `#1bc8a8` (`--brand-hex-alt`) | second tone of gradients in the interface |

Every theme (light, dark, high contrast) sets its own `--brand` lightness; text on it keeps WCAG AA contrast
(`client/tests` theme contrast tests). The light and dark marks keep at least 3:1 against their backgrounds.

## Type

| Role | Family (first available) |
|---|---|
| Interface and headings | `--font-sans`: Inter, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Helvetica Neue |
| Code and numbers that must line up | `--font-mono`: JetBrains Mono, Cascadia Code, SF Mono, Menlo, Consolas, Liberation Mono |

No font is downloaded from a third party: the stack falls back to the system's own. Sizes follow the
person's text-size setting; nothing is set smaller than 12 px.

## Empty and first screens

- **First start**: sign-in and sign-up (`client/index.html`, `auth-compat.ts`); then the start screen for a person
  with no community (`EmptyServerStart.svelte`: make one, join one by invitation, or look around) and the
  onboarding tour (`OnboardingWizard.svelte`), which waits until the person is signed in.
- **Empty states** say what is missing and what to do next, in the person's language, never only "nothing here":
  no friends yet (`FriendsPanel`), no messages in a channel (`MessageListPanel`), no pinned messages, no search
  results, no suggestions, no private conversations, an empty voice channel.
- The mark appears on the start screen and nowhere as decoration inside conversations.

## Voice of the text

Plain words, whole sentences, no jargon and no exclamation marks in errors. Say what happened and what the person
can do. Every text is in all ten languages (`npm run check:i18n`).

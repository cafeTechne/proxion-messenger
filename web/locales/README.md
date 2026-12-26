# Localization (`web/locales/`)

Proxion's web client resolves its user-facing strings from a per-locale JSON file and resolved at runtime by
[`web/i18n.js`](../i18n.js).

## Files

| File | Role |
|------|------|
| `en.json` | **Canonical.** The single source of truth, every key lives here first. |
| `ar de es fr id it ja ko pl pt uk tr vi zh-hans zh-hant` `.json` | 15 draft translations. German, Spanish, French and Ukrainian enforce complete canonical-key coverage. The other 11 currently use English fallback for missing keys, listed by `check:i18n` as warnings. |
| `qps.json` | **Generated, test-only** pseudo-locale. Do not edit by hand, run `npm run gen:pseudo`. Never listed in `SUPPORTED_LOCALES`, so it's only reachable via an explicit `localStorage.proxion_locale = "qps"`. |

## Key conventions

- **Flat dot-keys**, grouped by a module/domain prefix: `toast.*`, `error.*`,
  `error.fr.*` (friend-request codes), `onboarding.*`, `sidebar.*`, `msg.*`,
  `voice.*`, `file.*`, `modal.*`, `kbd.*`, `nat.*`, `pod.*`, `conn.*`, `ui.*`
  (static HTML attributes), `heading.*` / `label.* `/ `btn.*` (static text
  nodes), `time.*`.
- **Interpolation**: `{name}` placeholders, filled by `t('key', { name })`.
- **Plurals**: keys end in `.one` / `.other` (etc.) and are selected by
  `tn('key', count)` via `Intl.PluralRules`.

## The no-markup rule (security)

`t()` / `tn()` return **plain text**. Callers escape at the HTML sink exactly as
they did before i18n, the translation layer must never become an
HTML-injection path. Therefore **a locale value may not contain markup**: any
value containing `<` fails `i18n_check`. When a surface genuinely needs markup
(e.g. the NAT-warning banner), compose it in JS, keep the HTML skeleton in
code and interpolate plain-text `t()` fragments (see `status-banners.js`).

## Adding or updating a locale

1. Add the language to `LOCALE_META` in `web/i18n.js` (code → `{ name, draft }`;
   `name` is the endonym, e.g. `"Deutsch"`). It appears in the settings picker
   automatically.
2. Create/extend `web/locales/<code>.json`. Copy keys from `en.json`; leave out
   any you haven't translated (they fall back to English).
3. Add `<code>` to the `LOCALES` list in `web/sw.js` (only `en` is precached; the active locale is cached on demand) and bump the version in its
   `CACHE` name (`proxion-shell-vN`).
4. Run the checks below.

## Checks

```
npm run check:i18n     # keys referenced ⇔ present; no markup; qps fresh
npm run gen:pseudo     # regenerate qps.json after any en.json change
node web/scripts/gen_pseudo_locale.mjs --check   # CI freshness gate
npm run smoke:pseudo   # runtime: no un-externalized strings, no overflow, RTL
```

`i18n_check` **fails** on a referenced key missing from `en.json`, a locale
value containing markup, or a stale `qps.json`; it **warns** on dead keys,
non-`en` gaps, and any remaining hardcoded sink strings.

## Ukrainian

`uk.json` covers all canonical English strings and adds Ukrainian `few`
and `many` forms alongside `one` and `other`. Key and placeholder parity is enforced by `check:i18n` and
`ukrainian.test.js`; native-language review is still pending, so the picker marks
the translation as a draft. Russian is no longer shipped or selectable.
Regional Ukrainian preferences resolve to `uk`; retired/unknown preferences fall
back to the browser's supported languages and then English.

`_meta.completeKeys: true` makes missing keys fail the checker. All translated
strings preserve interpolation parameters; plural forms may add `{count}`.
German, Spanish and French also set `completeKeys: true`. Their newer join,
friendship, transfer, pending-send and transcript controls have key and placeholder
coverage. The browser locale smoke exercises their language picker, reload,
privacy confirmation and narrow layouts. They remain drafts pending native review.
Every other shipped locale also sets `completeKeys: true` and covers all canonical
keys as a draft translation. Native review
is tracked separately in [GAP-07](../../docs/OPEN_GAPS.md#gap-07).
